import { randomUUID } from "node:crypto";
import sharp from "sharp";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import {
  runFetchWithFallback,
  type FetchChainMember,
  type ModelChainEntry,
} from "../../agent/model-fallback.js";
import { computeUsageCost } from "../../agent/usage.js";
import { assembleAnimaPrompt, type AnimaRating } from "./anima-prompt.js";
import type { ComfyUiSwitchConfig } from "../../config/index.js";
import type { ComfyFairQueuePool } from "./comfy-queue.js";
import {
  compileMossLayoutPrompt,
  type MossLayoutInput,
} from "./moss-layout.js";
import type { BooruTagIndex } from "./tag-index.js";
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
  readJsonCapped,
  safeReadText,
  saveGeneratedImage,
  textError,
  type ImageGenCommonContext,
  type LoadedReferenceImage,
  type ToolTextResult,
} from "./shared.js";

const DEFAULT_ASPECT_RATIOS: Record<string, [number, number]> = {
  "1:1": [1024, 1024],
  "2:3": [832, 1216],
  "3:2": [1216, 832],
  "3:4": [896, 1152],
  "4:3": [1152, 896],
  "9:16": [768, 1344],
  "16:9": [1344, 768],
};

const PLACEHOLDER_RE =
  /\{\{(prompt|negative_prompt|width|height|seed|hires_width|hires_height|hires_seed|image_\d+|switch_[a-z][a-z0-9_]*_strength)\}\}/g;
const IMAGE_PLACEHOLDER_RE = /\{\{image_(\d+)\}\}/g;
const SWITCH_NAME_RE = /^[a-z][a-z0-9_]*$/;
const RESERVED_COMFY_PARAM_NAMES = new Set([
  "prompt",
  "quality",
  "quality_tags",
  "rating",
  "subject",
  "characters",
  "series",
  "artists",
  "tags",
  "description",
  "layout",
  "negative_prompt",
  "replace_negative",
  "aspect_ratio",
  "seed",
  "images",
  "filename",
]);

const MAX_COMFY_SEED = 2147483647;
const COMFY_SEED_MOD = MAX_COMFY_SEED + 1;

export function roundToMultiple32(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 64;
  return Math.max(64, Math.round(value / 32) * 32);
}

export function computeHiresSeed(seed: number): number {
  const s = Number.isFinite(seed) ? Math.trunc(seed) : 0;
  return (((s + 1000) % COMFY_SEED_MOD) + COMFY_SEED_MOD) % COMFY_SEED_MOD;
}

export interface ComfyUiImageToolConfig {
  toolName: string;
  label?: string;
  description?: string;
  chains: Record<string, ModelChainEntry[]>;
  defaultAlias: string;
  workflowTemplate: Record<string, unknown>;
  /** Optional named workflow presets (e.g. `standard`, `hq`). Exposes a `quality` enum when >1 preset exists. */
  workflowPresets?: Record<string, Record<string, unknown>>;
  defaultWorkflowPreset?: string;
  /** Multiplier used to compute `{{hires_width}}` / `{{hires_height}}` (rounded to multiples of 32). Defaults to 1.5. */
  hiresScale?: number;
  defaultWidth?: number;
  defaultHeight?: number;
  aspectRatios?: Record<string, [number, number]>;
  defaultNegativePrompt?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
  outputSubdir?: string;
  maxInputImages?: number;
  /** When true on an image-accepting workflow, require at least 1 reference image in `images`. */
  requireImages?: boolean;
  promptPreset?: "anima" | "moss";
  stripScoreTags?: boolean;
  defaultQualityPrefix?: string;
  /** Optional named boolean workflow switches (e.g. adapter LoRA toggles via `{{switch_<name>_strength}}`). */
  switches?: Record<string, ComfyUiSwitchConfig>;
  tagIndex?: BooruTagIndex;
  /** Optional per-endpoint fair queue pool shared across sessions/agents (serializes local GPU fairly across users). */
  fairQueuePool?: ComfyFairQueuePool;
}

interface ComfyUiParams {
  prompt?: string;
  /** Workflow quality preset name when `workflowPresets` has >1 entries. */
  quality?: string;
  /** Optional Anima quality-tag prefix override (`""` to omit). */
  quality_tags?: string;
  rating?: AnimaRating;
  subject?: string;
  characters?: string[];
  series?: string[];
  artists?: string[];
  tags?: string[];
  description?: string;
  layout?: MossLayoutInput;
  negative_prompt?: string;
  replace_negative?: boolean;
  aspect_ratio?: string;
  seed?: number;
  images?: string[];
  filename?: string;
  [switchKey: string]: unknown;
}

interface ComfyHistoryOutputImage {
  filename: string;
  subfolder?: string;
  type?: string;
}

interface ComfyHistoryEntry {
  status?: {
    status_str?: string;
    completed?: boolean;
    messages?: unknown[];
  };
  outputs?: Record<
    string,
    {
      images?: ComfyHistoryOutputImage[];
    }
  >;
}

/**
 * Inspect whether a workflow template contains `{{image_0}}` (or higher) input
 * placeholders, so the tool only exposes the `images` parameter when the
 * workflow actually consumes reference images.
 */
export function workflowAcceptsImages(template: Record<string, unknown>): boolean {
  return /\{\{image_\d+\}\}/.test(JSON.stringify(template));
}

function isNodeLink(value: unknown): value is [string, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "string" &&
    typeof value[1] === "number"
  );
}

function nodeHasUnusedImagePlaceholder(node: unknown, imageCount: number): boolean {
  if (!node || typeof node !== "object" || Array.isArray(node)) return false;
  const inputs = (node as { inputs?: unknown }).inputs;
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) return false;
  for (const val of Object.values(inputs as Record<string, unknown>)) {
    if (typeof val !== "string") continue;
    IMAGE_PLACEHOLDER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = IMAGE_PLACEHOLDER_RE.exec(val)) !== null) {
      const idx = Number.parseInt(m[1]!, 10);
      if (idx >= imageCount) return true;
    }
  }
  return false;
}

/**
 * Strip comma-delimited tags matching `tagsToStrip` (case-insensitive) from a
 * negative prompt string without altering other negative clauses.
 */
export function stripNegativeTags(negative: string, tagsToStrip: readonly string[]): string {
  const drop = new Set(tagsToStrip.map((t) => t.trim().toLowerCase()).filter(Boolean));
  if (drop.size === 0 || !negative.trim()) return negative.trim();
  return negative
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !drop.has(part.toLowerCase()))
    .join(", ");
}

/**
 * Deep-clone a ComfyUI API workflow JSON object and replace template tokens in
 * a SINGLE pass (so a user prompt containing `{{negative_prompt}}` or `{{seed}}`
 * is never double-substituted):
 *   - Exact-token numeric fields (`"{{width}}"`, `"{{height}}"`, `"{{seed}}"`,
 *     `"{{switch_<name>_strength}}"`) become JSON numbers.
 *   - String fields containing placeholders interpolate in one regex sweep.
 *   - When `vars.images` is non-empty and the template declares optional higher
 *     slots (`{{image_k}}` with `k >= vars.images.length`), those unused loader
 *     nodes, any downstream single-image transform nodes wired exclusively to
 *     them (`inputs.image`), and input edges referencing them are pruned cleanly.
 */
export function substituteComfyWorkflow(
  template: Record<string, unknown>,
  vars: {
    prompt: string;
    negativePrompt: string;
    width: number;
    height: number;
    seed: number;
    hiresWidth?: number;
    hiresHeight?: number;
    hiresSeed?: number;
    images?: string[];
    switchStrengths?: Record<string, number>;
  },
): Record<string, unknown> {
  const hiresWidth = vars.hiresWidth ?? roundToMultiple32(vars.width * 1.5);
  const hiresHeight = vars.hiresHeight ?? roundToMultiple32(vars.height * 1.5);
  const hiresSeed = vars.hiresSeed ?? computeHiresSeed(vars.seed);
  const numericTokens: Record<string, number> = {
    "{{width}}": vars.width,
    "{{height}}": vars.height,
    "{{seed}}": vars.seed,
    "{{hires_width}}": hiresWidth,
    "{{hires_height}}": hiresHeight,
    "{{hires_seed}}": hiresSeed,
  };
  const stringTokens: Record<string, string> = {
    "{{prompt}}": vars.prompt,
    "{{negative_prompt}}": vars.negativePrompt,
    "{{width}}": String(vars.width),
    "{{height}}": String(vars.height),
    "{{seed}}": String(vars.seed),
    "{{hires_width}}": String(hiresWidth),
    "{{hires_height}}": String(hiresHeight),
    "{{hires_seed}}": String(hiresSeed),
  };
  for (const [swName, strength] of Object.entries(vars.switchStrengths ?? {})) {
    const tok = `{{switch_${swName}_strength}}`;
    numericTokens[tok] = strength;
    stringTokens[tok] = String(strength);
  }
  const imageCount = vars.images?.length ?? 0;
  for (let i = 0; i < imageCount; i++) {
    stringTokens[`{{image_${i}}}`] = vars.images![i]!;
  }

  // Prune optional unused {{image_k}} slots (k >= imageCount) when caller supplied >=1 images.
  const prunedNodeIds = new Set<string>();
  if (imageCount > 0) {
    for (const [nodeId, node] of Object.entries(template)) {
      if (nodeHasUnusedImagePlaceholder(node, imageCount)) {
        prunedNodeIds.add(nodeId);
      }
    }
    if (prunedNodeIds.size > 0) {
      let changed = true;
      while (changed) {
        changed = false;
        for (const [nodeId, node] of Object.entries(template)) {
          if (prunedNodeIds.has(nodeId)) continue;
          if (!node || typeof node !== "object" || Array.isArray(node)) continue;
          const inputs = (node as { inputs?: unknown }).inputs;
          if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) continue;
          const imgInput = (inputs as Record<string, unknown>).image;
          if (isNodeLink(imgInput) && prunedNodeIds.has(imgInput[0])) {
            prunedNodeIds.add(nodeId);
            changed = true;
          }
        }
      }
    }
  }

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      if (Object.prototype.hasOwnProperty.call(numericTokens, node)) return numericTokens[node];
      return node.replace(PLACEHOLDER_RE, (match) =>
        Object.prototype.hasOwnProperty.call(stringTokens, match) ? stringTokens[match]! : match,
      );
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        result[k] = walk(v);
      }
      return result;
    }
    return node;
  };

  if (prunedNodeIds.size === 0) {
    return walk(template) as Record<string, unknown>;
  }

  const out: Record<string, unknown> = {};
  for (const [nodeId, node] of Object.entries(template)) {
    if (prunedNodeIds.has(nodeId)) continue;
    const walked = walk(node);
    if (walked && typeof walked === "object" && !Array.isArray(walked)) {
      const wNode = walked as Record<string, unknown>;
      if (wNode.inputs && typeof wNode.inputs === "object" && !Array.isArray(wNode.inputs)) {
        const cleanedInputs: Record<string, unknown> = {};
        for (const [inKey, inVal] of Object.entries(wNode.inputs as Record<string, unknown>)) {
          if (isNodeLink(inVal) && prunedNodeIds.has(inVal[0])) continue;
          cleanedInputs[inKey] = inVal;
        }
        out[nodeId] = { ...wNode, inputs: cleanedInputs };
        continue;
      }
    }
    out[nodeId] = walked;
  }
  return out;
}

export function createComfyUiImageTool(
  context: ImageGenCommonContext,
  cfg: ComfyUiImageToolConfig,
): AgentTool {
  const aliases = Object.keys(cfg.chains);
  if (aliases.length === 0 || !cfg.chains[cfg.defaultAlias]?.length) {
    throw new Error(`${cfg.toolName}: default model chain "${cfg.defaultAlias}" is missing.`);
  }
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollIntervalMs = Math.max(200, cfg.pollIntervalMs ?? 1000);
  const outputSubdir = normalizeSubdir(cfg.outputSubdir);
  const aspectRatios = cfg.aspectRatios ?? DEFAULT_ASPECT_RATIOS;
  const aspectEnum = Object.keys(aspectRatios);
  const defaultWidth = cfg.defaultWidth ?? 832;
  const defaultHeight = cfg.defaultHeight ?? 1216;
  const hiresScale =
    cfg.hiresScale !== undefined && Number.isFinite(cfg.hiresScale) && cfg.hiresScale > 0
      ? cfg.hiresScale
      : 1.5;
  const presetEntries = cfg.workflowPresets ? Object.entries(cfg.workflowPresets) : [];
  const presetNames = presetEntries.map(([name]) => name);
  if (
    cfg.defaultWorkflowPreset !== undefined &&
    (presetNames.length === 0 || !Object.prototype.hasOwnProperty.call(cfg.workflowPresets, cfg.defaultWorkflowPreset))
  ) {
    throw new Error(
      `${cfg.toolName}: defaultWorkflowPreset "${cfg.defaultWorkflowPreset}" must match a key in workflowPresets.`,
    );
  }
  const defaultPresetName =
    presetNames.length > 0
      ? (cfg.defaultWorkflowPreset ??
        (Object.prototype.hasOwnProperty.call(cfg.workflowPresets, "standard")
          ? "standard"
          : presetNames[0]!))
      : undefined;
  const hasSelectablePresets = presetNames.length > 1;
  const presetAcceptsImages = new Map<string, boolean>();
  for (const [name, tpl] of presetEntries) {
    presetAcceptsImages.set(name, workflowAcceptsImages(tpl));
  }
  const fallbackAcceptsImages = workflowAcceptsImages(cfg.workflowTemplate);
  const supportsImages =
    presetEntries.length > 0
      ? [...presetAcceptsImages.values()].some(Boolean)
      : fallbackAcceptsImages;
  const imageCapablePresets = presetNames.filter((name) => presetAcceptsImages.get(name));
  const maxInputImages = Math.max(1, Math.min(6, cfg.maxInputImages ?? 4));
  const requireImages = supportsImages && cfg.requireImages === true;
  const isAnimaPreset = cfg.promptPreset === "anima";
  const isMossPreset = cfg.promptPreset === "moss";
  const switchEntries = Object.entries(cfg.switches ?? {});
  for (const [swName] of switchEntries) {
    if (!SWITCH_NAME_RE.test(swName) || RESERVED_COMFY_PARAM_NAMES.has(swName)) {
      throw new Error(
        `${cfg.toolName}: invalid switch name "${swName}" (must match ${SWITCH_NAME_RE} and not collide with built-in parameters).`,
      );
    }
  }

  const switchSchemaProps: Record<string, ReturnType<typeof Type.Optional>> = {};
  for (const [swName, swCfg] of switchEntries) {
    switchSchemaProps[swName] = Type.Optional(
      Type.Boolean({
        description: swCfg.description,
      }),
    );
  }

  const mossLayoutSchema = Type.Optional(
    Type.Object(
      {
        meta: Type.Optional(
          Type.Array(Type.String({ minLength: 1 }), {
            maxItems: 8,
            description: "Optional medium/genre tags such as ['poster', 'editorial'] or ['manga', '4-koma'].",
          }),
        ),
        canvas: Type.Optional(
          Type.Unsafe<"single" | "multi_panel" | "collage">({
            type: "string",
            enum: ["single", "multi_panel", "collage"],
            description: "Optional layout archetype ('single', 'multi_panel', or 'collage').",
          }),
        ),
        items: Type.Array(
          Type.Object(
            {
              label: Type.Unsafe<"text" | "object" | "character">({
                type: "string",
                enum: ["text", "object", "character"],
                description: "Element category: 'text' (requires exact 'text' field), 'object', or 'character'.",
              }),
              caption: Type.String({
                minLength: 1,
                description: "Visual appearance, typography, color, and style of this element.",
              }),
              text: Type.Optional(
                Type.String({
                  minLength: 1,
                  description: "Exact visible text to render (required when label='text'; use '\\n' for line breaks).",
                }),
              ),
              bbox: Type.Array(Type.Number({ minimum: 0, maximum: 1000 }), {
                minItems: 4,
                maxItems: 4,
                description:
                  "Normalized 0..1000 top-left bounding box [x_min, y_min, x_max, y_max] (compiled automatically to MOSS centered pixel coordinates).",
              }),
              palette: Type.Optional(
                Type.Array(Type.String({ minLength: 1 }), {
                  maxItems: 8,
                  description: "Optional color palette hints for this element.",
                }),
              ),
            },
            { additionalProperties: false },
          ),
          {
            minItems: 1,
            maxItems: 24,
            description: "Positioned text, object, or character elements in the composition.",
          },
        ),
      },
      {
        additionalProperties: false,
        description:
          "Optional structured spatial layout for posters, comics, multi-panel scenes, or exact text placement. Compiles automatically into MOSS-Image JSON layout syntax using the chosen aspect_ratio.",
      },
    ),
  );

  const parameters = Type.Object(
    {
      ...(isAnimaPreset
        ? {
            subject: Type.Optional(
              Type.String({
                minLength: 1,
                description: "Subject count and framing tags, e.g. '1girl, solo' or '2girls'.",
              }),
            ),
            characters: Type.Optional(
              Type.Array(Type.String({ minLength: 1 }), {
                maxItems: 10,
                description:
                  "Canonical character tags (e.g. 'mordred (fate)'). Tool auto-resolves known aliases and escapes parentheses for ComfyUI.",
              }),
            ),
            series: Type.Optional(
              Type.Array(Type.String({ minLength: 1 }), {
                maxItems: 6,
                description: "Canonical series/copyright tags (e.g. 'fate/grand order'). Tool auto-resolves and escapes.",
              }),
            ),
            artists: Type.Optional(
              Type.Array(Type.String({ minLength: 1 }), {
                maxItems: 6,
                description:
                  "Artist tags (with or without '@', e.g. 'ask (askzy)' or '(ask (askzy):1.4)'). Tool auto-prefixes '@', escapes parentheses, and checks Anima artist coverage.",
              }),
            ),
            tags: Type.Optional(
              Type.Array(Type.String({ minLength: 1 }), {
                maxItems: 40,
                description:
                  "General visual tags (hair, eyes, outfit, pose, expression, lighting, setting). Underscores normalized to spaces; explicit '(tag:1.8)' weights preserved.",
              }),
            ),
            description: Type.Optional(
              Type.String({
                minLength: 1,
                description:
                  "Optional 2+ natural-language sentences describing spatial layout, character interactions, framing, and mood (recommended for multi-character or complex scenes).",
              }),
            ),
            rating: Type.Optional(
              Type.Unsafe<AnimaRating>({
                type: "string",
                enum: ["safe", "sensitive", "nsfw", "explicit"],
                description: "Optional safety/rating steering tag ('safe', 'sensitive', 'nsfw', or 'explicit').",
              }),
            ),
            quality_tags: Type.Optional(
              Type.String({
                description:
                  "Optional quality-tag prefix override (defaults to configured quality prefix; pass empty string '' to omit).",
              }),
            ),
            prompt: Type.Optional(
              Type.String({
                minLength: 1,
                description:
                  "Optional raw positive prompt (use structured fields above by default; raw prompt is appended if combined or used directly if supplied alone).",
              }),
            ),
          }
        : isMossPreset
          ? {
              prompt: Type.String({
                minLength: 1,
                description:
                  "Detailed natural-language image description (or global scene summary when combined with 'layout'). Quote exact visible text verbatim.",
              }),
              layout: mossLayoutSchema,
            }
          : {
              prompt: Type.String({
                minLength: 1,
                description: "Positive prompt describing the image to generate.",
              }),
            }),
      negative_prompt: Type.Optional(
        Type.String({
          description:
            "Optional extra negative tags appended to the workflow default negative prompt (or replacing it if replace_negative=true).",
        }),
      ),
      replace_negative: Type.Optional(
        Type.Boolean({
          description: "If true, replace the default negative prompt with negative_prompt.",
        }),
      ),
      aspect_ratio: Type.Optional(
        Type.Unsafe<string>({
          type: "string",
          enum: aspectEnum,
          description: `Output aspect ratio (${aspectEnum.join(", ")}). Omit for default (${defaultWidth}x${defaultHeight}).`,
        }),
      ),
      ...(presetNames.length > 1
        ? {
            quality: Type.Optional(
              Type.Unsafe<string>({
                type: "string",
                enum: presetNames,
                description: `Workflow quality preset (${presetNames.join(", ")}). Defaults to "${defaultPresetName}".`,
              }),
            ),
          }
        : {}),
      ...switchSchemaProps,
      seed: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 2147483647, description: "Optional integer seed for reproducible variations." }),
      ),
      filename: Type.Optional(
        Type.String({ description: "Optional output filename stem (no extension needed)." }),
      ),
      ...(supportsImages
        ? {
            images: requireImages
              ? Type.Array(Type.String({ minLength: 1 }), {
                  minItems: 1,
                  maxItems: maxInputImages,
                  description: `Required reference images (1–${maxInputImages} workspace paths or HTTP(S) URLs) uploaded into the ComfyUI workflow.`,
                })
              : Type.Optional(
                  Type.Array(Type.String({ minLength: 1 }), {
                    maxItems: maxInputImages,
                    description: `Optional reference images (1–${maxInputImages} workspace paths or URLs) uploaded into the ComfyUI workflow.`,
                  }),
                ),
          }
        : {}),
    },
    { additionalProperties: false },
  );

  return {
    name: cfg.toolName,
    label: cfg.label ?? "Generate image (ComfyUI)",
    description:
      cfg.description ??
      "Generate an image using a local ComfyUI workflow. Saves the image to the workspace and returns an inline preview; " +
        "call send_message with 'media' to post it to the chat.",
    parameters,
    execute: async (toolCallId, rawParams, agentSignal) => {
      const params = rawParams as ComfyUiParams;
      let prompt: string;
      let negativeExtra = params.negative_prompt;
      let resolvedAliases: string[] = [];
      let promptWarnings: string[] = [];
      if (isAnimaPreset) {
        const assembled = assembleAnimaPrompt(
          {
            ...params,
            quality: params.quality_tags,
          },
          {
            tagIndex: cfg.tagIndex,
            defaultQualityPrefix: cfg.defaultQualityPrefix,
            stripScoreTags: cfg.stripScoreTags,
          },
        );
        prompt = assembled.prompt;
        negativeExtra = assembled.negativePromptExtra;
        resolvedAliases = assembled.resolvedAliases;
        promptWarnings = assembled.warnings;
        if (!prompt) {
          return textError(
            `${cfg.toolName} requires structured prompt fields (e.g. 'subject', 'tags', 'description') or a non-empty 'prompt'.`,
          );
        }
      } else {
        prompt = params.prompt?.trim() ?? "";
        if (!prompt) return textError(`${cfg.toolName} requires a non-empty 'prompt'.`);
      }

      const chain = cfg.chains[cfg.defaultAlias]!;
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

        let selectedPresetName = defaultPresetName;
        let activeTemplate = cfg.workflowTemplate;
        let activeAcceptsImages = fallbackAcceptsImages;
        if (presetNames.length > 0 && cfg.workflowPresets) {
          if (params.quality !== undefined) {
            if (!Object.prototype.hasOwnProperty.call(cfg.workflowPresets, params.quality)) {
              return textError(
                `${cfg.toolName}: unknown quality preset "${params.quality}". Valid options: ${presetNames.join(", ")}.`,
              );
            }
            selectedPresetName = params.quality;
          }
          activeTemplate = cfg.workflowPresets[selectedPresetName!]!;
          activeAcceptsImages = presetAcceptsImages.get(selectedPresetName!) ?? false;
        }

        const [width, height] =
          params.aspect_ratio && Object.prototype.hasOwnProperty.call(aspectRatios, params.aspect_ratio)
            ? aspectRatios[params.aspect_ratio]!
            : [defaultWidth, defaultHeight];

        // Resolve configured boolean switches (adapter LoRA toggles, prompt prefixes, negative tag strips).
        const switchStrengths: Record<string, number> = {};
        const activeSwitches: string[] = [];
        const activePrefixes: string[] = [];
        const negativeTagsToStrip: string[] = [];
        for (const [swName, swCfg] of switchEntries) {
          const rawVal = params[swName];
          const enabled = typeof rawVal === "boolean" ? rawVal : swCfg.default === true;
          switchStrengths[swName] = enabled ? (swCfg.lora_strength ?? 1.0) : 0;
          if (enabled) {
            activeSwitches.push(swName);
            const pfx = swCfg.prompt_prefix?.trim();
            if (pfx) activePrefixes.push(pfx);
            if (swCfg.strip_negative_tags?.length) {
              negativeTagsToStrip.push(...swCfg.strip_negative_tags);
            }
          }
        }

        const applyPrefixes = (text: string): string => {
          let out = text;
          for (const pfx of activePrefixes) {
            if (!out.toLowerCase().startsWith(pfx.toLowerCase())) {
              out = out ? `${pfx}, ${out}` : pfx;
            }
          }
          return out;
        };

        let usedLayoutItems = 0;
        if (isMossPreset && params.layout) {
          const captionWithPrefix = applyPrefixes(prompt);
          const compiled = compileMossLayoutPrompt(captionWithPrefix, params.layout, width, height);
          if (!compiled.ok) return textError(`${cfg.toolName}: ${compiled.error}`);
          prompt = compiled.prompt;
          usedLayoutItems = compiled.itemCount;
        } else if (activePrefixes.length > 0) {
          prompt = applyPrefixes(prompt);
        }

        let refs: LoadedReferenceImage[] = [];
        if (requireImages && (!params.images || params.images.length === 0)) {
          return textError(
            `${cfg.toolName} requires 1–${maxInputImages} reference image(s) in 'images' (workspace paths or HTTP(S) URLs).`,
          );
        }
        if (params.images && params.images.length > 0) {
          if (!activeAcceptsImages) {
            const hint =
              imageCapablePresets.length > 0
                ? ` Use a preset that supports reference images: ${imageCapablePresets.join(", ")}.`
                : "";
            return textError(
              `${cfg.toolName}: reference images are not supported by${selectedPresetName ? ` quality preset "${selectedPresetName}"` : " this workflow"}.${hint}`,
            );
          }
          try {
            refs = await loadReferenceImages(params.images, context);
          } catch (error) {
            return textError(`Failed to load reference image: ${errMessage(error)}`);
          }
        }

        const seed = params.seed ?? Math.floor(Math.random() * MAX_COMFY_SEED);
        const hiresWidth = roundToMultiple32(width * hiresScale);
        const hiresHeight = roundToMultiple32(height * hiresScale);
        const hiresSeed = computeHiresSeed(seed);
        const effectiveDefaultNegative =
          negativeTagsToStrip.length > 0
            ? stripNegativeTags(cfg.defaultNegativePrompt ?? "", negativeTagsToStrip)
            : cfg.defaultNegativePrompt;
        const negativePrompt = mergeNegative(
          effectiveDefaultNegative,
          negativeExtra,
          params.replace_negative === true,
        );

        let billed: FetchChainMember | undefined;
        let lastHttpError: { member: string; result: ToolTextResult } | undefined;
        let rawBuffer: Buffer;

        try {
          rawBuffer = await runFetchWithFallback<Buffer>(
            chain,
            {
              consumer: `${cfg.toolName}:comfyui`,
              priority: "interactive",
              // Local ComfyUI manages its own GPU queue; do not contend for the cloud LLM scheduler.
              scheduler: undefined,
              isModelAvailable: context.isModelAvailable,
              probeBackoffMaxMs: (c) => c.llm_probe_backoff_max_ms,
              signal: agentSignal,
              ...(context.logger ? { logger: context.logger } : {}),
              ...(context.agentSessionId ? { sessionId: context.agentSessionId } : {}),
            },
            async (member) => {
              billed = member;
              lastHttpError = undefined;
              const baseUrl = member.config.endpoint.replace(/\/+$/, "");
              const apiKey = member.config.api_key;
              const executeJob = () =>
                runComfyJob({
                  baseUrl,
                  apiKey,
                  template: activeTemplate,
                  prompt,
                  negativePrompt,
                  width,
                  height,
                  seed,
                  hiresWidth,
                  hiresHeight,
                  hiresSeed,
                  refs,
                  switchStrengths,
                  pollIntervalMs,
                  timeoutMs,
                  agentSignal,
                });
              const res = cfg.fairQueuePool
                ? await cfg.fairQueuePool.get(baseUrl).run(
                    context.requestUserKey ??
                      (context.agentSessionId ? `session:${context.agentSessionId}` : "anonymous"),
                    executeJob,
                    {
                      signal: agentSignal,
                      maxWaitMs: Math.max(300_000, timeoutMs, context.maxWaitMs ?? 0),
                    },
                  )
                : await executeJob();
              if ("httpError" in res) {
                lastHttpError = { member: member.logicalId, result: res.httpError };
                const kind = res.status === 400 || res.status === 422 ? "content" : "environmental";
                return {
                  ok: false,
                  kind,
                  status: res.status,
                  error: new Error(`ComfyUI HTTP ${res.status}`),
                };
              }
              return { ok: true, value: res.bytes };
            },
          );
        } catch (error) {
          if (lastHttpError) {
            return textError(
              `${cfg.toolName} failed (model ${tierLabel}, member ${lastHttpError.member}): ${lastHttpError.result.details.error}`,
            );
          }
          return textError(`${cfg.toolName} request failed (model ${tierLabel}): ${errMessage(error)}`);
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
              provider: billed.config.provider ?? "comfyui",
              usage,
              cost,
              ref: saved.relPath,
            });
          } catch {
            /* non-fatal */
          }
        }

        let outWidth = width;
        let outHeight = height;
        try {
          const meta = await sharp(rawBuffer).metadata();
          if (meta.width && meta.height) {
            outWidth = meta.width;
            outHeight = meta.height;
          }
        } catch {
          /* fallback to requested base dimensions */
        }

        const { inline, inlineError } = await conditionInlinePreview(rawBuffer, context);
        const lines = [
          `## Local image generation (${cfg.toolName})`,
          "",
          `Saved to \`${saved.relPath}\` using \`${billed?.config.id ?? tierLabel}\`.`,
          `- resolution: ${outWidth}x${outHeight}${hasSelectablePresets && selectedPresetName ? ` | quality: ${selectedPresetName}` : ""}${usedLayoutItems > 0 ? ` | layout items: ${usedLayoutItems}` : ""}${activeSwitches.length > 0 ? ` | switches: ${activeSwitches.join(", ")}` : ""} | seed: ${seed}`,
          ...(isAnimaPreset ? [`- final prompt: \`${prompt}\``] : []),
          ...(resolvedAliases.length > 0 ? [`- auto-resolved tags: ${resolvedAliases.join("; ")}`] : []),
          ...promptWarnings.map((w) => `- tag note: ${w}`),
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
            width: outWidth,
            height: outHeight,
            ...(hasSelectablePresets && selectedPresetName ? { quality: selectedPresetName } : {}),
            ...(usedLayoutItems > 0 ? { layoutItems: usedLayoutItems } : {}),
            ...(activeSwitches.length > 0 ? { switches: activeSwitches } : {}),
            seed,
            mimeType: saved.mimeType,
            ...(isAnimaPreset
              ? { finalPrompt: prompt, resolvedAliases, warnings: promptWarnings }
              : {}),
          },
        };
      } finally {
        releaseReservation?.();
      }
    },
  };
}

function mergeNegative(base: string | undefined, extra: string | undefined, replace: boolean): string {
  const b = (base ?? "").trim();
  const e = (extra ?? "").trim();
  if (replace) return e;
  if (b && e) return `${b}, ${e}`;
  return e || b;
}

/**
 * Execute one ComfyUI job against an operator-configured local/LAN endpoint.
 * Uses `globalThis.fetch` directly (not `guardedFetch` or the outbound HTTP
 * proxy), matching `src/browser/manager-client.ts`, so default `ssrf_guard=true`
 * and outbound proxies never block loopback/RFC1918 ComfyUI services.
 */
async function runComfyJob(input: {
  baseUrl: string;
  apiKey: string;
  template: Record<string, unknown>;
  prompt: string;
  negativePrompt: string;
  width: number;
  height: number;
  seed: number;
  hiresWidth: number;
  hiresHeight: number;
  hiresSeed: number;
  refs: LoadedReferenceImage[];
  switchStrengths?: Record<string, number>;
  pollIntervalMs: number;
  timeoutMs: number;
  agentSignal?: AbortSignal;
}): Promise<{ bytes: Buffer } | { httpError: ToolTextResult; status: number }> {
  const authHeaders: Record<string, string> = input.apiKey
    ? { authorization: `Bearer ${input.apiKey}` }
    : {};
  const attempt = composeAbortSignal(input.timeoutMs, input.agentSignal);
  let promptId: string | undefined;

  try {
    // 1. Upload any reference images into ComfyUI's input directory.
    const uploadedNames: string[] = [];
    for (const ref of input.refs) {
      const form = new FormData();
      form.append("image", new Blob([new Uint8Array(ref.buffer)], { type: ref.mimeType }), ref.filename);
      form.append("overwrite", "true");
      const upRes = await globalThis.fetch(`${input.baseUrl}/upload/image`, {
        method: "POST",
        signal: attempt.signal,
        headers: authHeaders,
        body: form,
      });
      if (!upRes.ok) {
        const snippet = await safeReadText(upRes);
        return {
          httpError: textError(`ComfyUI /upload/image HTTP ${upRes.status}${snippet ? ` (${snippet})` : ""}`),
          status: upRes.status,
        };
      }
      const upJson = (await readJsonCapped(upRes, attempt.controller, 1024 * 1024)) as { name?: string };
      if (!upJson.name) {
        throw new Error("ComfyUI /upload/image response omitted 'name'");
      }
      uploadedNames.push(upJson.name);
    }

    // 2. Substitute placeholders and submit the prompt graph.
    const workflow = substituteComfyWorkflow(input.template, {
      prompt: input.prompt,
      negativePrompt: input.negativePrompt,
      width: input.width,
      height: input.height,
      seed: input.seed,
      hiresWidth: input.hiresWidth,
      hiresHeight: input.hiresHeight,
      hiresSeed: input.hiresSeed,
      images: uploadedNames,
      switchStrengths: input.switchStrengths,
    });

    const clientId = randomUUID();
    const submitRes = await globalThis.fetch(`${input.baseUrl}/prompt`, {
      method: "POST",
      signal: attempt.signal,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...authHeaders,
      },
      body: JSON.stringify({ prompt: workflow, client_id: clientId }),
    });
    if (!submitRes.ok) {
      const snippet = await safeReadText(submitRes);
      return {
        httpError: textError(`ComfyUI /prompt HTTP ${submitRes.status}${snippet ? ` (${snippet})` : ""}`),
        status: submitRes.status,
      };
    }
    const submitJson = (await readJsonCapped(submitRes, attempt.controller, 1024 * 1024)) as {
      prompt_id?: string;
    };
    promptId = submitJson.prompt_id;
    if (!promptId) {
      throw new Error(`ComfyUI /prompt returned no prompt_id (${JSON.stringify(submitJson).slice(0, 300)})`);
    }

    // 3. Poll /history/<prompt_id> until completed or aborted.
    let outputImage: ComfyHistoryOutputImage | undefined;
    for (;;) {
      if (attempt.signal.aborted) {
        throw abortError();
      }
      const histRes = await globalThis.fetch(
        `${input.baseUrl}/history/${encodeURIComponent(promptId)}`,
        {
          method: "GET",
          signal: attempt.signal,
          headers: { accept: "application/json", ...authHeaders },
        },
      );
      if (!histRes.ok) {
        const snippet = await safeReadText(histRes);
        return {
          httpError: textError(`ComfyUI /history HTTP ${histRes.status}${snippet ? ` (${snippet})` : ""}`),
          status: histRes.status,
        };
      }
      const histJson = (await readJsonCapped(histRes, attempt.controller, 4 * 1024 * 1024)) as Record<
        string,
        ComfyHistoryEntry
      >;
      const entry = histJson[promptId];
      if (entry) {
        if (entry.status?.status_str === "error") {
          throw new Error(
            `ComfyUI execution error: ${JSON.stringify(entry.status.messages ?? []).slice(0, 400)}`,
          );
        }
        outputImage = findFirstOutputImage(entry);
        if (outputImage) break;
        if (entry.status?.completed) {
          throw new Error("ComfyUI job completed without producing any output images");
        }
      }

      await sleepAbortable(input.pollIntervalMs, attempt.signal);
    }

    // 4. Fetch the generated image bytes from /view.
    const qs = new URLSearchParams({
      filename: outputImage.filename,
      subfolder: outputImage.subfolder ?? "",
      type: outputImage.type ?? "output",
    });
    const viewRes = await globalThis.fetch(`${input.baseUrl}/view?${qs.toString()}`, {
      method: "GET",
      signal: attempt.signal,
      headers: authHeaders,
    });
    if (!viewRes.ok) {
      const snippet = await safeReadText(viewRes);
      return {
        httpError: textError(`ComfyUI /view HTTP ${viewRes.status}${snippet ? ` (${snippet})` : ""}`),
        status: viewRes.status,
      };
    }
    const bytes = await readBytesCapped(viewRes, attempt.controller);

    // 5. Best-effort cleanup of this job's history entry so prompts don't linger in ComfyUI memory.
    void bestEffortDeleteHistory(input.baseUrl, authHeaders, promptId);

    return { bytes };
  } catch (error) {
    if ((error as { name?: string })?.name === "AbortError") {
      if (promptId) {
        await bestEffortCancelComfy(input.baseUrl, authHeaders, promptId);
      }
      if (input.agentSignal?.aborted) throw abortError();
      throw new Error(`ComfyUI job timed out after ${input.timeoutMs}ms`);
    }
    throw error;
  } finally {
    attempt.cleanup();
  }
}

function findFirstOutputImage(entry: ComfyHistoryEntry): ComfyHistoryOutputImage | undefined {
  const outputs = entry.outputs;
  if (!outputs) return undefined;
  let tempFallback: ComfyHistoryOutputImage | undefined;
  for (const nodeOut of Object.values(outputs)) {
    for (const img of nodeOut?.images ?? []) {
      if (!img?.filename) continue;
      if ((img.type ?? "output") === "output") return img;
      if (!tempFallback) tempFallback = img;
    }
  }
  return tempFallback;
}

/**
 * Targeted ComfyUI cancellation: remove `promptId` from pending queue, and
 * ONLY interrupt execution if `promptId` is currently the running job (with
 * explicit `{"prompt_id": promptId}` payload) so a concurrent user's GPU job is
 * never killed by someone else's abort.
 */
async function bestEffortCancelComfy(
  baseUrl: string,
  authHeaders: Record<string, string>,
  promptId: string,
): Promise<void> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 3000);
  try {
    const delRes = await globalThis
      .fetch(`${baseUrl}/queue`, {
        method: "POST",
        signal: ctrl.signal,
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({ delete: [promptId] }),
      })
      .catch(() => undefined);
    await delRes?.body?.cancel().catch(() => {});

    const qRes = await globalThis
      .fetch(`${baseUrl}/queue`, {
        method: "GET",
        signal: ctrl.signal,
        headers: { accept: "application/json", ...authHeaders },
      })
      .catch(() => undefined);
    if (!qRes?.ok) {
      await qRes?.body?.cancel().catch(() => {});
      return;
    }
    const qJson = (await readJsonCapped(qRes, ctrl, 1024 * 1024).catch(() => undefined)) as
      | { queue_running?: unknown[][] }
      | undefined;
    const isRunningOurs = (qJson?.queue_running ?? []).some(
      (item) => Array.isArray(item) && item[1] === promptId,
    );
    if (isRunningOurs) {
      const intRes = await globalThis
        .fetch(`${baseUrl}/interrupt`, {
          method: "POST",
          signal: ctrl.signal,
          headers: { "content-type": "application/json", ...authHeaders },
          body: JSON.stringify({ prompt_id: promptId }),
        })
        .catch(() => undefined);
      await intRes?.body?.cancel().catch(() => {});
    }
  } finally {
    clearTimeout(t);
  }
}

async function bestEffortDeleteHistory(
  baseUrl: string,
  authHeaders: Record<string, string>,
  promptId: string,
): Promise<void> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 2000);
  try {
    const res = await globalThis
      .fetch(`${baseUrl}/history`, {
        method: "POST",
        signal: ctrl.signal,
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({ delete: [promptId] }),
      })
      .catch(() => undefined);
    await res?.body?.cancel().catch(() => {});
  } finally {
    clearTimeout(t);
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
