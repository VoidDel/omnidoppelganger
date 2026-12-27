//! Persistent channel configuration (`~/.odg/channels.json`) with zero plaintext secrets (`WS-6`).
//!
//! Bot tokens and webhook signing secrets are stored strictly via [`crate::settings::SettingsStore`]
//! under the `channel:<id>` credential namespace (OS keychain / `0600` fallback), never in `channels.json`.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::fsutil::{ensure_private_dir, write_private_atomically};

const CHANNELS_FILE: &str = "channels.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChannelKind {
    Telegram,
    Feishu,
    Webhook,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChannelConfig {
    pub id: String,
    pub name: String,
    pub kind: ChannelKind,
    #[serde(default)]
    pub enabled: bool,
    /// Off by default: user must explicitly opt in to remote approval commands.
    #[serde(default)]
    pub interactive_approval: bool,
    /// Strict sender ID whitelist required for any inbound approval or steer command.
    #[serde(default)]
    pub allowed_senders: Vec<String>,
    /// Target chat/channel identifier (e.g. Telegram chat_id or Feishu chat_id).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<String>,
    /// Outbound endpoint URL (Webhook URL, Feishu bot webhook URL, or custom API base).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_url: Option<String>,
}

/// Safe view sent to the frontend (never includes secret material).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChannelStatusView {
    #[serde(flatten)]
    pub config: ChannelConfig,
    pub has_secret: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct ChannelsFile {
    #[serde(default)]
    channels: Vec<ChannelConfig>,
}

pub fn channel_secret_key(id: &str) -> String {
    format!("channel:{id}")
}

pub fn validate_channel_id(id: &str) -> Result<String, String> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err("[ERR_CHANNEL_INVALID_ID] Channel id must be 1..64 alphanumeric/'-'/'_' chars".to_string());
    }
    Ok(trimmed.to_string())
}

fn channels_path(home: &Path) -> PathBuf {
    home.join(CHANNELS_FILE)
}

pub fn load_channels(home: &Path) -> Vec<ChannelConfig> {
    let Ok(raw) = std::fs::read_to_string(channels_path(home)) else {
        return Vec::new();
    };
    serde_json::from_str::<ChannelsFile>(&raw)
        .map(|f| f.channels)
        .unwrap_or_default()
}

fn save_channels_list(home: &Path, list: &[ChannelConfig]) -> Result<(), String> {
    ensure_private_dir(home).map_err(|e| format!("failed to prepare ODG home: {e}"))?;
    let body = serde_json::to_string_pretty(&ChannelsFile {
        channels: list.to_vec(),
    })
    .map_err(|e| format!("failed to serialize channels.json: {e}"))?;
    write_private_atomically(&channels_path(home), body.as_bytes())
        .map_err(|e| format!("failed to write channels.json: {e}"))
}

pub fn save_channel(home: &Path, mut cfg: ChannelConfig) -> Result<ChannelConfig, String> {
    cfg.id = validate_channel_id(&cfg.id)?;
    cfg.name = cfg.name.trim().to_string();
    if cfg.name.is_empty() {
        cfg.name = cfg.id.clone();
    }
    cfg.allowed_senders = cfg
        .allowed_senders
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if cfg.kind == ChannelKind::Webhook {
        let url = cfg.endpoint_url.as_deref().map(str::trim).unwrap_or("");
        if !(url.starts_with("https://") || url.starts_with("http://127.0.0.1") || url.starts_with("http://localhost"))
        {
            return Err(
                "[ERR_CHANNEL_INVALID_URL] Webhook endpoint must use https:// (or localhost for testing)".to_string(),
            );
        }
    }
    let mut list = load_channels(home);
    if let Some(existing) = list.iter_mut().find(|c| c.id == cfg.id) {
        *existing = cfg.clone();
    } else {
        list.push(cfg.clone());
    }
    save_channels_list(home, &list)?;
    Ok(cfg)
}

pub fn remove_channel(home: &Path, id: &str) -> Result<bool, String> {
    let mut list = load_channels(home);
    let before = list.len();
    list.retain(|c| c.id != id);
    if list.len() != before {
        save_channels_list(home, &list)?;
        return Ok(true);
    }
    Ok(false)
}

/// Whether `odg daemon` should poll interactive IM channels (`false` while desktop app holds `desktop.pid`).
pub fn should_daemon_poll(home: &Path) -> bool {
    let pid_file = crate::daemon::desktop_pid_path(home);
    if !pid_file.is_file() {
        return true;
    }
    let Ok(raw) = std::fs::read_to_string(&pid_file) else {
        return true;
    };
    let Ok(pid) = raw.trim().parse::<u32>() else {
        return true;
    };
    // If desktop.pid matches a live process, yield polling to the desktop window.
    !is_pid_running(pid)
}

fn is_pid_running(pid: u32) -> bool {
    if pid == std::process::id() {
        return true;
    }
    #[cfg(unix)]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .output()
            .is_ok_and(|o| o.status.success())
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .creation_flags(0x0800_0000)
            .output()
            .ok()
            .is_some_and(|out| String::from_utf8_lossy(&out.stdout).contains(&pid.to_string()))
    }
    #[cfg(not(any(unix, windows)))]
    {
        false
    }
}
