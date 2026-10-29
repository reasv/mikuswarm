/**
 * Model-input image conditioning shared by `read_image` and `avatar`
 * (ARCHITECTURE.md §10): SVG rasterization, the inference pixel budget, the
 * base64 per-image byte cap, and bounded image-URL fetching. Extracted from
 * `read-image.ts` so every tool that attaches an image block conditions it the
 * same way.
 */
import { readFile, unlink } from "node:fs/promises";
import sharp from "sharp";
import {
  RASTER_MAX_INPUT_PIXELS,
  SVG_MAX_INPUT_PIXELS,
  computeTargetDimensions,
  conditionImageBufferForInference,
  containsEmbeddedRasterDataUri,
  type ImageProcessingOptions,
} from "../media/index.js";
import { requireMediaHead } from "../media/sniff.js";
import type { FetchClient } from "../enrichment/fetch-client.js";
import { cloudflareChallengeMessage, isCloudflareChallenge } from "../net/cloudflare.js";

/**
 * Cap on bytes we'll string-convert from a buffer for SVG embed scanning.
 * Anything past a few MB is either an SVG bomb itself or carries a giant
 * inline data: blob — either way unfit for rasterization. See
 * `containsEmbeddedRasterDataUri` in `src/media/image.ts` for full rationale.
 */
const SVG_SCAN_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Compute the base64-encoded byte size for a raw byte count. Inline image
 * payloads ship as base64, so the size that actually counts against the
 * model's per-image budget is the encoded size, not the raw size. Formula:
 * `4 * ceil(rawBytes / 3)`.
 */
export function base64ByteSize(rawBytes: number): number {
  return 4 * Math.ceil(rawBytes / 3);
}

/**
 * Formats every vision provider accepts as-is. Anything else that decodes
 * (BMP, TIFF, AVIF, …) is re-encoded before it is attached.
 */
const PASSTHROUGH_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function isPixelLimitError(error: unknown): boolean {
  // sharp throws an Error whose message includes "Input image exceeds pixel limit"
  // when libvips refuses to allocate the requested raster. There is no typed error
  // class for it, so we substring-match.
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes("exceeds pixel limit");
}

/**
 * Rasterize an SVG buffer to PNG, downscaling if needed so the resulting
 * payload (measured as base64-encoded bytes) fits under maxBase64Bytes. Tries
 * decreasing pixel density values until the output fits, then a final
 * hard-cap resize.
 *
 * Refuses outright if the SVG embeds a raster via a `data:image/...` URI:
 * librsvg/Cairo decode embedded rasters against their own dimensions, so
 * `SVG_MAX_INPUT_PIXELS` (which gates the outer canvas) does not bound them.
 * A ~10 KB SVG can otherwise carry a gigapixel raster.
 */
export async function rasterizeSvgToPng(buffer: Buffer, maxBase64Bytes: number, relPath: string): Promise<Buffer> {
  // Gate embedded `<image href="data:image/...">` references up front. We
  // string-convert the buffer (capped) and scan for the data URI pattern; on a
  // hit, refuse rather than letting librsvg materialize the inner raster.
  const scanSlice = buffer.byteLength > SVG_SCAN_MAX_BYTES ? buffer.subarray(0, SVG_SCAN_MAX_BYTES) : buffer;
  if (containsEmbeddedRasterDataUri(scanSlice.toString("utf8"))) {
    throw new Error(
      `Refusing to rasterize SVG ${relPath} containing embedded data: URI raster — strip the inline image and retry.`,
    );
  }
  // Try a sequence of decreasing densities. 144 is a good default for SVGs with CSS units;
  // halving roughly quarters the byte size each step.
  const densities = [144, 96, 72, 48];
  let pixelLimitHit = false;
  for (const density of densities) {
    let png: Buffer;
    try {
      png = await sharp(buffer, { density, limitInputPixels: SVG_MAX_INPUT_PIXELS }).png().toBuffer();
    } catch (error) {
      if (isPixelLimitError(error)) {
        // This density rendered too many pixels. Try the next (smaller) density
        // rather than failing outright — a lower density may still produce a
        // usable raster. Track that we hit the limit so the fallback clamps too.
        pixelLimitHit = true;
        continue;
      }
      // Malformed SVG (or other sharp failure) — surface a clean error rather than
      // leaking sharp's internal libvips message.
      throw new Error(`Failed to rasterize SVG ${relPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (base64ByteSize(png.byteLength) <= maxBase64Bytes) return png;
  }
  // Density chain produced output but none fit. Fall back to a fixed-width resize.
  let png: Buffer;
  try {
    png = await sharp(buffer, { density: 96, limitInputPixels: SVG_MAX_INPUT_PIXELS })
      .resize({ width: 1024, withoutEnlargement: true })
      .png()
      .toBuffer();
  } catch (error) {
    if (isPixelLimitError(error) || pixelLimitHit) {
      throw new Error(
        `SVG ${relPath} is too complex to rasterize (exceeds ${SVG_MAX_INPUT_PIXELS / 1_000_000}MP pixel budget at every density)`,
      );
    }
    throw new Error(`Failed to rasterize SVG ${relPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const finalBase64Size = base64ByteSize(png.byteLength);
  if (finalBase64Size <= maxBase64Bytes) return png;
  throw new Error(
    `Rasterized SVG ${relPath} base64 size ${(finalBase64Size / (1024 * 1024)).toFixed(1)}MB after downscaling exceeds limit ${(maxBase64Bytes / (1024 * 1024)).toFixed(1)}MB`,
  );
}

/**
 * Bring a raster down to the inference pixel budget AND the encoded byte budget.
 * A byte cap alone is not enough: a well-compressed JPEG can be several
 * megapixels in under 1 MB, and some vision servers fail on inputs that large.
 * Conversely a large photo over the byte budget is re-compressed to fit rather
 * than rejected. Images already within both budgets, in a format every provider
 * accepts, are returned untouched (no lossy re-encode of small screenshots).
 */
export async function conditionRaster(
  raw: Buffer,
  mimeType: string,
  maxBase64Bytes: number,
  options: ImageProcessingOptions,
  relPath: string,
): Promise<{ data: Buffer; mimeType: string }> {
  let width: number | undefined;
  let height: number | undefined;
  try {
    const metadata = await sharp(raw, { limitInputPixels: RASTER_MAX_INPUT_PIXELS }).metadata();
    width = metadata.width;
    height = metadata.height;
  } catch (error) {
    throw new Error(`Failed to decode image ${relPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!width || !height) {
    throw new Error(`Could not read image dimensions: ${relPath}`);
  }
  const target = computeTargetDimensions(width, height, options);
  if (
    target.width === width &&
    target.height === height &&
    PASSTHROUGH_MIME_TYPES.has(mimeType) &&
    base64ByteSize(raw.byteLength) <= maxBase64Bytes
  ) {
    return { data: raw, mimeType };
  }
  // `maxBase64Bytes` is an encoded budget; the conditioner targets raw bytes.
  const conditioned = await conditionImageBufferForInference(raw, {
    ...options,
    maxBytes: Math.min(options.maxBytes, Math.floor((maxBase64Bytes * 3) / 4)),
  });
  const encodedSize = base64ByteSize(conditioned.sizeBytes);
  if (encodedSize > maxBase64Bytes) {
    throw new Error(
      `Image ${relPath} base64 size ${(encodedSize / (1024 * 1024)).toFixed(1)}MB after downscaling exceeds limit ${(maxBase64Bytes / (1024 * 1024)).toFixed(1)}MB`,
    );
  }
  return { data: conditioned.buffer, mimeType: conditioned.mimeType };
}

export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

export function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * Fetch an image URL into memory: aborts early on non-image content, bounded by
 * `maxSourceBytes`. `toolName` names the calling tool in the size-limit error.
 */
export async function fetchImageUrl(
  fetchClient: FetchClient,
  url: string,
  maxSourceBytes: number,
  toolName = "read_image",
): Promise<{ raw: Buffer; contentType?: string }> {
  let fetched;
  try {
    fetched = await fetchClient.fetch(url, {
      maxBytes: maxSourceBytes,
      // Decide by the first bytes (then Content-Type), never by the URL's path:
      // a web page behind the URL costs one small read, not a full download.
      inspectHead: requireMediaHead(["image"], "The URL", url),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/exceeded \d+ bytes/.test(msg)) {
      throw new Error(`Image at ${url} is larger than ${mb(maxSourceBytes)}; ${toolName} will not download it.`);
    }
    if (/not an image/.test(msg)) {
      throw new Error(
        `${msg}: ${url}. If this is a page that shows an image, open the page and pass the image's own URL; ` +
          "for video or audio use the `media` tool.",
      );
    }
    throw new Error(`Failed to fetch image ${url}: ${msg}`);
  }
  try {
    const raw = await readFile(fetched.path);
    if (fetched.statusCode < 200 || fetched.statusCode >= 300) {
      const text = raw.subarray(0, 8192).toString("utf8");
      if (isCloudflareChallenge({ status: fetched.statusCode, bodyText: text })) {
        throw new Error(cloudflareChallengeMessage(new URL(url).host, fetched.statusCode, "image fetch"));
      }
      throw new Error(`Failed to fetch image ${url}: HTTP ${fetched.statusCode}`);
    }
    return { raw, contentType: fetched.contentType };
  } finally {
    await unlink(fetched.path).catch(() => {});
  }
}


/**
 * Condition a sniffed image for a model image block: SVG is rasterized to PNG,
 * rasters go through {@link conditionRaster}. `maxBase64Bytes` is the per-image
 * encoded budget (`image_input_bytes`).
 */
export async function conditionImageForModel(
  raw: Buffer,
  sniffedMimeType: string,
  maxBase64Bytes: number,
  options: ImageProcessingOptions,
  label: string,
): Promise<{ data: Buffer; mimeType: string }> {
  if (sniffedMimeType === "image/svg+xml") {
    return { data: await rasterizeSvgToPng(raw, maxBase64Bytes, label), mimeType: "image/png" };
  }
  return conditionRaster(raw, sniffedMimeType, maxBase64Bytes, options, label);
}
