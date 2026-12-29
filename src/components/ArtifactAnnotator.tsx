import "../styles/studio.css";
import { type ReactNode, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { formatVisualAnnotationsQuote, type VisualAnnotation } from "../lib/visualAnnotation";
import type { QuotePayload } from "./Composer";

export interface ArtifactAnnotatorProps {
  kind: "image" | "svg";
  path: string;
  naturalWidth?: number;
  naturalHeight?: number;
  visionSupported?: boolean | null;
  onQuote: (quote: QuotePayload) => void;
  children: ReactNode;
}

export function ArtifactAnnotator({
  kind,
  path,
  naturalWidth = 0,
  naturalHeight = 0,
  visionSupported = true,
  onQuote,
  children,
}: ArtifactAnnotatorProps) {
  const { locale, t } = useI18n();
  const stageRef = useRef<HTMLDivElement>(null);
  const [annotating, setAnnotating] = useState(false);
  const [pins, setPins] = useState<VisualAnnotation[]>([]);
  const [pendingPin, setPendingPin] = useState<{
    rect: { x: number; y: number; w: number; h: number };
    selector?: string;
    tagName?: string;
  } | null>(null);
  const [comment, setComment] = useState("");

  const handleStageClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!annotating || !stageRef.current) return;
    const bounds = stageRef.current.getBoundingClientRect();
    const w = Math.max(1, bounds.width);
    const h = Math.max(1, bounds.height);
    const x = Math.max(0, Math.min(1, (event.clientX - bounds.left) / w));
    const y = Math.max(0, Math.min(1, (event.clientY - bounds.top) / h));
    let selector: string | undefined;
    let tagName: string | undefined;
    if (kind === "svg" && event.target instanceof Element && event.target !== stageRef.current) {
      tagName = event.target.tagName.toLowerCase();
      selector = event.target.id ? `#${event.target.id}` : tagName;
    }
    setPendingPin({ rect: { x, y, w: 0.08, h: 0.08 }, selector, tagName });
    setComment("");
  };

  const addPin = () => {
    if (!pendingPin || !comment.trim()) return;
    const nextIndex = pins.length + 1;
    const target =
      kind === "svg"
        ? { kind: "svg" as const, path, selector: pendingPin.selector, tagName: pendingPin.tagName }
        : { kind: "image" as const, path, naturalWidth, naturalHeight };
    setPins((prev) => [
      ...prev,
      {
        id: `va-${Date.now().toString(36)}-${nextIndex}`,
        index: nextIndex,
        target,
        rect: pendingPin.rect,
        comment: comment.trim(),
      },
    ]);
    setPendingPin(null);
    setComment("");
  };

  const sendPins = () => {
    const quote = formatVisualAnnotationsQuote(pins, locale);
    if (!quote) return;
    onQuote(quote);
    setPins([]);
    setAnnotating(false);
  };

  return (
    <div className="visual-annotator">
      <div className="visual-annotator-bar">
        <button
          type="button"
          className={`button tiny ${annotating ? "primary" : "outline"}`}
          aria-pressed={annotating}
          onClick={() => {
            setAnnotating((v) => !v);
            setPendingPin(null);
          }}
        >
          {annotating ? t("visual.annotateActive") : t("visual.annotateToggle")}
        </button>
        {pins.length > 0 && (
          <>
            <button type="button" className="button tiny primary" onClick={sendPins}>
              {t("visual.annotateSend", { count: pins.length })}
            </button>
            <button type="button" className="button tiny outline" onClick={() => setPins([])}>
              {t("visual.annotateClear")}
            </button>
          </>
        )}
        {annotating && visionSupported === false && <span className="muted">{t("visual.annotateNoVision")}</span>}
      </div>

      <div
        ref={stageRef}
        className={`visual-annotator-stage ${annotating ? "picking" : ""}`}
        onClick={handleStageClick}
      >
        {children}
        {pins.map((pin) => (
          <span
            key={pin.id}
            className="visual-pin"
            style={{ left: `${pin.rect.x * 100}%`, top: `${pin.rect.y * 100}%` }}
            title={pin.comment}
          >
            {pin.index}
          </span>
        ))}
      </div>

      {annotating && !pendingPin && <p className="muted visual-hint">{t("visual.annotateHint")}</p>}

      {pendingPin && (
        <div className="visual-pin-composer">
          <textarea
            rows={2}
            value={comment}
            placeholder={t("visual.annotatePlaceholder")}
            onChange={(e) => setComment(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setPendingPin(null);
              else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                addPin();
              }
            }}
          />
          <div className="studio-line">
            <button type="button" className="button tiny primary" disabled={!comment.trim()} onClick={addPin}>
              {t("visual.annotateSave")}
            </button>
            <button type="button" className="button tiny outline" onClick={() => setPendingPin(null)}>
              {t("handoff.cancelBtn")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
