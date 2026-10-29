/**
 * Avatar caption cache store (ARCHITECTURE.md §6 "Avatar caption cache", §6b
 * "Avatar tracking"): the `avatar_images` / `user_avatars` tables plus the shared
 * image directory `<data_dir>/avatars/`. Reads are synchronous (`storage.read`);
 * every write goes through the single-writer queue (`storage.write`).
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type { Storage } from "../storage/index.js";
import type { RawTokenUsage } from "../agent/usage.js";
import type { AvatarSource } from "../types.js";
import { RASTER_MAX_INPUT_PIXELS } from "../media/index.js";
import { describeContent, sniffImageMime } from "../media/sniff.js";

export type AvatarCaptionStatus = "pending" | "processing" | "complete" | "failed";

export interface AvatarImageRow {
  content_hash: string;
  /** File name relative to the avatar directory (`<hash>.<ext>`). */
  local_path: string;
  mime_type: string | null;
  width: number | null;
  height: number | null;
  size_bytes: number | null;
  caption: string | null;
  caption_model: string | null;
  caption_status: AvatarCaptionStatus;
  caption_error: string | null;
  caption_attempts: number;
  caption_input_tokens: number | null;
  caption_output_tokens: number | null;
  caption_cache_read_tokens: number | null;
  caption_total_tokens: number | null;
  caption_cost: number | null;
  created_at: number;
  updated_at: number;
}

export interface UserAvatarRow {
  provider: string;
  user_id: string;
  /** `''` = global/profile avatar; else the channel scope (Discord guild id, Matrix room id). */
  scope: string;
  /** mxc URI / CDN URL; null = the user has no avatar. */
  avatar_key: string | null;
  source: AvatarSource | null;
  /** The downloaded image behind `avatar_key`; null until downloaded. */
  content_hash: string | null;
  checked_at: number;
  changed_at: number;
  last_error: string | null;
}

/** A user's current avatar as seen from one channel scope, with its image row. */
export interface CurrentAvatar {
  row: UserAvatarRow;
  image?: AvatarImageRow;
}

/** Scope a resolution of `source` is stored under, seen from `channelScope`. */
export function avatarScopeFor(source: AvatarSource | null | undefined, channelScope: string | undefined): string {
  if ((source === "room" || source === "server") && channelScope) return channelScope;
  return "";
}

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/avif": "avif",
  "image/svg+xml": "svg",
};

export interface RecordResolutionInput {
  provider: string;
  userId: string;
  /** The channel scope the resolution was made from (Discord guild id, Matrix room id), if any. */
  channelScope?: string;
  /** The resolved avatar's key and source; `null` = the user has no avatar. */
  ref: { key: string; source: AvatarSource } | null;
  /** The downloaded image's hash (null/absent = not downloaded). */
  contentHash?: string | null;
  /** Download failure (recorded on the row; the row keeps no image). */
  error?: string;
  now?: number;
}

export class AvatarStore {
  constructor(
    private readonly storage: Storage,
    /** Absolute shared avatar directory (`<data_dir>/avatars`). */
    readonly dir: string,
  ) {}

  /** Absolute path of an image row's file. */
  pathOf(image: Pick<AvatarImageRow, "local_path">): string {
    return path.join(this.dir, image.local_path);
  }

  getImage(contentHash: string): AvatarImageRow | undefined {
    return this.storage.read(
      (db) => db.prepare(`select * from avatar_images where content_hash = ?`).get(contentHash) as AvatarImageRow | undefined,
    );
  }

  getUserAvatar(provider: string, userId: string, scope: string): UserAvatarRow | undefined {
    return this.storage.read(
      (db) =>
        db
          .prepare(`select * from user_avatars where provider = ? and user_id = ? and scope = ?`)
          .get(provider, userId, scope) as UserAvatarRow | undefined,
    );
  }

  /**
   * The user's current avatar as seen from `channelScope`: that scope's row when
   * present, else the global (`''`) row. Undefined when nothing is stored.
   */
  current(provider: string, userId: string, channelScope?: string): CurrentAvatar | undefined {
    const row =
      (channelScope ? this.getUserAvatar(provider, userId, channelScope) : undefined) ??
      this.getUserAvatar(provider, userId, "");
    if (!row) return undefined;
    const image = row.content_hash ? this.getImage(row.content_hash) : undefined;
    return image ? { row, image } : { row };
  }

  /**
   * Store downloaded avatar bytes by content hash. Non-image bytes are rejected.
   * An image already known by its hash is reused as-is (no new file, no new
   * caption: dedup). Returns the row and whether it was new.
   */
  async ingestBytes(raw: Buffer, contentType?: string, now = Date.now()): Promise<{ image: AvatarImageRow; isNew: boolean }> {
    const mimeType = sniffImageMime(raw);
    if (mimeType === null) {
      throw new Error(`the avatar is not an image (its content is ${describeContent(raw, contentType)})`);
    }
    const contentHash = createHash("sha256").update(raw).digest("hex");
    const existing = this.getImage(contentHash);
    if (existing) return { image: existing, isNew: false };

    const fileName = `${contentHash}.${EXT_BY_MIME[mimeType] ?? "img"}`;
    const absolute = path.join(this.dir, fileName);
    await mkdir(this.dir, { recursive: true });
    const present = await stat(absolute).then((s) => s.size === raw.byteLength, () => false);
    if (!present) {
      const tmp = path.join(this.dir, `.${fileName}.${randomBytes(6).toString("hex")}.tmp`);
      try {
        await writeFile(tmp, raw);
        await rename(tmp, absolute);
      } catch (error) {
        await unlink(tmp).catch(() => {});
        throw error;
      }
    }
    let width: number | null = null;
    let height: number | null = null;
    try {
      const meta = await sharp(raw, { limitInputPixels: RASTER_MAX_INPUT_PIXELS }).metadata();
      width = meta.width ?? null;
      height = meta.height ?? null;
    } catch {
      /* dimensions are informational */
    }
    const inserted = await this.storage.write((db) => {
      const result = db
        .prepare(
          `insert or ignore into avatar_images
             (content_hash, local_path, mime_type, width, height, size_bytes, caption_status, caption_attempts, created_at, updated_at)
           values (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
        )
        .run(contentHash, fileName, mimeType, width, height, raw.byteLength, now, now);
      return result.changes > 0;
    });
    return { image: this.getImage(contentHash)!, isNew: inserted };
  }

  /**
   * Record one live resolution of a user's avatar (§6b). The row goes under the
   * scope the source belongs to; a global-scope result also removes the user's
   * row for `channelScope` (the per-channel avatar is gone there). `changed_at`
   * moves only when the key differs; a key change without a downloaded image
   * clears `content_hash`, so the old caption is never reported as current.
   */
  async recordResolution(input: RecordResolutionInput): Promise<void> {
    const now = input.now ?? Date.now();
    const scope = avatarScopeFor(input.ref?.source, input.channelScope);
    const key = input.ref?.key ?? null;
    const source = input.ref?.source ?? null;
    await this.storage.write((db) => {
      const existing = db
        .prepare(`select avatar_key, content_hash, changed_at from user_avatars where provider = ? and user_id = ? and scope = ?`)
        .get(input.provider, input.userId, scope) as { avatar_key: string | null; content_hash: string | null; changed_at: number } | undefined;
      const keyChanged = !existing || existing.avatar_key !== key;
      const contentHash =
        input.contentHash !== undefined && input.contentHash !== null
          ? input.contentHash
          : keyChanged
            ? null
            : (existing?.content_hash ?? null);
      db.prepare(
        `insert into user_avatars (provider, user_id, scope, avatar_key, source, content_hash, checked_at, changed_at, last_error)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict (provider, user_id, scope) do update set
           avatar_key = excluded.avatar_key, source = excluded.source, content_hash = excluded.content_hash,
           checked_at = excluded.checked_at, changed_at = excluded.changed_at, last_error = excluded.last_error`,
      ).run(
        input.provider,
        input.userId,
        scope,
        key,
        source,
        contentHash,
        now,
        keyChanged ? now : existing!.changed_at,
        input.error ?? null,
      );
      if (scope === "" && input.channelScope) {
        db.prepare(`delete from user_avatars where provider = ? and user_id = ? and scope = ?`).run(
          input.provider,
          input.userId,
          input.channelScope,
        );
      }
    });
  }

  /**
   * Claim up to `limit` pending images for captioning: CAS pending → processing,
   * incrementing `caption_attempts` in the same statement (oldest first).
   */
  claimPending(limit: number): Promise<AvatarImageRow[]> {
    if (limit <= 0) return Promise.resolve([]);
    return this.storage.write((db) => {
      const rows = db
        .prepare(`select * from avatar_images where caption_status = 'pending' order by created_at asc limit ?`)
        .all(limit) as AvatarImageRow[];
      const now = Date.now();
      const update = db.prepare(
        `update avatar_images set caption_status = 'processing', caption_attempts = caption_attempts + 1, updated_at = ?
         where content_hash = ? and caption_status = 'pending'`,
      );
      const claimed: AvatarImageRow[] = [];
      for (const row of rows) {
        if (update.run(now, row.content_hash).changes > 0) {
          claimed.push({ ...row, caption_status: "processing", caption_attempts: row.caption_attempts + 1, updated_at: now });
        }
      }
      return claimed;
    });
  }

  /**
   * Claim one image for an on-demand caption (the `avatar` tool on a cache miss):
   * CAS from `pending`/`failed` (or `processing` when `takeProcessing`) to
   * `processing`, incrementing `caption_attempts`. Undefined when not claimable.
   */
  claimOne(contentHash: string, takeProcessing = false): Promise<AvatarImageRow | undefined> {
    return this.storage.write((db) => {
      const now = Date.now();
      const statuses = takeProcessing ? `('pending', 'failed', 'processing')` : `('pending', 'failed')`;
      const changed = db
        .prepare(
          `update avatar_images set caption_status = 'processing', caption_attempts = caption_attempts + 1, updated_at = ?
           where content_hash = ? and caption_status in ${statuses}`,
        )
        .run(now, contentHash).changes;
      if (changed === 0) return undefined;
      return db.prepare(`select * from avatar_images where content_hash = ?`).get(contentHash) as AvatarImageRow;
    });
  }

  /** Startup: un-stick rows a crash left in `processing` (attempt budget kept). */
  resetStale(): Promise<number> {
    return this.storage.write(
      (db) =>
        db
          .prepare(`update avatar_images set caption_status = 'pending', updated_at = ? where caption_status = 'processing'`)
          .run(Date.now()).changes,
    );
  }

  setCaptionResult(contentHash: string, caption: string, model: string, usage: RawTokenUsage | null, cost: number | null): Promise<void> {
    return this.storage.write((db) => {
      db.prepare(
        `update avatar_images
         set caption = ?, caption_model = ?, caption_status = 'complete', caption_error = null,
             caption_input_tokens = ?, caption_output_tokens = ?, caption_cache_read_tokens = ?,
             caption_total_tokens = ?, caption_cost = ?, updated_at = ?
         where content_hash = ?`,
      ).run(
        caption,
        model,
        usage ? usage.input : null,
        usage ? usage.output : null,
        usage ? usage.cacheRead : null,
        usage ? usage.input + usage.output + usage.cacheRead : null,
        usage ? (cost ?? 0) : null,
        Date.now(),
        contentHash,
      );
    });
  }

  setCaptionStatus(contentHash: string, status: AvatarCaptionStatus, error?: string): Promise<void> {
    return this.storage.write((db) => {
      db.prepare(
        `update avatar_images set caption_status = ?, caption_error = coalesce(?, caption_error), updated_at = ? where content_hash = ?`,
      ).run(status, error ?? null, Date.now(), contentHash);
    });
  }
}
