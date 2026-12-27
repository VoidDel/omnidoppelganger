//! Fail-closed authentication, one-time anti-replay approval tokens, high-risk guards,
//! and outbound secret redaction for IM channels (`WS-6`).

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use regex::Regex;

use crate::sync_ext::MutexExt;

pub const DEFAULT_APPROVAL_CODE_TTL: Duration = Duration::from_secs(600);
pub const MAX_OUTBOUND_SUMMARY_CHARS: usize = 1_500;

/// Tools or reasons that must ALWAYS be approved locally on the desktop (never remotely via IM).
pub fn is_high_risk_remote_approval(tool: &str, reason: &str) -> bool {
    matches!(
        tool,
        "install_plugin" | "install_skill" | "add_mcp_server" | "language_server" | "document_runtime"
    ) || matches!(reason, "outside_write" | "git_write" | "sandbox_escape")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChannelAuthError {
    InteractiveDisabled,
    UnauthorizedSender,
    TokenExpiredOrUsed,
    HighRiskLocalOnly,
}

impl std::fmt::Display for ChannelAuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InteractiveDisabled => write!(f, "[ERR_CHANNEL_READONLY] Interactive remote approval is disabled"),
            Self::UnauthorizedSender => write!(f, "[ERR_CHANNEL_UNAUTHORIZED] Sender is not in allowed_senders"),
            Self::TokenExpiredOrUsed => write!(f, "[ERR_CHANNEL_TOKEN_INVALID] Approval code expired or already used"),
            Self::HighRiskLocalOnly => {
                write!(
                    f,
                    "[ERR_CHANNEL_HIGH_RISK] High-risk installations and outside-workspace writes require local desktop approval"
                )
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalTicket {
    pub session_id: String,
    pub tool_use_id: String,
    pub tool: String,
    pub reason: String,
    pub expires_at: Instant,
}

/// In-memory one-time approval code store with automatic expiration and single-use consumption.
#[derive(Default)]
pub struct ApprovalTokenStore {
    tickets: Mutex<HashMap<String, ApprovalTicket>>,
}

impl ApprovalTokenStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Issue a fresh random 8-character single-use approval code.
    pub fn issue(
        &self,
        session_id: impl Into<String>,
        tool_use_id: impl Into<String>,
        tool: impl Into<String>,
        reason: impl Into<String>,
        ttl: Duration,
    ) -> String {
        let mut map = self.tickets.lock_unpoisoned();
        let now = Instant::now();
        map.retain(|_, v| v.expires_at > now);

        let raw = uuid::Uuid::now_v7().simple().to_string();
        let code = raw[raw.len().saturating_sub(8)..].to_ascii_uppercase();
        map.insert(
            code.clone(),
            ApprovalTicket {
                session_id: session_id.into(),
                tool_use_id: tool_use_id.into(),
                tool: tool.into(),
                reason: reason.into(),
                expires_at: now + ttl,
            },
        );
        code
    }

    /// Authorize sender, enforce high-risk local-only rules, and atomically consume the one-time token.
    pub fn authorize_and_consume(
        &self,
        code: &str,
        sender_id: &str,
        allowed_senders: &[String],
        interactive_enabled: bool,
        approving: bool,
    ) -> Result<ApprovalTicket, ChannelAuthError> {
        if !interactive_enabled {
            return Err(ChannelAuthError::InteractiveDisabled);
        }
        let sender = sender_id.trim();
        if allowed_senders.is_empty() || !allowed_senders.iter().any(|s| s.trim() == sender) {
            return Err(ChannelAuthError::UnauthorizedSender);
        }

        let normalized = code.trim().to_ascii_uppercase();
        let mut map = self.tickets.lock_unpoisoned();
        let Some(existing) = map.get(&normalized) else {
            return Err(ChannelAuthError::TokenExpiredOrUsed);
        };
        if Instant::now() >= existing.expires_at {
            map.remove(&normalized);
            return Err(ChannelAuthError::TokenExpiredOrUsed);
        }
        if approving && is_high_risk_remote_approval(&existing.tool, &existing.reason) {
            return Err(ChannelAuthError::HighRiskLocalOnly);
        }
        map.remove(&normalized).ok_or(ChannelAuthError::TokenExpiredOrUsed)
    }
}

/// Redact common API keys / bearer tokens and truncate outbound IM notification summaries.
pub fn sanitize_outbound_text(raw: &str) -> String {
    static SECRET_RE: OnceLock<Regex> = OnceLock::new();
    let re = SECRET_RE.get_or_init(|| {
        Regex::new(
            r"(?x)
            \b(sk-[A-Za-z0-9_-]{12,})|
            \b(gh[pousr]_[A-Za-z0-9_]{16,})|
            \b(AIza[0-9A-Za-z_-]{20,})|
            \b(xox[baprs]-[0-9A-Za-z-]{10,})|
            (Bearer\s+[A-Za-z0-9._-]{16,})
            ",
        )
        .expect("static redaction regex must compile")
    });

    let redacted = re.replace_all(raw, "[REDACTED]");
    let mut chars = redacted.chars();
    let clipped: String = chars.by_ref().take(MAX_OUTBOUND_SUMMARY_CHARS).collect();
    if chars.next().is_some() {
        format!("{clipped}…")
    } else {
        clipped
    }
}
