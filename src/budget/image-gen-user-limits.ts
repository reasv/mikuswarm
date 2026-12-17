// =============================================================================
// ImageGenUserLimitEngine (spec IMAGE-GEN-V2 §4).
//
// Sibling to UserLimitEngine for image-generation tools: per-user / shared-pool
// count (`max_images`) and spend (`max_usd`) caps + explicit tool access
// tiering (`allowed_tools`), seeded from existing `usage_events` rows (zero
// schema migrations), with synchronous in-flight slot reservation and live
// rolling-window evaluation.
// =============================================================================

import type { UsageCostFilter } from "../storage/database.js";
import { channelIdFromTimelineKey } from "../storage/timeline-key.js";
import { compileGlob, renderPartition, type UserLimitContext } from "./user-limits.js";
import { isValidTimeZone, parseDuration, resolveWindow, type WindowSpec } from "./window.js";

// ─── Raw & normalized config types ────────────────────────────────────────────

export interface RawImageGenLimitConstraint {
  tool?: string;
  tools?: string[];
  models?: string[];
  max_images?: number;
  max_usd?: number;
  window: {
    type: "calendar" | "rolling";
    period?: "day" | "week" | "month";
    tz?: string;
    duration?: string;
  };
  partition?: string;
}

export interface RawImageGenUserLimitRule {
  agent?: string | string[];
  account?: string | string[];
  user?: string | string[];
  room?: string | string[];
  space?: string | string[];
  allowed_tools?: string[];
  rejection_message?: string;
  limits?: RawImageGenLimitConstraint[];
}

export type ImageGenPartitionKind = "user" | "room" | "space" | "global";

export interface NormalizedImageGenConstraint {
  index: number;
  tools?: string[];
  models?: string[];
  maxImages?: number;
  maxUsd?: number;
  window: WindowSpec;
  partition: string;
  partitionKind: ImageGenPartitionKind;
  shared: boolean;
}

export interface NormalizedImageGenUserLimitRule {
  order: number;
  user?: string[];
  room?: string[];
  space?: string[];
  timelineKeyPrefixes?: string[];
  allowedTools?: string[];
  rejectionMessage?: string;
  constraints: NormalizedImageGenConstraint[];
}

export interface NormalizeImageGenUserLimitsOptions {
  defaultTz?: string;
  isAgentsMode?: boolean;
  agentAccountPrefixes?: ReadonlyMap<string, string[]>;
  knownAccountPrefixes?: ReadonlySet<string>;
  knownImageTools?: ReadonlySet<string>;
  knownModelIds?: ReadonlySet<string>;
}

export interface NormalizeImageGenUserLimitsResult {
  rules: NormalizedImageGenUserLimitRule[];
  warnings: string[];
}

function toStringArray(v: string | string[] | undefined): string[] | undefined {
  if (v === undefined) return undefined;
  const arr = Array.isArray(v) ? v : [v];
  return arr.length > 0 ? arr : undefined;
}

function normalizePartition(raw: string | undefined, label: string): {
  partition: string;
  kind: ImageGenPartitionKind;
} {
  const p = (raw ?? "{user_id}").trim() || "{user_id}";
  if (p === "{user_id}") return { partition: "{user_id}", kind: "user" };
  if (p === "{room_id}" || p === "{channel_id}") return { partition: "{room_id}", kind: "room" };
  if (p === "{space_id}" || p === "{server_id}") return { partition: "{space_id}", kind: "space" };
  if (/\{[^}]+\}/.test(p)) {
    throw new Error(
      `${label}.partition "${p}" uses an unsupported template; supported values are "{user_id}", "{room_id}"/"{channel_id}", "{space_id}"/"{server_id}", or a static pool name like "all-users".`,
    );
  }
  return { partition: p, kind: "global" };
}

export function normalizeImageGenUserLimits(
  rawRules: readonly RawImageGenUserLimitRule[] | undefined,
  opts: NormalizeImageGenUserLimitsOptions = {},
): NormalizeImageGenUserLimitsResult {
  const rules: NormalizedImageGenUserLimitRule[] = [];
  const warnings: string[] = [];
  if (!rawRules || rawRules.length === 0) return { rules, warnings };

  const defaultTz = opts.defaultTz ?? "UTC";

  for (let i = 0; i < rawRules.length; i++) {
    const raw = rawRules[i]!;
    const label = `image_gen_user_limits[${i}]`;

    let timelineKeyPrefixes: string[] | undefined;
    const agents = toStringArray(raw.agent);
    const accounts = toStringArray(raw.account);
    if (agents || accounts) {
      if (agents && !opts.isAgentsMode) {
        throw new Error(`${label}.agent requires [agents] mode.`);
      }
      const prefixSet = new Set<string>();
      for (const a of agents ?? []) {
        const prefixes = opts.agentAccountPrefixes?.get(a);
        if (!prefixes || prefixes.length === 0) {
          throw new Error(`${label}.agent "${a}" does not match any configured agent.`);
        }
        for (const p of prefixes) prefixSet.add(p);
      }
      for (const acc of accounts ?? []) {
        if (opts.knownAccountPrefixes && !opts.knownAccountPrefixes.has(acc)) {
          throw new Error(`${label}.account "${acc}" does not match any configured account.`);
        }
        prefixSet.add(acc);
      }
      timelineKeyPrefixes = [...prefixSet];
    }

    const user = toStringArray(raw.user);
    const room = toStringArray(raw.room);
    const space = toStringArray(raw.space);

    const allowedTools = raw.allowed_tools ? [...new Set(raw.allowed_tools)] : undefined;
    if (allowedTools && opts.knownImageTools) {
      for (const t of allowedTools) {
        if (!opts.knownImageTools.has(t)) {
          warnings.push(`${label}.allowed_tools names "${t}", which is not a configured image tool.`);
        }
      }
    }

    const constraints: NormalizedImageGenConstraint[] = [];
    for (let c = 0; c < (raw.limits?.length ?? 0); c++) {
      const rc = raw.limits![c]!;
      const cLabel = `${label}.limits[${c}]`;
      if (rc.max_images === undefined && rc.max_usd === undefined) {
        throw new Error(`${cLabel}: must specify max_images and/or max_usd.`);
      }
      if (rc.max_images !== undefined && (!Number.isInteger(rc.max_images) || rc.max_images < 0)) {
        throw new Error(`${cLabel}.max_images must be a non-negative integer.`);
      }
      if (rc.max_usd !== undefined && (!Number.isFinite(rc.max_usd) || rc.max_usd < 0)) {
        throw new Error(`${cLabel}.max_usd must be a non-negative finite number.`);
      }

      const toolsSet = new Set<string>();
      if (rc.tool) toolsSet.add(rc.tool);
      for (const t of rc.tools ?? []) toolsSet.add(t);
      const tools = toolsSet.size > 0 ? [...toolsSet] : undefined;
      if (tools && opts.knownImageTools) {
        for (const t of tools) {
          if (!opts.knownImageTools.has(t)) {
            warnings.push(`${cLabel} references "${t}", which is not a configured image tool.`);
          }
        }
      }

      const models = rc.models && rc.models.length > 0 ? [...new Set(rc.models)] : undefined;
      if (models && opts.knownModelIds) {
        for (const m of models) {
          if (!opts.knownModelIds.has(m)) {
            warnings.push(`${cLabel}.models references unknown model "${m}".`);
          }
        }
      }

      let window: WindowSpec;
      if (rc.window.type === "calendar") {
        const period = rc.window.period;
        if (!period || !["day", "week", "month"].includes(period)) {
          throw new Error(`${cLabel}.window.period must be day, week, or month.`);
        }
        const tz = rc.window.tz ?? defaultTz;
        if (!isValidTimeZone(tz)) {
          throw new Error(`${cLabel}.window.tz "${tz}" is not a valid IANA time zone.`);
        }
        window = { type: "calendar", period, tz };
      } else {
        const duration = rc.window.duration;
        if (!duration) {
          throw new Error(`${cLabel}.window.duration is required for rolling windows.`);
        }
        const durationMs = parseDuration(duration);
        if (durationMs === undefined || durationMs <= 0) {
          throw new Error(`${cLabel}.window.duration "${duration}" is invalid.`);
        }
        window = { type: "rolling", durationMs, duration };
      }

      const { partition, kind } = normalizePartition(rc.partition, cLabel);
      constraints.push({
        index: c,
        tools,
        models,
        maxImages: rc.max_images,
        maxUsd: rc.max_usd,
        window,
        partition,
        partitionKind: kind,
        shared: kind !== "user",
      });
    }

    rules.push({
      order: i,
      user,
      room,
      space,
      timelineKeyPrefixes,
      allowedTools,
      rejectionMessage: raw.rejection_message,
      constraints,
    });
  }

  return { rules, warnings };
}

// ─── Catalog descriptor & check result ────────────────────────────────────────

export interface ImageToolCatalogEntry {
  toolName: string;
  logicalModelId: string;
  skill?: string;
}

export interface ImageToolQuotaSummary {
  toolName: string;
  skill?: string;
  allowed: boolean;
  remainingImages: number | null;
  maxImages: number | null;
  remainingUsd: number | null;
  maxUsd: number | null;
  /** Latest reset timestamp (ms epoch) across all currently blocking constraints. */
  resetsAt?: number;
  blockedReason?: string;
}

export interface ImageGenUserLimitCheckResult {
  allowed: boolean;
  reason?: string;
  resetsAt?: number;
  alternatives: ImageToolQuotaSummary[];
}

export type ImageGenUserLimitGate = (
  toolName: string,
  logicalModelId: string,
) => { allowed: true; release?: () => void } | { allowed: false; message: string };

// ─── Engine ───────────────────────────────────────────────────────────────────

interface CompiledRule {
  rule: NormalizedImageGenUserLimitRule;
  userMatchers?: Array<(s: string) => boolean>;
  roomMatchers?: Array<(s: string) => boolean>;
  spaceMatchers?: Array<(s: string) => boolean>;
}

interface MeterState {
  images: number;
  costUsd: number;
  windowStart: number;
  resetsAt: number;
}

export interface ImageGenUserLimitEngineOptions {
  rules: NormalizedImageGenUserLimitRule[];
  sumUsageCost: (filter: UsageCostFilter) => number;
  sumUsageImages: (filter: UsageCostFilter) => number;
  minUsageTs?: (filter: UsageCostFilter) => number | null;
  now?: () => number;
  formatResetsAt?: (tsMs: number) => string;
}

export class ImageGenUserLimitEngine {
  private readonly compiled: CompiledRule[];
  private readonly meters = new Map<string, MeterState>();
  /** In-flight image reservations keyed by meterKey, guarding concurrent calls. */
  private readonly inFlight = new Map<string, number>();
  private readonly now: () => number;
  private readonly formatResetsAt: (tsMs: number) => string;
  /** True when any rule matches `space` or partitions by `{space_id}`/`{server_id}`. */
  readonly usesSpace: boolean;

  constructor(private readonly options: ImageGenUserLimitEngineOptions) {
    this.now = options.now ?? Date.now;
    this.formatResetsAt = options.formatResetsAt ?? defaultFormatResetsAt;
    this.compiled = options.rules.map((rule) => ({
      rule,
      userMatchers: rule.user?.map(compileGlob),
      roomMatchers: rule.room?.map(compileGlob),
      spaceMatchers: rule.space?.map(compileGlob),
    }));
    this.usesSpace = options.rules.some(
      (r) =>
        (r.space && r.space.length > 0) ||
        r.constraints.some((c) => c.partitionKind === "space"),
    );
  }

  hasRules(): boolean {
    return this.compiled.length > 0;
  }

  /** Find the first matching rule for `(ctx, timelineKey)` (authored order wins). */
  matchRule(
    ctx: UserLimitContext | undefined,
    timelineKey: string | undefined,
  ): NormalizedImageGenUserLimitRule | undefined {
    if (!ctx || this.compiled.length === 0) return undefined;
    for (const c of this.compiled) {
      if (ruleMatchesScope(c, ctx, timelineKey)) return c.rule;
    }
    return undefined;
  }

  /**
   * Synchronously record a completed image tool usage event into all covering
   * calendar meters (re-seeding synchronously on miss/rollover before the async
   * ledger write settles so no event is dropped across window boundaries).
   */
  record(event: {
    ts?: number;
    toolName?: string | null;
    logicalModelId?: string | null;
    triggerSenderId?: string | null;
    timelineKey?: string | null;
    roomId?: string | null;
    spaceId?: string | null;
    images?: number | null;
    costUsd?: number | null;
  }): void {
    const toolName = event.toolName ?? undefined;
    if (!toolName) return;
    const images = event.images ?? 0;
    const costUsd = event.costUsd ?? 0;
    if (images <= 0 && costUsd <= 0) return;

    const ts = event.ts ?? this.now();
    const userId = event.triggerSenderId ?? undefined;
    const roomId = event.roomId ?? channelIdFromTimelineKey(event.timelineKey ?? undefined);
    const spaceIds = event.spaceId ? [event.spaceId] : undefined;
    const ctx: UserLimitContext | undefined = userId ? { userId, roomId, spaceIds } : undefined;
    const timelineKey = event.timelineKey ?? undefined;

    // 1. Update the matched rule's own meters (per-user, room, space, and global).
    const matchedRule = this.matchRule(ctx, timelineKey);
    const updatedKeys = new Set<string>();
    if (matchedRule && ctx) {
      for (const constraint of matchedRule.constraints) {
        if (constraint.window.type === "rolling") continue; // rolling always queries SQLite live
        if (!constraintMatches(constraint, toolName, event.logicalModelId ?? undefined)) continue;
        const meterKey = this.meterKeyForConstraint(matchedRule, constraint, ctx);
        if (!meterKey) continue;
        this.incrementCalendarMeter(matchedRule, constraint, ctx, meterKey, ts, images, costUsd);
        updatedKeys.add(meterKey);
      }
    }

    // 2. Also increment any OTHER rule's already-cached global shared-pool meter
    // whose timeline prefix + tool/model scope matches, so SQLite seed & live
    // counters never drift when a higher-precedence VIP rule runs alongside a
    // lower-precedence "all-users" pool.
    for (const c of this.compiled) {
      const rule = c.rule;
      if (rule.timelineKeyPrefixes && rule.timelineKeyPrefixes.length > 0) {
        if (!timelineKey || !rule.timelineKeyPrefixes.some((p) => timelineKey.startsWith(`${p}:`))) {
          continue;
        }
      }
      for (const constraint of rule.constraints) {
        if (constraint.window.type === "rolling") continue;
        if (constraint.partitionKind !== "global") continue;
        if (!constraintMatches(constraint, toolName, event.logicalModelId ?? undefined)) continue;
        const meterKey = meterKeyOf(rule.order, constraint.index, constraint.partition);
        if (updatedKeys.has(meterKey)) continue;
        const state = this.meters.get(meterKey);
        if (!state) continue;
        if (ts >= state.resetsAt) {
          this.meters.delete(meterKey);
          continue;
        }
        if (ts >= state.windowStart) {
          state.images += images;
          state.costUsd += costUsd;
          updatedKeys.add(meterKey);
        }
      }
    }
  }

  /** Summarize status of a single tool for `(ctx, timelineKey)` including in-flight slots. */
  summarizeTool(
    ctx: UserLimitContext | undefined,
    timelineKey: string | undefined,
    entry: ImageToolCatalogEntry,
  ): ImageToolQuotaSummary {
    const rule = this.matchRule(ctx, timelineKey);
    if (!rule || !ctx) {
      return {
        toolName: entry.toolName,
        skill: entry.skill,
        allowed: true,
        remainingImages: null,
        maxImages: null,
        remainingUsd: null,
        maxUsd: null,
      };
    }

    if (rule.allowedTools && !rule.allowedTools.includes(entry.toolName)) {
      return {
        toolName: entry.toolName,
        skill: entry.skill,
        allowed: false,
        remainingImages: 0,
        maxImages: 0,
        remainingUsd: null,
        maxUsd: null,
        blockedReason: `${entry.toolName} is not enabled for this user's tier.`,
      };
    }

    let remainingImages: number | null = null;
    let maxImages: number | null = null;
    let remainingUsd: number | null = null;
    let maxUsd: number | null = null;
    let blockedReason: string | undefined;
    let latestBlockedReset: number | undefined;

    for (const constraint of rule.constraints) {
      if (!constraintMatches(constraint, entry.toolName, entry.logicalModelId)) continue;
      const resolved = this.readConstraintState(rule, constraint, ctx);
      if (!resolved) continue; // e.g. {room_id}/{space_id} partition with absent ctx value
      const { state, meterKey } = resolved;
      const inflight = this.inFlight.get(meterKey) ?? 0;
      const effectiveImages = state.images + inflight;

      if (constraint.maxImages !== undefined) {
        const rem = Math.max(0, constraint.maxImages - effectiveImages);
        if (remainingImages === null || rem < remainingImages) {
          remainingImages = rem;
          maxImages = constraint.maxImages;
        }
        if (effectiveImages >= constraint.maxImages) {
          if (latestBlockedReset === undefined || state.resetsAt > latestBlockedReset) {
            latestBlockedReset = state.resetsAt;
            blockedReason =
              `${entry.toolName} limit reached (${effectiveImages}/${constraint.maxImages} images, ` +
              `resets ${this.formatResetsAt(state.resetsAt)})`;
          }
        }
      }
      if (constraint.maxUsd !== undefined) {
        const rem = Math.max(0, constraint.maxUsd - state.costUsd);
        if (remainingUsd === null || rem < remainingUsd) {
          remainingUsd = rem;
          maxUsd = constraint.maxUsd;
        }
        if (state.costUsd >= constraint.maxUsd) {
          if (latestBlockedReset === undefined || state.resetsAt > latestBlockedReset) {
            latestBlockedReset = state.resetsAt;
            blockedReason =
              `${entry.toolName} spend limit reached ($${state.costUsd.toFixed(2)}/$${constraint.maxUsd.toFixed(2)}, ` +
              `resets ${this.formatResetsAt(state.resetsAt)})`;
          }
        }
      }
    }

    return {
      toolName: entry.toolName,
      skill: entry.skill,
      allowed: !blockedReason,
      remainingImages,
      maxImages,
      remainingUsd,
      maxUsd,
      resetsAt: latestBlockedReset,
      blockedReason,
    };
  }

  /** Gate one tool call without reserving a slot. */
  checkTool(
    ctx: UserLimitContext | undefined,
    timelineKey: string | undefined,
    toolName: string,
    logicalModelId: string,
    catalog: readonly ImageToolCatalogEntry[],
  ): ImageGenUserLimitCheckResult {
    const target = catalog.find((e) => e.toolName === toolName) ?? { toolName, logicalModelId };
    const summary = this.summarizeTool(ctx, timelineKey, { ...target, logicalModelId });
    if (summary.allowed) {
      return { allowed: true, alternatives: [] };
    }
    const alternatives = catalog
      .filter((e) => e.toolName !== toolName)
      .map((e) => this.summarizeTool(ctx, timelineKey, e))
      .filter((s) => s.allowed);
    return {
      allowed: false,
      reason: summary.blockedReason,
      resetsAt: summary.resetsAt,
      alternatives,
    };
  }

  /**
   * Synchronously check AND reserve an in-flight image slot across all covering
   * meters so concurrent/parallel tool calls cannot race past `max_images`.
   * Caller MUST invoke `release()` in a `finally` block (after `recordToolUsage`).
   */
  reserveTool(
    ctx: UserLimitContext | undefined,
    timelineKey: string | undefined,
    toolName: string,
    logicalModelId: string,
    catalog: readonly ImageToolCatalogEntry[],
  ): { allowed: true; release: () => void } | { allowed: false; result: ImageGenUserLimitCheckResult } {
    const check = this.checkTool(ctx, timelineKey, toolName, logicalModelId, catalog);
    if (!check.allowed) {
      return { allowed: false, result: check };
    }

    const rule = this.matchRule(ctx, timelineKey);
    const reservedKeys: string[] = [];
    if (rule && ctx) {
      for (const constraint of rule.constraints) {
        if (!constraintMatches(constraint, toolName, logicalModelId)) continue;
        const meterKey = this.meterKeyForConstraint(rule, constraint, ctx);
        if (!meterKey) continue;
        this.inFlight.set(meterKey, (this.inFlight.get(meterKey) ?? 0) + 1);
        reservedKeys.push(meterKey);
      }
    }

    let released = false;
    return {
      allowed: true,
      release: () => {
        if (released) return;
        released = true;
        for (const k of reservedKeys) {
          const next = (this.inFlight.get(k) ?? 0) - 1;
          if (next <= 0) this.inFlight.delete(k);
          else this.inFlight.set(k, next);
        }
      },
    };
  }

  /** Format an actionable agent-facing error when a tool call is blocked. */
  formatBlockedMessage(
    ctx: UserLimitContext | undefined,
    timelineKey: string | undefined,
    result: ImageGenUserLimitCheckResult,
  ): string {
    const rule = this.matchRule(ctx, timelineKey);
    const resetStr = result.resetsAt ? this.formatResetsAt(result.resetsAt) : "later";
    const base = rule?.rejectionMessage
      ? rule.rejectionMessage.replace(/\{resets_at\}/g, resetStr)
      : result.reason ?? `Image generation limit reached (resets ${resetStr}).`;

    if (result.alternatives.length === 0) {
      return `${base} No other image tools are currently available for this user.`;
    }
    const altList = result.alternatives
      .map((a) => {
        const quota = formatQuotaBadge(a);
        const skillHint = a.skill ? ` — load skill "${a.skill}" to prompt for it` : "";
        return `${a.toolName} (${quota}${skillHint})`;
      })
      .join("; ");
    return `${base} Available alternatives for this user: ${altList}.`;
  }

  /**
   * Render a compact one-line live quota summary for all active image tools,
   * injected into `load_skill` tool results (outside the cached system prompt).
   * Returns `undefined` when there is no human user context (proactive/bot runs).
   */
  formatAvailabilityForUser(
    ctx: UserLimitContext | undefined,
    timelineKey: string | undefined,
    catalog: readonly ImageToolCatalogEntry[],
  ): string | undefined {
    if (!ctx || catalog.length === 0) return undefined;
    const parts = catalog.map((entry) => {
      const s = this.summarizeTool(ctx, timelineKey, entry);
      if (!s.allowed) {
        if (s.resetsAt) {
          return `${s.toolName}: ${formatQuotaBadge(s)} (resets ${this.formatResetsAt(s.resetsAt)})`;
        }
        return `${s.toolName}: unavailable for this user`;
      }
      return `${s.toolName}: ${formatQuotaBadge(s)}`;
    });
    return `Image tool quotas for this user: ${parts.join(" | ")}.`;
  }

  private meterKeyForConstraint(
    rule: NormalizedImageGenUserLimitRule,
    constraint: NormalizedImageGenConstraint,
    ctx: UserLimitContext,
  ): string | undefined {
    if (constraint.partitionKind === "room" && !ctx.roomId) return undefined;
    if (constraint.partitionKind === "space" && !ctx.spaceIds?.[0]) return undefined;
    const partitionKey =
      constraint.partitionKind === "global"
        ? constraint.partition
        : renderPartition(constraint.partition, ctx);
    return meterKeyOf(rule.order, constraint.index, partitionKey);
  }

  private buildSeedFilter(
    rule: NormalizedImageGenUserLimitRule,
    constraint: NormalizedImageGenConstraint,
    ctx: UserLimitContext,
    since: number,
    until: number,
  ): UsageCostFilter {
    const filter: UsageCostFilter = {
      since,
      until,
      classes: ["tool"],
      ...(constraint.tools ? { tools: constraint.tools } : {}),
      ...(constraint.models ? { models: constraint.models } : {}),
      ...(rule.timelineKeyPrefixes ? { timelineKeyPrefixes: rule.timelineKeyPrefixes } : {}),
    };
    if (constraint.partitionKind === "user") {
      filter.triggerSenderIds = [ctx.userId];
    } else if (constraint.partitionKind === "room" && ctx.roomId) {
      filter.roomIds = [ctx.roomId];
    } else if (constraint.partitionKind === "space" && ctx.spaceIds?.[0]) {
      filter.spaceIds = [ctx.spaceIds[0]];
    }
    return filter;
  }

  private readConstraintState(
    rule: NormalizedImageGenUserLimitRule,
    constraint: NormalizedImageGenConstraint,
    ctx: UserLimitContext,
  ): { state: MeterState; meterKey: string } | undefined {
    const meterKey = this.meterKeyForConstraint(rule, constraint, ctx);
    if (!meterKey) return undefined;

    const now = this.now();
    // Rolling windows always evaluate live against SQLite (no stale 2× cached lockouts).
    if (constraint.window.type === "rolling") {
      const since = now - constraint.window.durationMs;
      const filter = this.buildSeedFilter(rule, constraint, ctx, since, now + 1);
      const images = this.options.sumUsageImages(filter);
      const costUsd = this.options.sumUsageCost(filter);
      const oldestTs = this.options.minUsageTs?.(filter) ?? null;
      const resetsAt = (oldestTs ?? now) + constraint.window.durationMs;
      return {
        meterKey,
        state: { images, costUsd, windowStart: since, resetsAt },
      };
    }

    const cached = this.meters.get(meterKey);
    if (cached && now < cached.resetsAt) {
      return { meterKey, state: cached };
    }

    const win = resolveWindow(constraint.window, now);
    const filter = this.buildSeedFilter(rule, constraint, ctx, win.start, win.resetsAt);
    const state: MeterState = {
      images: this.options.sumUsageImages(filter),
      costUsd: this.options.sumUsageCost(filter),
      windowStart: win.start,
      resetsAt: win.resetsAt,
    };
    this.meters.set(meterKey, state);
    return { meterKey, state };
  }

  private incrementCalendarMeter(
    rule: NormalizedImageGenUserLimitRule,
    constraint: NormalizedImageGenConstraint,
    ctx: UserLimitContext,
    meterKey: string,
    ts: number,
    images: number,
    costUsd: number,
  ): void {
    let state = this.meters.get(meterKey);
    if (!state || ts >= state.resetsAt) {
      // Seed synchronously BEFORE the async ledger insert settles so an event
      // landing right after midnight / on a cold meter is never dropped.
      const win = resolveWindow(constraint.window, ts);
      const filter = this.buildSeedFilter(rule, constraint, ctx, win.start, win.resetsAt);
      state = {
        images: this.options.sumUsageImages(filter),
        costUsd: this.options.sumUsageCost(filter),
        windowStart: win.start,
        resetsAt: win.resetsAt,
      };
      this.meters.set(meterKey, state);
    }
    if (ts >= state.windowStart && ts < state.resetsAt) {
      state.images += images;
      state.costUsd += costUsd;
    }
  }
}

function ruleMatchesScope(
  c: CompiledRule,
  ctx: UserLimitContext,
  timelineKey: string | undefined,
): boolean {
  if (c.rule.timelineKeyPrefixes && c.rule.timelineKeyPrefixes.length > 0) {
    if (!timelineKey) return false;
    if (!c.rule.timelineKeyPrefixes.some((p) => timelineKey.startsWith(`${p}:`))) return false;
  }
  if (c.userMatchers && !c.userMatchers.some((m) => m(ctx.userId))) return false;
  if (c.roomMatchers && (!ctx.roomId || !c.roomMatchers.some((m) => m(ctx.roomId!)))) return false;
  if (
    c.spaceMatchers &&
    (!ctx.spaceIds || !ctx.spaceIds.some((sid) => c.spaceMatchers!.some((m) => m(sid))))
  ) {
    return false;
  }
  return true;
}

function constraintMatches(
  constraint: NormalizedImageGenConstraint,
  toolName: string,
  logicalModelId: string | undefined,
): boolean {
  if (constraint.tools && !constraint.tools.includes(toolName)) return false;
  if (constraint.models && (!logicalModelId || !constraint.models.includes(logicalModelId))) {
    return false;
  }
  return true;
}

function meterKeyOf(ruleOrder: number, constraintIndex: number, partitionKey: string): string {
  return `imggen:${ruleOrder}:${constraintIndex}:${partitionKey}`;
}

function formatQuotaBadge(s: ImageToolQuotaSummary): string {
  const pieces: string[] = [];
  if (s.remainingImages !== null && s.maxImages !== null) {
    pieces.push(`${s.remainingImages}/${s.maxImages} left`);
  }
  if (s.remainingUsd !== null && s.maxUsd !== null) {
    pieces.push(`$${s.remainingUsd.toFixed(2)}/$${s.maxUsd.toFixed(2)} left`);
  }
  return pieces.length > 0 ? pieces.join(", ") : "available (uncapped)";
}

function defaultFormatResetsAt(tsMs: number): string {
  return new Date(tsMs).toISOString().replace(".000Z", " UTC").replace("T", " ");
}
