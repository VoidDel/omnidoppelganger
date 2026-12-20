//! Desktop-side remote connection pool (`RemoteHub`), binary auto-bootstrapper
//! (WSL VMBus pipe, OpenSSH + `SSH_ASKPASS`, `docker`/`podman exec -i`, and Loopback),
//! Host LLM / Search / Painter / Memory / MCP reverse RPC handlers, and saved remote profiles.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use odg_core::agent::UiEvent;
use odg_core::events::Envelope;
use odg_core::fsutil::{ensure_private_dir, write_private_atomically};
use odg_core::grants::Grants;
use odg_core::llm::Llm;
use odg_core::memory::{self, MemoryScope};
use odg_core::pty::{PtyExitPayload, PtyInfo, PtyOutputPayload};
use odg_core::remote::{
    BoxFuture, ContainerInfo, ContainerRuntime, ENV_ASKPASS_ADDR, ENV_ASKPASS_DEST, ENV_ASKPASS_MODE,
    ENV_ASKPASS_TOKEN, HostStreamHub, PortTunnelManager, RemoteConnectionStatus, RemoteEnsureOpenResult,
    RemoteReadyBanner, RemoteSessionMeta, RemoteTarget, ServerConfigureParams, SshAskpassBroker, SshAuthPrompt,
    SshAuthResponse, SshHostEntry, SyncedFile, WireToolOutput, WslDistroInfo, candidate_rust_targets, encode_base64,
    fetch_cached_cli_archive, parse_container_ps_output, parse_devcontainer_config, parse_ssh_config,
    posix_install_stdin_script, posix_probe_script, serialize_painted, serve_stream,
};
#[cfg(windows)]
use odg_core::remote::{decode_wsl_output, parse_wsl_list_verbose};
use odg_core::sync_ext::MutexExt;
use odg_core::watcher::WorkspaceChanged;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::OnceCell;
use tokio_util::sync::CancellationToken;

use crate::error::{
    ERR_CONTAINER_UNAVAILABLE, ERR_REMOTE_AUTH_FAILED, ERR_REMOTE_BOOTSTRAP_FAILED, ERR_REMOTE_UNREACHABLE,
    ERR_WSL_UNAVAILABLE, coded,
};
use crate::state::AppCore;

pub const SSH_AUTH_PROMPT_EVENT: &str = "ssh-auth-prompt";
pub const REMOTE_STATUS_EVENT: &str = "remote-status-changed";

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(45);
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_SYNC_FILE_BYTES: u64 = 512 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedRemoteProfile {
    pub id: String,
    pub name: String,
    pub target: RemoteTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_workspace: Option<String>,
    /// Opt-in: inject the active CLI provider's API key into the remote daemon's process memory.
    #[serde(default)]
    pub inject_cli_keys: bool,
    /// Provider IDs (such as `"ollama"` or `"custom"`) whose HTTP requests should originate directly from the remote host.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub direct_providers: Vec<String>,
}

#[derive(Clone)]
pub struct RemoteUiCallbacks {
    pub on_pty_output: Arc<dyn Fn(PtyOutputPayload) + Send + Sync>,
    pub on_pty_exit: Arc<dyn Fn(PtyExitPayload) + Send + Sync>,
    pub on_workspace_changed: Arc<dyn Fn(WorkspaceChanged) + Send + Sync>,
    pub on_runtime_progress: Arc<dyn Fn(odg_core::runtime::Progress) + Send + Sync>,
    pub on_ssh_prompt: Arc<dyn Fn(SshAuthPrompt) + Send + Sync>,
    pub on_status_changed: Arc<dyn Fn() + Send + Sync>,
}

pub struct RemoteConn {
    pub conn_seq: u64,
    pub key: String,
    pub target: RemoteTarget,
    pub peer: Arc<odg_core::remote::RpcPeer>,
    pub banner: RemoteReadyBanner,
    pub stream_hub: Arc<HostStreamHub>,
    hydrated_sessions: Mutex<HashSet<String>>,
    child: Mutex<Option<Child>>,
}

impl RemoteConn {
    pub fn pty_prefix(&self) -> String {
        format!("rpty-{}-", self.conn_seq)
    }

    pub fn wrap_pty_info(&self, mut info: PtyInfo) -> PtyInfo {
        let prefix = self.pty_prefix();
        if !info.id.starts_with(&prefix) {
            info.id = format!("{prefix}{}", info.id);
        }
        info
    }

    pub fn mark_session_hydrated(&self, session_id: &str) {
        self.hydrated_sessions.lock_unpoisoned().insert(session_id.to_string());
    }

    pub fn shutdown(&self) {
        self.stream_hub.cancel_all();
        self.peer.fail_all("[ERR_REMOTE_DISCONNECTED] 远程连接已主动断开。");
        if let Some(mut child) = self.child.lock_unpoisoned().take() {
            let _ = child.start_kill();
        }
    }
}

// Publish one attempt per target. Waiters share failures too, so they cannot
// retry initialization on a cell already removed from the registry.
#[derive(Default)]
struct ConnectionAttempt {
    result: OnceCell<Result<Arc<RemoteConn>, String>>,
    cancel: CancellationToken,
}

impl ConnectionAttempt {
    fn get(&self) -> Option<&Arc<RemoteConn>> {
        self.result.get()?.as_ref().ok()
    }
}

pub struct RemoteHub<L: Llm + 'static = odg_core::providers::Router> {
    profiles_path: PathBuf,
    cache_dir: PathBuf,
    next_conn_seq: AtomicU64,
    connections: Mutex<HashMap<String, Arc<ConnectionAttempt>>>,
    last_errors: Mutex<HashMap<String, (RemoteTarget, String)>>,
    session_meta: Mutex<HashMap<String, RemoteSessionMeta>>,
    pty_owners: Mutex<HashMap<String, (String, String)>>,
    pub tunnels: Arc<PortTunnelManager>,
    askpass: OnceCell<Arc<SshAskpassBroker>>,
    callbacks: Mutex<Option<RemoteUiCallbacks>>,
    _marker: std::marker::PhantomData<fn() -> L>,
}

#[cfg(windows)]
fn apply_no_window(cmd: &mut Command) {
    #[allow(unused_imports)]
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000);
}

#[cfg(windows)]
fn windows_path_to_wsl_mnt(path: &Path) -> Option<String> {
    let raw = path.to_str()?;
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(raw);
    let bytes = stripped.as_bytes();
    if bytes.len() < 3 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' || (bytes[2] != b'\\' && bytes[2] != b'/')
    {
        return None;
    }
    let drive = (bytes[0] as char).to_ascii_lowercase();
    let rest = stripped[3..].replace('\\', "/");
    let rest = rest.trim_end_matches('/');
    if rest.is_empty() {
        Some(format!("/mnt/{drive}"))
    } else {
        Some(format!("/mnt/{drive}/{rest}"))
    }
}

fn normalize_os_slug(os_raw: &str) -> Option<&'static str> {
    match os_raw.trim().to_ascii_lowercase().as_str() {
        "linux" => Some("linux"),
        "darwin" | "macos" => Some("darwin"),
        _ => None,
    }
}

fn normalize_arch_slug(arch_raw: &str) -> Option<&'static str> {
    match arch_raw.trim().to_ascii_lowercase().as_str() {
        "x86_64" | "amd64" => Some("x86_64"),
        "aarch64" | "arm64" => Some("aarch64"),
        _ => None,
    }
}

#[cfg(not(windows))]
fn apply_no_window(_cmd: &mut Command) {}

fn collect_synced_files(root: &Path) -> Vec<SyncedFile> {
    fn walk(base: &Path, cur: &Path, out: &mut Vec<SyncedFile>) {
        if out.len() >= 256 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(cur) else { return };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            if ft.is_dir() {
                let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if name == ".git" || name == "node_modules" || name == "__pycache__" {
                    continue;
                }
                walk(base, &path, out);
            } else if ft.is_file()
                && let Ok(meta) = entry.metadata()
                && meta.len() <= MAX_SYNC_FILE_BYTES
                && let Ok(rel) = path.strip_prefix(base)
                && let Ok(bytes) = std::fs::read(&path)
            {
                let rel_slash = rel
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                out.push(SyncedFile {
                    rel_path: rel_slash,
                    content_base64: encode_base64(&bytes),
                });
            }
        }
    }
    let mut out = Vec::new();
    if root.is_dir() {
        walk(root, root, &mut out);
    }
    out
}

impl<L: Llm + 'static> RemoteHub<L> {
    pub fn new(home: &Path) -> Arc<Self> {
        Arc::new(Self {
            profiles_path: home.join("remotes.json"),
            cache_dir: home.join("cache").join("server"),
            next_conn_seq: AtomicU64::new(1),
            connections: Mutex::new(HashMap::new()),
            last_errors: Mutex::new(HashMap::new()),
            session_meta: Mutex::new(HashMap::new()),
            pty_owners: Mutex::new(HashMap::new()),
            tunnels: Arc::new(PortTunnelManager::new()),
            askpass: OnceCell::new(),
            callbacks: Mutex::new(None),
            _marker: std::marker::PhantomData,
        })
    }

    pub fn set_callbacks(&self, callbacks: RemoteUiCallbacks) {
        *self.callbacks.lock_unpoisoned() = Some(callbacks);
    }

    fn emit_status_changed(&self) {
        if let Some(cb) = self.callbacks.lock_unpoisoned().as_ref() {
            (cb.on_status_changed)();
        }
    }

    pub fn list_profiles(&self) -> Vec<SavedRemoteProfile> {
        std::fs::read_to_string(&self.profiles_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Vec<SavedRemoteProfile>>(&raw).ok())
            .unwrap_or_default()
    }

    pub fn save_profile(&self, mut profile: SavedRemoteProfile) -> Result<Vec<SavedRemoteProfile>, String> {
        static PROFILE_SEQ: AtomicU64 = AtomicU64::new(1);
        if profile.id.trim().is_empty() {
            let millis = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_millis());
            let seq = PROFILE_SEQ.fetch_add(1, Ordering::Relaxed);
            profile.id = format!("rem-{millis}-{seq}");
        }
        if profile.name.trim().is_empty() {
            profile.name = profile.target.badge_label();
        }
        let mut all = self.list_profiles();
        if let Some(existing) = all.iter_mut().find(|p| p.id == profile.id) {
            *existing = profile;
        } else {
            all.push(profile);
        }
        if let Some(parent) = self.profiles_path.parent() {
            ensure_private_dir(parent).map_err(|e| e.to_string())?;
        }
        let bytes = serde_json::to_vec_pretty(&all).map_err(|e| e.to_string())?;
        write_private_atomically(&self.profiles_path, &bytes).map_err(|e| e.to_string())?;
        Ok(all)
    }

    pub fn remove_profile(&self, id: &str) -> Result<Vec<SavedRemoteProfile>, String> {
        let mut all = self.list_profiles();
        all.retain(|p| p.id != id);
        if let Some(parent) = self.profiles_path.parent() {
            ensure_private_dir(parent).map_err(|e| e.to_string())?;
        }
        let bytes = serde_json::to_vec_pretty(&all).map_err(|e| e.to_string())?;
        write_private_atomically(&self.profiles_path, &bytes).map_err(|e| e.to_string())?;
        Ok(all)
    }

    pub fn cached_session_meta(&self, id: &str) -> Option<RemoteSessionMeta> {
        self.session_meta.lock_unpoisoned().get(id).cloned()
    }

    pub fn cache_session_meta(&self, meta: RemoteSessionMeta) {
        self.session_meta
            .lock_unpoisoned()
            .insert(meta.summary.id.clone(), meta);
    }

    pub fn remove_cached_session(&self, id: &str) {
        self.session_meta.lock_unpoisoned().remove(id);
    }

    pub fn resolve_ssh_auth(&self, prompt_id: &str, response: SshAuthResponse) -> bool {
        self.askpass
            .get()
            .is_some_and(|broker| broker.resolve(prompt_id, response))
    }

    async fn askpass_broker(self: &Arc<Self>) -> Result<Arc<SshAskpassBroker>, String> {
        let weak = Arc::downgrade(self);
        self.askpass
            .get_or_try_init(|| async move {
                SshAskpassBroker::bind(move |prompt| {
                    if let Some(hub) = weak.upgrade()
                        && let Some(cb) = hub.callbacks.lock_unpoisoned().as_ref()
                    {
                        (cb.on_ssh_prompt)(prompt);
                    }
                })
                .await
            })
            .await
            .cloned()
    }

    pub fn build_configure_params(&self, core: &AppCore<L>, target: &RemoteTarget) -> ServerConfigureParams {
        let settings = core.settings.load();
        let all_grants = core.grants.all();
        let prefix = target.connection_key();
        let mut scoped_grants: Grants = BTreeMap::new();

        for (grant_key, set) in all_grants {
            if let Some(posix_ws) = grant_key.strip_prefix(&prefix)
                && posix_ws.starts_with('/')
            {
                scoped_grants.insert(posix_ws.to_string(), set);
            } else if let RemoteTarget::Container {
                runtime,
                image: Some(img),
                via_wsl,
                via_ssh,
                ..
            } = target
            {
                let mut host_part = String::new();
                if let Some(w) = via_wsl.as_deref().filter(|s| !s.is_empty()) {
                    host_part = format!("+wsl:{w}");
                } else if let Some(s) = via_ssh.as_deref().filter(|s| !s.is_empty()) {
                    host_part = format!("+ssh:{s}");
                }
                let alt_prefix = format!("{}{}://{}", runtime.program(), host_part, img.trim());
                if let Some(posix_ws) = grant_key.strip_prefix(&alt_prefix)
                    && posix_ws.starts_with('/')
                {
                    scoped_grants.entry(posix_ws.to_string()).or_default().extend(set);
                }
            }
        }

        let profile = self
            .list_profiles()
            .into_iter()
            .find(|p| p.target.connection_key() == prefix);

        let mut injected_env = BTreeMap::new();
        if profile.as_ref().is_some_and(|p| p.inject_cli_keys) {
            for (prov, env_name) in [
                ("anthropic", "ANTHROPIC_API_KEY"),
                ("openai", "OPENAI_API_KEY"),
                ("gemini", "GEMINI_API_KEY"),
                ("cursor", "CURSOR_API_KEY"),
                ("xai", "XAI_API_KEY"),
            ] {
                if let Some(key) = core.settings.api_key(prov) {
                    injected_env.insert(env_name.to_string(), key);
                }
            }
        }

        let mut direct_providers = BTreeMap::new();
        if let Some(prof) = &profile {
            for prov in &prof.direct_providers {
                let ep = core.settings.endpoint(prov);
                if !ep.base_url.is_empty() {
                    direct_providers.insert(prov.clone(), (ep.base_url, ep.key));
                }
            }
        }

        ServerConfigureParams {
            host_skills: collect_synced_files(&core.skills_dir()),
            host_prompts: collect_synced_files(&core.home.join("prompts")),
            host_mcp_specs: core.mcp.specs_for(None),
            search_available: core.settings.search().is_some(),
            painter_id: core.settings.painter().map(|c| c.painter.id.to_string()),
            memory_enabled: settings.memory_enabled,
            settings,
            grants: scoped_grants,
            injected_env,
            direct_providers,
        }
    }

    pub fn memory_prompt_for(&self, core: &AppCore<L>, target: &RemoteTarget, workspace: &str) -> Option<String> {
        if !core.settings.load().memory_enabled {
            return None;
        }
        let mem_dir = memory::memory_dir(&core.home);
        let ns_key = target.grant_key(workspace);
        memory::format_for_prompt(&mem_dir, Path::new(&ns_key))
    }

    pub fn push_config_to_all(self: &Arc<Self>, core: &Arc<AppCore<L>>) {
        let active: Vec<Arc<RemoteConn>> = self
            .connections
            .lock_unpoisoned()
            .values()
            .filter_map(|cell| cell.get().cloned())
            .filter(|c| !c.peer.is_closed())
            .collect();
        if active.is_empty() {
            return;
        }
        let hub = self.clone();
        let core_ref = core.clone();
        core.runtime.spawn(async move {
            for conn in active {
                let cfg = hub.build_configure_params(&core_ref, &conn.target);
                if let Ok(val) = serde_json::to_value(cfg) {
                    let _ = conn.peer.call("server/configure", val).await;
                }
            }
        });
    }

    pub fn connected_peer(&self, target: &RemoteTarget) -> Option<Arc<RemoteConn>> {
        let key = target.connection_key();
        self.connections
            .lock_unpoisoned()
            .get(&key)
            .and_then(|cell| cell.get().cloned())
            .filter(|conn| !conn.peer.is_closed())
    }

    pub fn statuses(&self, core: &AppCore<L>) -> Vec<RemoteConnectionStatus> {
        let all_remote_sessions: Vec<(String, RemoteTarget)> = core
            .store
            .ids()
            .into_iter()
            .filter_map(|id| {
                let sum = core.store.peek_idle(&id).ok()?;
                Some((id, sum.remote?))
            })
            .collect();

        let conns = self.connections.lock_unpoisoned();
        let errs = self.last_errors.lock_unpoisoned();
        let mut keys: BTreeMap<String, RemoteTarget> = BTreeMap::new();
        for (_, target) in &all_remote_sessions {
            keys.entry(target.connection_key()).or_insert_with(|| target.clone());
        }
        for p in self.list_profiles() {
            keys.entry(p.target.connection_key()).or_insert(p.target);
        }
        for (k, cell) in conns.iter() {
            if let Some(c) = cell.get() {
                keys.entry(k.clone()).or_insert_with(|| c.target.clone());
            }
        }
        for (k, (t, _)) in errs.iter() {
            keys.entry(k.clone()).or_insert_with(|| t.clone());
        }

        keys.into_iter()
            .map(|(key, target)| {
                let active_sessions = all_remote_sessions
                    .iter()
                    .filter(|(_, t)| t.connection_key() == key)
                    .count();
                if let Some(cell) = conns.get(&key) {
                    match cell.get() {
                        Some(conn) if !conn.peer.is_closed() => RemoteConnectionStatus {
                            key,
                            target: conn.target.clone(),
                            state: "connected".to_string(),
                            remote_os: Some(conn.banner.os.clone()),
                            remote_arch: Some(conn.banner.arch.clone()),
                            server_version: Some(conn.banner.version.clone()),
                            sandbox_support: Some(conn.banner.sandbox_support.clone()),
                            error: None,
                            active_sessions,
                        },
                        None => RemoteConnectionStatus {
                            key,
                            target,
                            state: "connecting".to_string(),
                            remote_os: None,
                            remote_arch: None,
                            server_version: None,
                            sandbox_support: None,
                            error: None,
                            active_sessions,
                        },
                        _ => {
                            let err = errs.get(&key).map(|(_, e)| e.clone());
                            RemoteConnectionStatus {
                                key,
                                target,
                                state: if err.is_some() { "error" } else { "disconnected" }.to_string(),
                                remote_os: None,
                                remote_arch: None,
                                server_version: None,
                                sandbox_support: None,
                                error: err,
                                active_sessions,
                            }
                        }
                    }
                } else if let Some((_, err)) = errs.get(&key) {
                    RemoteConnectionStatus {
                        key,
                        target,
                        state: "error".to_string(),
                        remote_os: None,
                        remote_arch: None,
                        server_version: None,
                        sandbox_support: None,
                        error: Some(err.clone()),
                        active_sessions,
                    }
                } else {
                    RemoteConnectionStatus {
                        key,
                        target,
                        state: "disconnected".to_string(),
                        remote_os: None,
                        remote_arch: None,
                        server_version: None,
                        sandbox_support: None,
                        error: None,
                        active_sessions,
                    }
                }
            })
            .collect()
    }

    // Call with the registry locked so a replacement connection cannot inherit
    // or lose the old connection's terminals, forwarding rules or busy state.
    fn clear_connection_state(&self, key: &str) {
        self.tunnels.stop_connection(key);
        self.pty_owners
            .lock_unpoisoned()
            .retain(|_, (owner_key, _)| owner_key != key);
        for meta in self.session_meta.lock_unpoisoned().values_mut() {
            if meta
                .summary
                .remote
                .as_ref()
                .map(RemoteTarget::connection_key)
                .as_deref()
                == Some(key)
            {
                meta.status = odg_core::agent::Status::Idle;
            }
        }
    }

    pub fn disconnect(&self, key: &str) {
        let cell = {
            let mut connections = self.connections.lock_unpoisoned();
            self.clear_connection_state(key);
            self.last_errors.lock_unpoisoned().remove(key);
            connections.remove(key)
        };
        if let Some(cell) = cell {
            cell.cancel.cancel();
            if let Some(conn) = cell.get() {
                conn.shutdown();
            }
        }
        self.emit_status_changed();
    }

    pub fn shutdown_all(&self) {
        let keys: Vec<String> = self.connections.lock_unpoisoned().keys().cloned().collect();
        for k in keys {
            self.disconnect(&k);
        }
    }

    pub async fn ensure_connected(
        self: &Arc<Self>,
        core: &Arc<AppCore<L>>,
        target: &RemoteTarget,
    ) -> Result<Arc<RemoteConn>, String> {
        let key = target.connection_key();
        let (cell, fresh) = {
            let mut map = self.connections.lock_unpoisoned();
            if let Some(existing) = map.get(&key)
                && !existing.get().is_some_and(|conn| conn.peer.is_closed())
            {
                if let Some(conn) = existing.get() {
                    return Ok(conn.clone());
                }
                (existing.clone(), false)
            } else {
                if map.contains_key(&key) {
                    self.clear_connection_state(&key);
                }
                let cell = Arc::new(ConnectionAttempt::default());
                map.insert(key.clone(), cell.clone());
                (cell, true)
            }
        };
        if fresh {
            self.emit_status_changed();
        }
        let disconnected = || coded(crate::error::ERR_REMOTE_DISCONNECTED, "远程连接已断开。");
        let outcome = cell
            .result
            .get_or_init(|| async {
                tokio::select! {
                    biased;
                    () = cell.cancel.cancelled() => Err(disconnected()),
                    result = self.connect_fresh(core, target) => result,
                }
            })
            .await;
        {
            let mut map = self.connections.lock_unpoisoned();
            if !map.get(&key).is_some_and(|current| Arc::ptr_eq(current, &cell)) {
                if let Ok(conn) = outcome {
                    conn.shutdown();
                    return Err(disconnected());
                }
                return outcome.clone();
            }
            match outcome {
                Ok(conn) if !conn.peer.is_closed() => {
                    self.last_errors.lock_unpoisoned().remove(&key);
                }
                Ok(_) => {
                    map.remove(&key);
                    return Err(disconnected());
                }
                Err(err) => {
                    map.remove(&key);
                    self.last_errors
                        .lock_unpoisoned()
                        .insert(key, (target.clone(), err.clone()));
                }
            }
        }
        self.emit_status_changed();
        outcome.clone()
    }

    async fn connect_fresh(
        self: &Arc<Self>,
        core: &Arc<AppCore<L>>,
        target: &RemoteTarget,
    ) -> Result<Arc<RemoteConn>, String> {
        let conn_seq = self.next_conn_seq.fetch_add(1, Ordering::Relaxed);
        let key = target.connection_key();
        let stream_hub = Arc::new(HostStreamHub::new());
        let adapter = Arc::new(HostClientHandler {
            conn_seq,
            conn_key: key.clone(),
            target: target.clone(),
            hub: Arc::downgrade(self),
            core: Arc::downgrade(core),
            stream_hub: stream_hub.clone(),
        });

        let (peer, banner, child_opt) = match target {
            RemoteTarget::Loopback { label, remote_home } => {
                let r_home = remote_home
                    .as_ref()
                    .map(PathBuf::from)
                    .unwrap_or_else(|| core.home.join("loopback").join(label));
                let (c2s_r, c2s_w) = tokio::io::duplex(512 * 1024);
                let (s2c_r, s2c_w) = tokio::io::duplex(512 * 1024);
                tokio::spawn(async move {
                    let _ = serve_stream(c2s_r, s2c_w, r_home, Duration::ZERO).await;
                });
                let (peer, banner) =
                    odg_core::remote::RpcPeer::connect_client(s2c_r, c2s_w, adapter, HANDSHAKE_TIMEOUT).await?;
                (peer, banner, None)
            }
            _ => {
                let bin_path = self.bootstrap_remote_binary(target).await?;
                let mut child = self.spawn_serve_process(target, &bin_path).await?;
                let stdin = child
                    .stdin
                    .take()
                    .ok_or_else(|| coded(ERR_REMOTE_BOOTSTRAP_FAILED, "无法获取远端进程标准输入管道。"))?;
                let stdout = child
                    .stdout
                    .take()
                    .ok_or_else(|| coded(ERR_REMOTE_BOOTSTRAP_FAILED, "无法获取远端进程标准输出管道。"))?;
                let stderr_buf = Arc::new(Mutex::new(String::new()));
                if let Some(stderr) = child.stderr.take() {
                    let buf_ref = stderr_buf.clone();
                    tokio::spawn(async move {
                        let mut lines = BufReader::new(stderr).lines();
                        while let Ok(Some(line)) = lines.next_line().await {
                            let mut guard = buf_ref.lock_unpoisoned();
                            if guard.len() < 4096 {
                                if !guard.is_empty() {
                                    guard.push('\n');
                                }
                                guard.push_str(&line);
                            }
                        }
                    });
                }
                let (peer, banner) =
                    match odg_core::remote::RpcPeer::connect_client(stdout, stdin, adapter, HANDSHAKE_TIMEOUT).await {
                        Ok(pair) => pair,
                        Err(err) => {
                            let _ = child.start_kill();
                            tokio::time::sleep(Duration::from_millis(60)).await;
                            let stderr_note = stderr_buf.lock_unpoisoned().trim().to_string();
                            if stderr_note.is_empty() {
                                return Err(err);
                            }
                            let lower = stderr_note.to_ascii_lowercase();
                            if lower.contains("permission denied") || lower.contains("authentication failed") {
                                return Err(coded(ERR_REMOTE_AUTH_FAILED, format!("远程认证失败：{stderr_note}")));
                            }
                            return Err(format!("{err}（远端输出：{stderr_note}）"));
                        }
                    };
                (peer, banner, Some(child))
            }
        };

        // During configuration the reader already owns a peer. Close it if
        // initialization fails or is cancelled, including for loopback pipes.
        struct ConfigureGuard(Option<Arc<odg_core::remote::RpcPeer>>);
        impl Drop for ConfigureGuard {
            fn drop(&mut self) {
                if let Some(peer) = self.0.take() {
                    peer.fail_all("[ERR_REMOTE_DISCONNECTED] 远程初始化中断。");
                }
            }
        }
        let mut guard = ConfigureGuard(Some(peer.clone()));
        let cfg = self.build_configure_params(core, target);
        let cfg_val = serde_json::to_value(cfg).map_err(|e| e.to_string())?;
        peer.call("server/configure", cfg_val).await?;
        guard.0.take();

        Ok(Arc::new(RemoteConn {
            conn_seq,
            key,
            target: target.clone(),
            peer,
            banner,
            stream_hub,
            hydrated_sessions: Mutex::new(HashSet::new()),
            child: Mutex::new(child_opt),
        }))
    }

    async fn build_target_shell_cmd(
        self: &Arc<Self>,
        target: &RemoteTarget,
        sh_script: &str,
    ) -> Result<Command, String> {
        match target {
            RemoteTarget::Wsl { distro, user } => {
                #[cfg(not(windows))]
                {
                    let _ = (distro, user, sh_script);
                    Err(coded(ERR_WSL_UNAVAILABLE, "WSL 仅在 Windows 平台上可用。"))
                }
                #[cfg(windows)]
                {
                    let mut cmd = Command::new("wsl.exe");
                    apply_no_window(&mut cmd);
                    cmd.env("WSL_UTF8", "1");
                    cmd.args(["-d", distro.trim()]);
                    if let Some(u) = user.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        cmd.args(["--user", u]);
                    }
                    cmd.args(["--exec", "/bin/sh", "-c", sh_script]);
                    Ok(cmd)
                }
            }
            RemoteTarget::Ssh { destination, port } => {
                let broker = self.askpass_broker().await?;
                let exe = std::env::current_exe()
                    .map_err(|e| coded(ERR_REMOTE_BOOTSTRAP_FAILED, format!("无法定位当前程序路径：{e}")))?;
                let mut cmd = Command::new("ssh");
                apply_no_window(&mut cmd);
                cmd.args([
                    "-T",
                    "-o",
                    "ServerAliveInterval=15",
                    "-o",
                    "ServerAliveCountMax=3",
                    "-o",
                    "ConnectTimeout=20",
                ]);
                if let Some(p) = port {
                    cmd.args(["-p", &p.to_string()]);
                }
                cmd.arg(destination.trim());
                cmd.arg(format!("/bin/sh -c {}", posix_single_quote(sh_script)));
                cmd.env("SSH_ASKPASS", exe);
                cmd.env("SSH_ASKPASS_REQUIRE", "force");
                if std::env::var_os("DISPLAY").is_none() {
                    cmd.env("DISPLAY", "odg:0");
                }
                cmd.env(ENV_ASKPASS_MODE, "1");
                cmd.env(ENV_ASKPASS_ADDR, broker.addr());
                cmd.env(ENV_ASKPASS_TOKEN, broker.token());
                cmd.env(ENV_ASKPASS_DEST, destination.trim());
                Ok(cmd)
            }
            RemoteTarget::Container {
                container,
                runtime,
                user,
                via_wsl,
                via_ssh,
                ..
            } => {
                let prog = runtime.program();
                let mut exec_args: Vec<String> = vec!["exec".into(), "-i".into()];
                if let Some(u) = user.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    exec_args.push("-u".into());
                    exec_args.push(u.to_string());
                }
                exec_args.push(container.trim().to_string());
                exec_args.push("/bin/sh".into());
                exec_args.push("-c".into());
                exec_args.push(sh_script.to_string());

                if let Some(ssh_dest) = via_ssh.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    let remote_cmd = std::iter::once(prog.to_string())
                        .chain(exec_args.into_iter().map(|a| posix_single_quote(&a)))
                        .collect::<Vec<_>>()
                        .join(" ");
                    let ssh_target = RemoteTarget::Ssh {
                        destination: ssh_dest.to_string(),
                        port: None,
                    };
                    return Box::pin(self.build_target_shell_cmd(&ssh_target, &remote_cmd)).await;
                }
                if let Some(distro) = via_wsl.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    let remote_cmd = std::iter::once(prog.to_string())
                        .chain(exec_args.into_iter().map(|a| posix_single_quote(&a)))
                        .collect::<Vec<_>>()
                        .join(" ");
                    let wsl_target = RemoteTarget::Wsl {
                        distro: distro.to_string(),
                        user: None,
                    };
                    return Box::pin(self.build_target_shell_cmd(&wsl_target, &remote_cmd)).await;
                }

                let mut cmd = Command::new(prog);
                apply_no_window(&mut cmd);
                cmd.args(&exec_args);
                Ok(cmd)
            }
            RemoteTarget::Loopback { .. } => unreachable!("loopback runs in-process"),
        }
    }

    async fn bootstrap_remote_binary(self: &Arc<Self>, target: &RemoteTarget) -> Result<String, String> {
        let version = env!("CARGO_PKG_VERSION");
        let probe_script = posix_probe_script(version);
        let mut probe_cmd = self.build_target_shell_cmd(target, &probe_script).await?;
        probe_cmd
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let probe_out = tokio::time::timeout(PROBE_TIMEOUT, probe_cmd.kill_on_drop(true).output())
            .await
            .map_err(|_| coded(crate::error::ERR_REMOTE_TIMEOUT, "探测远程环境超时。"))?
            .map_err(|e| coded(ERR_REMOTE_UNREACHABLE, format!("无法启动远程连接命令：{e}")))?;

        let stdout = String::from_utf8_lossy(&probe_out.stdout);
        let stderr = String::from_utf8_lossy(&probe_out.stderr);
        if !probe_out.status.success() {
            let lower = stderr.to_ascii_lowercase();
            let err_code = if lower.contains("permission denied") || lower.contains("authentication") {
                ERR_REMOTE_AUTH_FAILED
            } else if matches!(target, RemoteTarget::Container { .. }) {
                ERR_CONTAINER_UNAVAILABLE
            } else {
                ERR_REMOTE_UNREACHABLE
            };
            return Err(coded(err_code, format!("远程探测失败：{}", stderr.trim())));
        }

        let probe_line = stdout
            .lines()
            .find_map(|l| l.trim().strip_prefix("ODG_PROBE|"))
            .ok_or_else(|| {
                coded(
                    ERR_REMOTE_BOOTSTRAP_FAILED,
                    format!("未收到有效的远程探测标记：{stdout}"),
                )
            })?;
        let parts: Vec<&str> = probe_line.split('|').collect();
        if parts.len() < 3 {
            return Err(coded(ERR_REMOTE_BOOTSTRAP_FAILED, "远程探测响应格式异常。"));
        }
        let (os_name, arch_name, found_bin) = (parts[0], parts[1], parts[2]);
        if found_bin != "MISSING" && !found_bin.is_empty() {
            return Ok(found_bin.to_string());
        }

        // Tier 1: explicit dev override (`ODG_REMOTE_BIN_OVERRIDE`).
        if let Ok(override_path) = std::env::var("ODG_REMOTE_BIN_OVERRIDE")
            && !override_path.trim().is_empty()
        {
            let p = PathBuf::from(override_path.trim());
            let is_raw = !p.to_string_lossy().ends_with(".tar.gz");
            let bytes = std::fs::read(&p).map_err(|e| {
                coded(
                    ERR_REMOTE_BOOTSTRAP_FAILED,
                    format!("无法读取 ODG_REMOTE_BIN_OVERRIDE：{e}"),
                )
            })?;
            return self
                .stream_install_payload(target, version, arch_name, &bytes, is_raw)
                .await;
        }

        let norm_os = normalize_os_slug(os_name)
            .ok_or_else(|| coded(ERR_REMOTE_BOOTSTRAP_FAILED, format!("暂不支持的远端系统：{os_name}")))?;
        let norm_arch = normalize_arch_slug(arch_name).ok_or_else(|| {
            coded(
                ERR_REMOTE_BOOTSTRAP_FAILED,
                format!("暂不支持的远端架构：{os_name} / {arch_name}"),
            )
        })?;

        // Tier 2: local prebuilt raw binary cache (`<cache_dir>/local/odg-<os>-<arch>`).
        let local_cache_bin = self.cache_dir.join("local").join(format!("odg-{norm_os}-{norm_arch}"));
        if local_cache_bin.is_file()
            && std::fs::metadata(&local_cache_bin).is_ok_and(|m| m.len() > 1024)
            && let Ok(bytes) = std::fs::read(&local_cache_bin)
        {
            match self
                .stream_install_payload(target, version, arch_name, &bytes, true)
                .await
            {
                Ok(installed) => return Ok(installed),
                Err(err) if err.contains("ODG_INCOMPATIBLE_ARCHIVE") => {
                    let _ = std::fs::remove_file(&local_cache_bin);
                }
                Err(err) => return Err(err),
            }
        }

        // Tier 3: host-side GitHub Release archive download + SHA-256 verification.
        let candidates =
            candidate_rust_targets(os_name, arch_name).map_err(|e| coded(ERR_REMOTE_BOOTSTRAP_FAILED, e))?;
        let release_err = match fetch_cached_cli_archive(&self.cache_dir, version, &candidates).await {
            Ok((archive_path, _)) => {
                let bytes = std::fs::read(&archive_path)
                    .map_err(|e| coded(ERR_REMOTE_BOOTSTRAP_FAILED, format!("读取本地缓存包失败：{e}")))?;
                match self
                    .stream_install_payload(target, version, arch_name, &bytes, false)
                    .await
                {
                    Ok(installed) => return Ok(installed),
                    Err(err) if err.contains("ODG_INCOMPATIBLE_ARCHIVE") => {
                        let _ = std::fs::remove_file(&archive_path);
                        format!(
                            "GitHub Release v{version} 的远程包尚不包含 `odg serve` 子命令（与当前本地开发版版本号重叠）"
                        )
                    }
                    Err(err) => return Err(err),
                }
            }
            Err(dl_err) => dl_err,
        };

        // Tier 4: automatic local workspace source build fallback when running from a source checkout
        // whose `version` has not been published (or predates `odg serve`) on GitHub Releases.
        if let Some(built_bytes) = self.try_build_local_dev_binary(target, norm_os, norm_arch).await? {
            if let Some(parent) = local_cache_bin.parent() {
                let _ = ensure_private_dir(parent);
                let _ = write_private_atomically(&local_cache_bin, &built_bytes);
            }
            return self
                .stream_install_payload(target, version, arch_name, &built_bytes, true)
                .await;
        }

        Err(release_err)
    }

    async fn stream_install_payload(
        self: &Arc<Self>,
        target: &RemoteTarget,
        version: &str,
        arch_name: &str,
        payload_bytes: &[u8],
        is_raw_bin: bool,
    ) -> Result<String, String> {
        let install_script = posix_install_stdin_script(version, arch_name, is_raw_bin);
        let mut install_cmd = self.build_target_shell_cmd(target, &install_script).await?;
        install_cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = install_cmd
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| coded(ERR_REMOTE_BOOTSTRAP_FAILED, format!("无法启动远程服务端部署：{e}")))?;
        if let Some(mut stdin) = child.stdin.take() {
            if let Err(e) = stdin.write_all(payload_bytes).await
                && e.kind() != std::io::ErrorKind::BrokenPipe
            {
                return Err(coded(
                    ERR_REMOTE_BOOTSTRAP_FAILED,
                    format!("流式传输服务端程序失败：{e}"),
                ));
            }
            let _ = stdin.shutdown().await;
        }
        let installed = tokio::time::timeout(Duration::from_secs(60), child.wait_with_output())
            .await
            .map_err(|_| coded(crate::error::ERR_REMOTE_TIMEOUT, "部署远程 odg 服务端超时。"))?
            .map_err(|e| coded(ERR_REMOTE_BOOTSTRAP_FAILED, format!("等待远程部署完成失败：{e}")))?;

        if !installed.status.success() {
            return Err(coded(
                ERR_REMOTE_BOOTSTRAP_FAILED,
                format!(
                    "远程解压部署 odg 失败：{}",
                    String::from_utf8_lossy(&installed.stderr).trim()
                ),
            ));
        }
        let out_str = String::from_utf8_lossy(&installed.stdout);
        out_str
            .lines()
            .find_map(|l| l.trim().strip_prefix("ODG_INSTALLED|"))
            .map(str::to_string)
            .ok_or_else(|| coded(ERR_REMOTE_BOOTSTRAP_FAILED, "远程部署未返回二进制路径。"))
    }

    async fn try_build_local_dev_binary(
        self: &Arc<Self>,
        target: &RemoteTarget,
        norm_os: &str,
        norm_arch: &str,
    ) -> Result<Option<Vec<u8>>, String> {
        let Some(ws_root) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() else {
            return Ok(None);
        };
        let cli_manifest = ws_root.join("crates").join("odg-cli").join("Cargo.toml");
        if !cli_manifest.is_file() {
            return Ok(None);
        }

        #[cfg(windows)]
        {
            if norm_os == "linux" {
                let Some(wsl_ws) = windows_path_to_wsl_mnt(ws_root) else {
                    return Ok(None);
                };
                let mut cmd = Command::new("wsl.exe");
                apply_no_window(&mut cmd);
                cmd.env("WSL_UTF8", "1");
                match target {
                    RemoteTarget::Wsl { distro, user } => {
                        cmd.args(["-d", distro.trim()]);
                        if let Some(u) = user.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                            cmd.args(["--user", u]);
                        }
                    }
                    RemoteTarget::Container {
                        via_wsl: Some(distro), ..
                    } if !distro.trim().is_empty() => {
                        cmd.args(["-d", distro.trim()]);
                    }
                    _ => {}
                }
                let manifest_posix = format!("{wsl_ws}/crates/odg-cli/Cargo.toml");
                let build_script = format!(
                    r#"set -e
ARCH="$(uname -m 2>/dev/null || echo unknown)"
case "$ARCH" in
  x86_64|amd64) NORM_ARCH="x86_64" ;;
  aarch64|arm64) NORM_ARCH="aarch64" ;;
  *) NORM_ARCH="$ARCH" ;;
esac
if [ "$NORM_ARCH" != {expected_arch} ]; then
  echo "WSL arch $NORM_ARCH does not match target {expected_arch}" >&2
  exit 44
fi
export PATH="$HOME/.cargo/bin:/usr/local/cargo/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
command -v cargo >/dev/null 2>&1 || {{ echo "WSL 环境中未检测到 cargo，无法从本地源码构建远端 odg 服务端。" >&2; exit 43; }}
TARGET_DIR="${{HOME:-/tmp}}/.cache/odg-wsl-target"
cargo build --release --config profile.release.lto=false --config profile.release.codegen-units=16 --manifest-path {manifest_q} --bin odg --target-dir "$TARGET_DIR" >&2
cat "$TARGET_DIR/release/odg"
"#,
                    expected_arch = posix_single_quote(norm_arch),
                    manifest_q = posix_single_quote(&manifest_posix),
                );
                cmd.args(["--exec", "/bin/sh", "-c", &build_script]);
                cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
                let out = tokio::time::timeout(Duration::from_secs(600), cmd.kill_on_drop(true).output())
                    .await
                    .map_err(|_| {
                        coded(
                            crate::error::ERR_REMOTE_TIMEOUT,
                            "在 WSL 中编译本地开发版 odg 服务端超时。",
                        )
                    })?
                    .map_err(|e| coded(ERR_REMOTE_BOOTSTRAP_FAILED, format!("调用 WSL 编译远端服务端失败：{e}")))?;
                if !out.status.success() {
                    let err_msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    return Err(coded(
                        ERR_REMOTE_BOOTSTRAP_FAILED,
                        format!("本地开发版尚未发布 Release，且通过 WSL 自动编译 odg 失败：{err_msg}"),
                    ));
                }
                if out.stdout.len() < 1024 || !out.stdout.starts_with(b"\x7FELF") {
                    return Err(coded(
                        ERR_REMOTE_BOOTSTRAP_FAILED,
                        "WSL 编译未输出有效的 Linux ELF 二进制。",
                    ));
                }
                return Ok(Some(out.stdout));
            }
            let _ = (target, norm_os, norm_arch);
            Ok(None)
        }

        #[cfg(not(windows))]
        {
            let _ = target;
            let host_os = normalize_os_slug(std::env::consts::OS);
            let host_arch = normalize_arch_slug(std::env::consts::ARCH);
            if host_os == Some(norm_os) && host_arch == Some(norm_arch) {
                let mut cmd = Command::new("cargo");
                cmd.args([
                    "build",
                    "--release",
                    "--config",
                    "profile.release.lto=false",
                    "--config",
                    "profile.release.codegen-units=16",
                    "--manifest-path",
                    &cli_manifest.to_string_lossy(),
                    "--bin",
                    "odg",
                ]);
                cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
                let out = tokio::time::timeout(Duration::from_secs(600), cmd.kill_on_drop(true).output())
                    .await
                    .map_err(|_| coded(crate::error::ERR_REMOTE_TIMEOUT, "编译本地开发版 odg 服务端超时。"))?
                    .map_err(|e| {
                        coded(
                            ERR_REMOTE_BOOTSTRAP_FAILED,
                            format!("调用 cargo 编译远端服务端失败：{e}"),
                        )
                    })?;
                if !out.status.success() {
                    let err_msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    return Err(coded(
                        ERR_REMOTE_BOOTSTRAP_FAILED,
                        format!("本地开发版自动编译 odg 失败：{err_msg}"),
                    ));
                }
                let built = ws_root.join("target").join("release").join("odg");
                let bytes = std::fs::read(&built)
                    .map_err(|e| coded(ERR_REMOTE_BOOTSTRAP_FAILED, format!("读取本地编译产物失败：{e}")))?;
                return Ok(Some(bytes));
            }
            Ok(None)
        }
    }

    async fn spawn_serve_process(self: &Arc<Self>, target: &RemoteTarget, bin_path: &str) -> Result<Child, String> {
        let grace = match target {
            RemoteTarget::Container { .. } => 60,
            _ => 300,
        };
        let exec_script = format!(
            "exec {} serve --stdio --idle-grace {grace}",
            posix_single_quote(bin_path)
        );
        let mut cmd = self.build_target_shell_cmd(target, &exec_script).await?;
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        cmd.kill_on_drop(true)
            .spawn()
            .map_err(|e| coded(ERR_REMOTE_UNREACHABLE, format!("无法启动远程 odg serve 进程：{e}")))
    }

    pub async fn ensure_session_hydrated(
        self: &Arc<Self>,
        core: &Arc<AppCore<L>>,
        conn: &Arc<RemoteConn>,
        session_id: &str,
    ) -> Result<RemoteSessionMeta, String> {
        if conn.hydrated_sessions.lock_unpoisoned().contains(session_id)
            && let Some(meta) = self.cached_session_meta(session_id)
        {
            return Ok(meta);
        }
        let host_events = core.store.read(session_id).unwrap_or_default();
        let ws_hint = host_events
            .first()
            .and_then(|e| match &e.event {
                odg_core::events::Event::SessionCreated { workspace, .. } => Some(workspace.clone()),
                _ => None,
            })
            .unwrap_or_default();
        let mem_prompt = self.memory_prompt_for(core, &conn.target, &ws_hint);

        let res: RemoteEnsureOpenResult = conn
            .peer
            .call_typed(
                "session/ensure_open",
                json!({
                    "id": session_id,
                    "host_events": host_events,
                    "memory_prompt": mem_prompt,
                }),
            )
            .await?;

        if !res.missing_events.is_empty() {
            let _ = core.store.sync_envelopes(session_id, &res.missing_events);
            for env in &res.missing_events {
                odg_core::agent::record_session_event_model_usage(
                    &core.model_usage,
                    Some(session_id),
                    &res.meta.summary.provider,
                    &res.meta.summary.model,
                    &env.event,
                );
            }
        }
        conn.hydrated_sessions.lock_unpoisoned().insert(session_id.to_string());
        self.cache_session_meta(res.meta.clone());
        Ok(res.meta)
    }

    pub async fn call_session<T: DeserializeOwned>(
        self: &Arc<Self>,
        core: &Arc<AppCore<L>>,
        target: &RemoteTarget,
        session_id: &str,
        method: &str,
        params: Value,
    ) -> Result<(Arc<RemoteConn>, T), String> {
        let conn = self.ensure_connected(core, target).await?;
        let _ = self.ensure_session_hydrated(core, &conn, session_id).await?;
        let out = conn.peer.call_typed::<T>(method, params).await?;
        Ok((conn, out))
    }

    pub fn pty_write(self: &Arc<Self>, pty_id: &str, data: &str) -> Option<Result<(), String>> {
        let (conn_key, raw_id) = self.pty_owners.lock_unpoisoned().get(pty_id)?.clone();
        let conn = self
            .connections
            .lock_unpoisoned()
            .get(&conn_key)
            .and_then(|c| c.get().cloned())?;
        let payload = json!({ "pty_id": raw_id, "data": data });
        tokio::spawn(async move {
            let _ = conn.peer.call("pty/write", payload).await;
        });
        Some(Ok(()))
    }

    pub fn pty_resize(self: &Arc<Self>, pty_id: &str, cols: u16, rows: u16) -> Option<Result<(), String>> {
        let (conn_key, raw_id) = self.pty_owners.lock_unpoisoned().get(pty_id)?.clone();
        let conn = self
            .connections
            .lock_unpoisoned()
            .get(&conn_key)
            .and_then(|c| c.get().cloned())?;
        let payload = json!({ "pty_id": raw_id, "cols": cols, "rows": rows });
        tokio::spawn(async move {
            let _ = conn.peer.call("pty/resize", payload).await;
        });
        Some(Ok(()))
    }

    pub fn pty_clear(self: &Arc<Self>, pty_id: &str) -> bool {
        let Some((conn_key, raw_id)) = self.pty_owners.lock_unpoisoned().get(pty_id).cloned() else {
            return false;
        };
        if let Some(conn) = self
            .connections
            .lock_unpoisoned()
            .get(&conn_key)
            .and_then(|c| c.get().cloned())
        {
            tokio::spawn(async move {
                let _ = conn.peer.call("pty/clear", json!({ "pty_id": raw_id })).await;
            });
        }
        true
    }

    pub fn pty_close(self: &Arc<Self>, pty_id: &str) -> bool {
        let Some((conn_key, raw_id)) = self.pty_owners.lock_unpoisoned().remove(pty_id) else {
            return false;
        };
        if let Some(conn) = self
            .connections
            .lock_unpoisoned()
            .get(&conn_key)
            .and_then(|c| c.get().cloned())
        {
            tokio::spawn(async move {
                let _ = conn.peer.call("pty/close", json!({ "pty_id": raw_id })).await;
            });
        }
        true
    }

    pub fn register_remote_pty(&self, conn: &RemoteConn, raw_info: PtyInfo) -> PtyInfo {
        let raw_id = raw_info.id.clone();
        let wrapped = conn.wrap_pty_info(raw_info);
        self.pty_owners
            .lock_unpoisoned()
            .insert(wrapped.id.clone(), (conn.key.clone(), raw_id));
        wrapped
    }
}

struct HostClientHandler<L: Llm + 'static> {
    conn_seq: u64,
    conn_key: String,
    target: RemoteTarget,
    hub: Weak<RemoteHub<L>>,
    core: Weak<AppCore<L>>,
    stream_hub: Arc<HostStreamHub>,
}

impl<L: Llm + 'static> odg_core::remote::RpcHandler for HostClientHandler<L> {
    fn handle_request(
        &self,
        peer: Arc<odg_core::remote::RpcPeer>,
        method: String,
        params: Value,
    ) -> BoxFuture<'static, Result<Value, String>> {
        let core_weak = self.core.clone();
        let hub_weak = self.hub.clone();
        let target = self.target.clone();
        let stream_hub = self.stream_hub.clone();

        Box::pin(async move {
            let core = core_weak
                .upgrade()
                .ok_or_else(|| "desktop application is shutting down".to_string())?;
            match method.as_str() {
                "llm/stream" => stream_hub.run_stream(&*core.llm, peer, params, None).await,

                "host/web_search" => {
                    let query = params["query"].as_str().unwrap_or_default();
                    let Some(cfg) = core.settings.search() else {
                        let out = WireToolOutput {
                            content: "Web search is not configured on host.".to_string(),
                            is_error: true,
                            meta: Value::Null,
                            images: Vec::new(),
                        };
                        return serde_json::to_value(out).map_err(|e| e.to_string());
                    };
                    let found = odg_core::web::search(&cfg, query, &params["input"], &CancellationToken::new()).await;
                    let out = WireToolOutput {
                        content: found.content,
                        is_error: found.is_error,
                        meta: found.meta,
                        images: Vec::new(),
                    };
                    serde_json::to_value(out).map_err(|e| e.to_string())
                }

                "host/paint_image" => {
                    let prompt = params["prompt"].as_str().unwrap_or_default();
                    let shape = params["shape"].as_str().unwrap_or("square");
                    let high = params["high"].as_bool().unwrap_or(false);
                    let cfg = core
                        .settings
                        .painter()
                        .ok_or_else(|| "Painting is not configured on desktop host.".to_string())?;
                    let painted =
                        odg_core::imagegen::paint(&cfg, prompt, shape, high, &CancellationToken::new()).await?;
                    Ok(serialize_painted(&painted))
                }

                "host/memory_save" => {
                    let scope = match params["scope"].as_str() {
                        Some("global") => MemoryScope::Global,
                        _ => MemoryScope::Project,
                    };
                    let ws = params["workspace"].as_str().unwrap_or("/");
                    let content = params["content"].as_str().unwrap_or_default();
                    let mem_root = memory::memory_dir(&core.home);
                    let ns_key = target.grant_key(ws);
                    let out = match memory::append_entry(&mem_root, scope, Some(Path::new(&ns_key)), content) {
                        Ok(_) => WireToolOutput {
                            content: format!(
                                "Saved to {} memory.",
                                if scope == MemoryScope::Global {
                                    "global"
                                } else {
                                    "project"
                                }
                            ),
                            is_error: false,
                            meta: json!({ "scope": params["scope"], "content": content.trim() }),
                            images: Vec::new(),
                        },
                        Err(e) => WireToolOutput {
                            content: e,
                            is_error: true,
                            meta: Value::Null,
                            images: Vec::new(),
                        },
                    };
                    let prompt = hub_weak.upgrade().and_then(|h| h.memory_prompt_for(&core, &target, ws));
                    Ok(json!({
                        "output": out,
                        "memory_prompt": prompt,
                    }))
                }

                "host/memory_delete" => {
                    let scope = match params["scope"].as_str() {
                        Some("global") => MemoryScope::Global,
                        _ => MemoryScope::Project,
                    };
                    let ws = params["workspace"].as_str().unwrap_or("/");
                    let query = params["query"].as_str().unwrap_or_default();
                    let mem_root = memory::memory_dir(&core.home);
                    let ns_key = target.grant_key(ws);
                    let out = match memory::remove_matching(&mem_root, scope, Some(Path::new(&ns_key)), query) {
                        Ok((removed, _)) => WireToolOutput {
                            content: if removed == 0 {
                                format!("No memory lines matched `{query}`.")
                            } else {
                                format!("Removed {removed} matching memory line(s).")
                            },
                            is_error: false,
                            meta: json!({ "scope": params["scope"], "query": query.trim(), "removed": removed }),
                            images: Vec::new(),
                        },
                        Err(e) => WireToolOutput {
                            content: e,
                            is_error: true,
                            meta: Value::Null,
                            images: Vec::new(),
                        },
                    };
                    let prompt = hub_weak.upgrade().and_then(|h| h.memory_prompt_for(&core, &target, ws));
                    Ok(json!({
                        "output": out,
                        "memory_prompt": prompt,
                    }))
                }

                "host/mcp_call" => {
                    let name = params["name"].as_str().unwrap_or_default();
                    let res = core
                        .mcp
                        .call_for(None, name, &params["input"], &CancellationToken::new())
                        .await;
                    let images = res
                        .images
                        .into_iter()
                        .map(|(media_type, data)| odg_core::events::Image { media_type, data })
                        .collect();
                    let out = WireToolOutput {
                        content: res.content,
                        is_error: res.is_error,
                        meta: json!({ "mcp": true }),
                        images,
                    };
                    serde_json::to_value(out).map_err(|e| e.to_string())
                }

                _ => Err(format!("unknown host RPC method `{method}`")),
            }
        })
    }

    fn handle_notify(&self, _peer: Arc<odg_core::remote::RpcPeer>, topic: String, payload: Value) {
        if topic == "llm/cancel" {
            if let Some(req_id) = payload["request_id"].as_u64() {
                self.stream_hub.cancel(req_id);
            }
            return;
        }
        let Some(hub) = self.hub.upgrade() else { return };
        if hub.tunnels.handle_notify(&topic, &payload) {
            return;
        }
        let Some(core) = self.core.upgrade() else { return };

        match topic.as_str() {
            "remote/ui_event" => {
                let Ok(ev) = serde_json::from_value::<UiEvent>(payload) else {
                    return;
                };
                match &ev {
                    UiEvent::Log { session_id, envelope } => {
                        mirror_remote_envelope(&core, &hub, session_id, envelope);
                    }
                    UiEvent::Status { session_id, status } => {
                        if let Some(meta) = hub.session_meta.lock_unpoisoned().get_mut(session_id) {
                            meta.status = *status;
                        }
                    }
                    UiEvent::Stream { .. } => {}
                }
                let _ = core.events.send(ev);
            }
            "remote/grant_changed" => {
                if let (Some(ws), Some(grant), Some(added)) = (
                    payload["workspace"].as_str(),
                    payload["grant"].as_str(),
                    payload["added"].as_bool(),
                ) {
                    let grant_key = self.target.grant_key(ws);
                    if added {
                        let _ = core.grants.add_key(&grant_key, grant);
                    } else {
                        let _ = core.grants.remove(&grant_key, grant);
                    }
                }
            }
            "remote/pty_output" => {
                if let Ok(mut out) = serde_json::from_value::<PtyOutputPayload>(payload) {
                    let prefix = format!("rpty-{}-", self.conn_seq);
                    if !out.id.starts_with(&prefix) {
                        out.id = format!("{prefix}{}", out.id);
                    }
                    if let Some(cb) = hub.callbacks.lock_unpoisoned().as_ref() {
                        (cb.on_pty_output)(out);
                    }
                }
            }
            "remote/pty_exit" => {
                if let Ok(mut out) = serde_json::from_value::<PtyExitPayload>(payload) {
                    let prefix = format!("rpty-{}-", self.conn_seq);
                    if !out.id.starts_with(&prefix) {
                        out.id = format!("{prefix}{}", out.id);
                    }
                    if let Some(cb) = hub.callbacks.lock_unpoisoned().as_ref() {
                        (cb.on_pty_exit)(out);
                    }
                }
            }
            "remote/workspace_changed" => {
                if let Ok(changed) = serde_json::from_value::<WorkspaceChanged>(payload)
                    && let Some(cb) = hub.callbacks.lock_unpoisoned().as_ref()
                {
                    (cb.on_workspace_changed)(changed);
                }
            }
            "remote/runtime_progress" => {
                if let Ok(prog) = serde_json::from_value::<odg_core::runtime::Progress>(payload)
                    && let Some(cb) = hub.callbacks.lock_unpoisoned().as_ref()
                {
                    (cb.on_runtime_progress)(prog);
                }
            }
            _ => {}
        }
    }

    fn on_disconnect(&self, reason: String) {
        self.stream_hub.cancel_all();
        if let Some(hub) = self.hub.upgrade() {
            // A reader from an older generation may exit after reconnection.
            let mut connections = hub.connections.lock_unpoisoned();
            if !connections
                .get(&self.conn_key)
                .and_then(|cell| cell.get())
                .is_some_and(|conn| conn.conn_seq == self.conn_seq)
            {
                return;
            }
            connections.remove(&self.conn_key);
            hub.clear_connection_state(&self.conn_key);
            hub.last_errors
                .lock_unpoisoned()
                .insert(self.conn_key.clone(), (self.target.clone(), reason));
            drop(connections);
            hub.emit_status_changed();
        }
    }
}

fn mirror_remote_envelope<L: Llm + 'static>(
    core: &AppCore<L>,
    hub: &RemoteHub<L>,
    session_id: &str,
    envelope: &Envelope,
) {
    let _ = core.store.sync_envelopes(session_id, std::slice::from_ref(envelope));
    if let Ok(summary) = core.store.peek(session_id) {
        odg_core::agent::record_session_event_model_usage(
            &core.model_usage,
            Some(session_id),
            &summary.provider,
            &summary.model,
            &envelope.event,
        );
        let mut guard = hub.session_meta.lock_unpoisoned();
        if let Some(existing) = guard.get_mut(session_id) {
            existing.summary = summary;
        } else {
            guard.insert(
                session_id.to_string(),
                RemoteSessionMeta {
                    summary,
                    status: odg_core::agent::Status::Idle,
                    branch: None,
                    project_trusted: false,
                    untrusted_resources: Vec::new(),
                },
            );
        }
    }
}

pub fn posix_single_quote(raw: &str) -> String {
    format!("'{}'", raw.replace('\'', r"'\''"))
}

pub async fn discover_wsl_distros() -> Result<Vec<WslDistroInfo>, String> {
    #[cfg(not(windows))]
    {
        Ok(Vec::new())
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("wsl.exe");
        apply_no_window(&mut cmd);
        cmd.env("WSL_UTF8", "1");
        cmd.args(["--list", "--verbose"]);
        let out = tokio::time::timeout(Duration::from_secs(10), cmd.output())
            .await
            .map_err(|_| coded(ERR_WSL_UNAVAILABLE, "查询本机 WSL 发行版超时。"))?
            .map_err(|e| coded(ERR_WSL_UNAVAILABLE, format!("未检测到可用的 WSL（wsl.exe）：{e}")))?;
        let text = decode_wsl_output(&out.stdout);
        Ok(parse_wsl_list_verbose(&text))
    }
}

pub fn discover_ssh_hosts(extra_profiles: &[SavedRemoteProfile]) -> Vec<SshHostEntry> {
    let mut hosts = Vec::new();
    let user_home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    if let Some(home) = user_home {
        let cfg_path = home.join(".ssh").join("config");
        if let Ok(text) = std::fs::read_to_string(cfg_path) {
            hosts = parse_ssh_config(&text);
        }
    }
    for prof in extra_profiles {
        if let RemoteTarget::Ssh { destination, port } = &prof.target
            && !hosts.iter().any(|h| h.alias == *destination)
        {
            hosts.push(SshHostEntry {
                alias: destination.clone(),
                hostname: None,
                user: None,
                port: *port,
                proxy_jump: None,
            });
        }
    }
    hosts
}

pub async fn discover_containers(
    runtime: Option<ContainerRuntime>,
    via_wsl: Option<String>,
    via_ssh: Option<String>,
) -> Result<Vec<ContainerInfo>, String> {
    let runtimes = match runtime {
        Some(rt) => vec![rt],
        None => vec![ContainerRuntime::Docker, ContainerRuntime::Podman],
    };
    let mut all = Vec::new();
    let mut last_err = None;

    for rt in runtimes {
        let prog = rt.program();
        let mut cmd = if let Some(ssh) = via_ssh.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let mut c = Command::new("ssh");
            apply_no_window(&mut c);
            c.args(["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ssh]);
            c.arg(format!("{prog} ps --format json"));
            c
        } else if let Some(distro) = via_wsl.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            #[cfg(not(windows))]
            {
                let _ = distro;
                continue;
            }
            #[cfg(windows)]
            {
                let mut c = Command::new("wsl.exe");
                apply_no_window(&mut c);
                c.env("WSL_UTF8", "1");
                c.args(["-d", distro, "--exec", prog, "ps", "--format", "json"]);
                c
            }
        } else {
            let mut c = Command::new(prog);
            apply_no_window(&mut c);
            c.args(["ps", "--format", "json"]);
            c
        };
        cmd.stdin(Stdio::null());
        match tokio::time::timeout(Duration::from_secs(12), cmd.output()).await {
            Ok(Ok(out)) if out.status.success() => {
                let text = String::from_utf8_lossy(&out.stdout);
                all.extend(parse_container_ps_output(&text, rt));
            }
            Ok(Ok(out)) => {
                last_err = Some(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            Ok(Err(e)) => {
                last_err = Some(e.to_string());
            }
            Err(_) => {
                last_err = Some("timeout".to_string());
            }
        }
    }

    if all.is_empty()
        && runtime.is_some()
        && let Some(err) = last_err.filter(|s| !s.is_empty())
    {
        return Err(coded(ERR_CONTAINER_UNAVAILABLE, format!("无法列出运行中的容器：{err}")));
    }
    Ok(all)
}

/// Start a DevContainer for `local_workspace` (reading `.devcontainer/devcontainer.json`),
/// mounting the `odg-remote-tools` named cache volume so LSP & runtime downloads persist across rebuilds.
pub async fn start_devcontainer(
    local_workspace: &Path,
    runtime: ContainerRuntime,
) -> Result<(RemoteTarget, String), String> {
    let cfg_file = [
        local_workspace.join(".devcontainer").join("devcontainer.json"),
        local_workspace.join(".devcontainer.json"),
    ]
    .into_iter()
    .find(|p| p.is_file())
    .ok_or_else(|| "当前目录未找到 .devcontainer/devcontainer.json 配置文件。".to_string())?;

    let raw = std::fs::read_to_string(&cfg_file).map_err(|e| format!("读取 devcontainer.json 失败：{e}"))?;
    let cfg =
        parse_devcontainer_config(&raw).ok_or_else(|| "无法解析 devcontainer.json，请检查 JSONC 语法。".to_string())?;

    let prog = runtime.program();
    let folder_name = local_workspace
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "workspace".to_string());
    let slug: String = folder_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    let container_name = format!("odg-dev-{}", if slug.is_empty() { "app" } else { &slug });
    let remote_ws = cfg
        .workspace_folder
        .clone()
        .unwrap_or_else(|| format!("/workspaces/{folder_name}"));

    // Reuse already-running container with the same deterministic name if present.
    let mut inspect_cmd = Command::new(prog);
    apply_no_window(&mut inspect_cmd);
    inspect_cmd.args(["inspect", "-f", "{{.State.Running}}", &container_name]);
    if let Ok(out) = inspect_cmd.output().await
        && out.status.success()
        && String::from_utf8_lossy(&out.stdout).trim() == "true"
    {
        return Ok((
            RemoteTarget::Container {
                container: container_name,
                runtime,
                user: cfg.remote_user,
                image: cfg.image,
                via_wsl: None,
                via_ssh: None,
            },
            remote_ws,
        ));
    }

    let image_tag = if let Some(dockerfile) = &cfg.dockerfile {
        let base_dir = cfg_file.parent().unwrap_or(local_workspace);
        let df_path = base_dir.join(dockerfile);
        let ctx_dir = cfg
            .context
            .as_deref()
            .map(|c| base_dir.join(c))
            .unwrap_or_else(|| base_dir.to_path_buf());
        let built_tag = format!("{container_name}:latest");
        let mut build_cmd = Command::new(prog);
        apply_no_window(&mut build_cmd);
        build_cmd
            .args(["build", "-t", &built_tag, "-f"])
            .arg(&df_path)
            .arg(&ctx_dir);
        let out = build_cmd
            .output()
            .await
            .map_err(|e| coded(ERR_CONTAINER_UNAVAILABLE, format!("调用 {prog} build 失败：{e}")))?;
        if !out.status.success() {
            return Err(coded(
                ERR_CONTAINER_UNAVAILABLE,
                format!(
                    "构建 DevContainer 镜像失败：{}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ),
            ));
        }
        built_tag
    } else if let Some(img) = cfg.image.clone() {
        img
    } else {
        return Err("devcontainer.json 需包含 `image` 或 `build.dockerfile` 字段。".to_string());
    };

    let _ = Command::new(prog).args(["rm", "-f", &container_name]).output().await;

    let mut run_cmd = Command::new(prog);
    apply_no_window(&mut run_cmd);
    run_cmd.args(["run", "-d", "--name", &container_name]);
    run_cmd.args([
        "-v",
        &format!("{}:{remote_ws}", local_workspace.display()),
        "-v",
        "odg-remote-tools:/root/.odg",
        "-w",
        &remote_ws,
    ]);
    for extra in &cfg.run_args {
        run_cmd.arg(extra);
    }
    run_cmd.arg(&image_tag);
    run_cmd.args(["/bin/sh", "-c", "trap 'exit 0' TERM INT; while :; do sleep 3600; done"]);

    let out = run_cmd
        .output()
        .await
        .map_err(|e| coded(ERR_CONTAINER_UNAVAILABLE, format!("启动 DevContainer 容器失败：{e}")))?;
    if !out.status.success() {
        return Err(coded(
            ERR_CONTAINER_UNAVAILABLE,
            format!(
                "无法拉起容器 {container_name}：{}",
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        ));
    }

    Ok((
        RemoteTarget::Container {
            container: container_name,
            runtime,
            user: cfg.remote_user,
            image: Some(image_tag),
            via_wsl: None,
            via_ssh: None,
        },
        remote_ws,
    ))
}
