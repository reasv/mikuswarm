/**
 * Avatar caption cache, ingest tracker and member_info avatar
 * (spec AVATAR-CAPTIONS §8; ARCHITECTURE.md §6b, §7a, §10).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { LATEST_SCHEMA_VERSION, Storage } from "../src/storage/index.js";
import { AVATARS_SCHEMA } from "../src/storage/avatars-schema.js";
import { AvatarStore } from "../src/avatars/store.js";
import { AvatarService } from "../src/avatars/service.js";
import { AvatarCaptioner, DEFAULT_AVATAR_CAPTION_PROMPT } from "../src/avatars/captioner.js";
import { AvatarTracker, avatarNeedsRefresh } from "../src/avatars/tracker.js";
import { CaptionWorkerPool } from "../src/captioning/worker-pool.js";
import type { CaptionRequest, InferenceClient } from "../src/captioning/inference-client.js";
import { createAvatarTool, type AvatarToolContext } from "../src/tools/avatar.js";
import { createMemberInfoTool, type MemberInfoAvatarOptions } from "../src/tools/member-info.js";
import { discordAvatarRef } from "../src/discord/avatar.js";
import { discordSenderAvatarKey, normalizeDiscordMessage, type DiscordMessageData } from "../src/discord/normalizer.js";
import type { AvatarRef, ChannelClient, InboundChatEvent, MemberInfo } from "../src/types.js";
import type { VisibilityMode } from "../src/visibility/index.js";

// ── Fixtures ──────────────────────────────────────────────────────────────────

async function png(color: { r: number; g: number; b: number }, size = 32): Promise<Buffer> {
  return sharp({ create: { width: size, height: size, channels: 3, background: color } }).png().toBuffer();
}

async function withEnv<T>(run: (env: { dir: string; storage: Storage; store: AvatarStore }) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "avatar-captions-"));
  const storage = await Storage.open({ databasePath: path.join(dir, "test.db") });
  const store = new AvatarStore(storage, path.join(dir, "avatars"));
  try {
    return await run({ dir, storage, store });
  } finally {
    storage.close();
    await rm(dir, { recursive: true, force: true });
  }
}

type FakeRef = { key: string; source: AvatarRef["source"]; bytes?: Buffer; fail?: string };

/** A channel client whose avatars come from `refs` (Matrix-style provider downloads). */
function fakeChannel(
  refs: Record<string, FakeRef | null | undefined>,
  opts: { scope?: string; members?: Record<string, MemberInfo> } = {},
) {
  const calls = { resolves: 0, downloads: 0 };
  const client = {
    avatarScope: opts.scope,
    async resolveAvatar(userId: string): Promise<AvatarRef | null | undefined> {
      calls.resolves++;
      const entry = refs[userId];
      if (entry === null || entry === undefined) return entry;
      return {
        userId,
        source: entry.source,
        key: entry.key,
        async download(outputPath: string) {
          calls.downloads++;
          if (entry.fail) throw new Error(entry.fail);
          await writeFile(outputPath, entry.bytes!);
          return { sizeBytes: entry.bytes!.byteLength };
        },
      };
    },
    async memberInfo(userId: string) {
      return opts.members?.[userId];
    },
  } as unknown as ChannelClient;
  return { client, calls };
}

/** A fake image caption client recording every request. */
function fakeCaptionClient(caption = "a teal square, flat style") {
  const requests: CaptionRequest[] = [];
  const client = {
    async caption(req: CaptionRequest) {
      requests.push(req);
      return {
        caption,
        model: "wire-model",
        logicalModelId: "caption",
        provider: null,
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
        cost: 0.001,
      };
    },
  } as unknown as InferenceClient;
  return { client, requests };
}

function inbound(over: Partial<InboundChatEvent> = {}, sender: Partial<InboundChatEvent["event"]["sender"]> = {}, role: "user" | "assistant" = "user"): InboundChatEvent {
  const timelineKey = over.timelineKey ?? "matrix:main:room:!room:example.org";
  return {
    provider: "matrix",
    timelineKey,
    outboundTarget: { provider: "matrix", timelineKey, accountId: "main", roomId: "!room:example.org" },
    event: {
      id: "ev-1",
      timelineKey,
      provider: "matrix",
      role,
      sender: { id: "@alice:example.org", ...sender },
      body: "hi",
      timestamp: 1,
      receivedAt: 1,
    },
    ...over,
  };
}

function tracker(
  service: AvatarService,
  client: ChannelClient,
  over: {
    autoCaption?: boolean;
    denyRooms?: string[];
    mode?: VisibilityMode;
    hasAvatars?: boolean;
    backfetch?: boolean;
    now?: () => number;
    recheck?: number;
  } = {},
) {
  return new AvatarTracker({
    config: {
      autoCaption: over.autoCaption ?? true,
      denyRooms: over.denyRooms ?? [],
      recheckIntervalMs: over.recheck ?? 6 * 3600_000,
    },
    service,
    visibilityMode: () => over.mode ?? "shared",
    providerHasAvatars: () => over.hasAvatars ?? true,
    isBackfetch: () => over.backfetch ?? false,
    channelClientFor: () => client,
    ...(over.now ? { now: over.now } : {}),
  });
}

// ── Migration ─────────────────────────────────────────────────────────────────

describe("avatar cache: schema migration v35→v36", () => {
  it("adds the tables to a v35 database, matches the fresh shape, and is idempotent", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "avatar-mig-"));
    try {
      const freshPath = path.join(dir, "fresh.db");
      const fresh = await Storage.open({ databasePath: freshPath });
      const shape = (s: Storage) =>
        s.read((db) =>
          db
            .prepare(
              `select type, name, sql from sqlite_master where name in ('avatar_images', 'user_avatars', 'idx_avatar_images_pending') order by name`,
            )
            .all(),
        );
      const freshShape = shape(fresh);
      assert.equal(freshShape.length, 3);
      fresh.close();

      const oldPath = path.join(dir, "old.db");
      const old = await Storage.open({ databasePath: oldPath });
      await old.write((db) => {
        db.exec(`drop table user_avatars; drop table avatar_images;`);
        db.pragma("user_version = 35");
      });
      old.close();

      const migrated = await Storage.open({ databasePath: oldPath });
      assert.equal(Number(migrated.read((db) => db.pragma("user_version", { simple: true }))), LATEST_SCHEMA_VERSION);
      assert.equal(LATEST_SCHEMA_VERSION, 36);
      assert.deepEqual(shape(migrated), freshShape);
      // Re-running the step (and SCHEMA) is harmless.
      await migrated.write((db) => db.exec(AVATARS_SCHEMA));
      migrated.close();
      const again = await Storage.open({ databasePath: oldPath });
      assert.deepEqual(shape(again), freshShape);
      again.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ── Tracker gating ────────────────────────────────────────────────────────────

describe("avatar tracker: which messages are tracked", () => {
  it("skips auto_caption off, backfetch, self, webhook, assistant, isolated, deny_rooms, avatar-less providers", async () => {
    await withEnv(async ({ store }) => {
      const bytes = await png({ r: 0, g: 128, b: 128 });
      const { client, calls } = fakeChannel({ "@alice:example.org": { key: "mxc://x/a", source: "room", bytes } }, { scope: "!room:example.org" });
      const service = new AvatarService({ store });
      const cases: Array<[string, AvatarTracker, InboundChatEvent]> = [
        ["auto_caption off", tracker(service, client, { autoCaption: false }), inbound()],
        ["backfetch", tracker(service, client, { backfetch: true }), inbound()],
        ["self", tracker(service, client), inbound({}, { isSelf: true })],
        ["webhook", tracker(service, client), inbound({}, { isWebhook: true })],
        ["assistant", tracker(service, client), inbound({}, {}, "assistant")],
        ["isolated", tracker(service, client, { mode: "isolated" }), inbound()],
        ["deny by key", tracker(service, client, { denyRooms: ["matrix:main:room:!room:example.org"] }), inbound()],
        ["deny by native id", tracker(service, client, { denyRooms: ["!room:example.org"] }), inbound()],
        ["no avatars capability", tracker(service, client, { hasAvatars: false }), inbound()],
      ];
      for (const [label, t, ev] of cases) {
        assert.equal(await t.track(ev), "skipped", label);
      }
      assert.equal(calls.resolves, 0);
      assert.equal(store.current("matrix", "@alice:example.org", "!room:example.org"), undefined);

      // A thread of a denied room is denied too.
      const threadKey = "matrix:main:room:!room:example.org:thread:$root";
      assert.equal(await tracker(service, client, { denyRooms: ["matrix:main:room:!room:example.org"] }).track(inbound({ timelineKey: threadKey })), "skipped");

      // Eligible: resolved, downloaded, stored as pending.
      assert.equal(await tracker(service, client).track(inbound()), "refreshed");
      const cur = store.current("matrix", "@alice:example.org", "!room:example.org");
      assert.equal(cur?.row.avatar_key, "mxc://x/a");
      assert.equal(cur?.row.scope, "!room:example.org");
      assert.equal(cur?.image?.caption_status, "pending");
    });
  });
});

describe("avatar tracker: change detection", () => {
  it("Discord: compares the event's avatarKey with the stored row, no request when equal", async () => {
    await withEnv(async ({ store }) => {
      const a = await png({ r: 200, g: 0, b: 0 });
      const b = await png({ r: 0, g: 0, b: 200 });
      const refs: Record<string, FakeRef> = { "42": { key: "https://cdn.example/avatars/42/a.png", source: "global", bytes: a } };
      const { client, calls } = fakeChannel(refs, { scope: "guild-1" });
      const service = new AvatarService({ store });
      const t = tracker(service, client);
      const ev = (key: string) =>
        inbound({ provider: "discord", timelineKey: "discord:main:room:7" }, { id: "42", avatarKey: key });
      assert.equal(await t.track(ev("https://cdn.example/avatars/42/a.png")), "refreshed");
      assert.equal(calls.resolves, 1);
      for (let i = 0; i < 3; i++) assert.equal(await t.track(ev("https://cdn.example/avatars/42/a.png")), "fresh");
      assert.equal(calls.resolves, 1, "no request while the key is unchanged");
      refs["42"] = { key: "https://cdn.example/avatars/42/b.png", source: "global", bytes: b };
      assert.equal(await t.track(ev("https://cdn.example/avatars/42/b.png")), "refreshed");
      assert.equal(calls.resolves, 2);
      assert.equal(store.current("discord", "42", "guild-1")?.row.avatar_key, "https://cdn.example/avatars/42/b.png");
    });
  });

  it("Matrix: no avatarKey on events, so live re-resolution is throttled by recheck_interval_ms", async () => {
    await withEnv(async ({ store }) => {
      const bytes = await png({ r: 10, g: 10, b: 10 });
      const { client, calls } = fakeChannel({ "@alice:example.org": { key: "mxc://x/a", source: "profile", bytes } }, { scope: "!room:example.org" });
      const service = new AvatarService({ store });
      let offset = 0;
      const t = tracker(service, client, { now: () => Date.now() + offset, recheck: 6 * 3600_000 });
      assert.equal(await t.track(inbound()), "refreshed");
      offset = 3600_000;
      assert.equal(await t.track(inbound()), "fresh");
      assert.equal(calls.resolves, 1);
      offset = 7 * 3600_000;
      assert.equal(await t.track(inbound()), "refreshed");
      assert.equal(calls.resolves, 2);
      assert.equal(calls.downloads, 2);
      // Same bytes: still one image row.
      assert.equal(store.current("matrix", "@alice:example.org", "!room:example.org")?.row.scope, "");
    });
  });

  it("a failed download is recorded and retried only after the floor", async () => {
    await withEnv(async ({ store }) => {
      const now = Date.now();
      const { client } = fakeChannel({ "@alice:example.org": { key: "mxc://x/a", source: "room", fail: "boom" } }, { scope: "!r" });
      const service = new AvatarService({ store });
      const result = await service.refresh("matrix", client, "@alice:example.org");
      assert.equal(result.status, "error");
      const row = store.getUserAvatar("matrix", "@alice:example.org", "!r")!;
      assert.equal(row.content_hash, null);
      assert.match(row.last_error ?? "", /boom/);
      assert.equal(avatarNeedsRefresh(store, "matrix", "@alice:example.org", "!r", "mxc://x/a", 1000, now), false);
      assert.equal(avatarNeedsRefresh(store, "matrix", "@alice:example.org", "!r", "mxc://x/a", 1000, now + 5000), true);
    });
  });
});

describe("Discord normalizer: SenderInfo.avatarKey", () => {
  const base: DiscordMessageData = {
    id: "100000000000000001",
    content: "hi",
    channelId: "200000000000000001",
    channelType: 0,
    guildId: "300000000000000001",
    authorId: "400000000000000001",
    authorUsername: "alice",
    timestamp: 1,
    mentionedUsers: [],
    mentionedRoles: [],
    mentionedChannels: [],
    mentionEveryone: false,
    attachments: [],
    stickers: [],
    embeds: [],
  };
  const ctx = { accountId: "main", selfUserId: "999" };

  it("derives the same key resolveAvatar returns (member → user → default)", () => {
    const server = { ...base, authorAvatar: "uhash", memberAvatar: "ghash" };
    assert.equal(
      normalizeDiscordMessage(server, ctx).inbound.event.sender.avatarKey,
      discordAvatarRef({ id: base.authorId, username: "alice", avatar: "uhash" }, { guildId: base.guildId, member: { avatar: "ghash" } }).key,
    );
    assert.match(discordSenderAvatarKey(server)!, /\/guilds\/300000000000000001\/users\/400000000000000001\/avatars\/ghash\.png/);
    assert.match(discordSenderAvatarKey({ ...base, authorAvatar: "uhash", memberAvatar: null })!, /\/avatars\/400000000000000001\/uhash\.png/);
    assert.match(discordSenderAvatarKey({ ...base, authorAvatar: null, memberAvatar: null })!, /\/embed\/avatars\/\d\.png$/);
    // DM: no member payload needed.
    assert.match(discordSenderAvatarKey({ ...base, guildId: undefined, channelType: 1, authorAvatar: "uhash" })!, /uhash\.png/);
  });

  it("is absent when the payload cannot decide it (no member payload, webhook, unknown avatar)", () => {
    assert.equal(discordSenderAvatarKey({ ...base, authorAvatar: "uhash" }), undefined);
    assert.equal(discordSenderAvatarKey({ ...base, authorAvatar: "uhash", memberAvatar: null, webhookId: "1" }), undefined);
    assert.equal(discordSenderAvatarKey(base), undefined);
    assert.equal("avatarKey" in normalizeDiscordMessage(base, ctx).inbound.event.sender, false);
  });
});

// ── Store ─────────────────────────────────────────────────────────────────────

describe("avatar cache store", () => {
  it("dedups by content hash: two users, one image row, one caption", async () => {
    await withEnv(async ({ store, storage }) => {
      const bytes = await png({ r: 1, g: 2, b: 3 });
      const { client } = fakeChannel(
        {
          "@a:x": { key: "mxc://x/a", source: "profile", bytes },
          "@b:x": { key: "mxc://x/b", source: "profile", bytes },
        },
        { scope: "!r" },
      );
      let notified = 0;
      const service = new AvatarService({ store, onNewImage: () => notified++ });
      await service.refresh("matrix", client, "@a:x");
      await service.refresh("matrix", client, "@b:x");
      const count = storage.read((db) => (db.prepare(`select count(*) as n from avatar_images`).get() as { n: number }).n);
      assert.equal(count, 1);
      const ha = store.current("matrix", "@a:x", "!r")!.row.content_hash;
      assert.ok(ha);
      assert.equal(store.current("matrix", "@b:x", "!r")!.row.content_hash, ha);

      // One caption serves both.
      const { client: captionClient, requests } = fakeCaptionClient();
      const captioner = new AvatarCaptioner({ store, client: captionClient, prompt: DEFAULT_AVATAR_CAPTION_PROMPT, maxChars: 300, maxRetries: 2 });
      const [claimed] = await store.claimPending(5);
      await captioner.processClaimed(claimed!);
      assert.equal(requests.length, 1);
      assert.equal(store.current("matrix", "@a:x", "!r")!.image!.caption, "a teal square, flat style");
      assert.equal(store.current("matrix", "@b:x", "!r")!.image!.caption, "a teal square, flat style");
      assert.ok(notified >= 1);
    });
  });

  it("a key change clears content_hash until the new image is downloaded", async () => {
    await withEnv(async ({ store }) => {
      const bytes = await png({ r: 9, g: 9, b: 9 });
      const { image } = await store.ingestBytes(bytes);
      await store.recordResolution({ provider: "matrix", userId: "@a:x", channelScope: "!r", ref: { key: "mxc://x/old", source: "room" }, contentHash: image.content_hash });
      assert.equal(store.current("matrix", "@a:x", "!r")!.image?.content_hash, image.content_hash);
      const before = store.current("matrix", "@a:x", "!r")!.row.changed_at;
      await store.recordResolution({ provider: "matrix", userId: "@a:x", channelScope: "!r", ref: { key: "mxc://x/new", source: "room" }, now: before + 10 });
      const cur = store.current("matrix", "@a:x", "!r")!;
      assert.equal(cur.row.avatar_key, "mxc://x/new");
      assert.equal(cur.row.content_hash, null);
      assert.equal(cur.image, undefined);
      assert.equal(cur.row.changed_at, before + 10);
      // The room avatar is gone: the global result removes the room row.
      await store.recordResolution({ provider: "matrix", userId: "@a:x", channelScope: "!r", ref: { key: "mxc://x/p", source: "profile" } });
      assert.equal(store.getUserAvatar("matrix", "@a:x", "!r"), undefined);
      assert.equal(store.current("matrix", "@a:x", "!r")!.row.scope, "");
    });
  });
});

// ── Caption pool ──────────────────────────────────────────────────────────────

describe("caption pool: avatar claim source", () => {
  it("message media first, avatars only with spare capacity; one image per avatar request", async () => {
    await withEnv(async ({ dir, store }) => {
      for (const color of [{ r: 1, g: 0, b: 0 }, { r: 0, g: 1, b: 0 }]) await store.ingestBytes(await png(color));
      const mediaFile = path.join(dir, "media.png");
      await writeFile(mediaFile, await png({ r: 5, g: 5, b: 5 }));
      const order: string[] = [];
      const avatarLimits: number[] = [];
      const claimPending = store.claimPending.bind(store);
      store.claimPending = async (limit: number) => {
        avatarLimits.push(limit);
        const rows = await claimPending(limit);
        for (const r of rows) order.push(`avatar:${r.content_hash.slice(0, 6)}`);
        return rows;
      };
      let mediaBatches = 0;
      const fakeStorage = {
        resetStaleCaptions: async () => 0,
        claimPendingCaptions: async (limit: number) => {
          if (mediaBatches++ > 0) return [];
          const rows = [0, 1].slice(0, limit).map((i) => ({
            id: `asset-${i}`,
            event_id: `ev-${i}`,
            media_type: "image",
            local_path: "media.png",
            mime_type: "image/png",
            caption_attempts: 1,
          }));
          for (const r of rows) order.push(r.id);
          return rows;
        },
        updateCaptionResult: async () => {},
        setCaptionStatus: async () => {},
      };
      const media = fakeCaptionClient("media caption");
      const avatars = fakeCaptionClient("avatar caption");
      const captioner = new AvatarCaptioner({ store, client: avatars.client, prompt: DEFAULT_AVATAR_CAPTION_PROMPT, maxChars: 300, maxRetries: 2 });
      const pool = new CaptionWorkerPool({
        storage: fakeStorage as never,
        clients: new Map([["image", media.client]]),
        workspaceRoot: dir,
        config: { worker_count: 2 },
        avatars: captioner,
        logger: { info() {}, warn() {}, error() {} },
      });
      await pool.start();
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const rows = order.filter((o) => o.startsWith("avatar:")).length;
        if (rows === 2 && avatars.requests.length === 2) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await pool.stop();
      assert.deepEqual(order.slice(0, 2), ["asset-0", "asset-1"], "message media is claimed first");
      assert.equal(avatarLimits.length > 0 && avatarLimits.every((l) => l >= 1), true);
      assert.equal(avatars.requests.length, 2);
      for (const req of avatars.requests) {
        assert.equal(req.prompt, DEFAULT_AVATAR_CAPTION_PROMPT);
        assert.equal(req.maxChars, 300);
        assert.equal(typeof req.filePath, "string", "exactly one image per request");
        assert.match(req.ref ?? "", /^avatar:/);
      }
      assert.equal(media.requests.length, 2);
    });
  });
});

// ── avatar tool: describe through the cache ──────────────────────────────────

describe("avatar tool: describe and the caption cache", () => {
  async function setup() {
    const env = { dir: await mkdtemp(path.join(tmpdir(), "avatar-describe-")) } as { dir: string; storage: Storage; store: AvatarStore };
    env.storage = await Storage.open({ databasePath: path.join(env.dir, "t.db") });
    env.store = new AvatarStore(env.storage, path.join(env.dir, "avatars"));
    return env;
  }

  it("no prompt: a miss captions once on the cache client and stores it; the next call is cached; a prompt is never cached", async () => {
    const env = await setup();
    try {
      const bytes = await png({ r: 0, g: 200, b: 200 });
      const { client } = fakeChannel({ "@a:x": { key: "mxc://x/a", source: "profile", bytes }, "@b:x": { key: "mxc://x/b", source: "profile", bytes } }, { scope: "!r" });
      const cacheClient = fakeCaptionClient("cached caption");
      const sessionClient = fakeCaptionClient("vqa answer");
      const service = new AvatarService({ store: env.store });
      const captioner = new AvatarCaptioner({ store: env.store, client: cacheClient.client, prompt: DEFAULT_AVATAR_CAPTION_PROMPT, maxChars: 300, maxRetries: 2 });
      const ledger: unknown[] = [];
      const ctx: AvatarToolContext = {
        workspaceRoot: env.dir,
        provider: "matrix",
        channelClient: client,
        modelHasVision: false,
        maxImageBytes: 5_000_000,
        inferenceImageOptions: { maxTotalPixels: 1_500_000, maxTotalPixelsHard: 2_000_000, minShortestSide: 64, maxBytes: 5_000_000, mozjpeg: false },
        captionClient: sessionClient.client,
        defaultPrompt: "Describe the image.",
        recordToolUsage: (r) => ledger.push(r),
        cache: { service, captioner },
      };
      const run = (params: Record<string, unknown>) =>
        createAvatarTool(ctx).execute("call", params as never, undefined as never) as Promise<{ content: Array<{ type: string; text?: string }> }>;

      const first = await run({ users: ["@a:x", "@b:x"], action: "describe" });
      assert.equal(cacheClient.requests.length, 1, "two users with one image: one request");
      assert.equal(cacheClient.requests[0]!.prompt, DEFAULT_AVATAR_CAPTION_PROMPT);
      assert.doesNotMatch(first.content[0]!.text!, /\(cached\)/);
      assert.match(first.content[0]!.text!, /cached caption/);
      assert.equal(ledger.length, 1, "the miss is billed to the session");
      // Both users are recorded with the shared image.
      const hash = env.store.current("matrix", "@a:x", "!r")!.row.content_hash;
      assert.ok(hash);
      assert.equal(env.store.current("matrix", "@b:x", "!r")!.row.content_hash, hash);
      assert.equal(env.store.getImage(hash!)!.caption, "cached caption");

      const second = await run({ users: "@a:x", action: "describe" });
      assert.equal(cacheClient.requests.length, 1, "cache hit: no request");
      assert.match(second.content[0]!.text!, /\(cached\)\n\s+cached caption/);

      const vqa = await run({ users: "@a:x", prompt: "is it a cat?" });
      assert.equal(sessionClient.requests.length, 1);
      assert.equal(sessionClient.requests[0]!.prompt, "is it a cat?");
      assert.match(vqa.content[0]!.text!, /vqa answer/);
      assert.equal(env.store.getImage(hash!)!.caption, "cached caption", "a prompt answer is never stored");
    } finally {
      env.storage.close();
      await rm(env.dir, { recursive: true, force: true });
    }
  });

  it("view also records the user's current avatar in the cache", async () => {
    const env = await setup();
    try {
      const bytes = await png({ r: 50, g: 0, b: 0 });
      const { client } = fakeChannel({ "@a:x": { key: "mxc://x/a", source: "room", bytes }, "@n:x": null }, { scope: "!r" });
      const service = new AvatarService({ store: env.store });
      const captioner = new AvatarCaptioner({ store: env.store, prompt: "p", maxChars: 300, maxRetries: 2 });
      const ctx: AvatarToolContext = {
        workspaceRoot: env.dir,
        provider: "matrix",
        channelClient: client,
        modelHasVision: true,
        maxImageBytes: 5_000_000,
        inferenceImageOptions: { maxTotalPixels: 1_500_000, maxTotalPixelsHard: 2_000_000, minShortestSide: 64, maxBytes: 5_000_000, mozjpeg: false },
        cache: { service, captioner },
      };
      await createAvatarTool(ctx).execute("call", { users: ["@a:x", "@n:x"] } as never, undefined as never);
      assert.equal(env.store.current("matrix", "@a:x", "!r")!.row.scope, "!r");
      assert.equal(env.store.current("matrix", "@a:x", "!r")!.image!.caption_status, "pending");
      assert.equal(env.store.current("matrix", "@n:x", "!r")!.row.avatar_key, null);
    } finally {
      env.storage.close();
      await rm(env.dir, { recursive: true, force: true });
    }
  });
});

// ── member_info ───────────────────────────────────────────────────────────────

describe("member_info: current avatar caption and image", () => {
  const imageOptions = { maxTotalPixels: 1_500_000, maxTotalPixelsHard: 2_000_000, minShortestSide: 64, maxBytes: 5_000_000, mozjpeg: false };
  function memberInfoTool(
    client: ChannelClient,
    service: AvatarService,
    over: Partial<MemberInfoAvatarOptions> = {},
  ) {
    return createMemberInfoTool({
      channelClient: client,
      avatar: {
        provider: "matrix",
        service,
        recheckIntervalMs: 6 * 3600_000,
        modelHasVision: true,
        attachImage: true,
        imagePx: 64,
        maxImageBytes: 5_000_000,
        inferenceImageOptions: imageOptions,
        ...over,
      },
    });
  }
  const call = (tool: ReturnType<typeof createMemberInfoTool>, params: Record<string, unknown>) =>
    tool.execute("c", params as never, undefined as never) as Promise<{ content: Array<{ type: string; text?: string; data?: string }> }>;
  const members: Record<string, MemberInfo> = {
    "@a:x": { userId: "@a:x", displayName: "A", avatarUrl: "mxc://x/a", membership: "join", isSelf: false, isDirect: false } as MemberInfo,
    "@n:x": { userId: "@n:x", displayName: "N", membership: "join", isSelf: false, isDirect: false } as MemberInfo,
    "@f:x": { userId: "@f:x", displayName: "F", avatarUrl: "mxc://x/f", membership: "join", isSelf: false, isDirect: false } as MemberInfo,
  };

  it("text variants: pending, caption with date, none; the image block is attached", async () => {
    await withEnv(async ({ store }) => {
      const big = await png({ r: 0, g: 90, b: 0 }, 512);
      const { client, calls } = fakeChannel(
        { "@a:x": { key: "mxc://x/a", source: "profile", bytes: big }, "@n:x": null },
        { scope: "!r", members },
      );
      const service = new AvatarService({ store });
      const tool = memberInfoTool(client, service);
      assert.match(tool.description, /current avatar \(caption \+ image\)/);

      const pending = await call(tool, { user_id: "@a:x" });
      assert.match(pending.content[0]!.text!, /^Avatar: set, caption pending$/m);
      assert.match(pending.content[0]!.text!, /^Avatar URL: mxc:\/\/x\/a \(avatar tool: view, save or describe it\)$/m);
      const blocks = pending.content.filter((c) => c.type === "image");
      assert.equal(blocks.length, 1);
      const meta = await sharp(Buffer.from(blocks[0]!.data!, "base64")).metadata();
      assert.equal(Math.max(meta.width!, meta.height!), 64, "downscaled to member_info_image_px");

      const hash = store.current("matrix", "@a:x", "!r")!.row.content_hash!;
      await store.setCaptionResult(hash, "a green square", "m", null, null);
      const done = await call(tool, { user_id: "@a:x" });
      assert.match(done.content[0]!.text!, /^Avatar: a green square \(since \d{4}-\d{2}-\d{2}\)$/m);
      assert.equal(calls.resolves, 1, "a fresh cached row is not re-resolved");

      const none = await call(tool, { user_id: "@n:x" });
      assert.match(none.content[0]!.text!, /^Avatar: none$/m);
      assert.equal(none.content.filter((c) => c.type === "image").length, 0);
    });
  });

  it("the image is gated on vision, member_info_image and max_images; avatar:false skips everything", async () => {
    await withEnv(async ({ store }) => {
      const bytes = await png({ r: 0, g: 0, b: 90 });
      const { client, calls } = fakeChannel({ "@a:x": { key: "mxc://x/a", source: "profile", bytes } }, { scope: "!r", members });
      const service = new AvatarService({ store });
      const images = async (over: Partial<MemberInfoAvatarOptions>) =>
        (await call(memberInfoTool(client, service, over), { user_id: "@a:x" })).content.filter((c) => c.type === "image").length;
      assert.equal(await images({}), 1);
      assert.equal(await images({ modelHasVision: false }), 0);
      assert.equal(await images({ attachImage: false }), 0);
      assert.equal(await images({ resolveMaxImages: () => 0 }), 0);
      assert.equal(await images({ resolveMaxImages: () => 1 }), 1);

      const before = calls.resolves;
      const off = await call(memberInfoTool(client, service), { user_id: "@a:x", avatar: false });
      assert.equal(off.content.filter((c) => c.type === "image").length, 0);
      assert.doesNotMatch(off.content[0]!.text!, /caption|Avatar URL/);
      assert.match(off.content[0]!.text!, /^Avatar: mxc:\/\/x\/a \(avatar tool/m);
      assert.equal(calls.resolves, before, "avatar:false never resolves");
    });
  });

  it("a fetch failure degrades to text with the reason", async () => {
    await withEnv(async ({ store }) => {
      const { client } = fakeChannel({ "@f:x": { key: "mxc://x/f", source: "profile", fail: "media server unreachable" } }, { scope: "!r", members });
      const service = new AvatarService({ store });
      const res = await call(memberInfoTool(client, service), { user_id: "@f:x" });
      assert.match(res.content[0]!.text!, /^Avatar: set, could not fetch it \(media server unreachable\)$/m);
      assert.match(res.content[0]!.text!, /^Membership: join$/m);
      assert.equal(res.content.filter((c) => c.type === "image").length, 0);
    });
  });
});
