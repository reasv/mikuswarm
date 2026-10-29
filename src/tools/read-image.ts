import { readFile, stat } from "node:fs/promises";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import { resolveWorkspacePath, workspaceRelative } from "./workspace.js";
import type { ImageProcessingOptions } from "../media/index.js";
import { describeContent, mimeFromExtensionHint, sniffImageMime, sniffMedia } from "../media/sniff.js";
import type { FetchClient } from "../enrichment/fetch-client.js";
import { conditionImageForModel, fetchImageUrl, isHttpUrl, mb } from "./image-input.js";

export { base64ByteSize } from "./image-input.js";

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
        ({ raw, contentType } = await fetchImageUrl(context.fetchClient, source, maxSourceBytes, "read_image"));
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

      const conditioned = await conditionImageForModel(raw, sniffedMimeType, maxBytes, context.inferenceImageOptions, label);
      const data = conditioned.data.toString("base64");
      const mimeType = conditioned.mimeType;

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
