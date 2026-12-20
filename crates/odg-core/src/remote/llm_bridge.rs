//! Host-bridged `Llm` implementation and remote-to-host federated tool bridge
//! (`web_search`, `generate_image`, `memory`, and Host `McpHub`).

use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

use crate::imagegen::Painted;
use crate::llm::{AssistantTurn, Endpoint, Llm, LlmError, LlmRequest, StreamDelta};
use crate::providers::Router;
use crate::remote::rpc::{BoxFuture, RpcPeer, decode_base64, encode_base64};
use crate::sync_ext::MutexExt;
use crate::tools::ToolOutput;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WireStreamRequest {
    pub request_id: u64,
    pub request: LlmRequest,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WireStreamDelta {
    pub request_id: u64,
    pub delta: StreamDelta,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WireToolOutput {
    pub content: String,
    pub is_error: bool,
    pub meta: Value,
    #[serde(default)]
    pub images: Vec<crate::events::Image>,
}

impl From<ToolOutput> for WireToolOutput {
    fn from(out: ToolOutput) -> Self {
        Self {
            content: out.content,
            is_error: out.is_error,
            meta: out.meta,
            images: out.images,
        }
    }
}

impl From<WireToolOutput> for ToolOutput {
    fn from(wire: WireToolOutput) -> Self {
        Self {
            content: wire.content,
            is_error: wire.is_error,
            meta: wire.meta,
            images: wire.images,
        }
    }
}

/// Remote-side `Llm` router: routes cloud LLM calls back over the `RpcPeer` pipe to the
/// local desktop `Router` (so API keys never leave the host vault and host proxies are reused),
/// while optionally allowing configured remote-direct endpoints (e.g. `127.0.0.1:11434` Ollama on a GPU server).
pub struct HostBridgedLlm {
    peer: Mutex<Option<Arc<RpcPeer>>>,
    next_req_id: AtomicU64,
    streams: Arc<Mutex<HashMap<u64, UnboundedSender<StreamDelta>>>>,
    direct_endpoints: Arc<Mutex<BTreeMap<String, Endpoint>>>,
    direct_router: Option<Arc<Router>>,
}

impl HostBridgedLlm {
    pub fn new(
        direct_router: Option<Arc<Router>>,
        direct_endpoints: Arc<Mutex<BTreeMap<String, Endpoint>>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            peer: Mutex::new(None),
            next_req_id: AtomicU64::new(1),
            streams: Arc::new(Mutex::new(HashMap::new())),
            direct_endpoints,
            direct_router,
        })
    }

    pub fn bind_peer(&self, peer: Arc<RpcPeer>) {
        *self.peer.lock_unpoisoned() = Some(peer);
    }

    pub fn clear_peer(&self) {
        *self.peer.lock_unpoisoned() = None;
    }

    pub fn handle_delta_notify(&self, payload: &Value) -> bool {
        let Ok(msg) = serde_json::from_value::<WireStreamDelta>(payload.clone()) else {
            return false;
        };
        if let Some(tx) = self.streams.lock_unpoisoned().get(&msg.request_id) {
            let _ = tx.send(msg.delta);
        }
        true
    }
}

impl Llm for HostBridgedLlm {
    fn stream(
        &self,
        request: LlmRequest,
        deltas: UnboundedSender<StreamDelta>,
        cancel: CancellationToken,
    ) -> impl Future<Output = Result<AssistantTurn, LlmError>> + Send {
        let is_direct = self.direct_endpoints.lock_unpoisoned().contains_key(&request.provider);
        let direct_router = if is_direct { self.direct_router.clone() } else { None };
        let peer_opt = self.peer.lock_unpoisoned().clone();
        let req_id = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let streams = self.streams.clone();

        async move {
            if let Some(router) = direct_router {
                return router.stream(request, deltas, cancel).await;
            }
            let Some(peer) = peer_opt.filter(|p| !p.is_closed()) else {
                return Err(LlmError::Network("host bridge connection is disconnected".to_string()));
            };
            streams.lock_unpoisoned().insert(req_id, deltas);
            let wire_req = serde_json::to_value(WireStreamRequest {
                request_id: req_id,
                request,
            })
            .map_err(|e| LlmError::Protocol(e.to_string()))?;

            let cancel_peer = peer.clone();
            let outcome = tokio::select! {
                res = peer.call("llm/stream", wire_req) => res,
                () = cancel.cancelled() => {
                    let _ = cancel_peer.notify("llm/cancel", json!({ "request_id": req_id })).await;
                    streams.lock_unpoisoned().remove(&req_id);
                    return Err(LlmError::Cancelled);
                }
            };
            streams.lock_unpoisoned().remove(&req_id);

            let val = outcome.map_err(LlmError::Network)?;
            serde_json::from_value::<Result<AssistantTurn, LlmError>>(val)
                .map_err(|e| LlmError::Protocol(format!("invalid host llm response: {e}")))?
        }
    }
}

/// Host-side registry tracking in-flight `llm/stream` calls from a remote `odg serve` so
/// `llm/cancel` notifications abort the exact upstream HTTP request immediately.
#[derive(Default)]
pub struct HostStreamHub {
    cancels: Mutex<HashMap<u64, CancellationToken>>,
}

impl HostStreamHub {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn run_stream<L: Llm>(
        &self,
        llm: &L,
        peer: Arc<RpcPeer>,
        params: Value,
        forward_ui_deltas: Option<UnboundedSender<(String, StreamDelta)>>,
    ) -> Result<Value, String> {
        let wire: WireStreamRequest =
            serde_json::from_value(params).map_err(|e| format!("invalid llm/stream payload: {e}"))?;
        let req_id = wire.request_id;
        let session_id = wire.request.session.clone();
        let token = CancellationToken::new();
        self.cancels.lock_unpoisoned().insert(req_id, token.clone());

        let (delta_tx, mut delta_rx) = tokio::sync::mpsc::unbounded_channel::<StreamDelta>();
        let delta_peer = peer.clone();
        let pump = tokio::spawn(async move {
            while let Some(delta) = delta_rx.recv().await {
                if let Some(ui_tx) = &forward_ui_deltas {
                    let _ = ui_tx.send((session_id.clone(), delta.clone()));
                }
                if let Ok(payload) = serde_json::to_value(WireStreamDelta {
                    request_id: req_id,
                    delta,
                }) {
                    let _ = delta_peer.notify("llm/delta", payload).await;
                }
            }
        });

        let result = llm.stream(wire.request, delta_tx, token).await;
        let _ = pump.await;
        self.cancels.lock_unpoisoned().remove(&req_id);
        serde_json::to_value(result).map_err(|e| e.to_string())
    }

    pub fn cancel(&self, request_id: u64) {
        if let Some(token) = self.cancels.lock_unpoisoned().remove(&request_id) {
            token.cancel();
        }
    }

    pub fn cancel_all(&self) {
        let all: Vec<_> = self.cancels.lock_unpoisoned().drain().map(|(_, t)| t).collect();
        for token in all {
            token.cancel();
        }
    }
}

/// Federated bridge allowing a remote `Session` to invoke host-owned capabilities
/// (`web_search`, `generate_image`, cross-session `memory`, and Host `McpHub` tools).
pub trait HostToolBridge: Send + Sync + 'static {
    fn search_available(&self) -> bool;
    fn web_search<'a>(
        &'a self,
        query: &'a str,
        input: &'a Value,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, ToolOutput>;

    fn painter_id(&self) -> Option<String>;
    fn paint_image<'a>(
        &'a self,
        prompt: &'a str,
        shape: &'a str,
        high: bool,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Result<Painted, String>>;

    fn memory_enabled(&self) -> bool;
    fn save_memory<'a>(
        &'a self,
        scope: &'a str,
        workspace: &'a str,
        content: &'a str,
    ) -> BoxFuture<'a, Result<(ToolOutput, Option<String>), ToolOutput>>;
    fn delete_memory<'a>(
        &'a self,
        scope: &'a str,
        workspace: &'a str,
        query: &'a str,
    ) -> BoxFuture<'a, Result<(ToolOutput, Option<String>), ToolOutput>>;

    fn host_mcp_specs(&self) -> Vec<Value>;
    fn call_host_mcp<'a>(
        &'a self,
        name: &'a str,
        input: &'a Value,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Option<ToolOutput>>;
}

pub struct RpcHostToolBridge {
    peer: Mutex<Option<Arc<RpcPeer>>>,
    search_ready: AtomicBool,
    painter: Mutex<Option<String>>,
    memory_on: AtomicBool,
    mcp_specs: Mutex<Vec<Value>>,
}

impl Default for RpcHostToolBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl RpcHostToolBridge {
    pub fn new() -> Self {
        Self {
            peer: Mutex::new(None),
            search_ready: AtomicBool::new(false),
            painter: Mutex::new(None),
            memory_on: AtomicBool::new(true),
            mcp_specs: Mutex::new(Vec::new()),
        }
    }

    pub fn bind_peer(&self, peer: Arc<RpcPeer>) {
        *self.peer.lock_unpoisoned() = Some(peer);
    }

    pub fn update_capabilities(
        &self,
        search_available: bool,
        painter_id: Option<String>,
        memory_enabled: bool,
        host_mcp_specs: Vec<Value>,
    ) {
        self.search_ready.store(search_available, Ordering::Release);
        *self.painter.lock_unpoisoned() = painter_id;
        self.memory_on.store(memory_enabled, Ordering::Release);
        *self.mcp_specs.lock_unpoisoned() = host_mcp_specs;
    }

    fn active_peer(&self) -> Result<Arc<RpcPeer>, String> {
        self.peer
            .lock_unpoisoned()
            .clone()
            .filter(|p| !p.is_closed())
            .ok_or_else(|| "host connection is disconnected".to_string())
    }
}

impl HostToolBridge for RpcHostToolBridge {
    fn search_available(&self) -> bool {
        self.search_ready.load(Ordering::Acquire)
    }

    fn web_search<'a>(
        &'a self,
        query: &'a str,
        input: &'a Value,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            let Ok(peer) = self.active_peer() else {
                return ToolOutput::error("Cannot reach desktop host for web search.");
            };
            let fut = peer.call_typed::<WireToolOutput>("host/web_search", json!({ "query": query, "input": input }));
            tokio::select! {
                res = fut => match res {
                    Ok(out) => out.into(),
                    Err(err) => ToolOutput::error(err),
                },
                () = cancel.cancelled() => ToolOutput::error("Cancelled."),
            }
        })
    }

    fn painter_id(&self) -> Option<String> {
        self.painter.lock_unpoisoned().clone()
    }

    fn paint_image<'a>(
        &'a self,
        prompt: &'a str,
        shape: &'a str,
        high: bool,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Result<Painted, String>> {
        Box::pin(async move {
            let peer = self.active_peer()?;
            let fut = peer.call(
                "host/paint_image",
                json!({ "prompt": prompt, "shape": shape, "high": high }),
            );
            let val = tokio::select! {
                res = fut => res?,
                () = cancel.cancelled() => return Err("Cancelled.".to_string()),
            };
            let bytes = decode_base64(val["bytes_base64"].as_str().unwrap_or_default())?;
            let ext = match val["extension"].as_str().unwrap_or("png") {
                "jpg" | "jpeg" => "jpg",
                "webp" => "webp",
                _ => "png",
            };
            let size = match val["size"].as_str().unwrap_or("1024x1024") {
                "1536x1024" => "1536x1024",
                "1024x1536" => "1024x1536",
                "1568x1056" => "1568x1056",
                "1056x1568" => "1056x1568",
                "1280x1280" => "1280x1280",
                "1344x768" => "1344x768",
                "768x1344" => "768x1344",
                _ => "1024x1024",
            };
            Ok(Painted {
                bytes,
                extension: ext,
                size,
            })
        })
    }

    fn memory_enabled(&self) -> bool {
        self.memory_on.load(Ordering::Acquire)
    }

    fn save_memory<'a>(
        &'a self,
        scope: &'a str,
        workspace: &'a str,
        content: &'a str,
    ) -> BoxFuture<'a, Result<(ToolOutput, Option<String>), ToolOutput>> {
        Box::pin(async move {
            let peer = self.active_peer().map_err(ToolOutput::error)?;
            let val = peer
                .call(
                    "host/memory_save",
                    json!({ "scope": scope, "workspace": workspace, "content": content }),
                )
                .await
                .map_err(ToolOutput::error)?;
            let out: WireToolOutput =
                serde_json::from_value(val["output"].clone()).map_err(|e| ToolOutput::error(e.to_string()))?;
            let prompt = val["memory_prompt"].as_str().map(str::to_string);
            let tool_out: ToolOutput = out.into();
            if tool_out.is_error {
                Err(tool_out)
            } else {
                Ok((tool_out, prompt))
            }
        })
    }

    fn delete_memory<'a>(
        &'a self,
        scope: &'a str,
        workspace: &'a str,
        query: &'a str,
    ) -> BoxFuture<'a, Result<(ToolOutput, Option<String>), ToolOutput>> {
        Box::pin(async move {
            let peer = self.active_peer().map_err(ToolOutput::error)?;
            let val = peer
                .call(
                    "host/memory_delete",
                    json!({ "scope": scope, "workspace": workspace, "query": query }),
                )
                .await
                .map_err(ToolOutput::error)?;
            let out: WireToolOutput =
                serde_json::from_value(val["output"].clone()).map_err(|e| ToolOutput::error(e.to_string()))?;
            let prompt = val["memory_prompt"].as_str().map(str::to_string);
            let tool_out: ToolOutput = out.into();
            if tool_out.is_error {
                Err(tool_out)
            } else {
                Ok((tool_out, prompt))
            }
        })
    }

    fn host_mcp_specs(&self) -> Vec<Value> {
        self.mcp_specs.lock_unpoisoned().clone()
    }

    fn call_host_mcp<'a>(
        &'a self,
        name: &'a str,
        input: &'a Value,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Option<ToolOutput>> {
        let known = self
            .mcp_specs
            .lock_unpoisoned()
            .iter()
            .any(|spec| spec["name"].as_str() == Some(name));
        Box::pin(async move {
            if !known {
                return None;
            }
            let Ok(peer) = self.active_peer() else {
                return Some(ToolOutput::error("Cannot reach desktop host MCP server."));
            };
            let fut = peer.call_typed::<WireToolOutput>("host/mcp_call", json!({ "name": name, "input": input }));
            let res = tokio::select! {
                r = fut => r,
                () = cancel.cancelled() => return Some(ToolOutput::error("Cancelled.")),
            };
            Some(match res {
                Ok(out) => out.into(),
                Err(err) => ToolOutput::error(err),
            })
        })
    }
}

pub fn serialize_painted(painted: &Painted) -> Value {
    json!({
        "bytes_base64": encode_base64(&painted.bytes),
        "extension": painted.extension,
        "size": painted.size,
    })
}
