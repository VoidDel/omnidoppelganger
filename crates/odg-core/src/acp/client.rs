//! Async bidirectional JSON-RPC 2.0 ACP client over stdio or in-memory test streams (`WS-1`).

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::cli_agents::ALL_PROVIDER_KEY_ENVS;
use crate::events::{Decision, Event};
use crate::explorer;
use crate::llm::StreamDelta;
use crate::policy::Mode;
use crate::undo;

use super::permissions::{PermissionDecision, evaluate_permission, map_decision_to_option};
use super::protocol::{
    AgentCapabilities, IncomingMessage, NormalizedUpdate, PermissionRequest, RpcErrorObj, RpcFramer,
    parse_session_update, permission_cancelled_result, permission_selected_result,
};
use super::registry::AcpAgentConfig;

pub const ERR_ACP_SPAWN_FAILED: &str = "ERR_ACP_SPAWN_FAILED";
pub const ERR_ACP_HANDSHAKE_FAILED: &str = "ERR_ACP_HANDSHAKE_FAILED";
pub const ERR_ACP_PROTOCOL: &str = "ERR_ACP_PROTOCOL";
pub const ERR_ACP_TIMEOUT: &str = "ERR_ACP_TIMEOUT";

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const TURN_IDLE_TIMEOUT: Duration = Duration::from_secs(600);

fn coded(code: &str, msg: impl std::fmt::Display) -> String {
    format!("[{code}] {msg}")
}

/// Boxed future returned by [`AcpSink::request_permission`].
pub type PermissionFuture<'a> =
    std::pin::Pin<Box<dyn std::future::Future<Output = Option<(Decision, bool)>> + Send + 'a>>;

/// Callback sink connecting an ACP turn to an ODG [`crate::agent::Session`].
pub trait AcpSink: Send + Sync {
    fn log(&self, event: Event) -> Result<(), String>;
    fn stream(&self, delta: StreamDelta);
    /// Request interactive user approval through ODG's native approval card.
    /// Returns `(decision, timed_out)` or `None` when cancelled.
    fn request_permission<'a>(
        &'a self,
        tool_use_id: String,
        tool: String,
        reason: String,
        detail: String,
        cancel: &'a CancellationToken,
    ) -> PermissionFuture<'a>;
}

/// Parameters for executing a single user turn over ACP.
pub struct AcpTurnParams<'a> {
    pub agent: &'a AcpAgentConfig,
    pub workspace: &'a Path,
    pub snapshots: Option<&'a Path>,
    pub turn: u64,
    pub prompt: String,
    pub external_session_id: Option<String>,
    pub model: String,
    pub mode: Mode,
    pub read_only: bool,
}

/// Guard ensuring child process tree cleanup on drop.
struct ChildProcessGuard(Option<u32>);

impl ChildProcessGuard {
    fn kill_now(&mut self) {
        let Some(pid) = self.0.take() else { return };
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(0x0800_0000)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        #[cfg(unix)]
        {
            let _ = std::process::Command::new("kill")
                .args(["-KILL", "--", &format!("-{pid}")])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
    }
}

impl Drop for ChildProcessGuard {
    fn drop(&mut self) {
        self.kill_now();
    }
}

/// Build a scrubbed `tokio::process::Command` for spawning an ACP agent process.
pub fn build_acp_command(agent: &AcpAgentConfig, workspace: &Path) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(&agent.command);
    cmd.args(&agent.args)
        .current_dir(workspace)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // Strip unrelated cloud provider credentials so the ACP agent only receives its explicit env.
    for key in ALL_PROVIDER_KEY_ENVS {
        if !agent.env.contains_key(*key) {
            cmd.env_remove(key);
        }
    }
    for (k, v) in &agent.env {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    cmd
}

/// Test connectivity to an ACP agent by running an `initialize` handshake.
pub async fn test_agent_connection(agent: &AcpAgentConfig, workspace: &Path) -> Result<AgentCapabilities, String> {
    let mut cmd = build_acp_command(agent, workspace);
    let mut child = cmd
        .spawn()
        .map_err(|e| coded(ERR_ACP_SPAWN_FAILED, format!("failed to spawn {}: {e}", agent.command)))?;
    let mut guard = ChildProcessGuard(child.id());
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| coded(ERR_ACP_SPAWN_FAILED, "missing child stdin"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| coded(ERR_ACP_SPAWN_FAILED, "missing child stdout"))?;

    let result = test_handshake_over_stream(stdout, stdin).await;
    guard.kill_now();
    let _ = child.kill().await;
    result
}

pub async fn test_handshake_over_stream<R, W>(mut reader: R, mut writer: W) -> Result<AgentCapabilities, String>
where
    R: AsyncRead + Unpin + Send,
    W: AsyncWrite + Unpin + Send,
{
    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientInfo": { "name": "OmniDoppelganger", "version": env!("CARGO_PKG_VERSION") },
            "clientCapabilities": {
                "fs": { "readTextFile": true, "writeTextFile": true }
            }
        }
    });
    write_ndjson(&mut writer, &init_req).await?;

    let mut framer = RpcFramer::new();
    let mut buf = [0u8; 8192];
    let deadline = tokio::time::Instant::now() + HANDSHAKE_TIMEOUT;
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err(coded(ERR_ACP_TIMEOUT, "ACP initialize handshake timed out"));
        }
        let read = tokio::time::timeout(deadline - now, reader.read(&mut buf))
            .await
            .map_err(|_| coded(ERR_ACP_TIMEOUT, "ACP initialize handshake timed out"))?
            .map_err(|e| coded(ERR_ACP_HANDSHAKE_FAILED, format!("read failed: {e}")))?;
        if read == 0 {
            return Err(coded(
                ERR_ACP_HANDSHAKE_FAILED,
                "ACP agent exited before initialize response",
            ));
        }
        for msg in framer.push(&buf[..read]).map_err(|e| coded(ERR_ACP_PROTOCOL, e))? {
            if let IncomingMessage::Response { id, result, error } = msg
                && id == json!(1)
            {
                if let Some(err) = error {
                    return Err(coded(
                        ERR_ACP_HANDSHAKE_FAILED,
                        format!("{}: {}", err.code, err.message),
                    ));
                }
                let caps = result
                    .and_then(|v| serde_json::from_value::<AgentCapabilities>(v).ok())
                    .unwrap_or_default();
                return Ok(caps);
            }
        }
    }
}

async fn write_ndjson<W: AsyncWrite + Unpin>(writer: &mut W, msg: &Value) -> Result<(), String> {
    let mut line = serde_json::to_vec(msg).map_err(|e| coded(ERR_ACP_PROTOCOL, e))?;
    line.push(b'\n');
    writer
        .write_all(&line)
        .await
        .map_err(|e| coded(ERR_ACP_PROTOCOL, format!("write failed: {e}")))?;
    writer
        .flush()
        .await
        .map_err(|e| coded(ERR_ACP_PROTOCOL, format!("flush failed: {e}")))?;
    Ok(())
}

/// Run one full ACP turn by spawning the configured ACP agent process.
pub async fn run_turn(
    params: AcpTurnParams<'_>,
    sink: &dyn AcpSink,
    cancel: &CancellationToken,
) -> Result<&'static str, String> {
    let mut cmd = build_acp_command(params.agent, params.workspace);
    let mut child = cmd.spawn().map_err(|e| {
        coded(
            ERR_ACP_SPAWN_FAILED,
            format!("failed to spawn {}: {e}", params.agent.command),
        )
    })?;
    let mut guard = ChildProcessGuard(child.id());
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| coded(ERR_ACP_SPAWN_FAILED, "missing child stdin"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| coded(ERR_ACP_SPAWN_FAILED, "missing child stdout"))?;

    let outcome = run_turn_over_stream(stdout, stdin, params, sink, cancel).await;
    guard.kill_now();
    let _ = child.kill().await;
    outcome
}

/// Execute an ACP turn over arbitrary async `reader`/`writer` streams (used in production and mock tests).
pub async fn run_turn_over_stream<R, W>(
    mut reader: R,
    mut writer: W,
    params: AcpTurnParams<'_>,
    sink: &dyn AcpSink,
    cancel: &CancellationToken,
) -> Result<&'static str, String>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let writer_task = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if write_ndjson(&mut writer, &msg).await.is_err() {
                break;
            }
        }
    });

    let (in_tx, mut in_rx) = mpsc::unbounded_channel::<Result<IncomingMessage, String>>();
    let reader_task = tokio::spawn(async move {
        let mut framer = RpcFramer::new();
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => match framer.push(&buf[..n]) {
                    Ok(msgs) => {
                        for msg in msgs {
                            if in_tx.send(Ok(msg)).is_err() {
                                return;
                            }
                        }
                    }
                    Err(e) => {
                        let _ = in_tx.send(Err(e));
                        return;
                    }
                },
                Err(e) => {
                    let _ = in_tx.send(Err(format!("ACP stdout read failed: {e}")));
                    return;
                }
            }
        }
    });

    let next_id = AtomicI64::new(1);
    let send_req = |method: &str, req_params: Value| -> Result<i64, String> {
        let id = next_id.fetch_add(1, Ordering::Relaxed);
        out_tx
            .send(json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": req_params,
            }))
            .map_err(|_| coded(ERR_ACP_PROTOCOL, "ACP writer closed"))?;
        Ok(id)
    };
    let send_resp = |id: Value, result: Value| {
        let _ = out_tx.send(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        }));
    };
    let send_err = |id: Value, code: i64, message: String| {
        let _ = out_tx.send(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": RpcErrorObj { code, message, data: None },
        }));
    };

    // 1. Handshake (`initialize`).
    let init_id = send_req(
        "initialize",
        json!({
            "protocolVersion": 1,
            "clientInfo": { "name": "OmniDoppelganger", "version": env!("CARGO_PKG_VERSION") },
            "clientCapabilities": {
                "fs": { "readTextFile": true, "writeTextFile": true }
            }
        }),
    )?;
    let init_val = wait_for_response(&mut in_rx, init_id, HANDSHAKE_TIMEOUT, cancel)
        .await
        .map_err(|e| coded(ERR_ACP_HANDSHAKE_FAILED, e))?;
    let caps: AgentCapabilities = serde_json::from_value(init_val).unwrap_or_default();

    // 2. Establish or resume ACP session.
    let acp_session_id = if let Some(existing) = params.external_session_id.as_deref()
        && caps.load_session
    {
        let load_id = send_req(
            "session/load",
            json!({
                "sessionId": existing,
                "cwd": params.workspace.display().to_string(),
                "mcpServers": [],
            }),
        )?;
        match wait_for_response(&mut in_rx, load_id, RPC_TIMEOUT, cancel).await {
            Ok(_) => existing.to_string(),
            Err(_) => {
                let new_id = send_req(
                    "session/new",
                    json!({
                        "cwd": params.workspace.display().to_string(),
                        "mcpServers": [],
                    }),
                )?;
                let res = wait_for_response(&mut in_rx, new_id, RPC_TIMEOUT, cancel).await?;
                res.get("sessionId")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| coded(ERR_ACP_PROTOCOL, "session/new missing sessionId"))?
                    .to_string()
            }
        }
    } else {
        let new_id = send_req(
            "session/new",
            json!({
                "cwd": params.workspace.display().to_string(),
                "mcpServers": [],
            }),
        )?;
        let res = wait_for_response(&mut in_rx, new_id, RPC_TIMEOUT, cancel).await?;
        res.get("sessionId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| coded(ERR_ACP_PROTOCOL, "session/new missing sessionId"))?
            .to_string()
    };

    let backend_key = format!("acp:{}", params.agent.id);
    if params.external_session_id.as_deref() != Some(acp_session_id.as_str()) {
        sink.log(Event::ExternalSession {
            backend: backend_key,
            session_id: acp_session_id.clone(),
        })?;
    }

    // 3. Dispatch `session/prompt` and process streaming updates + reverse requests until response.
    let prompt_id = send_req(
        "session/prompt",
        json!({
            "sessionId": acp_session_id,
            "prompt": [{ "type": "text", "text": params.prompt }],
        }),
    )?;

    let mut text_buf = String::new();
    let mut thinking_buf = String::new();
    let mut active_tools: HashMap<String, String> = HashMap::new();
    let mut closed_tools: HashSet<String> = HashSet::new();
    let mut next_block_idx = 0usize;
    let mut text_idx: Option<usize> = None;
    let mut think_idx: Option<usize> = None;

    let flush_text_and_thinking = |text_buf: &mut String, thinking_buf: &mut String| -> Result<(), String> {
        let mut blocks = Vec::new();
        if !thinking_buf.is_empty() {
            blocks.push(json!({ "type": "thinking", "thinking": std::mem::take(thinking_buf) }));
        }
        if !text_buf.is_empty() {
            blocks.push(json!({ "type": "text", "text": std::mem::take(text_buf) }));
        }
        if !blocks.is_empty() {
            sink.log(Event::AssistantMessage {
                content: blocks,
                stop_reason: Some("end_turn".to_string()),
                model: params.model.clone(),
                usage: Value::Null,
                tokens: None,
            })?;
        }
        Ok(())
    };

    let close_dangling_tools = |active_tools: &mut HashMap<String, String>, reason: &str| {
        for (tool_id, tool_name) in active_tools.drain() {
            let _ = sink.log(Event::ToolResult {
                tool_use_id: tool_id,
                tool: tool_name,
                content: reason.to_string(),
                is_error: true,
                meta: Value::Null,
                images: Vec::new(),
            });
        }
    };

    let outcome: Result<&'static str, String> = loop {
        let msg = tokio::select! {
            () = cancel.cancelled() => {
                let _ = out_tx.send(json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": acp_session_id },
                }));
                let _ = flush_text_and_thinking(&mut text_buf, &mut thinking_buf);
                close_dangling_tools(&mut active_tools, "Cancelled before tool completed.");
                break Ok("cancelled");
            }
            next = tokio::time::timeout(TURN_IDLE_TIMEOUT, in_rx.recv()) => {
                match next {
                    Err(_) => {
                        let _ = flush_text_and_thinking(&mut text_buf, &mut thinking_buf);
                        close_dangling_tools(&mut active_tools, "ACP agent timed out.");
                        break Err(coded(ERR_ACP_TIMEOUT, "ACP turn idle timeout exceeded"));
                    }
                    Ok(None) => {
                        let _ = flush_text_and_thinking(&mut text_buf, &mut thinking_buf);
                        close_dangling_tools(&mut active_tools, "ACP agent exited unexpectedly.");
                        break Err(coded(ERR_ACP_PROTOCOL, "ACP agent exited before completing prompt"));
                    }
                    Ok(Some(Err(err))) => {
                        let _ = flush_text_and_thinking(&mut text_buf, &mut thinking_buf);
                        close_dangling_tools(&mut active_tools, "ACP protocol error.");
                        break Err(coded(ERR_ACP_PROTOCOL, err));
                    }
                    Ok(Some(Ok(msg))) => msg,
                }
            }
        };

        match msg {
            IncomingMessage::Response { id, result: _, error } if id == json!(prompt_id) => {
                flush_text_and_thinking(&mut text_buf, &mut thinking_buf)?;
                close_dangling_tools(&mut active_tools, "ACP turn ended before tool result arrived.");
                if let Some(err) = error {
                    break Err(coded(ERR_ACP_PROTOCOL, format!("{}: {}", err.code, err.message)));
                }
                break Ok("completed");
            }
            IncomingMessage::Notification {
                method,
                params: nparams,
            } if method == "session/update" => match parse_session_update(&nparams) {
                NormalizedUpdate::MessageChunk(chunk) => {
                    let idx = *text_idx.get_or_insert_with(|| {
                        let i = next_block_idx;
                        next_block_idx += 1;
                        i
                    });
                    text_buf.push_str(&chunk);
                    sink.stream(StreamDelta::TextDelta {
                        index: idx,
                        text: chunk,
                    });
                }
                NormalizedUpdate::ThoughtChunk(chunk) => {
                    let idx = *think_idx.get_or_insert_with(|| {
                        let i = next_block_idx;
                        next_block_idx += 1;
                        i
                    });
                    thinking_buf.push_str(&chunk);
                    sink.stream(StreamDelta::ThinkingDelta {
                        index: idx,
                        text: chunk,
                    });
                }
                NormalizedUpdate::ToolCallStart {
                    id,
                    name,
                    title: _,
                    input,
                } => {
                    flush_text_and_thinking(&mut text_buf, &mut thinking_buf)?;
                    text_idx = None;
                    think_idx = None;
                    if !active_tools.contains_key(&id) && !closed_tools.contains(&id) {
                        let idx = next_block_idx;
                        next_block_idx += 1;
                        sink.stream(StreamDelta::ToolUseStart {
                            index: idx,
                            id: id.clone(),
                            name: name.clone(),
                        });
                        sink.log(Event::AssistantMessage {
                            content: vec![json!({
                                "type": "tool_use",
                                "id": id,
                                "name": name,
                                "input": input,
                            })],
                            stop_reason: Some("tool_use".to_string()),
                            model: params.model.clone(),
                            usage: Value::Null,
                            tokens: None,
                        })?;
                        active_tools.insert(id, name);
                    }
                }
                NormalizedUpdate::ToolCallUpdate {
                    id,
                    status,
                    output,
                    is_error,
                } => {
                    let terminal = matches!(
                        status.as_str(),
                        "completed" | "done" | "failed" | "error" | "rejected" | "cancelled"
                    );
                    if terminal && let Some(tool_name) = active_tools.remove(&id) {
                        closed_tools.insert(id.clone());
                        sink.log(Event::ToolResult {
                            tool_use_id: id,
                            tool: tool_name,
                            content: output.unwrap_or_else(|| status.clone()),
                            is_error,
                            meta: Value::Null,
                            images: Vec::new(),
                        })?;
                    }
                }
                NormalizedUpdate::Plan(_) | NormalizedUpdate::Other => {}
            },
            IncomingMessage::Request {
                id: req_id,
                method,
                params: req_params,
            } => match method.as_str() {
                "session/request_permission" => {
                    let parsed: PermissionRequest = serde_json::from_value(req_params).unwrap_or_default();
                    let decision = evaluate_permission(params.mode, params.read_only, params.workspace, &parsed);
                    match decision {
                        PermissionDecision::AutoSelect(option_id) => {
                            send_resp(req_id, permission_selected_result(&option_id));
                        }
                        PermissionDecision::AutoReject => {
                            send_resp(req_id, permission_cancelled_result());
                        }
                        PermissionDecision::AskUser {
                            tool,
                            reason,
                            detail,
                            allow_once_id,
                            allow_always_id,
                            reject_id,
                        } => {
                            let call_id = parsed
                                .tool_call_id()
                                .unwrap_or_else(|| format!("acp_perm_{}", uuid::Uuid::now_v7()));
                            match sink.request_permission(call_id, tool, reason, detail, cancel).await {
                                Some((user_decision, _timed_out)) => {
                                    match map_decision_to_option(
                                        user_decision,
                                        allow_once_id.as_deref(),
                                        allow_always_id.as_deref(),
                                        reject_id.as_deref(),
                                    ) {
                                        Some(opt_id) => send_resp(req_id, permission_selected_result(&opt_id)),
                                        None => send_resp(req_id, permission_cancelled_result()),
                                    }
                                }
                                None => {
                                    send_resp(req_id, permission_cancelled_result());
                                }
                            }
                        }
                    }
                }
                "fs/read_text_file" => {
                    let raw_path = req_params.get("path").and_then(|v| v.as_str()).unwrap_or("");
                    match explorer::resolve_confined(params.workspace, raw_path, false, false)
                        .and_then(|(abs, _)| std::fs::read_to_string(&abs).map_err(|e| e.to_string()))
                    {
                        Ok(content) => send_resp(req_id, json!({ "content": content })),
                        Err(err) => send_err(req_id, -32000, err),
                    }
                }
                "fs/write_text_file" => {
                    if params.read_only || params.mode == Mode::Plan {
                        send_err(
                            req_id,
                            -32001,
                            "writes are disabled in read-only or plan mode".to_string(),
                        );
                    } else {
                        let raw_path = req_params.get("path").and_then(|v| v.as_str()).unwrap_or("");
                        let content = req_params.get("content").and_then(|v| v.as_str()).unwrap_or("");
                        match explorer::resolve_confined(params.workspace, raw_path, true, false) {
                            Ok((abs, _)) => {
                                if let Some(snaps) = params.snapshots {
                                    let _ = undo::save_file(snaps, &abs, undo::ARTIFACT_SNAPSHOT_BYTES);
                                }
                                if let Some(parent) = abs.parent() {
                                    let _ = std::fs::create_dir_all(parent);
                                }
                                match std::fs::write(&abs, content) {
                                    Ok(()) => send_resp(req_id, json!({})),
                                    Err(err) => send_err(req_id, -32000, err.to_string()),
                                }
                            }
                            Err(err) => send_err(req_id, -32001, err),
                        }
                    }
                }
                other => {
                    send_err(req_id, -32601, format!("unsupported ACP client method: {other}"));
                }
            },
            _ => {}
        }
    };

    drop(out_tx);
    reader_task.abort();
    let _ = writer_task.await;
    outcome
}

async fn wait_for_response(
    in_rx: &mut mpsc::UnboundedReceiver<Result<IncomingMessage, String>>,
    wanted_id: i64,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Result<Value, String> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err("timed out waiting for ACP response".to_string());
        }
        let next = tokio::select! {
            () = cancel.cancelled() => return Err("cancelled".to_string()),
            res = tokio::time::timeout(deadline - now, in_rx.recv()) => res,
        };
        match next {
            Err(_) => return Err("timed out waiting for ACP response".to_string()),
            Ok(None) => return Err("ACP stream closed before response".to_string()),
            Ok(Some(Err(e))) => return Err(e),
            Ok(Some(Ok(IncomingMessage::Response { id, result, error }))) if id == json!(wanted_id) => {
                if let Some(err) = error {
                    return Err(format!("ACP RPC error {}: {}", err.code, err.message));
                }
                return Ok(result.unwrap_or(Value::Null));
            }
            Ok(Some(Ok(_))) => continue,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use tokio::io::{AsyncBufReadExt, BufReader};

    struct MockSink {
        events: Mutex<Vec<Event>>,
        deltas: Mutex<Vec<StreamDelta>>,
        decision: Decision,
        delay_ms: u64,
    }

    impl AcpSink for MockSink {
        fn log(&self, event: Event) -> Result<(), String> {
            self.events.lock().unwrap().push(event);
            Ok(())
        }
        fn stream(&self, delta: StreamDelta) {
            self.deltas.lock().unwrap().push(delta);
        }
        fn request_permission<'a>(
            &'a self,
            tool_use_id: String,
            tool: String,
            reason: String,
            detail: String,
            cancel: &'a CancellationToken,
        ) -> PermissionFuture<'a> {
            let decision = self.decision;
            let delay = self.delay_ms;
            Box::pin(async move {
                let _ = self.log(Event::ApprovalRequested {
                    tool_use_id: tool_use_id.clone(),
                    tool,
                    reason,
                    detail,
                    grant: None,
                    expires_at: None,
                });
                if delay > 0 {
                    tokio::select! {
                        () = cancel.cancelled() => return None,
                        () = tokio::time::sleep(Duration::from_millis(delay)) => {}
                    }
                }
                let _ = self.log(Event::ApprovalResolved {
                    tool_use_id,
                    decision,
                    timed_out: false,
                    source: Some("acp".to_string()),
                });
                Some((decision, false))
            })
        }
    }

    #[tokio::test]
    async fn acp_02_full_turn_with_streaming_tool_and_reverse_permission_approval() {
        let dir = tempfile::tempdir().unwrap();
        let (client_read, server_write) = tokio::io::duplex(64 * 1024);
        let (server_read, client_write) = tokio::io::duplex(64 * 1024);

        let server = tokio::spawn(async move {
            let mut lines = BufReader::new(server_read).lines();
            let mut out = server_write;

            // 1. initialize
            let line = lines.next_line().await.unwrap().unwrap();
            let req: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(req["method"], "initialize");
            write_ndjson(
                &mut out,
                &json!({ "jsonrpc": "2.0", "id": req["id"], "result": { "protocolVersion": 1, "loadSession": true } }),
            )
            .await
            .unwrap();

            // 2. session/new
            let line = lines.next_line().await.unwrap().unwrap();
            let req: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(req["method"], "session/new");
            write_ndjson(
                &mut out,
                &json!({ "jsonrpc": "2.0", "id": req["id"], "result": { "sessionId": "acp-sess-1" } }),
            )
            .await
            .unwrap();

            // 3. session/prompt -> emit thought, tool_call, request_permission, tool_call_update, message, result
            let line = lines.next_line().await.unwrap().unwrap();
            let prompt_req: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(prompt_req["method"], "session/prompt");

            write_ndjson(
                &mut out,
                &json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": { "update": { "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "checking..." } } }
                }),
            )
            .await
            .unwrap();
            write_ndjson(
                &mut out,
                &json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": { "update": { "sessionUpdate": "tool_call", "toolCallId": "tc-1", "kind": "execute", "title": "cargo test", "rawInput": { "command": "cargo test" } } }
                }),
            )
            .await
            .unwrap();
            write_ndjson(
                &mut out,
                &json!({
                    "jsonrpc": "2.0",
                    "id": 99,
                    "method": "session/request_permission",
                    "params": {
                        "sessionId": "acp-sess-1",
                        "title": "Run cargo test",
                        "toolCall": { "toolCallId": "tc-1", "kind": "execute", "rawInput": { "command": "cargo test" } },
                        "options": [
                            { "optionId": "allow_1", "name": "Allow", "kind": "allow_once" },
                            { "optionId": "reject_1", "name": "Reject", "kind": "reject_once" }
                        ]
                    }
                }),
            )
            .await
            .unwrap();

            let perm_line = lines.next_line().await.unwrap().unwrap();
            let perm_resp: Value = serde_json::from_str(&perm_line).unwrap();
            assert_eq!(perm_resp["id"], 99);
            assert_eq!(perm_resp["result"]["outcome"]["optionId"], "allow_1");

            write_ndjson(
                &mut out,
                &json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": { "update": { "sessionUpdate": "tool_call_update", "toolCallId": "tc-1", "status": "completed", "rawOutput": "ok" } }
                }),
            )
            .await
            .unwrap();
            write_ndjson(
                &mut out,
                &json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": { "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "All tests passed!" } } }
                }),
            )
            .await
            .unwrap();
            write_ndjson(
                &mut out,
                &json!({ "jsonrpc": "2.0", "id": prompt_req["id"], "result": { "stopReason": "end_turn" } }),
            )
            .await
            .unwrap();
        });

        let agent = AcpAgentConfig {
            id: "mock-acp".into(),
            name: "Mock ACP".into(),
            command: "mock".into(),
            args: vec![],
            env: Default::default(),
            enabled: true,
            description: String::new(),
        };
        let sink = MockSink {
            events: Mutex::new(Vec::new()),
            deltas: Mutex::new(Vec::new()),
            decision: Decision::AllowOnce,
            delay_ms: 0,
        };
        let cancel = CancellationToken::new();
        let outcome = run_turn_over_stream(
            client_read,
            client_write,
            AcpTurnParams {
                agent: &agent,
                workspace: dir.path(),
                snapshots: None,
                turn: 1,
                prompt: "run tests".into(),
                external_session_id: None,
                model: "default".into(),
                mode: Mode::Manual,
                read_only: false,
            },
            &sink,
            &cancel,
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert_eq!(outcome, "completed");
        let events = sink.events.lock().unwrap();
        assert!(events.iter().any(|e| matches!(e, Event::ExternalSession { backend, session_id } if backend == "acp:mock-acp" && session_id == "acp-sess-1")));
        assert!(events.iter().any(|e| matches!(e, Event::ApprovalRequested { .. })));
        assert!(events.iter().any(|e| matches!(
            e,
            Event::ApprovalResolved {
                decision: Decision::AllowOnce,
                ..
            }
        )));
        assert!(
            events
                .iter()
                .any(|e| matches!(e, Event::ToolResult { tool_use_id, is_error: false, .. } if tool_use_id == "tc-1"))
        );
    }

    #[tokio::test]
    async fn acp_04_agent_crash_mid_tool_never_leaves_dangling_tool_use() {
        let dir = tempfile::tempdir().unwrap();
        let (client_read, server_write) = tokio::io::duplex(64 * 1024);
        let (server_read, client_write) = tokio::io::duplex(64 * 1024);

        let server = tokio::spawn(async move {
            let mut lines = BufReader::new(server_read).lines();
            let mut out = server_write;
            let req: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            write_ndjson(&mut out, &json!({ "jsonrpc": "2.0", "id": req["id"], "result": {} }))
                .await
                .unwrap();
            let req: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            write_ndjson(
                &mut out,
                &json!({ "jsonrpc": "2.0", "id": req["id"], "result": { "sessionId": "s-crash" } }),
            )
            .await
            .unwrap();
            let _prompt_req = lines.next_line().await.unwrap().unwrap();
            write_ndjson(
                &mut out,
                &json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": { "update": { "sessionUpdate": "tool_call", "toolCallId": "tc-dangling", "kind": "execute", "title": "sleep 100" } }
                }),
            )
            .await
            .unwrap();
            // Simulate sudden crash by dropping stream.
            drop(out);
        });

        let agent = AcpAgentConfig {
            id: "crash-acp".into(),
            name: "Crash ACP".into(),
            command: "crash".into(),
            args: vec![],
            env: Default::default(),
            enabled: true,
            description: String::new(),
        };
        let sink = MockSink {
            events: Mutex::new(Vec::new()),
            deltas: Mutex::new(Vec::new()),
            decision: Decision::Deny,
            delay_ms: 0,
        };
        let cancel = CancellationToken::new();
        let res = run_turn_over_stream(
            client_read,
            client_write,
            AcpTurnParams {
                agent: &agent,
                workspace: dir.path(),
                snapshots: None,
                turn: 1,
                prompt: "crash".into(),
                external_session_id: None,
                model: "default".into(),
                mode: Mode::Edit,
                read_only: false,
            },
            &sink,
            &cancel,
        )
        .await;
        server.await.unwrap();

        assert!(res.is_err());
        let events = sink.events.lock().unwrap();
        assert!(
            events.iter().any(
                |e| matches!(e, Event::ToolResult { tool_use_id, is_error: true, .. } if tool_use_id == "tc-dangling")
            ),
            "expected synthetic ToolResult closing dangling tool_use"
        );
    }
}
