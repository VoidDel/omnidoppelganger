import { formatMessage, getCurrentLocale, type Locale } from "../i18n";
import type { ComposerQuoteInput } from "../components/Composer";
import type { Image } from "./types";

export type VisualTarget =
  | { kind: "image"; path: string; naturalWidth: number; naturalHeight: number }
  | { kind: "svg"; path: string; selector?: string; tagName?: string }
  | {
      kind: "preview";
      url: string;
      selector: string;
      tagName: string;
      textSnippet?: string;
      viewport: { w: number; h: number };
    };

export interface VisualAnnotation {
  id: string;
  index: number;
  target: VisualTarget;
  /** Normalized bounding box in [0..1] coordinates. */
  rect: { x: number; y: number; w: number; h: number };
  comment: string;
  cropImage?: Image;
}

function pct(n: number): string {
  return `${Math.round(Math.max(0, Math.min(1, n)) * 100)}%`;
}

export function formatVisualAnnotationsQuote(
  annotations: VisualAnnotation[],
  locale: Locale = getCurrentLocale(),
): ComposerQuoteInput | null {
  if (annotations.length === 0) return null;
  const header = formatMessage(locale, "visual.promptHeader", { count: annotations.length });
  const lines = annotations.map((ann) => {
    const box = `rect=(x:${pct(ann.rect.x)}, y:${pct(ann.rect.y)}, w:${pct(ann.rect.w)}, h:${pct(ann.rect.h)})`;
    if (ann.target.kind === "preview") {
      const snippet = ann.target.textSnippet ? ` | text="${ann.target.textSnippet}"` : "";
      return `#${ann.index} [Preview ${ann.target.url} @ ${ann.target.viewport.w}x${ann.target.viewport.h}]\n- Selector: \`${ann.target.selector}\` (<${ann.target.tagName}>${snippet})\n- Region: ${box}\n- Request: ${ann.comment.trim()}`;
    }
    if (ann.target.kind === "svg") {
      const sel = ann.target.selector ? ` | selector=\`${ann.target.selector}\`` : "";
      return `#${ann.index} [SVG \`${ann.target.path}\`${sel}]\n- Region: ${box}\n- Request: ${ann.comment.trim()}`;
    }
    return `#${ann.index} [Image \`${ann.target.path}\` (${ann.target.naturalWidth}x${ann.target.naturalHeight})]\n- Region: ${box}\n- Request: ${ann.comment.trim()}`;
  });
  return {
    label: formatMessage(locale, "visual.quoteLabel", { count: annotations.length }),
    meta: `${annotations.length}`,
    content: `${header}\n\n${lines.join("\n\n")}`,
  };
}
