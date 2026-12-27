//! Loopback-only HTTP review proxy for visual element annotation inside local previews (`WS-4`).
//!
//! Security invariants:
//! - Strictly binds to `127.0.0.1:0` (ephemeral loopback port).
//! - Rejects any target URL whose scheme is not `http` or whose host is not `localhost` / `127.0.0.1`.
//! - Never follows upstream redirects (`reqwest::redirect::Policy::none()`), preventing SSRF escapes.
//! - Injects a lightweight DOM picker script only into `text/html` responses, authenticated via
//!   a per-proxy random `nonce` checked by the parent window's `postMessage` listener.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::sync_ext::MutexExt;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

pub const ERR_PREVIEW_TARGET_INVALID: &str = "ERR_PREVIEW_TARGET_INVALID";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreviewProxySession {
    pub id: String,
    pub proxy_url: String,
    pub target_url: String,
    pub nonce: String,
}

/// Strictly validate that `raw` is an `http://localhost:<port>/...` or `http://127.0.0.1:<port>/...` URL
/// without embedded credentials.
pub fn validate_loopback_target(raw: &str) -> Result<reqwest::Url, String> {
    let url =
        reqwest::Url::parse(raw.trim()).map_err(|_| format!("[{ERR_PREVIEW_TARGET_INVALID}] Invalid preview URL"))?;
    if url.scheme() != "http" {
        return Err(format!(
            "[{ERR_PREVIEW_TARGET_INVALID}] Only http:// loopback URLs are allowed"
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(format!(
            "[{ERR_PREVIEW_TARGET_INVALID}] Credentials in preview URL are forbidden"
        ));
    }
    match url.host_str() {
        Some("127.0.0.1") | Some("localhost") => {}
        _ => {
            return Err(format!(
                "[{ERR_PREVIEW_TARGET_INVALID}] Only localhost or 127.0.0.1 preview targets are permitted"
            ));
        }
    }
    Ok(url)
}

fn inspector_script(nonce: &str) -> String {
    let safe_nonce = serde_json::to_string(nonce).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r#"<script data-odg-inspector="1">
(function(){{
  var NONCE = {safe_nonce};
  var active = true;
  var box = document.createElement('div');
  box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #c94a38;background:rgba(201,74,56,0.12);border-radius:3px;display:none;';
  document.documentElement.appendChild(box);
  function selectorOf(el){{
    if(!el||el.nodeType!==1) return '';
    if(el.getAttribute('data-testid')) return '[data-testid="'+el.getAttribute('data-testid')+'"]';
    if(el.id) return '#'+el.id;
    var parts=[];
    var cur=el;
    while(cur&&cur.nodeType===1&&parts.length<5){{
      var seg=cur.tagName.toLowerCase();
      if(cur.classList&&cur.classList.length){{
        seg+='.'+Array.prototype.slice.call(cur.classList,0,2).join('.');
      }}
      parts.unshift(seg);
      cur=cur.parentElement;
    }}
    return parts.join(' > ');
  }}
  document.addEventListener('mousemove',function(e){{
    if(!active) return;
    var el=document.elementFromPoint(e.clientX,e.clientY);
    if(!el||el===box){{ box.style.display='none'; return; }}
    var r=el.getBoundingClientRect();
    box.style.display='block';
    box.style.left=r.left+'px'; box.style.top=r.top+'px';
    box.style.width=r.width+'px'; box.style.height=r.height+'px';
  }},true);
  document.addEventListener('click',function(e){{
    if(!active) return;
    var el=document.elementFromPoint(e.clientX,e.clientY);
    if(!el||el===box) return;
    e.preventDefault(); e.stopPropagation();
    var r=el.getBoundingClientRect();
    var vw=Math.max(1,window.innerWidth), vh=Math.max(1,window.innerHeight);
    window.parent.postMessage({{
      type:'odg-visual-pick',
      nonce:NONCE,
      selector:selectorOf(el),
      tagName:el.tagName.toLowerCase(),
      textSnippet:(el.innerText||el.textContent||'').trim().slice(0,120),
      pathname:window.location.pathname+window.location.search,
      viewport:{{w:vw,h:vh}},
      rect:{{x:r.left/vw,y:r.top/vh,w:r.width/vw,h:r.height/vh}}
    }},'*');
  }},true);
}})();
</script>"#
    )
}

fn inject_inspector_html(body: &[u8], nonce: &str) -> Vec<u8> {
    let text = String::from_utf8_lossy(body);
    let script = inspector_script(nonce);
    if let Some(idx) = text.to_ascii_lowercase().rfind("</body>") {
        let mut out = String::with_capacity(text.len() + script.len());
        out.push_str(&text[..idx]);
        out.push_str(&script);
        out.push_str(&text[idx..]);
        out.into_bytes()
    } else {
        let mut out = text.into_owned();
        out.push_str(&script);
        out.into_bytes()
    }
}

struct ActiveProxy {
    cancel: CancellationToken,
}

#[derive(Default)]
pub struct PreviewProxyHub {
    proxies: Mutex<HashMap<String, ActiveProxy>>,
}

impl PreviewProxyHub {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn start(&self, raw_target: &str) -> Result<PreviewProxySession, String> {
        let target_url = validate_loopback_target(raw_target)?;
        let origin = format!(
            "{}://{}{}",
            target_url.scheme(),
            target_url.host_str().unwrap_or("127.0.0.1"),
            target_url.port().map(|p| format!(":{p}")).unwrap_or_default()
        );
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("failed to bind preview proxy: {e}"))?;
        let local_port = listener
            .local_addr()
            .map_err(|e| format!("failed to read proxy port: {e}"))?
            .port();

        let id = format!("px-{}", uuid::Uuid::now_v7());
        let nonce = format!("n-{}", uuid::Uuid::now_v7());
        let cancel = CancellationToken::new();
        let cancel_loop = cancel.clone();
        let nonce_loop = nonce.clone();

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(5))
            .timeout(std::time::Duration::from_secs(15))
            .build()
            .map_err(|e| format!("failed to build proxy http client: {e}"))?;
        let client = Arc::new(client);

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = cancel_loop.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((mut stream, _)) = accepted else { break };
                        let origin_req = origin.clone();
                        let nonce_req = nonce_loop.clone();
                        let http = client.clone();
                        tokio::spawn(async move {
                            let mut buf = vec![0u8; 16 * 1024];
                            let Ok(n) = stream.read(&mut buf).await else { return };
                            if n == 0 { return; }
                            let req_str = String::from_utf8_lossy(&buf[..n]);
                            let first_line = req_str.lines().next().unwrap_or("");
                            let mut parts = first_line.split_whitespace();
                            let method = parts.next().unwrap_or("GET");
                            let raw_path = parts.next().unwrap_or("/");
                            if !raw_path.starts_with('/') {
                                let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 9\r\nConnection: close\r\n\r\nForbidden").await;
                                return;
                            }
                            let upstream = format!("{origin_req}{raw_path}");
                            if validate_loopback_target(&upstream).is_err() {
                                let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 9\r\nConnection: close\r\n\r\nForbidden").await;
                                return;
                            }
                            let req_method = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET);
                            let resp = match http.request(req_method, &upstream).send().await {
                                Ok(r) => r,
                                Err(_) => {
                                    let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 11\r\nConnection: close\r\n\r\nBad Gateway").await;
                                    return;
                                }
                            };
                            let status = resp.status();
                            let content_type = resp
                                .headers()
                                .get(reqwest::header::CONTENT_TYPE)
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("application/octet-stream")
                                .to_string();
                            let Ok(bytes) = resp.bytes().await else { return };
                            let out_body = if content_type.to_ascii_lowercase().contains("text/html") {
                                inject_inspector_html(&bytes, &nonce_req)
                            } else {
                                bytes.to_vec()
                            };
                            let header = format!(
                                "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
                                status.as_u16(),
                                status.canonical_reason().unwrap_or("OK"),
                                content_type,
                                out_body.len()
                            );
                            let _ = stream.write_all(header.as_bytes()).await;
                            let _ = stream.write_all(&out_body).await;
                        });
                    }
                }
            }
        });

        self.proxies
            .lock_unpoisoned()
            .insert(id.clone(), ActiveProxy { cancel });

        let path_q = match target_url.query() {
            Some(q) => format!("{}?{q}", target_url.path()),
            None => target_url.path().to_string(),
        };
        Ok(PreviewProxySession {
            id,
            proxy_url: format!("http://127.0.0.1:{local_port}{path_q}"),
            target_url: target_url.to_string(),
            nonce,
        })
    }

    pub fn stop(&self, id: &str) -> bool {
        if let Some(entry) = self.proxies.lock_unpoisoned().remove(id) {
            entry.cancel.cancel();
            true
        } else {
            false
        }
    }

    pub fn shutdown_all(&self) {
        let entries: Vec<ActiveProxy> = self.proxies.lock_unpoisoned().drain().map(|(_, v)| v).collect();
        for entry in entries {
            entry.cancel.cancel();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vis_02_ssrf_guard_rejects_non_loopback_and_credentials() {
        for bad in [
            "http://169.254.169.254/latest/meta-data/",
            "http://example.com:3000/",
            "https://localhost:3000/",
            "http://user:pass@127.0.0.1:5173/",
            "http://localhost.evil.test:5173/",
            "file:///etc/passwd",
        ] {
            assert!(validate_loopback_target(bad).is_err(), "expected rejection for {bad}");
        }
        assert!(validate_loopback_target("http://127.0.0.1:5173/app").is_ok());
        assert!(validate_loopback_target("http://localhost:3000/").is_ok());
    }

    #[tokio::test]
    async fn vis_03_proxy_injects_inspector_script_and_releases_on_stop() {
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = upstream.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = upstream.accept().await {
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf).await;
                let body = b"<html><body><button id=\"save\">Save</button></body></html>";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = s.write_all(resp.as_bytes()).await;
                let _ = s.write_all(body).await;
            }
        });

        let hub = PreviewProxyHub::new();
        let session = hub.start(&format!("http://127.0.0.1:{port}/")).await.unwrap();
        let html = reqwest::get(&session.proxy_url).await.unwrap().text().await.unwrap();
        assert!(html.contains("data-odg-inspector=\"1\""));
        assert!(html.contains(&session.nonce));
        assert!(hub.stop(&session.id));
        assert!(!hub.stop(&session.id));
    }
}
