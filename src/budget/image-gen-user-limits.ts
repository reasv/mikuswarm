// =============================================================================
// ImageGenUserLimitEngine (spec IMAGE-GEN-V2 §4).
//
// Sibling to UserLimitEngine for image-generation tools: per-user / shared-pool
// count (`max_images`) and spend (`max_usd`) caps + explicit tool access
// tiering (`allowed_tools`), seeded lazily from existing `usage_events` rows
// (zero schema migrations) and incremented in-memory on every image tool call.
// =============================================================================

import type { UsageCostFilter } from "../storage/database.js";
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

export interface NormalizedImageGenConstraint {
  index: number;
  tools?: string[];
  models?: string[];
  maxImages?: number;
  maxUsd?: number;
  window: WindowSpec;
  partition: string;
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

    // Agent/account prefix resolution (same contract as normalizeUserLimits).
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
          warnings.push(`${label}.allowed_tools names "${t}", which is not a registered image tool.`);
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
            warnings.push(`${cLabel} references "${t}", which is not a registered image tool.`);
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

      const partition = rc.partition?.trim() || "{user_id}";
      constraints.push({
        index: c,
        tools,
        models: rc.models && rc.models.length > 0 ? [...new Set(rc.models)] : undefined,
        maxImages: rc.max_images,
        maxUsd: rc.max_usd,
        window,
        partition,
        shared: partition !== "{user_id}",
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
  /** Remaining images in the tightest image-count cap (null = uncapped by count). */
  remainingImages: number | null;
  maxImages: number | null;
  /** Remaining USD in the tightest USD cap (null = uncapped by USD). */
  remainingUsd: number | null;
  maxUsd: number | null;
  /** Earliest reset timestamp (ms epoch) if currently blocked, else undefined. */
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
) => { allowed: true } | { allowed: false; message: string };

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
  now?: () => number;
  formatResetsAt?: (tsMs: number) => string;
}

export class ImageGenUserLimitEngine {
  private readonly compiled: CompiledRule[];
  private readonly meters = new Map<string, MeterState>();
  private readonly now: () => number;
  private readonly formatResetsAt: (tsMs: number) => string;

  constructor(private readonly options: ImageGenUserLimitEngineOptions) {
    this.now = options.now ?? Date.now;
    this.formatResetsAt = options.formatResetsAt ?? defaultFormatResetsAt;
    this.compiled = options.rules.map((rule) => ({
      rule,
      userMatchers: rule.user?.map(compileGlob),
      roomMatchers: rule.room?.map(compileGlob),
      spaceMatchers: rule.space?.map(compileGlob),
    }));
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
      if (c.rule.timelineKeyPrefixes && c.rule.timelineKeyPrefixes.length > 0) {
        if (!timelineKey) continue;
        const prefixHit = c.rule.timelineKeyPrefixes.some((p) => timelineKey.startsWith(`${p}:`));
        if (!prefixHit) continue;
      }
      if (c.userMatchers && !c.userMatchers.some((m) => m(ctx.userId))) continue;
      if (c.roomMatchers && (!ctx.roomId || !c.roomMatchers.some((m) => m(ctx.roomId!)))) continue;
      if (
        c.spaceMatchers &&
        (!ctx.spaceIds || !ctx.spaceIds.some((sid) => c.spaceMatchers!.some((m) => m(sid))))
      ) {
        continue;
      }
      return c.rule;
    }
    return undefined;
  }

  /**
   * Synchronously record a completed image tool usage event into all currently
   * cached matching meters (and keep counters hot without re-querying SQLite).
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
    const roomId = event.roomId ?? extractRoomFromTimelineKey(event.timelineKey ?? undefined);
    const spaceIds = event.spaceId ? [event.spaceId] : undefined;
    const ctx: UserLimitContext | undefined = userId ? { userId, roomId, spaceIds } : undefined;
    const rule = this.matchRule(ctx, event.timelineKey ?? undefined);
    if (!rule || !ctx) return;

    for (const constraint of rule.constraints) {
      if (!constraintMatches(constraint, toolName, event.logicalModelId ?? undefined)) continue;
      const partitionKey = renderPartition(constraint.partition, ctx);
      const key = meterKeyOf(rule.order, constraint.index, partitionKey);
      const state = this.meters.get(key);
      if (!state) continue; // lazy — will seed fresh from SQLite on next check
      if (ts >= state.resetsAt) {
        this.meters.delete(key);
        continue;
      }
      if (ts >= state.windowStart) {
        state.images += images;
        state.costUsd += costUsd;
      }
    }
  }

  /** Summarize status of a single tool for `(ctx, timelineKey)`. */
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
    let resetsAt: number | undefined;

    for (const constraint of rule.constraints) {
      if (!constraintMatches(constraint, entry.toolName, entry.logicalModelId)) continue;
      const meter = this.getOrSeedMeter(rule, constraint, ctx);
      if (constraint.maxImages !== undefined) {
        const rem = Math.max(0, constraint.maxImages - meter.images);
        if (remainingImages === null || rem < remainingImages) {
          remainingImages = rem;
          maxImages = constraint.maxImages;
        }
        if (meter.images >= constraint.maxImages && !blockedReason) {
          resetsAt = meter.resetsAt;
          blockedReason =
            `${entry.toolName} limit reached (${meter.images}/${constraint.maxImages} images, ` +
            `resets ${this.formatResetsAt(meter.resetsAt)})`;
        }
      }
      if (constraint.maxUsd !== undefined) {
        const rem = Math.max(0, constraint.maxUsd - meter.costUsd);
        if (remainingUsd === null || rem < remainingUsd) {
          remainingUsd = rem;
          maxUsd = constraint.maxUsd;
        }
        if (meter.costUsd >= constraint.maxUsd && !blockedReason) {
          resetsAt = meter.resetsAt;
          blockedReason =
            `${entry.toolName} spend limit reached ($${meter.costUsd.toFixed(2)}/$${constraint.maxUsd.toFixed(2)}, ` +
            `resets ${this.formatResetsAt(meter.resetsAt)})`;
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
      resetsAt,
      blockedReason,
    };
  }

  /** Gate one tool call and return actionable alternatives if blocked. */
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
   * Render a compact one-line live quota summary for all configured image tools,
   * injected into `load_skill` tool results (outside the cached system prompt).
   */
  formatAvailabilityForUser(
    ctx: UserLimitContext | undefined,
    timelineKey: string | undefined,
    catalog: readonly ImageToolCatalogEntry[],
  ): string | undefined {
    if (catalog.length === 0) return undefined;
    const parts = catalog.map((entry) => {
      const s = this.summarizeTool(ctx, timelineKey, entry);
      if (!s.allowed) {
        if (s.resetsAt) {
          return `${s.toolName}: 0/${s.maxImages ?? "?"} left (resets ${this.formatResetsAt(s.resetsAt)})`;
        }
        return `${s.toolName}: unavailable for this user`;
      }
      return `${s.toolName}: ${formatQuotaBadge(s)}`;
    });
    return `Image tool quotas for this user: ${parts.join(" | ")}.`;
  }

  private getOrSeedMeter(
    rule: NormalizedImageGenUserLimitRule,
    constraint: NormalizedImageGenConstraint,
    ctx: UserLimitContext,
  ): MeterState {
    const now = this.now();
    const partitionKey = renderPartition(constraint.partition, ctx);
    const key = meterKeyOf(rule.order, constraint.index, partitionKey);
    const cached = this.meters.get(key);
    if (cached && now < cached.resetsAt) {
      return cached;
    }

    const win = resolveWindow(constraint.window, now);
    const filter: UsageCostFilter = {
      since: win.start,
      until: win.resetsAt,
      classes: ["tool"],
      ...(constraint.tools ? { tools: constraint.tools } : {}),
      ...(constraint.models ? { models: constraint.models } : {}),
      ...(rule.timelineKeyPrefixes ? { timelineKeyPrefixes: rule.timelineKeyPrefixes } : {}),
    };
    if (!constraint.shared) {
      filter.triggerSenderIds = [ctx.userId];
    } else if (constraint.partition === "{room_id}" && ctx.roomId) {
      filter.roomIds = [ctx.roomId];
    } else if (constraint.partition === "{space_id}" && ctx.spaceIds?.[0]) {
      filter.spaceIds = [ctx.spaceIds[0]];
    }
    // For static shared partitions like "all-users" (not user/room/space scoped),
    // the filter spans all matching tool rows in the window (and rule's timelineKeyPrefixes).

    const images = this.options.sumUsageImages(filter);
    const costUsd = this.options.sumUsageCost(filter);
    const state: MeterState = {
      images,
      costUsd,
      windowStart: win.start,
      resetsAt: win.resetsAt,
    };
    this.meters.set(key, state);
    return state;
  }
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

function extractRoomFromTimelineKey(timelineKey: string | undefined): string | undefined {
  if (!timelineKey) return undefined;
  const parts = timelineKey.split(":");
  if (parts.length < 3) return undefined;
  return parts.slice(2).join(":");
}
