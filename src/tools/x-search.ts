import { readFile, stat, unlink } from "node:fs/promises";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import type { Dispatcher } from "undici";
import { guardedFetch } from "./ssrf.js";
import { resolveWorkspacePath } from "./workspace.js";
import { buildProxyDispatcher, type FetchClient } from "../enrichment/fetch-client.js";
import type { FxTwitterClient } from "../fxtwitter/client.js";
import { parseXStatusUrl } from "../fxtwitter/url.js";
import { buildTweetDocument, type XFetchMediaItem } from "../fxtwitter/format.js";
import type { FxApiTweet } from "../fxtwitter/types.js";
import type { InferenceClient } from "../captioning/inference-client.js";
import { parseOpenAiUsage } from "../captioning/describe.js";
import { computeUsageCost, type CostRates, type RawTokenUsage } from "../agent/usage.js";
import {
  runFetchWithFallback,
  type ModelChainEntry,
  type FetchChainMember,
} from "../agent/model-fallback.js";
import { parseRetryAfterMs, type LlmScheduler } from "../agent/scheduler.js";
import { escapeXml, escapeAttr } from "../context/xml.js";
import { formatAgentTimestamp } from "../time/index.js";
import { sniffImageMime } from "../media/sniff.js";
import type { ToolUsageRecord } from "./image-gen.js";
import type { Logger } from "../observability/logger.js";

/**
 * `x_search` — Grok-as-subagent X.com search with native hydration & captioning.
 * Grok searches and reasons over X for the agent like a
 * sub-agent and returns a cited synthesis; miku then *grounds* that synthesis by
 * re-fetching the cited tweets through its own FxTwitter pipeline (verbatim text
 * + media) and captioning the top images inline — so a fabricated citation is
 * dropped and counted, and the persona actually "sees" the tweet images. Both
 * the Grok call and each inline caption land in the generic `tool_invocations`
 * ledger (subagent = billed; §7), and the tool degrades gracefully on every
 * failure path (§8). Output is ephemeral — session rollout only, like `x_fetch`;
 * nothing is persisted to `media_assets`/`link_previews` (§5).
 */

const X_SEARCH_USER_AGENT = "MikuAgent/0.1 (mikuswarm x_search)";
/** Hard cap on the OpenRouter JSON response body. A cited synthesis is small. */
const RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
/** Max images the model may attach to one Grok query (vision context, not corpus). */
const MAX_INPUT_IMAGES = 4;

const DEFAULT_SYSTEM_PROMPT = [
  "You are an X.com (Twitter) search subagent. You have live X search and an auxiliary general web search.",
  "X is the priority corpus; lean on web results only when they add value the X posts cannot.",
  "Always perform a live search and ground your answer in what you actually find — never answer from memory.",
  "If X has no relevant posts on the topic, say so plainly and do not fabricate posts, handles, or links.",
  "Structure your answer as: (1) a concise synthesis of what people are saying, then",
  "(2) the most relevant posts as a list, each with the author @handle, the date, and the post URL.",
  "Cite every post you reference with its real URL.",
].join(" ");

/** All-zero rates: usage captured, cost "untracked" (mirrors image-gen/captioning). */
const ZERO_COST_RATES: CostRates = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Per-model cost rates from a resolved `[models.*]` block (spec MODEL-FALLBACK §2.3). */
function costRatesOf(config: ModelChainEntry["config"]): CostRates {
  return config.cost
    ? {
        input: config.cost.input,
        output: config.cost.output,
        cacheRead: config.cost.cache_read,
        cacheWrite: config.cost.cache_write,
      }
    : ZERO_COST_RATES;
}

// ---------------------------------------------------------------------------
// Resolved configuration
// ---------------------------------------------------------------------------

/** Raw `[x_search]` config block (snake_case), as validated by the schema. */
export interface XSearchRawConfig {
  enabled?: boolean;
  // model/deep_model are `[models.*]` REFERENCES (spec MODEL-FALLBACK §2.3) —
  // connection + cost live on the referenced block, resolved at app wiring into
  // the fast/deep chains passed via XSearchToolContext.
  model?: string;
  deep_model?: string;
  timeout_ms?: number;
  cache_ttl_minutes?: number;
  hydrate_default?: number;
  hydrate_max?: number;
  caption_top?: number;
  source_text_chars?: number;
  enable_image_understanding?: boolean;
  enable_video_understanding?: boolean;
  system_prompt?: string;
}

interface ResolvedXSearchConfig {
  timeoutMs: number;
  cacheTtlMs: number;
  hydrateDefault: number;
  hydrateMax: number;
  captionTop: number;
  sourceTextChars: number;
  enableImageUnderstanding: boolean;
  enableVideoUnderstanding: boolean;
  systemPrompt: string;
}

/** Resolve the non-model `[x_search]` knobs into a fully-defaulted shape. */
export function resolveXSearchConfig(raw?: XSearchRawConfig): ResolvedXSearchConfig {
  return {
    timeoutMs: raw?.timeout_ms ?? 60_000,
    cacheTtlMs: Math.max(0, (raw?.cache_ttl_minutes ?? 10) * 60_000),
    hydrateDefault: raw?.hydrate_default ?? 5,
    hydrateMax: raw?.hydrate_max ?? 10,
    captionTop: raw?.caption_top ?? 4,
    sourceTextChars: raw?.source_text_chars ?? 600,
    enableImageUnderstanding: raw?.enable_image_understanding ?? true,
    enableVideoUnderstanding: raw?.enable_video_understanding ?? true,
    systemPrompt: (raw?.system_prompt ?? "").trim() || DEFAULT_SYSTEM_PROMPT,
  };
}

// ---------------------------------------------------------------------------
// Short-TTL Grok-result cache (§9)
// ---------------------------------------------------------------------------

/** The parsed, pre-hydration Grok result that the cache stores. */
export interface GrokResult {
  synthesis: string;
  /** Citation URLs in Grok's order, deduped. */
  citations: string[];
  usage: RawTokenUsage | null;
  /**
   * The USD charge the provider reported for this call (OpenRouter `usage.cost`),
   * when present. It includes search fees the per-token rates cannot see.
   */
  reportedCostUsd?: number;
  model: string;
}

/**
 * Process-lifetime cache keyed on the normalized query+filters+model, holding the
 * expensive Grok synthesis only (hydration/captioning are cheap to redo and media
 * URLs expire — §9). One instance is shared across sessions (constructed in
 * app.ts) so a reactive and a proactive session hitting the same topic dampen to
 * one Grok call. `nowMs` is injected so tests need not stub `Date.now`.
 */
export class GrokResultCache {
  private readonly entries = new Map<string, { expiresAt: number; result: GrokResult }>();

  constructor(private readonly ttlMs: number) {}

  get(key: string, nowMs: number): GrokResult | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.expiresAt <= nowMs) {
      this.entries.delete(key);
      return undefined;
    }
    return hit.result;
  }

  set(key: string, result: GrokResult, nowMs: number): void {
    if (this.ttlMs <= 0) return;
    this.entries.set(key, { expiresAt: nowMs + this.ttlMs, result });
  }
}

/** Normalize a cache key from the search inputs (whitespace-collapsed, sorted). */
export function buildCacheKey(input: {
  query: string;
  allowedHandles: string[];
  excludedHandles: string[];
  fromDate?: string;
  toDate?: string;
  model: string;
  images?: string[];
}): string {
  return JSON.stringify({
    q: input.query.trim().replace(/\s+/g, " ").toLowerCase(),
    a: [...input.allowedHandles].map((h) => h.toLowerCase()).sort(),
    x: [...input.excludedHandles].map((h) => h.toLowerCase()).sort(),
    f: input.fromDate ?? null,
    t: input.toDate ?? null,
    m: input.model,
    // Image identity is keyed on the *source string* (path/URL), order-preserving:
    // same query + same image refs within the short TTL dampens to one Grok call.
    i: input.images && input.images.length > 0 ? input.images : null,
  });
}

// ---------------------------------------------------------------------------
// Tool context + parameters
// ---------------------------------------------------------------------------

export interface XSearchToolContext {
  /** Raw `[x_search]` config block (non-model knobs only). */
  config: XSearchRawConfig;
  /**
   * Resolved fast/deep model chains (spec MODEL-FALLBACK §2.3/§6): each is the
   * referenced `[models.*]` head plus its `fallback` members, resolved at app
   * wiring. The Grok call runs through `runFetchWithFallback` over the chain.
   */
  fastChain: ModelChainEntry[];
  deepChain: ModelChainEntry[];
  /** §8a scheduler — admission + health per Grok attempt (was previously unadmitted). */
  scheduler?: LlmScheduler;
  /** Budget availability by logical id (spec §3/§7) — skips an over-cap member. */
  isModelAvailable?: (logicalId: string) => boolean;
  /** Agent workspace root — resolves local image paths passed via `images`. */
  workspaceRoot: string;
  /** Shared FxTwitter client (hydration), same instance x_fetch uses. */
  fxTwitterClient: FxTwitterClient;
  /** Recognized X status base-domains (built-ins + extra_status_hosts). */
  statusHosts: readonly string[];
  /** Image caption client (the `media` tool's image path), or undefined to skip captioning. */
  imageCaptionClient?: InferenceClient;
  /** Shared fetch client for downloading citation media to caption. */
  fetchClient: FetchClient;
  /** Hard fetch ceiling for media downloads. */
  downloadSizeLimit: number;
  /** Optional http(s) proxy applied to the Grok POST. */
  httpProxyUrl?: string;
  /** Fallback logs of the Grok call (attempt failures, fallovers). */
  logger?: Logger;
  /** Shared Grok-result cache (§9). */
  cache: GrokResultCache;
  /** Ambient agent session (ledger attribution). */
  agentSessionId?: string | null;
  /** Durable usage-ledger sink (§7); also feeds the in-memory cost lane. */
  recordToolUsage?: (record: ToolUsageRecord) => void;
  /**
   * Period-budget gate (spec USAGE-COST-LIMITS §6.3). Called with a member's
   * LOGICAL id; returns an agent-facing error message when a covering period rule
   * is over budget, else undefined. With fallback the call is refused only when
   * EVERY chain member is over budget. Absent = no period budgeting.
   */
  checkBudget?: (logicalModelId: string) => string | undefined;
  /** Clock injection for cache TTL + tookMs (defaults to Date.now). */
  now?: () => number;
}

interface XSearchParams {
  query: string;
  allowed_x_handles?: string[];
  excluded_x_handles?: string[];
  from_date?: string;
  to_date?: string;
  effort?: "fast" | "deep";
  hydrate?: number;
  images?: string[];
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createXSearchTool(context: XSearchToolContext): AgentTool {
  const config = resolveXSearchConfig(context.config);
  const dispatcher = buildProxyDispatcher(context.httpProxyUrl);
  const now = context.now ?? Date.now;

  return {
    name: "x_search",
    label: "X search",
    description:
      "Search X.com (Twitter) via Grok, which searches and reasons over X for you like a sub-agent. " +
      "Returns a cited synthesis plus the actual cited tweets (verbatim text + media), with the top images already " +
      "captioned. Grok can also pull in general web results when useful. Use this for DISCOVERY across X " +
      "(\"what are people saying about…\", \"find posts from @x about…\"); use `x_fetch` when you already have a " +
      "specific tweet URL. " +
      "You can also attach `images` so Grok visually recognizes what's in them and searches X/web for it — " +
      "a fallback for sourcing media when `find_source` (SauceNAO) comes up empty.",
    parameters: Type.Object({
      query: Type.String({
        minLength: 1,
        description: "The research task / question in natural language. Grok reasons over this and searches X for you.",
      }),
      allowed_x_handles: Type.Optional(Type.Array(Type.String(), {
        maxItems: 10,
        description: "Restrict the X search to these handles (max 10, without @). Mutually exclusive with excluded_x_handles.",
      })),
      excluded_x_handles: Type.Optional(Type.Array(Type.String(), {
        maxItems: 10,
        description: "Exclude these handles from the X search (max 10, without @). Mutually exclusive with allowed_x_handles.",
      })),
      from_date: Type.Optional(Type.String({ description: "Earliest post date, YYYY-MM-DD." })),
      to_date: Type.Optional(Type.String({ description: "Latest post date, YYYY-MM-DD." })),
      effort: Type.Optional(Type.Unsafe<"fast" | "deep">({
        type: "string",
        enum: ["fast", "deep"],
        description: "Depth/latency knob: 'fast' (default, quick non-reasoning) or 'deep' (slower reasoning model).",
      })),
      hydrate: Type.Optional(Type.Integer({
        minimum: 0,
        maximum: config.hydrateMax,
        description: `How many cited tweets to re-fetch verbatim via FxTwitter (default ${config.hydrateDefault}, cap ${config.hydrateMax}). 0 = synthesis + raw URLs only.`,
      })),
      images: Type.Optional(Type.Array(Type.String(), {
        maxItems: MAX_INPUT_IMAGES,
        description:
          `Attach up to ${MAX_INPUT_IMAGES} images (workspace paths or http(s) URLs) for Grok to SEE while searching. ` +
          "Grok recognizes what's in the image (character, artist, series, meme, scene) and searches X/web for it — " +
          "use this as a fallback for finding a media's source when `find_source` (SauceNAO) fails or returns nothing. " +
          "Note: this is visual recognition + text search, not a true reverse-image match.",
      })),
    }),
    execute: async (toolCallId, rawParams, agentSignal) => {
      const params = rawParams as XSearchParams;
      const query = params.query?.trim();
      if (!query) return textError("x_search requires a non-empty 'query'.");

      const allowedHandles = sanitizeHandles(params.allowed_x_handles);
      const excludedHandles = sanitizeHandles(params.excluded_x_handles);
      if (allowedHandles.length > 0 && excludedHandles.length > 0) {
        return textError("allowed_x_handles and excluded_x_handles are mutually exclusive — pass at most one.");
      }
      if (allowedHandles.length > 10) return textError("allowed_x_handles allows at most 10 handles.");
      if (excludedHandles.length > 10) return textError("excluded_x_handles allows at most 10 handles.");
      for (const d of [params.from_date, params.to_date]) {
        if (d !== undefined && !DATE_PATTERN.test(d)) {
          return textError(`Dates must be YYYY-MM-DD, got "${d}".`);
        }
      }
      const imageSources = sanitizeImageSources(params.images);
      if (imageSources.length > MAX_INPUT_IMAGES) {
        return textError(`images allows at most ${MAX_INPUT_IMAGES} items.`);
      }

      const effort: "fast" | "deep" = params.effort ?? "fast";
      const chain = effort === "deep" ? context.deepChain : context.fastChain;
      // The head logical id labels the cache key + logs; the member actually
      // billed is chosen per attempt by the fallback resolver.
      const model = chain[0]!.logicalId;
      const hydrate = Math.min(params.hydrate ?? config.hydrateDefault, config.hydrateMax);
      const enableVideo = config.enableVideoUnderstanding;

      const startMs = now();
      const cacheKey = buildCacheKey({
        query,
        allowedHandles,
        excludedHandles,
        fromDate: params.from_date,
        toDate: params.to_date,
        model,
        images: imageSources,
      });

      // 1) Grok call (cache → live). A cache hit makes no billable call, so it
      //    records no Grok ledger row; hydration/captioning still run fresh.
      let grok = context.cache.get(cacheKey, startMs);
      let cached = grok !== undefined;
      if (!grok) {
        // Period-budget gate (spec USAGE-COST-LIMITS §6.3): a cache HIT above is
        // free and always allowed; only the live (billable) Grok call is gated.
        // With fallback, the call is refused only when EVERY chain member is over
        // budget (a model-scoped cap on the head just falls to the next member, §7).
        if (context.checkBudget) {
          const available = chain.some((m) => !context.checkBudget!(m.logicalId));
          if (!available) {
            const msg = context.checkBudget(chain[0]!.logicalId);
            if (msg) return textError(msg);
          }
        }
        // Attached images become base64 data-URL blocks on the user turn (vision
        // context for source-finding — §10). A load failure is a clear error, not
        // a silent degrade: the model needs to know its image never reached Grok.
        let imageDataUrls: string[];
        try {
          imageDataUrls = await loadInputImages(context, imageSources);
        } catch (error) {
          return textError(`x_search could not load an attached image: ${errMessage(error)}`);
        }
        // Transparent Grok-tier fallback (spec MODEL-FALLBACK §6): the chain is
        // tried in order, the chosen member's endpoint/id/key/cost used per attempt.
        let live: GrokResult;
        let billed: FetchChainMember | undefined;
        // Set when any attempt hit the wall-clock timeout. Hanging up cancels the
        // streamed request, but the part of the search that already ran is billed,
        // so the error below tells the model not to pay for the same search again.
        let timedOut = false;
        try {
          live = await runFetchWithFallback<GrokResult>(
            chain,
            {
              consumer: `x_search:${effort}`,
              priority: "interactive",
              scheduler: context.scheduler,
              isModelAvailable: context.isModelAvailable,
              probeBackoffMaxMs: (cfg) => cfg.llm_probe_backoff_max_ms,
              signal: agentSignal,
              ...(context.logger ? { logger: context.logger } : {}),
              ...(context.agentSessionId ? { sessionId: context.agentSessionId } : {}),
            },
            async (member) => {
              billed = member;
              const body = buildGrokRequestBody({
                model: member.config.id,
                query,
                systemPrompt: config.systemPrompt,
                allowedHandles,
                excludedHandles,
                fromDate: params.from_date,
                toDate: params.to_date,
                enableImageUnderstanding: config.enableImageUnderstanding,
                enableVideoUnderstanding: enableVideo,
                imageDataUrls,
              });
              // postGrok throws an AbortError on agent-signal cancellation so the
              // helper's neutral branch fires (no health hit, clean teardown — §9);
              // an HTTP/parse/timeout failure comes back as a tagged `{ error }`
              // carrying the status so 4xx maps to content (never falls over).
              const result = await postGrok({
                url: `${member.config.endpoint.replace(/\/+$/, "")}/chat/completions`,
                apiKey: member.config.api_key,
                body,
                dispatcher,
                timeoutMs: config.timeoutMs,
                signal: agentSignal,
              });
              if ("error" in result) {
                if (result.timedOut) timedOut = true;
                // A 400/413/422 is THIS request's content (deterministic on
                // replay) and never falls over or marks the head unhealthy (§9);
                // every other failure (5xx/timeout/parse/reset) is environmental.
                const kind =
                  result.status === 400 || result.status === 413 || result.status === 422
                    ? "content"
                    : "environmental";
                return {
                  ok: false,
                  kind,
                  status: result.status,
                  retryAfterMs: result.retryAfterMs,
                  error: new Error(result.error),
                };
              }
              return { ok: true, value: result };
            },
          );
        } catch (error) {
          // An agent-signal abort is a neutral cancellation, not a tool failure:
          // rethrow it so the cancelled turn unwinds cleanly rather than surfacing
          // a spurious "X search failed" (the helper already skipped the health
          // feed + fall over for it — spec MODEL-FALLBACK §9).
          if (error instanceof Error && error.name === "AbortError") throw error;
          if (timedOut) return textError(timeoutErrorText(model, config.timeoutMs));
          return textError(`X search failed (model ${model}): ${errMessage(error)}`);
        }
        grok = live;
        cached = false;
        context.cache.set(cacheKey, grok, now());

        // Grok-call ledger row (§7): one billable subagent call, attributed to the
        // member actually billed (its wire id + logical id + cost). Usage may be
        // null (gateway omitted it) — then nothing is recorded. Never throws.
        if (billed) {
          recordGrokUsage(context, {
            toolCallId,
            modelId: billed.config.id,
            logicalModelId: billed.logicalId,
            usage: grok.usage,
            reportedCostUsd: grok.reportedCostUsd,
            costRates: costRatesOf(billed.config),
          });
        }
      }

      // 2) Hydrate citations via FxTwitter (§5). Drop+count unreachable/non-X
      //    citations as an anti-hallucination signal.
      const sources: HydratedSource[] = [];
      let dropped = 0;
      if (hydrate > 0) {
        // Citations that don't parse as an x.com status at all (a non-X link, or a
        // fabricated/garbled URL) are dropped+counted — an anti-hallucination
        // signal (§5). Duplicate citations of the SAME tweet collapse silently
        // (they resolve to one hydrated source, not a drop); refs beyond the
        // `hydrate` cap are simply not fetched, also not a drop.
        const parsableCount = grok.citations.filter((c) => parseXStatusUrl(c, context.statusHosts)).length;
        dropped += grok.citations.length - parsableCount;
        const refs = dedupeStatusRefs(grok.citations, context.statusHosts);
        for (const ref of refs.slice(0, hydrate)) {
          try {
            const tweet = await context.fxTwitterClient.fetchStatus(ref.statusId, ref.screenName);
            sources.push(buildSource(ref.requestedUrl, tweet, config.sourceTextChars));
          } catch {
            dropped += 1; // unreachable / fabricated → dropped, counted (§5)
          }
        }
      }

      // 3) Caption the first `caption_top` images across the hydrated tweets,
      //    in order (§5). Inline-lane captioning, ephemeral (no media_assets).
      let captionedCount = 0;
      if (config.captionTop > 0 && context.imageCaptionClient && sources.length > 0) {
        captionedCount = await captionTopImages(context, sources, config.captionTop, { toolCallId });
      }

      // 4) Assemble output (§3).
      const tookMs = now() - startMs;
      const text = renderOutput({
        synthesis: grok.synthesis,
        sources,
        citationCount: grok.citations.length,
        hydrated: sources.length,
        dropped,
        captionedCount,
        hydrate,
        cached,
      });

      return {
        content: [{ type: "text" as const, text }],
        details: {
          query,
          model,
          effort,
          cached,
          tookMs,
          imageCount: imageSources.length,
          droppedCitations: dropped,
          captionedCount,
          citations: grok.citations.map((url) => {
            const src = sources.find((s) => s.requestedUrl === url || s.canonicalUrl === url);
            return {
              url,
              handle: src?.handle ?? null,
              date: src?.dateMs ? formatAgentTimestamp(src.dateMs) : null,
              hydrated: Boolean(src),
              text: src?.text,
              media: src?.media.map((m) => ({ kind: m.kind, url: m.url, caption: m.caption ?? null })),
            };
          }),
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Grok request building
// ---------------------------------------------------------------------------

/**
 * Build the OpenRouter chat-completions body (§2). `x_search_filter` is emitted
 * only when it carries a field; the `web` plugin leaves Grok's web_search on
 * alongside x_search (§2 corpus note). `allowed`/`excluded` handles are mutually
 * exclusive (validated upstream) — at most one is set.
 */
export function buildGrokRequestBody(input: {
  model: string;
  query: string;
  systemPrompt: string;
  allowedHandles: string[];
  excludedHandles: string[];
  fromDate?: string;
  toDate?: string;
  enableImageUnderstanding: boolean;
  enableVideoUnderstanding: boolean;
  /** Base64 `data:` URLs for images the agent attached (vision context). */
  imageDataUrls?: string[];
}): Record<string, unknown> {
  const filter: Record<string, unknown> = {
    enable_image_understanding: input.enableImageUnderstanding,
    enable_video_understanding: input.enableVideoUnderstanding,
  };
  if (input.allowedHandles.length > 0) filter.allowed_x_handles = input.allowedHandles;
  if (input.excludedHandles.length > 0) filter.excluded_x_handles = input.excludedHandles;
  if (input.fromDate) filter.from_date = input.fromDate;
  if (input.toDate) filter.to_date = input.toDate;

  // Text-only → scalar string content (unchanged). With images, the user turn
  // becomes a multimodal content-block array (text first, then image_url blocks)
  // — the standard OpenRouter/Grok vision shape (§10).
  const userContent =
    input.imageDataUrls && input.imageDataUrls.length > 0
      ? [
          { type: "text", text: input.query },
          ...input.imageDataUrls.map((url) => ({ type: "image_url", image_url: { url } })),
        ]
      : input.query;

  return {
    model: input.model,
    messages: [
      { role: "system", content: input.systemPrompt },
      { role: "user", content: userContent },
    ],
    plugins: [{ id: "web" }],
    x_search_filter: filter,
    // Streamed so that hanging up actually stops the search: OpenRouter cancels a
    // streamed request when the connection closes (for providers that support it,
    // xAI included) and stops billing, while a non-streamed one runs to completion
    // and is billed in full. Usage arrives on the final chunk.
    stream: true,
    stream_options: { include_usage: true },
  };
}

// ---------------------------------------------------------------------------
// Grok HTTP + response parsing
// ---------------------------------------------------------------------------

/** Minimal shape of the OpenRouter chat-completions response we read from. */
interface OpenRouterResponse {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }>;
      annotations?: unknown[];
    };
  }>;
  citations?: unknown[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    /** OpenRouter's billed USD for the call, search fees included. */
    cost?: number;
  };
}

/** One OpenRouter chat-completions SSE chunk (only the fields we read). */
interface OpenRouterStreamChunk {
  choices?: Array<{ delta?: { content?: string | null; annotations?: unknown[] } }>;
  citations?: unknown[];
  usage?: OpenRouterResponse["usage"];
  error?: { code?: number | string; message?: string };
}

/**
 * Tagged failure of a Grok POST. `status` rides along (when known) so the caller
 * maps a deterministic 4xx (400/413/422) to a content failure that never falls
 * over or marks the head unhealthy (spec MODEL-FALLBACK §9); every other failure
 * is environmental. An agent-signal abort is NOT a `{ error }` — `postGrok`
 * THROWS an `AbortError` so the fallback helper's neutral teardown branch fires
 * (no streak hit, clean cancellation), mirroring the captioning/embedding
 * siblings' `if (signal.aborted) throw err`.
 */
interface GrokPostError {
  error: string;
  /** The wall-clock timeout fired (the request may still complete and bill upstream). */
  timedOut?: boolean;
  status?: number;
  retryAfterMs?: number;
}

async function postGrok(input: {
  url: string;
  apiKey: string;
  body: Record<string, unknown>;
  dispatcher: Dispatcher | undefined;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<GrokResult | GrokPostError> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  // Compose the agent's abort signal with the wall-clock timeout so a cancelled
  // turn or a slow reasoning search both abort the request promptly.
  const onAgentAbort = () => controller.abort();
  if (input.signal) {
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener("abort", onAgentAbort, { once: true });
  }
  // Both stay armed until the body is fully read, not just the headers: a stream
  // sends its headers at once, so disarming there would leave the search unbounded.
  try {
    return await exchangeGrok(input, controller);
  } finally {
    clearTimeout(timer);
    if (input.signal) input.signal.removeEventListener("abort", onAgentAbort);
  }
}

async function exchangeGrok(
  input: { url: string; apiKey: string; body: Record<string, unknown>; dispatcher: Dispatcher | undefined; timeoutMs: number; signal?: AbortSignal },
  controller: AbortController,
): Promise<GrokResult | GrokPostError> {
  let response: Response;
  try {
    // Routes through the shared egress chokepoint (per-host limiter + 429/503
    // backoff). The OpenRouter host is trusted operator infra, so the SSRF
    // address guard never trips on it; the per-host limiter is the relevant part.
    response = await guardedFetch(input.url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream, application/json",
        "user-agent": X_SEARCH_USER_AGENT,
        authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify(input.body),
      dispatcher: input.dispatcher,
    });
  } catch (error) {
    if ((error as { name?: string })?.name === "AbortError") {
      // An agent-signal abort is a neutral teardown — rethrow the AbortError so
      // the helper classifies the cancellation neutral (never a health signal,
      // no fall over). A bare wall-clock timeout (signal not aborted) is
      // environmental and falls over to the next member.
      if (input.signal?.aborted) throw abortError();
      return { error: `timed out after ${input.timeoutMs}ms`, timedOut: true };
    }
    return { error: errMessage(error) };
  }

  if (!response.ok) {
    const snippet = await safeReadText(response);
    return {
      error: `HTTP ${response.status}${snippet ? ` (${snippet})` : ""}`,
      status: response.status,
      retryAfterMs: parseRetryAfterMs(response.headers),
    };
  }
  let parsed: OpenRouterResponse;
  try {
    // A gateway that ignores `stream` answers with plain JSON; accept either.
    parsed = isJsonResponse(response)
      ? ((await readJsonCapped(response, controller)) as OpenRouterResponse)
      : await readGrokStream(response, controller);
  } catch (error) {
    if ((error as { name?: string })?.name === "AbortError") {
      if (input.signal?.aborted) throw abortError();
      return { error: `timed out after ${input.timeoutMs}ms`, timedOut: true };
    }
    if (error instanceof GrokStreamError) return { error: error.message, status: error.status };
    return { error: `unreadable response: ${errMessage(error)}` };
  }

  const synthesis = extractSynthesis(parsed);
  const citations = extractCitations(parsed);
  const reportedCost = parsed.usage?.cost;
  return {
    synthesis,
    citations,
    usage: parseOpenAiUsage(parsed.usage),
    ...(typeof reportedCost === "number" && Number.isFinite(reportedCost) && reportedCost >= 0
      ? { reportedCostUsd: reportedCost }
      : {}),
    model: input.body.model as string,
  };
}

/**
 * The agent-facing result of a timed-out search. The search that ran before the
 * timeout is still billed, and an immediate retry usually pays for the same slow
 * search again and times out the same way.
 */
export function timeoutErrorText(model: string, timeoutMs: number): string {
  return (
    `X search timed out after ${Math.round(timeoutMs / 1000)}s (model ${model}). ` +
    "The part of the search that ran before the timeout was still charged. " +
    "Do not retry this search or a reworded version of it in this turn; " +
    "answer without it and tell the user the search timed out."
  );
}

/** A neutral abort error whose `name` the fallback helper keys on (spec §9). */
function abortError(): Error {
  const err = new Error("request aborted");
  err.name = "AbortError";
  return err;
}

/** Flatten the assistant message content into plain text. */
export function extractSynthesis(payload: OpenRouterResponse): string {
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((b): b is { type: string; text: string } => typeof b?.text === "string")
      .map((b) => b.text)
      .join("")
      .trim();
  }
  return "";
}

/**
 * Extract citation URLs, tolerating both response shapes (§2): message
 * `annotations` of type `url_citation` (nested `url_citation.url` or a flat
 * `url`) and/or a top-level `citations` array (strings or `{url}`). Deduped,
 * order-preserving. Returns [] when there are no citations.
 */
export function extractCitations(payload: OpenRouterResponse): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown) => {
    const url = typeof raw === "string" ? raw.trim() : "";
    if (!url || seen.has(url)) return;
    seen.add(url);
    urls.push(url);
  };

  const annotations = payload.choices?.[0]?.message?.annotations;
  if (Array.isArray(annotations)) {
    for (const a of annotations) {
      if (!a || typeof a !== "object") continue;
      const ann = a as { type?: string; url?: unknown; url_citation?: { url?: unknown } };
      if (ann.type && ann.type !== "url_citation") continue;
      push(ann.url_citation?.url ?? ann.url);
    }
  }

  if (Array.isArray(payload.citations)) {
    for (const c of payload.citations) {
      if (typeof c === "string") push(c);
      else if (c && typeof c === "object") push((c as { url?: unknown }).url);
    }
  }

  return urls;
}

// ---------------------------------------------------------------------------
// Hydration (§5)
// ---------------------------------------------------------------------------

interface SourceMedia {
  kind: XFetchMediaItem["kind"];
  url: string;
  width?: number;
  height?: number;
  caption?: string;
}

interface HydratedSource {
  /** The citation URL Grok emitted (for matching back into details). */
  requestedUrl: string;
  canonicalUrl: string;
  handle?: string;
  dateMs?: number;
  /** Verbatim, untrusted tweet-authored text (windowed). */
  text: string;
  media: SourceMedia[];
}

interface ParsedCitationRef {
  statusId: string;
  screenName?: string;
  canonicalUrl: string;
  requestedUrl: string;
}

/** Keep only parsable x.com status citations, deduped by status id, in order. */
function dedupeStatusRefs(citations: string[], statusHosts: readonly string[]): ParsedCitationRef[] {
  const refs: ParsedCitationRef[] = [];
  const seen = new Set<string>();
  for (const url of citations) {
    const parsed = parseXStatusUrl(url, statusHosts);
    if (!parsed) continue;
    if (seen.has(parsed.statusId)) continue;
    seen.add(parsed.statusId);
    refs.push({
      statusId: parsed.statusId,
      screenName: parsed.screenName,
      canonicalUrl: parsed.canonicalUrl,
      requestedUrl: url,
    });
  }
  return refs;
}

function buildSource(requestedUrl: string, tweet: FxApiTweet, sourceTextChars: number): HydratedSource {
  const doc = buildTweetDocument(tweet, 32_768);
  const handle = tweet.author?.screen_name?.toLowerCase();
  const canonicalUrl = tweet.url ?? requestedUrl;
  return {
    requestedUrl,
    canonicalUrl,
    handle,
    dateMs: typeof tweet.created_timestamp === "number" ? tweet.created_timestamp * 1000 : undefined,
    text: tweetVerbatim(tweet, sourceTextChars),
    media: doc.media.map((m) => ({ kind: m.kind, url: m.url, width: m.width, height: m.height })),
  };
}

/** Assemble the untrusted, tweet-authored body (text + community note + quote). */
function tweetVerbatim(tweet: FxApiTweet, maxChars: number): string {
  const parts: string[] = [];
  if (tweet.text) parts.push(tweet.text);
  if (tweet.community_note) parts.push(`[Community note] ${tweet.community_note}`);
  if (tweet.quote?.text) {
    const qh = tweet.quote.author?.screen_name ? `@${tweet.quote.author.screen_name}` : "a quoted post";
    parts.push(`↳ Quoting ${qh}: ${tweet.quote.text}`);
  }
  let text = parts.join("\n\n");
  if (text.length > maxChars) text = `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  return text || "(no text)";
}

// ---------------------------------------------------------------------------
// Captioning (§5) — inline tool lane, ephemeral
// ---------------------------------------------------------------------------

/**
 * Caption the first `cap` photos across the hydrated sources, in order, inlining
 * the caption onto each media item. Per-item failures degrade silently (the
 * media is still listed). Each caption is recorded in the `tool_invocations`
 * ledger (§7). Returns the number of images actually captioned.
 */
async function captionTopImages(
  context: XSearchToolContext,
  sources: HydratedSource[],
  cap: number,
  meta: { toolCallId: string | null },
): Promise<number> {
  const client = context.imageCaptionClient;
  if (!client) return 0;
  let captioned = 0;
  for (const source of sources) {
    for (const item of source.media) {
      if (captioned >= cap) return captioned;
      if (item.kind !== "photo") continue;
      const caption = await captionOneImage(context, client, item.url, meta);
      if (caption) {
        item.caption = caption;
        captioned += 1;
      }
    }
  }
  return captioned;
}

async function captionOneImage(
  context: XSearchToolContext,
  client: InferenceClient,
  url: string,
  meta: { toolCallId: string | null },
): Promise<string | undefined> {
  let fetched: Awaited<ReturnType<FetchClient["fetch"]>> | undefined;
  try {
    fetched = await context.fetchClient.fetch(url, { maxBytes: context.downloadSizeLimit });
    if (fetched.statusCode < 200 || fetched.statusCode >= 300) return undefined;
    const mimeType = fetched.contentType?.split(";")[0]?.trim() || "image/jpeg";
    // Exact path the `media` tool uses (context:"tool"); the image client applies
    // its own conditioning + scheduler admission internally.
    const result = await client.caption({ filePath: fetched.path, mimeType, filename: url, context: "tool" });
    // Caption ledger row (§7): the InferenceClient already computed usage + cost.
    if (result.usage && context.recordToolUsage) {
      const statusId = url.match(/\/(\d+)(?:[/?#]|$)/)?.[1] ?? "?";
      try {
        context.recordToolUsage({
          agentSessionId: context.agentSessionId ?? null,
          toolName: "x_search",
          toolCallId: meta.toolCallId,
          modelId: result.model,
          // The billed member's block name (its fallback may have chosen a
          // different member than the head) — groups caption spend under the
          // logical id like the Grok row, not the upstream wire id.
          logicalModelId: result.logicalModelId,
          provider: "openrouter",
          usage: result.usage,
          cost: result.cost ?? 0,
          ref: `caption:${statusId}`,
        });
      } catch {
        /* ledger is observability — never fail the tool */
      }
    }
    return result.caption;
  } catch {
    return undefined; // per-item degrade (§8)
  } finally {
    if (fetched) await unlink(fetched.path).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Usage ledger (§7)
// ---------------------------------------------------------------------------

function recordGrokUsage(
  context: XSearchToolContext,
  input: {
    toolCallId: string | null;
    modelId: string;
    logicalModelId: string;
    usage: RawTokenUsage | null;
    reportedCostUsd?: number;
    costRates: CostRates;
  },
): void {
  if (!input.usage || !context.recordToolUsage) return;
  // Prefer the provider's own charge: Grok's server-side searches carry per-search
  // fees that token rates miss (measured ~30% of a call), and a budget cap fed the
  // token-rate figure would let real spend run well past its limit.
  const cost = input.reportedCostUsd ?? computeUsageCost(input.costRates, input.usage).total;
  try {
    context.recordToolUsage({
      agentSessionId: context.agentSessionId ?? null,
      toolName: "x_search",
      toolCallId: input.toolCallId,
      modelId: input.modelId,
      logicalModelId: input.logicalModelId,
      provider: "openrouter",
      usage: input.usage,
      cost,
      ref: "grok",
    });
  } catch {
    /* ledger is observability — never fail the tool */
  }
}

// ---------------------------------------------------------------------------
// Output rendering (§3 / §6)
// ---------------------------------------------------------------------------

function renderOutput(input: {
  synthesis: string;
  sources: HydratedSource[];
  citationCount: number;
  hydrated: number;
  dropped: number;
  captionedCount: number;
  hydrate: number;
  cached: boolean;
}): string {
  const blocks: string[] = [];

  // Synthesis (untrusted — Grok summarised hostile tweet text).
  const synthesis = input.synthesis || "(Grok returned no synthesis.)";
  blocks.push(
    `<untrusted_x_search source="grok-synthesis">\n${escapeXml(synthesis)}\n</untrusted_x_search>`,
  );

  // Sources.
  if (input.sources.length > 0) {
    const sourceBlocks: string[] = ["## Sources"];
    let uncaptionedMedia = false;
    input.sources.forEach((source, i) => {
      const handle = source.handle ? `@${source.handle}` : "(unknown)";
      const date = source.dateMs ? formatAgentTimestamp(source.dateMs) : "(no date)";
      sourceBlocks.push("", `[${i + 1}] ${handle} · ${date} · ${source.canonicalUrl}`);
      sourceBlocks.push(
        `<untrusted_x_search source="tweet" handle="${escapeAttr(source.handle ?? "")}" url="${escapeAttr(source.canonicalUrl)}">`,
        escapeXml(source.text),
        `</untrusted_x_search>`,
      );
      if (source.media.length > 0) {
        sourceBlocks.push("Media:");
        for (const m of source.media) {
          const dims = m.width && m.height ? ` ${m.width}x${m.height}` : "";
          if (m.caption) {
            // Caption WE generated — trusted, not wrapped.
            sourceBlocks.push(`  - ${m.kind}${dims} — ${m.caption}`);
          } else {
            uncaptionedMedia = true;
            sourceBlocks.push(`  - ${m.kind}${dims} — ${m.url}`);
          }
        }
      }
    });
    if (uncaptionedMedia) {
      sourceBlocks.push(
        "",
        "To caption or inspect the uncaptioned media above, call the `media` tool with those URLs (up to 20 at once).",
      );
    }
    blocks.push(sourceBlocks.join("\n"));
  }

  // Coverage line (trusted; surfaces grounding honestly — §3).
  blocks.push(coverageLine(input));

  return blocks.join("\n\n");
}

function coverageLine(input: {
  citationCount: number;
  hydrated: number;
  dropped: number;
  captionedCount: number;
  hydrate: number;
  cached: boolean;
}): string {
  const parts: string[] = [`Grok cited ${input.citationCount} ${plural(input.citationCount, "post")}`];
  if (input.hydrate === 0) {
    parts.push("hydration disabled (hydrate=0)");
  } else {
    parts.push(`hydrated ${input.hydrated}`);
    if (input.dropped > 0) {
      parts.push(`${input.dropped} ${plural(input.dropped, "citation")} unreachable (dropped)`);
    }
    parts.push(`captioned ${input.captionedCount} ${plural(input.captionedCount, "image")}`);
  }
  let line = parts.join("; ") + ".";
  if (input.cached) line += " (Grok synthesis served from cache.)";
  return line;
}

function plural(n: number, word: string): string {
  return n === 1 ? word : `${word}s`;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function sanitizeHandles(handles: string[] | undefined): string[] {
  if (!handles) return [];
  return handles
    .map((h) => h.trim().replace(/^@+/, ""))
    .filter((h) => h.length > 0);
}

function sanitizeImageSources(images: string[] | undefined): string[] {
  if (!images) return [];
  return images.map((s) => s.trim()).filter((s) => s.length > 0);
}

function isHttpUrl(value: string): boolean {
  return value.startsWith("http://") || value.startsWith("https://");
}

/**
 * Load attached images (workspace paths or http(s) URLs) into base64 `data:`
 * URLs, in order. URLs go through the shared `fetchClient` (per-host limiter +
 * `downloadSizeLimit`); local paths are confined to the workspace by
 * `resolveWorkspacePath` and size-capped via `stat`. Sniffs the MIME from the
 * URL content-type or the magic bytes, falling back to the extension. Throws on
 * the first failure so the caller can surface a clear error (the image never
 * reached Grok).
 */
async function loadInputImages(context: XSearchToolContext, sources: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const source of sources) {
    out.push(await loadInputImage(context, source));
  }
  return out;
}

async function loadInputImage(context: XSearchToolContext, source: string): Promise<string> {
  if (isHttpUrl(source)) {
    const fetched = await context.fetchClient.fetch(source, { maxBytes: context.downloadSizeLimit });
    try {
      if (fetched.statusCode < 200 || fetched.statusCode >= 300) {
        throw new Error(`${source} → HTTP ${fetched.statusCode}`);
      }
      const bytes = await readFile(fetched.path);
      const ct = fetched.contentType?.split(";")[0]?.trim().toLowerCase();
      const mime = sniffImageMime(bytes) ?? (ct && ct.startsWith("image/") ? ct : detectImageMime(bytes, source));
      return `data:${mime};base64,${bytes.toString("base64")}`;
    } finally {
      await unlink(fetched.path).catch(() => {});
    }
  }
  const absolute = resolveWorkspacePath(context.workspaceRoot, source);
  const info = await stat(absolute);
  if (info.size > context.downloadSizeLimit) {
    throw new Error(`${source} too large: ${info.size} > ${context.downloadSizeLimit} bytes`);
  }
  const bytes = await readFile(absolute);
  return `data:${detectImageMime(bytes, source)};base64,${bytes.toString("base64")}`;
}

/** Detect an image MIME from magic bytes, falling back to the extension (then JPEG). */
function detectImageMime(bytes: Buffer, source: string): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes.subarray(1, 4).toString() === "PNG") return "image/png";
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString() === "GIF8") return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") {
    return "image/webp";
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString() === "ftyp") {
    const brand = bytes.subarray(8, 12).toString();
    if (brand === "avif" || brand === "avis") return "image/avif";
  }
  const ext = source.split(/[?#]/)[0].split(".").pop()?.toLowerCase();
  const map: Record<string, string> = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
    webp: "image/webp", bmp: "image/bmp", avif: "image/avif", tiff: "image/tiff",
  };
  return map[ext ?? ""] ?? "image/jpeg";
}

async function readJsonCapped(response: Response, controller: AbortController): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > RESPONSE_MAX_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`response too large: declared content-length ${declared} > ${RESPONSE_MAX_BYTES} bytes`);
  }
  const reader = response.body?.getReader();
  if (!reader) return response.json();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > RESPONSE_MAX_BYTES) {
      controller.abort();
      throw new Error(`response exceeded ${RESPONSE_MAX_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8"));
}

function isJsonResponse(response: Response): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().includes("application/json");
}

/** An error the provider reported inside an already-open stream. */
class GrokStreamError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GrokStreamError";
  }
}

/**
 * Read an OpenRouter chat-completions SSE stream into the same shape as a
 * non-streamed response: the content deltas joined, `url_citation` annotations
 * and top-level `citations` collected, and `usage` taken from the final chunk.
 * Comment lines (OpenRouter's keep-alive while the search runs) are skipped. An
 * `error` object in a chunk ends the read with a {@link GrokStreamError}.
 */
async function readGrokStream(response: Response, controller: AbortController): Promise<OpenRouterResponse> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("empty response body");
  const decoder = new TextDecoder();
  let content = "";
  const annotations: unknown[] = [];
  let citations: unknown[] | undefined;
  let usage: OpenRouterResponse["usage"];
  let buffered = "";
  let total = 0;
  let done = false;

  const handleLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith("data:")) return; // comments, event:/id: fields, blank separators
    const data = line.slice(5).trim();
    if (data === "") return;
    if (data === "[DONE]") {
      done = true;
      return;
    }
    const chunk = JSON.parse(data) as OpenRouterStreamChunk;
    if (chunk.error) {
      const code = typeof chunk.error.code === "number" ? chunk.error.code : undefined;
      throw new GrokStreamError(`stream error${code ? ` ${code}` : ""}: ${chunk.error.message ?? "unknown"}`, code);
    }
    const delta = chunk.choices?.[0]?.delta;
    if (typeof delta?.content === "string") content += delta.content;
    if (Array.isArray(delta?.annotations)) annotations.push(...delta.annotations);
    if (Array.isArray(chunk.citations)) citations = chunk.citations;
    if (chunk.usage) usage = chunk.usage;
  };

  while (!done) {
    const { value, done: ended } = await reader.read();
    if (ended) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > RESPONSE_MAX_BYTES) {
      controller.abort();
      throw new Error(`response exceeded ${RESPONSE_MAX_BYTES} bytes`);
    }
    buffered += decoder.decode(value, { stream: true });
    let newline = buffered.indexOf("\n");
    while (newline !== -1 && !done) {
      handleLine(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
  }
  if (!done) {
    buffered += decoder.decode();
    if (buffered.length > 0) handleLine(buffered);
  }
  // Nothing more to read once [DONE] arrives; release the connection.
  await reader.cancel().catch(() => {});
  return {
    choices: [{ message: { content, annotations } }],
    ...(citations ? { citations } : {}),
    ...(usage ? { usage } : {}),
  };
}

async function safeReadText(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    return text ? text.slice(0, 300) : "";
  } catch {
    return "";
  }
}

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function textError(message: string) {
  return {
    content: [{ type: "text" as const, text: `error: ${message}` }],
    details: { error: message },
  };
}
