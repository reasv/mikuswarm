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
import { sniffImageMime } from "../../media/sniff.js";
import { extractFirstImageFromZip } from "./zip.js";
import {
  DEFAULT_TIMEOUT_MS,
  abortError,
  composeAbortSignal,
  conditionInlinePreview,
  costRatesOf,
  errMessage,
  loadReferenceImages,
  normalizeSubdir,
  readBytesCapped,
  safeReadText,
  saveGeneratedImage,
  textError,
  type ImageGenCommonContext,
  type ToolTextResult,
} from "./shared.js";

const NAI_ASPECT_MAP: Record<string, [number, number]> = {
  portrait: [832, 1216],
  "2:3": [832, 1216],
  landscape: [1216, 832],
  "3:2": [1216, 832],
  square: [1024, 1024],
  "1:1": [1024, 1024],
  "3:4": [896, 1152],
  "4:3": [1152, 896],
  tall: [768, 1344],
  "9:16": [768, 1344],
  wide: [1344, 768],
  "16:9": [1344, 768],
};

const NAI_ASPECT_ENUM = Object.keys(NAI_ASPECT_MAP);

export interface NovelAiCharacterPrompt {
  prompt: string;
  negative_prompt?: string;
  x?: number;
  y?: number;
}

export interface NovelAiImageToolConfig {
  toolName: string;
  label?: string;
  description?: string;
  chains: Record<string, ModelChainEntry[]>;
  defaultAlias: string;
  timeoutMs?: number;
  outputSubdir?: string;
  paramsVersion?: number;
  defaultSteps?: number;
  defaultScale?: number;
  defaultSampler?: string;
  defaultNoiseSchedule?: string;
  defaultNegativePrompt?: string;
  ucPreset?: number;
  qualityToggle?: boolean;
}

interface NovelAiParams {
  prompt?: string;
  negative_prompt?: string;
  replace_negative?: boolean;
  characters?: NovelAiCharacterPrompt[];
  aspect_ratio?: string;
  seed?: number;
  steps?: number;
  scale?: number;
  image?: string;
  strength?: number;
  noise?: number;
  model?: string;
  filename?: string;
}

export function createNovelAiImageTool(
  context: ImageGenCommonContext,
  cfg: NovelAiImageToolConfig,
): AgentTool {
  const aliases = Object.keys(cfg.chains);
  if (aliases.length === 0 || !cfg.chains[cfg.defaultAlias]?.length) {
    throw new Error(`${cfg.toolName}: default model chain "${cfg.defaultAlias}" is missing.`);
  }
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const outputSubdir = normalizeSubdir(cfg.outputSubdir);
  const dispatcher = buildProxyDispatcher(context.httpProxyUrl);
  const admissionMaxWaitMs = context.maxWaitMs ?? DEFAULT_TIMEOUT_MS;

  const CharacterSchema = Type.Object(
    {
      prompt: Type.String({
        minLength: 1,
        description: "Tags/description for this specific character.",
      }),
      negative_prompt: Type.Optional(
        Type.String({ description: "Undesired content specific to this character." }),
      ),
      x: Type.Optional(
        Type.Number({ minimum: 0, maximum: 1, description: "Horizontal canvas position (0.0 left .. 1.0 right)." }),
      ),
      y: Type.Optional(
        Type.Number({ minimum: 0, maximum: 1, description: "Vertical canvas position (0.0 top .. 1.0 bottom)." }),
      ),
    },
    { additionalProperties: false },
  );

  const parameters = Type.Object(
    {
      prompt: Type.String({
        minLength: 1,
        description:
          "Main NovelAI scene/style/composition prompt (base_caption). Supports Danbooru tags, natural language, and {{emphasis}} / [[de-emphasis]].",
      }),
      negative_prompt: Type.Optional(
        Type.String({
          description:
            "Extra undesired-content (UC) tags appended to the base negative prompt (or replacing it if replace_negative=true).",
        }),
      ),
      replace_negative: Type.Optional(
        Type.Boolean({
          description: "If true, replace the default negative prompt entirely with negative_prompt.",
        }),
      ),
      characters: Type.Optional(
        Type.Array(CharacterSchema, {
          maxItems: 6,
          description:
            "Optional per-character prompts (NovelAI V4/V5 multi-character conditioning) to prevent attribute bleeding.",
        }),
      ),
      aspect_ratio: Type.Optional(
        Type.Unsafe<string>({
          type: "string",
          enum: NAI_ASPECT_ENUM,
          description: "Output shape ('portrait' 832x1216 default, 'landscape', 'square', '3:4', '4:3', '9:16', '16:9').",
        }),
      ),
      seed: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 4294967295, description: "Optional seed for reproducible variations." }),
      ),
      steps: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 50, description: "Sampling steps (default 28)." }),
      ),
      scale: Type.Optional(
        Type.Number({ minimum: 1, maximum: 15, description: "Prompt guidance / CFG scale (default 5.0)." }),
      ),
      image: Type.Optional(
        Type.String({ minLength: 1, description: "Optional workspace path or URL for img2img." }),
      ),
      strength: Type.Optional(
        Type.Number({ minimum: 0.01, maximum: 0.99, description: "img2img denoise strength (default 0.6)." }),
      ),
      noise: Type.Optional(
        Type.Number({ minimum: 0, maximum: 0.99, description: "img2img extra noise (default 0.0)." }),
      ),
      filename: Type.Optional(
        Type.String({ description: "Optional output filename stem (no extension needed)." }),
      ),
      ...(aliases.length > 1
        ? {
            model: Type.Optional(
              Type.Unsafe<string>({
                type: "string",
                enum: aliases,
                description: `NovelAI model variant (default "${cfg.defaultAlias}").`,
              }),
            ),
          }
        : {}),
    },
    { additionalProperties: false },
  );

  return {
    name: cfg.toolName,
    label: cfg.label ?? "Generate anime image (NovelAI)",
    description:
      cfg.description ??
      "Generate an anime illustration using NovelAI Diffusion. Supports Danbooru/prose prompts, " +
        "negative prompts, multi-character positioned conditioning ('characters'), aspect presets, seed, and img2img. " +
        "Saves the image to the workspace and returns an inline preview; call send_message with 'media' to post it.",
    parameters,
    execute: async (toolCallId, rawParams, agentSignal) => {
      const params = rawParams as NovelAiParams;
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

      let sourceImageBase64: string | undefined;
      if (params.image?.trim()) {
        try {
          const loaded = await loadReferenceImages([params.image], context, dispatcher);
          sourceImageBase64 = loaded[0]?.data;
        } catch (error) {
          return textError(`Failed to load img2img source image: ${errMessage(error)}`);
        }
      }

      const [width, height] = NAI_ASPECT_MAP[params.aspect_ratio ?? "portrait"] ?? [832, 1216];
      const seed = params.seed ?? Math.floor(Math.random() * 4294967295);
      const negativePrompt = mergeNegativePrompt(
        cfg.defaultNegativePrompt,
        params.negative_prompt,
        params.replace_negative === true,
      );

      const admit = composeAbortSignal(admissionMaxWaitMs, agentSignal);
      let billed: FetchChainMember | undefined;
      let lastHttpError: { member: string; result: ToolTextResult } | undefined;
      let rawBuffer: Buffer;

      try {
        rawBuffer = await runFetchWithFallback<Buffer>(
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
            const endpointBase = (member.config.endpoint || "https://image.novelai.net").replace(/\/+$/, "");
            const url = endpointBase.endsWith("/ai/generate-image")
              ? endpointBase
              : `${endpointBase}/ai/generate-image`;
            const paramsVersion = deriveNovelAiParamsVersion(member.config.id, cfg.paramsVersion);
            const body = buildNovelAiPayload({
              model: member.config.id,
              prompt,
              negativePrompt,
              characters: params.characters,
              width,
              height,
              seed,
              steps: params.steps ?? cfg.defaultSteps ?? 28,
              scale: params.scale ?? cfg.defaultScale ?? 5.0,
              sampler: cfg.defaultSampler ?? "k_euler_ancestral",
              noiseSchedule: cfg.defaultNoiseSchedule ?? "karras",
              paramsVersion,
              ucPreset: cfg.ucPreset ?? 0,
              qualityToggle: cfg.qualityToggle ?? true,
              sourceImageBase64,
              strength: params.strength,
              noise: params.noise,
            });
            const res = await postNovelAi({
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
                error: new Error(`NovelAI HTTP ${res.status}`),
              };
            }
            const imgBytes = decodeNovelAiResponseBytes(res.bytes);
            return { ok: true, value: imgBytes };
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
          rawBuffer,
          declaredMimeType: "image/png",
        });
      } catch (error) {
        return textError(`Generated the image but failed to save it: ${errMessage(error)}`);
      }

      if (context.recordToolUsage && billed) {
        const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, images: 1 };
        const cost = computeUsageCost(costRatesOf(billed.config), usage).total;
        try {
          context.recordToolUsage({
            agentSessionId: context.agentSessionId ?? null,
            toolName: cfg.toolName,
            toolCallId: toolCallId ?? null,
            modelId: billed.config.id,
            logicalModelId: billed.logicalId,
            provider: billed.config.provider ?? "novelai",
            usage,
            cost,
            ref: saved.relPath,
          });
        } catch {
          /* non-fatal */
        }
      }

      const { inline, inlineError } = await conditionInlinePreview(rawBuffer, context);
      const lines = [
        `## NovelAI image generation (${cfg.toolName})`,
        "",
        `Saved to \`${saved.relPath}\` using \`${billed?.config.id ?? tierLabel}\`.`,
        `- resolution: ${width}x${height} | seed: ${seed}`,
        ...(params.characters?.length ? [`- characters: ${params.characters.length}`] : []),
        ...(sourceImageBase64 ? ["- mode: img2img"] : []),
        ...(inlineError ? [`- (inline preview unavailable: ${inlineError})`] : []),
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
          width,
          height,
          seed,
          mimeType: saved.mimeType,
        },
      };
      } finally {
        releaseReservation?.();
      }
    },
  };
}

export function deriveNovelAiParamsVersion(modelId: string, configured?: number): number {
  if (/^nai-diffusion-4/i.test(modelId)) return 3;
  if (/^nai-diffusion-5/i.test(modelId)) return 4;
  return configured ?? 4;
}

export function buildNovelAiPayload(input: {
  model: string;
  prompt: string;
  negativePrompt: string;
  characters?: NovelAiCharacterPrompt[];
  width: number;
  height: number;
  seed: number;
  steps: number;
  scale: number;
  sampler: string;
  noiseSchedule: string;
  paramsVersion: number;
  ucPreset: number;
  qualityToggle: boolean;
  sourceImageBase64?: string;
  strength?: number;
  noise?: number;
}): Record<string, unknown> {
  const chars = input.characters ?? [];
  const hasExplicitCoords = chars.some((c) => c.x !== undefined || c.y !== undefined);

  const posCharCaptions = chars.map((c) => ({
    char_caption: c.prompt.trim(),
    centers:
      c.x !== undefined || c.y !== undefined
        ? [{ x: c.x ?? 0.5, y: c.y ?? 0.5 }]
        : [{ x: 0.5, y: 0.5 }],
  }));
  const negCharCaptions = chars.map((c) => ({
    char_caption: (c.negative_prompt ?? "").trim(),
    centers:
      c.x !== undefined || c.y !== undefined
        ? [{ x: c.x ?? 0.5, y: c.y ?? 0.5 }]
        : [{ x: 0.5, y: 0.5 }],
  }));

  const parameters: Record<string, unknown> = {
    params_version: input.paramsVersion,
    width: input.width,
    height: input.height,
    scale: input.scale,
    sampler: input.sampler,
    steps: input.steps,
    n_samples: 1,
    ucPreset: input.ucPreset,
    qualityToggle: input.qualityToggle,
    seed: input.seed,
    noise_schedule: input.noiseSchedule,
    legacy: false,
    legacy_v3_extend: false,
    prompt: input.prompt,
    negative_prompt: input.negativePrompt,
    v4_prompt: {
      caption: {
        base_caption: input.prompt,
        char_captions: posCharCaptions,
      },
      use_coords: hasExplicitCoords,
      use_order: true,
    },
    v4_negative_prompt: {
      caption: {
        base_caption: input.negativePrompt,
        char_captions: negCharCaptions,
      },
      legacy_uc: false,
    },
  };

  if (input.sourceImageBase64) {
    parameters.image = input.sourceImageBase64;
    parameters.strength = input.strength ?? 0.6;
    parameters.noise = input.noise ?? 0.0;
    parameters.extra_noise_seed = input.seed;
    parameters.add_original_image = true;
  }

  return {
    input: input.prompt,
    model: input.model,
    action: input.sourceImageBase64 ? "img2img" : "generate",
    parameters,
  };
}

export function decodeNovelAiResponseBytes(bytes: Buffer): Buffer {
  // If already a raw image (PNG/JPEG/WebP), return directly; otherwise unpack ZIP.
  if (sniffImageMime(bytes)) return bytes;
  return extractFirstImageFromZip(bytes).buffer;
}

function mergeNegativePrompt(
  base: string | undefined,
  extra: string | undefined,
  replace: boolean,
): string {
  const b = (base ?? "").trim();
  const e = (extra ?? "").trim();
  if (replace) return e;
  if (b && e) return `${b}, ${e}`;
  return e || b;
}

async function postNovelAi(input: {
  url: string;
  apiKey: string;
  body: Record<string, unknown>;
  dispatcher: ReturnType<typeof buildProxyDispatcher>;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<
  | { bytes: Buffer }
  | { httpError: ToolTextResult; status: number; retryAfterMs?: number }
> {
  const composed = composeAbortSignal(input.timeoutMs, input.signal);
  try {
    const response = await guardedFetch(input.url, {
      method: "POST",
      signal: composed.signal,
      headers: {
        "content-type": "application/json",
        accept: "application/x-zip-compressed, application/octet-stream, image/png",
        "user-agent": "MikuAgent/0.1 (mikuswarm novelai-image)",
        authorization: `Bearer ${input.apiKey}`,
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
    const bytes = await readBytesCapped(response, composed.controller);
    return { bytes };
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
