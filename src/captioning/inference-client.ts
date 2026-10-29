import { readFile, unlink } from "node:fs/promises";
import {
  describeMedia,
  CaptionContentError,
  CaptionRefusalError,
  CaptionTimeoutError,
  type CaptionModelConfig,
  type MediaModality,
} from "./describe.js";
import { runFetchWithRefusalRules, type FetchRefusalRouting } from "../refusals/fetch.js";
import { type LlmScheduler } from "../agent/scheduler.js";
import { extractStatus } from "../agent/request-retry.js";
import {
  resolveModelChain,
  type ModelChainEntry,
  type FetchChainMember,
} from "../agent/model-fallback.js";
import { computeUsageCost, type CostRates, type RawTokenUsage } from "../agent/usage.js";
import { estimateTokens } from "../context/tokens.js";
import type { Logger } from "../observability/logger.js";
import type { UsageEventInput } from "../storage/database.js";
import {
  processImageForInference,
  processVideoForInference,
  processAudioForInference,
  cleanupProcessedImage,
  type ImageProcessingOptions,
  type VideoProcessingOptions,
  type AudioProcessingOptions,
  type ProcessedMedia,
} from "../media/index.js";

/** All-zero cost rates: usage captured, cost "untracked" (spec §7.1 unset case). */
const ZERO_RATES: CostRates = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Per-model caption cost rates from a resolved `[models.*]` block (spec MODEL-FALLBACK §2.3). */
function costRatesOf(config: ModelChainEntry["config"]): CostRates {
  return config.cost
    ? {
        input: config.cost.input,
        output: config.cost.output,
        cacheRead: config.cost.cache_read,
        cacheWrite: config.cost.cache_write,
      }
    : ZERO_RATES;
}

/**
 * Input-token estimate for an abandoned caption attempt (ARCHITECTURE.md §7a
 * "Caption worker pool"): the provider reported nothing, so the media is charged
 * at conservative flat rates — an image at the same 1600-token bound the agent
 * path charges an image block (`PER_IMAGE_TOKEN_ESTIMATE`), video and audio per
 * second of the processed range — plus the prompt's own tokens.
 */
export const ABANDONED_IMAGE_TOKENS = 1600;
export const ABANDONED_VIDEO_TOKENS_PER_SECOND = 300;
export const ABANDONED_AUDIO_TOKENS_PER_SECOND = 32;

export function estimateAbandonedCaptionInput(
  modality: MediaModality,
  prompt: string,
  processed: Pick<ProcessedMedia, "processedRange" | "totalDuration"> | undefined,
): number {
  let text = 0;
  try {
    text = estimateTokens(prompt);
  } catch {
    text = Math.ceil(prompt.length / 4);
  }
  if (modality === "image") return text + ABANDONED_IMAGE_TOKENS;
  const range = processed?.processedRange;
  const seconds = range ? Math.max(0, range[1] - range[0]) : (processed?.totalDuration ?? 0);
  const rate = modality === "video" ? ABANDONED_VIDEO_TOKENS_PER_SECOND : ABANDONED_AUDIO_TOKENS_PER_SECOND;
  return text + Math.ceil(seconds * rate);
}

/** Build the caption wire-call descriptor from a resolved chain member. */
function toCaptionModelConfig(config: ModelChainEntry["config"]): CaptionModelConfig {
  const level = config.thinking_level;
  return {
    id: config.id, endpoint: config.endpoint, api_key: config.api_key,
    provider: config.provider ?? null, api: config.api,
    reasoning_effort: level === undefined ? undefined :
      config.thinking_level_map?.[level] ?? (level === "off" ? "none" : level),
    openrouter_routing: config.compat?.openrouter_routing,
  };
}

export interface InferenceClientOptions {
  modality: MediaModality;
  /**
   * Resolved caption model chain (spec MODEL-FALLBACK §2.3/§6): the referenced
   * `[models.*]` head plus its `fallback` members. The caption call runs through
   * `runFetchWithFallback` over the chain — connection, pricing, rate-limit group,
   * and per-model probe cap all live on each member's block (no separate
   * `model`/`costRates`/`rateLimitGroup` options any more). This is the headline
   * §2.2 case: cap an expensive caption model and fall to a cheap one transparently.
   */
  chain: ModelChainEntry[];
  prompt: string;
  maxChars: number;
  maxTokens: number;
  /**
   * LLM request scheduler (spec §5.4): when set, every caption inference attempt
   * acquires a slot in its member's rate-limit group (at `background` priority —
   * captioning sits on its own budget and needs no per-workload split, §9.4)
   * around the network call only, not the local media processing.
   */
  scheduler?: LlmScheduler;
  /** Budget availability by logical id (spec §3/§7) — skips an over-cap member. */
  isModelAvailable?: (logicalId: string) => boolean;
  imageProcessing?: ImageProcessingOptions;
  videoProcessing?: VideoProcessingOptions;
  audioProcessing?: AudioProcessingOptions;
  timeoutMs?: number;
  /**
   * Refusal rules for site `caption` (spec REFUSAL-HANDLING §8.1): a refused
   * caption is recorded and, when a rule matches, re-run on the rule's next
   * usable model. Absent = a refusal is a content failure, as before.
   */
  refusals?: FetchRefusalRouting;
  /** Bills a refused caption attempt (spec §10.3): the provider charged for it. */
  onRefusedAttempt?: (attempt: RefusedCaptionAttempt) => void;
  /**
   * Records an abandoned attempt (our timeout, or shutdown, cut a request that had
   * reached the wire): the provider may still bill it, so the consumer writes an
   * estimated ledger row. `usage` is the estimate (input from the request, output 0).
   */
  onAbandonedAttempt?: (attempt: AbandonedCaptionAttempt) => void;
  /**
   * Fallback logs (`model_fallback_resolved`, `llm_request_attempt_failed`,
   * `llm_request_fallover_served`) and `caption_attempt_abandoned`.
   */
  logger?: Logger;
}

/** An abandoned caption attempt's estimated billing (see `onAbandonedAttempt`). */
export interface AbandonedCaptionAttempt {
  model: string;
  logicalModelId: string;
  provider: string | null;
  cause: "timeout" | "shutdown";
  elapsedMs: number;
  usage: RawTokenUsage;
  cost: number;
  ref: string | null;
  timelineKey: string | null;
}

/**
 * The ledger row of an abandoned attempt: class `caption`, the member's logical id
 * (so period limits and the budget engine count it like any caption), `estimated`.
 */
export function abandonedAttemptUsageEvent(attempt: AbandonedCaptionAttempt): UsageEventInput {
  return {
    class: "caption",
    modelId: attempt.model,
    logicalModelId: attempt.logicalModelId,
    provider: attempt.provider,
    timelineKey: attempt.timelineKey,
    inputTokens: attempt.usage.input,
    outputTokens: attempt.usage.output,
    cacheReadTokens: attempt.usage.cacheRead,
    costUsd: attempt.cost,
    ref: attempt.ref,
    estimated: true,
  };
}

/** A refused caption attempt's billing (same fields as a {@link CaptionResponse}). */
export interface RefusedCaptionAttempt {
  model: string;
  logicalModelId: string;
  provider: string | null;
  usage: RawTokenUsage | null;
  cost: number | null;
}

export interface CaptionRequest {
  /**
   * A `[models.*]` key whose chain serves this call instead of the client's
   * (a soft-refusal rerun on a refusal rule's entry, spec REFUSAL-HANDLING
   * §5.2.3). Needs the client's `refusals` routing (its model table).
   */
  model?: string;
  /** What is captioned (e.g. the media asset id): on the fallback logs and an abandoned attempt's ledger row. */
  ref?: string;
  /** Timeline of the captioned media, for an abandoned attempt's ledger row. */
  timelineKey?: string | null;
  filePath: string;
  mimeType: string;
  filename: string;
  prompt?: string;
  /** Per-request caption length limit (the avatar caption's `max_chars`); default the client's. */
  maxChars?: number;
  startTime?: number;
  context?: "tool" | "pipeline";
  /**
   * YouTube segment override (spec YOUTUBE-VIDEO-UNDERSTANDING §7 T3): when set,
   * the file at `filePath` is a pre-cut segment — `startTime` is NOT applied to
   * `processVideoForInference` (preventing double-seek), and these values replace
   * the values computed by `processVideoForInference` so the existing truncation-
   * warning machinery reflects the real position in the full video.
   */
  youtubeSegment?: {
    processedRange: [number, number];
    totalDuration: number;
    truncated: boolean;
  };
}

export interface CaptionResponse {
  caption: string;
  /** Upstream wire model id of the member actually billed. */
  model: string;
  /** Logical id (config block name) of the billed member — for the ledger (spec MODEL-FALLBACK §2.2). */
  logicalModelId: string;
  /** pi-ai provider label for this caption call (from config), or null when unset. */
  provider: string | null;
  /** Provider-reported token usage (spec §6.1), or null when the gateway omits it. */
  usage: RawTokenUsage | null;
  /**
   * USD cost for this call (`computeUsageCost(...).total`), or null when usage is
   * unknown. May be 0 when usage is known but no cost rates are configured.
   */
  cost: number | null;
}

/**
 * Returns the startTime value that should be forwarded to processVideoForInference,
 * or undefined when none should be applied.
 *
 * For pre-cut YouTube segments the segment file already begins at the requested
 * offset, so re-applying startTime would double-seek (spec YOUTUBE-VIDEO-
 * UNDERSTANDING §7 T3 double-seek prevention).  In all other cases startTime is
 * forwarded as-is.
 *
 * Exported as a pure helper so the double-seek guard can be unit-tested without
 * spinning up an actual InferenceClient or real video files.
 */
export function effectiveStartTime(
  request: Pick<CaptionRequest, "startTime" | "youtubeSegment">,
): number | undefined {
  return request.startTime != null && !request.youtubeSegment
    ? request.startTime
    : undefined;
}

/**
 * Per-modality caption inference client. It does NOT cap concurrency: in-flight
 * caption calls are governed by the LLM scheduler's rate-limit-group admission
 * (`max_in_flight`, spec §9.4). The old per-modality `concurrency` knob (a
 * deprecated transitional alias) was removed — review issue #29.
 */
export class InferenceClient {
  private stopped = false;
  /**
   * Shutdown abort seam (#6). `stop()` aborts this; its signal is passed to the
   * scheduler `acquire` below so a queued caption waiter is rejected promptly at
   * shutdown instead of lingering until the next half-open probe window. Without
   * it, `captionPool.stop()` (which awaits in-flight workers) could stall for
   * up to one capped-backoff probe window during a caption-model outage, because only the
   * later `llmScheduler.stop()` would otherwise reject the queued waiter.
   */
  private readonly stopController = new AbortController();

  constructor(private readonly options: InferenceClientOptions) {}

  get modality(): MediaModality {
    return this.options.modality;
  }

  stop(): void {
    this.stopped = true;
    this.stopController.abort();
  }

  async caption(request: CaptionRequest): Promise<CaptionResponse> {
    if (this.stopped) throw new Error("InferenceClient is stopped");

    // Period-budget pre-check (spec MODEL-FALLBACK §7, review issue #2). Centralizes
    // the "caller refuses when ALL members over budget" refusal for EVERY caption
    // caller — the worker pool (which has its own pause gate) and the three on-demand
    // tool lanes (x_search captionOneImage, media, danbooru) which call caption()
    // directly with no budget gate of their own. runFetchWithFallback deprioritizes
    // over-budget members but never hard-refuses (it routes to the head with reason
    // "all-unhealthy" and still bills), so without this an all-over-budget chain
    // would execute a paid caption. Refuse BEFORE any paid work when no chain member
    // is available; mirrors the chain.some(...) tool-gate pattern in image-gen /
    // x_search. When isModelAvailable is absent (not wired), behavior is unchanged.
    const isAvailable = this.options.isModelAvailable;
    if (isAvailable && !this.options.chain.some((m) => isAvailable(m.logicalId))) {
      throw new Error(
        `caption:${this.options.modality} refused: every model in the caption fallback ` +
          `chain (${this.options.chain.map((m) => m.logicalId).join(", ")}) is over its period budget`,
      );
    }

    let processed: ProcessedMedia | undefined;
    let data: Buffer;
    let mimeType = request.mimeType;

    if (this.options.modality === "image" && this.options.imageProcessing) {
      processed = await processImageForInference(request.filePath, this.options.imageProcessing);
      try {
        data = await readFile(processed.path);
        mimeType = processed.mimeType;
      } finally {
        await cleanupProcessedImage(processed);
      }
    } else if (this.options.modality === "video" && this.options.videoProcessing) {
      const videoOpts = { ...this.options.videoProcessing };
      // For pre-cut YouTube segments, do NOT apply start_time: the segment file
      // already begins at the requested offset (double-seek prevention, §7 T3).
      const effStart = effectiveStartTime(request);
      if (effStart !== undefined) {
        videoOpts.startTime = effStart;
      }
      processed = await processVideoForInference(request.filePath, videoOpts);
      // For YouTube segments, override the processVideoForInference-computed
      // processedRange/totalDuration/truncated with synthesized values that reflect
      // the real position in the full video, so the truncation-warning machinery
      // (formatTruncationWarning below) emits the correct "47:12 … 5:00-7:00" form.
      if (request.youtubeSegment) {
        processed = {
          ...processed,
          processedRange: request.youtubeSegment.processedRange,
          totalDuration: request.youtubeSegment.totalDuration,
          truncated: request.youtubeSegment.truncated,
        };
      }
      try {
        data = await readFile(processed.path);
        mimeType = processed.mimeType;
      } finally {
        await unlink(processed.path).catch(() => {});
      }
    } else if (this.options.modality === "audio" && this.options.audioProcessing) {
      const audioOpts = { ...this.options.audioProcessing };
      if (request.startTime != null) audioOpts.startTime = request.startTime;
      processed = await processAudioForInference(request.filePath, audioOpts);
      try {
        data = await readFile(processed.path);
        mimeType = processed.mimeType;
      } finally {
        await unlink(processed.path).catch(() => {});
      }
    } else {
      data = await readFile(request.filePath);
    }

    // Transparent caption-model fallback (spec MODEL-FALLBACK §6) over the chain:
    // `runFetchWithFallback` owns per-attempt member selection, scheduler
    // admission (`background` priority, per-member group/health key — the same
    // (endpoint, model id) failure domain agent sessions use), both-axes
    // `noteOutcome` feeding, and the canary. Media processing above runs
    // unscheduled. The shutdown stop signal aborts admission + the in-flight
    // fetch; a stop-abort surfaces as an AbortError that runFetchWithFallback
    // treats as a NEUTRAL teardown (never a health-streak hit), so the pool's
    // stop() never stalls for a probe window during a caption-model outage.
    let billed: FetchChainMember | undefined;
    const prompt = request.prompt ?? this.options.prompt;
    const consumer = `caption:${this.options.modality}`;
    const chain =
      request.model && this.options.refusals
        ? resolveModelChain(request.model, this.options.refusals.models)
        : this.options.chain;
    const result = await runFetchWithRefusalRules(
      chain,
      {
        consumer,
        priority: "background",
        scheduler: this.options.scheduler,
        isModelAvailable: this.options.isModelAvailable,
        // Per-lane capability pre-filter (spec MODEL-FALLBACK §3/§6): drop chain
        // members that don't accept THIS lane's modality so a heterogeneous chain
        // never ships e.g. a video to an image-only fallback (worst case: a silent
        // 200 with a hallucinated caption). The head is retained by buildFetchChain.
        capability: (cfg) => cfg.input_modalities.includes(this.options.modality),
        probeBackoffMaxMs: (cfg) => cfg.llm_probe_backoff_max_ms,
        signal: this.stopController.signal,
        ...(this.options.logger ? { logger: this.options.logger } : {}),
        ...(request.ref !== undefined ? { ref: request.ref } : {}),
      },
      async (member) => {
        billed = member;
        // Stopped before the call: nothing reaches the wire, so nothing is abandoned.
        const sent = !this.stopController.signal.aborted;
        const attemptStartedAt = Date.now();
        try {
          const r = await describeMedia({
            modality: this.options.modality,
            data,
            mimeType,
            prompt,
            model: toCaptionModelConfig(member.config),
            maxChars: request.maxChars ?? this.options.maxChars,
            maxTokens: this.options.maxTokens,
            timeoutMs: this.options.timeoutMs,
            signal: this.stopController.signal,
          });
          return { ok: true as const, value: r };
        } catch (err) {
          // Our timeout, or the shutdown signal, cut a request already on the wire:
          // the provider may still finish and bill it, so record an estimate.
          const abandoned: "timeout" | "shutdown" | undefined =
            err instanceof CaptionTimeoutError ? "timeout" : sent && this.stopController.signal.aborted ? "shutdown" : undefined;
          if (abandoned) {
            this.recordAbandoned(member, abandoned, Date.now() - attemptStartedAt, consumer, prompt, processed, request);
          }
          // A stop-signal abort is a neutral teardown — let it propagate so the
          // helper classifies it `aborted` (never a streak hit). Other failures
          // map to content (deterministic 4xx) / environmental (fall over).
          if (this.stopController.signal.aborted) throw err;
          const message = err instanceof Error ? err.message : String(err);
          const status = extractStatus(message.toLowerCase());
          // Empty, incomplete, refused, and unsupported captions are content failures, not endpoint outages; keep them out of model health and do not retry them against another model.
          if (err instanceof CaptionContentError) {
            return { ok: false as const, kind: "content", status, error: err };
          }
          const kind = status === 400 || status === 413 || status === 422 ? "content" : "environmental";
          return { ok: false as const, kind, status, error: err, ...(abandoned ? { abandoned: true } : {}) };
        }
      },
      this.options.refusals,
      (member, error) => {
        const usage = error instanceof CaptionRefusalError ? error.usage : null;
        this.options.onRefusedAttempt?.({
          model: (error instanceof CaptionRefusalError ? error.refusal.wireModel : undefined) ?? member.config.id,
          logicalModelId: member.logicalId,
          provider: member.config.provider ?? null,
          usage,
          cost: usage ? computeUsageCost(costRatesOf(member.config), usage).total : null,
        });
      },
    );

    let caption = result.text;
    if (processed?.truncated && processed.processedRange && processed.totalDuration) {
      caption = formatTruncationWarning(caption, processed, request.context ?? "pipeline");
    }

    // Auxiliary cost (spec §5/§11): priced from the BILLED member's [models.*]
    // cost (spec MODEL-FALLBACK §2.3) when the provider reported usage. Cost is 0
    // (not null) when usage is known but the model has no cost block ("untracked").
    const usage = result.usage;
    const cost = usage ? computeUsageCost(billed ? costRatesOf(billed.config) : ZERO_RATES, usage).total : null;

    return {
      caption,
      model: result.model,
      logicalModelId: billed?.logicalId ?? result.model,
      provider: billed?.config.provider ?? null,
      usage,
      cost,
    };
  }

  /**
   * Log and bill an abandoned attempt (ARCHITECTURE.md §7a "Caption worker pool"):
   * `caption_attempt_abandoned` plus one estimated `caption` ledger row through
   * `onAbandonedAttempt` — input estimated from the request, output 0, priced at the
   * member's own rates. Best-effort: a recording failure never fails the caption.
   */
  private recordAbandoned(
    member: FetchChainMember,
    cause: "timeout" | "shutdown",
    elapsedMs: number,
    consumer: string,
    prompt: string,
    processed: ProcessedMedia | undefined,
    request: CaptionRequest,
  ): void {
    try {
      const input = estimateAbandonedCaptionInput(this.options.modality, prompt, processed);
      const usage: RawTokenUsage = { input, output: 0, cacheRead: 0, cacheWrite: 0 };
      const cost = computeUsageCost(costRatesOf(member.config), usage).total;
      this.options.logger?.warn("caption_attempt_abandoned", {
        consumer,
        ...(request.ref !== undefined ? { ref: request.ref } : {}),
        member: member.logicalId,
        model: member.config.id,
        cause,
        elapsedMs,
        inputTokens: input,
        outputTokens: 0,
        costUsd: cost,
        estimated: true,
      });
      this.options.onAbandonedAttempt?.({
        model: member.config.id,
        logicalModelId: member.logicalId,
        provider: member.config.provider ?? null,
        cause,
        elapsedMs,
        usage,
        cost,
        ref: request.ref ?? null,
        timelineKey: request.timelineKey ?? null,
      });
    } catch {
      /* billing is best-effort */
    }
  }
}

function formatTruncationWarning(caption: string, processed: ProcessedMedia, context: "tool" | "pipeline"): string {
  const [start, end] = processed.processedRange!;
  const total = processed.totalDuration!;
  const startFmt = formatTimestamp(start);
  const endFmt = formatTimestamp(end);
  const totalFmt = formatTimestamp(total);

  if (context === "tool") {
    return `Warning: media duration is ${totalFmt}. Only ${startFmt}-${endFmt} was processed (duration limit). Use start_time to analyze a different segment.\n\n${caption}`;
  }
  return `${caption}\n[processed ${startFmt}-${endFmt} of ${totalFmt} total; duration limit]`;
}

function formatTimestamp(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}
