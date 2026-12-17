import fs from "node:fs/promises";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import { buildProxyDispatcher } from "../../enrichment/fetch-client.js";
import { guardedFetch } from "../ssrf.js";
import { parseRetryAfterMs } from "../../agent/scheduler.js";
import {
  runFetchWithFallback,
  type FetchChainMember,
  type ModelChainEntry,
} from "../../agent/model-fallback.js";
import { computeUsageCost } from "../../agent/usage.js";
import {
  DEFAULT_TIMEOUT_MS,
  MAX_IMAGE_FETCH_BYTES,
  STANDARD_ASPECT_RATIOS,
  abortError,
  composeAbortSignal,
  conditionInlinePreview,
  costRatesOf,
  errMessage,
  loadReferenceImages,
  normalizeSubdir,
  readJsonCapped,
  safeReadText,
  saveGeneratedImage,
  textError,
  type ImageGenCommonContext,
  type LoadedReferenceImage,
  type StandardAspectRatio,
  type ToolTextResult,
} from "./shared.js";

const IMAGE_SIZES = ["1K", "2K", "4K"] as const;
type OpenRouterImageSize = (typeof IMAGE_SIZES)[number];

export interface OpenRouterImageToolConfig {
  toolName: string;
  label?: string;
  description?: string;
  chains: Record<string, ModelChainEntry[]>;
  defaultAlias: string;
  timeoutMs?: number;
  outputSubdir?: string;
  maxInputImages?: number;
  openrouterMode?: "images" | "chat";
}

interface OpenRouterImagesResponse {
  data?: Array<{
    b64_json?: string;
    url?: string;
    media_type?: string;
    revised_prompt?: string;
  }>;
  usage?: {
    cost?: number;
    input_tokens?: number;
    output_tokens?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
  };
}

interface OpenRouterChatResponse {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string; image_url?: { url?: string } }>;
      images?: Array<{ type?: string; image_url?: { url?: string } }>;
    };
  }>;
  usage?: {
    cost?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
  };
}

interface OpenRouterImageParams {
  prompt?: string;
  images?: string[];
  aspect_ratio?: StandardAspectRatio;
  image_size?: OpenRouterImageSize;
  model?: string;
  filename?: string;
}

export function createOpenRouterImageTool(
  context: ImageGenCommonContext,
  cfg: OpenRouterImageToolConfig,
): AgentTool {
  const aliases = Object.keys(cfg.chains);
  if (aliases.length === 0 || !cfg.chains[cfg.defaultAlias]?.length) {
    throw new Error(`${cfg.toolName}: default model chain "${cfg.defaultAlias}" is missing.`);
  }
  const maxInputImages = Math.max(1, Math.min(20, cfg.maxInputImages ?? 10));
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const outputSubdir = normalizeSubdir(cfg.outputSubdir);
  const mode = cfg.openrouterMode ?? "images";
  const dispatcher = buildProxyDispatcher(context.httpProxyUrl);
  const admissionMaxWaitMs = context.maxWaitMs ?? DEFAULT_TIMEOUT_MS;

  const parameters = Type.Object(
    {
      prompt: Type.String({
        minLength: 1,
        description:
          "Natural-language description of what to generate, or — when 'images' are passed — " +
          "the edit/composition instruction specifying what to change and what to preserve.",
      }),
      images: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), {
          maxItems: maxInputImages,
          description:
            `Optional reference images to guide generation, compose from, or edit (1–${maxInputImages} workspace paths or http(s) URLs). ` +
            "Prefer passing reference images whenever targeting a specific character, outfit, object, or visual look.",
        }),
      ),
      aspect_ratio: Type.Optional(
        Type.Unsafe<StandardAspectRatio>({
          type: "string",
          enum: [...STANDARD_ASPECT_RATIOS],
          description: "Output aspect ratio. Omit for default (1:1 or source framing when editing).",
        }),
      ),
      image_size: Type.Optional(
        Type.Unsafe<OpenRouterImageSize>({
          type: "string",
          enum: [...IMAGE_SIZES],
          description: "Output resolution tier: '1K', '2K', or '4K'.",
        }),
      ),
      filename: Type.Optional(
        Type.String({
          description: "Optional output filename stem (no extension needed).",
        }),
      ),
      ...(aliases.length > 1
        ? {
            model: Type.Optional(
              Type.Unsafe<string>({
                type: "string",
                enum: aliases,
                description: `Model variant to use (default "${cfg.defaultAlias}").`,
              }),
            ),
          }
        : {}),
    },
    { additionalProperties: false },
  );

  return {
    name: cfg.toolName,
    label: cfg.label ?? "Generate / edit image",
    description:
      cfg.description ??
      "Generate or edit an image using a natural-language multimodal image model (OpenRouter). " +
        "Pass 'prompt' to generate from text, or also pass 'images' (workspace paths or URLs) to edit/compose. " +
        "The image is saved to the workspace and returned as an inline preview; call send_message with 'media' to post it.",
    parameters,
    execute: async (toolCallId, rawParams, agentSignal) => {
      const params = rawParams as OpenRouterImageParams;
      const prompt = params.prompt?.trim();
      if (!prompt) return textError(`${cfg.toolName} requires a non-empty 'prompt'.`);

      const alias = params.model && cfg.chains[params.model] ? params.model : cfg.defaultAlias;
      const chain = cfg.chains[alias]!;
      const tierLabel = chain[0]!.logicalId;

      let releaseReservation: (() => void) | undefined;
      if (context.checkUserLimit) {
        const verdict = context.checkUserLimit(cfg.toolName, tierLabel);
        if (!verdict.allowed) return textError(verdict.message);
        releaseReservation = verdict.release;
      }

      try {
      if (context.checkBudget) {
        const available = chain.some((m) => !context.checkBudget!(m.logicalId));
        if (!available) {
          const msg = context.checkBudget(chain[0]!.logicalId);
          if (msg) return textError(msg);
        }
      }

      let refs: LoadedReferenceImage[] = [];
      if (params.images && params.images.length > 0) {
        try {
          refs = await loadReferenceImages(params.images, context, dispatcher);
        } catch (error) {
          return textError(`Failed to load reference image: ${errMessage(error)}`);
        }
      }

      const admit = composeAbortSignal(admissionMaxWaitMs, agentSignal);
      let billed: FetchChainMember | undefined;
      let lastHttpError: { member: string; result: ToolTextResult } | undefined;
      let extracted: {
        buffer: Buffer;
        mimeType: string;
        caption?: string;
        reportedCost?: number;
        inputTokens?: number;
        outputTokens?: number;
      };

      try {
        extracted = await runFetchWithFallback(
          chain,
          {
            consumer: `${cfg.toolName}:${alias}`,
            priority: "interactive",
            scheduler: context.scheduler,
            isModelAvailable: context.isModelAvailable,
            probeBackoffMaxMs: (c) => c.llm_probe_backoff_max_ms,
            signal: admit.signal,
            ...(context.logger ? { logger: context.logger } : {}),
            ...(context.agentSessionId ? { sessionId: context.agentSessionId } : {}),
          },
          async (member) => {
            billed = member;
            const endpointBase = member.config.endpoint.replace(/\/+$/, "");
            const url =
              mode === "chat"
                ? `${endpointBase}/chat/completions`
                : `${endpointBase}/images`;
            const body =
              mode === "chat"
                ? buildOpenRouterChatBody({
                    model: member.config.id,
                    prompt,
                    refs,
                    aspectRatio: params.aspect_ratio,
                    imageSize: params.image_size,
                  })
                : buildOpenRouterImagesBody({
                    model: member.config.id,
                    prompt,
                    refs,
                    aspectRatio: params.aspect_ratio,
                    imageSize: params.image_size,
                  });

            const res = await postOpenRouter({
              url,
              apiKey: member.config.api_key,
              body,
              dispatcher,
              timeoutMs,
              signal: admit.signal,
            });
            if ("httpError" in res) {
              lastHttpError = { member: member.logicalId, result: res.httpError };
              const kind =
                res.status === 400 || res.status === 413 || res.status === 422
                  ? "content"
                  : "environmental";
              return {
                ok: false,
                kind,
                status: res.status,
                retryAfterMs: res.retryAfterMs,
                error: new Error(`openrouter image HTTP ${res.status}`),
              };
            }

            const parsed =
              mode === "chat"
                ? await extractFromChatResponse(res.json as OpenRouterChatResponse, context)
                : await extractFromImagesResponse(res.json as OpenRouterImagesResponse, context);
            if (!parsed || "noImage" in parsed) {
              const note = parsed && "caption" in parsed && parsed.caption
                ? ` Model said: ${parsed.caption.slice(0, 300)}`
                : "";
              return {
                ok: false,
                kind: "content",
                error: new Error(`OpenRouter returned no image payload.${note}`),
              };
            }
            return { ok: true, value: parsed };
          },
        );
      } catch (error) {
        if (lastHttpError) {
          return textError(
            `${cfg.toolName} failed (model ${tierLabel}, member ${lastHttpError.member}): ${lastHttpError.result.details.error}`,
          );
        }
        return textError(`${cfg.toolName} request failed (model ${tierLabel}): ${errMessage(error)}`);
      } finally {
        admit.cleanup();
      }

      let saved: { relPath: string; mimeType: string; ext: string };
      try {
        saved = await saveGeneratedImage({
          workspaceRoot: context.workspaceRoot,
          outputSubdir,
          filenameHint: params.filename,
          rawBuffer: extracted.buffer,
          declaredMimeType: extracted.mimeType,
        });
      } catch (error) {
        return textError(`Generated the image but failed to save it: ${errMessage(error)}`);
      }

      if (context.recordToolUsage && billed) {
        const usage = {
          input: extracted.inputTokens ?? 0,
          output: extracted.outputTokens ?? 0,
          cacheRead: 0,
          cacheWrite: 0,
          images: 1,
        };
        const cost =
          typeof extracted.reportedCost === "number" &&
          Number.isFinite(extracted.reportedCost) &&
          extracted.reportedCost >= 0
            ? extracted.reportedCost
            : computeUsageCost(costRatesOf(billed.config), usage).total;
        try {
          context.recordToolUsage({
            agentSessionId: context.agentSessionId ?? null,
            toolName: cfg.toolName,
            toolCallId: toolCallId ?? null,
            modelId: billed.config.id,
            logicalModelId: billed.logicalId,
            provider: billed.config.provider ?? "openrouter",
            usage,
            cost,
            ref: saved.relPath,
          });
        } catch {
          /* ledger observability must never fail the tool */
        }
      }

      const { inline, inlineError } = await conditionInlinePreview(extracted.buffer, context);
      const isEdit = refs.length > 0;
      const lines = [
        `## Image ${isEdit ? "edit" : "generation"} (${cfg.toolName})`,
        "",
        `Saved to \`${saved.relPath}\` using \`${billed?.config.id ?? tierLabel}\`.`,
        ...(params.aspect_ratio ? [`- aspect ratio: ${params.aspect_ratio}`] : []),
        ...(params.image_size ? [`- resolution: ${params.image_size}`] : []),
        ...(isEdit ? [`- edited from ${refs.length} reference image(s)`] : []),
        ...(inlineError ? [`- (inline preview unavailable: ${inlineError})`] : []),
        ...(extracted.caption ? ["", `Model note: ${extracted.caption.slice(0, 500)}`] : []),
        "",
        `To post this image to the chat, call \`send_message\` with \`media: "${saved.relPath}"\`.`,
      ];

      return {
        content: [
          { type: "text" as const, text: lines.join("\n") },
          ...(inline
            ? [{ type: "image" as const, data: inline.buffer.toString("base64"), mimeType: inline.mimeType }]
            : []),
        ],
        details: {
          path: saved.relPath,
          model: billed?.config.id ?? tierLabel,
          modelAlias: alias,
          isEdit,
          mimeType: saved.mimeType,
          aspectRatio: params.aspect_ratio ?? null,
          imageSize: params.image_size ?? null,
          referenceImages: refs.length,
        },
      };
      } finally {
        releaseReservation?.();
      }
    },
  };
}

export function buildOpenRouterImagesBody(input: {
  model: string;
  prompt: string;
  refs: LoadedReferenceImage[];
  aspectRatio?: StandardAspectRatio;
  imageSize?: OpenRouterImageSize;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: input.model,
    prompt: input.prompt,
    response_format: "b64_json",
  };
  if (input.aspectRatio) body.aspect_ratio = input.aspectRatio;
  if (input.imageSize) body.resolution = input.imageSize;
  if (input.refs.length > 0) {
    body.input_references = input.refs.map((ref) => ({
      type: "image_url",
      image_url: { url: `data:${ref.mimeType};base64,${ref.data}` },
    }));
  }
  return body;
}

export function buildOpenRouterChatBody(input: {
  model: string;
  prompt: string;
  refs: LoadedReferenceImage[];
  aspectRatio?: StandardAspectRatio;
  imageSize?: OpenRouterImageSize;
}): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = input.refs.map((ref) => ({
    type: "image_url",
    image_url: { url: `data:${ref.mimeType};base64,${ref.data}` },
  }));
  content.push({ type: "text", text: input.prompt });

  const imageConfig: Record<string, string> = {};
  if (input.aspectRatio) imageConfig.aspect_ratio = input.aspectRatio;
  if (input.imageSize) imageConfig.image_size = input.imageSize;

  return {
    model: input.model,
    modalities: ["image", "text"],
    messages: [{ role: "user", content }],
    ...(Object.keys(imageConfig).length > 0 ? { image_config: imageConfig } : {}),
  };
}

async function postOpenRouter(input: {
  url: string;
  apiKey: string;
  body: Record<string, unknown>;
  dispatcher: ReturnType<typeof buildProxyDispatcher>;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<
  | { json: unknown }
  | { httpError: ToolTextResult; status: number; retryAfterMs?: number }
> {
  const composed = composeAbortSignal(input.timeoutMs, input.signal);
  try {
    const response = await guardedFetch(input.url, {
      method: "POST",
      signal: composed.signal,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": "MikuAgent/0.1 (mikuswarm openrouter-images)",
        ...(input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {}),
      },
      body: JSON.stringify(input.body),
      dispatcher: input.dispatcher,
    });
    if (!response.ok) {
      const snippet = await safeReadText(response);
      return {
        httpError: textError(`HTTP ${response.status}${snippet ? ` (${snippet})` : ""}.`),
        status: response.status,
        retryAfterMs: parseRetryAfterMs(response.headers),
      };
    }
    const json = await readJsonCapped(response, composed.controller);
    return { json };
  } catch (error) {
    if ((error as { name?: string })?.name === "AbortError") {
      if (input.signal?.aborted) throw abortError();
      throw new Error(`timed out after ${input.timeoutMs}ms`);
    }
    throw error;
  } finally {
    composed.cleanup();
  }
}

async function extractFromImagesResponse(
  payload: OpenRouterImagesResponse,
  context: Pick<ImageGenCommonContext, "fetchClient" | "downloadSizeLimit">,
) {
  const first = payload?.data?.[0];
  if (!first) return undefined;
  let buffer: Buffer | undefined;
  let mimeType = first.media_type ?? "image/png";

  if (first.b64_json) {
    const parsed = parseDataUriOrBase64(first.b64_json, mimeType);
    buffer = parsed.buffer;
    mimeType = parsed.mimeType;
  } else if (first.url) {
    const fetched = await downloadUrlOrDataUri(first.url, context);
    buffer = fetched.buffer;
    mimeType = first.media_type ?? fetched.mimeType;
  }
  if (!buffer || buffer.byteLength === 0) return undefined;

  return {
    buffer,
    mimeType,
    caption: first.revised_prompt,
    reportedCost: payload.usage?.cost,
    inputTokens: payload.usage?.input_tokens ?? payload.usage?.prompt_tokens ?? 0,
    outputTokens: payload.usage?.output_tokens ?? payload.usage?.completion_tokens ?? 0,
  };
}

async function extractFromChatResponse(
  payload: OpenRouterChatResponse,
  context: Pick<ImageGenCommonContext, "fetchClient" | "downloadSizeLimit">,
) {
  const msg = payload?.choices?.[0]?.message;
  if (!msg) return undefined;
  let url: string | undefined;
  let caption: string | undefined;

  if (Array.isArray(msg.images) && msg.images[0]?.image_url?.url) {
    url = msg.images[0].image_url.url;
  }
  if (typeof msg.content === "string") {
    caption = msg.content.trim() || undefined;
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part.image_url?.url && !url) url = part.image_url.url;
      if (part.text && !caption) caption = part.text.trim() || undefined;
    }
  }
  if (!url) return caption ? { noImage: true as const, caption } : undefined;

  const { buffer, mimeType } = await downloadUrlOrDataUri(url, context);
  if (buffer.byteLength === 0) return undefined;

  return {
    buffer,
    mimeType,
    caption,
    reportedCost: payload.usage?.cost,
    inputTokens: payload.usage?.prompt_tokens ?? 0,
    outputTokens: payload.usage?.completion_tokens ?? 0,
  };
}

function parseDataUriOrBase64(raw: string, fallbackMime: string): { buffer: Buffer; mimeType: string } {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(raw.trim());
  if (match) {
    return {
      mimeType: match[1]!.trim(),
      buffer: Buffer.from(match[2]!, "base64"),
    };
  }
  return {
    mimeType: fallbackMime,
    buffer: Buffer.from(raw.trim(), "base64"),
  };
}

async function downloadUrlOrDataUri(
  url: string,
  context: Pick<ImageGenCommonContext, "fetchClient" | "downloadSizeLimit">,
): Promise<{ buffer: Buffer; mimeType: string }> {
  if (url.startsWith("data:")) {
    return parseDataUriOrBase64(url, "image/png");
  }
  const fetched = await context.fetchClient.fetch(url, {
    maxBytes: Math.min(context.downloadSizeLimit, MAX_IMAGE_FETCH_BYTES),
  });
  try {
    if (fetched.statusCode < 200 || fetched.statusCode >= 300) {
      throw new Error(`HTTP ${fetched.statusCode} fetching generated image URL`);
    }
    const buffer = await fs.readFile(fetched.path);
    return { buffer, mimeType: fetched.contentType?.split(";")[0]?.trim() || "image/png" };
  } finally {
    await fs.unlink(fetched.path).catch(() => {});
  }
}
