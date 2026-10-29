/**
 * Avatar resolution into the shared cache (ARCHITECTURE.md §6b "Avatar
 * tracking"): resolve a user's avatar through the provider's
 * `ChannelClient.resolveAvatar`, download it (provider download or the shared
 * FetchClient, same limits as the `avatar` tool), store it by content hash and
 * record the user's current avatar. One code path for the ingest tracker,
 * `member_info` and the `avatar` tool's own downloads.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import type { AvatarRef, ChannelClient } from "../types.js";
import type { FetchClient } from "../enrichment/fetch-client.js";
import type { Logger } from "../observability/index.js";
import { fetchImageUrl } from "../tools/image-input.js";
import type { AvatarImageRow, AvatarStore, CurrentAvatar } from "./store.js";

/** Per-avatar download ceiling (matches the `avatar` tool's). */
export const AVATAR_CACHE_MAX_BYTES = 10 * 1024 * 1024;

export interface AvatarServiceOptions {
  store: AvatarStore;
  /** Fetches public avatar URLs (Discord CDN). Absent = URL refs cannot be downloaded. */
  fetchClient?: FetchClient;
  /** Download ceiling; min(this, {@link AVATAR_CACHE_MAX_BYTES}). */
  maxBytes?: number;
  /** A new image row was stored (pending caption): wake the caption pool. */
  onNewImage?: (image: AvatarImageRow) => void;
  logger?: Logger;
}

export type AvatarRefreshResult =
  | { status: "ok"; ref: AvatarRef; image: AvatarImageRow; current: CurrentAvatar | undefined }
  | { status: "none"; current: CurrentAvatar | undefined }
  | { status: "not_found" }
  | { status: "error"; error: string; current: CurrentAvatar | undefined };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class AvatarService {
  private readonly inFlight = new Map<string, Promise<AvatarRefreshResult>>();
  private readonly maxBytes: number;

  constructor(private readonly options: AvatarServiceOptions) {
    this.maxBytes = Math.min(options.maxBytes ?? AVATAR_CACHE_MAX_BYTES, AVATAR_CACHE_MAX_BYTES);
  }

  get store(): AvatarStore {
    return this.options.store;
  }

  /** Whether a refresh of (provider, user, scope) is running in this process. */
  isRefreshing(provider: string, userId: string, channelScope?: string): boolean {
    return this.inFlight.has(`${provider}\0${userId}\0${channelScope ?? ""}`);
  }

  /**
   * Resolve `userId`'s avatar live from `client`, download and store it, and
   * record the result. Concurrent calls for the same (provider, user, scope)
   * share one run. Never throws: failures come back as `status: "error"` (and
   * are recorded on the user's row as `last_error`).
   */
  refresh(provider: string, client: ChannelClient, userId: string): Promise<AvatarRefreshResult> {
    const channelScope = client.avatarScope;
    const key = `${provider}\0${userId}\0${channelScope ?? ""}`;
    const running = this.inFlight.get(key);
    if (running) return running;
    const run = this.doRefresh(provider, client, userId, channelScope).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, run);
    return run;
  }

  private async doRefresh(
    provider: string,
    client: ChannelClient,
    userId: string,
    channelScope: string | undefined,
  ): Promise<AvatarRefreshResult> {
    const store = this.options.store;
    let ref: AvatarRef | null | undefined;
    try {
      if (!client.resolveAvatar) return { status: "not_found" };
      ref = await client.resolveAvatar(userId);
    } catch (error) {
      const message = errorMessage(error);
      await this.recordCheckFailure(provider, userId, channelScope, message);
      return { status: "error", error: message, current: store.current(provider, userId, channelScope) };
    }
    if (ref === undefined) return { status: "not_found" };
    if (ref === null) {
      await store.recordResolution({ provider, userId, channelScope, ref: null });
      return { status: "none", current: store.current(provider, userId, channelScope) };
    }
    try {
      const { raw, contentType } = await this.download(ref);
      const image = await this.recordFetched(provider, channelScope, ref, raw, contentType);
      return { status: "ok", ref, image, current: store.current(provider, userId, channelScope) };
    } catch (error) {
      const message = errorMessage(error);
      await store
        .recordResolution({ provider, userId, channelScope, ref, error: message })
        .catch(() => {});
      return { status: "error", error: message, current: store.current(provider, userId, channelScope) };
    }
  }

  /** A failed resolve keeps the stored avatar; it only stamps `checked_at` + `last_error`. */
  private async recordCheckFailure(provider: string, userId: string, channelScope: string | undefined, message: string): Promise<void> {
    const store = this.options.store;
    const row = (channelScope ? store.getUserAvatar(provider, userId, channelScope) : undefined) ?? store.getUserAvatar(provider, userId, "");
    if (!row) return;
    await store
      .recordResolution({
        provider,
        userId,
        channelScope: row.scope || channelScope,
        ref: row.avatar_key && row.source ? { key: row.avatar_key, source: row.source } : null,
        contentHash: row.content_hash,
        error: message,
      })
      .catch(() => {});
  }

  /** Download one ref's bytes (provider download for mxc, FetchClient for URLs). */
  async download(ref: AvatarRef): Promise<{ raw: Buffer; contentType?: string }> {
    const maxBytes = this.maxBytes;
    let raw: Buffer;
    let contentType: string | undefined;
    if (ref.download) {
      await mkdir(this.options.store.dir, { recursive: true });
      const tmp = path.join(this.options.store.dir, `.dl.${randomBytes(8).toString("hex")}.tmp`);
      try {
        const out = await ref.download(tmp, maxBytes);
        contentType = out.contentType;
        raw = await readFile(tmp);
      } finally {
        await unlink(tmp).catch(() => {});
      }
    } else if (ref.url) {
      if (!this.options.fetchClient) throw new Error("avatar downloads are unavailable");
      ({ raw, contentType } = await fetchImageUrl(this.options.fetchClient, ref.url, maxBytes, "avatar"));
    } else {
      throw new Error("the platform returned no way to fetch this avatar");
    }
    if (raw.byteLength > maxBytes) {
      throw new Error(`the avatar is larger than the ${Math.round(maxBytes / 1024 / 1024)} MiB avatar limit`);
    }
    return { raw, contentType };
  }

  /**
   * Store downloaded avatar bytes by content hash (dedup: a known hash reuses its
   * row and caption). Wakes the caption pool when the image still needs one.
   */
  async ingest(raw: Buffer, contentType?: string): Promise<AvatarImageRow> {
    const { image, isNew } = await this.options.store.ingestBytes(raw, contentType);
    if (isNew || image.caption_status === "pending") {
      try {
        this.options.onNewImage?.(image);
      } catch {
        /* notification is best-effort */
      }
    }
    return image;
  }

  /** Record `ref` (with its stored image) as the user's current avatar. */
  async recordUser(
    provider: string,
    channelScope: string | undefined,
    ref: Pick<AvatarRef, "userId" | "key" | "source">,
    contentHash: string | null,
  ): Promise<void> {
    await this.options.store.recordResolution({
      provider,
      userId: ref.userId,
      channelScope,
      ref: { key: ref.key, source: ref.source },
      contentHash,
    });
  }

  /**
   * Store already-downloaded avatar bytes and record them as the user's current
   * avatar ({@link ingest} + {@link recordUser}).
   */
  async recordFetched(
    provider: string,
    channelScope: string | undefined,
    ref: Pick<AvatarRef, "userId" | "key" | "source">,
    raw: Buffer,
    contentType?: string,
  ): Promise<AvatarImageRow> {
    const image = await this.ingest(raw, contentType);
    await this.recordUser(provider, channelScope, ref, image.content_hash);
    return image;
  }

  /** Record that a user has no avatar (the `avatar` tool's `none` result). */
  async recordNone(provider: string, channelScope: string | undefined, userId: string): Promise<void> {
    await this.options.store.recordResolution({ provider, userId, channelScope, ref: null });
  }

  logWarn(message: string, data: Record<string, unknown>): void {
    this.options.logger?.warn(message, data);
  }
}
