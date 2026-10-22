/**
 * Enrichment on providers without a provider link-preview capability (IRC, and
 * Discord beyond its embeds): linked media is decided by the response CONTENT,
 * not the URL's extension, and the direct og:-tag scraper handles real pages.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";

import { EnrichmentWorker, FetchClient, type EnrichmentLogger } from "../src/enrichment/index.js";
import { extractLinkedMediaUrls } from "../src/enrichment/linked-media.js";
import type { EnrichmentCapabilities, EnrichmentResult } from "../src/enrichment/types.js";
import type { Storage } from "../src/storage/index.js";
import type { CanonicalChatEvent } from "../src/types.js";

const IP = "93.184.216.34";
const TK = "irc:teto:room:#chan";

function ircEvent(body: string): CanonicalChatEvent {
  return {
    id: "irc:teto:evt1",
    externalId: "evt1",
    timelineKey: TK,
    provider: "irc",
    role: "user",
    sender: { id: "libera.chat/alice", displayName: "alice" },
    body,
    timestamp: 1_700_000_000_000,
    receivedAt: 1_700_000_000_000,
  };
}

type Route = { status?: number; contentType?: string; body: Buffer | string };

/** Stub global fetch; also records how many body bytes each URL actually served. */
function stubFetch(routes: Record<string, Route>) {
  const original = globalThis.fetch;
  const served: Record<string, number> = {};
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const route = routes[url];
    if (!route) return new Response("missing", { status: 404 });
    const bytes = Buffer.isBuffer(route.body) ? route.body : Buffer.from(route.body);
    served[url] = 0;
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        const chunk = bytes.subarray(offset, offset + 1024);
        offset += chunk.length;
        served[url] += chunk.length;
        controller.enqueue(new Uint8Array(chunk));
      },
    });
    const headers = new Headers();
    if (route.contentType) headers.set("content-type", route.contentType);
    return new Response(body, { status: route.status ?? 200, headers });
  }) as typeof globalThis.fetch;
  return { served, restore: () => void (globalThis.fetch = original) };
}

async function runWorker(body: string): Promise<{ result: EnrichmentResult; workspaceRoot: string }> {
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "enrich-direct-"));
  const persisted: EnrichmentResult[] = [];
  const logger: EnrichmentLogger = { info: () => {}, warn: () => {}, error: () => {} };
  const storage = {
    persistEnrichmentResults: async (_id: string, result: EnrichmentResult) => void persisted.push(result),
    isBackfetchEvent: () => false,
    getEditedBody: () => undefined,
    getIngestLinkPreviewUrls: () => [],
  } as unknown as Storage;
  // IRC-like: no resolveLinkPreviews, no messageSummary.
  const capabilities = {
    downloadMedia: async () => {
      throw new Error("not under test");
    },
    memberInfo: async () => ({}),
  } as unknown as EnrichmentCapabilities;
  const fetchClient = new FetchClient({ timeoutMs: 5000, maxResponseBytes: 10 * 1024 * 1024 });
  try {
    const worker = new EnrichmentWorker({ storage, capabilities, fetchClient, workspaceRoot, maxPreviewsPerMessage: 3, logger });
    await worker.process(ircEvent(body));
  } finally {
    fetchClient.stop();
  }
  assert.equal(persisted.length, 1);
  return { result: persisted[0]!, workspaceRoot };
}

test("extractLinkedMediaUrls: extension (with :orig suffix), format= hint, or known image host", () => {
  const body = [
    `https://${IP}/a/photo.jpg:orig`,
    `https://${IP}/media/abc?format=png&name=small`,
    "https://pbs.twimg.com/media/XYZ",
    `https://${IP}/watch?v=1`,
    `https://${IP}/page`,
  ].join(" ");
  assert.deepEqual(extractLinkedMediaUrls(body), [
    `https://${IP}/a/photo.jpg:orig`,
    `https://${IP}/media/abc?format=png&name=small`,
    "https://pbs.twimg.com/media/XYZ",
  ]);
});

test("linked media is typed by its bytes; an HTML page behind an image URL yields no asset and is not fully downloaded", async () => {
  const png = await sharp({ create: { width: 6, height: 6, channels: 3, background: "#0f0" } }).png().toBuffer();
  const imgUrl = `https://${IP}/media/abc?format=jpg&name=orig`; // says jpg, serves PNG as octet-stream
  const pageUrl = `https://${IP}/gallery/photo.jpg`;
  const bigPage = "<!DOCTYPE html><html><head><title>Gallery</title></head><body>" + "x".repeat(200_000) + "</body></html>";
  const stub = stubFetch({
    [imgUrl]: { contentType: "application/octet-stream", body: png },
    [pageUrl]: { contentType: "text/html; charset=utf-8", body: bigPage },
  });
  let workspaceRoot: string | undefined;
  try {
    const run = await runWorker(`look ${imgUrl} and ${pageUrl}`);
    workspaceRoot = run.workspaceRoot;
    const linked = run.result.mediaAssets.filter((a) => a.role === "linked_media");
    assert.equal(linked.length, 1, `only the real image becomes linked media: ${JSON.stringify(linked)}`);
    const asset = linked[0]!;
    assert.equal(asset.download_status, "complete");
    assert.equal(asset.media_type, "image");
    assert.equal(asset.mime_type, "image/png");
    assert.equal(asset.caption_status, "pending");
    assert.match(asset.local_path ?? "", /\.png$/, "named after the sniffed type");
    assert.deepEqual(await readFile(path.join(workspaceRoot, asset.local_path!)), png);
    assert.ok((stub.served[pageUrl] ?? 0) < 60_000, `the page was abandoned early (served ${stub.served[pageUrl]} bytes)`);
  } finally {
    stub.restore();
    if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true });
  }
});
