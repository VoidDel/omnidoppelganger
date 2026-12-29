import { describe, expect, it } from "vitest";
import { bytesToBase64, imageExtensionOf, isAnimatedGif, prepareImage, sniffImageMime } from "./imageWork";
import { pastedClipboardImages } from "./paste";

const STATIC_GIF = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x00, 0, 0, // GIF89a + LSD
  0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00, 2, 1, 0x44, 0x00, // frame 1
  0x3b, // trailer
]);

const ANIMATED_GIF = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x00, 0, 0, // GIF89a + LSD
  0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00, 2, 1, 0x44, 0x00, // frame 1
  0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00, 2, 1, 0x44, 0x00, // frame 2
  0x3b, // trailer
]);

const MINI_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

describe("imageWork & spreadsheet paste guard", () => {
  it("distinguishes single-frame and multi-frame animated GIFs and sniffs image magic bytes", () => {
    expect(isAnimatedGif(STATIC_GIF)).toBe(false);
    expect(isAnimatedGif(ANIMATED_GIF)).toBe(true);
    expect(isAnimatedGif(MINI_PNG)).toBe(false);

    expect(sniffImageMime(MINI_PNG)).toBe("image/png");
    expect(sniffImageMime(ANIMATED_GIF)).toBe("image/gif");
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe(
      "image/webp",
    );
    expect(imageExtensionOf("image/jpeg")).toBe("jpg");
    expect(imageExtensionOf("image/gif")).toBe("gif");
  });

  it("preserves animated GIF bytes unflattened and passes valid PNG through", async () => {
    const gifRes = await prepareImage(new Blob([ANIMATED_GIF], { type: "image/gif" }), "image/gif");
    expect(gifRes.animated).toBe(true);
    expect(gifRes.image.media_type).toBe("image/gif");
    expect(gifRes.image.data).toBe(bytesToBase64(ANIMATED_GIF));
    expect(gifRes.scaled).toBeNull();

    const pngRes = await prepareImage(new Blob([MINI_PNG], { type: "image/png" }), "image/png");
    expect(pngRes.animated).toBe(false);
    expect(pngRes.image.media_type).toBe("image/png");
    expect(pngRes.image.data).toBe(bytesToBase64(MINI_PNG));
  });

  it("ignores accompanying clipboard screenshot when tabular or multi-line text is pasted", () => {
    const shot = new File([MINI_PNG], "table.png", { type: "image/png" });
    const item = { kind: "file", type: "image/png", getAsFile: () => shot };

    // Excel / Sheets copy includes tab-separated text AND a rendered PNG screenshot -> prefer text!
    expect(
      pastedClipboardImages({
        items: [item],
        getData: (type) => (type === "text/plain" ? "Name\tScore\nAlice\t98" : ""),
      }),
    ).toEqual([]);

    // Plain screenshot copy (no text/plain) -> keep the image!
    expect(
      pastedClipboardImages({
        items: [item],
        getData: () => "",
      }),
    ).toEqual([shot]);
  });
});
