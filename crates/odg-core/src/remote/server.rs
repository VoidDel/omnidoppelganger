//! Headless remote execution daemon (`odg serve --stdio`): hosts native `Session<HostBridgedLlm>`,
//! workspace file explorer, Git, PTY shells, filesystem watcher, LSP, Python document runtime,
//! and TCP port-forwarding endpoints over a single multiplexed stdio RPC stream.

use std::collections::{BTreeMap, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_util::sync::CancellationToken;

use crate::agent::{Services, Session, Status, Tuning, UiEvent};
use crate::anthropic::{AnthropicClient, DEFAULT_BASE_URL};
use crate::events::{Attached, Decision, Envelope, Image, Reply, attach};
use crate::grants::GrantStore;
use crate::llm::Endpoint;
use crate::lsp::LspHub;
use crate::mcp::McpHub;
use crate::policy::Mode;
use crate::providers::Router;
use crate::pty::PtyHub;
use crate::remote::llm_bridge::{HostBridgedLlm, RpcHostToolBridge};
use crate::remote::rpc::{
    BoxFuture, PROTOCOL_VERSION, RemoteTunnelEndpoints, RpcHandler, RpcPeer, decode_base64, encode_base64,
};
use crate::remote::types::{
    RemoteBrowseView, RemoteDirEntry, RemoteReadyBanner, RemoteTarget, ServerConfigureParams, SyncedFile,
};
use crate::session::{NewSession, SessionLog, SessionStore, SessionSummary};
use crate::settings::{Settings, SettingsStore};
use crate::sync_ext::MutexExt;
use crate::tools::git_branch;
use crate::watcher::WorkspaceWatcher;
use crate::worktree;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteSessionMeta {
    pub summary: SessionSummary,
    pub status: Status,
    pub branch: Option<String>,
    pub project_trusted: bool,
    pub untrusted_resources: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteSessionSnapshot {
    pub meta: RemoteSessionMeta,
    pub events: Vec<Envelope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub abandoned_brief: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteEnsureOpenResult {
    pub meta: RemoteSessionMeta,
    pub missing_events: Vec<Envelope>,
}

fn safe_segment(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect::<String>()
        .trim_matches('.')
        .to_string()
}

fn sanitize_rel_path(rel: &str) -> Option<PathBuf> {
    let mut clean = PathBuf::new();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            _ => return None,
        }
    }
    (!clean.as_os_str().is_empty()).then_some(clean)
}

fn sync_directory_files(dest_root: &Path, files: &[SyncedFile]) {
    let _ = std::fs::remove_dir_all(dest_root);
    if files.is_empty() {
        return;
    }
    let _ = crate::fsutil::ensure_private_dir(dest_root);
    for item in files {
        let Some(rel) = sanitize_rel_path(&item.rel_path) else {
            continue;
        };
        let Ok(bytes) = decode_base64(&item.content_base64) else {
            continue;
        };
        let target = dest_root.join(rel);
        if let Some(parent) = target.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = crate::fsutil::write_private_atomically(&target, &bytes);
    }
}

pub struct RemoteServer {
    pub home: PathBuf,
    pub store: SessionStore,
    settings_store: Arc<SettingsStore>,
    settings: Arc<Mutex<Settings>>,
    grants: Arc<GrantStore>,
    mcp: Arc<McpHub>,
    lsp: Arc<LspHub>,
    pty: Arc<PtyHub>,
    watcher: Arc<WorkspaceWatcher>,
    llm: Arc<HostBridgedLlm>,
    direct_endpoints: Arc<Mutex<BTreeMap<String, Endpoint>>>,
    tool_bridge: Arc<RpcHostToolBridge>,
    tunnels: Arc<RemoteTunnelEndpoints>,
    sessions: Arc<Mutex<HashMap<String, Session<HostBridgedLlm>>>>,
    ui_tx: tokio::sync::mpsc::UnboundedSender<UiEvent>,
    peer: Mutex<Option<Arc<RpcPeer>>>,
    runtime: tokio::runtime::Handle,
}

impl RemoteServer {
    pub fn new(
        home: PathBuf,
        runtime: tokio::runtime::Handle,
    ) -> Result<(Arc<Self>, tokio::sync::mpsc::UnboundedReceiver<UiEvent>), String> {
        let _ = crate::fsutil::ensure_private_dir(&home);
        let store = SessionStore::new(home.join("sessions"));
        let settings_store = Arc::new(SettingsStore::new(&home));
        let settings = Arc::new(Mutex::new(Settings::default()));
        let grants = Arc::new(GrantStore::new(home.join("remote-grants.json")));
        let mcp = Arc::new(McpHub::new(home.join("mcp.json"), runtime.clone()));
        let lsp = Arc::new(LspHub::new(home.join("lsp")));
        let pty = Arc::new(PtyHub::new());
        let watcher = Arc::new(WorkspaceWatcher::new());
        let direct_endpoints: Arc<Mutex<BTreeMap<String, Endpoint>>> = Arc::new(Mutex::new(BTreeMap::new()));

        let direct_ep_lookup = direct_endpoints.clone();
        let anthropic_ep = direct_endpoints.clone();
        let direct_router = AnthropicClient::new(
            DEFAULT_BASE_URL.to_string(),
            Arc::new(move || {
                anthropic_ep
                    .lock_unpoisoned()
                    .get("anthropic")
                    .and_then(|e| e.key.clone())
            }),
        )
        .ok()
        .and_then(|anth| {
            Router::new(
                anth,
                Arc::new(move |prov: &str| {
                    direct_ep_lookup
                        .lock_unpoisoned()
                        .get(prov)
                        .cloned()
                        .unwrap_or(Endpoint {
                            base_url: String::new(),
                            key: None,
                        })
                }),
            )
            .ok()
        })
        .map(Arc::new);

        let llm = HostBridgedLlm::new(direct_router, direct_endpoints.clone());
        let tool_bridge = Arc::new(RpcHostToolBridge::new());
        let tunnels = Arc::new(RemoteTunnelEndpoints::new());
        let (ui_tx, ui_rx) = tokio::sync::mpsc::unbounded_channel();

        let srv = Arc::new(Self {
            store,
            settings_store,
            settings,
            grants: grants.clone(),
            mcp: mcp.clone(),
            lsp,
            pty,
            watcher,
            llm,
            direct_endpoints,
            tool_bridge,
            tunnels,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            ui_tx,
            peer: Mutex::new(None),
            home,
            runtime,
        });

        let weak_grant = Arc::downgrade(&srv);
        grants.set_change_listener(Arc::new(move |ws, grant, added| {
            let Some(s) = weak_grant.upgrade() else { return };
            let Some(peer) = s.peer.lock_unpoisoned().clone() else {
                return;
            };
            let payload = json!({ "workspace": ws, "grant": grant, "added": added });
            s.runtime.spawn(async move {
                let _ = peer.notify("remote/grant_changed", payload).await;
            });
        }));

        let weak_mcp = Arc::downgrade(&srv);
        mcp.set_extra_source(Arc::new(move |reserved| {
            let Some(s) = weak_mcp.upgrade() else {
                return Default::default();
            };
            let plugins_cfg = s.settings.lock_unpoisoned().plugins.clone();
            let trusted_ws: Vec<PathBuf> = s
                .loaded_sessions()
                .into_iter()
                .filter(|sess| sess.is_project_trusted())
                .map(|sess| PathBuf::from(sess.summary().workspace))
                .filter(|p| p.is_dir())
                .collect();
            let discovered = crate::plugins::discover_for_mcp_hub(&s.home, &trusted_ws, &plugins_cfg);
            crate::plugins::merged_mcp_servers(&discovered, None, reserved)
        }));
        mcp.reload();

        Ok((srv, ui_rx))
    }

    pub fn bind_peer(self: &Arc<Self>, peer: Arc<RpcPeer>, mut ui_rx: tokio::sync::mpsc::UnboundedReceiver<UiEvent>) {
        *self.peer.lock_unpoisoned() = Some(peer.clone());
        self.llm.bind_peer(peer.clone());
        self.tool_bridge.bind_peer(peer.clone());

        let event_peer = peer;
        self.runtime.spawn(async move {
            while let Some(ev) = ui_rx.recv().await {
                if let Ok(payload) = serde_json::to_value(&ev)
                    && event_peer.notify("remote/ui_event", payload).await.is_err()
                {
                    break;
                }
            }
        });
    }

    pub fn loaded_sessions(&self) -> Vec<Session<HostBridgedLlm>> {
        self.sessions.lock_unpoisoned().values().cloned().collect()
    }

    pub fn all_live(&self) -> HashMap<String, Session<HostBridgedLlm>> {
        let mut map: HashMap<String, Session<HostBridgedLlm>> = self.sessions.lock_unpoisoned().clone();
        for child in map.values().flat_map(Session::children).collect::<Vec<_>>() {
            map.entry(child.id().to_string()).or_insert(child);
        }
        map
    }

    pub fn active_turn_count(&self) -> usize {
        self.all_live().values().filter(|s| s.status() != Status::Idle).count()
    }

    pub fn shutdown(&self) {
        self.llm.clear_peer();
        for s in self.loaded_sessions() {
            s.kill_jobs();
        }
        self.pty.shutdown();
        self.watcher.stop();
        self.mcp.shutdown();
        self.lsp.shutdown();
    }

    fn host_skills_dir(&self) -> PathBuf {
        self.home.join("host-sync").join("skills")
    }

    fn wrap(&self, log: SessionLog) -> Result<Session<HostBridgedLlm>, String> {
        let settings_ref = self.settings.clone();
        let settings_store = self.settings_store.clone();
        let tuning = move |provider: &str, model: &str| {
            let s = settings_ref.lock_unpoisoned().clone();
            let window = settings_store.context_window(&s, provider, model).tokens;
            let (guardian, approval_wait) = (s.guardian_model(provider, model), s.approval_wait());
            Tuning {
                context_limit: s.context_limit_within(window),
                context_window: window,
                effort: s.effort,
                guardian,
                approval_wait,
            }
        };

        let confine_settings = self.settings.clone();
        let services = Services {
            grants: self.grants.clone(),
            mcp: Some(self.mcp.clone()),
            skills: Some(self.home.join("skills")),
            search: None,
            sandbox: Some(Arc::new(move || {
                let s = confine_settings.lock_unpoisoned();
                s.sandbox.then(|| s.sandbox_paths.iter().map(PathBuf::from).collect())
            })),
            chat: Some(self.home.join("闲谈")),
            runtime: Some(self.home.join("runtime")),
            painter: None,
            lsp: Some(self.lsp.clone()),
            model_usage: None,
        };

        let session = Session::new(
            log,
            self.llm.clone(),
            Arc::new(tuning),
            services,
            self.ui_tx.clone(),
            self.runtime.clone(),
        )
        .map_err(|e| e.to_string())?;

        session.set_host_bridge(self.tool_bridge.clone());
        let synced_skills = self.host_skills_dir();
        if synced_skills.is_dir() {
            session.set_extra_user_skills(Some(synced_skills));
        }

        let plugin_home = self.home.clone();
        let plugin_settings = self.settings.clone();
        session.set_plugin_source(Arc::new(move || {
            let s = plugin_settings.lock_unpoisoned();
            Some(crate::plugins::PluginStateSnapshot {
                home: plugin_home.clone(),
                settings: s.plugins.clone(),
                sources: s.plugin_sources.clone(),
            })
        }));

        if let Some(main_id) = session.aside().map(str::to_string) {
            let (sessions, store) = (self.sessions.clone(), self.store.clone());
            session.set_brief_source(Arc::new(move || {
                let live = sessions.lock_unpoisoned().get(&main_id).cloned();
                let (title, status, events) = match live {
                    Some(main) => (main.summary().title, main.status(), main.snapshot()),
                    None => {
                        let evs = store.read(&main_id).ok()?;
                        (crate::session::summarize(&evs).title, Status::Idle, evs)
                    }
                };
                Some(crate::aside::brief(&title, status, &events))
            }));
        }

        Ok(session)
    }

    fn live(&self, id: &str) -> Result<Session<HostBridgedLlm>, String> {
        if let Some(existing) = self.all_live().get(id).cloned() {
            return Ok(existing);
        }
        let log = self.store.open(id).map_err(|e| e.to_string())?;
        let session = self.wrap(log)?;
        self.sessions.lock_unpoisoned().insert(id.to_string(), session.clone());
        Ok(session)
    }

    fn meta(&self, session: &Session<HostBridgedLlm>) -> RemoteSessionMeta {
        let summary = session.summary();
        let ws = Path::new(&summary.workspace);
        let branch = git_branch(ws);
        let project_trusted = session.is_project_trusted();
        let untrusted_resources = session.untrusted_project_resources();
        RemoteSessionMeta {
            summary,
            status: session.status(),
            branch,
            project_trusted,
            untrusted_resources,
        }
    }

    fn snapshot(&self, session: &Session<HostBridgedLlm>, abandoned_brief: Option<String>) -> RemoteSessionSnapshot {
        RemoteSessionSnapshot {
            meta: self.meta(session),
            events: session.snapshot(),
            abandoned_brief,
        }
    }

    fn configure(&self, params: ServerConfigureParams) -> Result<Value, String> {
        *self.settings.lock_unpoisoned() = params.settings;
        let _ = self.grants.replace_all(params.grants);
        sync_directory_files(&self.host_skills_dir(), &params.host_skills);
        sync_directory_files(&self.home.join("host-sync").join("prompts"), &params.host_prompts);
        self.tool_bridge.update_capabilities(
            params.search_available,
            params.painter_id,
            params.memory_enabled,
            params.host_mcp_specs,
        );

        {
            let mut eps = self.direct_endpoints.lock_unpoisoned();
            eps.clear();
            for (prov, (base_url, key)) in params.direct_providers {
                eps.insert(prov, Endpoint { base_url, key });
            }
        }

        let synced_skills = self.host_skills_dir();
        let extra_dir = synced_skills.is_dir().then_some(synced_skills);
        for s in self.loaded_sessions() {
            s.set_extra_user_skills(extra_dir.clone());
        }

        // Apply explicitly authorized CLI environment keys in-memory only (never written to disk).
        const ALLOWED_CLI_ENVS: &[&str] = &[
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "OPENAI_API_KEY",
            "CODEX_API_KEY",
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "CURSOR_API_KEY",
            "XAI_API_KEY",
            "GROK_API_KEY",
            "OPENCODE_API_KEY",
        ];
        for (k, v) in &params.injected_env {
            if ALLOWED_CLI_ENVS.contains(&k.as_str()) && !v.trim().is_empty() {
                // SAFETY: `odg serve` only sets explicitly allowlisted CLI key env vars on its dedicated config handler.
                unsafe {
                    std::env::set_var(k, v);
                }
            }
        }

        self.mcp.reload();
        Ok(json!({ "ok": true }))
    }

    fn browse(&self, path: Option<&str>, show_hidden: bool) -> Result<RemoteBrowseView, String> {
        let home_dir = dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"));
        let requested = path
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir.clone());
        let resolved = requested.canonicalize().unwrap_or(requested);
        if !resolved.is_dir() {
            return Err(format!("{} 不是有效目录。", resolved.display()));
        }
        let mut entries = Vec::new();
        let read_dir = std::fs::read_dir(&resolved).map_err(|e| format!("无法读取目录 {}：{e}", resolved.display()))?;
        for item in read_dir.flatten() {
            let name = item.file_name().to_string_lossy().into_owned();
            if !show_hidden && name.starts_with('.') {
                continue;
            }
            let is_dir = item.metadata().is_ok_and(|m| m.is_dir());
            entries.push(RemoteDirEntry {
                path: item.path().to_string_lossy().into_owned(),
                name,
                is_dir,
            });
        }
        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        let has_devcontainer = resolved.join(".devcontainer").join("devcontainer.json").is_file()
            || resolved.join(".devcontainer.json").is_file();
        let parent = resolved.parent().map(|p| p.to_string_lossy().into_owned());
        Ok(RemoteBrowseView {
            path: resolved.to_string_lossy().into_owned(),
            parent,
            home: home_dir.to_string_lossy().into_owned(),
            entries,
            has_devcontainer,
        })
    }
}

impl RpcHandler for RemoteServer {
    fn handle_request(
        &self,
        peer: Arc<RpcPeer>,
        method: String,
        params: Value,
    ) -> BoxFuture<'static, Result<Value, String>> {
        // Clone lightweight `Arc` handles via raw fields? Better: wrap handler in `ServerRpcAdapter(Arc<RemoteServer>)`.
        let _ = (peer, method, params);
        Box::pin(async { Err("use ServerRpcAdapter".to_string()) })
    }
}

pub struct ServerRpcAdapter(pub Arc<RemoteServer>);

impl RpcHandler for ServerRpcAdapter {
    fn handle_request(
        &self,
        peer: Arc<RpcPeer>,
        method: String,
        params: Value,
    ) -> BoxFuture<'static, Result<Value, String>> {
        let srv = self.0.clone();
        Box::pin(async move { dispatch_request(srv, peer, &method, params).await })
    }

    fn handle_notify(&self, _peer: Arc<RpcPeer>, topic: String, payload: Value) {
        if topic == "llm/delta" {
            self.0.llm.handle_delta_notify(&payload);
            return;
        }
        self.0.tunnels.handle_notify(&topic, &payload);
    }
}

async fn dispatch_request(
    srv: Arc<RemoteServer>,
    peer: Arc<RpcPeer>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let str_arg = |k: &str| {
        params[k]
            .as_str()
            .ok_or_else(|| format!("missing `{k}` parameter for `{method}`"))
            .map(str::to_string)
    };

    match method {
        "server/ping" => Ok(json!({
            "ok": true,
            "active_turns": srv.active_turn_count(),
            "version": env!("CARGO_PKG_VERSION"),
        })),

        "server/configure" => {
            let cfg: ServerConfigureParams =
                serde_json::from_value(params).map_err(|e| format!("invalid configure payload: {e}"))?;
            tokio::task::spawn_blocking(move || srv.configure(cfg))
                .await
                .map_err(|e| e.to_string())?
        }

        "fs/browse" => {
            let path = params["path"].as_str().map(str::to_string);
            let show_hidden = params["show_hidden"].as_bool().unwrap_or(false);
            let view = tokio::task::spawn_blocking(move || srv.browse(path.as_deref(), show_hidden))
                .await
                .map_err(|e| e.to_string())??;
            serde_json::to_value(view).map_err(|e| e.to_string())
        }

        "fs/stage_upload" => {
            let session_id = safe_segment(&str_arg("session_id")?);
            let raw_name = str_arg("name")?;
            let safe_name = {
                let n = safe_segment(&raw_name);
                if n.is_empty() { "attachment.bin".to_string() } else { n }
            };
            let bytes = decode_base64(params["data_base64"].as_str().unwrap_or_default())?;
            let attached = tokio::task::spawn_blocking(move || -> Result<Attached, String> {
                let dir = srv.home.join("uploads").join(if session_id.is_empty() {
                    "shared".to_string()
                } else {
                    session_id
                });
                crate::fsutil::ensure_private_dir(&srv.home.join("uploads")).map_err(|e| e.to_string())?;
                crate::fsutil::ensure_private_dir(&dir).map_err(|e| e.to_string())?;
                let target = dir.join(safe_name);
                crate::fsutil::write_private_atomically(&target, &bytes).map_err(|e| e.to_string())?;
                attach(&target).map_err(|why| format!("cannot attach uploaded file: {why}"))
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(attached).map_err(|e| e.to_string())
        }

        "fs/read_bytes" => {
            let id = str_arg("session_id")?;
            let path = str_arg("path")?;
            let snapshot = params["snapshot"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let max_bytes = params["max_bytes"].as_u64().unwrap_or(50 * 1024 * 1024);
            let bytes = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
                let session = srv.live(&id)?;
                if let Some(snap) = snapshot {
                    if !session.has_artifact_snapshot(&path, &snap) {
                        return Err("这个历史版本不属于当前会话。".to_string());
                    }
                    return session.snapshot_bytes(&snap);
                }
                let ws = PathBuf::from(session.summary().workspace);
                let resolved = crate::tools::resolve(&ws, &path);
                if !crate::tools::inside_workspace(&ws, &resolved) && !session.has_session_file(&path) {
                    return Err("不允许读取洞府范围之外的未关联文件。".to_string());
                }
                let meta = std::fs::metadata(&resolved).map_err(|e| format!("无法读取文件：{e}"))?;
                if meta.len() > max_bytes {
                    return Err(format!("文件体积（{} 字节）超过传输上限。", meta.len()));
                }
                std::fs::read(&resolved).map_err(|e| format!("读取远端文件失败：{e}"))
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(json!({ "bytes_base64": encode_base64(&bytes) }))
        }

        "session/create" => {
            let ws_raw = str_arg("workspace")?;
            let isolated = params["isolated"].as_bool().unwrap_or(false);
            let provider = str_arg("provider")?;
            let model = str_arg("model")?;
            let mode: Mode = serde_json::from_value(params["mode"].clone()).unwrap_or_default();
            let effort = params["effort"].as_str().map(str::to_string);
            let schedule = params["schedule"].as_str().map(str::to_string);
            let target: RemoteTarget =
                serde_json::from_value(params["target"].clone()).map_err(|e| format!("invalid target: {e}"))?;
            let memory_prompt = params["memory_prompt"].as_str().map(str::to_string);

            let snap = tokio::task::spawn_blocking(move || -> Result<RemoteSessionSnapshot, String> {
                let ws_path = PathBuf::from(&ws_raw);
                if !ws_path.is_dir() {
                    return Err(format!("远端目录不存在或不可访问：{}", ws_path.display()));
                }
                let canonical_ws = ws_path.canonicalize().unwrap_or(ws_path);
                let (session_ws, made) = if isolated {
                    let (wt_ws, wt) = worktree::create(&canonical_ws, &srv.home.join("worktrees"))?;
                    (wt_ws, Some(wt))
                } else {
                    (canonical_ws, None)
                };
                let new = NewSession {
                    workspace: &session_ws,
                    provider: &provider,
                    model: &model,
                    parent: None,
                    worktree: made.clone(),
                    schedule: schedule.as_deref(),
                    aside: None,
                };
                let log = srv.store.create_with_remote(new, Some(target)).map_err(|err| {
                    if let Some(wt) = &made {
                        let _ = worktree::remove(wt);
                    }
                    err.to_string()
                })?;
                let session = srv.wrap(log)?;
                let _ = session.set_mode(mode);
                if let Some(eff) = effort {
                    let _ = session.set_effort(&eff);
                }
                session.set_memory_prompt_override(memory_prompt);
                srv.sessions
                    .lock_unpoisoned()
                    .insert(session.id().to_string(), session.clone());
                if session.is_project_trusted() {
                    srv.mcp.reload();
                }
                Ok(srv.snapshot(&session, None))
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(snap).map_err(|e| e.to_string())
        }

        "session/ensure_open" => {
            let id = str_arg("id")?;
            let host_events: Vec<Envelope> = serde_json::from_value(params["host_events"].clone()).unwrap_or_default();
            let memory_prompt = params["memory_prompt"].as_str().map(str::to_string);

            let res = tokio::task::spawn_blocking(move || -> Result<RemoteEnsureOpenResult, String> {
                let host_len = host_events.len();
                if !host_events.is_empty() && !srv.all_live().contains_key(&id) {
                    let _ = srv.store.sync_envelopes(&id, &host_events).map_err(|e| e.to_string())?;
                }
                let session = srv.live(&id)?;
                if memory_prompt.is_some() {
                    session.set_memory_prompt_override(memory_prompt);
                }
                let all = session.snapshot();
                let missing_events = if all.len() > host_len {
                    all[host_len..].to_vec()
                } else {
                    Vec::new()
                };
                Ok(RemoteEnsureOpenResult {
                    meta: srv.meta(&session),
                    missing_events,
                })
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }

        "session/send" => {
            let id = str_arg("id")?;
            let text = params["text"].as_str().unwrap_or_default().to_string();
            let images: Vec<Image> = serde_json::from_value(params["images"].clone()).unwrap_or_default();
            let files: Vec<Attached> = serde_json::from_value(params["files"].clone()).unwrap_or_default();
            let memory_prompt = params["memory_prompt"].as_str().map(str::to_string);
            let started = tokio::task::spawn_blocking(move || -> Result<bool, String> {
                let session = srv.live(&id)?;
                if memory_prompt.is_some() {
                    session.set_memory_prompt_override(memory_prompt);
                }
                Ok(session.send_with(text, images, files))
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(json!({ "started": started }))
        }

        "session/resolve_approval" => {
            let id = str_arg("id")?;
            let tool_use_id = str_arg("tool_use_id")?;
            let decision: Decision = serde_json::from_value(params["decision"].clone()).map_err(|e| e.to_string())?;
            let ok = tokio::task::spawn_blocking(move || -> Result<bool, String> {
                Ok(srv.live(&id)?.resolve_approval(&tool_use_id, decision))
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(json!({ "ok": ok }))
        }

        "session/answer_questions" => {
            let id = str_arg("id")?;
            let tool_use_id = str_arg("tool_use_id")?;
            let answers: Option<Vec<Reply>> = serde_json::from_value(params["answers"].clone()).unwrap_or(None);
            let ok = tokio::task::spawn_blocking(move || -> Result<bool, String> {
                Ok(srv.live(&id)?.answer_questions(&tool_use_id, answers))
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(json!({ "ok": ok }))
        }

        "session/set_mode" => {
            let id = str_arg("id")?;
            let mode: Mode = serde_json::from_value(params["mode"].clone()).map_err(|e| e.to_string())?;
            let meta = tokio::task::spawn_blocking(move || -> Result<RemoteSessionMeta, String> {
                let s = srv.live(&id)?;
                s.set_mode(mode)?;
                Ok(srv.meta(&s))
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(meta).map_err(|e| e.to_string())
        }

        "session/set_model" => {
            let id = str_arg("id")?;
            let provider = str_arg("provider")?;
            let model = str_arg("model")?;
            let meta = tokio::task::spawn_blocking(move || -> Result<RemoteSessionMeta, String> {
                let s = srv.live(&id)?;
                s.set_model(&provider, &model)?;
                Ok(srv.meta(&s))
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(meta).map_err(|e| e.to_string())
        }

        "session/set_effort" => {
            let id = str_arg("id")?;
            let effort = str_arg("effort")?;
            let meta = tokio::task::spawn_blocking(move || -> Result<RemoteSessionMeta, String> {
                let s = srv.live(&id)?;
                s.set_effort(&effort)?;
                Ok(srv.meta(&s))
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(meta).map_err(|e| e.to_string())
        }

        "session/rename" => {
            let id = str_arg("id")?;
            let title = params["title"].as_str().unwrap_or_default().to_string();
            let meta = tokio::task::spawn_blocking(move || -> Result<RemoteSessionMeta, String> {
                let s = srv.live(&id)?;
                s.rename(&title)?;
                Ok(srv.meta(&s))
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(meta).map_err(|e| e.to_string())
        }

        "session/set_trust" => {
            let id = str_arg("id")?;
            let trusted = params["trusted"].as_bool().unwrap_or(false);
            let meta = tokio::task::spawn_blocking(move || -> Result<RemoteSessionMeta, String> {
                let s = srv.live(&id)?;
                s.set_project_trust(trusted)?;
                srv.mcp.reload();
                Ok(srv.meta(&s))
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(meta).map_err(|e| e.to_string())
        }

        "session/cancel" => {
            let id = str_arg("id")?;
            if let Some(s) = srv.all_live().get(&id) {
                s.cancel();
            }
            Ok(json!({ "ok": true }))
        }

        "session/deliver_queued" => {
            let id = str_arg("id")?;
            let ok = srv.all_live().get(&id).is_some_and(Session::deliver_queued);
            Ok(json!({ "ok": ok }))
        }

        "session/remove_queued" => {
            let id = str_arg("id")?;
            let index = params["index"]
                .as_u64()
                .ok_or("missing `index` for `session/remove_queued`")? as usize;
            let ok = srv.all_live().get(&id).is_some_and(|s| s.remove_queued(index));
            Ok(json!({ "ok": ok }))
        }

        "session/compact" => {
            let id = str_arg("id")?;
            let focus = params["focus"].as_str().map(str::to_string);
            let s = tokio::task::spawn_blocking({
                let srv = srv.clone();
                move || srv.live(&id)
            })
            .await
            .map_err(|e| e.to_string())??;
            let tokens = s.compact_now_with(focus).await?;
            Ok(json!({ "tokens_before": tokens }))
        }

        "session/undo" => {
            let id = str_arg("id")?;
            let turn = params["turn"].as_u64().ok_or("missing `turn` for `session/undo`")?;
            let outcome = tokio::task::spawn_blocking(move || -> Result<crate::undo::Outcome, String> {
                srv.live(&id)?.undo(turn)
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(json!({ "restored": outcome.restored, "skipped": outcome.skipped }))
        }

        "session/land" => {
            let id = str_arg("id")?;
            let landed = tokio::task::spawn_blocking(move || -> Result<worktree::Landed, String> {
                let session = srv.live(&id)?;
                let summary = session.summary();
                let made = summary
                    .worktree
                    .ok_or_else(|| "这个分身不在独立工作树里。".to_string())?;
                if !session.is_idle_tree() {
                    return Err("分身仍在运行，请等待或中止后再合入。".to_string());
                }
                let msg = format!(
                    "odg: {}",
                    if summary.title.is_empty() {
                        "work of a session"
                    } else {
                        &summary.title
                    }
                );
                worktree::land(&made, &msg)
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(landed).map_err(|e| e.to_string())
        }

        "session/fork" => {
            let id = str_arg("id")?;
            let before = params["before_turn"].as_u64();
            let snap = tokio::task::spawn_blocking(move || -> Result<RemoteSessionSnapshot, String> {
                let source = srv.live(&id)?;
                let source_events = source.snapshot();
                let brief = before.and_then(|t| crate::export::abandoned_branch_brief(&source_events, t));
                let log = srv.store.fork(&source_events, before).map_err(|e| e.to_string())?;
                let forked = srv.wrap(log)?;
                srv.sessions
                    .lock_unpoisoned()
                    .insert(forked.id().to_string(), forked.clone());
                Ok(srv.snapshot(&forked, brief))
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(snap).map_err(|e| e.to_string())
        }

        "session/delete" => {
            let id = str_arg("id")?;
            tokio::task::spawn_blocking(move || -> Result<(), String> {
                srv.pty.close_session(&id);
                let made = srv
                    .sessions
                    .lock_unpoisoned()
                    .remove(&id)
                    .map(|s| {
                        s.kill_jobs();
                        s.summary().worktree
                    })
                    .or_else(|| srv.store.peek_idle(&id).ok().map(|s| s.worktree))
                    .flatten();
                let _ = srv.store.delete(&id);
                if let Some(wt) = made {
                    let _ = worktree::remove(&wt);
                }
                Ok(())
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(json!({ "ok": true }))
        }

        "session/aside_start" => {
            let id = str_arg("id")?;
            let snap = tokio::task::spawn_blocking(move || -> Result<RemoteSessionSnapshot, String> {
                let main = srv.live(&id)?;
                let existing = srv
                    .all_live()
                    .values()
                    .find(|s| s.aside() == Some(id.as_str()))
                    .cloned();
                if let Some(aside) = existing {
                    return Ok(srv.snapshot(&aside, None));
                }
                let summary = main.summary();
                let new = NewSession {
                    workspace: Path::new(&summary.workspace),
                    provider: &summary.provider,
                    model: &summary.model,
                    parent: None,
                    worktree: None,
                    schedule: None,
                    aside: Some(&id),
                };
                let log = srv
                    .store
                    .create_with_remote(new, summary.remote)
                    .map_err(|e| e.to_string())?;
                let aside = srv.wrap(log)?;
                let _ = aside.set_mode(Mode::Auto);
                if let Some(eff) = summary.effort {
                    let _ = aside.set_effort(&eff);
                }
                srv.sessions
                    .lock_unpoisoned()
                    .insert(aside.id().to_string(), aside.clone());
                Ok(srv.snapshot(&aside, None))
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(snap).map_err(|e| e.to_string())
        }

        "session/restore_artifact" => {
            let id = str_arg("id")?;
            let path = str_arg("path")?;
            let snapshot = str_arg("snapshot")?;
            let version = params["version"].as_u64().unwrap_or(1) as u32;
            let restored = tokio::task::spawn_blocking(move || -> Result<crate::agent::RestoredArtifact, String> {
                srv.live(&id)?.restore_artifact(&path, &snapshot, version)
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(restored).map_err(|e| e.to_string())
        }

        "session/save_artifact_copy" => {
            let id = str_arg("id")?;
            let path = str_arg("path")?;
            let snapshot = str_arg("snapshot")?;
            let version = params["version"].as_u64().unwrap_or(1) as u32;
            let saved = tokio::task::spawn_blocking(move || -> Result<String, String> {
                srv.live(&id)?.save_artifact_copy(&path, &snapshot, version)
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(Value::String(saved))
        }

        "session/auto_title" => {
            let id = str_arg("id")?;
            let session = srv.all_live().get(&id).cloned();
            if let Some(sess) = session {
                let _ = sess.auto_title().await;
            }
            Ok(json!({ "ok": true }))
        }

        // Workbench
        "workbench/list_dir" => {
            let id = str_arg("id")?;
            let path = params["path"].as_str().unwrap_or_default().to_string();
            let show_hidden = params["show_hidden"].as_bool().unwrap_or(false);
            let show_ignored = params["show_ignored"].as_bool().unwrap_or(false);
            let rows = tokio::task::spawn_blocking(move || -> Result<Vec<crate::explorer::TreeEntry>, String> {
                let ws = PathBuf::from(srv.live(&id)?.summary().workspace);
                crate::explorer::list_directory(&ws, &path, show_hidden, show_ignored)
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(rows).map_err(|e| e.to_string())
        }

        "workbench/search_files" => {
            let id = str_arg("id")?;
            let query = params["query"].as_str().unwrap_or_default().to_string();
            let limit = params["limit"]
                .as_u64()
                .map(|n| n as usize)
                .unwrap_or(crate::explorer::DEFAULT_SEARCH_LIMIT);
            let rows = tokio::task::spawn_blocking(move || -> Result<Vec<crate::explorer::FoundFile>, String> {
                let ws = PathBuf::from(srv.live(&id)?.summary().workspace);
                crate::explorer::search_files(&ws, &query, limit)
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(rows).map_err(|e| e.to_string())
        }

        "workbench/read_file" => {
            let id = str_arg("id")?;
            let path = str_arg("path")?;
            let view = tokio::task::spawn_blocking(move || -> Result<crate::explorer::FileView, String> {
                let ws = PathBuf::from(srv.live(&id)?.summary().workspace);
                crate::explorer::read_file_view(&ws, &path)
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(view).map_err(|e| e.to_string())
        }

        "workbench/create_entry" => {
            let id = str_arg("id")?;
            let path = str_arg("path")?;
            let is_dir = params["is_dir"].as_bool().unwrap_or(false);
            let created = tokio::task::spawn_blocking(move || -> Result<String, String> {
                let ws = PathBuf::from(srv.live(&id)?.summary().workspace);
                crate::explorer::create_entry(&ws, &path, is_dir)
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(Value::String(created))
        }

        "workbench/rename_entry" => {
            let id = str_arg("id")?;
            let from = str_arg("from")?;
            let to = str_arg("to")?;
            let renamed = tokio::task::spawn_blocking(move || -> Result<String, String> {
                let ws = PathBuf::from(srv.live(&id)?.summary().workspace);
                crate::explorer::rename_entry(&ws, &from, &to)
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(Value::String(renamed))
        }

        "workbench/delete_entry" => {
            let id = str_arg("id")?;
            let path = str_arg("path")?;
            tokio::task::spawn_blocking(move || -> Result<(), String> {
                let ws = PathBuf::from(srv.live(&id)?.summary().workspace);
                crate::explorer::delete_entry(&ws, &path)
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(Value::Null)
        }

        "workbench/watch" => {
            let target_ws = match params["id"].as_str().filter(|s| !s.is_empty()) {
                Some(sid) => {
                    let sid = sid.to_string();
                    let srv_ws = srv.clone();
                    Some(
                        tokio::task::spawn_blocking(move || -> Result<PathBuf, String> {
                            Ok(PathBuf::from(srv_ws.live(&sid)?.summary().workspace))
                        })
                        .await
                        .map_err(|e| e.to_string())??,
                    )
                }
                None => None,
            };
            let watch_peer = peer.clone();
            let rt = srv.runtime.clone();
            srv.watcher.watch(target_ws, rt.clone(), move |changed| {
                let p = watch_peer.clone();
                if let Ok(val) = serde_json::to_value(changed) {
                    rt.spawn(async move {
                        let _ = p.notify("remote/workspace_changed", val).await;
                    });
                }
            })?;
            Ok(Value::Null)
        }

        // Git
        "git/status" => {
            let id = str_arg("id")?;
            let repo = params["repo"].as_str().map(str::to_string);
            let out = tokio::task::spawn_blocking(move || -> Result<crate::git::GitStatus, String> {
                let s = srv.live(&id)?;
                let ws = PathBuf::from(s.summary().workspace);
                crate::git::status_for_with_trust(&ws, repo.as_deref(), s.is_project_trusted())
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "git/diff" => {
            let id = str_arg("id")?;
            let path = str_arg("path")?;
            let stage: crate::git::DiffStage =
                serde_json::from_value(params["stage"].clone()).map_err(|e| e.to_string())?;
            let commit = params["commit"].as_str().map(str::to_string);
            let repo = params["repo"].as_str().map(str::to_string);
            let out = tokio::task::spawn_blocking(move || -> Result<crate::git::GitDiffView, String> {
                let s = srv.live(&id)?;
                let ws = PathBuf::from(s.summary().workspace);
                let repo_dir = crate::git::resolve_repo_dir(&ws, repo.as_deref())?;
                crate::git::diff_with_trust(&repo_dir, &path, stage, commit.as_deref(), s.is_project_trusted())
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "git/stage" | "git/unstage" | "git/discard" => {
            let id = str_arg("id")?;
            let paths: Vec<String> = serde_json::from_value(params["paths"].clone()).unwrap_or_default();
            let repo = params["repo"].as_str().map(str::to_string);
            let op = method.to_string();
            let out = tokio::task::spawn_blocking(move || -> Result<crate::git::GitStatus, String> {
                let s = srv.live(&id)?;
                let trusted = s.is_project_trusted();
                let ws = PathBuf::from(s.summary().workspace);
                let repo_dir = crate::git::resolve_repo_dir(&ws, repo.as_deref())?;
                match op.as_str() {
                    "git/stage" => crate::git::stage_with_trust(&repo_dir, &paths, trusted)?,
                    "git/unstage" => crate::git::unstage_with_trust(&repo_dir, &paths, trusted)?,
                    _ => crate::git::discard_with_trust(&repo_dir, &paths, trusted)?,
                }
                crate::git::status_for_with_trust(&ws, repo.as_deref(), trusted)
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "git/stage_hunk" | "git/unstage_hunk" | "git/discard_hunk" => {
            let id = str_arg("id")?;
            let selection: crate::git::HunkSelection = serde_json::from_value(params["selection"].clone())
                .map_err(|e| format!("invalid hunk selection: {e}"))?;
            let repo = params["repo"].as_str().map(str::to_string);
            let op = method.to_string();
            let out = tokio::task::spawn_blocking(move || -> Result<crate::git::GitStatus, String> {
                let s = srv.live(&id)?;
                let trusted = s.is_project_trusted();
                let ws = PathBuf::from(s.summary().workspace);
                let repo_dir = crate::git::resolve_repo_dir(&ws, repo.as_deref())?;
                match op.as_str() {
                    "git/stage_hunk" => crate::git::stage_hunk_with_trust(&repo_dir, &selection, trusted)?,
                    "git/unstage_hunk" => crate::git::unstage_hunk_with_trust(&repo_dir, &selection, trusted)?,
                    _ => crate::git::discard_hunk_with_trust(&repo_dir, &selection, trusted)?,
                }
                crate::git::status_for_with_trust(&ws, repo.as_deref(), trusted)
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "git/discard_all" => {
            let id = str_arg("id")?;
            let repo = params["repo"].as_str().map(str::to_string);
            let out = tokio::task::spawn_blocking(move || -> Result<crate::git::GitStatus, String> {
                let s = srv.live(&id)?;
                let trusted = s.is_project_trusted();
                let ws = PathBuf::from(s.summary().workspace);
                let repo_dir = crate::git::resolve_repo_dir(&ws, repo.as_deref())?;
                crate::git::discard_all_with_trust(&repo_dir, trusted)?;
                crate::git::status_for_with_trust(&ws, repo.as_deref(), trusted)
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "git/commit" => {
            let id = str_arg("id")?;
            let message = str_arg("message")?;
            let stage_all = params["stage_all"].as_bool().unwrap_or(false);
            let repo = params["repo"].as_str().map(str::to_string);
            let out = tokio::task::spawn_blocking(move || -> Result<crate::git::GitCommitResult, String> {
                let s = srv.live(&id)?;
                let ws = PathBuf::from(s.summary().workspace);
                let repo_dir = crate::git::resolve_repo_dir(&ws, repo.as_deref())?;
                crate::git::commit_with_trust(&repo_dir, &message, stage_all, s.is_project_trusted())
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "git/branches" => {
            let id = str_arg("id")?;
            let repo = params["repo"].as_str().map(str::to_string);
            let out = tokio::task::spawn_blocking(move || -> Result<Vec<crate::git::GitBranch>, String> {
                let s = srv.live(&id)?;
                let ws = PathBuf::from(s.summary().workspace);
                let repo_dir = crate::git::resolve_repo_dir(&ws, repo.as_deref())?;
                crate::git::branches(&repo_dir)
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "git/checkout" => {
            let id = str_arg("id")?;
            let branch = str_arg("branch")?;
            let create = params["create"].as_bool().unwrap_or(false);
            let repo = params["repo"].as_str().map(str::to_string);
            let out = tokio::task::spawn_blocking(move || -> Result<RemoteSessionMeta, String> {
                let s = srv.live(&id)?;
                if s.summary().worktree.is_some() && repo.as_deref().is_none_or(|r| r.trim().is_empty()) {
                    return Err("独立工作树分身绑定在专属分支上，不能直接切换分支。".to_string());
                }
                let ws = PathBuf::from(s.summary().workspace);
                let repo_dir = crate::git::resolve_repo_dir(&ws, repo.as_deref())?;
                crate::git::checkout_with_trust(&repo_dir, &branch, create, s.is_project_trusted())?;
                Ok(srv.meta(&s))
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "git/log" => {
            let id = str_arg("id")?;
            let limit = params["limit"].as_u64().unwrap_or(30) as usize;
            let all = params["all"].as_bool().unwrap_or(false);
            let repo = params["repo"].as_str().map(str::to_string);
            let out = tokio::task::spawn_blocking(move || -> Result<Vec<crate::git::GitCommitItem>, String> {
                let s = srv.live(&id)?;
                let ws = PathBuf::from(s.summary().workspace);
                let repo_dir = crate::git::resolve_repo_dir(&ws, repo.as_deref())?;
                crate::git::log_with_options(&repo_dir, limit, all)
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "git/commit_files" => {
            let id = str_arg("id")?;
            let commit = str_arg("commit")?;
            let repo = params["repo"].as_str().map(str::to_string);
            let out = tokio::task::spawn_blocking(move || -> Result<Vec<crate::git::GitFile>, String> {
                let s = srv.live(&id)?;
                let ws = PathBuf::from(s.summary().workspace);
                let repo_dir = crate::git::resolve_repo_dir(&ws, repo.as_deref())?;
                crate::git::commit_files(&repo_dir, &commit)
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "git/sync" => {
            let id = str_arg("id")?;
            let action = str_arg("action")?;
            let repo = params["repo"].as_str().map(str::to_string);
            let (repo_dir, trusted) = tokio::task::spawn_blocking(move || -> Result<(PathBuf, bool), String> {
                let s = srv.live(&id)?;
                let ws = PathBuf::from(s.summary().workspace);
                Ok((
                    crate::git::resolve_repo_dir(&ws, repo.as_deref())?,
                    s.is_project_trusted(),
                ))
            })
            .await
            .map_err(|e| e.to_string())??;
            let out = crate::git::sync_with_trust(&repo_dir, &action, trusted).await?;
            Ok(Value::String(out))
        }

        "git/pr_defaults" => {
            let id = str_arg("id")?;
            let repo = params["repo"].as_str().map(str::to_string);
            let out = tokio::task::spawn_blocking(move || -> Result<crate::git::PrDefaults, String> {
                let s = srv.live(&id)?;
                let ws = PathBuf::from(s.summary().workspace);
                let repo_dir = crate::git::resolve_repo_dir(&ws, repo.as_deref())?;
                crate::git::pr_defaults(&repo_dir)
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "git/create_pr" => {
            let id = str_arg("id")?;
            let title = str_arg("title")?;
            let body = params["body"].as_str().unwrap_or_default().to_string();
            let base = params["base"].as_str().map(str::to_string);
            let draft = params["draft"].as_bool().unwrap_or(false);
            let repo = params["repo"].as_str().map(str::to_string);
            let (repo_dir, trusted) = tokio::task::spawn_blocking(move || -> Result<(PathBuf, bool), String> {
                let s = srv.live(&id)?;
                let ws = PathBuf::from(s.summary().workspace);
                Ok((
                    crate::git::resolve_repo_dir(&ws, repo.as_deref())?,
                    s.is_project_trusted(),
                ))
            })
            .await
            .map_err(|e| e.to_string())??;
            let out =
                crate::git::create_pr_with_trust(&repo_dir, &title, &body, base.as_deref(), draft, trusted).await?;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "git/pr_diff" => {
            let id = str_arg("id")?;
            let repo = params["repo"].as_str().map(str::to_string);
            let number = params["number"].as_u64().ok_or("missing `number` for `git/pr_diff`")? as u32;
            let (repo_dir, trusted) = tokio::task::spawn_blocking(move || -> Result<(PathBuf, bool), String> {
                let s = srv.live(&id)?;
                let ws = PathBuf::from(s.summary().workspace);
                Ok((
                    crate::git::resolve_repo_dir(&ws, repo.as_deref())?,
                    s.is_project_trusted(),
                ))
            })
            .await
            .map_err(|e| e.to_string())??;
            if !trusted {
                return Err("请先信任此工作区，再调用 GitHub CLI 读取 PR。".into());
            }
            let diff = crate::git::pr_diff(&repo_dir, number).await?;
            Ok(Value::String(diff))
        }

        // Background jobs
        "jobs/list" => {
            let id = str_arg("id")?;
            let list = srv.all_live().get(&id).map(|s| s.jobs().list()).unwrap_or_default();
            serde_json::to_value(list).map_err(|e| e.to_string())
        }

        "jobs/read_output" => {
            let id = str_arg("id")?;
            let job_id = str_arg("job_id")?;
            let cap = params["tail_bytes"]
                .as_u64()
                .map(|n| n as usize)
                .unwrap_or(64_000)
                .clamp(1_024, 400_000);
            let s = srv.all_live().get(&id).cloned().ok_or("会话尚未加载。")?;
            let (job, output) = s
                .jobs()
                .peek_output(&job_id, cap)
                .ok_or_else(|| format!("未找到后台任务 {job_id}。"))?;
            Ok(json!({ "job": job, "output": output }))
        }

        "jobs/stop" => {
            let id = str_arg("id")?;
            let job_id = str_arg("job_id")?;
            let s = srv.all_live().get(&id).cloned().ok_or("会话尚未加载。")?;
            let snap = s
                .jobs()
                .stop_from_ui(&job_id)
                .await
                .ok_or_else(|| format!("未找到后台任务 {job_id}。"))?;
            serde_json::to_value(snap).map_err(|e| e.to_string())
        }

        "jobs/write_input" => {
            let id = str_arg("id")?;
            let job_id = str_arg("job_id")?;
            let text = params["text"].as_str().unwrap_or_default();
            let s = srv.all_live().get(&id).cloned().ok_or("会话尚未加载。")?;
            s.jobs().write(&job_id, text, false, &CancellationToken::new()).await?;
            Ok(Value::Null)
        }

        "jobs/dismiss" => {
            let id = str_arg("id")?;
            let job_id = str_arg("job_id")?;
            let ok = srv.all_live().get(&id).is_some_and(|s| s.jobs().remove_ended(&job_id));
            Ok(Value::Bool(ok))
        }

        // PTY shells
        "pty/spawn" => {
            let id = str_arg("id")?;
            let cols = params["cols"].as_u64().unwrap_or(80) as u16;
            let rows = params["rows"].as_u64().unwrap_or(24) as u16;
            let out_peer = peer.clone();
            let exit_peer = peer;
            let rt_out = srv.runtime.clone();
            let rt_exit = srv.runtime.clone();
            let info = tokio::task::spawn_blocking(move || -> Result<crate::pty::PtyInfo, String> {
                let ws = PathBuf::from(srv.live(&id)?.summary().workspace);
                srv.pty.spawn(
                    id,
                    &ws,
                    cols,
                    rows,
                    move |payload| {
                        let p = out_peer.clone();
                        if let Ok(val) = serde_json::to_value(payload) {
                            rt_out.spawn(async move {
                                let _ = p.notify("remote/pty_output", val).await;
                            });
                        }
                    },
                    move |payload| {
                        let p = exit_peer.clone();
                        if let Ok(val) = serde_json::to_value(payload) {
                            rt_exit.spawn(async move {
                                let _ = p.notify("remote/pty_exit", val).await;
                            });
                        }
                    },
                )
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(info).map_err(|e| e.to_string())
        }

        "pty/list" => {
            let id = str_arg("id")?;
            serde_json::to_value(srv.pty.list(&id)).map_err(|e| e.to_string())
        }

        "pty/write" => {
            let pty_id = str_arg("pty_id")?;
            let data = params["data"].as_str().unwrap_or_default();
            srv.pty.write(&pty_id, data)?;
            Ok(Value::Null)
        }

        "pty/resize" => {
            let pty_id = str_arg("pty_id")?;
            let cols = params["cols"].as_u64().unwrap_or(80) as u16;
            let rows = params["rows"].as_u64().unwrap_or(24) as u16;
            srv.pty.resize(&pty_id, cols, rows)?;
            Ok(Value::Null)
        }

        "pty/clear" => {
            let pty_id = str_arg("pty_id")?;
            srv.pty.clear_backlog(&pty_id);
            Ok(Value::Null)
        }

        "pty/close" => {
            let pty_id = str_arg("pty_id")?;
            srv.pty.close(&pty_id);
            Ok(Value::Null)
        }

        "shell/inline" => {
            let id = str_arg("id")?;
            let command = str_arg("command")?;
            let timeout_secs = params["timeout_secs"].as_u64().unwrap_or(30);
            let ws = tokio::task::spawn_blocking({
                let srv = srv.clone();
                move || -> Result<PathBuf, String> { Ok(PathBuf::from(srv.live(&id)?.summary().workspace)) }
            })
            .await
            .map_err(|e| e.to_string())??;
            let out = crate::tools::run_inline_shell(&command, &ws, timeout_secs, 30_000).await?;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "runtime/status" => {
            let dir = srv.home.join("runtime");
            let view = tokio::task::spawn_blocking(move || {
                json!({
                    "status": crate::runtime::status(&dir),
                    "python_version": crate::runtime::PYTHON_VERSION,
                    "download_mb": crate::runtime::DOWNLOAD_MB,
                    "libreoffice": crate::runtime::libreoffice().map(|p| p.display().to_string()),
                    "supported": crate::runtime::target().is_some(),
                })
            })
            .await
            .map_err(|e| e.to_string())?;
            Ok(view)
        }

        "runtime/install" => {
            let dir = srv.home.join("runtime");
            let rt = srv.runtime.clone();
            let prog_peer = peer;
            let watch = move |step: crate::runtime::Progress| {
                let p = prog_peer.clone();
                if let Ok(val) = serde_json::to_value(step) {
                    rt.spawn(async move {
                        let _ = p.notify("remote/runtime_progress", val).await;
                    });
                }
            };
            crate::runtime::install(&dir, &watch, &CancellationToken::new()).await?;
            let view = tokio::task::spawn_blocking(move || {
                json!({
                    "status": crate::runtime::status(&dir),
                    "python_version": crate::runtime::PYTHON_VERSION,
                    "download_mb": crate::runtime::DOWNLOAD_MB,
                    "libreoffice": crate::runtime::libreoffice().map(|p| p.display().to_string()),
                    "supported": crate::runtime::target().is_some(),
                })
            })
            .await
            .map_err(|e| e.to_string())?;
            Ok(view)
        }

        "runtime/remove" => {
            let dir = srv.home.join("runtime");
            let view = tokio::task::spawn_blocking(move || -> Result<Value, String> {
                crate::runtime::remove(&dir)?;
                Ok(json!({
                    "status": crate::runtime::status(&dir),
                    "python_version": crate::runtime::PYTHON_VERSION,
                    "download_mb": crate::runtime::DOWNLOAD_MB,
                    "libreoffice": crate::runtime::libreoffice().map(|p| p.display().to_string()),
                    "supported": crate::runtime::target().is_some(),
                }))
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(view)
        }

        "session/aside_get" => {
            let id = str_arg("id")?;
            let out = tokio::task::spawn_blocking(move || -> Result<Option<RemoteSessionSnapshot>, String> {
                if let Some(aside) = srv
                    .all_live()
                    .values()
                    .find(|s| s.aside() == Some(id.as_str()))
                    .cloned()
                {
                    return Ok(Some(srv.snapshot(&aside, None)));
                }
                let found_id = srv.store.ids().into_iter().find(|cid| {
                    srv.store
                        .peek_idle(cid)
                        .is_ok_and(|sum| sum.aside.as_deref() == Some(id.as_str()))
                });
                match found_id {
                    Some(aid) => {
                        let aside = srv.live(&aid)?;
                        Ok(Some(srv.snapshot(&aside, None)))
                    }
                    None => Ok(None),
                }
            })
            .await
            .map_err(|e| e.to_string())??;
            serde_json::to_value(out).map_err(|e| e.to_string())
        }

        "session/aside_reset" => {
            let id = str_arg("id")?;
            tokio::task::spawn_blocking(move || -> Result<(), String> {
                let found_id = srv
                    .all_live()
                    .iter()
                    .find(|(_, s)| s.aside() == Some(id.as_str()))
                    .map(|(aid, _)| aid.clone())
                    .or_else(|| {
                        srv.store.ids().into_iter().find(|cid| {
                            srv.store
                                .peek_idle(cid)
                                .is_ok_and(|sum| sum.aside.as_deref() == Some(id.as_str()))
                        })
                    });
                let Some(aid) = found_id else {
                    return Ok(());
                };
                if srv
                    .sessions
                    .lock_unpoisoned()
                    .get(&aid)
                    .is_some_and(|s| s.status() != Status::Idle)
                {
                    return Err("旁聊正在应答中，请先停止再重新开启。".to_string());
                }
                if let Some(s) = srv.sessions.lock_unpoisoned().remove(&aid) {
                    s.kill_jobs();
                }
                srv.store.delete(&aid).map_err(|e| e.to_string())
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(Value::Null)
        }

        "lsp/list" => {
            let root = srv.lsp.root().map(Path::to_path_buf);
            Ok(Value::Array(remote_lsp_views(root.as_deref()).await))
        }

        "lsp/install" => {
            let key = str_arg("key")?;
            let language = crate::lsp::language_by_key(&key).ok_or("没有这种语言")?;
            let root = srv.lsp.root().ok_or("远端环境无法下载语言服务")?.to_path_buf();
            crate::lsp::install(&root, language, &CancellationToken::new()).await?;
            Ok(Value::Array(remote_lsp_views(Some(&root)).await))
        }

        "lsp/remove" => {
            let key = str_arg("key")?;
            let language = crate::lsp::language_by_key(&key).ok_or("没有这种语言")?;
            let root = srv.lsp.root().ok_or("远端环境没有下载的语言服务")?.to_path_buf();
            srv.lsp.shutdown_language(language.key).await;
            let rm_root = root.clone();
            tokio::task::spawn_blocking(move || crate::lsp::remove(&rm_root, language))
                .await
                .map_err(|e| e.to_string())??;
            Ok(Value::Array(remote_lsp_views(Some(&root)).await))
        }

        "net/open" => {
            let ch_id = params["channel_id"]
                .as_u64()
                .ok_or("missing `channel_id` for `net/open`")?;
            let host = params["host"].as_str().unwrap_or("127.0.0.1");
            let port = params["port"].as_u64().ok_or("missing `port` for `net/open`")? as u16;
            srv.tunnels.open(peer, ch_id, host, port).await
        }

        _ => Err(format!("unsupported remote RPC method `{method}`")),
    }
}

pub fn current_banner(home: &Path) -> RemoteReadyBanner {
    let cwd = std::env::current_dir()
        .or_else(|_| dirs::home_dir().ok_or(std::io::ErrorKind::NotFound))
        .unwrap_or_else(|_| PathBuf::from("/"));
    RemoteReadyBanner {
        protocol: PROTOCOL_VERSION,
        version: env!("CARGO_PKG_VERSION").to_string(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        home: home.to_string_lossy().into_owned(),
        cwd: cwd.to_string_lossy().into_owned(),
        sandbox_support: crate::sandbox::support().map(str::to_string),
    }
}

async fn remote_lsp_views(root: Option<&Path>) -> Vec<Value> {
    let mut views = Vec::new();
    for language in crate::lsp::LANGUAGES {
        let (state, location) = match crate::lsp::locate(root, language).await {
            crate::lsp::Located::System(path) => ("system", Some(path.to_string_lossy().into_owned())),
            crate::lsp::Located::Downloaded(path) => ("downloaded", Some(path.to_string_lossy().into_owned())),
            crate::lsp::Located::Missing => ("missing", None),
        };
        let program = match (state, language.download) {
            ("downloaded", Some(download)) => download.program,
            _ => language.program,
        };
        views.push(json!({
            "key": language.key,
            "name": language.name,
            "program": program,
            "state": state,
            "location": location,
            "download": language.download.map(|d| d.name),
            "version": language.download.map(|d| d.version),
            "download_mb": language.download.and_then(|d| d.megabytes()),
            "install": language.install,
        }));
    }
    views
}

/// Entrypoint for `odg serve --stdio`: serves RPC over process `stdin` / `stdout`.
pub async fn serve_stdio(home: PathBuf, idle_grace_secs: u64) -> Result<(), String> {
    crate::env::adopt_shell_path();
    serve_stream(
        tokio::io::stdin(),
        tokio::io::stdout(),
        home,
        Duration::from_secs(idle_grace_secs),
    )
    .await
}

/// Serve a single RPC connection over `(reader, writer)` and shut down cleanly once the pipe closes
/// (waiting up to `idle_grace` if any agent turn is still completing a local tool step).
pub async fn serve_stream<R, W>(reader: R, writer: W, home: PathBuf, idle_grace: Duration) -> Result<(), String>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let runtime = tokio::runtime::Handle::current();
    let (srv, ui_rx) = RemoteServer::new(home.clone(), runtime)?;
    let banner = current_banner(&home);
    let adapter = Arc::new(ServerRpcAdapter(srv.clone()));
    let (peer, done_rx) = RpcPeer::serve(reader, writer, &banner, adapter).await?;
    srv.bind_peer(peer, ui_rx);

    let _ = done_rx.await;
    if !idle_grace.is_zero() && srv.active_turn_count() > 0 {
        let deadline = tokio::time::Instant::now() + idle_grace;
        while srv.active_turn_count() > 0 && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    for s in srv.loaded_sessions() {
        s.cancel();
    }
    srv.shutdown();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::{AssistantTurn, Llm, LlmError, LlmRequest, StreamDelta};
    use crate::remote::llm_bridge::HostStreamHub;
    use tokio::sync::mpsc::UnboundedSender;

    struct ScriptedHostLlm;

    impl Llm for ScriptedHostLlm {
        async fn stream(
            &self,
            request: LlmRequest,
            deltas: UnboundedSender<StreamDelta>,
            _cancel: CancellationToken,
        ) -> Result<AssistantTurn, LlmError> {
            let has_tool_result = request.messages.iter().any(|m| {
                m["content"]
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|b| b["type"] == "tool_result"))
            });
            if !has_tool_result {
                let _ = deltas.send(StreamDelta::ToolUseStart {
                    index: 0,
                    id: "tu_remote_1".into(),
                    name: "write_file".into(),
                });
                Ok(AssistantTurn {
                    content: vec![json!({
                        "type": "tool_use",
                        "id": "tu_remote_1",
                        "name": "write_file",
                        "input": { "path": "hello_remote.txt", "content": "written on remote!" }
                    })],
                    stop_reason: Some("tool_use".into()),
                    model: request.model,
                    usage: json!({ "input_tokens": 120, "output_tokens": 30 }),
                    invalid_tool_inputs: HashMap::new(),
                })
            } else {
                let _ = deltas.send(StreamDelta::TextDelta {
                    index: 0,
                    text: "All done remotely!".into(),
                });
                Ok(AssistantTurn {
                    content: vec![json!({ "type": "text", "text": "All done remotely!" })],
                    stop_reason: Some("end_turn".into()),
                    model: request.model,
                    usage: json!({ "input_tokens": 180, "output_tokens": 20 }),
                    invalid_tool_inputs: HashMap::new(),
                })
            }
        }
    }

    struct TestHostHandler {
        stream_hub: Arc<HostStreamHub>,
        mirrored: Arc<Mutex<HashMap<String, Vec<Envelope>>>>,
    }

    impl RpcHandler for TestHostHandler {
        fn handle_request(
            &self,
            peer: Arc<RpcPeer>,
            method: String,
            params: Value,
        ) -> BoxFuture<'static, Result<Value, String>> {
            let hub = self.stream_hub.clone();
            Box::pin(async move {
                match method.as_str() {
                    "llm/stream" => hub.run_stream(&ScriptedHostLlm, peer, params, None).await,
                    _ => Err(format!("unexpected host call {method}")),
                }
            })
        }

        fn handle_notify(&self, _peer: Arc<RpcPeer>, topic: String, payload: Value) {
            if topic == "remote/ui_event"
                && let Ok(UiEvent::Log { session_id, envelope }) = serde_json::from_value::<UiEvent>(payload)
            {
                self.mirrored
                    .lock_unpoisoned()
                    .entry(session_id)
                    .or_default()
                    .push(envelope);
            }
        }
    }

    #[tokio::test]
    async fn end_to_end_remote_session_writes_files_streams_host_llm_and_hydrates_rebuilt_container() {
        let remote_home = tempfile::tempdir().unwrap();
        let remote_ws = tempfile::tempdir().unwrap();
        let (c2s_r, c2s_w) = tokio::io::duplex(256 * 1024);
        let (s2c_r, s2c_w) = tokio::io::duplex(256 * 1024);

        let r_home = remote_home.path().to_path_buf();
        tokio::spawn(async move {
            let _ = serve_stream(c2s_r, s2c_w, r_home, Duration::ZERO).await;
        });

        let mirrored = Arc::new(Mutex::new(HashMap::<String, Vec<Envelope>>::new()));
        let host_handler = Arc::new(TestHostHandler {
            stream_hub: Arc::new(HostStreamHub::new()),
            mirrored: mirrored.clone(),
        });
        let (client, banner) = RpcPeer::connect_client(s2c_r, c2s_w, host_handler, Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(banner.protocol, PROTOCOL_VERSION);

        let target = RemoteTarget::Container {
            container: "alpine-dev".into(),
            runtime: crate::remote::ContainerRuntime::Docker,
            user: None,
            image: Some("rust:alpine".into()),
            via_wsl: None,
            via_ssh: None,
        };

        let created: RemoteSessionSnapshot = client
            .call_typed(
                "session/create",
                json!({
                    "workspace": remote_ws.path().to_string_lossy(),
                    "isolated": false,
                    "provider": "anthropic",
                    "model": "claude-sonnet-4-6",
                    "mode": "edit",
                    "target": target,
                }),
            )
            .await
            .unwrap();
        let sid = created.meta.summary.id.clone();
        assert_eq!(created.meta.summary.remote, Some(target.clone()));

        // Seed host mirror with header event, then run a full multi-step turn!
        mirrored.lock_unpoisoned().insert(sid.clone(), created.events);
        client
            .call(
                "session/send",
                json!({
                    "id": sid,
                    "text": "Create hello_remote.txt",
                    "images": [],
                    "files": [],
                }),
            )
            .await
            .unwrap();

        // Wait until `TurnEnd` arrives in the host's mirrored log.
        for _ in 0..100 {
            let done = mirrored.lock_unpoisoned().get(&sid).is_some_and(|evs| {
                evs.iter()
                    .any(|e| matches!(e.event, crate::events::Event::TurnEnd { .. }))
            });
            if done {
                break;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }

        assert_eq!(
            std::fs::read_to_string(remote_ws.path().join("hello_remote.txt")).unwrap(),
            "written on remote!"
        );
        let archived = mirrored.lock_unpoisoned().get(&sid).cloned().unwrap();
        assert!(archived.len() >= 5);

        // Simulate ephemeral Docker container rebuild: brand-new `rebuilt_home` with empty `sessions/`!
        let rebuilt_home = tempfile::tempdir().unwrap();
        let (c2s_r2, c2s_w2) = tokio::io::duplex(256 * 1024);
        let (s2c_r2, s2c_w2) = tokio::io::duplex(256 * 1024);
        let r_home2 = rebuilt_home.path().to_path_buf();
        tokio::spawn(async move {
            let _ = serve_stream(c2s_r2, s2c_w2, r_home2, Duration::ZERO).await;
        });
        let host_handler2 = Arc::new(TestHostHandler {
            stream_hub: Arc::new(HostStreamHub::new()),
            mirrored: mirrored.clone(),
        });
        let (client2, _) = RpcPeer::connect_client(s2c_r2, c2s_w2, host_handler2, Duration::from_secs(5))
            .await
            .unwrap();

        let ensured: RemoteEnsureOpenResult = client2
            .call_typed(
                "session/ensure_open",
                json!({
                    "id": sid,
                    "host_events": archived,
                }),
            )
            .await
            .unwrap();
        assert_eq!(ensured.meta.summary.id, sid);
        assert!(ensured.missing_events.is_empty());
        assert_eq!(
            SessionStore::new(rebuilt_home.path().join("sessions"))
                .read(&sid)
                .unwrap()
                .len(),
            archived.len()
        );
    }
}
