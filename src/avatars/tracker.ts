/**
 * Automatic avatar tracking (ARCHITECTURE.md §6b "Avatar tracking"): on a live
 * user message in a tracked room, detect whether the sender's current avatar
 * has an up-to-date cached image, and when not, resolve + download it through
 * {@link AvatarService.refresh}, which stores it and wakes the caption pool.
 *
 * Called fire-and-forget from the ingest path (`handleInbound`, next to the
 * identity upsert); never blocks routing, never throws.
 */
import type { ChannelClient, InboundChatEvent } from "../types.js";
import type { Logger } from "../observability/index.js";
import type { VisibilityMode } from "../visibility/index.js";
import { buildTimelineKey, parseTimelineKey } from "../storage/timeline-key.js";
import type { AvatarService } from "./service.js";
import type { AvatarStore } from "./store.js";

/** Default per (user, scope) floor between live re-resolutions: 6 h. */
export const DEFAULT_AVATAR_RECHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface AvatarTrackerConfig {
  /** `[avatars].auto_caption` (default false). */
  autoCaption: boolean;
  /** `[avatars].deny_rooms`: timeline keys or native room/channel ids. */
  denyRooms: readonly string[];
  /** `[avatars].recheck_interval_ms`. */
  recheckIntervalMs: number;
}

export interface AvatarTrackerOptions {
  config: AvatarTrackerConfig;
  service: AvatarService;
  /** Resolved visibility mode of a timeline (isolated rooms are skipped). */
  visibilityMode: (timelineKey: string) => VisibilityMode;
  /** Whether the provider has `capabilities.avatars`. */
  providerHasAvatars: (provider: string) => boolean;
  /**
   * Whether the stored event is a backfetched (history) row. Backfetched history
   * is inserted by the backfetch coordinators and never enters the live ingest
   * path; this also skips a live delivery of a message already stored as one.
   */
  isBackfetch?: (eventId: string) => boolean;
  /** The channel client for the event's room (resolveAvatar + avatarScope). */
  channelClientFor: (inbound: InboundChatEvent) => ChannelClient | undefined;
  logger?: Logger;
  now?: () => number;
}

/** Whether a stored avatar needs a live refresh (§6b change detection). */
export function avatarNeedsRefresh(
  store: AvatarStore,
  provider: string,
  userId: string,
  channelScope: string | undefined,
  eventAvatarKey: string | undefined,
  recheckIntervalMs: number,
  now: number,
): boolean {
  const current = store.current(provider, userId, channelScope);
  if (!current) return true;
  const { row } = current;
  const due = now - row.checked_at >= recheckIntervalMs;
  if (eventAvatarKey !== undefined) {
    // The event says which avatar is current: a string compare, no request.
    if (row.avatar_key !== eventAvatarKey) return true;
    // Same key but its image never downloaded: retry after the floor.
    return row.avatar_key !== null && row.content_hash === null && due;
  }
  return due;
}

export class AvatarTracker {
  private readonly deny: Set<string>;
  private readonly now: () => number;

  constructor(private readonly options: AvatarTrackerOptions) {
    this.deny = new Set(options.config.denyRooms.map((r) => r.trim()).filter(Boolean));
    this.now = options.now ?? Date.now;
  }

  /** Whether the room is in `[avatars].deny_rooms` (by key, thread-stripped key, or native id). */
  isDenied(inbound: InboundChatEvent): boolean {
    if (this.deny.size === 0) return false;
    const candidates = [inbound.timelineKey, inbound.outboundTarget?.roomId];
    const parsed = parseTimelineKey(inbound.timelineKey);
    if (parsed) {
      candidates.push(parsed.channelId, parsed.threadId);
      if (parsed.threadId) {
        candidates.push(buildTimelineKey({ provider: parsed.provider, accountId: parsed.accountId, kind: parsed.kind, channelId: parsed.channelId }));
      }
    }
    return candidates.some((c) => c !== undefined && this.deny.has(c));
  }

  /** The §6b gate: which inbound messages the tracker looks at. */
  shouldTrack(inbound: InboundChatEvent): boolean {
    if (!this.options.config.autoCaption) return false;
    if (inbound.edit) return false;
    const event = inbound.event;
    if (event.role !== "user") return false;
    if (event.sender.isSelf || event.sender.isWebhook) return false;
    if (!event.sender.id) return false;
    if (!this.options.providerHasAvatars(inbound.provider)) return false;
    if (this.options.visibilityMode(inbound.timelineKey) === "isolated") return false;
    if (this.isDenied(inbound)) return false;
    if (this.options.isBackfetch?.(event.id)) return false;
    return true;
  }

  /** Fire-and-forget entry point from the ingest path. */
  onInbound(inbound: InboundChatEvent): void {
    try {
      if (!this.shouldTrack(inbound)) return;
      void this.track(inbound).catch((error) =>
        this.options.logger?.warn("avatar_track_failed", {
          provider: inbound.provider,
          userId: inbound.event.sender.id,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } catch (error) {
      this.options.logger?.warn("avatar_track_failed", {
        provider: inbound.provider,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Check one message's sender; resolves the refresh when one was started (tests await it). */
  async track(inbound: InboundChatEvent): Promise<"skipped" | "fresh" | "refreshed"> {
    if (!this.shouldTrack(inbound)) return "skipped";
    const client = this.options.channelClientFor(inbound);
    if (!client?.resolveAvatar) return "skipped";
    const provider = inbound.provider;
    const userId = inbound.event.sender.id;
    const scope = client.avatarScope;
    const service = this.options.service;
    if (service.isRefreshing(provider, userId, scope)) return "fresh";
    const needs = avatarNeedsRefresh(
      service.store,
      provider,
      userId,
      scope,
      inbound.event.sender.avatarKey,
      this.options.config.recheckIntervalMs,
      this.now(),
    );
    if (!needs) return "fresh";
    const result = await service.refresh(provider, client, userId);
    if (result.status === "error") {
      this.options.logger?.info("avatar_refresh_failed", { provider, userId, error: result.error });
    }
    return "refreshed";
  }
}
