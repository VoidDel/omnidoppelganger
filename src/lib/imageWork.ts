import type { ImageWorkerRequest, ImageWorkerResponse } from "./imageWorker";
import type { Image } from "./types";

export const IMAGE_MAX_SIDE = 2000;
export const IMAGE_MAX_BYTES = 3_700_000;
export const IMAGE_RAW_MAX_BYTES = 20 * 1024 * 1024;
export const MODEL_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export interface PreparedImage {
  /** Model-ready `{ media_type, data }` (original when valid & within limits, else auto-scaled/transcoded). */
  image: Image;
  /** Crisp 2× WebP thumbnail data URL for composer previews (or null to fall back to `imageSource(image)`). */
  thumb: string | null;
  width: number | null;
  height: number | null;
  bytes: number;
  scaled: { width: number; height: number } | null;
  /** Multi-frame animated GIF kept intact without flattening. */
  animated: boolean;
}

/** Map a MIME type to a clean file extension for staged paste files. */
export function imageExtensionOf(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    case "image/bmp":
      return "bmp";
    case "image/avif":
      return "avif";
    case "image/tiff":
      return "tiff";
    case "image/heic":
      return "heic";
    default:
      return "png";
  }
}

/** Detect multi-frame animated GIFs (`GIF87a` / `GIF89a`) directly from raw bytes without flattening. */
export function isAnimatedGif(bytes: Uint8Array): boolean {
  if (bytes.length < 14) return false;
  const sig = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
  if (sig !== "GIF87a" && sig !== "GIF89a") return false;
  let pos = 13;
  const packed = bytes[10];
  if ((packed & 0x80) !== 0) {
    pos += 3 * (1 << ((packed & 0x07) + 1));
  }
  let frames = 0;
  while (pos < bytes.length) {
    const block = bytes[pos];
    if (block === 0x3b) break; // trailer
    if (block === 0x2c) {
      frames++;
      if (frames >= 2) return true;
      if (pos + 10 > bytes.length) break;
      const lctPacked = bytes[pos + 9];
      pos += 10;
      if ((lctPacked & 0x80) !== 0) {
        pos += 3 * (1 << ((lctPacked & 0x07) + 1));
      }
      if (pos >= bytes.length) break;
      pos += 1; // LZW min code size
      while (pos < bytes.length) {
        const subLen = bytes[pos++];
        if (subLen === 0) break;
        pos += subLen;
      }
    } else if (block === 0x21) {
      if (pos + 2 > bytes.length) break;
      pos += 2;
      while (pos < bytes.length) {
        const subLen = bytes[pos++];
        if (subLen === 0) break;
        pos += subLen;
      }
    } else {
      break;
    }
  }
  return false;
}

/** Sniff PNG / JPEG / GIF / WebP MIME type from file header magic bytes. */
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

interface PendingJob {
  resolve: (res: ImageWorkerResponse) => void;
  reject: (err: Error) => void;
}

let sharedWorker: Worker | null = null;
let workerDisabled = false;
let nextJobId = 1;
const pendingJobs = new Map<number, PendingJob>();

function getWorker(): Worker | null {
  if (workerDisabled || typeof Worker !== "function" || typeof OffscreenCanvas !== "function") {
    return null;
  }
  if (sharedWorker) return sharedWorker;
  try {
    const instance = new Worker(new URL("./imageWorker.ts", import.meta.url), { type: "module" });
    instance.onmessage = (event: MessageEvent<ImageWorkerResponse>) => {
      const msg = event.data;
      if (!msg || typeof msg.id !== "number") return;
      const job = pendingJobs.get(msg.id);
      if (!job) return;
      pendingJobs.delete(msg.id);
      job.resolve(msg);
    };
    instance.onerror = () => {
      workerDisabled = true;
      sharedWorker = null;
      const inFlight = [...pendingJobs.values()];
      pendingJobs.clear();
      for (const job of inFlight) job.reject(new Error("worker error"));
      try {
        instance.terminate();
      } catch {
        // ignore terminate error
      }
    };
    sharedWorker = instance;
    return instance;
  } catch {
    workerDisabled = true;
    return null;
  }
}

function runInWorker(req: Omit<ImageWorkerRequest, "id">): Promise<ImageWorkerResponse | null> {
  const worker = getWorker();
  if (!worker) return Promise.resolve(null);
  const id = nextJobId++;
  return new Promise((resolve) => {
    pendingJobs.set(id, {
      resolve,
      reject: () => resolve(null),
    });
    try {
      worker.postMessage({ id, ...req } satisfies ImageWorkerRequest);
    } catch {
      pendingJobs.delete(id);
      workerDisabled = true;
      resolve(null);
    }
  });
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
    reader.readAsArrayBuffer(blob);
  });
}

/**
 * Prepare an image for attaching:
 * 1. Detects multi-frame animated GIFs and preserves them unflattened (`animated: true`).
 * 2. Offloads auto-scaling (≤ 2000px, ≤ 3.7 MB), format conversion (BMP/AVIF/TIFF/HEIC → WebP/JPEG),
 *    and crisp 2× WebP thumbnail generation (448px) to a dedicated Web Worker when available.
 * 3. Falls back cleanly to raw validation in headless/test environments without `OffscreenCanvas`.
 */
export async function prepareImage(blob: Blob, explicitMime?: string): Promise<PreparedImage> {
  const rawBytes = await readBlobBytes(blob);
  if (rawBytes.byteLength > IMAGE_RAW_MAX_BYTES) {
    throw new Error("image_too_large");
  }
  const sniffed = sniffImageMime(rawBytes);
  const mimeType = (sniffed || explicitMime || blob.type || "image/png").toLowerCase();
  const animated = mimeType === "image/gif" && isAnimatedGif(rawBytes);

  const workerResult = await runInWorker({ blob, mimeType, animated });
  if (workerResult?.ok) {
    const outBytes = new Uint8Array(workerResult.bytes);
    return {
      image: { media_type: workerResult.mimeType, data: bytesToBase64(outBytes) },
      thumb: workerResult.thumb,
      width: workerResult.width,
      height: workerResult.height,
      bytes: outBytes.byteLength,
      scaled: workerResult.scaled,
      animated: workerResult.animated,
    };
  }
  if (workerResult && !workerResult.ok && workerResult.error === "too-large") {
    throw new Error("image_too_large");
  }

  // Fallback path (e.g. test DOM or environment without OffscreenCanvas / Worker):
  // animated GIFs are preserved as-is; valid small model images pass through untouched.
  if (animated) {
    return {
      image: { media_type: "image/gif", data: bytesToBase64(rawBytes) },
      thumb: null,
      width: null,
      height: null,
      bytes: rawBytes.byteLength,
      scaled: null,
      animated: true,
    };
  }
  if (!MODEL_IMAGE_TYPES.has(mimeType)) {
    throw new Error("unsupported_type");
  }
  if (rawBytes.byteLength > IMAGE_MAX_BYTES) {
    throw new Error("image_too_large");
  }
  return {
    image: { media_type: mimeType, data: bytesToBase64(rawBytes) },
    thumb: null,
    width: null,
    height: null,
    bytes: rawBytes.byteLength,
    scaled: null,
    animated: false,
  };
}

/** Run the same auto-scale + 2× WebP thumbnail pipeline on an already-read `{ media_type, data }` image from disk. */
export async function prepareImageFromBase64(
  image: Image,
  hints?: { animated?: boolean },
): Promise<PreparedImage> {
  const bytes = base64ToBytes(image.data);
  const animated = hints?.animated === true || (image.media_type === "image/gif" && isAnimatedGif(bytes));
  if (animated) {
    // Still build a 2× thumbnail in worker if available, without flattening the GIF bytes
    const blob = new Blob([bytes], { type: "image/gif" });
    const workerResult = await runInWorker({ blob, mimeType: "image/gif", animated: true });
    return {
      image: { media_type: "image/gif", data: image.data },
      thumb: workerResult?.ok ? workerResult.thumb : null,
      width: workerResult?.ok ? workerResult.width : null,
      height: workerResult?.ok ? workerResult.height : null,
      bytes: bytes.byteLength,
      scaled: null,
      animated: true,
    };
  }
  const blob = new Blob([bytes], { type: image.media_type });
  return prepareImage(blob, image.media_type);
}
