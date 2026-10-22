/**
 * The image-block cascade (ARCHITECTURE.md §7a "Context hydration"): the first
 * priority tier that yields a USABLE image wins. A tier made only of unusable media
 * (a voice note, a failed or unfinished download, a missing file, an image that
 * will not decode) falls through to the next tier instead of returning no blocks.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { ContextBuilder } from "../src/context/builder.js";
import { Storage, type MediaAssetRow } from "../src/storage/index.js";
import { TimelineStore } from "../src/timeline/index.js";
import type { AppConfig } from "../src/config/index.js";
import type { CanonicalChatEvent } from "../src/types.js";

const TK = "matrix:acct:room:!room";

function config(root: string): AppConfig {
  return {
    app: { name: "test", data_dir: "/tmp", log_level: "error", context_dump_dir: "/tmp" },
    agent: { sessions: { max_concurrent: 1, max_concurrent_dm: 1, forced_completion_retries: 0 }, system: {} },
    models: {
      default: {
        id: "vision-model",
        provider: "test",
        endpoint: "http://localhost",
        api_key: "key",
        input_modalities: ["text", "image"],
        max_tokens: 4096,
        context_window: 128_000,
      },
    },
    summarization: { enabled: false },
    storage: { database_path: ":memory:" },
    workspace: { root_dir: root },
    matrix: { enabled: false, trigger_hold_ms: 0, accounts: {} },
  } as AppConfig;
}

function event(id: string, ts: number, groupedEventIds?: string[]): CanonicalChatEvent {
  const e: CanonicalChatEvent = {
    id,
    externalId: `$${id}`,
    timelineKey: TK,
    provider: "matrix",
    role: "user",
    sender: { id: "@alice:x", displayName: "alice" },
    body: "what is in the picture?",
    timestamp: ts,
    receivedAt: ts,
  };
  if (groupedEventIds) {
    e.trigger = { type: "mention", reason: "mention", triggeredBy: e.sender, groupedEventIds };
  }
  return e;
}

async function jpeg(file: string): Promise<void> {
  const buf = await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: 10, g: 20, b: 30 } } })
    .jpeg()
    .toBuffer();
  await writeFile(file, buf);
}

interface Fixture {
  root: string;
  storage: Storage;
  timeline: TimelineStore;
  builder: ContextBuilder;
  trigger: CanonicalChatEvent;
  asset(row: Partial<MediaAssetRow> & Pick<MediaAssetRow, "id" | "role" | "media_type">): Promise<void>;
  blocks(trigger?: CanonicalChatEvent): Promise<string[]>;
  close(): Promise<void>;
}

async function fixture(members: string[] = ["t"]): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), "img-cascade-"));
  const storage = await Storage.open({ databasePath: ":memory:" });
  const timeline = new TimelineStore(storage);
  const builder = new ContextBuilder(timeline, config(root), storage);
  const trigger = event("t", 2_000, members);
  await timeline.append(trigger);
  for (const [i, id] of members.entries()) {
    if (id !== "t") await timeline.append(event(id, 2_000 + (i + 1) * 10));
  }
  await timeline.setTriggerGroup("t", members);
  return {
    root,
    storage,
    timeline,
    builder,
    trigger,
    async asset(row) {
      await storage.insertMediaAsset({
        event_id: "t",
        caption_status: "complete",
        download_status: "complete",
        created_at: 1_000,
        ...row,
      } as MediaAssetRow);
    },
    async blocks(t = trigger) {
      const blocks = await (builder as unknown as {
        selectImageBlocks(t: CanonicalChatEvent, canSee: boolean): Promise<Array<{ attachmentId: string }>>;
      }).selectImageBlocks(t, true);
      return blocks.map((b) => b.attachmentId);
    },
    async close() {
      storage.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("a voice note on the trigger does not hide the X-post photo in its link preview", async () => {
  const f = await fixture();
  try {
    await writeFile(path.join(f.root, "voice.ogg"), Buffer.from("OggS\0\0\0\0not really audio"));
    await jpeg(path.join(f.root, "photo.jpg"));
    await f.asset({ id: "voice", role: "attachment", media_type: "audio", local_path: "voice.ogg", source_index: 0 });
    await f.asset({ id: "photo", role: "preview_media", media_type: "image", local_path: "photo.jpg", source_index: 0 });
    assert.deepEqual(await f.blocks(), ["photo"]);
  } finally {
    await f.close();
  }
});

test("a failed or file-less tier-1 download falls through to tier 3", async () => {
  const f = await fixture();
  try {
    await jpeg(path.join(f.root, "linked.jpg"));
    // download_status is 'complete' | 'failed'; an unfinished download has a row with no file yet.
    await f.asset({ id: "unfinished", role: "attachment", media_type: "image", local_path: null });
    await f.asset({ id: "failed", role: "attachment", media_type: "image", download_status: "failed", source_index: 1 });
    await f.asset({ id: "gone", role: "attachment", media_type: "image", local_path: "missing.jpg", source_index: 2 });
    await f.asset({ id: "linked", role: "linked_media", media_type: "image", local_path: "linked.jpg" });
    assert.deepEqual(await f.blocks(), ["linked"]);
  } finally {
    await f.close();
  }
});

test("an image that fails to decode falls through to the next tier", async () => {
  const f = await fixture();
  try {
    await writeFile(path.join(f.root, "broken.jpg"), Buffer.from("this is not an image at all"));
    await jpeg(path.join(f.root, "quoted.jpg"));
    await f.asset({ id: "broken", role: "attachment", media_type: "image", local_path: "broken.jpg" });
    await f.asset({ id: "quoted", role: "reply_attachment", media_type: "image", local_path: "quoted.jpg" });
    assert.deepEqual(await f.blocks(), ["quoted"]);
  } finally {
    await f.close();
  }
});

test("unchanged: the first tier with a usable image wins and lower tiers are not added", async () => {
  const f = await fixture(["t", "m2"]);
  try {
    for (const name of ["a0", "a1", "preview", "member"]) await jpeg(path.join(f.root, `${name}.jpg`));
    await f.asset({ id: "a0", role: "attachment", media_type: "image", local_path: "a0.jpg", source_index: 0 });
    // A video beside it in the same tier is skipped without costing the tier.
    await writeFile(path.join(f.root, "clip.mp4"), Buffer.from("not decodable as an image"));
    await f.asset({ id: "clip", role: "attachment", media_type: "video", local_path: "clip.mp4", source_index: 1 });
    await f.asset({ id: "a1", role: "attachment", media_type: "image", local_path: path.join(f.root, "a1.jpg"), source_index: 2 });
    await f.asset({ id: "preview", role: "preview_media", media_type: "image", local_path: "preview.jpg" });
    await f.asset({ id: "member", event_id: "m2", role: "attachment", media_type: "image", local_path: "member.jpg" });
    assert.deepEqual(await f.blocks(), ["a0", "a1"]);
  } finally {
    await f.close();
  }
});

test("a grouped member's unusable attachment falls through to its other media", async () => {
  const f = await fixture(["t", "m2"]);
  try {
    await jpeg(path.join(f.root, "member-link.jpg"));
    await f.asset({ id: "member-voice", event_id: "m2", role: "attachment", media_type: "audio", local_path: "member-link.jpg" });
    await f.asset({ id: "member-link", event_id: "m2", role: "linked_media", media_type: "image", local_path: "member-link.jpg" });
    assert.deepEqual(await f.blocks(), ["member-link"]);
  } finally {
    await f.close();
  }
});

test("no usable image anywhere yields no blocks", async () => {
  const f = await fixture(["t", "m2"]);
  try {
    await writeFile(path.join(f.root, "voice.ogg"), Buffer.from("OggS"));
    await writeFile(path.join(f.root, "broken.png"), Buffer.from("\x89PNG garbage"));
    await f.asset({ id: "voice", role: "attachment", media_type: "audio", local_path: "voice.ogg" });
    await f.asset({ id: "broken", role: "preview_media", media_type: "image", local_path: "broken.png" });
    await f.asset({ id: "gone", event_id: "m2", role: "attachment", media_type: "image", local_path: "nope.jpg" });
    assert.deepEqual(await f.blocks(), []);
  } finally {
    await f.close();
  }
});

test("bare event (no trigger-group assets): a broken own image falls through to the quoted image", async () => {
  const f = await fixture();
  try {
    await writeFile(path.join(f.root, "broken.jpg"), Buffer.from("nope"));
    await jpeg(path.join(f.root, "quoted.jpg"));
    const bare: CanonicalChatEvent = {
      ...event("bare", 3_000),
      attachments: [{ id: "own", mediaType: "image", localPath: "broken.jpg" }],
      replyTo: {
        externalId: "$elsewhere",
        attachments: [{ id: "q", mediaType: "image", localPath: "quoted.jpg" }],
      },
    };
    assert.deepEqual(await f.blocks(bare), ["q"]);
    // The rendered attachment is marked as the block it became.
    f.builder.markEventImageBlocks([bare], [{ eventId: "$elsewhere", attachmentId: "q", mediaType: "image/jpeg", dataBase64: "" }]);
    assert.equal(bare.replyTo?.attachments?.[0]?.isImageBlock, true);
    assert.equal(bare.attachments?.[0]?.isImageBlock, undefined);
  } finally {
    await f.close();
  }
});
