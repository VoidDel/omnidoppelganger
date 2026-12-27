import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { api } from "../lib/api";
import type { PreviewProxySession } from "../lib/types";
import { formatVisualAnnotationsQuote, type VisualAnnotation } from "../lib/visualAnnotation";
import type { QuotePayload } from "./Composer";

export function readLayout(key: string) {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

export function saveLayout(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Private browsing */
  }
}

export function previewUrl(raw: string) {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) || url.username || url.password)
      return null;
    return url.href;
  } catch {
    return null;
  }
}

export interface PreviewPaneProps {
  workspace: string;
  onQuote?: (quote: QuotePayload) => void;
  onError?: (err: unknown) => void;
}

interface PickedElement {
  selector: string;
  tagName: string;
  textSnippet: string;
  pathname: string;
  viewport: { w: number; h: number };
  rect: { x: number; y: number; w: number; h: number };
}

export function PreviewPane({ workspace, onQuote, onError }: PreviewPaneProps) {
  const { locale, t } = useI18n();
  const key = "odg.preview." + workspace;
  const [address, setAddress] = useState(() => readLayout(key) || "http://localhost:5173/");
  const [page, setPage] = useState<{ url: string; revision: number }>();
  const [invalid, setInvalid] = useState(false);
  const [proxy, setProxy] = useState<PreviewProxySession | null>(null);
  const [picked, setPicked] = useState<PickedElement | null>(null);
  const [comment, setComment] = useState("");
  const [annotations, setAnnotations] = useState<VisualAnnotation[]>([]);
  const proxyRef = useRef<PreviewProxySession | null>(null);
  proxyRef.current = proxy;

  useEffect(() => {
    return () => {
      if (proxyRef.current) {
        void api.stopPreviewProxy(proxyRef.current.id).catch(() => undefined);
      }
    };
  }, []);

  useEffect(() => {
    if (!proxy) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data;
      if (
        typeof data !== "object" ||
        data === null ||
        data.type !== "odg-visual-pick" ||
        data.nonce !== proxy.nonce
      ) {
        return;
      }
      setPicked({
        selector: String(data.selector ?? ""),
        tagName: String(data.tagName ?? "div"),
        textSnippet: String(data.textSnippet ?? ""),
        pathname: String(data.pathname ?? "/"),
        viewport: {
          w: Number(data.viewport?.w) || 1280,
          h: Number(data.viewport?.h) || 720,
        },
        rect: {
          x: Number(data.rect?.x) || 0,
          y: Number(data.rect?.y) || 0,
          w: Number(data.rect?.w) || 0,
          h: Number(data.rect?.h) || 0,
        },
      });
      setComment("");
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [proxy]);

  const stopProxy = () => {
    if (!proxy) return;
    const cur = proxy;
    setProxy(null);
    setPicked(null);
    void api.stopPreviewProxy(cur.id).catch(() => undefined);
  };

  const toggleAnnotate = async () => {
    if (!page) return;
    if (proxy) {
      stopProxy();
      return;
    }
    try {
      const next = await api.startPreviewProxy(page.url);
      setProxy(next);
    } catch (err) {
      onError?.(err);
    }
  };

  const saveAnnotation = () => {
    if (!picked || !comment.trim() || !page) return;
    const idx = annotations.length + 1;
    setAnnotations((prev) => [
      ...prev,
      {
        id: `pv-${Date.now().toString(36)}-${idx}`,
        index: idx,
        target: {
          kind: "preview",
          url: `${new URL(page.url).origin}${picked.pathname}`,
          selector: picked.selector,
          tagName: picked.tagName,
          textSnippet: picked.textSnippet || undefined,
          viewport: picked.viewport,
        },
        rect: picked.rect,
        comment: comment.trim(),
      },
    ]);
    setPicked(null);
    setComment("");
  };

  const sendAnnotations = () => {
    const quote = formatVisualAnnotationsQuote(annotations, locale);
    if (!quote || !onQuote) return;
    onQuote(quote);
    setAnnotations([]);
    stopProxy();
  };

  return (
    <>
      <form
        className="studio-line"
        onSubmit={(event) => {
          event.preventDefault();
          const url = previewUrl(address);
          setInvalid(!url);
          if (!url) return;
          stopProxy();
          saveLayout(key, new URL(url).origin + "/");
          setPage((prev) => ({ url, revision: (prev?.revision ?? 0) + 1 }));
        }}
      >
        <input aria-label={t("studio.previewUrlLabel")} value={address} onChange={(e) => setAddress(e.target.value)} />
        <button className="button small primary">
          {page?.url === address ? t("studio.previewRefresh") : t("studio.previewOpen")}
        </button>
      </form>
      {invalid && <p role="alert">{t("studio.previewInvalid")}</p>}
      {!page ? (
        <p>{t("studio.previewHint")}</p>
      ) : (
        <>
          <iframe
            title={t("studio.previewFrameTitle")}
            key={`${page.revision}:${proxy?.id ?? "direct"}`}
            src={proxy ? proxy.proxy_url : page.url}
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
          />
          {picked && (
            <div className="visual-pin-composer">
              <div className="mono muted">
                {picked.selector} ({picked.tagName})
              </div>
              <textarea
                rows={2}
                value={comment}
                placeholder={t("visual.annotatePlaceholder")}
                onChange={(e) => setComment(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setPicked(null);
                  else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    saveAnnotation();
                  }
                }}
              />
              <div className="studio-line">
                <button type="button" className="button tiny primary" disabled={!comment.trim()} onClick={saveAnnotation}>
                  {t("visual.annotateSave")}
                </button>
                <button type="button" className="button tiny outline" onClick={() => setPicked(null)}>
                  {t("handoff.cancelBtn")}
                </button>
              </div>
            </div>
          )}
          <div className="studio-line">
            {onQuote && (
              <button
                type="button"
                className={`button small ${proxy ? "primary" : "outline"}`}
                aria-pressed={Boolean(proxy)}
                onClick={() => void toggleAnnotate()}
              >
                {proxy ? t("visual.annotateActive") : t("visual.annotateToggle")}
              </button>
            )}
            {annotations.length > 0 && onQuote && (
              <button type="button" className="button small primary" onClick={sendAnnotations}>
                {t("visual.annotateSend", { count: annotations.length })}
              </button>
            )}
            <button type="button" className="button small outline" onClick={() => void api.openExternal(page.url)}>
              {t("studio.previewOpenBrowser")}
            </button>
            <button
              type="button"
              className="button small outline"
              onClick={() => {
                stopProxy();
                setPage(undefined);
              }}
            >
              {t("studio.previewClose")}
            </button>
          </div>
        </>
      )}
    </>
  );
}
