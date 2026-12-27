//! Agent Client Protocol (ACP) JSON-RPC 2.0 wire types and arbitrary-split frame parser (`WS-1`).
//!
//! Supports both newline-delimited JSON-RPC (NDJSON, standard for ACP stdio agents)
//! and `Content-Length:` header-framed JSON-RPC (LSP style), tolerant of arbitrary byte splits
//! and multi-byte UTF-8 boundaries.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// Maximum single ACP JSON-RPC frame size accepted (16 MiB).
pub const MAX_ACP_FRAME_BYTES: usize = 16 * 1024 * 1024;

/// Incoming JSON-RPC 2.0 message decoded from an ACP agent.
#[derive(Debug, Clone, PartialEq)]
pub enum IncomingMessage {
    /// Response to a client-initiated request.
    Response {
        id: Value,
        result: Option<Value>,
        error: Option<RpcErrorObj>,
    },
    /// Agent-initiated reverse request (e.g. `session/request_permission`, `fs/read_text_file`).
    Request { id: Value, method: String, params: Value },
    /// One-way notification (e.g. `session/update`).
    Notification { method: String, params: Value },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcErrorObj {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// Parse raw JSON value into a classified [`IncomingMessage`].
pub fn classify_json_rpc(val: Value) -> Result<IncomingMessage, String> {
    let obj = val.as_object().ok_or("ACP JSON-RPC message must be a JSON object")?;
    let id = obj.get("id").cloned();
    let method = obj.get("method").and_then(|v| v.as_str()).map(str::to_string);

    match (id, method) {
        (Some(id), Some(method)) => Ok(IncomingMessage::Request {
            id,
            method,
            params: obj.get("params").cloned().unwrap_or(Value::Null),
        }),
        (None, Some(method)) => Ok(IncomingMessage::Notification {
            method,
            params: obj.get("params").cloned().unwrap_or(Value::Null),
        }),
        (Some(id), None) => {
            let error = obj
                .get("error")
                .cloned()
                .and_then(|e| serde_json::from_value::<RpcErrorObj>(e).ok());
            let result = obj.get("result").cloned();
            Ok(IncomingMessage::Response { id, result, error })
        }
        (None, None) => Err("ACP JSON-RPC object missing both 'id' and 'method'".to_string()),
    }
}

/// Stateful incremental framer accepting arbitrary byte slices from stdout.
#[derive(Debug, Default)]
pub struct RpcFramer {
    buf: Vec<u8>,
    expected_len: Option<usize>,
}

impl RpcFramer {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed raw bytes and extract all complete JSON-RPC messages available so far.
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<IncomingMessage>, String> {
        if self.buf.len().saturating_add(chunk.len()) > MAX_ACP_FRAME_BYTES * 2 {
            return Err(format!("ACP stream buffer exceeded {} bytes", MAX_ACP_FRAME_BYTES * 2));
        }
        self.buf.extend_from_slice(chunk);
        let mut messages = Vec::new();

        loop {
            if let Some(len) = self.expected_len {
                if self.buf.len() < len {
                    break;
                }
                let body: Vec<u8> = self.buf.drain(..len).collect();
                self.expected_len = None;
                let val: Value =
                    serde_json::from_slice(&body).map_err(|e| format!("invalid ACP Content-Length JSON body: {e}"))?;
                messages.push(classify_json_rpc(val)?);
                continue;
            }

            // Trim leading ASCII whitespace / blank lines between frames.
            let first_non_ws = self
                .buf
                .iter()
                .position(|&b| !matches!(b, b' ' | b'\t' | b'\r' | b'\n'));
            match first_non_ws {
                None => {
                    self.buf.clear();
                    break;
                }
                Some(pos) if pos > 0 => {
                    self.buf.drain(..pos);
                }
                _ => {}
            }

            // Detect Content-Length header framing.
            if self.buf.len() >= 15 && self.buf[..15].eq_ignore_ascii_case(b"content-length:") {
                let Some(header_end) = find_header_end(&self.buf) else {
                    break;
                };
                let header_bytes = self.buf.drain(..header_end).collect::<Vec<u8>>();
                let header_str = String::from_utf8_lossy(&header_bytes);
                let mut content_len = None;
                for line in header_str.lines() {
                    if let Some((k, v)) = line.split_once(':')
                        && k.trim().eq_ignore_ascii_case("content-length")
                    {
                        content_len = v.trim().parse::<usize>().ok();
                    }
                }
                let len = content_len.ok_or("ACP header missing valid Content-Length")?;
                if len > MAX_ACP_FRAME_BYTES {
                    return Err(format!("ACP frame size {len} exceeds limit {MAX_ACP_FRAME_BYTES}"));
                }
                self.expected_len = Some(len);
                continue;
            }

            // Otherwise parse newline-delimited JSON (NDJSON).
            let Some(nl) = self.buf.iter().position(|&b| b == b'\n') else {
                if self.buf.len() > MAX_ACP_FRAME_BYTES {
                    return Err(format!("ACP NDJSON line exceeds limit {MAX_ACP_FRAME_BYTES}"));
                }
                break;
            };
            let mut line: Vec<u8> = self.buf.drain(..=nl).collect();
            while matches!(line.last(), Some(b'\n' | b'\r')) {
                line.pop();
            }
            if line.is_empty() {
                continue;
            }
            // Ignore non-JSON diagnostic noise lines emitted on stdout before JSON-RPC starts.
            if !line.starts_with(b"{") {
                continue;
            }
            let val: Value = serde_json::from_slice(&line).map_err(|e| format!("invalid ACP NDJSON line: {e}"))?;
            messages.push(classify_json_rpc(val)?);
        }

        Ok(messages)
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
        return Some(pos + 4);
    }
    if let Some(pos) = buf.windows(2).position(|w| w == b"\n\n") {
        return Some(pos + 2);
    }
    None
}

/// Capabilities reported by an ACP agent during `initialize`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AgentCapabilities {
    #[serde(default, rename = "loadSession")]
    pub load_session: bool,
    #[serde(default, rename = "agentInfo")]
    pub agent_info: Option<AgentInfo>,
    #[serde(default, rename = "protocolVersion")]
    pub protocol_version: Option<Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AgentInfo {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub version: Option<String>,
}

/// Parsed permission option in `session/request_permission`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionOption {
    #[serde(alias = "optionId", alias = "id")]
    pub option_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub kind: String,
}

/// Parsed `session/request_permission` parameters from an ACP agent.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PermissionRequest {
    #[serde(default, rename = "sessionId")]
    pub session_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default, rename = "toolCall")]
    pub tool_call: Option<Value>,
    #[serde(default)]
    pub subject: Option<Value>,
    #[serde(default)]
    pub options: Vec<PermissionOption>,
}

impl PermissionRequest {
    /// Extract tool name, command, or path metadata from `toolCall` / `subject` / `title`.
    pub fn tool_name(&self) -> String {
        for container in [self.tool_call.as_ref(), self.subject.as_ref()].into_iter().flatten() {
            if let Some(kind) = container.get("kind").and_then(|v| v.as_str())
                && !kind.is_empty()
            {
                return kind.to_string();
            }
            if let Some(name) = container
                .get("toolName")
                .or_else(|| container.get("name"))
                .and_then(|v| v.as_str())
                && !name.is_empty()
            {
                return name.to_string();
            }
        }
        if !self.title.is_empty() {
            self.title.clone()
        } else {
            "acp_action".to_string()
        }
    }

    pub fn detail_text(&self) -> String {
        if let Some(tc) = &self.tool_call {
            if let Some(title) = tc.get("title").and_then(|v| v.as_str())
                && !title.is_empty()
            {
                return title.to_string();
            }
            if let Some(raw) = tc.get("rawInput") {
                if let Some(cmd) = raw.get("command").and_then(|v| v.as_str()) {
                    return cmd.to_string();
                }
                if let Some(path) = raw.get("path").and_then(|v| v.as_str()) {
                    return path.to_string();
                }
            }
        }
        if let Some(desc) = &self.description
            && !desc.trim().is_empty()
        {
            return format!("{}: {}", self.title, desc.trim());
        }
        if !self.title.is_empty() {
            self.title.clone()
        } else {
            "ACP permission request".to_string()
        }
    }

    pub fn tool_call_id(&self) -> Option<String> {
        self.tool_call
            .as_ref()
            .and_then(|tc| tc.get("toolCallId").or_else(|| tc.get("id")))
            .and_then(|v| v.as_str())
            .map(str::to_string)
    }
}

/// Build an ACP `session/request_permission` JSON-RPC result payload.
pub fn permission_selected_result(option_id: &str) -> Value {
    json!({
        "outcome": {
            "outcome": "selected",
            "optionId": option_id,
        }
    })
}

/// Build an ACP `session/request_permission` cancelled result payload.
pub fn permission_cancelled_result() -> Value {
    json!({
        "outcome": {
            "outcome": "cancelled",
        }
    })
}

/// Normalized updates emitted inside `session/update` notifications.
#[derive(Debug, Clone, PartialEq)]
pub enum NormalizedUpdate {
    MessageChunk(String),
    ThoughtChunk(String),
    ToolCallStart {
        id: String,
        name: String,
        title: String,
        input: Value,
    },
    ToolCallUpdate {
        id: String,
        status: String,
        output: Option<String>,
        is_error: bool,
    },
    Plan(Vec<(String, String)>),
    Other,
}

/// Parse a `session/update` notification's `params` into a [`NormalizedUpdate`].
pub fn parse_session_update(params: &Value) -> NormalizedUpdate {
    let update = params.get("update").unwrap_or(params);
    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    match kind {
        "agent_message_chunk" | "message_chunk" => {
            let text = extract_chunk_text(update);
            if text.is_empty() {
                NormalizedUpdate::Other
            } else {
                NormalizedUpdate::MessageChunk(text)
            }
        }
        "agent_thought_chunk" | "thought_chunk" => {
            let text = extract_chunk_text(update);
            if text.is_empty() {
                NormalizedUpdate::Other
            } else {
                NormalizedUpdate::ThoughtChunk(text)
            }
        }
        "tool_call" => {
            let id = update
                .get("toolCallId")
                .or_else(|| update.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("acp_tool")
                .to_string();
            let title = update.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let name = update
                .get("kind")
                .or_else(|| update.get("name"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(if title.is_empty() { "acp_tool" } else { &title })
                .to_string();
            let input = update
                .get("rawInput")
                .or_else(|| update.get("input"))
                .cloned()
                .unwrap_or_else(|| json!({ "title": title }));
            NormalizedUpdate::ToolCallStart { id, name, title, input }
        }
        "tool_call_update" => {
            let id = update
                .get("toolCallId")
                .or_else(|| update.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("acp_tool")
                .to_string();
            let status = update
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            let is_error = matches!(status.as_str(), "failed" | "error" | "rejected" | "cancelled");
            let output = extract_tool_output(update);
            NormalizedUpdate::ToolCallUpdate {
                id,
                status,
                output,
                is_error,
            }
        }
        "plan" => {
            let entries = update
                .get("entries")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|e| {
                            let content = e.get("content").and_then(|v| v.as_str())?.trim().to_string();
                            let status = e
                                .get("status")
                                .and_then(|v| v.as_str())
                                .unwrap_or("pending")
                                .to_string();
                            Some((content, status))
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            NormalizedUpdate::Plan(entries)
        }
        _ => NormalizedUpdate::Other,
    }
}

fn extract_chunk_text(update: &Value) -> String {
    if let Some(text) = update
        .get("content")
        .and_then(|c| c.get("text"))
        .and_then(|v| v.as_str())
    {
        return text.to_string();
    }
    if let Some(text) = update.get("text").and_then(|v| v.as_str()) {
        return text.to_string();
    }
    if let Some(arr) = update.get("content").and_then(|v| v.as_array()) {
        let mut buf = String::new();
        for item in arr {
            if let Some(t) = item.get("text").and_then(|v| v.as_str()) {
                buf.push_str(t);
            }
        }
        return buf;
    }
    String::new()
}

fn extract_tool_output(update: &Value) -> Option<String> {
    if let Some(raw) = update.get("rawOutput") {
        if let Some(s) = raw.as_str() {
            return Some(s.to_string());
        }
        if !raw.is_null() {
            return Some(raw.to_string());
        }
    }
    if let Some(arr) = update.get("content").and_then(|v| v.as_array()) {
        let parts: Vec<String> = arr
            .iter()
            .filter_map(|item| {
                item.get("content")
                    .and_then(|c| c.get("text"))
                    .and_then(|v| v.as_str())
                    .or_else(|| item.get("text").and_then(|v| v.as_str()))
                    .map(str::to_string)
            })
            .collect();
        if !parts.is_empty() {
            return Some(parts.join("\n"));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn acp_01_framer_handles_single_byte_splits_and_utf8_ndjson() {
        let payload = concat!(
            "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"update\":{\"sessionUpdate\":\"agent_message_chunk\",\"content\":{\"type\":\"text\",\"text\":\"你好，ACP世界！\"}}}}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"stopReason\":\"end_turn\"}}\n"
        );
        let mut framer = RpcFramer::new();
        let mut collected = Vec::new();
        for byte in payload.as_bytes() {
            collected.extend(framer.push(&[*byte]).unwrap());
        }
        assert_eq!(collected.len(), 2);
        match &collected[0] {
            IncomingMessage::Notification { method, params } => {
                assert_eq!(method, "session/update");
                assert_eq!(
                    parse_session_update(params),
                    NormalizedUpdate::MessageChunk("你好，ACP世界！".to_string())
                );
            }
            other => panic!("expected notification, got {other:?}"),
        }
        assert!(matches!(collected[1], IncomingMessage::Response { .. }));
    }

    #[test]
    fn framer_supports_content_length_headers_mixed_with_ndjson() {
        let body = r#"{"jsonrpc":"2.0","id":1,"method":"session/request_permission","params":{"sessionId":"s1","title":"Run cargo test","options":[{"optionId":"allow","name":"Allow","kind":"allow_once"}]}}"#;
        let framed = format!("Content-Length: {}\r\n\r\n{}", body.len(), body);
        let mut framer = RpcFramer::new();
        let mut out = Vec::new();
        for chunk in framed.as_bytes().chunks(5) {
            out.extend(framer.push(chunk).unwrap());
        }
        assert_eq!(out.len(), 1);
        assert!(matches!(
            &out[0],
            IncomingMessage::Request { method, .. } if method == "session/request_permission"
        ));
    }
}
