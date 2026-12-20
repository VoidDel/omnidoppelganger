//! Full-duplex multiplexed NDJSON RPC peer and TCP port-forwarding tunnel multiplexer
//! running over any `AsyncRead + AsyncWrite` byte stream (WSL VMBus pipe, OpenSSH stdio,
//! `docker/podman exec -i` stdio, or local loopback pipe).

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex as AsyncMutex, mpsc, oneshot};

use tokio_util::sync::CancellationToken;

use crate::remote::types::{PortForwardInfo, RemoteReadyBanner};
use crate::sync_ext::MutexExt;

pub const PROTOCOL_VERSION: u32 = 1;
pub const ODG_RPC_READY_PREFIX: &str = "ODG_RPC_READY ";
const MAX_RPC_LINE_BYTES: usize = 64 * 1024 * 1024;
const MAX_PRE_BANNER_BYTES: usize = 8 * 1024;
const TUNNEL_CHUNK_BYTES: usize = 32 * 1024;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "frame", rename_all = "snake_case")]
pub enum RpcFrame {
    Request {
        id: u64,
        method: String,
        #[serde(default)]
        params: Value,
    },
    Response {
        id: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    Notify {
        topic: String,
        #[serde(default)]
        payload: Value,
    },
}

pub trait RpcHandler: Send + Sync + 'static {
    fn handle_request(
        &self,
        peer: Arc<RpcPeer>,
        method: String,
        params: Value,
    ) -> BoxFuture<'static, Result<Value, String>>;
    fn handle_notify(&self, _peer: Arc<RpcPeer>, _topic: String, _payload: Value) {}
    fn on_disconnect(&self, _reason: String) {}
}

type PendingMap = HashMap<u64, oneshot::Sender<Result<Value, String>>>;

// A caller may drop its future at any await point, including in select!.
struct PendingCall<'a> {
    peer: &'a RpcPeer,
    id: u64,
}

impl Drop for PendingCall<'_> {
    fn drop(&mut self) {
        self.peer.pending.lock_unpoisoned().remove(&self.id);
    }
}

// Never append another frame after cancellation midway through an NDJSON write.
struct FrameWrite<'a>(&'a RpcPeer, bool);

impl Drop for FrameWrite<'_> {
    fn drop(&mut self) {
        if !self.1 {
            self.0.fail_all("[ERR_REMOTE_DISCONNECTED] 远程通道写入中断。");
        }
    }
}

pub struct RpcPeer {
    writer: AsyncMutex<Box<dyn AsyncWrite + Unpin + Send>>,
    next_id: AtomicU64,
    pending: Mutex<PendingMap>,
    closed: CancellationToken,
}

impl RpcPeer {
    fn new(writer: Box<dyn AsyncWrite + Unpin + Send>) -> Arc<Self> {
        Arc::new(Self {
            writer: AsyncMutex::new(writer),
            next_id: AtomicU64::new(1),
            pending: Mutex::new(HashMap::new()),
            closed: CancellationToken::new(),
        })
    }

    pub fn is_closed(&self) -> bool {
        self.closed.is_cancelled()
    }

    async fn send_frame(&self, frame: &RpcFrame) -> Result<(), String> {
        if self.is_closed() {
            return Err("[ERR_REMOTE_DISCONNECTED] 远程通道已断开。".to_string());
        }
        let mut line = serde_json::to_vec(frame).map_err(|e| format!("RPC 序列化失败：{e}"))?;
        line.push(b'\n');
        let disconnected = || "[ERR_REMOTE_DISCONNECTED] 远程通道已断开。".to_string();
        let mut guard = tokio::select! {
            biased;
            () = self.closed.cancelled() => return Err(disconnected()),
            writer = self.writer.lock() => writer,
        };
        let mut write = FrameWrite(self, false);
        tokio::select! {
            biased;
            () = self.closed.cancelled() => return Err(disconnected()),
            result = async {
                guard.write_all(&line).await?;
                guard.flush().await
            } => result.map_err(|e| format!("[ERR_REMOTE_DISCONNECTED] 写入远程通道失败：{e}"))?,
        }
        write.1 = true;
        Ok(())
    }

    pub async fn notify(&self, topic: &str, payload: Value) -> Result<(), String> {
        self.send_frame(&RpcFrame::Notify {
            topic: topic.to_string(),
            payload,
        })
        .await
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let seconds = match method {
            "server/ping" | "pty/write" | "pty/resize" | "jobs/list" | "jobs/read_output" => 30,
            "llm/stream" | "session/compact" | "session/auto_title" | "runtime/install" | "lsp/install"
            | "host/paint_image" | "host/mcp_call" => 1800,
            _ => 300,
        };
        self.call_with_timeout(method, params, Duration::from_secs(seconds))
            .await
    }

    async fn call_with_timeout(&self, method: &str, params: Value, limit: Duration) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.lock_unpoisoned();
            if self.is_closed() {
                return Err("[ERR_REMOTE_DISCONNECTED] 远程连接已关闭。".to_string());
            }
            pending.insert(id, tx);
        }
        let _pending = PendingCall { peer: self, id };
        tokio::time::timeout(limit, async {
            self.send_frame(&RpcFrame::Request {
                id,
                method: method.to_string(),
                params,
            })
            .await?;
            rx.await
                .map_err(|_| "[ERR_REMOTE_DISCONNECTED] 远程守护进程在响应前断开。".to_string())?
        })
        .await
        .map_err(|_| format!("[ERR_REMOTE_TIMEOUT] {method} 超时，远端操作可能仍在执行。"))?
    }

    pub async fn call_typed<T: DeserializeOwned>(&self, method: &str, params: Value) -> Result<T, String> {
        let value = self.call(method, params).await?;
        serde_json::from_value(value).map_err(|e| format!("解析远程响应 `{method}` 失败：{e}"))
    }

    pub fn fail_all(&self, reason: &str) {
        self.closed.cancel();
        let drained: Vec<_> = self.pending.lock_unpoisoned().drain().map(|(_, tx)| tx).collect();
        for tx in drained {
            let _ = tx.send(Err(reason.to_string()));
        }
    }

    /// Connect as the desktop host client: skip any pre-handshake shell banners on `reader`
    /// until `ODG_RPC_READY <json>` arrives within `handshake_timeout`, then spawn the reader loop.
    pub async fn connect_client<R, W, H>(
        reader: R,
        writer: W,
        handler: Arc<H>,
        handshake_timeout: Duration,
    ) -> Result<(Arc<Self>, RemoteReadyBanner), String>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
        H: RpcHandler,
    {
        let mut buf_reader = BufReader::new(reader);
        let mut pre_banner = String::new();
        let banner = tokio::time::timeout(handshake_timeout, async {
            let mut line = Vec::new();
            loop {
                line.clear();
                let n = read_bounded_line(&mut buf_reader, &mut line, MAX_RPC_LINE_BYTES).await?;
                if n == 0 {
                    let detail = pre_banner.trim();
                    return Err(if detail.is_empty() {
                        "[ERR_REMOTE_BOOTSTRAP_FAILED] 远程服务在完成握手前退出。".to_string()
                    } else {
                        format!("[ERR_REMOTE_BOOTSTRAP_FAILED] 远程引导失败：{detail}")
                    });
                }
                let text = String::from_utf8_lossy(&line);
                let trimmed = text.trim();
                if let Some(json_part) = trimmed.strip_prefix(ODG_RPC_READY_PREFIX) {
                    let parsed: RemoteReadyBanner = serde_json::from_str(json_part)
                        .map_err(|e| format!("[ERR_REMOTE_BOOTSTRAP_FAILED] 无法解析远程握手信息：{e}"))?;
                    return Ok(parsed);
                }
                if pre_banner.len() < MAX_PRE_BANNER_BYTES && !trimmed.is_empty() {
                    if !pre_banner.is_empty() {
                        pre_banner.push('\n');
                    }
                    pre_banner.push_str(trimmed);
                }
            }
        })
        .await
        .map_err(|_| "[ERR_REMOTE_TIMEOUT] 等待远程服务握手超时。".to_string())??;

        let peer = Self::new(Box::new(writer));
        spawn_reader_loop(buf_reader, peer.clone(), handler);
        Ok((peer, banner))
    }

    /// Start as the remote `odg serve --stdio` server: emit `ODG_RPC_READY <banner>\n` and spawn the reader loop.
    pub async fn serve<R, W, H>(
        reader: R,
        mut writer: W,
        banner: &RemoteReadyBanner,
        handler: Arc<H>,
    ) -> Result<(Arc<Self>, oneshot::Receiver<String>), String>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
        H: RpcHandler,
    {
        let banner_json = serde_json::to_string(banner).map_err(|e| e.to_string())?;
        let line = format!("{ODG_RPC_READY_PREFIX}{banner_json}\n");
        writer
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("failed to write ready banner: {e}"))?;
        writer
            .flush()
            .await
            .map_err(|e| format!("failed to flush ready banner: {e}"))?;

        let peer = Self::new(Box::new(writer));
        let (done_tx, done_rx) = oneshot::channel();
        spawn_reader_loop_with_signal(BufReader::new(reader), peer.clone(), handler, Some(done_tx));
        Ok((peer, done_rx))
    }
}

async fn read_bounded_line<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
    out: &mut Vec<u8>,
    max_bytes: usize,
) -> Result<usize, String> {
    let mut total = 0usize;
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|e| format!("[ERR_REMOTE_DISCONNECTED] 读取远程流失败：{e}"))?;
        if available.is_empty() {
            return Ok(total);
        }
        if let Some(nl_pos) = available.iter().position(|&b| b == b'\n') {
            let take = nl_pos + 1;
            if total + take > max_bytes {
                reader.consume(take);
                return Err("RPC frame exceeded maximum size limit".to_string());
            }
            out.extend_from_slice(&available[..take]);
            reader.consume(take);
            return Ok(total + take);
        }
        let len = available.len();
        if total + len > max_bytes {
            reader.consume(len);
            return Err("RPC frame exceeded maximum size limit".to_string());
        }
        out.extend_from_slice(available);
        reader.consume(len);
        total += len;
    }
}

fn spawn_reader_loop<R, H>(reader: BufReader<R>, peer: Arc<RpcPeer>, handler: Arc<H>)
where
    R: AsyncRead + Unpin + Send + 'static,
    H: RpcHandler,
{
    spawn_reader_loop_with_signal(reader, peer, handler, None);
}

fn spawn_reader_loop_with_signal<R, H>(
    mut reader: BufReader<R>,
    peer: Arc<RpcPeer>,
    handler: Arc<H>,
    done: Option<oneshot::Sender<String>>,
) where
    R: AsyncRead + Unpin + Send + 'static,
    H: RpcHandler,
{
    tokio::spawn(async move {
        let mut line = Vec::with_capacity(4096);
        let disconnect_reason = loop {
            line.clear();
            let read = tokio::select! {
                () = peer.closed.cancelled() => break "[ERR_REMOTE_DISCONNECTED] 远程通道已断开。".to_string(),
                result = read_bounded_line(&mut reader, &mut line, MAX_RPC_LINE_BYTES) => result,
            };
            match read {
                Ok(0) => break "[ERR_REMOTE_DISCONNECTED] 远程连接已闭合。".to_string(),
                Ok(_) => {
                    let trimmed = match std::str::from_utf8(&line) {
                        Ok(s) => s.trim(),
                        Err(_) => continue,
                    };
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(frame) = serde_json::from_str::<RpcFrame>(trimmed) else {
                        continue;
                    };
                    match frame {
                        RpcFrame::Response { id, result, error } => {
                            if let Some(tx) = peer.pending.lock_unpoisoned().remove(&id) {
                                let outcome = match error {
                                    Some(err) => Err(err),
                                    None => Ok(result.unwrap_or(Value::Null)),
                                };
                                let _ = tx.send(outcome);
                            }
                        }
                        RpcFrame::Request { id, method, params } => {
                            let req_peer = peer.clone();
                            let req_handler = handler.clone();
                            tokio::spawn(async move {
                                let resp = match req_handler.handle_request(req_peer.clone(), method, params).await {
                                    Ok(val) => RpcFrame::Response {
                                        id,
                                        result: Some(val),
                                        error: None,
                                    },
                                    Err(err) => RpcFrame::Response {
                                        id,
                                        result: None,
                                        error: Some(err),
                                    },
                                };
                                let _ = req_peer.send_frame(&resp).await;
                            });
                        }
                        RpcFrame::Notify { topic, payload } => {
                            handler.handle_notify(peer.clone(), topic, payload);
                        }
                    }
                }
                Err(err) => break err,
            }
        };
        peer.fail_all(&disconnect_reason);
        handler.on_disconnect(disconnect_reason.clone());
        if let Some(tx) = done {
            let _ = tx.send(disconnect_reason);
        }
    });
}

/// Encode bytes into standard padded base64.
pub fn encode_base64(bytes: &[u8]) -> String {
    crate::events::base64(bytes)
}

/// Decode standard padded (or unpadded) base64 into raw bytes.
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' | b'-' => Some(62),
            b'/' | b'_' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace() && *b != b'=')
        .collect();
    let mut out = Vec::with_capacity(clean.len() * 3 / 4);
    for chunk in clean.chunks(4) {
        let mut buf = [0u8; 4];
        for (i, &b) in chunk.iter().enumerate() {
            buf[i] = val(b).ok_or_else(|| "invalid base64 byte".to_string())?;
        }
        if chunk.len() >= 2 {
            out.push((buf[0] << 2) | (buf[1] >> 4));
        }
        if chunk.len() >= 3 {
            out.push((buf[1] << 4) | (buf[2] >> 2));
        }
        if chunk.len() == 4 {
            out.push((buf[2] << 6) | buf[3]);
        }
    }
    Ok(out)
}

struct ActiveListener {
    info: PortForwardInfo,
    stop: oneshot::Sender<()>,
}

/// Host-side TCP port forwarding manager multiplexing local `127.0.0.1:<port>` listeners over `RpcPeer`.
#[derive(Default)]
pub struct PortTunnelManager {
    next_channel: AtomicU64,
    next_forward_id: AtomicU64,
    channels: Arc<Mutex<HashMap<u64, mpsc::UnboundedSender<Vec<u8>>>>>,
    listeners: Mutex<HashMap<String, ActiveListener>>,
}

impl PortTunnelManager {
    pub fn new() -> Self {
        Self {
            next_channel: AtomicU64::new(1),
            next_forward_id: AtomicU64::new(1),
            channels: Arc::new(Mutex::new(HashMap::new())),
            listeners: Mutex::new(HashMap::new()),
        }
    }

    pub async fn start_forward(
        self: &Arc<Self>,
        peer: Arc<RpcPeer>,
        connection_key: String,
        target_label: String,
        local_port: u16,
        remote_host: String,
        remote_port: u16,
    ) -> Result<PortForwardInfo, String> {
        let listener = TcpListener::bind(("127.0.0.1", local_port))
            .await
            .map_err(|e| format!("无法绑定本机端口 127.0.0.1:{local_port}：{e}"))?;
        let bound_port = listener.local_addr().map(|a| a.port()).unwrap_or(local_port);
        let id = format!("fwd-{}", self.next_forward_id.fetch_add(1, Ordering::Relaxed));
        let info = PortForwardInfo {
            id: id.clone(),
            connection_key,
            target_label,
            local_port: bound_port,
            remote_host: remote_host.clone(),
            remote_port,
        };
        let (stop_tx, mut stop_rx) = oneshot::channel();
        self.listeners.lock_unpoisoned().insert(
            id.clone(),
            ActiveListener {
                info: info.clone(),
                stop: stop_tx,
            },
        );

        let mgr = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { break };
                        let ch_id = mgr.next_channel.fetch_add(1, Ordering::Relaxed);
                        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
                        mgr.channels.lock_unpoisoned().insert(ch_id, tx);
                        let conn_peer = peer.clone();
                        let channels_ref = mgr.channels.clone();
                        let r_host = remote_host.clone();
                        tokio::spawn(async move {
                            if conn_peer
                                .call("net/open", json!({ "channel_id": ch_id, "host": r_host, "port": remote_port }))
                                .await
                                .is_err()
                            {
                                channels_ref.lock_unpoisoned().remove(&ch_id);
                                return;
                            }
                            let (mut tcp_read, mut tcp_write) = stream.into_split();
                            let write_task = tokio::spawn(async move {
                                while let Some(chunk) = rx.recv().await {
                                    if tcp_write.write_all(&chunk).await.is_err() {
                                        break;
                                    }
                                }
                            });
                            let mut buf = vec![0u8; TUNNEL_CHUNK_BYTES];
                            loop {
                                match tcp_read.read(&mut buf).await {
                                    Ok(0) | Err(_) => break,
                                    Ok(n) => {
                                        if conn_peer
                                            .notify(
                                                "net/data",
                                                json!({ "channel_id": ch_id, "data": encode_base64(&buf[..n]) }),
                                            )
                                            .await
                                            .is_err()
                                        {
                                            break;
                                        }
                                    }
                                }
                            }
                            channels_ref.lock_unpoisoned().remove(&ch_id);
                            let _ = conn_peer.notify("net/close", json!({ "channel_id": ch_id })).await;
                            write_task.abort();
                        });
                    }
                }
            }
        });

        Ok(info)
    }

    pub fn stop_forward(&self, id: &str) -> bool {
        if let Some(active) = self.listeners.lock_unpoisoned().remove(id) {
            let _ = active.stop.send(());
            true
        } else {
            false
        }
    }

    pub fn stop_connection(&self, connection_key: &str) {
        let ids: Vec<String> = self
            .listeners
            .lock_unpoisoned()
            .iter()
            .filter(|(_, l)| l.info.connection_key == connection_key)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.stop_forward(&id);
        }
    }

    pub fn list(&self) -> Vec<PortForwardInfo> {
        let mut list: Vec<PortForwardInfo> = self
            .listeners
            .lock_unpoisoned()
            .values()
            .map(|l| l.info.clone())
            .collect();
        list.sort_by_key(|a| a.local_port);
        list
    }

    pub fn handle_notify(&self, topic: &str, payload: &Value) -> bool {
        match topic {
            "net/data" => {
                if let (Some(ch_id), Some(raw)) = (payload["channel_id"].as_u64(), payload["data"].as_str())
                    && let Ok(bytes) = decode_base64(raw)
                    && let Some(tx) = self.channels.lock_unpoisoned().get(&ch_id)
                {
                    let _ = tx.send(bytes);
                }
                true
            }
            "net/close" => {
                if let Some(ch_id) = payload["channel_id"].as_u64() {
                    self.channels.lock_unpoisoned().remove(&ch_id);
                }
                true
            }
            _ => false,
        }
    }
}

/// Remote-side TCP endpoint table serving `net/open`, `net/data`, and `net/close` inside `odg serve`.
#[derive(Default)]
pub struct RemoteTunnelEndpoints {
    channels: Arc<Mutex<HashMap<u64, mpsc::UnboundedSender<Vec<u8>>>>>,
}

impl RemoteTunnelEndpoints {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn open(&self, peer: Arc<RpcPeer>, channel_id: u64, host: &str, port: u16) -> Result<Value, String> {
        let target_host = if host.trim().is_empty() {
            "127.0.0.1"
        } else {
            host.trim()
        };
        let stream = TcpStream::connect((target_host, port))
            .await
            .map_err(|e| format!("cannot connect to {target_host}:{port}: {e}"))?;
        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
        self.channels.lock_unpoisoned().insert(channel_id, tx);

        let (mut tcp_read, mut tcp_write) = stream.into_split();
        tokio::spawn(async move {
            while let Some(chunk) = rx.recv().await {
                if tcp_write.write_all(&chunk).await.is_err() {
                    break;
                }
            }
        });

        let channels_ref = self.channels.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; TUNNEL_CHUNK_BYTES];
            loop {
                match tcp_read.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if peer
                            .notify(
                                "net/data",
                                json!({ "channel_id": channel_id, "data": encode_base64(&buf[..n]) }),
                            )
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            }
            channels_ref.lock_unpoisoned().remove(&channel_id);
            let _ = peer.notify("net/close", json!({ "channel_id": channel_id })).await;
        });

        Ok(json!({ "ok": true }))
    }

    pub fn handle_notify(&self, topic: &str, payload: &Value) -> bool {
        match topic {
            "net/data" => {
                if let (Some(ch_id), Some(raw)) = (payload["channel_id"].as_u64(), payload["data"].as_str())
                    && let Ok(bytes) = decode_base64(raw)
                    && let Some(tx) = self.channels.lock_unpoisoned().get(&ch_id)
                {
                    let _ = tx.send(bytes);
                }
                true
            }
            "net/close" => {
                if let Some(ch_id) = payload["channel_id"].as_u64() {
                    self.channels.lock_unpoisoned().remove(&ch_id);
                }
                true
            }
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn timeout_cancellation_and_disconnect_release_pending_calls() {
        let peer = RpcPeer::new(Box::new(tokio::io::sink()));
        for _ in 0..3 {
            let err = peer
                .call_with_timeout("silent", Value::Null, Duration::from_millis(1))
                .await
                .unwrap_err();
            assert!(err.starts_with("[ERR_REMOTE_TIMEOUT]"));
            assert!(peer.pending.lock_unpoisoned().is_empty());
        }
        {
            let mut request = std::pin::pin!(peer.call("cancel", Value::Null));
            assert!(std::future::poll_fn(|cx| std::task::Poll::Ready(request.as_mut().poll(cx).is_pending())).await);
            assert_eq!(peer.pending.lock_unpoisoned().len(), 1);
        }
        assert!(peer.pending.lock_unpoisoned().is_empty());
        let (res, ()) = tokio::join!(biased; peer.call("wait", Value::Null), async { peer.fail_all("closed") });
        assert_eq!(res.unwrap_err(), "closed");
        assert!(peer.pending.lock_unpoisoned().is_empty());
        assert!(peer.call("late", Value::Null).await.is_err());
    }

    #[tokio::test]
    async fn partial_frame_timeout_closes_the_channel() {
        let (write, _unread) = tokio::io::duplex(2);
        let peer = RpcPeer::new(Box::new(write));
        assert!(
            peer.call_with_timeout("blocked", Value::Null, Duration::from_millis(10))
                .await
                .is_err()
        );
        assert!(peer.is_closed());
        assert!(peer.pending.lock_unpoisoned().is_empty());
    }

    struct EchoServer {
        tunnels: Arc<RemoteTunnelEndpoints>,
    }

    impl RpcHandler for EchoServer {
        fn handle_request(
            &self,
            peer: Arc<RpcPeer>,
            method: String,
            params: Value,
        ) -> BoxFuture<'static, Result<Value, String>> {
            let tunnels = self.tunnels.clone();
            Box::pin(async move {
                match method.as_str() {
                    "net/open" => {
                        let ch = params["channel_id"].as_u64().unwrap();
                        let host = params["host"].as_str().unwrap_or("127.0.0.1");
                        let port = params["port"].as_u64().unwrap() as u16;
                        tunnels.open(peer, ch, host, port).await
                    }
                    "echo" => {
                        // Also test reverse request from server back to client mid-call!
                        let host_reply = peer.call("host_upper", json!({ "word": params["word"] })).await?;
                        Ok(json!({ "echoed": host_reply }))
                    }
                    _ => Err(format!("unknown method {method}")),
                }
            })
        }

        fn handle_notify(&self, _peer: Arc<RpcPeer>, topic: String, payload: Value) {
            self.tunnels.handle_notify(&topic, &payload);
        }
    }

    struct HostClient {
        tunnels: Arc<PortTunnelManager>,
    }

    impl RpcHandler for HostClient {
        fn handle_request(
            &self,
            _peer: Arc<RpcPeer>,
            method: String,
            params: Value,
        ) -> BoxFuture<'static, Result<Value, String>> {
            Box::pin(async move {
                match method.as_str() {
                    "host_upper" => Ok(Value::String(
                        params["word"].as_str().unwrap_or_default().to_uppercase(),
                    )),
                    _ => Err("unknown".to_string()),
                }
            })
        }

        fn handle_notify(&self, _peer: Arc<RpcPeer>, topic: String, payload: Value) {
            self.tunnels.handle_notify(&topic, &payload);
        }
    }

    #[tokio::test]
    async fn full_duplex_rpc_skips_pre_banner_noise_and_tunnels_tcp_ports() {
        let (c2s_read, c2s_write) = tokio::io::duplex(64 * 1024);
        let (s2c_read, mut s2c_write) = tokio::io::duplex(64 * 1024);

        // Simulate noisy login `.bashrc` banner before `odg serve` starts.
        s2c_write
            .write_all(b"Welcome to Ubuntu 24.04 LTS!\nLast login: Mon Dec 2\n")
            .await
            .unwrap();

        let banner = RemoteReadyBanner {
            protocol: PROTOCOL_VERSION,
            version: "0.8.14".into(),
            os: "linux".into(),
            arch: "x86_64".into(),
            home: "/home/dev/.odg".into(),
            cwd: "/home/dev".into(),
            sandbox_support: Ok("Landlock".into()),
        };

        let server_handler = Arc::new(EchoServer {
            tunnels: Arc::new(RemoteTunnelEndpoints::new()),
        });
        let (_server_peer, _done) = RpcPeer::serve(c2s_read, s2c_write, &banner, server_handler)
            .await
            .unwrap();

        let host_tunnels = Arc::new(PortTunnelManager::new());
        let client_handler = Arc::new(HostClient {
            tunnels: host_tunnels.clone(),
        });
        let (client_peer, got_banner) =
            RpcPeer::connect_client(s2c_read, c2s_write, client_handler, Duration::from_secs(5))
                .await
                .unwrap();
        assert_eq!(got_banner, banner);

        // Bidirectional nested RPC call (`Client -> Server -> Client -> Server -> Client`).
        let res = client_peer.call("echo", json!({ "word": "immortal" })).await.unwrap();
        assert_eq!(res["echoed"], "IMMORTAL");

        // Spin up a dummy remote TCP service and forward it to a local ephemeral port.
        let remote_svc = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let remote_port = remote_svc.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut sock, _) = remote_svc.accept().await.unwrap();
            let mut b = [0u8; 64];
            let n = sock.read(&mut b).await.unwrap();
            sock.write_all(&b[..n]).await.unwrap();
        });

        let fwd = host_tunnels
            .start_forward(
                client_peer.clone(),
                "ssh://dev@box".into(),
                "SSH: dev@box".into(),
                0,
                "127.0.0.1".into(),
                remote_port,
            )
            .await
            .unwrap();

        let mut local_sock = TcpStream::connect(("127.0.0.1", fwd.local_port)).await.unwrap();
        local_sock.write_all(b"ping-over-rpc-tunnel").await.unwrap();
        let mut reply = [0u8; 20];
        local_sock.read_exact(&mut reply).await.unwrap();
        assert_eq!(&reply, b"ping-over-rpc-tunnel");
        assert!(host_tunnels.stop_forward(&fwd.id));
    }
}
