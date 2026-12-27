//! Tauri IPC commands and headless business logic for IM notification & approval channels (`WS-6`).

use std::sync::Arc;

use odg_core::channels::{
    ChannelAuthError, ChannelConfig, ChannelStatusView, DEFAULT_APPROVAL_CODE_TTL, InboundAction, NoticeKind,
    OutboundNotice, channel_secret_key, is_high_risk_remote_approval, load_channels, parse_inbound_action,
    remove_channel as core_remove_channel, save_channel as core_save_channel, send_notice, validate_channel_id,
};
use odg_core::events::{Decision, Event, WorkflowStageStatus};
use odg_core::llm::Llm;
use tauri::State;

use crate::state::{App, AppCore};

pub fn list_channels_core<L: Llm + 'static>(core: &AppCore<L>) -> Vec<ChannelStatusView> {
    load_channels(&core.home)
        .into_iter()
        .map(|config| {
            let has_secret = core.settings.named_secret(&channel_secret_key(&config.id)).is_some();
            ChannelStatusView { config, has_secret }
        })
        .collect()
}

pub fn save_channel_core<L: Llm + 'static>(
    core: &AppCore<L>,
    config: ChannelConfig,
) -> Result<Vec<ChannelStatusView>, String> {
    core_save_channel(&core.home, config)?;
    Ok(list_channels_core(core))
}

pub fn remove_channel_core<L: Llm + 'static>(core: &AppCore<L>, id: &str) -> Result<Vec<ChannelStatusView>, String> {
    let valid_id = validate_channel_id(id)?;
    let _ = core_remove_channel(&core.home, &valid_id)?;
    let _ = core.settings.delete_named_secret(&channel_secret_key(&valid_id));
    Ok(list_channels_core(core))
}

pub fn save_channel_secret_core<L: Llm + 'static>(
    core: &AppCore<L>,
    id: &str,
    secret: &str,
) -> Result<Vec<ChannelStatusView>, String> {
    let valid_id = validate_channel_id(id)?;
    core.settings
        .save_named_secret(&channel_secret_key(&valid_id), secret)
        .map_err(|e| format!("failed to store channel secret: {e}"))?;
    Ok(list_channels_core(core))
}

pub fn delete_channel_secret_core<L: Llm + 'static>(
    core: &AppCore<L>,
    id: &str,
) -> Result<Vec<ChannelStatusView>, String> {
    let valid_id = validate_channel_id(id)?;
    core.settings
        .delete_named_secret(&channel_secret_key(&valid_id))
        .map_err(|e| format!("failed to delete channel secret: {e}"))?;
    Ok(list_channels_core(core))
}

pub async fn test_channel_core<L: Llm + 'static>(core: &AppCore<L>, id: &str) -> Result<String, String> {
    let valid_id = validate_channel_id(id)?;
    let cfg = load_channels(&core.home)
        .into_iter()
        .find(|c| c.id == valid_id)
        .ok_or_else(|| format!("[ERR_CHANNEL_NOT_FOUND] Channel `{valid_id}` not found"))?;
    let secret = core.settings.named_secret(&channel_secret_key(&cfg.id));
    let notice = OutboundNotice {
        kind: NoticeKind::TestPing,
        session_id: "test".to_string(),
        title: format!("OmniDoppelganger channel test ({})", cfg.name),
        summary: "Test notification from OmniDoppelganger desktop settings.".to_string(),
        approval_code: None,
        tool: None,
        detail: None,
    };
    send_notice(&cfg, secret.as_deref(), &notice).await?;
    Ok(format!("Delivered test ping to {}", cfg.name))
}

/// Dispatch sanitized outbound notifications to enabled channels when key session events occur.
/// Makes zero network calls when no channels are enabled.
pub async fn dispatch_channel_event_notices<L: Llm + 'static>(core: &AppCore<L>, session_id: &str, event: &Event) {
    let enabled: Vec<ChannelConfig> = load_channels(&core.home).into_iter().filter(|c| c.enabled).collect();
    if enabled.is_empty() {
        return;
    }

    let base_notice = match event {
        Event::ApprovalRequested {
            tool_use_id,
            tool,
            reason,
            detail,
            ..
        } => {
            let can_issue_code =
                !is_high_risk_remote_approval(tool, reason) && enabled.iter().any(|c| c.interactive_approval);
            let approval_code = can_issue_code.then(|| {
                core.approval_tokens
                    .issue(session_id, tool_use_id, tool, reason, DEFAULT_APPROVAL_CODE_TTL)
            });
            OutboundNotice {
                kind: NoticeKind::ApprovalWaiting,
                session_id: session_id.to_string(),
                title: format!("Approval requested ({tool})"),
                summary: reason.clone(),
                approval_code,
                tool: Some(tool.clone()),
                detail: Some(detail.clone()),
            }
        }
        Event::TurnEnd { reason, .. } => OutboundNotice {
            kind: if reason == "error" {
                NoticeKind::TurnFailed
            } else {
                NoticeKind::TurnCompleted
            },
            session_id: session_id.to_string(),
            title: format!("Session turn {reason}"),
            summary: format!("Session {session_id} finished with status: {reason}."),
            approval_code: None,
            tool: None,
            detail: None,
        },
        Event::WorkflowStageUpdated {
            stage_id,
            status: WorkflowStageStatus::WaitingGate,
            ..
        } => OutboundNotice {
            kind: NoticeKind::WorkflowGateWaiting,
            session_id: session_id.to_string(),
            title: format!("Workflow gate waiting ({stage_id})"),
            summary: format!("Stage `{stage_id}` is waiting for human approval in session {session_id}."),
            approval_code: None,
            tool: None,
            detail: None,
        },
        _ => return,
    };

    for cfg in enabled {
        let mut notice = base_notice.clone();
        if !cfg.interactive_approval {
            notice.approval_code = None;
        }
        let secret = core.settings.named_secret(&channel_secret_key(&cfg.id));
        let _ = send_notice(&cfg, secret.as_deref(), &notice).await;
    }
}

/// Process an inbound remote approval/rejection command from an IM channel (`CHN-01`..`CHN-04`).
/// Enforces sender whitelist, `interactive_approval` opt-in, one-time token consumption,
/// high-risk local-only approval block, and atomic resolution against concurrent desktop approvals.
#[allow(dead_code)]
pub async fn handle_remote_channel_action_core<L: Llm + 'static>(
    core: &Arc<AppCore<L>>,
    channel_id: &str,
    sender_id: &str,
    raw_action: &str,
) -> Result<String, String> {
    let cfg = load_channels(&core.home)
        .into_iter()
        .find(|c| c.id == channel_id && c.enabled)
        .ok_or_else(|| format!("[ERR_CHANNEL_DISABLED] Channel `{channel_id}` is not enabled"))?;

    let action = parse_inbound_action(raw_action)
        .ok_or_else(|| "[ERR_CHANNEL_INVALID_ACTION] Unrecognized channel command".to_string())?;

    let (code, approve) = match action {
        InboundAction::ApproveOnce { code } => (code, true),
        InboundAction::Reject { code } => (code, false),
        InboundAction::Steer { session_id, text } => {
            if !cfg.allowed_senders.iter().any(|s| s == sender_id) {
                return Err("[ERR_CHANNEL_UNAUTHORIZED] Sender is not in allowed_senders".to_string());
            }
            if !cfg.interactive_approval {
                return Err(
                    "[ERR_CHANNEL_INTERACTIVE_DISABLED] Interactive remote control is disabled for this channel"
                        .to_string(),
                );
            }
            let session = core.live(&session_id).await.map_err(|e| e.to_string())?;
            session.send(text);
            return Ok(format!("Sent steer message to {session_id} via {channel_id}"));
        }
    };

    let ticket = core
        .approval_tokens
        .authorize_and_consume(
            &code,
            sender_id,
            &cfg.allowed_senders,
            cfg.interactive_approval,
            approve,
        )
        .map_err(|err| match err {
            ChannelAuthError::UnauthorizedSender => {
                "[ERR_CHANNEL_UNAUTHORIZED] Sender is not in allowed_senders".to_string()
            }
            ChannelAuthError::InteractiveDisabled => {
                "[ERR_CHANNEL_INTERACTIVE_DISABLED] Interactive remote approval is disabled for this channel"
                    .to_string()
            }
            ChannelAuthError::TokenExpiredOrUsed => {
                "[ERR_CHANNEL_TOKEN_INVALID] Approval code is invalid, expired, or already used".to_string()
            }
            ChannelAuthError::HighRiskLocalOnly => {
                "[ERR_CHANNEL_HIGH_RISK_LOCAL_ONLY] High-risk approvals must be confirmed locally on desktop"
                    .to_string()
            }
        })?;

    let session = core.live(&ticket.session_id).await.map_err(|e| e.to_string())?;
    let decision = if approve { Decision::AllowOnce } else { Decision::Deny };
    let source = format!("channel:{channel_id}");
    if !session.resolve_approval_from(&ticket.tool_use_id, decision, source) {
        return Err("[ERR_CHANNEL_ALREADY_RESOLVED] Approval was already resolved or expired".to_string());
    }
    Ok(if approve {
        format!("Approved {} via {}", ticket.tool, channel_id)
    } else {
        format!("Rejected {} via {}", ticket.tool, channel_id)
    })
}

#[tauri::command]
pub fn list_channels(app: State<'_, App>) -> Vec<ChannelStatusView> {
    list_channels_core(&app.0)
}

#[tauri::command]
pub fn save_channel(app: State<'_, App>, channel: ChannelConfig) -> Result<Vec<ChannelStatusView>, String> {
    save_channel_core(&app.0, channel)
}

#[tauri::command]
pub fn remove_channel(app: State<'_, App>, id: String) -> Result<Vec<ChannelStatusView>, String> {
    remove_channel_core(&app.0, &id)
}

#[tauri::command]
pub fn save_channel_secret(app: State<'_, App>, id: String, secret: String) -> Result<Vec<ChannelStatusView>, String> {
    save_channel_secret_core(&app.0, &id, &secret)
}

#[tauri::command]
pub fn delete_channel_secret(app: State<'_, App>, id: String) -> Result<Vec<ChannelStatusView>, String> {
    delete_channel_secret_core(&app.0, &id)
}

#[tauri::command]
pub async fn test_channel(app: State<'_, App>, id: String) -> Result<String, String> {
    test_channel_core(&app.0, &id).await
}
