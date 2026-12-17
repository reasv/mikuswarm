import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Dispatcher } from "undici";
import { resolveWorkspacePath } from "../workspace.js";
import type { FetchClient } from "../../enrichment/fetch-client.js";
import {
  conditionImageBufferForInference,
  type ImageProcessingOptions,
} from "../../media/index.js";
import { sniffImageMime } from "../../media/sniff.js";
import type { ModelChainEntry } from "../../agent/model-fallback.js";
import type { CostRates, RawTokenUsage } from "../../agent/usage.js";
import type { LlmScheduler } from "../../agent/scheduler.js";
import type { Logger } from "../../observability/logger.js";
import type { ImageGenUserLimitGate } from "../../budget/image-gen-user-limits.js";

// ---------------------------------------------------------------------------
// Shared constants & types
// ---------------------------------------------------------------------------

export const DEFAULT_OUTPUT_SUBDIR = "generated-images";
export const DEFAULT_TIMEOUT_MS = 120_000;
export const RESPONSE_MAX_BYTES = 64 * 1024 * 1024;
/** Hard RAM ceiling for downloading a reference/output image URL (prevents 1 GiB downloadSizeLimit OOMs). */
export const MAX_IMAGE_FETCH_BYTES = 25 * 1024 * 1024;
export const REFERENCE_IMAGE_MAX_BYTES = 6 * 1024 * 1024;

export const ZERO_COST_RATES: CostRates = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export const STANDARD_ASPECT_RATIOS = [
  "1:1",
  "2:3",
  "3:2",
  "3:4",
  "4:3",
  "4:5",
  "5:4",
  "9:16",
  "16:9",
  "21:9",
] as const;

export type StandardAspectRatio = (typeof STANDARD_ASPECT_RATIOS)[number];

/** A conditioned reference image (base64 + raw bytes + detected MIME). */
export interface LoadedReferenceImage {
  mimeType: string;
  data: string;
  buffer: Buffer;
  filename: string;
}

/**
 * One auxiliary tool-call usage record (spec AUXILIARY-USAGE-TRACKING §8.2),
 * handed to {@link ImageGenCommonContext.recordToolUsage} for durable ledger
 * insertion.
 */
export interface ToolUsageRecord {
  agentSessionId: string | null;
  toolName: string;
  toolCallId: string | null;
  modelId: string;
  logicalModelId?: string;
  provider: string | null;
  usage: RawTokenUsage;
  cost: number;
  ref?: string | null;
}

/** Common dependencies shared across every image-generation backend tool. */
export interface ImageGenCommonContext {
  workspaceRoot: string;
  fetchClient: FetchClient;
  downloadSizeLimit: number;
  inlineImageMaxBytes: number;
  inferenceImageOptions: ImageProcessingOptions;
  httpProxyUrl?: string;
  logger?: Logger;
  scheduler?: LlmScheduler;
  maxWaitMs?: number;
  agentSessionId?: string | null;
  recordToolUsage?: (record: ToolUsageRecord) => void;
  /** Fleet-wide period budget gate (`[[limits]]`). */
  checkBudget?: (logicalModelId: string) => string | undefined;
  /** Fleet-wide model availability check (`[[limits]]`). */
  isModelAvailable?: (logicalId: string) => boolean;
  /** Per-user imagen budget & tiering gate (`[[image_gen_user_limits]]`). */
  checkUserLimit?: ImageGenUserLimitGate;
  /** Stable per-user identity key for local GPU fair queueing (e.g. `user:<senderId>`). */
  requestUserKey?: string;
}

export function costRatesOf(config: ModelChainEntry["config"]): CostRates {
  return config.cost
    ? {
        input: config.cost.input,
        output: config.cost.output,
        cacheRead: config.cost.cache_read,
        cacheWrite: config.cost.cache_write,
        perImage: config.cost.per_image,
      }
    : ZERO_COST_RATES;
}

export function textError(message: string) {
  return {
    content: [{ type: "text" as const, text: `Error: ${message}` }],
    details: { error: message },
  };
}

export type ToolTextResult = ReturnType<typeof textError>;

export function abortError(): Error {
  const err = new Error("image generation aborted");
  err.name = "AbortError";
  return err;
}

export function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function safeReadText(response: Response): Promise<string> {
  try {
    const ctrl = new AbortController();
    const reader = response.body?.getReader();
    if (!reader) {
      const text = (await response.text()).trim();
      return text ? text.slice(0, 400) : "";
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const cap = 16_384;
    for (;;) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const take = Math.min(value.byteLength, cap - total);
      if (take > 0) {
        chunks.push(value.subarray(0, take));
        total += take;
      }
      if (total >= cap) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    void ctrl;
    const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8").trim();
    return text ? text.slice(0, 400) : "";
  } catch {
    return "";
  }
}

export async function readBytesCapped(
  response: Response,
  controller: AbortController,
  maxBytes: number = RESPONSE_MAX_BYTES,
): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`response too large: declared content-length ${declared} > ${maxBytes} bytes`);
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`response exceeded ${maxBytes} bytes`);
    }
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      controller.abort();
      throw new Error(`response exceeded ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

export async function readJsonCapped(
  response: Response,
  controller: AbortController,
  maxBytes: number = RESPONSE_MAX_BYTES,
): Promise<unknown> {
  const combined = await readBytesCapped(response, controller, maxBytes);
  return JSON.parse(combined.toString("utf8"));
}

// ---------------------------------------------------------------------------
// Reference image loading & conditioning
// ---------------------------------------------------------------------------

export async function loadReferenceImages(
  refs: string[],
  context: Pick<ImageGenCommonContext, "workspaceRoot" | "fetchClient" | "downloadSizeLimit" | "inferenceImageOptions">,
  dispatcher?: Dispatcher,
): Promise<LoadedReferenceImage[]> {
  void dispatcher;
  const maxFetch = Math.min(context.downloadSizeLimit, MAX_IMAGE_FETCH_BYTES);
  const out: LoadedReferenceImage[] = [];
  for (const raw of refs) {
    const ref = raw.trim();
    if (!ref) continue;
    if (/^https?:\/\//i.test(ref)) {
      const fetched = await context.fetchClient.fetch(ref, {
        maxBytes: maxFetch,
      });
      let buffer: Buffer;
      try {
        if (fetched.statusCode < 200 || fetched.statusCode >= 300) {
          throw new Error(`HTTP ${fetched.statusCode} fetching ${ref}`);
        }
        buffer = await fs.readFile(fetched.path);
      } finally {
        await fs.unlink(fetched.path).catch(() => {});
      }
      const mime = sniffImageMime(buffer);
      if (!mime) {
        throw new Error(`reference URL "${ref}" did not return a valid image (PNG/JPEG/WebP/GIF)`);
      }
      const base = path.basename(ref.split("?")[0] ?? "ref") || `ref.${mimeToExtension(mime)}`;
      out.push(await boundReferenceImage(buffer, mime, base, context));
    } else {
      const abs = resolveWorkspacePath(context.workspaceRoot, ref);
      const stat = await fs.stat(abs);
      if (stat.size > maxFetch) {
        throw new Error(`reference file "${ref}" exceeds ${Math.round(maxFetch / (1024 * 1024))} MiB limit`);
      }
      const buffer = await fs.readFile(abs);
      const mime = sniffImageMime(buffer);
      if (!mime) {
        throw new Error(`reference file "${ref}" is not a valid image (PNG/JPEG/WebP/GIF)`);
      }
      out.push(await boundReferenceImage(buffer, mime, path.basename(abs), context));
    }
  }
  if (out.length === 0) {
    throw new Error("no usable reference images were provided");
  }
  return out;
}

async function boundReferenceImage(
  buffer: Buffer,
  mimeType: string,
  filename: string,
  context: Pick<ImageGenCommonContext, "inferenceImageOptions">,
): Promise<LoadedReferenceImage> {
  if (buffer.byteLength <= REFERENCE_IMAGE_MAX_BYTES) {
    return { mimeType, data: buffer.toString("base64"), buffer, filename };
  }
  const conditioned = await conditionImageBufferForInference(buffer, {
    ...context.inferenceImageOptions,
    maxBytes: REFERENCE_IMAGE_MAX_BYTES,
  });
  return {
    mimeType: conditioned.mimeType,
    data: conditioned.buffer.toString("base64"),
    buffer: conditioned.buffer,
    filename,
  };
}

// ---------------------------------------------------------------------------
// Workspace saving, inline preview & MIME helpers
// ---------------------------------------------------------------------------

export function normalizeSubdir(raw: string | undefined): string {
  const trimmed = (raw ?? DEFAULT_OUTPUT_SUBDIR).trim().replace(/^\/+|\/+$/g, "");
  return trimmed || DEFAULT_OUTPUT_SUBDIR;
}

export async function saveGeneratedImage(input: {
  workspaceRoot: string;
  outputSubdir: string;
  filenameHint?: string;
  rawBuffer: Buffer;
  declaredMimeType?: string;
}): Promise<{ relPath: string; mimeType: string; ext: string }> {
  const mimeType = sniffImageMime(input.rawBuffer) ?? input.declaredMimeType ?? "image/png";
  const ext = mimeToExtension(mimeType);
  const outDir = resolveWorkspacePath(input.workspaceRoot, input.outputSubdir);
  await fs.mkdir(outDir, { recursive: true });
  const savedPath = await writeOutputImage(outDir, input.filenameHint, ext, input.rawBuffer);
  return {
    relPath: toWorkspaceRelative(input.workspaceRoot, savedPath),
    mimeType,
    ext,
  };
}

export async function conditionInlinePreview(
  rawBuffer: Buffer,
  context: Pick<ImageGenCommonContext, "inlineImageMaxBytes" | "inferenceImageOptions">,
): Promise<{ inline?: { buffer: Buffer; mimeType: string }; inlineError?: string }> {
  try {
    const rawByteBudget = Math.floor((context.inlineImageMaxBytes * 3) / 4);
    const conditioned = await conditionImageBufferForInference(rawBuffer, {
      ...context.inferenceImageOptions,
      maxBytes: rawByteBudget,
    });
    return { inline: { buffer: conditioned.buffer, mimeType: conditioned.mimeType } };
  } catch (error) {
    return { inlineError: errMessage(error) };
  }
}

export async function writeOutputImage(
  outDir: string,
  hint: string | undefined,
  ext: string,
  data: Buffer,
): Promise<string> {
  const stem = sanitizeFilenameStem(hint) ?? `image-${randomBytes(4).toString("hex")}`;
  for (let attempt = 0; attempt <= 100; attempt += 1) {
    const name = attempt === 0 ? `${stem}.${ext}` : `${stem}-${attempt}.${ext}`;
    const candidate = path.join(outDir, name);
    try {
      const handle = await fs.open(candidate, "wx");
      try {
        await handle.writeFile(data);
      } finally {
        await handle.close();
      }
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") continue;
      throw error;
    }
  }
  const fallback = path.join(outDir, `${stem}-${randomBytes(4).toString("hex")}.${ext}`);
  const handle = await fs.open(fallback, "wx");
  try {
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
  return fallback;
}

export function sanitizeFilenameStem(hint: string | undefined): string | undefined {
  if (!hint) return undefined;
  const base = path.basename(hint.trim()).replace(/\.[a-z0-9]{1,5}$/i, "");
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 64);
  return cleaned || undefined;
}

export function toWorkspaceRelative(workspaceRoot: string, absolutePath: string): string {
  const rel = path.relative(path.resolve(workspaceRoot), path.resolve(absolutePath));
  return `./${rel.split(path.sep).join("/")}`;
}

export function mimeToExtension(mimeType: string): string {
  const lower = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  switch (lower) {
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/png":
    default:
      return "png";
  }
}

export function imageMimeFromContentType(contentType: string | undefined): string | undefined {
  if (!contentType) return undefined;
  const lower = contentType.toLowerCase().split(";")[0]?.trim() ?? "";
  return lower.startsWith("image/") ? lower : undefined;
}

export function imageMimeFromExtension(pathOrUrl: string): string | undefined {
  const clean = pathOrUrl.split("?")[0]?.split("#")[0] ?? "";
  const ext = path.extname(clean).toLowerCase();
  switch (ext) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    default:
      return undefined;
  }
}

/** Compose a per-call timeout AbortController with an optional parent AbortSignal. */
export function composeAbortSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { signal: AbortSignal; controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  const onParent = () => controller.abort();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else parentSignal.addEventListener("abort", onParent, { once: true });
  }
  return {
    signal: controller.signal,
    controller,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener("abort", onParent);
    },
  };
}
