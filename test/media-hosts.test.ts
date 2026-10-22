/**
 * Media hosts (ARCHITECTURE.md §6d "Hosted attachments"): the `directory`
 * backend, `[media_hosts]` / `[irc].media_host` config validation, the IRC
 * provider's hosted send path, and the send_message `media` omission.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadConfig } from "../src/config/index.js";
import {
  DirectoryMediaHost,
  GENERATED_NAME_RE,
  createMediaHosts,
  extensionFor,
  randomBase62Name,
  type MediaHost,
  type MediaHostUpload,
} from "../src/media-hosts/index.js";
import { IrcProvider, IRC_NO_UPLOAD_ERROR } from "../src/irc/provider.js";
import { createSendMessageTool } from "../src/tools/send-message.js";
import type { AttachmentMeta, IChatProvider } from "../src/types.js";
import type { TimelineStore } from "../src/timeline/index.js";

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mikuswarm-media-host-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

// ── directory backend ─────────────────────────────────────────────────────────

describe("DirectoryMediaHost", () => {
  test("random names are 22 base62 characters and do not repeat", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const name = randomBase62Name();
      assert.match(name, /^[0-9A-Za-z]{22}$/);
      seen.add(name);
    }
    assert.equal(seen.size, 500);
  });

  test("extension comes from the MIME type, then the filename, else bin", () => {
    assert.equal(extensionFor("image/png", "x.jpeg"), "png");
    assert.equal(extensionFor("image/jpeg"), "jpg");
    assert.equal(extensionFor("video/quicktime"), "mov");
    assert.equal(extensionFor("audio/mpeg"), "mp3");
    assert.equal(extensionFor("application/x-unknown", "song.FLAC"), "flac");
    assert.equal(extensionFor("application/octet-stream", "weird.ta-r"), "bin");
    assert.equal(extensionFor("application/octet-stream", "noext"), "bin");
    assert.equal(extensionFor("application/octet-stream"), "bin");
  });

  test("upload writes a 0644 copy under a generated name and returns base_url/name", async () => {
    await withTempDir(async (dir) => {
      const src = path.join(dir, "secret-original-name.png");
      await writeFile(src, PNG_BYTES);
      const out = path.join(dir, "out");
      const host = new DirectoryMediaHost("main", { path: out, baseUrl: "https://media.example.org/" });
      host.probe();

      const hosted = await host.upload({ localPath: src, filename: "secret-original-name.png", mimeType: "image/png", mediaType: "image" });

      assert.match(hosted.url, /^https:\/\/media\.example\.org\/[0-9A-Za-z]{22}\.png$/);
      assert.ok(!hosted.url.includes("secret"), "the original filename never appears in the URL");
      assert.equal(hosted.bytes, PNG_BYTES.length);
      const name = hosted.url.split("/").pop()!;
      assert.match(name, GENERATED_NAME_RE);
      const stored = path.join(out, name);
      assert.deepEqual(await readFile(stored), PNG_BYTES);
      assert.equal((await stat(stored)).mode & 0o777, 0o644);
      // No temp files are left behind (atomic temp-then-rename).
      assert.deepEqual(await readdir(out), [name]);
    });
  });

  test("rejects files over max_bytes with the limit in the message", async () => {
    await withTempDir(async (dir) => {
      const src = path.join(dir, "big.png");
      await writeFile(src, Buffer.alloc(2048));
      const host = new DirectoryMediaHost("main", { path: path.join(dir, "out"), baseUrl: "https://m.example.org", maxBytes: 1024 });
      host.probe();
      await assert.rejects(
        host.upload({ localPath: src, mimeType: "image/png", mediaType: "image" }),
        /over this media host's 1 KiB limit/,
      );
      assert.deepEqual(await readdir(path.join(dir, "out")), []);
    });
  });

  test("rejects kinds outside `types` (file is opt-in) and always SVG", async () => {
    await withTempDir(async (dir) => {
      const src = path.join(dir, "doc.pdf");
      await writeFile(src, "pdf");
      const host = new DirectoryMediaHost("main", { path: path.join(dir, "out"), baseUrl: "https://m.example.org" });
      host.probe();
      await assert.rejects(
        host.upload({ localPath: src, mimeType: "application/pdf", mediaType: "file" }),
        /not accepted by this media host \(it accepts: image, video, audio/,
      );
      assert.equal(host.accepts("image/svg+xml", "image"), false);

      const withFiles = new DirectoryMediaHost("f", { path: path.join(dir, "out"), baseUrl: "https://m.example.org", types: ["file"] });
      const hosted = await withFiles.upload({ localPath: src, filename: "doc.pdf", mimeType: "application/pdf", mediaType: "file" });
      assert.match(hosted.url, /\.pdf$/);
    });
  });

  test("probe creates a missing directory and fails on an unwritable one", async () => {
    await withTempDir(async (dir) => {
      const nested = path.join(dir, "a", "b");
      createMediaHosts({ main: { kind: "directory", path: nested, base_url: "https://m.example.org" } });
      assert.ok((await stat(nested)).isDirectory());

      if (process.getuid?.() === 0) return; // root writes anywhere
      const locked = path.join(dir, "locked");
      await mkdir(locked);
      await chmod(locked, 0o555);
      assert.throws(
        () => createMediaHosts({ ro: { kind: "directory", path: locked, base_url: "https://m.example.org" } }),
        /\[media_hosts\.ro\]: directory .* is not writable/,
      );
      await chmod(locked, 0o755);
    });
  });
});

// ── config ────────────────────────────────────────────────────────────────────

const BASE_CONFIG = `
[app]
name = "mikuswarm"
data_dir = "./var"
log_level = "info"
context_dump_dir = "./debug/context"

[agent.sessions]
max_concurrent = 1
max_concurrent_dm = 1
forced_completion_retries = 0

[agent.system]

[models.default]
id = "test-model"
provider = "test"
endpoint = "http://localhost"
api_key = "test-key"
input_modalities = ["text"]
max_tokens = 1024

[context.tiers]
rich_target_tokens = 1000
rich_max_tokens = 2000
compact_target_tokens = 3000
compact_max_tokens = 4000

[storage]
database_path = ":memory:"

[workspace]
root_dir = "./workspaces/test"

[matrix]
enabled = false
trigger_hold_ms = 0

[matrix.accounts.test]
homeserver = "http://localhost"
user_id = "@test:localhost"
store_path = "./var/test"
`;

async function load(extra: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "miku-media-host-config-"));
  try {
    await writeFile(path.join(dir, "00-test.toml"), `${BASE_CONFIG}\n${extra}`, "utf8");
    return await loadConfig(dir, { env: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("[media_hosts] config", () => {
  test("absent block is valid and leaves IRC without a host", async () => {
    const config = await load(`[irc]\nenabled = false\n`);
    assert.equal(config.media_hosts, undefined);
    assert.equal(config.irc?.media_host, undefined);
  });

  test("a directory host parses and base_url's trailing slash is normalised", async () => {
    const config = await load(`
[media_hosts.main]
kind = "directory"
path = "./var/media"
base_url = "https://media.example.org/"
max_bytes = 1000
types = ["image", "file"]

[irc]
enabled = false
media_host = "main"
`);
    assert.equal(config.media_hosts?.main?.base_url, "https://media.example.org");
    assert.deepEqual(config.media_hosts?.main?.types, ["image", "file"]);
    assert.equal(config.irc?.media_host, "main");
  });

  test("an unknown media_host name is fatal and lists the defined hosts", async () => {
    await assert.rejects(
      load(`
[media_hosts.main]
kind = "directory"
path = "./var/media"
base_url = "https://media.example.org"

[irc]
enabled = false
media_host = "nope"
`),
      /\[irc\]\.media_host = "nope" names no \[media_hosts\.\*\] block; defined: main\./,
    );
  });

  test("an unknown kind, a relative URL, a non-http URL and a query are rejected", async () => {
    const block = (kind: string, url: string) => `
[media_hosts.main]
kind = "${kind}"
path = "./var/media"
base_url = "${url}"
`;
    await assert.rejects(load(block("s3", "https://m.example.org")), /Invalid config/);
    await assert.rejects(load(block("directory", "/media")), /not an absolute URL/);
    await assert.rejects(load(block("directory", "ftp://m.example.org")), /must be http\(s\)/);
    await assert.rejects(load(block("directory", "https://m.example.org/?a=1")), /query or fragment/);
    await assert.rejects(load(block("directory", "https://m.example.org/#x")), /query or fragment/);
  });
});

// ── IRC hosted send ───────────────────────────────────────────────────────────

class MockClient extends EventEmitter {
  network = { cap: { enabled: ["server-time", "message-tags", "echo-message"] }, supports: () => undefined };
  user = { nick: "testbot", username: "testbot", host: "", away: false };
  said: Array<[string, string]> = [];
  private counter = 0;
  say(target: string, body: string): void {
    this.said.push([target, body]);
    const msgid = `m${this.counter++}`;
    setImmediate(() => {
      this.emit("privmsg", {
        from_server: false,
        nick: "testbot",
        ident: "testbot",
        hostname: "example.net",
        target,
        message: body,
        tags: { msgid },
        time: Date.now(),
      });
    });
  }
  tagmsg(): void {}
  quit(): void {}
}

/** Wires a provider to a registered mock account (same seam as irc-provider.test.ts). */
function makeIrc(mediaHost?: MediaHost): { provider: IrcProvider; client: MockClient } {
  const provider = new IrcProvider(
    { enabled: true, accounts: { acc: { host: "irc.example.net", nick: "testbot" } } },
    undefined,
    { mediaHost },
  );
  const client = new MockClient();
  (provider as unknown as Record<string, unknown>).host = { onEvent() {}, onError() {}, onWarning() {} };
  (provider as unknown as Record<string, unknown>).stopped = false;
  const rt: Record<string, unknown> = {
    accountId: "acc",
    config: { host: "irc.example.net", nick: "testbot", channels: [] },
    client,
    self: { id: "irc.example.net/testbot", username: "testbot" },
    capFailed: false,
    registered: true,
    casemapping: "rfc1459",
    networkName: "irc.example.net",
    networkIdFrozen: true,
    nick: "testbot",
    username: "testbot",
    host: "",
    hasLabeledResponse: false,
    hasMsgid: true,
    echoQueues: new Map(),
    pendingByLabel: new Map(),
  };
  // Let the real handler resolve echoes: forward privmsg to the provider's self-echo path.
  client.on("privmsg", (event) => {
    (provider as unknown as { handleSelfEcho: (rt: unknown, e: unknown, a: boolean) => void }).handleSelfEcho(rt, event, false);
  });
  (provider as unknown as { accounts: Map<string, unknown> }).accounts.set("acc", rt);
  return { provider, client };
}

class FakeHost implements MediaHost {
  readonly name = "fake";
  readonly maxBytes = 1000;
  readonly types = ["image", "video", "audio"] as const;
  uploads: MediaHostUpload[] = [];
  constructor(private readonly failOn?: string) {}
  accepts(): boolean {
    return true;
  }
  async upload(file: MediaHostUpload) {
    if (file.filename === this.failOn) throw new Error("disk full");
    this.uploads.push(file);
    return { url: `https://media.example.org/${file.filename}-hosted.png`, bytes: 1, mimeType: file.mimeType };
  }
}

const TARGET = { provider: "irc", timelineKey: "irc:acc:room:#general" };
const att = (filename: string): AttachmentMeta => ({
  id: `outbound:${filename}`,
  filename,
  mimeType: "image/png",
  mediaType: "image",
  sizeBytes: 1,
  localPath: `/tmp/${filename}`,
});

describe("IRC hosted send", () => {
  test("capabilities: unchanged without a host; 4 attachments + mediaUpload with one", () => {
    const plain = makeIrc().provider.capabilities;
    assert.equal(plain.maxAttachmentsPerMessage, 0);
    assert.equal(plain.mediaUpload, false);
    const hosted = makeIrc(new FakeHost()).provider.capabilities;
    assert.equal(hosted.maxAttachmentsPerMessage, 4);
    assert.equal(hosted.mediaUpload, true);
  });

  test("no host: attachments throw and nothing is sent", async () => {
    const { provider, client } = makeIrc();
    await assert.rejects(provider.send(TARGET, { body: "look", attachments: [att("a.png")] }), (err: Error) => err.message === IRC_NO_UPLOAD_ERROR);
    assert.deepEqual(client.said, []);
  });

  test("one failed upload sends nothing and names the file", async () => {
    const host = new FakeHost("b.png");
    const { provider, client } = makeIrc(host);
    await assert.rejects(
      provider.send(TARGET, { body: "two pics", attachments: [att("a.png"), att("b.png")] }),
      /^Error: could not host b\.png: disk full; resend without media or try again$/,
    );
    assert.deepEqual(client.said, []);
  });

  test("URLs follow the body, each on its own line (own PRIVMSG)", async () => {
    const { provider, client } = makeIrc(new FakeHost());
    const receipt = await provider.send(TARGET, { body: "here you go", attachments: [att("a.png"), att("b.png")] });
    assert.deepEqual(client.said.map(([, body]) => body), [
      "here you go",
      "https://media.example.org/a.png-hosted.png",
      "https://media.example.org/b.png-hosted.png",
    ]);
    assert.equal(receipt.externalId, "m0");
    assert.deepEqual(receipt.externalIds, ["m0", "m1", "m2"]);
  });

  test("a media-only send is just the URL line", async () => {
    const { provider, client } = makeIrc(new FakeHost());
    await provider.send(TARGET, { body: "", attachments: [att("a.png")] });
    assert.deepEqual(client.said, [["#general", "https://media.example.org/a.png-hosted.png"]]);
  });

  test("an empty attachments list is a plain text send", async () => {
    const { provider, client } = makeIrc();
    await provider.send(TARGET, { body: "hi", attachments: [] });
    assert.deepEqual(client.said, [["#general", "hi"]]);
  });
});

// ── send_message schema ───────────────────────────────────────────────────────

describe("send_message media parameter", () => {
  const toolFor = (maxAttachmentsPerMessage: number) =>
    createSendMessageTool({
      provider: { id: "irc", capabilities: { maxAttachmentsPerMessage } } as unknown as IChatProvider,
      target: { provider: "irc", timelineKey: "irc:acc:room:#general" },
      timeline: { ingestAssistantSend: async () => "appended" as const } as unknown as TimelineStore,
      agentSessionId: "s",
    });

  test("absent when the provider takes no attachments", () => {
    const props = (toolFor(0).parameters as unknown as { properties: Record<string, unknown> }).properties;
    assert.equal("media" in props, false);
  });

  test("present with maxItems when the provider takes several", () => {
    const props = (toolFor(4).parameters as unknown as { properties: Record<string, { anyOf?: Array<{ maxItems?: number }> }> }).properties;
    assert.ok(props.media);
    assert.equal(props.media.anyOf?.find((s) => s.maxItems !== undefined)?.maxItems, 4);
  });

  test("a text send still works without the parameter", async () => {
    const sent: string[] = [];
    const tool = createSendMessageTool({
      provider: {
        id: "irc",
        capabilities: { maxAttachmentsPerMessage: 0, maxMessageChars: 400 },
        async send(target: unknown, message: { body: string }) {
          sent.push(message.body);
          return { provider: "irc", target, externalId: "x", deliveredAt: Date.now() };
        },
      } as unknown as IChatProvider,
      target: { provider: "irc", timelineKey: "irc:acc:room:#general" },
      timeline: { ingestAssistantSend: async () => "appended" as const } as unknown as TimelineStore,
      agentSessionId: "s",
    });
    const result = await tool.execute("c", { message: "hello", is_reply: false, final: true });
    assert.deepEqual(sent, ["hello"]);
    assert.match((result.content[0] as { text: string }).text, /^sent: x$/);
  });
});
