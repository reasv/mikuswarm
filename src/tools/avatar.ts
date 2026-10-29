/**
 * `avatar` — view, save, or caption/ask about users' profile pictures
 * (ARCHITECTURE.md §10 "Avatar tool").
 *
 * Resolves one or many users' avatars through the session provider's
 * `ChannelClient.resolveAvatar` (Matrix: room member / global profile mxc;
 * Discord: guild member / user / default CDN image), saves every fetched image to
 * `downloads/avatars/<provider>/<slug>.<ext>` and then, per call:
 *
 *   - `view`: attaches the images as image blocks — never more than the session's
 *     per-request image limit (`viewLimit`, the smallest `max_images` over the
 *     image-capable members of the reply chain, hard-capped at 8);
 *   - `save`: stops after saving;
 *   - `describe`: one caption/VQA request PER distinct image (never a multi-image
 *     request), concurrency 2, one usage-ledger row each. Without a `prompt` the
 *     plain caption comes from the shared avatar caption cache (ARCHITECTURE.md
 *     §7a "Avatar captions"): a stored caption is returned as-is, a miss is
 *     captioned once and stored for everyone.
 *
 * Every fetched image is also stored in the shared avatar cache and recorded as
 * the user's current avatar (§6b), whatever the action.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import type { AvatarRef, AvatarSource, ChannelClient } from "../types.js";
import type { ImageProcessingOptions } from "../media/index.js";
import { RASTER_MAX_INPUT_PIXELS } from "../media/index.js";
import { describeContent, sniffImageMime } from "../media/sniff.js";
import type { FetchClient } from "../enrichment/fetch-client.js";
import type { InferenceClient } from "../captioning/inference-client.js";
import type { ToolUsageRecord } from "./image-gen.js";
import { resolveWorkspacePath, workspaceRelative } from "./workspace.js";
import { conditionImageForModel, fetchImageUrl } from "./image-input.js";
import type { AvatarService } from "../avatars/service.js";
import type { AvatarCaptioner } from "../avatars/captioner.js";

/** Most image blocks one `view` call attaches, whatever the model allows. */
export const AVATAR_VIEW_HARD_CAP = 8;
/** Most users per call (after de-duplication). */
export const AVATAR_MAX_USERS = 50;
/** Per-avatar download ceiling (further bounded by the session download limit). */
export const AVATAR_MAX_BYTES = 10 * 1024 * 1024;
/** Concurrent caption requests in `describe`. */
export const AVATAR_DESCRIBE_CONCURRENCY = 2;
/** Concurrent resolve + download operations. */
const AVATAR_FETCH_CONCURRENCY = 4;

export type AvatarAction = "view" | "save" | "describe";

export interface AvatarToolContext {
  workspaceRoot: string;
  /** Session provider id (`matrix`, `discord`, …): the `downloads/avatars/<provider>/` segment. */
  provider: string;
  channelClient: ChannelClient;
  /** The trigger message's sender id — the default `users` ("what's my pfp?"). */
  defaultUserId?: string;
  /** Whether the session's reply model accepts image input (default action, view→describe). */
  modelHasVision: boolean;
  /**
   * The session's per-request image limit: the smallest `max_images` over the
   * image-capable members of every chain the session can reach, or `undefined`
   * when none sets one. Read at call time (the session's reachable set is fixed
   * once the session is created).
   */
  resolveMaxImages?: () => number | undefined;
  /** Per-image base64 byte budget for attached blocks (`image_input_bytes`). */
  maxImageBytes: number;
  inferenceImageOptions: ImageProcessingOptions;
  /** Fetches public avatar URLs (Discord CDN) through the egress guard / proxy / limiter. */
  fetchClient?: FetchClient;
  /** Session download ceiling; the per-avatar limit is min(this, {@link AVATAR_MAX_BYTES}). */
  downloadSizeLimit?: number;
  /** The session's image caption client (`describe`). */
  captionClient?: InferenceClient;
  /** Default caption prompt (the configured image caption prompt). */
  defaultPrompt?: string;
  /** Ambient agent session (ledger attribution). */
  agentSessionId?: string | null;
  /** Durable usage-ledger sink; also feeds the per-session cost ceiling. */
  recordToolUsage?: (record: ToolUsageRecord) => void;
  /**
   * The shared avatar caption cache (ARCHITECTURE.md §6b, §7a). Present = fetched
   * images are recorded there, and `describe` without a prompt reads/fills it.
   */
  cache?: { service: AvatarService; captioner: AvatarCaptioner };
}

export type AvatarResultStatus = "ok" | "none" | "not_found" | "error";

export interface AvatarUserResult {
  userId: string;
  status: AvatarResultStatus;
  displayName?: string;
  source?: AvatarSource;
  path?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  attached?: boolean;
  /** 1-based `[image k]` tag of the attached block. */
  imageIndex?: number;
  caption?: string;
  /** The caption came from the shared cache (no request this call). */
  cached?: boolean;
  error?: string;
}

// ── Argument normalization ────────────────────────────────────────────────────

/**
 * Normalize the `users` argument: a single string, an array, a JSON-array string or
 * a comma-separated list; Discord mention syntax (`<@123>`, `<@!123>`) is unwrapped.
 * Trimmed, empties dropped, de-duplicated in input order. Omitted/empty → the
 * default (trigger sender) when known.
 */
export function normalizeAvatarUsers(users: unknown, defaultUserId?: string): string[] {
  const out: string[] = [];
  const push = (value: unknown) => {
    if (typeof value !== "string") return;
    let v = value.trim();
    const mention = /^<@!?(\d+)>$/.exec(v);
    if (mention) v = mention[1]!;
    if (v && !out.includes(v)) out.push(v);
  };
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) {
          visit(parsed);
          return;
        }
      } catch {
        /* not JSON — fall through */
      }
    }
    for (const part of trimmed.split(",")) push(part);
  };
  visit(users);
  if (out.length === 0 && defaultUserId) out.push(defaultUserId);
  return out;
}

/** Resolve the effective action from the raw args (see {@link createAvatarTool}). */
export function resolveAvatarAction(
  args: { action?: string; prompt?: string },
  modelHasVision: boolean,
): { action: AvatarAction; viewFellBack: boolean } {
  const prompt = args.prompt?.trim();
  const requested = args.action?.trim().toLowerCase();
  if (requested !== undefined && requested !== "" && requested !== "view" && requested !== "save" && requested !== "describe") {
    throw new Error(`avatar: unknown action "${args.action}". Use "view", "save" or "describe".`);
  }
  if (prompt && (requested === "view" || requested === "save")) {
    throw new Error(
      `avatar: \`prompt\` only applies to action "describe" (one caption/question per avatar). ` +
        `Call again with action: "describe" to ask it, or drop the prompt to ${requested} the avatars.`,
    );
  }
  let action: AvatarAction;
  if (requested === "view" || requested === "save" || requested === "describe") action = requested;
  else if (prompt) action = "describe";
  else action = modelHasVision ? "view" : "describe";
  if (action === "view" && !modelHasVision) return { action: "describe", viewFellBack: true };
  return { action, viewFellBack: false };
}

/** Per-call image-block limit: min(hard cap, the session's per-request image limit). */
export function avatarViewLimit(maxImages: number | undefined): number {
  if (maxImages === undefined || !Number.isFinite(maxImages)) return AVATAR_VIEW_HARD_CAP;
  return Math.max(0, Math.min(AVATAR_VIEW_HARD_CAP, Math.floor(maxImages)));
}

// ── File layout ───────────────────────────────────────────────────────────────

/**
 * File-name stem for a user's avatar: the id made filesystem-safe (`[^A-Za-z0-9._-]`
 * → `_`, at most 100 chars) plus `--<8 hex of sha256(provider \0 userId)>`, so two
 * ids that sanitize alike never collide.
 */
export function avatarSlug(provider: string, userId: string): string {
  const safe = userId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "user";
  const hash = createHash("sha256").update(`${provider}\0${userId}`).digest("hex").slice(0, 8);
  return `${safe}--${hash}`;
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

/** Workspace-relative directory avatars of one provider are saved in. */
export function avatarDir(provider: string): string {
  const safe = provider.replace(/[^A-Za-z0-9._-]/g, "_") || "provider";
  return `downloads/avatars/${safe}`;
}

/**
 * Atomically write a fetched avatar to `<dir>/<slug>.<ext>` (ext from the sniffed
 * bytes, never the URL). Non-image bytes are rejected (nothing is kept). Older
 * files of the same slug with another extension are removed so the newest avatar
 * is the only one on disk.
 */
async function storeAvatarBytes(
  absDir: string,
  slug: string,
  raw: Buffer,
  contentType: string | undefined,
): Promise<{ absolute: string; mimeType: string }> {
  const mimeType = sniffImageMime(raw);
  if (mimeType === null) {
    throw new Error(`the avatar is not an image (its content is ${describeContent(raw, contentType)})`);
  }
  const ext = EXT_BY_MIME[mimeType] ?? "img";
  const absolute = path.join(absDir, `${slug}.${ext}`);
  const tmp = path.join(absDir, `.${slug}.${randomBytes(6).toString("hex")}.tmp`);
  await writeFile(tmp, raw);
  await rename(tmp, absolute);
  await removeStaleSiblings(absDir, slug, `${slug}.${ext}`);
  return { absolute, mimeType };
}

async function removeStaleSiblings(absDir: string, slug: string, keep: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(absDir);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((name) => name !== keep && name.startsWith(`${slug}.`) && !name.endsWith(".tmp"))
      .map((name) => unlink(path.join(absDir, name)).catch(() => {})),
  );
}

// ── Concurrency helper ────────────────────────────────────────────────────────

/** Map with at most `limit` concurrent calls; results in input order. */
export async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return results;
}

// ── Tool ──────────────────────────────────────────────────────────────────────

interface FetchedImage {
  key: string;
  /** The image's row in the shared avatar cache, when recorded. */
  contentHash?: string;
  absolute: string;
  relPath: string;
  mimeType: string;
  width?: number;
  height?: number;
}

const SOURCE_LABEL: Record<AvatarSource, string> = {
  room: "room avatar",
  profile: "profile avatar",
  server: "server avatar",
  global: "global avatar",
  default: "default avatar (none set)",
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shortMime(mimeType: string): string {
  return mimeType.replace(/^image\//, "").replace("svg+xml", "svg");
}

export function createAvatarTool(context: AvatarToolContext): AgentTool {
  const maxBytes = Math.min(context.downloadSizeLimit ?? AVATAR_MAX_BYTES, AVATAR_MAX_BYTES);
  return {
    name: "avatar",
    label: "Avatar",
    // Resume work gate (spec RESUMABLE-SESSIONS §7a): regenerable by re-calling.
    resumeWorkExempt: true,
    description:
      "Users' profile pictures (avatars/pfps). Resolves one or many users' avatars, saves each to " +
      "downloads/avatars/ (the path works with media, read_image, send_message, find_source), then: " +
      (context.modelHasVision ? "`view` attaches them for you to look at, " : "") +
      "`save` only saves, `describe` runs one caption/question per avatar (`prompt`, e.g. a yes/no question for many users). " +
      "`users` = exact user ids (the `sender` attribute; from list_members for everyone); default the person you are answering.",
    parameters: Type.Object({
      users: Type.Optional(
        Type.Union([Type.String(), Type.Array(Type.String())], {
          description: `Exact user id(s), up to ${AVATAR_MAX_USERS}. Omit for the sender of the message you are answering.`,
        }),
      ),
      action: Type.Optional(
        Type.Union([Type.Literal("view"), Type.Literal("save"), Type.Literal("describe")], {
          description: context.modelHasVision
            ? "view (default): attach the images; save: only save them; describe: caption/answer `prompt` per avatar."
            : "describe (default): caption/answer `prompt` per avatar; save: only save them.",
        }),
      ),
      prompt: Type.Optional(
        Type.String({ description: "describe only: the question or caption instruction, asked of each avatar separately." }),
      ),
    }),
    execute: async (toolCallId, params) => {
      const args = params as { users?: string | string[]; action?: string; prompt?: string };
      const { action, viewFellBack } = resolveAvatarAction(args, context.modelHasVision);
      const users = normalizeAvatarUsers(args.users, context.defaultUserId);
      if (users.length === 0) {
        throw new Error("avatar: pass `users` (exact user ids, e.g. the `sender` attribute of their messages).");
      }
      if (users.length > AVATAR_MAX_USERS) {
        throw new Error(
          `avatar: ${users.length} users is over the limit of ${AVATAR_MAX_USERS} per call — split into calls of ${AVATAR_MAX_USERS}.`,
        );
      }
      const resolveAvatar = context.channelClient.resolveAvatar?.bind(context.channelClient);
      if (!resolveAvatar) throw new Error("avatar: this platform has no profile pictures.");

      const relDir = avatarDir(context.provider);
      const absDir = resolveWorkspacePath(context.workspaceRoot, relDir);
      await mkdir(absDir, { recursive: true });

      // 1. Resolve every user (bounded concurrency).
      const resolved = await mapBounded(users, AVATAR_FETCH_CONCURRENCY, async (userId) => {
        try {
          return { userId, ref: await resolveAvatar(userId) };
        } catch (error) {
          return { userId, error: errorMessage(error) };
        }
      });

      // 2. Fetch each distinct image once (same `key` ⇒ one download).
      const firstRefByKey = new Map<string, AvatarRef>();
      for (const r of resolved) {
        if ("ref" in r && r.ref) {
          if (!firstRefByKey.has(r.ref.key)) firstRefByKey.set(r.ref.key, r.ref);
        }
      }
      const fetched = new Map<string, FetchedImage | { error: string }>();
      await mapBounded([...firstRefByKey.values()], AVATAR_FETCH_CONCURRENCY, async (ref) => {
        try {
          fetched.set(ref.key, await fetchAvatar(ref));
        } catch (error) {
          fetched.set(ref.key, { error: errorMessage(error) });
        }
      });

      async function fetchAvatar(ref: AvatarRef): Promise<FetchedImage> {
        const slug = avatarSlug(context.provider, ref.userId);
        let raw: Buffer;
        let contentType: string | undefined;
        if (ref.download) {
          const tmp = path.join(absDir, `.${slug}.${randomBytes(6).toString("hex")}.dl.tmp`);
          try {
            const out = await ref.download(tmp, maxBytes);
            contentType = out.contentType;
            raw = await readFile(tmp);
          } finally {
            await unlink(tmp).catch(() => {});
          }
        } else if (ref.url) {
          if (!context.fetchClient) throw new Error("avatar downloads are unavailable in this session");
          ({ raw, contentType } = await fetchImageUrl(context.fetchClient, ref.url, maxBytes, "avatar"));
        } else {
          throw new Error("the platform returned no way to fetch this avatar");
        }
        if (raw.byteLength > maxBytes) {
          throw new Error(`the avatar is larger than the ${Math.round(maxBytes / 1024 / 1024)} MiB avatar limit`);
        }
        const stored = await storeAvatarBytes(absDir, slug, raw, contentType);
        let contentHash: string | undefined;
        if (context.cache) {
          try {
            contentHash = (await context.cache.service.ingest(raw, contentType)).content_hash;
          } catch {
            /* the cache is best-effort here; the workspace copy is the tool's result */
          }
        }
        let width: number | undefined;
        let height: number | undefined;
        try {
          const meta = await sharp(raw, { limitInputPixels: RASTER_MAX_INPUT_PIXELS }).metadata();
          width = meta.width;
          height = meta.height;
        } catch {
          /* dimensions are informational */
        }
        return {
          key: ref.key,
          contentHash,
          absolute: stored.absolute,
          relPath: workspaceRelative(context.workspaceRoot, stored.absolute),
          mimeType: stored.mimeType,
          width,
          height,
        };
      }

      // 3. Per-user results. Users sharing an image all point at the one file saved
      //    for the first of them.
      const results: AvatarUserResult[] = resolved.map((r) => {
        if ("error" in r && r.error !== undefined) return { userId: r.userId, status: "error", error: r.error };
        const ref = "ref" in r ? r.ref : undefined;
        if (ref === undefined) return { userId: r.userId, status: "not_found" };
        if (ref === null) return { userId: r.userId, status: "none" };
        const img = fetched.get(ref.key);
        const base: AvatarUserResult = { userId: r.userId, status: "ok", displayName: ref.displayName, source: ref.source };
        if (!img || "error" in img) return { ...base, status: "error", error: img && "error" in img ? img.error : "download failed" };
        return { ...base, path: img.relPath, mimeType: img.mimeType, width: img.width, height: img.height };
      });
      const keyOf = new Map<AvatarUserResult, string>();
      resolved.forEach((r, i) => {
        if ("ref" in r && r.ref) keyOf.set(results[i]!, r.ref.key);
      });

      // Every resolution updates the shared cache's current-avatar rows (§6b).
      if (context.cache) {
        const service = context.cache.service;
        const scope = context.channelClient.avatarScope;
        await Promise.all(
          resolved.map(async (r) => {
            try {
              if (!("ref" in r) || r.ref === undefined) return;
              if (r.ref === null) return await service.recordNone(context.provider, scope, r.userId);
              const img = fetched.get(r.ref.key);
              if (img && !("error" in img) && img.contentHash) {
                await service.recordUser(context.provider, scope, r.ref, img.contentHash);
              }
            } catch {
              /* best-effort */
            }
          }),
        );
      }
      const okKeys = [...new Set(results.filter((r) => r.status === "ok").map((r) => keyOf.get(r)!))];

      const viewLimit = avatarViewLimit(context.resolveMaxImages?.());
      const imageBlocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
      const notAttached: string[] = [];

      if (action === "view") {
        // 4a. Attach distinct images in input order, at most viewLimit.
        const indexByKey = new Map<string, number>();
        const attachFailed = new Map<string, string>();
        for (const key of okKeys) {
          if (imageBlocks.length >= viewLimit) break;
          const img = fetched.get(key) as FetchedImage;
          try {
            const raw = await readFile(img.absolute);
            const conditioned = await conditionImageForModel(raw, img.mimeType, context.maxImageBytes, context.inferenceImageOptions, img.relPath);
            imageBlocks.push({ type: "image", data: conditioned.data.toString("base64"), mimeType: conditioned.mimeType });
            indexByKey.set(key, imageBlocks.length);
          } catch (error) {
            attachFailed.set(key, errorMessage(error));
          }
        }
        for (const r of results) {
          if (r.status !== "ok") continue;
          const key = keyOf.get(r)!;
          const idx = indexByKey.get(key);
          if (idx !== undefined) {
            r.attached = true;
            r.imageIndex = idx;
          } else {
            r.attached = false;
            const failed = attachFailed.get(key);
            if (failed) r.error = `saved, could not attach: ${failed}`;
            else notAttached.push(r.userId);
          }
        }
      } else if (action === "describe") {
        // 4b. One caption request per DISTINCT image, concurrency 2.
        const client = context.captionClient;
        const userPrompt = args.prompt?.trim();
        const prompt = userPrompt || context.defaultPrompt || "Describe this profile picture.";
        const captions = new Map<string, { caption?: string; cached?: boolean; error?: string }>();
        const cache = context.cache;
        // No prompt: the plain caption from the shared cache (one per unique image,
        // stored; a miss is captioned now on the cache's client and billed here).
        const fromCache = (key: string) => {
          const img = fetched.get(key) as FetchedImage;
          return !userPrompt && cache?.captioner.available && img.contentHash ? img.contentHash : undefined;
        };
        // Distinct keys can hold the same bytes (one content hash): one lookup each.
        const keysByHash = new Map<string, string[]>();
        for (const key of okKeys) {
          const hash = fromCache(key);
          if (hash !== undefined) keysByHash.set(hash, [...(keysByHash.get(hash) ?? []), key]);
        }
        await mapBounded([...keysByHash.entries()], AVATAR_DESCRIBE_CONCURRENCY, async ([hash, keys]) => {
          const img = fetched.get(keys[0]!) as FetchedImage;
          try {
            const out = await cache!.captioner.describe(hash, (result) => {
              if (!result.usage || !context.recordToolUsage) return;
              try {
                context.recordToolUsage({
                  agentSessionId: context.agentSessionId ?? null,
                  toolName: "avatar",
                  toolCallId,
                  modelId: result.model,
                  logicalModelId: result.logicalModelId,
                  provider: result.provider,
                  usage: result.usage,
                  cost: result.cost ?? 0,
                  ref: `caption:${img.relPath}`,
                });
              } catch {
                /* ledger is observability — never fail the tool */
              }
            });
            for (const key of keys) captions.set(key, { caption: out.caption, cached: out.cached });
          } catch (error) {
            for (const key of keys) captions.set(key, { error: `caption failed: ${errorMessage(error)}` });
          }
        });
        const directKeys = okKeys.filter((key) => fromCache(key) === undefined);
        if (directKeys.length === 0) {
          /* every image came from the cache */
        } else if (!client) {
          for (const key of directKeys) captions.set(key, { error: "no image caption model is configured, so describe is unavailable (use view or save)" });
        } else {
          await mapBounded(directKeys, AVATAR_DESCRIBE_CONCURRENCY, async (key) => {
            const img = fetched.get(key) as FetchedImage;
            try {
              const result = await client.caption({
                filePath: img.absolute,
                mimeType: img.mimeType,
                filename: img.relPath,
                prompt,
                context: "tool",
                ref: `avatar:${img.relPath}`,
              });
              if (result.usage && context.recordToolUsage) {
                try {
                  context.recordToolUsage({
                    agentSessionId: context.agentSessionId ?? null,
                    toolName: "avatar",
                    toolCallId,
                    modelId: result.model,
                    logicalModelId: result.logicalModelId,
                    provider: result.provider,
                    usage: result.usage,
                    cost: result.cost ?? 0,
                    ref: `caption:${img.relPath}`,
                  });
                } catch {
                  /* ledger is observability — never fail the tool */
                }
              }
              captions.set(key, { caption: result.caption.trim() });
            } catch (error) {
              captions.set(key, { error: `caption failed: ${errorMessage(error)}` });
            }
          });
        }
        for (const r of results) {
          if (r.status !== "ok") continue;
          const c = captions.get(keyOf.get(r)!);
          if (c?.caption !== undefined) {
            r.caption = c.caption;
            if (c.cached) r.cached = true;
          } else if (c?.error) r.error = c.error;
        }
      }

      // 5. Render.
      const found = results.filter((r) => r.status === "ok").length;
      let header = `avatar: ${users.length} user${users.length === 1 ? "" : "s"}, action=${action}`;
      if (action === "view") {
        header += ` (attached ${imageBlocks.length} of ${okKeys.length} found; limit ${viewLimit} per request)`;
      } else {
        header += ` (${found} found)`;
      }
      const lines = [header];
      if (viewFellBack) lines.push("(your model cannot see images, so the avatars were described instead)");
      results.forEach((r, i) => {
        const who = `${i + 1}. ${r.userId}${r.displayName && r.displayName !== r.userId ? ` (${r.displayName})` : ""}`;
        if (r.status === "not_found") {
          lines.push(
            `${who} — not found — pass the exact id (the sender attribute on their messages), or resolve the name with list_members(query: "${r.userId}")`,
          );
          return;
        }
        if (r.status === "none") {
          lines.push(`${who} — no avatar set`);
          return;
        }
        if (r.status === "error" && !r.path) {
          lines.push(`${who} — error: ${r.error ?? "unknown"}`);
          return;
        }
        const dims = r.width && r.height ? `${r.width}×${r.height} ` : "";
        let line = `${who} — ${r.source ? SOURCE_LABEL[r.source] : "avatar"}, ${dims}${shortMime(r.mimeType ?? "")} → ${r.path}`;
        if (action === "view") {
          if (r.attached) line += ` [image ${r.imageIndex}]`;
          else if (r.error) line += ` — ${r.error}`;
          else line += ` — saved, not attached (this model takes at most ${viewLimit} images per request)`;
        } else if (action === "describe") {
          if (r.caption !== undefined) line += `${r.cached ? " (cached)" : ""}\n   ${r.caption.replace(/\n/g, "\n   ")}`;
          else if (r.error) line += ` — ${r.error}`;
        }
        lines.push(line);
      });
      if (notAttached.length > 0) {
        lines.push(
          `${notAttached.length} saved but not attached. To see them, call avatar again with users: ${JSON.stringify(notAttached.slice(0, viewLimit || AVATAR_VIEW_HARD_CAP))}` +
            `${notAttached.length > viewLimit ? " (and the rest in later calls)" : ""}, or use action: "describe" with a prompt to ask about all of them.`,
        );
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }, ...imageBlocks],
        details: {
          action,
          viewLimit,
          results: results.map(({ imageIndex: _imageIndex, ...rest }) => rest),
        },
      };
    },
  };
}
