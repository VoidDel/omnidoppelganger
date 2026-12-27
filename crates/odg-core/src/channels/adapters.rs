//! Outbound adapters and inbound command parsers for Telegram, Feishu, and generic Webhooks (`WS-6`).

use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::auth::sanitize_outbound_text;
use super::config::{ChannelConfig, ChannelKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoticeKind {
    TurnCompleted,
    ApprovalWaiting,
    QuestionWaiting,
    WorkflowGateWaiting,
    TurnFailed,
    TestPing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboundNotice {
    pub kind: NoticeKind,
    pub session_id: String,
    pub title: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InboundAction {
    ApproveOnce { code: String },
    Reject { code: String },
    Steer { session_id: String, text: String },
}

/// Parse an inbound text reply or callback data (`approve:CODE`, `reject:CODE`, `approve CODE`, `reject CODE`).
pub fn parse_inbound_action(raw: &str) -> Option<InboundAction> {
    let trimmed = raw.trim();
    if let Some(code) = trimmed
        .strip_prefix("approve:")
        .or_else(|| trimmed.strip_prefix("/approve "))
        .or_else(|| trimmed.strip_prefix("approve "))
        .or_else(|| trimmed.strip_prefix("准 "))
    {
        let code = code.trim();
        if !code.is_empty() {
            return Some(InboundAction::ApproveOnce { code: code.to_string() });
        }
    }
    if let Some(code) = trimmed
        .strip_prefix("reject:")
        .or_else(|| trimmed.strip_prefix("/reject "))
        .or_else(|| trimmed.strip_prefix("reject "))
        .or_else(|| trimmed.strip_prefix("驳回 "))
    {
        let code = code.trim();
        if !code.is_empty() {
            return Some(InboundAction::Reject { code: code.to_string() });
        }
    }
    if let Some(rest) = trimmed.strip_prefix("steer ") {
        let (sid, msg) = rest.trim().split_once(' ')?;
        if !sid.is_empty() && !msg.trim().is_empty() {
            return Some(InboundAction::Steer {
                session_id: sid.to_string(),
                text: msg.trim().to_string(),
            });
        }
    }
    None
}

fn format_notice_message(notice: &OutboundNotice) -> String {
    let safe_summary = sanitize_outbound_text(&notice.summary);
    let mut lines = vec![format!("[OmniDoppelganger] {}", notice.title), safe_summary];
    if let (Some(tool), Some(detail)) = (&notice.tool, &notice.detail) {
        lines.push(format!("Action: {} — {}", tool, sanitize_outbound_text(detail)));
    }
    if let Some(code) = &notice.approval_code {
        lines.push(format!(
            "Approval code: {code} (reply `approve {code}` or `reject {code}`)"
        ));
    }
    lines.join("\n")
}

/// Send an [`OutboundNotice`] over the configured channel adapter.
pub async fn send_notice(cfg: &ChannelConfig, secret: Option<&str>, notice: &OutboundNotice) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| format!("failed to create channel http client: {e}"))?;

    let text = format_notice_message(notice);

    match cfg.kind {
        ChannelKind::Telegram => {
            let token = secret
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("[ERR_CHANNEL_NO_SECRET] Telegram bot token is missing")?;
            let chat_id = cfg
                .chat_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("[ERR_CHANNEL_NO_CHAT] Telegram chat_id is missing")?;
            let api_base = cfg
                .endpoint_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("https://api.telegram.org")
                .trim_end_matches('/');
            let url = format!("{api_base}/bot{token}/sendMessage");
            let mut body = json!({
                "chat_id": chat_id,
                "text": text,
            });
            if let Some(code) = &notice.approval_code
                && cfg.interactive_approval
            {
                body["reply_markup"] = json!({
                    "inline_keyboard": [[
                        { "text": "Approve once", "callback_data": format!("approve:{code}") },
                        { "text": "Reject", "callback_data": format!("reject:{code}") }
                    ]]
                });
            }
            let resp = client
                .post(&url)
                .json(&body)
                .send()
                .await
                .map_err(|e| format!("Telegram request failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("Telegram returned HTTP {}", resp.status().as_u16()));
            }
            Ok(())
        }
        ChannelKind::Feishu => {
            let url = cfg
                .endpoint_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("[ERR_CHANNEL_INVALID_URL] Feishu webhook URL is missing")?;
            let body = json!({
                "msg_type": "text",
                "content": { "text": text }
            });
            let resp = client
                .post(url)
                .json(&body)
                .send()
                .await
                .map_err(|e| format!("Feishu request failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("Feishu returned HTTP {}", resp.status().as_u16()));
            }
            Ok(())
        }
        ChannelKind::Webhook => {
            let url = cfg
                .endpoint_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("[ERR_CHANNEL_INVALID_URL] Webhook URL is missing")?;
            let payload = json!({
                "kind": notice.kind,
                "session_id": notice.session_id,
                "title": notice.title,
                "summary": sanitize_outbound_text(&notice.summary),
                "text": text,
            });
            let raw = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            let mut req = client
                .post(url)
                .header(reqwest::header::CONTENT_TYPE, "application/json");
            if let Some(sec) = secret.map(str::trim).filter(|s| !s.is_empty()) {
                let mut hasher = Sha256::new();
                hasher.update(sec.as_bytes());
                hasher.update(b".");
                hasher.update(&raw);
                let digest = hasher.finalize();
                let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
                req = req.header("X-ODG-Signature", format!("sha256={hex}"));
            }
            let resp = req
                .body(raw)
                .send()
                .await
                .map_err(|e| format!("Webhook request failed: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("Webhook returned HTTP {}", resp.status().as_u16()));
            }
            Ok(())
        }
    }
}
