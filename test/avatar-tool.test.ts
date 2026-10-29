import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import {
  AVATAR_DESCRIBE_CONCURRENCY,
  AVATAR_MAX_USERS,
  AVATAR_VIEW_HARD_CAP,
  avatarSlug,
  avatarViewLimit,
  createAvatarTool,
  normalizeAvatarUsers,
  resolveAvatarAction,
  type AvatarToolContext,
  type AvatarUserResult,
} from "../src/tools/avatar.js";
import { AgentSessionFactory, minChainMaxImages } from "../src/agent/factory.js";
import { discordAvatarRef, discordDefaultAvatarIndex, DiscordChannelClient } from "../src/discord/channel-client.js";
import { MatrixChannelClient } from "../src/matrix/channel-client.js";
import { promptConditionsFor } from "../src/workspace/conditions.js";
import { IrcProvider } from "../src/irc/provider.js";
import { DiscordProvider } from "../src/discord/provider.js";
import { MatrixProvider } from "../src/matrix/provider.js";
import { toolEffect } from "../src/tools/side-effects.js";
import type { AppConfig } from "../src/config/schema.js";
import type { AvatarRef, ChannelClient } from "../src/types.js";

// ── Fixtures ──────────────────────────────────────────────────────────────────

async function png(color: { r: number; g: number; b: number }, size = 16): Promise<Buffer> {
  return sharp({ create: { width: size, height: size, channels: 3, background: color } }).png().toBuffer();
}

async function makeWorkspace(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "avatar-tool-"));
}

/** A fake channel client whose refs download the given bytes (Matrix-style). */
function fakeClient(refs: Record<string, (AvatarRef & { bytes?: Buffer }) | null | undefined | Error>): {
  client: ChannelClient;
  downloads: string[];
} {
  const downloads: string[] = [];
  const client = {
    async resolveAvatar(userId: string) {
      const entry = refs[userId];
      if (entry instanceof Error) throw entry;
      if (entry === null || entry === undefined) return entry;
      const { bytes, ...ref } = entry;
      if (bytes) {
        ref.download = async (outputPath: string, maxBytes: number) => {
          downloads.push(ref.key);
          if (bytes.byteLength > maxBytes) throw new Error("too big");
          await writeFile(outputPath, bytes);
          return { sizeBytes: bytes.byteLength };
        };
      }
      return ref;
    },
  } as unknown as ChannelClient;
  return { client, downloads };
}

function baseContext(workspaceRoot: string, client: ChannelClient, extra: Partial<AvatarToolContext> = {}): AvatarToolContext {
  return {
    workspaceRoot,
    provider: "matrix",
    channelClient: client,
    defaultUserId: "@me:example.org",
    modelHasVision: true,
    maxImageBytes: 5_000_000,
    inferenceImageOptions: { maxTotalPixels: 1_500_000, maxTotalPixelsHard: 2_000_000, minShortestSide: 64, maxBytes: 5_000_000, mozjpeg: false },
    ...extra,
  };
}

async function run(ctx: AvatarToolContext, params: Record<string, unknown>) {
  const tool = createAvatarTool(ctx);
  return tool.execute("call-1", params as never, undefined as never) as Promise<{
    content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    details: { action: string; viewLimit: number; results: AvatarUserResult[] };
  }>;
}

const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content.find((c) => c.type === "text")!.text!;
const images = (r: { content: Array<{ type: string }> }) => r.content.filter((c) => c.type === "image");

// ── Argument normalization ────────────────────────────────────────────────────

describe("avatar: argument normalization", () => {
  it("accepts a string, an array, a JSON-array string and a comma list; dedupes in order", () => {
    assert.deepEqual(normalizeAvatarUsers("@a:x"), ["@a:x"]);
    assert.deepEqual(normalizeAvatarUsers(["@a:x", " @b:x ", "@a:x"]), ["@a:x", "@b:x"]);
    assert.deepEqual(normalizeAvatarUsers('["@a:x","@b:x"]'), ["@a:x", "@b:x"]);
    assert.deepEqual(normalizeAvatarUsers("@a:x, @b:x,,@a:x"), ["@a:x", "@b:x"]);
    assert.deepEqual(normalizeAvatarUsers(["<@123>", "<@!123>", "456"]), ["123", "456"]);
  });

  it("defaults to the trigger sender when users is omitted or empty", () => {
    assert.deepEqual(normalizeAvatarUsers(undefined, "@me:x"), ["@me:x"]);
    assert.deepEqual(normalizeAvatarUsers([], "@me:x"), ["@me:x"]);
    assert.deepEqual(normalizeAvatarUsers(undefined), []);
  });

  it("action: prompt implies describe; prompt with view/save is an error naming describe", () => {
    assert.deepEqual(resolveAvatarAction({ prompt: "cat?" }, true), { action: "describe", viewFellBack: false });
    assert.throws(() => resolveAvatarAction({ prompt: "cat?", action: "view" }, true), /action: "describe"/);
    assert.throws(() => resolveAvatarAction({ prompt: "cat?", action: "save" }, true), /action: "describe"/);
    assert.throws(() => resolveAvatarAction({ action: "zoom" }, true), /"view", "save" or "describe"/);
  });

  it("action default: view with vision, describe without; view without vision falls back", () => {
    assert.deepEqual(resolveAvatarAction({}, true), { action: "view", viewFellBack: false });
    assert.deepEqual(resolveAvatarAction({}, false), { action: "describe", viewFellBack: false });
    assert.deepEqual(resolveAvatarAction({ action: "view" }, false), { action: "describe", viewFellBack: true });
    assert.deepEqual(resolveAvatarAction({ action: "save" }, false), { action: "save", viewFellBack: false });
  });

  it("over 50 users is an error naming the count and the limit", async () => {
    const ws = await makeWorkspace();
    try {
      const users = Array.from({ length: AVATAR_MAX_USERS + 1 }, (_, i) => `@u${i}:x`);
      await assert.rejects(run(baseContext(ws, fakeClient({}).client), { users }), /51 users is over the limit of 50.*split into calls of 50/);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });
});

// ── View limit ────────────────────────────────────────────────────────────────

type Models = Record<string, { input_modalities: string[]; max_images?: number; fallback?: string[]; context_window?: number }>;

describe("avatar: view limit", () => {
  it("min over image-capable chain members; text-only members ignored; none → undefined", () => {
    const models: Models = {
      head: { input_modalities: ["text", "image"], max_images: 6, fallback: ["text_only", "vision_small", "vision_free"] },
      text_only: { input_modalities: ["text"], max_images: 1 },
      vision_small: { input_modalities: ["text", "image"], max_images: 3 },
      vision_free: { input_modalities: ["text", "image"] },
      plain: { input_modalities: ["text", "image"] },
      other: { input_modalities: ["text", "image"], max_images: 2 },
    };
    assert.equal(minChainMaxImages(["head"], models as never), 3);
    assert.equal(minChainMaxImages(["plain"], models as never), undefined);
    assert.equal(minChainMaxImages(["plain", "other"], models as never), 2);
    assert.equal(minChainMaxImages(["missing"], models as never), undefined);
  });

  it("hard cap 8 applies with no or a larger member cap", () => {
    assert.equal(AVATAR_VIEW_HARD_CAP, 8);
    assert.equal(avatarViewLimit(undefined), 8);
    assert.equal(avatarViewLimit(20), 8);
    assert.equal(avatarViewLimit(4), 4);
    assert.equal(avatarViewLimit(1), 1);
  });

  it("factory.resolveSessionMaxImages uses the session type's resolved chain", () => {
    const config = {
      models: {
        default: { context_window: 1000, input_modalities: ["text", "image"], fallback: ["small"] },
        small: { context_window: 1000, input_modalities: ["text", "image"], max_images: 2 },
        free: { context_window: 1000, input_modalities: ["text", "image"] },
      },
      agent: { session_types: { default: {}, other: { model: "free" } } },
    } as unknown as AppConfig;
    const factory = new AgentSessionFactory({ config, contextBuilder: {} as never, getActiveSessions: () => [] });
    assert.equal(factory.resolveSessionMaxImages("default"), 2);
    assert.equal(factory.resolveSessionMaxImages("other"), undefined);
  });
});

// ── Tool execution ────────────────────────────────────────────────────────────

describe("avatar tool", () => {
  it("view attaches up to the limit, lists overflow as saved-not-attached, and dedupes shared images", async () => {
    const ws = await makeWorkspace();
    try {
      const red = await png({ r: 255, g: 0, b: 0 });
      const green = await png({ r: 0, g: 255, b: 0 });
      const blue = await png({ r: 0, g: 0, b: 255 });
      const { client, downloads } = fakeClient({
        "@a:x": { userId: "@a:x", displayName: "Alice", source: "room", key: "mxc://x/red", bytes: red },
        "@b:x": { userId: "@b:x", source: "profile", key: "mxc://x/red", bytes: red },
        "@c:x": { userId: "@c:x", source: "room", key: "mxc://x/green", bytes: green },
        "@d:x": { userId: "@d:x", source: "room", key: "mxc://x/blue", bytes: blue },
        "@none:x": null,
      });
      const res = await run(baseContext(ws, client, { resolveMaxImages: () => 2 }), {
        users: ["@a:x", "@b:x", "@c:x", "@d:x", "@none:x", "@ghost:x"],
      });
      const out = text(res);
      assert.equal(images(res).length, 2);
      assert.equal(res.details.viewLimit, 2);
      // Shared key fetched once.
      assert.equal(downloads.filter((k) => k === "mxc://x/red").length, 1);
      assert.match(out, /action=view \(attached 2 of 3 found; limit 2 per request\)/);
      assert.match(out, /1\. @a:x \(Alice\) — room avatar, 16×16 png → downloads\/avatars\/matrix\/.*\[image 1\]/);
      assert.match(out, /2\. @b:x — profile avatar, 16×16 png → .*\[image 1\]/);
      assert.match(out, /3\. @c:x — .*\[image 2\]/);
      assert.match(out, /4\. @d:x — .*saved, not attached \(this model takes at most 2 images per request\)/);
      assert.match(out, /5\. @none:x — no avatar set/);
      assert.match(out, /6\. @ghost:x — not found — pass the exact id .*list_members\(query: "@ghost:x"\)/);
      assert.match(out, /call avatar again with users: \["@d:x"\].*action: "describe"/);
      const d = res.details.results.find((r) => r.userId === "@d:x")!;
      assert.equal(d.attached, false);
      assert.ok(d.path);
      await stat(path.join(ws, d.path!));
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("never attaches more than the hard cap, even with no model cap", async () => {
    const ws = await makeWorkspace();
    try {
      const refs: Record<string, AvatarRef & { bytes: Buffer }> = {};
      for (let i = 0; i < 10; i++) {
        refs[`@u${i}:x`] = { userId: `@u${i}:x`, source: "room", key: `mxc://x/${i}`, bytes: await png({ r: i * 20, g: 0, b: 0 }) };
      }
      const res = await run(baseContext(ws, fakeClient(refs).client), { users: Object.keys(refs) });
      assert.equal(images(res).length, AVATAR_VIEW_HARD_CAP);
      assert.equal(res.details.results.filter((r) => r.attached === false).length, 2);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("save: writes files at downloads/avatars/<provider>/<slug>.<ext>, no image blocks", async () => {
    const ws = await makeWorkspace();
    try {
      const jpeg = await sharp({ create: { width: 8, height: 4, channels: 3, background: { r: 1, g: 2, b: 3 } } }).jpeg().toBuffer();
      const { client } = fakeClient({ "@a:x": { userId: "@a:x", source: "room", key: "k", bytes: jpeg } });
      const res = await run(baseContext(ws, client), { users: "@a:x", action: "save" });
      assert.equal(images(res).length, 0);
      const r = res.details.results[0]!;
      assert.equal(r.path, `downloads/avatars/matrix/${avatarSlug("matrix", "@a:x")}.jpg`);
      assert.equal(r.mimeType, "image/jpeg");
      assert.equal(r.width, 8);
      assert.equal(r.height, 4);
      assert.deepEqual(await readFile(path.join(ws, r.path!)), jpeg);
      // Overwrite with a png: the old .jpg is removed, no temp files remain.
      const png2 = await png({ r: 9, g: 9, b: 9 });
      const { client: client2 } = fakeClient({ "@a:x": { userId: "@a:x", source: "room", key: "k2", bytes: png2 } });
      await run(baseContext(ws, client2), { users: "@a:x", action: "save" });
      const files = await readdir(path.join(ws, "downloads/avatars/matrix"));
      assert.deepEqual(files, [`${avatarSlug("matrix", "@a:x")}.png`]);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("slug: ids that sanitize alike never collide; long ids are trimmed", () => {
    const a = avatarSlug("matrix", "@a:b.c");
    const b = avatarSlug("matrix", "@a_b.c");
    assert.notEqual(a, b);
    assert.ok(a.startsWith("_a_b.c--"));
    assert.ok(b.startsWith("_a_b.c--"));
    assert.match(a, /--[0-9a-f]{8}$/);
    assert.notEqual(avatarSlug("matrix", "123"), avatarSlug("discord", "123"));
    assert.equal(avatarSlug("discord", "x".repeat(300)).length, 100 + 2 + 8);
  });

  it("a non-image body is rejected for that user and nothing is kept", async () => {
    const ws = await makeWorkspace();
    try {
      const good = await png({ r: 1, g: 1, b: 1 });
      const { client } = fakeClient({
        "@a:x": { userId: "@a:x", source: "room", key: "html", bytes: Buffer.from("<!doctype html><html><body>hi</body></html>") },
        "@b:x": { userId: "@b:x", source: "room", key: "good", bytes: good },
      });
      const res = await run(baseContext(ws, client), { users: ["@a:x", "@b:x"], action: "save" });
      const [a, b] = res.details.results;
      assert.equal(a!.status, "error");
      assert.match(a!.error!, /not an image/);
      assert.equal(b!.status, "ok");
      const files = await readdir(path.join(ws, "downloads/avatars/matrix"));
      assert.deepEqual(files, [`${avatarSlug("matrix", "@b:x")}.png`]);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("per-user errors are isolated: a resolve failure does not stop the others", async () => {
    const ws = await makeWorkspace();
    try {
      const { client } = fakeClient({
        "@a:x": new Error("homeserver timeout"),
        "@b:x": { userId: "@b:x", source: "room", key: "b", bytes: await png({ r: 5, g: 5, b: 5 }) },
      });
      const res = await run(baseContext(ws, client), { users: ["@a:x", "@b:x"] });
      assert.match(text(res), /1\. @a:x — error: homeserver timeout/);
      assert.match(text(res), /2\. @b:x — .*\[image 1\]/);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("defaults to the trigger sender", async () => {
    const ws = await makeWorkspace();
    try {
      const { client } = fakeClient({ "@me:example.org": { userId: "@me:example.org", source: "room", key: "me", bytes: await png({ r: 3, g: 3, b: 3 }) } });
      const res = await run(baseContext(ws, client), {});
      assert.equal(res.details.results[0]!.userId, "@me:example.org");
      assert.equal(images(res).length, 1);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("describe: one caption request per distinct image, concurrency ≤ 2, one ledger row each", async () => {
    const ws = await makeWorkspace();
    try {
      const refs: Record<string, AvatarRef & { bytes: Buffer }> = {};
      for (let i = 0; i < 5; i++) {
        refs[`@u${i}:x`] = { userId: `@u${i}:x`, source: "room", key: `k${i}`, bytes: await png({ r: i * 40, g: 1, b: 1 }) };
      }
      // Two users share one image.
      refs["@dup:x"] = { userId: "@dup:x", source: "profile", key: "k0", bytes: refs["@u0:x"]!.bytes };
      let inFlight = 0;
      let peak = 0;
      const calls: Array<{ filePath: string; prompt?: string; context?: string }> = [];
      const captionClient = {
        async caption(req: { filePath: string; prompt?: string; context?: string }) {
          calls.push(req);
          inFlight++;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight--;
          return { caption: `caption for ${path.basename(req.filePath)}`, model: "wire", logicalModelId: "cap", provider: null, usage: { input: 10, output: 5 }, cost: 0.001 };
        },
      };
      const ledger: Array<{ toolName: string; toolCallId: string | null; ref?: string | null }> = [];
      const res = await run(
        baseContext(ws, fakeClient(refs).client, {
          captionClient: captionClient as never,
          recordToolUsage: (row) => ledger.push(row),
          agentSessionId: "sess",
        }),
        { users: Object.keys(refs), prompt: "Is this a cat?" },
      );
      assert.equal(res.details.action, "describe");
      assert.equal(images(res).length, 0);
      assert.equal(calls.length, 5, "one request per distinct image");
      assert.ok(peak <= AVATAR_DESCRIBE_CONCURRENCY, `peak concurrency ${peak}`);
      assert.ok(calls.every((c) => c.prompt === "Is this a cat?" && c.context === "tool"));
      assert.equal(ledger.length, 5);
      assert.ok(ledger.every((row) => row.toolName === "avatar" && row.toolCallId === "call-1"));
      const dup = res.details.results.find((r) => r.userId === "@dup:x")!;
      const u0 = res.details.results.find((r) => r.userId === "@u0:x")!;
      assert.equal(dup.caption, u0.caption);
      // Results in input order.
      assert.deepEqual(res.details.results.map((r) => r.userId), Object.keys(refs));
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("describe: a per-avatar caption failure is reported on that line only", async () => {
    const ws = await makeWorkspace();
    try {
      const { client } = fakeClient({
        "@a:x": { userId: "@a:x", source: "room", key: "a", bytes: await png({ r: 1, g: 0, b: 0 }) },
        "@b:x": { userId: "@b:x", source: "room", key: "b", bytes: await png({ r: 0, g: 1, b: 0 }) },
      });
      let n = 0;
      const captionClient = {
        async caption() {
          if (n++ === 0) throw new Error("refused");
          return { caption: "a dog", model: "m", logicalModelId: "m", provider: null, usage: null, cost: null };
        },
      };
      const res = await run(baseContext(ws, client, { captionClient: captionClient as never }), { users: ["@a:x", "@b:x"], action: "describe" });
      const out = text(res);
      assert.match(out, /caption failed: refused/);
      assert.match(out, /a dog/);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("view on a non-vision model runs as describe and says so", async () => {
    const ws = await makeWorkspace();
    try {
      const { client } = fakeClient({ "@a:x": { userId: "@a:x", source: "room", key: "a", bytes: await png({ r: 1, g: 0, b: 0 }) } });
      let calls = 0;
      const captionClient = { async caption() { calls++; return { caption: "red square", model: "m", logicalModelId: "m", provider: null, usage: null, cost: null }; } };
      const res = await run(baseContext(ws, client, { modelHasVision: false, captionClient: captionClient as never }), { users: "@a:x", action: "view" });
      assert.equal(res.details.action, "describe");
      assert.equal(images(res).length, 0);
      assert.equal(calls, 1);
      assert.match(text(res), /cannot see images, so the avatars were described instead/);
      assert.match(text(res), /red square/);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("URL refs (Discord) are fetched through the FetchClient, shared URLs once", async () => {
    const ws = await makeWorkspace();
    try {
      const body = await png({ r: 10, g: 20, b: 30 });
      const fetched: string[] = [];
      const fetchClient = {
        async fetch(url: string) {
          fetched.push(url);
          const p = path.join(ws, `fetch-${fetched.length}.bin`);
          await writeFile(p, body);
          return { path: p, sizeBytes: body.byteLength, contentType: "image/png", finalUrl: url, statusCode: 200 };
        },
      };
      const def = "https://cdn.example/embed/avatars/1.png";
      const { client } = fakeClient({
        "1": { userId: "1", source: "default", key: def, url: def },
        "2": { userId: "2", source: "default", key: def, url: def },
      });
      const res = await run(baseContext(ws, client, { provider: "discord", fetchClient: fetchClient as never }), { users: ["1", "2"] });
      assert.deepEqual(fetched, [def]);
      assert.equal(images(res).length, 1);
      assert.match(text(res), /1\. 1 — default avatar \(none set\).*downloads\/avatars\/discord\/.*\[image 1\]/);
      assert.match(text(res), /2\. 2 — default avatar \(none set\).*\[image 1\]/);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("is classified redo-safe (read-only, like media)", () => {
    assert.equal(toolEffect("avatar"), "redo_safe");
  });
});

// ── Discord ───────────────────────────────────────────────────────────────────

describe("Discord avatar URLs", () => {
  it("server avatar wins in a guild; png even for animated hashes", () => {
    const ref = discordAvatarRef(
      { id: "42", username: "bob", global_name: "Bob", avatar: "a_userhash" },
      { guildId: "7", member: { nick: "Bobby", avatar: "a_guildhash" } },
    );
    assert.equal(ref.source, "server");
    assert.equal(ref.url, "https://cdn.discordapp.com/guilds/7/users/42/avatars/a_guildhash.png?size=512");
    assert.equal(ref.key, ref.url);
    assert.equal(ref.displayName, "Bobby");
  });

  it("global avatar when no member avatar; display name falls back global_name → username", () => {
    const ref = discordAvatarRef({ id: "42", username: "bob", global_name: "Bob", avatar: "a_anim" }, { guildId: "7", member: {} });
    assert.equal(ref.source, "global");
    assert.equal(ref.url, "https://cdn.discordapp.com/avatars/42/a_anim.png?size=512");
    assert.equal(ref.displayName, "Bob");
    assert.equal(discordAvatarRef({ id: "42", username: "bob" }).displayName, "bob");
  });

  it("default embed avatar: (id >> 22) % 6 for migrated users, discriminator % 5 for legacy", () => {
    const id = "80351110224678912";
    const expected = Number((BigInt(id) >> 22n) % 6n);
    assert.equal(discordDefaultAvatarIndex(id, "0"), expected);
    assert.equal(discordDefaultAvatarIndex(id), expected);
    assert.equal(discordDefaultAvatarIndex(id, "1337"), 1337 % 5);
    const ref = discordAvatarRef({ id, username: "x", discriminator: "0" });
    assert.equal(ref.source, "default");
    assert.equal(ref.url, `https://cdn.discordapp.com/embed/avatars/${expected}.png`);
  });

  function apiError(status: number): Error {
    return Object.assign(new Error(`HTTP ${status}`), { status });
  }

  function discordClient(routes: Record<string, unknown | Error>, guildId: string | undefined): { client: DiscordChannelClient; calls: string[] } {
    const calls: string[] = [];
    const fake = {
      rest: {
        async get(route: string) {
          calls.push(route);
          const v = routes[route];
          if (v instanceof Error) throw v;
          if (v === undefined) throw apiError(404);
          return v;
        },
      },
    };
    const client = new DiscordChannelClient(fake as never, "100", guildId, "999", false, {} as never, "acct");
    return { client, calls };
  }

  it("resolveAvatar: guild member → member payload; not a member → /users; unknown → undefined", async () => {
    const member = { user: { id: "42", username: "bob", avatar: "h" }, avatar: "g" };
    const { client, calls } = discordClient({ "/guilds/7/members/42": member, "/users/43": { id: "43", username: "carol", avatar: null } }, "7");
    const a = await client.resolveAvatar("42");
    assert.equal(a?.source, "server");
    const b = await client.resolveAvatar("43");
    assert.equal(b?.source, "default");
    assert.ok(calls.includes("/guilds/7/members/43") && calls.includes("/users/43"));
    assert.equal(await client.resolveAvatar("44"), undefined);
    // A display name instead of an id is "no such user" without any REST call.
    const before = calls.length;
    assert.equal(await client.resolveAvatar("Carol"), undefined);
    assert.equal(calls.length, before);
  });

  it("resolveAvatar: a DM uses /users directly; non-404 errors propagate", async () => {
    const { client, calls } = discordClient({ "/users/42": { id: "42", username: "bob", avatar: "h" }, "/users/50": apiError(500) }, undefined);
    assert.equal((await client.resolveAvatar("42"))?.source, "global");
    assert.deepEqual(calls, ["/users/42"]);
    await assert.rejects(client.resolveAvatar("50"), /HTTP 500/);
  });

  it("memberInfo fills avatarUrl", async () => {
    const { client } = discordClient({ "/guilds/7/members/42": { user: { id: "42", username: "bob", avatar: "h" }, nick: "B" } }, "7");
    const info = await client.memberInfo("42");
    assert.equal(info?.avatarUrl, "https://cdn.discordapp.com/avatars/42/h.png?size=512");
  });
});

// ── Matrix ────────────────────────────────────────────────────────────────────

describe("Matrix resolveAvatar", () => {
  function nativeStub(responses: Array<Record<string, unknown>>) {
    const requests: Array<Record<string, unknown>> = [];
    const native = {
      async userAvatar(req: Record<string, unknown>) {
        requests.push(req);
        const next = responses.shift();
        if (!next) throw new Error("unexpected call");
        if (req.outputPath) await writeFile(req.outputPath as string, Buffer.from("bytes"));
        return next;
      },
    };
    return { client: new MatrixChannelClient(native as never, "!room:example.org"), requests };
  }

  it("resolves a room avatar and downloads via a second native call with the output path", async () => {
    const { client, requests } = nativeStub([
      { status: "ok", source: "room", mxcUri: "mxc://example.org/abc", displayName: "Alice" },
      { status: "ok", source: "room", mxcUri: "mxc://example.org/abc", sizeBytes: 5, format: "thumbnail" },
    ]);
    const ref = await client.resolveAvatar("@alice:example.org");
    assert.ok(ref);
    assert.equal(ref.source, "room");
    assert.equal(ref.key, "mxc://example.org/abc");
    assert.equal(ref.displayName, "Alice");
    assert.equal(ref.url, undefined);
    assert.deepEqual(requests[0], { roomId: "!room:example.org", userId: "@alice:example.org" });
    const ws = await makeWorkspace();
    try {
      const out = path.join(ws, "a.bin");
      const dl = await ref.download!(out, 1234);
      assert.equal(dl.sizeBytes, 5);
      assert.deepEqual(requests[1], { roomId: "!room:example.org", userId: "@alice:example.org", outputPath: out, sizeLimit: 1234 });
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("maps none → null, not_found → undefined, profile source, and rejects non-ids locally", async () => {
    const { client, requests } = nativeStub([{ status: "none" }, { status: "not_found" }, { status: "ok", source: "profile", mxcUri: "mxc://e/x" }]);
    assert.equal(await client.resolveAvatar("@bob:example.org"), null);
    assert.equal(await client.resolveAvatar("@nobody:example.org"), undefined);
    assert.equal((await client.resolveAvatar("@carol:example.org"))?.source, "profile");
    assert.equal(await client.resolveAvatar("Carol"), undefined);
    assert.equal(requests.length, 3);
  });

  it("member_info output points at the avatar tool", async () => {
    const { createMemberInfoTool } = await import("../src/tools/member-info.js");
    const channelClient = {
      memberInfo: async () => ({ userId: "@a:x", avatarUrl: "mxc://x/y", isSelf: false, isDirect: false }),
      resolveAvatar: async () => null,
    } as unknown as ChannelClient;
    const res = (await createMemberInfoTool({ channelClient }).execute("c", { user_id: "@a:x" } as never, undefined as never)) as { content: Array<{ text: string }> };
    assert.match(res.content[0]!.text, /Avatar: mxc:\/\/x\/y \(avatar tool: view, save or describe it\)/);
  });
});

// ── Conditions / capability ───────────────────────────────────────────────────

describe("avatars capability", () => {
  it("the avatars condition is true on Matrix and Discord, false on IRC", () => {
    assert.equal(promptConditionsFor(new MatrixProvider({} as never).capabilities).avatars, true);
    assert.equal(promptConditionsFor(new DiscordProvider({ accounts: {} } as never).capabilities).avatars, true);
    assert.equal(promptConditionsFor(new IrcProvider({} as never).capabilities).avatars, false);
  });
});
