/**
 * The `media` tool decides modality and MIME type from the content (magic
 * number), then Content-Type, then extension — never the extension first. A
 * workspace file saved from a CDN URL (`photo.jpg:orig`, no extension, or a wrong
 * one) must still be captioned as what it is.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";

import { createMediaTool } from "../src/tools/media.js";
import type { CaptionRequest, CaptionResponse, InferenceClient } from "../src/captioning/inference-client.js";
import type { MediaModality } from "../src/captioning/describe.js";
import { FetchClient } from "../src/enrichment/fetch-client.js";

function mockClient(seen: CaptionRequest[]): InferenceClient {
  return {
    caption: async (request: CaptionRequest): Promise<CaptionResponse> => {
      seen.push(request);
      return { caption: "[caption]", model: "m", logicalModelId: "m", provider: null, usage: null, cost: 0 } as unknown as CaptionResponse;
    },
  } as unknown as InferenceClient;
}

async function setup() {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "miku-media-ct-"));
  const seen: Record<MediaModality, CaptionRequest[]> = { image: [], video: [], audio: [] };
  const fetchClient = new FetchClient({ timeoutMs: 5000, maxResponseBytes: 10_000_000 });
  const tool = createMediaTool({
    workspaceRoot: workspace,
    clients: new Map<MediaModality, InferenceClient>([
      ["image", mockClient(seen.image)],
      ["video", mockClient(seen.video)],
      ["audio", mockClient(seen.audio)],
    ]),
    defaultPrompts: new Map(),
    modelHasVision: true,
    maxFetchBytes: 10_000_000,
    fetchClient,
  });
  return {
    workspace,
    seen,
    tool,
    cleanup: async () => {
      fetchClient.stop();
      await rm(workspace, { recursive: true, force: true });
    },
  };
}

test("media types workspace files by their bytes: odd, wrong or missing extensions", async () => {
  const { workspace, seen, tool, cleanup } = await setup();
  try {
    const jpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#f80" } }).jpeg().toBuffer();
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(16)]);
    await writeFile(path.join(workspace, "photo.jpg:orig"), jpeg);
    await writeFile(path.join(workspace, "noext"), jpeg);
    await writeFile(path.join(workspace, "clip.jpg"), mp4);
    const result = await tool.execute("t1", { media_items: ["photo.jpg:orig", "noext", "clip.jpg"] });
    const text = (result.content[0] as { text: string }).text;
    assert.doesNotMatch(text, /Error/, text);
    assert.deepEqual(seen.image.map((r) => r.mimeType), ["image/jpeg", "image/jpeg"]);
    assert.deepEqual(seen.video.map((r) => r.mimeType), ["video/mp4"]);
  } finally {
    await cleanup();
  }
});

test("media reports a non-media workspace file clearly", async () => {
  const { workspace, tool, cleanup } = await setup();
  try {
    await writeFile(path.join(workspace, "notes.png"), "just text");
    const result = await tool.execute("t1", { media: "notes.png" });
    assert.match((result.content[0] as { text: string }).text, /not an image, video or audio file/);
  } finally {
    await cleanup();
  }
});

test("media fetches an extensionless URL served as octet-stream and refuses a web page early", async () => {
  const { seen, tool, cleanup } = await setup();
  const original = globalThis.fetch;
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#08f" } }).png().toBuffer();
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.includes("/page")) {
      return new Response("<!DOCTYPE html><html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response(new Uint8Array(png), { status: 200, headers: { "content-type": "application/octet-stream" } });
  }) as typeof globalThis.fetch;
  try {
    const ok = await tool.execute("t1", { media: "https://93.184.216.34/media/xyz?format=png" });
    assert.doesNotMatch((ok.content[0] as { text: string }).text, /Error/);
    assert.equal(seen.image[0]?.mimeType, "image/png");
    const page = await tool.execute("t2", { media: "https://93.184.216.34/page.jpg" });
    assert.match((page.content[0] as { text: string }).text, /returned an HTML page \(text\/html\), not media/);
  } finally {
    globalThis.fetch = original;
    await cleanup();
  }
});
