import fs from "node:fs";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AppConfig, ImageGenToolConfig } from "../../config/index.js";
import type { AgentModelOverrides } from "../../agent/agent-model-overrides.js";
import { resolveModelChain, type ModelChainEntry } from "../../agent/model-fallback.js";
import type { Logger } from "../../observability/logger.js";
import type { ImageToolCatalogEntry } from "../../budget/image-gen-user-limits.js";
import {
  IRREVERSIBLE_TOOLS,
  REDO_SAFE_TOOL_NAMES,
  REPEATABLE_TOOL_NAMES,
  UNDOABLE_TOOL_NAMES,
} from "../side-effects.js";
import { createImageGenTool } from "../image-gen.js";
import { createOpenRouterImageTool } from "./openrouter.js";
import { createNovelAiImageTool } from "./novelai.js";
import { createComfyUiImageTool } from "./comfyui.js";
import { ComfyFairQueuePool } from "./comfy-queue.js";
import { BooruTagIndex } from "./tag-index.js";
import { createImageTagsTool } from "./tag-tool.js";
import type { ImageGenCommonContext } from "./shared.js";

export { createOpenRouterImageTool, buildOpenRouterImagesBody, buildOpenRouterChatBody } from "./openrouter.js";
export { createNovelAiImageTool, buildNovelAiPayload, decodeNovelAiResponseBytes } from "./novelai.js";
export {
  computeHiresSeed,
  createComfyUiImageTool,
  roundToMultiple32,
  stripNegativeTags,
  substituteComfyWorkflow,
  workflowAcceptsImages,
} from "./comfyui.js";
export {
  compileMossLayoutPrompt,
  type MossLayoutCanvas,
  type MossLayoutCompileResult,
  type MossLayoutInput,
  type MossLayoutItemInput,
  type MossLayoutLabel,
} from "./moss-layout.js";
export { ComfyFairQueue, ComfyFairQueuePool } from "./comfy-queue.js";
export { extractFirstImageFromZip } from "./zip.js";
export {
  BooruTagIndex,
  escapeComfyParens,
  formatComfyWeightedToken,
  formatTagForModel,
  normalizeBooruTag,
  type TagCategory,
  type TagEntry,
  type TagFormat,
} from "./tag-index.js";
export { createImageTagsTool, type ImageTagsToolConfig } from "./tag-tool.js";
export {
  assembleAnimaPrompt,
  stripScoreTagsFromText,
  type AnimaPromptAssemblyOptions,
  type AnimaPromptAssemblyResult,
  type AnimaRating,
  type AnimaStructuredPromptInput,
} from "./anima-prompt.js";
export type { ImageGenCommonContext, ToolUsageRecord } from "./shared.js";

export interface PreparedImageGenTool {
  toolName: string;
  config: ImageGenToolConfig;
  /** Loaded ComfyUI workflow JSON template (only for kind = "comfyui"). */
  comfyWorkflow?: Record<string, unknown>;
  /** Optional named ComfyUI workflow presets (e.g. `standard`, `hq`). */
  comfyWorkflowPresets?: Record<string, Record<string, unknown>>;
  defaultComfyWorkflowPreset?: string;
}

export interface PreparedImageGenRegistry {
  /** Whether legacy `[image_gen.models]` (`pro`/`flash` → `image_generate`) is active. */
  legacyEnabled: boolean;
  /** Active `[image_gen.tools.*]` entries (enabled and with required credentials present). */
  tools: PreparedImageGenTool[];
  /** Every active image tool name (including `image_generate` if legacy is enabled). */
  toolNames: string[];
  /** Every configured `[image_gen.tools.*]` name (incl. soft-disabled), for limit validation. */
  allConfiguredToolNames: string[];
  /** Optional read-only local booru/model tag index (`[image_gen.tag_index]`). */
  tagIndex?: BooruTagIndex;
  /** Tool name for the local tag lookup tool when `tagIndex` is active (default `"image_tags"`). */
  tagToolName?: string;
  /** Shared per-endpoint Start-Time Fair Queue pool for ComfyUI tools across all agents/sessions. */
  comfyFairQueuePool: ComfyFairQueuePool;
}

const TOOL_NAME_RE = /^[a-z][a-z0-9_]*$/;
const WORKFLOW_PRESET_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/i;

const RESERVED_BUILTIN_TOOL_NAMES = new Set<string>([
  ...REDO_SAFE_TOOL_NAMES,
  ...REPEATABLE_TOOL_NAMES,
  ...UNDOABLE_TOOL_NAMES,
  ...IRREVERSIBLE_TOOLS,
]);

function loadComfyWorkflowFile(
  toolName: string,
  fieldLabel: string,
  filePath: string,
  configDir?: string,
): Record<string, unknown> {
  const resolvedPath = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(configDir ?? process.cwd(), filePath);
  let rawText: string;
  try {
    rawText = fs.readFileSync(resolvedPath, "utf-8");
  } catch (error) {
    throw new Error(
      `[image_gen.tools.${toolName}]: failed to read ${fieldLabel} "${resolvedPath}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `[image_gen.tools.${toolName}]: ${fieldLabel} "${resolvedPath}" is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `[image_gen.tools.${toolName}]: ${fieldLabel} "${resolvedPath}" must be a JSON object (ComfyUI API prompt graph).`,
    );
  }
  return parsed as Record<string, unknown>;
}

function chainHasApiKey(chain: readonly ModelChainEntry[]): boolean {
  return chain.some((m) => (m.config.api_key ?? "").trim().length > 0);
}

/**
 * Validate `[image_gen]` at startup, load ComfyUI workflow JSON files once, and
 * soft-disable auth-requiring tools whose model chain has no API key (mirroring
 * `[saucenao]`). Throws on misconfigured model refs, bad tool names, or missing
 * ComfyUI workflow files.
 */
export function prepareImageGenRegistry(
  config: AppConfig,
  opts: { configDir?: string; logger?: Logger } = {},
): PreparedImageGenRegistry {
  const comfyFairQueuePool = new ComfyFairQueuePool();
  const imageGen = config.image_gen;
  if (!imageGen) {
    return {
      legacyEnabled: false,
      tools: [],
      toolNames: [],
      allConfiguredToolNames: [],
      comfyFairQueuePool,
    };
  }

  const hasV2Tools = Object.keys(imageGen.tools ?? {}).length > 0;
  const wantLegacy = imageGen.legacy_enabled ?? !hasV2Tools;
  let legacyEnabled = false;
  if (wantLegacy && imageGen.models) {
    const proChain = resolveModelChain(imageGen.models.pro, config.models);
    const flashChain = resolveModelChain(imageGen.models.flash, config.models);
    if (chainHasApiKey(proChain) || chainHasApiKey(flashChain)) {
      legacyEnabled = true;
    } else {
      opts.logger?.warn("image_gen_tool_disabled_no_api_key", {
        tool: "image_generate",
        models: [imageGen.models.pro, imageGen.models.flash],
      });
    }
  }

  const tools: PreparedImageGenTool[] = [];
  const allConfiguredToolNames: string[] = [];
  if (legacyEnabled) allConfiguredToolNames.push("image_generate");

  for (const [toolName, toolCfg] of Object.entries(imageGen.tools ?? {})) {
    allConfiguredToolNames.push(toolName);
    if (toolCfg.enabled === false) continue;
    if (!TOOL_NAME_RE.test(toolName)) {
      throw new Error(
        `[image_gen.tools.${toolName}]: tool name must match ${TOOL_NAME_RE} (lowercase letters, digits, underscores).`,
      );
    }
    if (toolName === "image_generate" && legacyEnabled) {
      throw new Error(
        `[image_gen.tools.image_generate] collides with legacy [image_gen.models]; remove [image_gen.models] or choose another name.`,
      );
    }
    if (toolName !== "image_generate" && RESERVED_BUILTIN_TOOL_NAMES.has(toolName)) {
      throw new Error(
        `[image_gen.tools.${toolName}]: collides with built-in tool "${toolName}"; choose a distinct image tool name.`,
      );
    }
    if (toolCfg.default_model !== undefined) {
      if (!toolCfg.models || !(toolCfg.default_model in toolCfg.models)) {
        throw new Error(
          `[image_gen.tools.${toolName}]: default_model "${toolCfg.default_model}" must match a key in [image_gen.tools.${toolName}.models].`,
        );
      }
    }
    if (toolCfg.kind === "comfyui" && toolCfg.models && Object.keys(toolCfg.models).length > 1) {
      throw new Error(
        `[image_gen.tools.${toolName}]: kind="comfyui" uses a single workflow template and does not support multiple model aliases; declare separate [image_gen.tools.<name>] entries instead.`,
      );
    }

    // Validate all referenced model chains.
    const primaryChain = resolveModelChain(toolCfg.model, config.models);
    const allChains: ModelChainEntry[][] = [primaryChain];
    for (const ref of Object.values(toolCfg.models ?? {})) {
      allChains.push(resolveModelChain(ref, config.models));
    }

    // Credential soft-disable for remote auth-requiring backends (comfyui is local/keyless).
    if (toolCfg.kind !== "comfyui") {
      const anyKey = allChains.some(chainHasApiKey);
      if (!anyKey) {
        opts.logger?.warn("image_gen_tool_disabled_no_api_key", {
          tool: toolName,
          kind: toolCfg.kind,
          model: toolCfg.model,
        });
        continue;
      }
    }

    let comfyWorkflow: Record<string, unknown> | undefined;
    let comfyWorkflowPresets: Record<string, Record<string, unknown>> | undefined;
    let defaultComfyWorkflowPreset: string | undefined;
    if (toolCfg.kind === "comfyui") {
      const presetEntries = Object.entries(toolCfg.workflow_presets ?? {});
      if (!toolCfg.workflow_file && presetEntries.length === 0) {
        throw new Error(
          `[image_gen.tools.${toolName}]: kind="comfyui" requires workflow_file or non-empty workflow_presets.`,
        );
      }
      if (toolCfg.default_workflow_preset !== undefined) {
        if (presetEntries.length === 0 || !Object.prototype.hasOwnProperty.call(toolCfg.workflow_presets, toolCfg.default_workflow_preset)) {
          throw new Error(
            `[image_gen.tools.${toolName}]: default_workflow_preset "${toolCfg.default_workflow_preset}" must match a key in workflow_presets.`,
          );
        }
      }
      if (presetEntries.length > 0) {
        comfyWorkflowPresets = Object.create(null) as Record<string, Record<string, unknown>>;
        for (const [presetName, filePath] of presetEntries) {
          if (!WORKFLOW_PRESET_NAME_RE.test(presetName)) {
            throw new Error(
              `[image_gen.tools.${toolName}]: workflow_presets key "${presetName}" must match ${WORKFLOW_PRESET_NAME_RE}.`,
            );
          }
          comfyWorkflowPresets[presetName] = loadComfyWorkflowFile(
            toolName,
            `workflow_presets.${presetName}`,
            filePath,
            opts.configDir,
          );
        }
        defaultComfyWorkflowPreset =
          toolCfg.default_workflow_preset ??
          (Object.prototype.hasOwnProperty.call(comfyWorkflowPresets, "standard")
            ? "standard"
            : presetEntries[0]![0]);
      }
      if (toolCfg.workflow_file) {
        comfyWorkflow = loadComfyWorkflowFile(toolName, "workflow_file", toolCfg.workflow_file, opts.configDir);
      } else {
        comfyWorkflow = comfyWorkflowPresets![defaultComfyWorkflowPreset!]!;
      }
    }

    tools.push({
      toolName,
      config: toolCfg,
      comfyWorkflow,
      comfyWorkflowPresets,
      defaultComfyWorkflowPreset,
    });
  }

  const toolNames = [
    ...(legacyEnabled ? ["image_generate"] : []),
    ...tools.map((t) => t.toolName),
  ];

  // Optional offline booru/model tag index (`[image_gen.tag_index]`).
  let tagIndex: BooruTagIndex | undefined;
  let tagToolName: string | undefined;
  const tagIdxCfg = imageGen.tag_index;
  if (tagIdxCfg && tagIdxCfg.enabled !== false) {
    const name = tagIdxCfg.tool_name ?? "image_tags";
    if (!TOOL_NAME_RE.test(name)) {
      throw new Error(
        `[image_gen.tag_index]: tool_name "${name}" must match ${TOOL_NAME_RE} (lowercase letters, digits, underscores).`,
      );
    }
    if (RESERVED_BUILTIN_TOOL_NAMES.has(name) || allConfiguredToolNames.includes(name)) {
      throw new Error(
        `[image_gen.tag_index]: tool_name "${name}" collides with an existing tool name.`,
      );
    }
    const dbPath = path.isAbsolute(tagIdxCfg.db_path)
      ? tagIdxCfg.db_path
      : path.resolve(opts.configDir ?? process.cwd(), tagIdxCfg.db_path);
    if (!fs.existsSync(dbPath)) {
      opts.logger?.warn("image_gen_tag_index_missing", { dbPath, toolName: name });
    } else {
      try {
        tagIndex = BooruTagIndex.openReadOnly(dbPath);
        tagToolName = name;
        const meta = tagIndex.getMeta();
        opts.logger?.info("image_gen_tag_index_ready", {
          dbPath,
          toolName: name,
          totalTags: meta.total_tags,
          animaArtists: meta.anima_artists,
        });
      } catch (error) {
        throw new Error(
          `[image_gen.tag_index]: failed to open SQLite tag index at "${dbPath}": ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  return {
    legacyEnabled,
    tools,
    toolNames,
    allConfiguredToolNames,
    tagIndex,
    tagToolName,
    comfyFairQueuePool,
  };
}

/** Resolve the catalog entries (toolName, primary logicalModelId, skill) for an agent. */
export function resolveImageToolCatalog(
  registry: PreparedImageGenRegistry,
  config: AppConfig,
  agentOverrides: AgentModelOverrides,
  agentName: string | null,
): ImageToolCatalogEntry[] {
  const entries: ImageToolCatalogEntry[] = [];
  if (registry.legacyEnabled && config.image_gen?.models) {
    entries.push({
      toolName: "image_generate",
      logicalModelId: agentOverrides.resolveImageGenRef(agentName, "pro"),
      skill: "image-gen",
    });
  }
  for (const item of registry.tools) {
    const tc = item.config;
    const defaultModelRef =
      tc.models && Object.keys(tc.models).length > 0
        ? (tc.default_model ? tc.models[tc.default_model]! : Object.values(tc.models)[0]!)
        : tc.model;
    const modelRef = agentOverrides.resolveImageGenToolRef(agentName, item.toolName, defaultModelRef);
    entries.push({
      toolName: item.toolName,
      logicalModelId: modelRef,
      skill: tc.skill,
    });
  }
  return entries;
}

/** Construct all active `AgentTool` instances for one session. */
export function buildSessionImageGenTools(input: {
  registry: PreparedImageGenRegistry;
  config: AppConfig;
  agentOverrides: AgentModelOverrides;
  agentName: string | null;
  common: Omit<ImageGenCommonContext, "checkBudget" | "isModelAvailable">;
  makeBudgetChecks: (toolName: string) => {
    checkBudget: (logicalModelId: string) => string | undefined;
    isModelAvailable: (logicalId: string) => boolean;
  };
}): AgentTool[] {
  const out: AgentTool[] = [];
  const globalCfg = input.config.image_gen;
  if (!globalCfg) return out;

  if (input.registry.legacyEnabled && globalCfg.models) {
    const checks = input.makeBudgetChecks("image_generate");
    out.push(
      createImageGenTool({
        ...input.common,
        ...checks,
        chains: {
          pro: resolveModelChain(
            input.agentOverrides.resolveImageGenRef(input.agentName, "pro"),
            input.config.models,
          ),
          flash: resolveModelChain(
            input.agentOverrides.resolveImageGenRef(input.agentName, "flash"),
            input.config.models,
          ),
        },
        config: globalCfg,
      }),
    );
  }

  for (const item of input.registry.tools) {
    const tc = item.config;
    const checks = input.makeBudgetChecks(item.toolName);
    const primaryRef = input.agentOverrides.resolveImageGenToolRef(
      input.agentName,
      item.toolName,
      tc.model,
    );

    const chains: Record<string, ModelChainEntry[]> = {};
    let defaultAlias = "default";
    if (tc.models && Object.keys(tc.models).length > 0) {
      for (const [alias, ref] of Object.entries(tc.models)) {
        chains[alias] = resolveModelChain(ref, input.config.models);
      }
      defaultAlias =
        tc.default_model && chains[tc.default_model]
          ? tc.default_model
          : Object.keys(chains)[0]!;
      // If an agent override changed the primary model, apply it to the default alias.
      if (primaryRef !== tc.model) {
        chains[defaultAlias] = resolveModelChain(primaryRef, input.config.models);
      }
    } else {
      chains.default = resolveModelChain(primaryRef, input.config.models);
    }

    const common: ImageGenCommonContext = {
      ...input.common,
      ...checks,
    };

    if (tc.kind === "openrouter-images") {
      out.push(
        createOpenRouterImageTool(common, {
          toolName: item.toolName,
          label: tc.label,
          description: tc.description,
          chains,
          defaultAlias,
          timeoutMs: tc.timeout_ms ?? globalCfg.timeout_ms,
          outputSubdir: tc.output_subdir ?? globalCfg.output_subdir,
          maxInputImages: tc.max_input_images,
          openrouterMode: tc.openrouter_mode,
        }),
      );
    } else if (tc.kind === "novelai") {
      out.push(
        createNovelAiImageTool(common, {
          toolName: item.toolName,
          label: tc.label,
          description: tc.description,
          chains,
          defaultAlias,
          timeoutMs: tc.timeout_ms ?? globalCfg.timeout_ms,
          outputSubdir: tc.output_subdir ?? globalCfg.output_subdir,
          paramsVersion: tc.params_version,
          defaultSteps: tc.default_steps,
          defaultScale: tc.default_scale,
          defaultSampler: tc.default_sampler,
          defaultNoiseSchedule: tc.default_noise_schedule,
          defaultNegativePrompt: tc.default_negative_prompt,
          ucPreset: tc.uc_preset,
          qualityToggle: tc.quality_toggle,
        }),
      );
    } else if (tc.kind === "comfyui") {
      out.push(
        createComfyUiImageTool(common, {
          toolName: item.toolName,
          label: tc.label,
          description: tc.description,
          chains,
          defaultAlias,
          workflowTemplate: item.comfyWorkflow!,
          workflowPresets: item.comfyWorkflowPresets,
          defaultWorkflowPreset: item.defaultComfyWorkflowPreset,
          hiresScale: tc.hires_scale,
          defaultWidth: tc.default_width,
          defaultHeight: tc.default_height,
          aspectRatios: tc.aspect_ratios as Record<string, [number, number]> | undefined,
          defaultNegativePrompt: tc.default_negative_prompt,
          pollIntervalMs: tc.poll_interval_ms,
          timeoutMs: tc.timeout_ms ?? globalCfg.timeout_ms,
          outputSubdir: tc.output_subdir ?? globalCfg.output_subdir,
          maxInputImages: tc.max_input_images,
          requireImages: tc.require_images,
          promptPreset: tc.prompt_preset,
          stripScoreTags: tc.strip_score_tags,
          defaultQualityPrefix: tc.default_quality_prefix,
          switches: tc.switches,
          tagIndex: input.registry.tagIndex,
          fairQueuePool: input.registry.comfyFairQueuePool,
        }),
      );
    } else if (tc.kind === "gemini") {
      const primaryChain = chains[defaultAlias]!;
      out.push(
        createImageGenTool({
          ...common,
          toolName: item.toolName,
          label: tc.label,
          description: tc.description,
          chains: {
            pro: chains.pro ?? primaryChain,
            flash: chains.flash ?? primaryChain,
          },
          config: {
            timeout_ms: tc.timeout_ms ?? globalCfg.timeout_ms,
            max_output_tokens: globalCfg.max_output_tokens,
            output_subdir: tc.output_subdir ?? globalCfg.output_subdir,
          },
        }),
      );
    }
  }

  if (input.registry.tagIndex && input.registry.tagToolName) {
    out.push(
      createImageTagsTool(input.registry.tagIndex, {
        toolName: input.registry.tagToolName,
        defaultFormat: globalCfg.tag_index?.default_format ?? "anima",
      }),
    );
  }

  return out;
}
