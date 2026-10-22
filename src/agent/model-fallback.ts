import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { AppConfig } from "../config/index.js";
import type { Logger } from "../observability/logger.js";
import {
  modelHealthKey,
  withSchedulerAdmission,
  type LlmScheduler,
  type ModelProber,
  type PriorityClass,
  type SlotShare,
} from "./scheduler.js";
import { extractStatus, getRequestAttemptState } from "./request-retry.js";
import { withImageCap } from "./image-cap.js";

// =============================================================================
// Transparent model fallback (spec MODEL-FALLBACK).
//
// A logical model `X` with a fallback chain `[X, Y, Z]` is a COMPOSITE model:
// a request to `X` is served by the first chain member that is up, and the
// caller never sees that `X` was unavailable. Fallback lives BELOW the
// failure-handling layer — resolution runs per Layer-0 attempt, inside the
// composed `streamFn` — so each attempt re-resolves the model, and the §8
// per-class wall-clock budgets now bound the COMPOSITE (§1).
//
// This module is the one shared helper (spec §3/§6): build time does only what
// must be fixed once (capability pre-filter, per-member operative windows + max,
// per-candidate dispatch pipelines), and the returned `streamFn` chooses one
// member per attempt. It builds NO new circuit breaker — it consumes §8a's
// per-model health (the breaker) via the two read-only methods `modelHealth` /
// `isProbeDue` and adds model SELECTION in front of it plus the recovery policy.
//
// Two rules keep a longer chain from ever meaning MORE downtime (ARCHITECTURE.md §8a):
//   - One pass per request: within a Layer-0 request the head gets
//     `primaryAttemptsPerRequest` attempts (one retry absorbs a blip) and every
//     other member ONE; a member that failed is not re-hit while an untried
//     member remains, and a failure that moves to another member skips the
//     local backoff. Only when every usable member has failed does a new pass
//     start.
//   - Out-of-band recovery: a model with a registered background prober is
//     re-tested by the scheduler with a tiny synthetic request; live traffic is
//     never routed to it as a canary while any other member can serve.
// =============================================================================

/** Default attempts on the chain head within one request before failing over (§8a one pass per request). */
export const DEFAULT_PRIMARY_ATTEMPTS_PER_REQUEST = 2;

/** Output cap of the background probe request (§8a background probes) — enough for any model's minimum. */
const PROBE_MAX_TOKENS = 64;

type ModelConfig = AppConfig["models"]["default"];

/** One member of a resolved fallback chain (head first). */
export interface ModelChainEntry {
  /** Config block name — the LOGICAL id (budget scoping, ledger key, console). */
  logicalId: string;
  config: ModelConfig;
}

/** Why an attempt resolved to the member it did (observability, spec §8). */
export type FallbackReason =
  | "primary"
  | "budget-fallback"
  | "health-fallback"
  | "canary"
  /**
   * Head healthy and in-budget but the observed context exceeds the head's window;
   * a larger downstream member serves (spec PER-MEMBER-CONTEXT-FITS §4).
   */
  | "context-fallback"
  /** Head healthy but it already used its attempts in THIS request (§8a one pass per request). */
  | "failover"
  /** The head refused THIS request; another member takes it (§8a "Refusals"). */
  | "refusal-fallback"
  /** Another member of the head's failure group failed THIS request (§8a "Failure groups"). */
  | "group-fallback"
  /** Only members skipped for their failure group were left; the first is tried (§8a "Failure groups"). */
  | "group-last-resort"
  | "all-unhealthy";

export interface BuildModelFallbackOptions {
  /** Consumer label for the `model_fallback_resolved` log (spec §8). */
  consumer: string;
  /** Build the base StreamFn for a member (streamSimple / wrapCompleteAsStream + SDK retries off). */
  makeBase: (config: ModelConfig) => StreamFn;
  /**
   * Outermost per-member wrapper around the member's dispatch (outside admission,
   * so it sees each request first). Never applied to the background prober's bare
   * stream fn. The agent path installs the member's model prompt here
   * (ARCHITECTURE.md §8 "Model prompts"). Absent = identity.
   */
  wrapMember?: (logicalId: string, dispatch: StreamFn) => StreamFn;
  /**
   * Tokens a member adds to every request on top of the shared context (its model
   * prompt). Subtracted from that member's operative window for fits and
   * enforcement, so a member is never chosen for a context its own additions push
   * over its window. The Model descriptor keeps the real window. Absent = 0.
   */
  memberOverheadTokens?: (logicalId: string) => number;
  /** Build the pi-ai Model descriptor for a member at the given operative context window. */
  makeModel: (config: ModelConfig, contextWindow: number) => Model<Api>;
  /**
   * Capability pre-filter (spec §3 build-time #1): drop members that cannot
   * serve the request's FIXED needs (image blocks → `input_modalities` includes
   * "image"; caption lane → includes its modality; …). The head is never dropped
   * — if the head fails capability the
   * whole composite is unusable and the caller's normal "model can't serve"
   * path applies. Returns true when the member can serve.
   */
  capability?: (config: ModelConfig) => boolean;
  /**
   * Per-session context override (`session_type.max_context_tokens`) min'd with
   * each member's OWN `context_window` to form that member's operative window (§3 #2).
   */
  contextOverride?: number;
  /** §8a scheduler — consumed for health reads + per-candidate admission. Absent = no scheduling. */
  scheduler?: LlmScheduler;
  /** Per-candidate admission parameters (group resolved per member from `rate_limit_group`). */
  admission?: {
    /** A function is read per request (see `AdmissionOptions.priority` in scheduler.ts). */
    priority: PriorityClass | (() => PriorityClass);
    key?: string;
    sessionId?: string;
    sessionType?: string;
    onAdmissionWait?: (waitMs: number) => void;
  };
  /**
   * Budget availability by LOGICAL id (spec §3/§7): a member is skipped when its
   * covering period rule is at cap. Checked per attempt so a mid-session window
   * reset is picked up. Absent = no period budgeting.
   */
  isModelAvailable?: (logicalId: string) => boolean;
  logger?: Logger;
  /** Attribution echoed in the resolution log. */
  sessionId?: string;
  /**
   * Rate-limit gate for the resolution log (high-frequency consumers —
   * captioning/embedding). Returns true when a line may be emitted; absent =
   * always log.
   */
  rateLimitLog?: () => boolean;
  /**
   * Invoked at the start of every attempt with the LOGICAL id chosen for it
   * (spec §6.1). The agent path uses it to attribute the per-request ledger row
   * to the member actually about to be billed — exact even when `X` fell to `Y`.
   */
  onResolve?: (logicalId: string, reason: FallbackReason) => void;
  /**
   * Provider of the current observed context token count for per-member fits
   * gating (spec PER-MEMBER-CONTEXT-FITS §2.1). Called per attempt inside the
   * composed streamFn; returns undefined → fits is skipped (the agent path wires
   * it from factory.create's §5.3 running counter; fetch consumers omit it →
   * fits skipped).
   */
  getObservedContextTokens?: () => number | undefined;
  /**
   * Attempts on each member within one Layer-0 request before that request
   * moves on (§8a one pass per request; `recovery.llm_primary_attempts_per_request`).
   * Default {@link DEFAULT_PRIMARY_ATTEMPTS_PER_REQUEST}.
   */
  primaryAttemptsPerRequest?: number;
  /** HTTP statuses listed for a failure group (`[failure_groups.<name>].statuses`, §8a "Failure groups"). */
  failureGroupStatuses?: (group: string) => readonly number[] | undefined;
  /** Whether a failure group's listed statuses also strike member health (`[failure_groups.<name>].strike`). */
  failureGroupStrikes?: (group: string) => boolean;
  /**
   * Register a background prober for every member with the scheduler (spec
   * §8a background probes), so an unhealthy member recovers out of band instead of through a
   * live canary. The agent path enables it; consumers that leave it off keep
   * the live-canary recovery.
   */
  backgroundProbe?: boolean;
}

export interface BuiltModelFallback {
  /** The per-attempt-resolving stream fn (wrap with `withRequestRetry`). */
  streamFn: StreamFn;
  /**
   * Min-over-chain operative ceiling — BACKWARD-COMPAT ONLY. Enforcement uses
   * `maxOperativeContextWindow` (max over survivors); the head descriptor and planning
   * ceiling use `memberWindows[headLogicalId]`. This field survives as a defensive
   * fallback for any call site that has not yet migrated to the per-member API.
   */
  operativeContextWindow: number;
  /** Head logical id (placeholder/ledger seed; the per-attempt billed id is exact). */
  headLogicalId: string;
  /** Surviving members' logical ids, head-first — for the chain-availability budget gate (§6.1). */
  survivorLogicalIds: string[];
  /**
   * Surviving members (logical id + health failure-domain key + per-member operative window),
   * head-first — for the per-user selection HEALTH predicate (spec PER-USER-LIMITS §4.2 #2):
   * the outer selector reuses {@link chooseChainMember} over these to ask "is any member of
   * this model's chain up?" without dispatching. The `operativeWindow` enables step 2 to feed
   * per-attempt observed context sizes without further model-fallback surgery.
   */
  survivorMembers: { logicalId: string; healthKey: string; operativeWindow: number; failureGroup?: string }[];
  /**
   * Per-surviving-member operative windows (spec PER-MEMBER-CONTEXT-FITS §2.3):
   * `min(member.context_window, contextOverride?)` for each survivor. Keyed by logicalId.
   * Used by Gate B (step 2) and by §8b enforcement to check fits per member rather than
   * against the shared min.
   */
  memberWindows: Record<string, number>;
  /**
   * Maximum operative window over all surviving members (spec PER-MEMBER-CONTEXT-FITS §2.3).
   * For §8b enforcement: terminate ("context token limit exceeded") only when the observed
   * context exceeds this — i.e., fits NO surviving member.
   */
  maxOperativeContextWindow: number;
}

interface Candidate {
  logicalId: string;
  model: Model<Api>;
  apiKey: string;
  healthKey: string;
  supportsThinking: boolean;
  /**
   * The member's own configured `thinking_level` when it is on (undefined = off):
   * the background prober sends it, so a probe has the same reasoning shape as
   * the member's real traffic.
   */
  thinkingLevel?: SimpleStreamOptions["reasoning"];
  /** The bare (unadmitted) stream fn — used by the background prober. */
  base: StreamFn;
  dispatch: StreamFn;
  /** Member's own operative window for the fits predicate (spec PER-MEMBER-CONTEXT-FITS §2.1). */
  operativeWindow: number;
  /** Member's own first-token deadline (`models.*.llm_first_token_timeout_ms`); undefined = the global one. */
  firstTokenTimeoutMs?: number;
  /** Member's failure group (`models.*.failure_group`, §8a "Failure groups") and its listed statuses. */
  failureGroup?: string;
  groupStatuses?: readonly number[];
}

/**
 * Build a composite fallback stream fn from a chain (head first). The chain is
 * exactly the one written on the head (spec §9, no deep-chain auto-splice); the
 * head is the implicit first member. A single-member chain returns the head's
 * dispatch directly (no health reads, no resolution log).
 */
export function buildModelFallback(
  chain: ModelChainEntry[],
  options: BuildModelFallbackOptions,
): BuiltModelFallback {
  if (chain.length === 0) throw new Error("buildModelFallback: empty chain");
  const head = chain[0]!;

  // Capability pre-filter (§3 #1) — never drops the head.
  const survivors = chain.filter(
    (entry, i) => i === 0 || !options.capability || options.capability(entry.config),
  );

  // Min-over-chain context ceiling (§3 #2): one conservative value valid for
  // whichever member serves a given attempt. KEPT for backward compatibility.
  let minWindow = Infinity;
  for (const entry of survivors) {
    const w = entry.config.context_window;
    if (typeof w === "number") minWindow = Math.min(minWindow, w);
  }
  // No member declares a context_window → a clear error rather than a silent 0
  // ceiling (which would later mis-judge every request as over the limit). This
  // mirrors the agent path's `resolveSessionContextCeiling` / `createModelFromConfig`
  // throw; app-wiring validation requires the window for session-resolved models,
  // so this is a defensive backstop never reached in normal operation.
  if (!Number.isFinite(minWindow)) {
    throw new Error(
      `buildModelFallback: no chain member declares a context_window ` +
        `(head "${head.logicalId}"); it is required to resolve the operative ceiling`,
    );
  }
  const operativeContextWindow =
    options.contextOverride !== undefined
      ? Math.min(minWindow, options.contextOverride)
      : minWindow;

  // Per-member operative windows (spec PER-MEMBER-CONTEXT-FITS §2.3): each member's
  // OWN window, resolved once at build (config is immutable per process). Only the
  // fits comparison moves to attempt time. Members without a declared context_window
  // are skipped here — in practice all members have one (the build-time throw above is
  // a backstop for the chain-wide case).
  const memberWindowMap = new Map<string, number>();
  // The member's real operative window (before its model-prompt overhead) — what its
  // Model descriptor declares.
  const descriptorWindowMap = new Map<string, number>();
  let maxOperativeContextWindow = 0;
  for (const entry of survivors) {
    const w = entry.config.context_window;
    if (typeof w === "number") {
      const mw = options.contextOverride !== undefined ? Math.min(w, options.contextOverride) : w;
      descriptorWindowMap.set(entry.logicalId, mw);
      memberWindowMap.set(entry.logicalId, Math.max(0, mw - (options.memberOverheadTokens?.(entry.logicalId) ?? 0)));
      maxOperativeContextWindow = Math.max(maxOperativeContextWindow, memberWindowMap.get(entry.logicalId)!);
    }
  }
  const memberWindows: Record<string, number> = Object.fromEntries(memberWindowMap);

  // A group with `strike = true` turns its listed statuses into health strikes.
  const strikeStatuses = (group: string | undefined): readonly number[] | undefined =>
    group !== undefined && options.failureGroupStrikes?.(group) === true ? options.failureGroupStatuses?.(group) : undefined;

  // Per-candidate dispatch pipelines (§3 #3).
  const candidates: Candidate[] = survivors.map((entry) => {
    // Member's own operative window for fits gating (§2.1) and for the Model
    // descriptor (spec PER-MEMBER-CONTEXT-FITS §2.3): each member's descriptor
    // carries ITS OWN window so any window-keyed SDK mechanism sees the number
    // that is true for the model actually serving the attempt.
    const memberWindow = memberWindowMap.get(entry.logicalId) ?? operativeContextWindow;
    const model = options.makeModel(entry.config, descriptorWindowMap.get(entry.logicalId) ?? memberWindow);
    // A member's `max_images` caps the images in each of its requests (image-cap.ts).
    const made = options.makeBase(entry.config);
    const base = entry.config.max_images !== undefined ? withImageCap(made, entry.config.max_images) : made;
    const group = entry.config.rate_limit_group ?? "default";
    const admitted: StreamFn =
      options.scheduler && options.admission
        ? withSchedulerAdmission(base, options.scheduler, {
            group,
            priority: options.admission.priority,
            key: options.admission.key,
            probeBackoffMaxMs: entry.config.llm_probe_backoff_max_ms,
            sessionId: options.admission.sessionId,
            sessionType: options.admission.sessionType,
            onAdmissionWait: options.admission.onAdmissionWait,
            strikeStatuses: strikeStatuses(entry.config.failure_group),
          })
        : base;
    const dispatch = options.wrapMember ? options.wrapMember(entry.logicalId, admitted) : admitted;
    return {
      logicalId: entry.logicalId,
      model,
      apiKey: entry.config.api_key,
      healthKey: modelHealthKey(model),
      supportsThinking: entry.config.reasoning ?? true,
      thinkingLevel:
        entry.config.reasoning !== false && entry.config.thinking_level && entry.config.thinking_level !== "off"
          ? entry.config.thinking_level
          : undefined,
      base,
      dispatch,
      operativeWindow: memberWindow,
      firstTokenTimeoutMs: entry.config.llm_first_token_timeout_ms,
      failureGroup: entry.config.failure_group,
      groupStatuses: entry.config.failure_group ? options.failureGroupStatuses?.(entry.config.failure_group) : undefined,
    };
  });

  // Out-of-band recovery (§8a background probes): every member is re-tested by the scheduler while
  // unhealthy. Stateless per member (config-derived model + key), so re-registration
  // by every session's build is idempotent.
  if (options.backgroundProbe && options.scheduler) {
    for (const candidate of candidates) {
      options.scheduler.registerProber(candidate.healthKey, makeProber(candidate));
    }
  }

  const survivorLogicalIds = candidates.map((c) => c.logicalId);
  const survivorMembers = candidates.map((c) => ({
    logicalId: c.logicalId,
    healthKey: c.healthKey,
    operativeWindow: c.operativeWindow,
    failureGroup: c.failureGroup,
  }));

  const primaryAttemptsPerRequest =
    options.primaryAttemptsPerRequest ?? DEFAULT_PRIMARY_ATTEMPTS_PER_REQUEST;

  // Single-member chain → no fallback machinery; dispatch the head directly.
  if (candidates.length === 1) {
    const only = candidates[0]!;
    return {
      streamFn: (model, context, streamOptions) => {
        options.onResolve?.(only.logicalId, "primary");
        const pass = getRequestAttemptState(streamOptions);
        if (pass) {
          const used = (pass.attempts.get(only.healthKey) ?? 0) + 1;
          pass.attempts.set(only.healthKey, used);
          pass.servedKey = only.healthKey;
          pass.firstTokenTimeoutMs = only.firstTokenTimeoutMs;
          pass.servedGroup = only.failureGroup;
          pass.servedGroupStatuses = only.groupStatuses;
          pass.servedExhausted = used >= primaryAttemptsPerRequest;
        }
        return only.dispatch(only.model, context, adjustOptions(streamOptions, only));
      },
      operativeContextWindow,
      headLogicalId: head.logicalId,
      survivorLogicalIds,
      survivorMembers,
      memberWindows,
      maxOperativeContextWindow,
    };
  }

  let warnedThinking = false;

  const streamFn: StreamFn = (model, context, streamOptions) => {
    // The request's pass over the chain (§8a), threaded by Layer 0. Absent when
    // this stream fn is driven outside withRequestRetry (tests) → no pass rule.
    const pass = getRequestAttemptState(streamOptions);
    const baseDeps = {
      scheduler: options.scheduler,
      isModelAvailable: options.isModelAvailable,
      // Per-attempt observed context size for fits gating (§2.1). Fed from
      // factory.create's §5.3 running counter; fetch consumers omit it → fits skipped.
      observedContextTokens: options.getObservedContextTokens?.(),
      // Members that refused this request are never chosen again for it, in
      // any pass (§8a "Refusals"); nor are members excluded from it by a stall
      // or a content-class failure (§8a "Failures fall over").
      refused: pass?.refused,
      excluded: pass?.excluded,
    };
    const passDeps = pass
      ? { ...baseDeps, requestAttempts: pass.attempts, primaryAttemptsPerRequest, failedGroups: pass.failedGroups }
      : baseDeps;
    let { index, reason } = chooseChainMember(candidates, passDeps);
    if (pass && pass.attempts.size > 0 && reason === "all-unhealthy") {
      // Every member this pass could use has already failed in this request:
      // start a new pass (Layer 0's backoff already ran before this attempt).
      const fresh = chooseChainMember(candidates, baseDeps);
      if (fresh.reason !== "all-unhealthy") {
        pass.attempts.clear();
        pass.failedGroups.clear();
        ({ index, reason } = fresh);
      }
    }
    const candidate = candidates[index]!;
    if (pass) {
      const used = (pass.attempts.get(candidate.healthKey) ?? 0) + 1;
      pass.attempts.set(candidate.healthKey, used);
      pass.servedGroup = candidate.failureGroup;
      pass.servedGroupStatuses = candidate.groupStatuses;
      pass.servedExhausted = used >= primaryAttemptsPerRequest;
      // Should this attempt fail, will the next one go to a DIFFERENT member?
      // Then Layer 0 skips its local backoff — failing over never waits.
      const next = chooseChainMember(candidates, passDeps);
      pass.failoverOnFailure =
        next.reason !== "all-unhealthy" && candidates[next.index]!.healthKey !== candidate.healthKey;
      // Should this attempt be refused, can another member take the request
      // right now? Only a member that has not refused it and is viable
      // (healthy, in budget, fits); else the refusal is terminal (§8a).
      pass.servedKey = candidate.healthKey;
      pass.firstTokenTimeoutMs = candidate.firstTokenTimeoutMs;
      // Should this attempt stall or fail content-class, can another member
      // take the request? Any member not excluded or refused and viable,
      // regardless of this pass's quotas: such a failure never ends a request
      // another member can serve.
      pass.falloverAvailable =
        chooseChainMember(candidates, {
          ...baseDeps,
          excluded: new Set([...pass.excluded, candidate.healthKey]),
        }).reason !== "all-unhealthy";
      pass.refusalFalloverAvailable =
        chooseChainMember(candidates, {
          ...baseDeps,
          refused: new Set([...pass.refused, candidate.healthKey]),
        }).reason !== "all-unhealthy";
    }
    options.onResolve?.(candidate.logicalId, reason);
    if (reason !== "primary" && (!options.rateLimitLog || options.rateLimitLog())) {
      options.logger?.info("model_fallback_resolved", {
        consumer: options.consumer,
        sessionId: options.sessionId,
        chain: survivorLogicalIds,
        chosen: candidate.logicalId,
        reason,
      });
    }
    return candidate.dispatch(candidate.model, context, adjustOptions(streamOptions, candidate));
  };

  /**
   * Substitute the chosen member's API key, and degrade thinking to off when the
   * member lacks the `reasoning` capability (spec §3 #1 — thinking is NOT a
   * capability FILTER; a member without it warns and runs without thinking
   * rather than being dropped).
   */
  function adjustOptions(
    streamOptions: Parameters<StreamFn>[2],
    candidate: Candidate,
  ): Parameters<StreamFn>[2] {
    const opts = (streamOptions ?? {}) as SimpleStreamOptions;
    const next: SimpleStreamOptions = { ...opts, apiKey: candidate.apiKey };
    if (!candidate.supportsThinking && (next as { reasoning?: unknown }).reasoning) {
      (next as { reasoning?: unknown }).reasoning = undefined;
      if (!warnedThinking) {
        warnedThinking = true;
        options.logger?.warn("model_fallback_thinking_degraded", {
          consumer: options.consumer,
          model: candidate.logicalId,
        });
      }
    }
    return next as Parameters<StreamFn>[2];
  }

  return {
    streamFn,
    operativeContextWindow,
    headLogicalId: head.logicalId,
    survivorLogicalIds,
    survivorMembers,
    memberWindows,
    maxOperativeContextWindow,
  };
}

/**
 * Background prober for one member (spec §4.2): a minimal synthetic request —
 * no tools, a tiny output cap, and the member's own configured thinking level —
 * through the member's BARE stream fn (outside admission: the scheduler owns the
 * probe slot itself). The thinking level matters: a reasoning model that rejects
 * thinking off (an effort of "none") would fail every probe while serving real
 * traffic fine, and never recover. Any clean `done` (including a `length` stop)
 * is a healthy answer.
 */
function makeProber(candidate: Candidate): ModelProber {
  return async (signal) => {
    const context = {
      systemPrompt: "Reply with OK.",
      messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
    };
    const probeOptions: SimpleStreamOptions = {
      apiKey: candidate.apiKey,
      signal,
      maxTokens: PROBE_MAX_TOKENS,
      ...(candidate.thinkingLevel ? { reasoning: candidate.thinkingLevel } : {}),
    };
    const stream = await candidate.base(
      candidate.model,
      context as Parameters<StreamFn>[1],
      probeOptions as Parameters<StreamFn>[2],
    );
    for await (const event of stream) {
      if (event.type === "done") return { ok: true };
      if (event.type === "error") {
        const message = event.error?.errorMessage ?? "probe failed";
        return { ok: false, status: extractStatus(message.toLowerCase()), message };
      }
    }
    return { ok: false, message: "probe stream ended without a terminal event" };
  };
}

/**
 * Resolve a model's effective fallback chain from the config registry (spec
 * §2.1/§9): the head plus the logical ids named in its `fallback`, each looked
 * up in `[models.*]`. The chain is exactly the head's list — a member's OWN
 * `fallback` does not extend it. Unknown names throw (fail-fast at wiring); a
 * model with no `fallback` yields a single-member chain. Duplicates (incl. the
 * head re-listed) are dropped, preserving first-seen order.
 */
export function resolveModelChain(
  headLogicalId: string,
  models: Record<string, ModelConfig>,
): ModelChainEntry[] {
  const headConfig = models[headLogicalId];
  if (!headConfig) throw new Error(`model "${headLogicalId}" not found in config`);
  const seen = new Set<string>([headLogicalId]);
  const chain: ModelChainEntry[] = [{ logicalId: headLogicalId, config: headConfig }];
  for (const name of headConfig.fallback ?? []) {
    if (seen.has(name)) continue;
    const config = models[name];
    if (!config) {
      throw new Error(`model "${headLogicalId}" fallback references unknown model "${name}"`);
    }
    seen.add(name);
    chain.push({ logicalId: name, config });
  }
  return chain;
}

// ─── Shared chain-order selection ────────────────────────────────────────────

interface ChooseMember {
  logicalId: string;
  healthKey: string;
  /**
   * Member's own operative window for the fits predicate (spec PER-MEMBER-CONTEXT-FITS §2.1).
   * `min(member.context_window, sessionType.max_context_tokens?)`, resolved at build.
   */
  operativeWindow: number;
  /** Member's failure group (§8a "Failure groups"); undefined = its own group. */
  failureGroup?: string;
}

/**
 * Choose one chain member for an attempt (spec §3), shared by the StreamFn
 * resolver and the fetch-shaped one. Chain order, head special-cased for the
 * canary. A member is viable iff its model is healthy (untracked / no scheduler =
 * healthy) AND fits (observedContextTokens <= operativeWindow; skipped when
 * observedContextTokens is undefined) AND in-budget. Returns the index into
 * `members` and the reason.
 */
export function chooseChainMember(
  members: ChooseMember[],
  deps: {
    scheduler?: LlmScheduler;
    isModelAvailable?: (logicalId: string) => boolean;
    /**
     * Members already attempted THIS call (fetch consumers, spec §6): excluded
     * from selection so each member is tried at most once per call and an
     * environmental failure falls over to the NEXT member rather than re-hitting
     * the same one. Omitted (the agent StreamFn path) → no exclusion, because
     * Layer-0 retry re-resolves across whole attempts and §8a health drives reuse.
     */
    tried?: Set<string>;
    /**
     * Observed context size for per-member fits gating (spec PER-MEMBER-CONTEXT-FITS §2.1).
     * When defined, a member is viable only if `observedContextTokens <= member.operativeWindow`.
     * Undefined (the default for all current callers) → fits is skipped entirely, preserving
     * existing behavior. Step 2 wires this from the §5.3 running counter.
     */
    observedContextTokens?: number;
    /**
     * Dispatches per member health key in the current request's pass (spec
     * §8a, the agent path via Layer 0's RequestAttemptState). A member is
     * exhausted for the pass once it reached its quota — the head
     * `primaryAttemptsPerRequest`, every other member one — and is skipped
     * while a non-exhausted member is viable.
     */
    requestAttempts?: Map<string, number>;
    primaryAttemptsPerRequest?: number;
    /**
     * Health keys of members that refused the current request (§8a "Refusals"):
     * never viable, never the canary, and never the `all-unhealthy` target while a
     * member that did not refuse remains.
     */
    refused?: Set<string>;
    /**
     * Health keys of members excluded from the current request by a stall or a
     * content-class failure (§8a "Failures fall over"): never viable, never the
     * canary, and never the `all-unhealthy` target while another member remains.
     */
    excluded?: Set<string>;
    /**
     * Failure groups that failed the current request (§8a "Failure groups"): their
     * members are passed over while any other member is viable, and the first of
     * them is tried (`group-last-resort`) only when nothing else is.
     */
    failedGroups?: Set<string>;
  },
): { index: number; reason: FallbackReason } {
  const scheduler = deps.scheduler;
  const tried = deps.tried;
  const observed = deps.observedContextTokens;
  const head = members[0]!;
  const requestAttempts = deps.requestAttempts;
  const primaryQuota = deps.primaryAttemptsPerRequest ?? DEFAULT_PRIMARY_ATTEMPTS_PER_REQUEST;

  /** Has this member used up its attempts in the current request's pass? */
  const exhausted = (m: ChooseMember, _i: number): boolean =>
    requestAttempts !== undefined && (requestAttempts.get(m.healthKey) ?? 0) >= primaryQuota;
  const failedGroups = deps.failedGroups;
  /** Is this member passed over because another member of its group failed the request? */
  const groupSkipped = (m: ChooseMember): boolean =>
    m.failureGroup !== undefined && failedGroups?.has(m.failureGroup) === true;

  /** Fits predicate (§2.1): true when observed is undefined (skip) or within the member's window. */
  const fits = (m: ChooseMember): boolean =>
    observed === undefined || observed <= m.operativeWindow;

  /**
   * A member is viable iff: not already tried, healthy (§8a), fits its own
   * operative window (§2.1; skipped when observed is undefined), and in-budget.
   */
  const refused = deps.refused;
  const excluded = deps.excluded;
  const viableIgnoringGroup = (m: ChooseMember, i: number): boolean => {
    if (tried?.has(m.logicalId)) return false;
    if (refused?.has(m.healthKey)) return false;
    if (excluded?.has(m.healthKey)) return false;
    if (exhausted(m, i)) return false;
    const healthy = !scheduler || scheduler.modelHealth(m.healthKey) === "healthy";
    if (!healthy) return false;
    if (!fits(m)) return false;
    return !deps.isModelAvailable || deps.isModelAvailable(m.logicalId);
  };
  const viable = (m: ChooseMember, i: number): boolean => !groupSkipped(m) && viableIgnoringGroup(m, i);

  if (viable(head, 0)) return { index: 0, reason: "primary" };

  // Compute head predicates individually to name the fallback reason and to gate
  // the canary (which requires healthy + in-budget + fits all hold separately).
  const headState = scheduler ? scheduler.modelHealth(head.healthKey) : "healthy";
  const headInBudget = !deps.isModelAvailable || deps.isModelAvailable(head.logicalId);
  const headFits = fits(head);

  // Head unhealthy with an open probe window → this attempt is the canary (§4) —
  // ONLY for a model without a background prober. A probed model recovers out of
  // band (§8a background probes) and live traffic never pays for re-testing it while any other
  // member can serve; with nothing else viable it still gets the request as
  // `all-unhealthy` below (the admission queue admits it as the half-open probe).
  // Gated on budget: an over-budget head must not be canaried — a successful probe
  // can't lead to use while over budget (`viable()` requires in-budget), so the
  // probe would be wasted spend on a model deliberately shut off for cost.
  // Gated on fits (§2.2): probing with a context the head cannot serve wastes the
  // probe slot on a failure that is not a health signal (provider overflow is
  // content-class — inconclusive). No stranding: `nextProbeAt` only advances when
  // a probe fires, so the head is probe-due again when a fitting request arrives.
  if (
    !tried?.has(head.logicalId) &&
    !refused?.has(head.healthKey) &&
    !excluded?.has(head.healthKey) &&
    !groupSkipped(head) &&
    !exhausted(head, 0) &&
    !scheduler?.hasProber(head.healthKey) &&
    headState === "unhealthy" &&
    scheduler?.isProbeDue(head.healthKey) &&
    headInBudget &&
    headFits
  ) {
    return { index: 0, reason: "canary" };
  }

  for (let i = 0; i < members.length; i++) {
    if (viable(members[i]!, i)) {
      // Name the reason by WHY the head wasn't used (priority: health > budget > context > pass > tried).
      const reason: FallbackReason =
        refused?.has(head.healthKey)
          ? "refusal-fallback"
          : headState === "unhealthy" || excluded?.has(head.healthKey)
          ? "health-fallback"
          : groupSkipped(head)
          ? "group-fallback"
          : !headInBudget
          ? "budget-fallback"
          : !headFits
          ? "context-fallback" // healthy + in-budget, but context exceeds head's window
          : exhausted(head, 0)
          ? "failover" // head used its attempts in this request (§8a)
          : "budget-fallback"; // head excluded by `tried` (environmental retry below unhealthy threshold); "budget-fallback" is imprecise but preserves the pre-change reason for this case
      return { index: i, reason };
    }
  }
  // Only members skipped for their failure group remain: rather than give up, try
  // the first of them (the group skip bounds waiting, it never ends a request).
  for (let i = 0; i < members.length; i++) {
    if (groupSkipped(members[i]!) && viableIgnoringGroup(members[i]!, i)) return { index: i, reason: "group-last-resort" };
  }
  // Nothing healthy + in-budget + fits — route to the head so it fails and the caller's
  // own budget/retry decides whole-chain park/wait, and §8a gets a probe waiter. A
  // head that refused this request is passed over for the first member that did not.
  // A member excluded from it is passed over the same way.
  let target = members.findIndex((m) => !refused?.has(m.healthKey) && !excluded?.has(m.healthKey));
  if (target < 0) target = refused ? members.findIndex((m) => !refused.has(m.healthKey)) : 0;
  return { index: target >= 0 ? target : 0, reason: "all-unhealthy" };
}

// ─── Fetch-shaped fallback (spec §6 rows 3-5) ────────────────────────────────
//
// The non-agent inference clients (captioning, image-gen, x_search, remote
// embedding) make raw fetches rather than going through pi-agent-core, so they
// can't compose the StreamFn resolver above. `runFetchWithFallback` is the
// fetch-shaped equivalent: it owns the same per-attempt member selection, the
// scheduler admission around each attempt, and the both-axes `noteOutcome`
// feeding — the consumer supplies only the per-member fetch via `attempt`.

/** A chain member resolved for a fetch consumer. */
export interface FetchChainMember {
  logicalId: string;
  config: ModelConfig;
  /** Health failure domain `(endpoint, id)` — the same key §8a derives from the Model. */
  healthKey: string;
  /** Rate-limit group (`rate_limit_group` ?? "default"). */
  group: string;
  /**
   * Member's own operative window for the fits predicate (spec PER-MEMBER-CONTEXT-FITS §2.1).
   * Raw `context_window` (no session-type override) since fetch consumers always pass
   * `observedContextTokens: undefined` → fits is skipped for them.
   */
  operativeWindow: number;
}

/** Outcome of one per-member fetch, mapped to the §3 failure taxonomy. */
export type FetchAttemptOutcome<T> =
  | { ok: true; value: T; status?: number }
  /**
   * Environmental (5xx/timeout/reset/empty) — feeds the streak, falls over to the next member.
   * `abandoned`: the consumer gave up on a request that had reached the wire (its own
   * timeout), so the provider may still bill it; recorded on the attempt-failure log.
   */
  | { ok: false; kind: "environmental"; status?: number; retryAfterMs?: number; error: unknown; abandoned?: boolean }
  /** Content/fatal (4xx-from-this-request, bad input) — NEVER triggers fallback (§9); rethrown. */
  | { ok: false; kind: "content"; status?: number; error: unknown }
  /**
   * Configuration failure of THIS member (e.g. a data-policy filter no endpoint of
   * it satisfies): neutral for health and throttling (not evidence the model is
   * unwell, not budget pressure), and falls over to the next member.
   */
  | { ok: false; kind: "skip"; status?: number; error: unknown };

export interface RunFetchFallbackOptions {
  consumer: string;
  priority: PriorityClass;
  /** The capped share of the member's group these requests count against. */
  share?: SlotShare;
  scheduler?: LlmScheduler;
  isModelAvailable?: (logicalId: string) => boolean;
  /** Drop incapable members (head retained); e.g. modality support. */
  capability?: (config: ModelConfig) => boolean;
  /** Per-model probe-backoff cap passthrough (from config). */
  probeBackoffMaxMs?: (config: ModelConfig) => number | undefined;
  signal?: AbortSignal;
  /**
   * Fallback logs: `model_fallback_resolved` (a member chosen other than for being
   * primary), `llm_request_attempt_failed` (each attempt that failed and fell over or
   * ended the call) and `llm_request_fallover_served` (a member served after earlier
   * members failed). Absent = silent.
   */
  logger?: Logger;
  sessionId?: string;
  /** What the call is for (e.g. a media asset id), carried on the fallback logs. */
  ref?: string;
  /** Rate-limit gate for the resolution log (high-frequency consumers). */
  rateLimitLog?: () => boolean;
  /**
   * Observed context size for per-member fits gating (spec PER-MEMBER-CONTEXT-FITS §2.1).
   * Fetch consumers (captioning, image-gen, x_search, embedding) always pass undefined
   * here — their inputs are small and self-bounded, so fits is skipped for them.
   * Plumbed through for API completeness and future use.
   */
  observedContextTokens?: number;
  /**
   * Per-call member filter (decision-model fits, ARCHITECTURE.md §8h). Unlike
   * `capability` it may drop the head too: a member that cannot serve THIS
   * request is never attempted. When it leaves no member, the call throws a
   * {@link NoFittingMemberError} without attempting anything.
   */
  memberFilter?: (member: FetchChainMember) => boolean;
}

/** Thrown by {@link runFetchWithFallback} when `memberFilter` rejects every member. */
export class NoFittingMemberError extends Error {
  constructor(consumer: string) {
    super(`${consumer}: no chain member fits this request`);
    this.name = "NoFittingMemberError";
  }
}

/** Build the per-member runtime (capability-filtered, head retained) from a chain. */
export function buildFetchChain(
  chain: ModelChainEntry[],
  capability?: (config: ModelConfig) => boolean,
): FetchChainMember[] {
  return chain
    .filter((entry, i) => i === 0 || !capability || capability(entry.config))
    .map((entry) => ({
      logicalId: entry.logicalId,
      config: entry.config,
      healthKey: `${entry.config.endpoint ?? "unknown"}::${entry.config.id}`,
      group: entry.config.rate_limit_group ?? "default",
      // Raw context_window; no session-type override since fetch consumers pass
      // undefined observed → fits is always skipped for them (§2.1).
      operativeWindow:
        typeof entry.config.context_window === "number" ? entry.config.context_window : Infinity,
    }));
}

/**
 * Run `attempt` against the chain with transparent fallback (spec §6). Selects a
 * member per attempt (chain order; canary when the head's probe window is open),
 * acquires a scheduler slot keyed on that member, runs the fetch, and feeds the
 * outcome to §8a on both axes. An environmental failure falls over to the next
 * member; the loop runs at most `members.length` iterations, which suffices even
 * in the canary case because the canaried head occupies one of those iterations
 * (it is added to `tried`, so a failing canary falls through to a real fallback
 * within the same bound). A content failure is rethrown without falling over.
 * Returns the first member's successful value.
 */
export async function runFetchWithFallback<T>(
  chain: ModelChainEntry[],
  options: RunFetchFallbackOptions,
  attempt: (member: FetchChainMember) => Promise<FetchAttemptOutcome<T>>,
): Promise<T> {
  const built = buildFetchChain(chain, options.capability);
  const members = options.memberFilter ? built.filter(options.memberFilter) : built;
  if (members.length === 0) throw new NoFittingMemberError(options.consumer);
  const scheduler = options.scheduler;
  // Each member is attempted AT MOST ONCE per call (the consumer's own retry layer
  // re-drives across calls, by which point §8a health has shifted). An
  // environmental failure falls over to the NEXT viable member; a single-member
  // chain therefore makes exactly one attempt (no double-hit), and the canary case
  // (head probe-due → fall to a fallback when the probe fails) is covered because
  // the canaried head is added to `tried`.
  const tried = new Set<string>();
  let lastError: unknown;
  const startedAt = Date.now();
  // Members whose attempt failed (in order), for the served log.
  const failed: string[] = [];
  // A failed attempt is logged once the next member is known (`next`: the member
  // tried next, or null when the call ends), so the line says whether it fell over.
  let pendingFailure: Record<string, unknown> | undefined;
  const flushFailure = (next: string | null): void => {
    if (!pendingFailure) return;
    options.logger?.warn("llm_request_attempt_failed", { ...pendingFailure, next });
    pendingFailure = undefined;
  };
  const noteFailure = (
    member: FetchChainMember,
    attemptNo: number,
    attemptStartedAt: number,
    failure: { class: "environmental" | "skip"; status?: number; abandoned?: boolean; error: unknown },
  ): void => {
    failed.push(member.logicalId);
    if (!options.logger) return;
    const message = failure.error instanceof Error ? failure.error.message : String(failure.error);
    pendingFailure = {
      consumer: options.consumer,
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.ref !== undefined ? { ref: options.ref } : {}),
      member: member.logicalId,
      model: member.config.id,
      class: failure.class,
      status: failure.status ?? null,
      abandoned: failure.abandoned === true,
      attempt: attemptNo,
      elapsedMs: Date.now() - attemptStartedAt,
      errorMessage: message.slice(0, 300),
    };
  };
  try {
    for (let n = 0; n < members.length; n++) {
      // Single-member chain → dispatch directly (no health reads), mirroring
      // buildModelFallback's single-candidate fast path.
      const { index, reason } =
        members.length === 1
          ? { index: 0, reason: "primary" as FallbackReason }
          : chooseChainMember(members, {
              scheduler,
              isModelAvailable: options.isModelAvailable,
              tried,
              observedContextTokens: options.observedContextTokens,
            });
      const member = members[index]!;
      // No fresh member left (the resolver fell back to an already-tried head) → stop.
      if (tried.has(member.logicalId)) break;
      tried.add(member.logicalId);
      flushFailure(member.logicalId);
      if (reason !== "primary" && (!options.rateLimitLog || options.rateLimitLog())) {
        options.logger?.info("model_fallback_resolved", {
          consumer: options.consumer,
          sessionId: options.sessionId,
          ...(options.ref !== undefined ? { ref: options.ref } : {}),
          chain: members.map((m) => m.logicalId),
          chosen: member.logicalId,
          reason,
        });
      }
      const release = scheduler
        ? await scheduler.acquire({
            group: member.group,
            priority: options.priority,
            modelKey: member.healthKey,
            probeBackoffMaxMs: options.probeBackoffMaxMs?.(member.config),
            signal: options.signal,
            ...(options.share ? { share: options.share } : {}),
          })
        : undefined;
      let outcome: FetchAttemptOutcome<T>;
      const attemptStartedAt = Date.now();
      try {
        outcome = await attempt(member);
      } catch (error) {
        // The caller's abort is a NEUTRAL teardown — release and rethrow WITHOUT
        // feeding noteOutcome (never a model-health signal). Any other throw is
        // environmental and falls over to the next member.
        const aborted = error instanceof Error && error.name === "AbortError";
        if (aborted) {
          release?.();
          throw error;
        }
        scheduler?.noteOutcome(member.group, member.healthKey, "environmental");
        release?.();
        lastError = error;
        noteFailure(member, n + 1, attemptStartedAt, { class: "environmental", error });
        continue;
      }
      if (outcome.ok) {
        scheduler?.noteOutcome(member.group, member.healthKey, undefined, outcome.status);
        release?.();
        if (failed.length > 0) {
          options.logger?.info("llm_request_fallover_served", {
            consumer: options.consumer,
            ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
            ...(options.ref !== undefined ? { ref: options.ref } : {}),
            member: member.logicalId,
            model: member.config.id,
            attempt: n + 1,
            failed: [...failed],
            elapsedMs: Date.now() - startedAt,
          });
        }
        return outcome.value;
      }
      if (outcome.kind === "content") {
        // Content failures are deterministic on replay and never fall over (§9).
        scheduler?.noteOutcome(member.group, member.healthKey, "content", outcome.status);
        release?.();
        throw outcome.error;
      }
      if (outcome.kind === "skip") {
        // Neutral for both axes (a configuration failure of this member, not a
        // health or budget signal); move on to the next member.
        scheduler?.noteOutcome(member.group, member.healthKey, "content", outcome.status);
        release?.();
        lastError = outcome.error;
        noteFailure(member, n + 1, attemptStartedAt, { class: "skip", status: outcome.status, error: outcome.error });
        continue;
      }
      scheduler?.noteOutcome(
        member.group,
        member.healthKey,
        "environmental",
        outcome.status,
        outcome.retryAfterMs,
      );
      release?.();
      lastError = outcome.error;
      noteFailure(member, n + 1, attemptStartedAt, {
        class: "environmental",
        status: outcome.status,
        abandoned: outcome.abandoned,
        error: outcome.error,
      });
    }
  } finally {
    // The call ended (all members spent, a content failure, an abort): a failure
    // still pending had no member after it.
    flushFailure(null);
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`${options.consumer}: all fallback members failed`);
}
