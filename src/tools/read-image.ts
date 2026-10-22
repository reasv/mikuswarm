import { readFile, stat, unlink } from "node:fs/promises";
import sharp from "sharp";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import { resolveWorkspacePath, workspaceRelative } from "./workspace.js";
import {
  RASTER_MAX_INPUT_PIXELS,
  SVG_MAX_INPUT_PIXELS,
  computeTargetDimensions,
  conditionImageBufferForInference,
  containsEmbeddedRasterDataUri,
  type ImageProcessingOptions,
} from "../media/index.js";
import {
  describeContent,
  mimeFromExtensionHint,
  requireMediaHead,
  sniffImageMime,
  sniffMedia,
} from "../media/sniff.js";
import type { FetchClient } from "../enrichment/fetch-client.js";
import { cloudflareChallengeMessage, isCloudflareChallenge } from "../net/cloudflare.js";

export interface ReadImageToolContext {
  workspaceRoot: string;
  /** Max bytes for the image payload sent to the model, measured as the base64-encoded size. */
  maxImageBytes: number;
  /**
   * Shared inference-image conditioning options (`media.image`, via
   * `buildInferenceImageOptions`). A raster over the pixel budget is resized and
   * re-encoded through the same pipeline as trigger attachments; one within it
   * ships as-is.
   */
  inferenceImageOptions: ImageProcessingOptions;
  /**
   * Fetches `http(s)` URLs (egress guard, proxy, per-host limiter). Absent ⇒
   * the tool accepts workspace paths only and says so when given a URL.
   */
  fetchClient?: FetchClient;
  /**
   * Ceiling on the SOURCE image (file or download) before conditioning, in raw
   * bytes. Larger images are downscaled/re-encoded to fit `maxImageBytes`, so
   * this only bounds memory and transfer. Default {@link READ_IMAGE_MAX_SOURCE_BYTES}.
   */
  maxSourceBytes?: number;
}

/** Default {@link ReadImageToolContext.maxSourceBytes}: 50 MiB. */
export const READ_IMAGE_MAX_SOURCE_BYTES = 50 * 1024 * 1024;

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
async function rasterizeSvgToPng(buffer: Buffer, maxBase64Bytes: number, relPath: string): Promise<Buffer> {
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
async function conditionRaster(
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

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Fetch an image URL into memory: aborts early on non-image content, bounded by `maxSourceBytes`. */
async function fetchImageUrl(
  fetchClient: FetchClient,
  url: string,
  maxSourceBytes: number,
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
      throw new Error(`Image at ${url} is larger than ${mb(maxSourceBytes)}; read_image will not download it.`);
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

export function createReadImageTool(context: ReadImageToolContext): AgentTool {
  const maxSourceBytes = context.maxSourceBytes ?? READ_IMAGE_MAX_SOURCE_BYTES;
  return {
    name: "read_image",
    label: "Read image",
    description:
      "Look at an image yourself: attach it directly to your context. `path` is a workspace file " +
      (context.fetchClient ? "or an http(s) image URL " : "") +
      "(PNG, JPEG, GIF, WebP, BMP, TIFF, AVIF or SVG; the format is detected from the content, so names without an extension are fine). " +
      "Use this instead of `media` when you want to see the image rather than get a textual caption. " +
      "Images already attached to the current user message are visible without calling any tool. " +
      "Large images are downscaled and re-compressed to fit the model's image-size limit.",
    parameters: Type.Object({
      path: Type.String({
        description: context.fetchClient ? "Workspace path or http(s) URL of the image." : "Workspace path of the image.",
      }),
    }),
    execute: async (_toolCallId, params) => {
      const args = params as { path: string };
      const source = args.path.trim();
      const maxBytes = context.maxImageBytes;

      let raw: Buffer;
      let label: string;
      let contentType: string | undefined;
      let sizeBytes: number;
      let detailsPath: string;
      if (isHttpUrl(source)) {
        if (!context.fetchClient) {
          throw new Error("read_image reads workspace files only here; save the image to the workspace first, then pass its path.");
        }
        ({ raw, contentType } = await fetchImageUrl(context.fetchClient, source, maxSourceBytes));
        label = source;
        detailsPath = source;
        sizeBytes = raw.byteLength;
      } else {
        const absolute = resolveWorkspacePath(context.workspaceRoot, source);
        const relPath = workspaceRelative(context.workspaceRoot, absolute);
        const info = await stat(absolute);
        if (!info.isFile()) {
          throw new Error(`Not a regular file: ${relPath}`);
        }
        if (info.size > maxSourceBytes) {
          throw new Error(`Image file ${relPath} is ${mb(info.size)}, over the ${mb(maxSourceBytes)} read_image source limit.`);
        }
        raw = await readFile(absolute);
        // Re-check after readFile: defends against the TOCTOU window between
        // stat() and readFile() where a controlled writer could grow the file.
        // Everything downstream (decode, SVG rasterize) is sized off this buffer.
        if (raw.byteLength > maxSourceBytes) {
          throw new Error(`Image file ${relPath} is ${mb(raw.byteLength)}, over the ${mb(maxSourceBytes)} read_image source limit.`);
        }
        label = relPath;
        detailsPath = relPath;
        sizeBytes = info.size;
      }

      // The format comes from the bytes, never the name: CDN URLs and the files
      // saved from them often have no extension, a size suffix after it
      // (`photo.jpg:orig`) or one that lies. Providers reject an image whose body
      // doesn't match its declared MIME, so the sniffed type is also what we send.
      const sniffedMimeType = sniffImageMime(raw);
      if (sniffedMimeType === null) {
        const other = sniffMedia(raw);
        if (other) {
          throw new Error(`${label} is ${other.kind === "audio" ? "an" : "a"} ${other.kind} file (${other.mimeType}), not an image. Use the \`media\` tool for video and audio.`);
        }
        const hinted = mimeFromExtensionHint(source);
        throw new Error(
          `${label} is not an image: its content is ${describeContent(raw, contentType)}` +
            (hinted?.startsWith("image/") ? ` (the name suggests ${hinted}, but the bytes are not an image)` : "") +
            ". read_image accepts PNG, JPEG, GIF, WebP, BMP, TIFF, AVIF and SVG content.",
        );
      }

      let data: string;
      let mimeType: string;
      if (sniffedMimeType === "image/svg+xml") {
        const png = await rasterizeSvgToPng(raw, maxBytes, label);
        data = png.toString("base64");
        mimeType = "image/png";
      } else {
        const conditioned = await conditionRaster(raw, sniffedMimeType, maxBytes, context.inferenceImageOptions, label);
        data = conditioned.data.toString("base64");
        mimeType = conditioned.mimeType;
      }

      return {
        content: [
          { type: "text", text: `Read image file [${mimeType}]` },
          { type: "image", data, mimeType },
        ],
        details: { path: detailsPath, mimeType, sizeBytes },
      };
    },
  };
}
