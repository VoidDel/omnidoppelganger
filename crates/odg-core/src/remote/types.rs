//! Shared remote target descriptors, discovery parsers (WSL, SSH config, Docker/Podman,
//! DevContainer JSONC), and wire DTOs.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::grants::Grants;
use crate::settings::Settings;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContainerRuntime {
    #[default]
    Docker,
    Podman,
}

impl ContainerRuntime {
    pub fn program(self) -> &'static str {
        match self {
            Self::Docker => "docker",
            Self::Podman => "podman",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Docker => "Docker",
            Self::Podman => "Podman",
        }
    }
}

/// Identifies the remote execution environment a session runs inside.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RemoteTarget {
    /// Windows Subsystem for Linux distribution (`wsl.exe -d <distro>`).
    Wsl {
        distro: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user: Option<String>,
    },
    /// OpenSSH remote host (`user@host`, hostname, or `~/.ssh/config` alias).
    Ssh {
        destination: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        port: Option<u16>,
    },
    /// Attached running Docker / Podman container (on local host, inside WSL, or on an SSH host).
    Container {
        container: String,
        #[serde(default)]
        runtime: ContainerRuntime,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        user: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        image: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        via_wsl: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        via_ssh: Option<String>,
    },
    /// Deterministic local child-process loopback target for headless integration tests.
    Loopback {
        label: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        remote_home: Option<String>,
    },
}

impl RemoteTarget {
    pub fn kind_name(&self) -> &'static str {
        match self {
            Self::Wsl { .. } => "wsl",
            Self::Ssh { .. } => "ssh",
            Self::Container { .. } => "container",
            Self::Loopback { .. } => "loopback",
        }
    }

    /// Canonical key grouping sessions that share one persistent `odg serve` daemon instance.
    pub fn connection_key(&self) -> String {
        match self {
            Self::Wsl { distro, user } => match user.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
                Some(u) => format!("wsl://{u}@{}", distro.trim()),
                None => format!("wsl://{}", distro.trim()),
            },
            Self::Ssh { destination, port } => match port {
                Some(p) => format!("ssh://{}:{p}", destination.trim()),
                None => format!("ssh://{}", destination.trim()),
            },
            Self::Container {
                container,
                runtime,
                user,
                via_wsl,
                via_ssh,
                ..
            } => {
                let mut host_prefix = String::new();
                if let Some(w) = via_wsl.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    host_prefix = format!("+wsl:{w}");
                } else if let Some(s) = via_ssh.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    host_prefix = format!("+ssh:{s}");
                }
                match user.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
                    Some(u) => format!("{}{}://{u}@{}", runtime.program(), host_prefix, container.trim()),
                    None => format!("{}{}://{}", runtime.program(), host_prefix, container.trim()),
                }
            }
            Self::Loopback { label, .. } => format!("loopback://{}", label.trim()),
        }
    }

    /// Namespaced workspace key used in `grants.json` and `memory` project scoping so
    /// `/workspace` inside one container or SSH box never collides with another.
    pub fn grant_key(&self, workspace: &str) -> String {
        let clean_ws = normalize_posix_path(workspace);
        let base = match self {
            Self::Container {
                container,
                runtime,
                image,
                via_wsl,
                via_ssh,
                ..
            } => {
                let mut host_prefix = String::new();
                if let Some(w) = via_wsl.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    host_prefix = format!("+wsl:{w}");
                } else if let Some(s) = via_ssh.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    host_prefix = format!("+ssh:{s}");
                }
                let stable = image
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| container.trim());
                format!("{}{}://{}", runtime.program(), host_prefix, stable)
            }
            other => other.connection_key(),
        };
        format!("{base}{clean_ws}")
    }

    /// Concise human-readable badge shown in the sidebar and session header.
    pub fn badge_label(&self) -> String {
        match self {
            Self::Wsl { distro, user } => match user.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
                Some(u) => format!("WSL: {u}@{}", distro.trim()),
                None => format!("WSL: {}", distro.trim()),
            },
            Self::Ssh { destination, port } => match port {
                Some(p) if *p != 22 => format!("SSH: {}:{p}", destination.trim()),
                _ => format!("SSH: {}", destination.trim()),
            },
            Self::Container {
                container,
                runtime,
                image,
                ..
            } => match image.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(img) => format!("{}: {} ({img})", runtime.label(), container.trim()),
                None => format!("{}: {}", runtime.label(), container.trim()),
            },
            Self::Loopback { label, .. } => format!("Remote: {}", label.trim()),
        }
    }
}

pub fn normalize_posix_path(raw: &str) -> String {
    let replaced = raw.trim().replace('\\', "/");
    if replaced.is_empty() || replaced == "/" {
        return "/".to_string();
    }
    let trimmed = replaced.trim_end_matches('/');
    if trimmed.starts_with('/') {
        trimmed.to_string()
    } else {
        format!("/{trimmed}")
    }
}

/// Recognize Windows WSL UNC paths (`\\wsl.localhost\Distro\path` or `\\wsl$\Distro\path`,
/// with either `\` or `/` separators) and split into `(RemoteTarget::Wsl, posix_path)`.
pub fn parse_wsl_unc_path(raw: &str) -> Option<(RemoteTarget, String)> {
    let normalized = raw.trim().replace('\\', "/");
    let rest = normalized
        .strip_prefix("//wsl.localhost/")
        .or_else(|| normalized.strip_prefix("//wsl$/"))?;
    let trimmed = rest.trim_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let (distro, subpath) = match trimmed.split_once('/') {
        Some((d, sub)) => (d.trim(), format!("/{}", sub.trim_matches('/'))),
        None => (trimmed, "/".to_string()),
    };
    if distro.is_empty() {
        return None;
    }
    Some((
        RemoteTarget::Wsl {
            distro: distro.to_string(),
            user: None,
        },
        subpath,
    ))
}

/// Convert a `(distro, posix_path)` pair into a Windows Explorer `\\wsl.localhost\<distro>\...` UNC path.
pub fn to_wsl_unc_path(distro: &str, posix_path: &str) -> String {
    let clean = normalize_posix_path(posix_path);
    let tail = clean.trim_start_matches('/').replace('/', r"\");
    if tail.is_empty() {
        format!(r"\\wsl.localhost\{}", distro.trim())
    } else {
        format!(r"\\wsl.localhost\{}\{tail}", distro.trim())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WslDistroInfo {
    pub name: String,
    pub state: String,
    pub version: u8,
    pub is_default: bool,
}

/// Decode `wsl.exe` stdout bytes whether emitted as UTF-8 (`WSL_UTF8=1`) or UTF-16LE (default on older setups).
pub fn decode_wsl_output(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if let Some(body) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let units: Vec<u16> = body
            .as_chunks::<2>()
            .0
            .iter()
            .copied()
            .map(u16::from_le_bytes)
            .collect();
        return String::from_utf16_lossy(&units);
    }
    // Heuristic for BOM-less UTF-16LE (`U\0b\0u\0n\0t\0u\0`).
    let nul_odd = bytes.iter().skip(1).step_by(2).take(32).filter(|&&b| b == 0).count();
    if bytes.len() >= 4 && nul_odd >= (bytes.len().min(64) / 4) {
        let units: Vec<u16> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .copied()
            .map(u16::from_le_bytes)
            .collect();
        return String::from_utf16_lossy(&units);
    }
    String::from_utf8_lossy(bytes).replace('\0', "")
}

/// Parse `wsl.exe --list --verbose` output, filtering out Docker Desktop internal utility VMs.
pub fn parse_wsl_list_verbose(text: &str) -> Vec<WslDistroInfo> {
    let mut out = Vec::new();
    for raw_line in text.lines() {
        let trimmed = raw_line.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
        if trimmed.is_empty() {
            continue;
        }
        let (is_default, rest) = match trimmed.strip_prefix('*') {
            Some(after) => (true, after.trim()),
            None => (false, trimmed),
        };
        let tokens: Vec<&str> = rest.split_whitespace().collect();
        if tokens.len() < 3 {
            continue;
        }
        // Version sits in the last column (`1` or `2`); header lines fail `parse::<u8>()`.
        let Ok(version) = tokens.last().unwrap().parse::<u8>() else {
            continue;
        };
        let state = tokens[tokens.len() - 2].to_string();
        let name = tokens[..tokens.len() - 2].join(" ");
        if name.is_empty()
            || name.eq_ignore_ascii_case("docker-desktop")
            || name.eq_ignore_ascii_case("docker-desktop-data")
            || name.eq_ignore_ascii_case("podman-machine-default")
        {
            continue;
        }
        out.push(WslDistroInfo {
            name,
            state,
            version,
            is_default,
        });
    }
    out.sort_by(|a, b| b.is_default.cmp(&a.is_default).then_with(|| a.name.cmp(&b.name)));
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SshHostEntry {
    pub alias: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_jump: Option<String>,
}

/// Parse concrete host aliases from an OpenSSH `~/.ssh/config` file (skipping wildcards `*` / `?` / `!`).
pub fn parse_ssh_config(text: &str) -> Vec<SshHostEntry> {
    let mut entries: Vec<SshHostEntry> = Vec::new();
    let mut current_indices: Vec<usize> = Vec::new();

    for raw_line in text.lines() {
        let without_comment = match raw_line.find('#') {
            Some(idx) => &raw_line[..idx],
            None => raw_line,
        };
        let line = without_comment.trim();
        if line.is_empty() {
            continue;
        }
        let (key, value) = match line.split_once(|c: char| c.is_whitespace() || c == '=') {
            Some((k, v)) => (k.trim(), v.trim().trim_start_matches('=').trim()),
            None => continue,
        };
        if value.is_empty() {
            continue;
        }
        let key_lower = key.to_ascii_lowercase();
        match key_lower.as_str() {
            "host" => {
                current_indices.clear();
                for pat in value.split_whitespace() {
                    let clean = pat.trim_matches('"');
                    if clean.is_empty() || clean.contains('*') || clean.contains('?') || clean.starts_with('!') {
                        continue;
                    }
                    if let Some(existing) = entries.iter().position(|e| e.alias == clean) {
                        current_indices.push(existing);
                    } else {
                        let idx = entries.len();
                        entries.push(SshHostEntry {
                            alias: clean.to_string(),
                            hostname: None,
                            user: None,
                            port: None,
                            proxy_jump: None,
                        });
                        current_indices.push(idx);
                    }
                }
            }
            "match" => {
                current_indices.clear();
            }
            "hostname" => {
                let v = value.trim_matches('"').to_string();
                for &idx in &current_indices {
                    if entries[idx].hostname.is_none() {
                        entries[idx].hostname = Some(v.clone());
                    }
                }
            }
            "user" => {
                let v = value.trim_matches('"').to_string();
                for &idx in &current_indices {
                    if entries[idx].user.is_none() {
                        entries[idx].user = Some(v.clone());
                    }
                }
            }
            "port" => {
                if let Ok(port) = value.trim_matches('"').parse::<u16>() {
                    for &idx in &current_indices {
                        if entries[idx].port.is_none() {
                            entries[idx].port = Some(port);
                        }
                    }
                }
            }
            "proxyjump" => {
                let v = value.trim_matches('"').to_string();
                for &idx in &current_indices {
                    if entries[idx].proxy_jump.is_none() {
                        entries[idx].proxy_jump = Some(v.clone());
                    }
                }
            }
            _ => {}
        }
    }
    entries
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContainerInfo {
    pub id: String,
    pub name: String,
    pub image: String,
    pub status: String,
    pub state: String,
    pub runtime: ContainerRuntime,
}

/// Parse `docker ps --format json` (NDJSON lines) or `podman ps --format json` (JSON array) output.
pub fn parse_container_ps_output(text: &str, runtime: ContainerRuntime) -> Vec<ContainerInfo> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let items: Vec<Value> = if trimmed.starts_with('[') {
        serde_json::from_str::<Vec<Value>>(trimmed).unwrap_or_default()
    } else {
        trimmed
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
            .collect()
    };

    let mut out = Vec::new();
    for obj in items {
        let id = obj["ID"]
            .as_str()
            .or_else(|| obj["Id"].as_str())
            .unwrap_or_default()
            .chars()
            .take(12)
            .collect::<String>();
        let name = match &obj["Names"] {
            Value::String(s) => s.split(',').next().unwrap_or(s).trim_start_matches('/').to_string(),
            Value::Array(arr) => arr
                .first()
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim_start_matches('/')
                .to_string(),
            _ => String::new(),
        };
        let image = obj["Image"].as_str().unwrap_or_default().to_string();
        let status = obj["Status"].as_str().unwrap_or_default().to_string();
        let state = obj["State"]
            .as_str()
            .unwrap_or_else(|| {
                if status.to_ascii_lowercase().starts_with("up") {
                    "running"
                } else {
                    "unknown"
                }
            })
            .to_string();
        if !id.is_empty() || !name.is_empty() {
            let final_id = if id.is_empty() { name.clone() } else { id.clone() };
            let final_name = if name.is_empty() { id } else { name };
            out.push(ContainerInfo {
                id: final_id,
                name: final_name,
                image,
                status,
                state,
                runtime,
            });
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DevContainerConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dockerfile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_folder: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_user: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub forward_ports: Vec<u16>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub run_args: Vec<String>,
}

/// Strip `//` line comments, `/* ... */` block comments, and trailing commas from JSONC text.
pub fn strip_jsonc(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut no_comments = String::with_capacity(input.len());
    let mut i = 0;
    let mut in_string = false;

    while i < bytes.len() {
        if in_string {
            let ch = input[i..].chars().next().unwrap();
            no_comments.push(ch);
            i += ch.len_utf8();
            if ch == '\\' && i < bytes.len() {
                let next = input[i..].chars().next().unwrap();
                no_comments.push(next);
                i += next.len_utf8();
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        if bytes[i] == b'"' {
            in_string = true;
            no_comments.push('"');
            i += 1;
        } else if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
        } else if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                if bytes[i] == b'\n' {
                    no_comments.push('\n');
                }
                i += 1;
            }
            i = (i + 2).min(bytes.len());
        } else {
            let ch = input[i..].chars().next().unwrap();
            no_comments.push(ch);
            i += ch.len_utf8();
        }
    }

    // Remove trailing commas right before `]` or `}` outside strings.
    let clean_bytes = no_comments.as_bytes();
    let mut out = String::with_capacity(no_comments.len());
    let mut j = 0;
    let mut str_mode = false;
    while j < clean_bytes.len() {
        let ch = no_comments[j..].chars().next().unwrap();
        if str_mode {
            out.push(ch);
            j += ch.len_utf8();
            if ch == '\\' && j < clean_bytes.len() {
                let next = no_comments[j..].chars().next().unwrap();
                out.push(next);
                j += next.len_utf8();
            } else if ch == '"' {
                str_mode = false;
            }
            continue;
        }
        if ch == '"' {
            str_mode = true;
            out.push(ch);
            j += 1;
            continue;
        }
        if ch == ',' {
            let mut k = j + 1;
            while k < clean_bytes.len() && clean_bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < clean_bytes.len() && matches!(clean_bytes[k], b']' | b'}') {
                j += 1;
                continue;
            }
        }
        out.push(ch);
        j += ch.len_utf8();
    }
    out
}

/// Parse `.devcontainer/devcontainer.json` (JSONC).
pub fn parse_devcontainer_config(raw: &str) -> Option<DevContainerConfig> {
    let stripped = strip_jsonc(raw);
    let val: Value = serde_json::from_str(&stripped).ok()?;
    let obj = val.as_object()?;
    let str_field = |k: &str| {
        obj.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let build = obj.get("build").and_then(Value::as_object);
    let dockerfile = str_field("dockerFile").or_else(|| {
        build
            .and_then(|b| b.get("dockerfile"))
            .and_then(Value::as_str)
            .map(str::to_string)
    });
    let context = str_field("context").or_else(|| {
        build
            .and_then(|b| b.get("context"))
            .and_then(Value::as_str)
            .map(str::to_string)
    });
    let forward_ports = obj
        .get("forwardPorts")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| {
                    v.as_u64()
                        .and_then(|n| u16::try_from(n).ok())
                        .or_else(|| v.as_str()?.parse::<u16>().ok())
                })
                .collect()
        })
        .unwrap_or_default();
    let run_args = obj
        .get("runArgs")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();

    Some(DevContainerConfig {
        name: str_field("name"),
        image: str_field("image"),
        dockerfile,
        context,
        workspace_folder: str_field("workspaceFolder"),
        remote_user: str_field("remoteUser").or_else(|| str_field("containerUser")),
        forward_ports,
        run_args,
    })
}

/// Handshake payload emitted by `odg serve --stdio` on its `ODG_RPC_READY ` sentinel line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteReadyBanner {
    pub protocol: u32,
    pub version: String,
    pub os: String,
    pub arch: String,
    pub home: String,
    pub cwd: String,
    pub sandbox_support: Result<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteDirEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteBrowseView {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub home: String,
    pub entries: Vec<RemoteDirEntry>,
    pub has_devcontainer: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncedFile {
    pub rel_path: String,
    pub content_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerConfigureParams {
    pub settings: Settings,
    pub grants: Grants,
    #[serde(default)]
    pub host_skills: Vec<SyncedFile>,
    #[serde(default)]
    pub host_prompts: Vec<SyncedFile>,
    #[serde(default)]
    pub host_mcp_specs: Vec<Value>,
    pub search_available: bool,
    #[serde(default)]
    pub painter_id: Option<String>,
    pub memory_enabled: bool,
    /// Optional explicit environment variables injected in-memory for remote CLI agents (`claude`/`codex`).
    #[serde(default)]
    pub injected_env: BTreeMap<String, String>,
    /// Optional provider base URLs executed directly on the remote host (e.g. remote `127.0.0.1:11434` Ollama).
    #[serde(default)]
    pub direct_providers: BTreeMap<String, (String, Option<String>)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortForwardInfo {
    pub id: String,
    pub connection_key: String,
    pub target_label: String,
    pub local_port: u16,
    pub remote_host: String,
    pub remote_port: u16,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteConnectionStatus {
    pub key: String,
    pub target: RemoteTarget,
    /// `connecting`, `connected`, `disconnected`, or `error`.
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_os: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_arch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sandbox_support: Option<Result<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub active_sessions: usize,
}

/// Interactive prompt surfaced to the frontend when OpenSSH invokes `SSH_ASKPASS`
/// (password, private key passphrase, 2FA OTP, or unknown host key fingerprint confirmation).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SshAuthPrompt {
    pub id: String,
    pub destination: String,
    pub prompt: String,
    /// True for yes/no host-key confirmation prompts so the UI can show clear Approve/Reject buttons
    /// or non-masked input; false for secret password/passphrase/OTP inputs.
    pub echo: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SshAuthResponse {
    pub approved: bool,
    pub value: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_renders_wsl_unc_paths() {
        let (target, path) = parse_wsl_unc_path(r"\\wsl.localhost\Ubuntu-24.04\home\alice\proj").unwrap();
        assert_eq!(
            target,
            RemoteTarget::Wsl {
                distro: "Ubuntu-24.04".into(),
                user: None
            }
        );
        assert_eq!(path, "/home/alice/proj");

        let (t2, p2) = parse_wsl_unc_path(r"\\wsl$\Debian").unwrap();
        assert_eq!(
            t2,
            RemoteTarget::Wsl {
                distro: "Debian".into(),
                user: None
            }
        );
        assert_eq!(p2, "/");
        assert!(parse_wsl_unc_path(r"D:\xiafeng\Project").is_none());
        assert_eq!(
            to_wsl_unc_path("Ubuntu", "/home/alice/proj"),
            r"\\wsl.localhost\Ubuntu\home\alice\proj"
        );
    }

    #[test]
    fn decodes_utf16le_and_parses_wsl_list_verbose() {
        let sample = "  NAME                   STATE           VERSION\r\n* Ubuntu-24.04           Running         2\r\n  docker-desktop         Running         2\r\n  Debian                 Stopped         2\r\n";
        let mut utf16 = vec![0xFF, 0xFE];
        for code in sample.encode_utf16() {
            utf16.extend_from_slice(&code.to_le_bytes());
        }
        let decoded = decode_wsl_output(&utf16);
        let distros = parse_wsl_list_verbose(&decoded);
        assert_eq!(distros.len(), 2);
        assert_eq!(distros[0].name, "Ubuntu-24.04");
        assert!(distros[0].is_default);
        assert_eq!(distros[0].version, 2);
        assert_eq!(distros[1].name, "Debian");
        assert!(!distros[1].is_default);
    }

    #[test]
    fn parses_ssh_config_aliases_and_skips_wildcards() {
        let cfg = r#"
            # Global defaults
            Host *
                ServerAliveInterval 30

            Host gpu-box gpu-backup
                HostName 10.0.1.50
                User researcher
                Port 2222
                ProxyJump bastion

            Host *.internal !bad
                User admin
        "#;
        let hosts = parse_ssh_config(cfg);
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].alias, "gpu-box");
        assert_eq!(hosts[0].hostname.as_deref(), Some("10.0.1.50"));
        assert_eq!(hosts[0].user.as_deref(), Some("researcher"));
        assert_eq!(hosts[0].port, Some(2222));
        assert_eq!(hosts[0].proxy_jump.as_deref(), Some("bastion"));
        assert_eq!(hosts[1].alias, "gpu-backup");
    }

    #[test]
    fn parses_docker_ndjson_and_podman_array_ps_outputs() {
        let docker_ndjson = "{\"ID\":\"a1b2c3d4e5f6\",\"Image\":\"rust:1.85-alpine\",\"Names\":\"odg-dev\",\"State\":\"running\",\"Status\":\"Up 2 hours\"}\n";
        let d = parse_container_ps_output(docker_ndjson, ContainerRuntime::Docker);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].name, "odg-dev");
        assert_eq!(d[0].image, "rust:1.85-alpine");

        let podman_arr = "[{\"Id\":\"9988776655443322\",\"Image\":\"ubuntu:24.04\",\"Names\":[\"/work-box\"],\"State\":\"running\",\"Status\":\"Up 5 minutes\"}]";
        let p = parse_container_ps_output(podman_arr, ContainerRuntime::Podman);
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].id, "998877665544");
        assert_eq!(p[0].name, "work-box");
    }

    #[test]
    fn parses_jsonc_devcontainer_with_comments_and_trailing_commas() {
        let raw = r#"{
            // DevContainer with comments & trailing commas
            "name": "Rust Alpine Container",
            "build": {
                "dockerfile": "Dockerfile",
                "context": "..",
            },
            "workspaceFolder": "/workspaces/app",
            "remoteUser": "vscode",
            "forwardPorts": [3000, "8080",],
        }"#;
        let parsed = parse_devcontainer_config(raw).unwrap();
        assert_eq!(parsed.name.as_deref(), Some("Rust Alpine Container"));
        assert_eq!(parsed.dockerfile.as_deref(), Some("Dockerfile"));
        assert_eq!(parsed.workspace_folder.as_deref(), Some("/workspaces/app"));
        assert_eq!(parsed.remote_user.as_deref(), Some("vscode"));
        assert_eq!(parsed.forward_ports, vec![3000, 8080]);
    }
}
