/// <reference lib="webworker" />

export const IMAGE_MAX_SIDE = 2000;
export const IMAGE_MAX_BYTES = 3_700_000;
export const THUMB_PIXEL_SIDE = 448;
export const THUMB_WEBP_QUALITY = 0.9;
export const THUMB_WEBP_FALLBACK_QUALITY = 0.82;
export const THUMB_MAX_CHARS = 256 * 1024;
export const MODEL_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export interface ImageWorkerRequest {
  id: number;
  blob: Blob;
  mimeType: string;
  animated: boolean;
}

export type ImageWorkerResponse =
  | {
      id: number;
      ok: true;
      bytes: ArrayBuffer;
      mimeType: string;
      thumb: string | null;
      width: number;
      height: number;
      scaled: { width: number; height: number } | null;
      animated: boolean;
    }
  | {
      id: number;
      ok: false;
      error: "unreadable" | "too-large";
      detail: string;
    };

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return `data:${blob.type || "image/webp"};base64,${bytesToBase64(bytes)}`;
}

function fitBounds(width: number, height: number, maxSide: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxSide) return { width, height };
  const scale = maxSide / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

async function renderToBlob(
  bitmap: ImageBitmap,
  width: number,
  height: number,
  type: string,
  quality?: number,
): Promise<Blob> {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2d context unavailable");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, 0, 0, width, height);
  return canvas.convertToBlob({ type, quality });
}

async function buildThumbnail(bitmap: ImageBitmap): Promise<string | null> {
  try {
    const { width, height } = fitBounds(bitmap.width, bitmap.height, THUMB_PIXEL_SIDE);
    const primary = await renderToBlob(bitmap, width, height, "image/webp", THUMB_WEBP_QUALITY);
    let url = await blobToDataUrl(primary);
    if (url.length > THUMB_MAX_CHARS) {
      const fallback = await renderToBlob(bitmap, width, height, "image/webp", THUMB_WEBP_FALLBACK_QUALITY);
      url = await blobToDataUrl(fallback);
    }
    return url.length <= THUMB_MAX_CHARS ? url : null;
  } catch {
    return null;
  }
}

async function transcodeAndFit(
  bitmap: ImageBitmap,
  preferredMime: string,
): Promise<{ blob: Blob; width: number; height: number } | null> {
  const target = fitBounds(bitmap.width, bitmap.height, IMAGE_MAX_SIDE);
  const candidates: Array<{ type: string; quality?: number }> =
    preferredMime === "image/png"
      ? [
          { type: "image/webp", quality: 0.9 },
          { type: "image/png" },
          { type: "image/jpeg", quality: 0.88 },
          { type: "image/jpeg", quality: 0.78 },
          { type: "image/jpeg", quality: 0.65 },
        ]
      : [
          { type: "image/webp", quality: 0.88 },
          { type: "image/jpeg", quality: 0.88 },
          { type: "image/webp", quality: 0.76 },
          { type: "image/jpeg", quality: 0.74 },
          { type: "image/jpeg", quality: 0.62 },
        ];

  let curW = target.width;
  let curH = target.height;
  for (let pass = 0; pass < 3; pass++) {
    for (const candidate of candidates) {
      try {
        const blob = await renderToBlob(bitmap, curW, curH, candidate.type, candidate.quality);
        if (blob.size <= IMAGE_MAX_BYTES && MODEL_IMAGE_TYPES.has(blob.type)) {
          return { blob, width: curW, height: curH };
        }
      } catch {
        // Try next codec if OffscreenCanvas doesn't support this MIME type
      }
    }
    curW = Math.max(256, Math.round(curW * 0.75));
    curH = Math.max(256, Math.round(curH * 0.75));
  }
  return null;
}

self.onmessage = async (event: MessageEvent<ImageWorkerRequest>) => {
  const { id, blob, mimeType, animated } = event.data;
  try {
    if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") {
      const response: ImageWorkerResponse = {
        id,
        ok: false,
        error: "unreadable",
        detail: "OffscreenCanvas unavailable in worker",
      };
      self.postMessage(response);
      return;
    }

    const bitmap = await createImageBitmap(blob);
    try {
      const origW = bitmap.width;
      const origH = bitmap.height;
      const thumb = await buildThumbnail(bitmap);

      if (animated) {
        const buf = await blob.arrayBuffer();
        const response: ImageWorkerResponse = {
          id,
          ok: true,
          bytes: buf,
          mimeType: "image/gif",
          thumb,
          width: origW,
          height: origH,
          scaled: null,
          animated: true,
        };
        self.postMessage(response, [buf]);
        return;
      }

      const supported = MODEL_IMAGE_TYPES.has(mimeType);
      const fitsDimensions = origW <= IMAGE_MAX_SIDE && origH <= IMAGE_MAX_SIDE;
      const fitsBytes = blob.size <= IMAGE_MAX_BYTES;

      if (supported && fitsDimensions && fitsBytes) {
        const buf = await blob.arrayBuffer();
        const response: ImageWorkerResponse = {
          id,
          ok: true,
          bytes: buf,
          mimeType,
          thumb,
          width: origW,
          height: origH,
          scaled: null,
          animated: false,
        };
        self.postMessage(response, [buf]);
        return;
      }

      const fitted = await transcodeAndFit(bitmap, mimeType);
      if (!fitted) {
        const response: ImageWorkerResponse = {
          id,
          ok: false,
          error: "too-large",
          detail: `Unable to compress image (${origW}x${origH}, ${blob.size} bytes) under limit`,
        };
        self.postMessage(response);
        return;
      }
      const outBuf = await fitted.blob.arrayBuffer();
      const response: ImageWorkerResponse = {
        id,
        ok: true,
        bytes: outBuf,
        mimeType: fitted.blob.type || "image/jpeg",
        thumb,
        width: origW,
        height: origH,
        scaled:
          fitted.width !== origW || fitted.height !== origH || fitted.blob.type !== mimeType
            ? { width: fitted.width, height: fitted.height }
            : null,
        animated: false,
      };
      self.postMessage(response, [outBuf]);
    } finally {
      bitmap.close();
    }
  } catch (err) {
    const response: ImageWorkerResponse = {
      id,
      ok: false,
      error: "unreadable",
      detail: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(response);
  }
};
