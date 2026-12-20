//! Cross-platform `SSH_ASKPASS` loopback IPC bridge so system `ssh` password, passphrase,
//! 2FA OTP, and unknown `HostKey` fingerprint prompts surface in the desktop UI without
//! spawning a console window or shipping a separate helper executable.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader as AsyncBufReader};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

use crate::remote::types::{SshAuthPrompt, SshAuthResponse};
use crate::sync_ext::MutexExt;

pub const ENV_ASKPASS_MODE: &str = "ODG_SSH_ASKPASS_INTERNAL";
pub const ENV_ASKPASS_ADDR: &str = "ODG_SSH_ASKPASS_ADDR";
pub const ENV_ASKPASS_TOKEN: &str = "ODG_SSH_ASKPASS_TOKEN";
pub const ENV_ASKPASS_DEST: &str = "ODG_SSH_ASKPASS_DEST";

#[derive(Debug, Serialize, Deserialize)]
struct WireAskRequest {
    token: String,
    destination: String,
    prompt: String,
}

/// If the current process was invoked by OpenSSH as `SSH_ASKPASS`, forward the prompt to the
/// parent desktop app over loopback TCP, print the user's answer to stdout, and exit immediately.
pub fn maybe_run_askpass_helper() -> Option<i32> {
    std::env::var_os(ENV_ASKPASS_MODE)?;
    let code = match run_askpass_sync() {
        Ok(answer) => {
            let mut out = std::io::stdout();
            let _ = writeln!(out, "{answer}");
            let _ = out.flush();
            0
        }
        Err(_) => 1,
    };
    Some(code)
}

fn run_askpass_sync() -> Result<String, String> {
    let addr = std::env::var(ENV_ASKPASS_ADDR).map_err(|e| e.to_string())?;
    let token = std::env::var(ENV_ASKPASS_TOKEN).map_err(|e| e.to_string())?;
    let destination = std::env::var(ENV_ASKPASS_DEST).unwrap_or_default();
    let prompt = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "SSH authentication:".to_string());

    let mut stream = TcpStream::connect(&addr).map_err(|e| e.to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(180)));
    let req = serde_json::to_string(&WireAskRequest {
        token,
        destination,
        prompt,
    })
    .map_err(|e| e.to_string())?;
    stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
    stream.write_all(b"\n").map_err(|e| e.to_string())?;
    stream.flush().map_err(|e| e.to_string())?;

    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).map_err(|e| e.to_string())?;
    let resp: SshAuthResponse = serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
    if resp.approved {
        Ok(resp.value)
    } else {
        Err("cancelled".to_string())
    }
}

fn is_echo_prompt(prompt: &str) -> bool {
    let lower = prompt.to_ascii_lowercase();
    lower.contains("yes/no")
        || lower.contains("fingerprint")
        || lower.contains("continue connecting")
        || lower.contains("host key")
}

/// Parent-process `SSH_ASKPASS` broker owned by `RemoteHub`.
pub struct SshAskpassBroker {
    addr: String,
    token: String,
    next_id: AtomicU64,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<SshAuthResponse>>>>,
}

impl SshAskpassBroker {
    pub async fn bind<F>(on_prompt: F) -> Result<Arc<Self>, String>
    where
        F: Fn(SshAuthPrompt) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| format!("failed to bind askpass broker: {e}"))?;
        let addr = listener.local_addr().map_err(|e| e.to_string())?.to_string();
        let token = format!("{}{}", uuid::Uuid::now_v7().simple(), uuid::Uuid::now_v7().simple());
        let broker = Arc::new(Self {
            addr,
            token: token.clone(),
            next_id: AtomicU64::new(1),
            pending: Arc::new(Mutex::new(HashMap::new())),
        });

        let b_ref = broker.clone();
        let emit = Arc::new(on_prompt);
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let broker_conn = b_ref.clone();
                let emit_conn = emit.clone();
                let expected_token = token.clone();
                tokio::spawn(async move {
                    let (read_half, mut write_half) = stream.into_split();
                    let mut line = String::new();
                    if AsyncBufReader::new(read_half).read_line(&mut line).await.is_err() {
                        return;
                    }
                    let Ok(req) = serde_json::from_str::<WireAskRequest>(line.trim()) else {
                        return;
                    };
                    if req.token != expected_token {
                        return;
                    }
                    let id = format!("askpass-{}", broker_conn.next_id.fetch_add(1, Ordering::Relaxed));
                    let (tx, rx) = oneshot::channel();
                    broker_conn.pending.lock_unpoisoned().insert(id.clone(), tx);
                    emit_conn(SshAuthPrompt {
                        id: id.clone(),
                        destination: req.destination,
                        echo: is_echo_prompt(&req.prompt),
                        prompt: req.prompt,
                    });
                    let answer = match tokio::time::timeout(Duration::from_secs(180), rx).await {
                        Ok(Ok(resp)) => resp,
                        _ => {
                            broker_conn.pending.lock_unpoisoned().remove(&id);
                            SshAuthResponse {
                                approved: false,
                                value: String::new(),
                            }
                        }
                    };
                    if let Ok(json_line) = serde_json::to_string(&answer) {
                        let _ = write_half.write_all(format!("{json_line}\n").as_bytes()).await;
                        let _ = write_half.flush().await;
                    }
                });
            }
        });

        Ok(broker)
    }

    pub fn addr(&self) -> &str {
        &self.addr
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn resolve(&self, id: &str, response: SshAuthResponse) -> bool {
        if let Some(tx) = self.pending.lock_unpoisoned().remove(id) {
            let _ = tx.send(response);
            true
        } else {
            false
        }
    }
}
