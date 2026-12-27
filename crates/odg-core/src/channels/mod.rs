//! Lightweight off-desk IM notification & remote approval bridge (`WS-6`).

pub mod adapters;
pub mod auth;
pub mod config;

pub use adapters::{InboundAction, NoticeKind, OutboundNotice, parse_inbound_action, send_notice};
pub use auth::{
    ApprovalTicket, ApprovalTokenStore, ChannelAuthError, DEFAULT_APPROVAL_CODE_TTL, is_high_risk_remote_approval,
    sanitize_outbound_text,
};
pub use config::{
    ChannelConfig, ChannelKind, ChannelStatusView, channel_secret_key, load_channels, remove_channel, save_channel,
    should_daemon_poll, validate_channel_id,
};

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn chn_01_02_03_enforces_whitelist_one_time_replay_and_high_risk_blocks() {
        let store = ApprovalTokenStore::new();
        let allowed = vec!["user-42".to_string()];

        // Normal command approval.
        let code = store.issue("s1", "tu-1", "run_command", "command", Duration::from_secs(60));
        assert_eq!(
            store.authorize_and_consume(&code, "evil-99", &allowed, true, true),
            Err(ChannelAuthError::UnauthorizedSender)
        );
        assert_eq!(
            store.authorize_and_consume(&code, "user-42", &allowed, false, true),
            Err(ChannelAuthError::InteractiveDisabled)
        );
        let ticket = store
            .authorize_and_consume(&code, "user-42", &allowed, true, true)
            .unwrap();
        assert_eq!(ticket.tool_use_id, "tu-1");
        // Replay must fail!
        assert_eq!(
            store.authorize_and_consume(&code, "user-42", &allowed, true, true),
            Err(ChannelAuthError::TokenExpiredOrUsed)
        );

        // High-risk install tool must be blocked for remote approval, while remote rejection still works.
        let install_code = store.issue("s1", "tu-2", "install_plugin", "install", Duration::from_secs(60));
        assert_eq!(
            store.authorize_and_consume(&install_code, "user-42", &allowed, true, true),
            Err(ChannelAuthError::HighRiskLocalOnly)
        );
        let rejected = store
            .authorize_and_consume(&install_code, "user-42", &allowed, true, false)
            .unwrap();
        assert_eq!(rejected.tool_use_id, "tu-2");
    }

    #[test]
    fn chn_05_redacts_secrets_and_never_writes_tokens_to_channels_json() {
        let redacted = sanitize_outbound_text("Using sk-proj-1234567890abcdef and ghp_abcdefghijklmnopqrst123456");
        assert!(!redacted.contains("sk-proj-1234567890abcdef"));
        assert!(!redacted.contains("ghp_abcdefghijklmnopqrst123456"));
        assert!(redacted.contains("[REDACTED]"));

        let home = tempfile::tempdir().unwrap();
        save_channel(
            home.path(),
            ChannelConfig {
                id: "tg-main".into(),
                name: "My Telegram".into(),
                kind: ChannelKind::Telegram,
                enabled: true,
                interactive_approval: false,
                allowed_senders: vec!["12345".into()],
                chat_id: Some("12345".into()),
                endpoint_url: None,
            },
        )
        .unwrap();
        let raw = std::fs::read_to_string(home.path().join("channels.json")).unwrap();
        assert!(!raw.contains("token"));
        assert!(raw.contains("tg-main"));
    }

    #[test]
    fn chn_06_daemon_yields_when_desktop_pid_is_current_process() {
        let home = tempfile::tempdir().unwrap();
        assert!(should_daemon_poll(home.path()));
        crate::daemon::write_desktop_pid(home.path());
        assert!(!should_daemon_poll(home.path()));
        crate::daemon::clear_desktop_pid(home.path());
        assert!(should_daemon_poll(home.path()));
    }

    #[tokio::test]
    async fn webhook_and_telegram_adapters_deliver_signed_sanitized_notices() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .await;
            req
        });

        let cfg = ChannelConfig {
            id: "wh-1".into(),
            name: "Local Webhook".into(),
            kind: ChannelKind::Webhook,
            enabled: true,
            interactive_approval: false,
            allowed_senders: vec![],
            chat_id: None,
            endpoint_url: Some(format!("http://127.0.0.1:{port}/hook")),
        };
        let notice = OutboundNotice {
            kind: NoticeKind::TurnCompleted,
            session_id: "s1".into(),
            title: "Build finished".into(),
            summary: "Done without leaking sk-secretkey1234567890".into(),
            approval_code: None,
            tool: None,
            detail: None,
        };
        send_notice(&cfg, Some("my-signing-secret"), &notice).await.unwrap();
        let req = server.await.unwrap();
        assert!(req.to_ascii_lowercase().contains("x-odg-signature: sha256="));
        assert!(req.contains("[REDACTED]"));
        assert!(!req.contains("sk-secretkey1234567890"));
    }
}
