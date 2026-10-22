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
import type { FxTwitterClient } from "../src/fxtwitter/client.js";
import { resolveFxTwitterConfig, type FxApiTweet } from "../src/fxtwitter/types.js";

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
  const served: Record<string, number[]> = {};
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const route = routes[url];
    if (!route) return new Response("missing", { status: 404 });
    const bytes = Buffer.isBuffer(route.body) ? route.body : Buffer.from(route.body);
    const slot = (served[url] ??= []).push(0) - 1;
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        const chunk = bytes.subarray(offset, offset + 1024);
        offset += chunk.length;
        served[url]![slot] += chunk.length;
        controller.enqueue(new Uint8Array(chunk));
      },
    });
    const headers = new Headers();
    if (route.contentType) headers.set("content-type", route.contentType);
    return new Response(body, { status: route.status ?? 200, headers });
  }) as typeof globalThis.fetch;
  return { served, restore: () => void (globalThis.fetch = original) };
}

async function runWorker(
  body: string,
  opts: { tweets?: Record<string, FxApiTweet> } = {},
): Promise<{ result: EnrichmentResult; workspaceRoot: string }> {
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
    const fxClient = {
      fetchStatus: async (statusId: string) => {
        const tweet = opts.tweets?.[statusId];
        if (!tweet) throw new Error(`no tweet fixture for ${statusId}`);
        return tweet;
      },
    } as unknown as FxTwitterClient;
    const worker = new EnrichmentWorker({
      storage,
      capabilities,
      fetchClient,
      workspaceRoot,
      maxPreviewsPerMessage: 3,
      fxtwitter: { client: fxClient, config: resolveFxTwitterConfig() },
      logger,
    });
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
    const pageReads = stub.served[pageUrl] ?? [];
    assert.ok(pageReads.length > 0 && Math.max(...pageReads) < bigPage.length, `no request read the whole page: ${pageReads}`);
    // The page itself is previewed by the direct scraper (title fallback), the
    // >128 KB body truncated rather than failing.
    const preview = run.result.linkPreviews.find((lp) => lp.url === pageUrl);
    assert.equal(preview?.title, "Gallery");
  } finally {
    stub.restore();
    if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("an extensionless image URL on an unknown host becomes linked media via the direct scraper", async () => {
  const jpeg = await sharp({ create: { width: 5, height: 5, channels: 3, background: "#f0f" } }).jpeg().toBuffer();
  const url = `https://${IP}/i/AbC123`;
  const stub = stubFetch({ [url]: { contentType: "image/jpeg", body: Buffer.concat([jpeg, Buffer.alloc(50_000)]) } });
  let workspaceRoot: string | undefined;
  try {
    const run = await runWorker(`what is this ${url}`);
    workspaceRoot = run.workspaceRoot;
    assert.equal(run.result.linkPreviews.length, 0, "media is not a page preview");
    const linked = run.result.mediaAssets.filter((a) => a.role === "linked_media");
    assert.equal(linked.length, 1);
    assert.equal(linked[0]!.mime_type, "image/jpeg");
    assert.equal(linked[0]!.media_type, "image");
    assert.equal(linked[0]!.caption_status, "pending");
    assert.match(linked[0]!.local_path ?? "", /\.jpg$/);
    const reads = stub.served[url] ?? [];
    assert.equal(reads.length, 2, "one scrape probe, one download");
    assert.ok(Math.min(...reads) <= 8192, `the scrape probe stopped after the head: ${reads}`);
  } finally {
    stub.restore();
    if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("direct scraper: og: tags from a page larger than the read cap; <title>/meta description fallback", async () => {
  const big = `https://${IP}/big`;
  const plain = `https://${IP}/plain`;
  const stub = stubFetch({
    [big]: {
      contentType: "text/html; charset=utf-8",
      body:
        '<!DOCTYPE html><html><head><meta property="og:title" content="Repo &amp; Things">' +
        '<meta property="og:description" content="It&#39;s a repo"></head><body>' + "y".repeat(300_000) + "</body></html>",
    },
    [plain]: {
      contentType: "text/html",
      body: '<html><head><title>\n  Plain   Page </title><meta name="description" content="Just &#x201C;text&#x201D;"></head></html>',
    },
  });
  let workspaceRoot: string | undefined;
  try {
    const run = await runWorker(`${big} and ${plain}`);
    workspaceRoot = run.workspaceRoot;
    const byUrl = new Map(run.result.linkPreviews.map((lp) => [lp.url, lp]));
    assert.equal(byUrl.get(big)?.title, "Repo & Things");
    assert.equal(byUrl.get(big)?.description, "It's a repo");
    assert.equal(byUrl.get(big)?.source_kind, "direct_scrape");
    assert.equal(byUrl.get(plain)?.title, "Plain Page");
    assert.equal(byUrl.get(plain)?.description, "Just \u201Ctext\u201D");
    assert.ok(Math.max(...(stub.served[big] ?? [])) <= 140_000, `only the head of the big page was read: ${stub.served[big]}`);
  } finally {
    stub.restore();
    if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("IRC: an X status link gets the FxTwitter preview and its photo is queued for captioning", async () => {
  const jpeg = await sharp({ create: { width: 7, height: 7, channels: 3, background: "#09f" } }).jpeg().toBuffer();
  const photo = "https://pbs.twimg.com/media/PhotoId?format=jpg&name=orig";
  const stub = stubFetch({ [photo]: { contentType: "image/jpeg", body: jpeg } });
  let workspaceRoot: string | undefined;
  try {
    const run = await runWorker("teto: https://x.com/someone/status/1234567890 what is this", {
      tweets: {
        "1234567890": {
          id: "1234567890",
          url: "https://x.com/someone/status/1234567890",
          text: "look",
          author: { name: "Some One", screen_name: "someone" },
          media: { photos: [{ url: photo }] },
        } as FxApiTweet,
      },
    });
    workspaceRoot = run.workspaceRoot;
    const fx = run.result.linkPreviews.filter((lp) => lp.source_kind === "fx_twitter");
    assert.equal(fx.length, 1);
    assert.equal(fx[0]!.url, "https://x.com/someone/status/1234567890");
    const media = run.result.mediaAssets.filter((a) => a.role === "preview_media");
    assert.equal(media.length, 1);
    assert.equal(media[0]!.download_status, "complete");
    assert.equal(media[0]!.caption_status, "pending");
    assert.equal(run.result.mediaAssets.filter((a) => a.role === "linked_media").length, 0, "the X link is not also linked media");
  } finally {
    stub.restore();
    if (workspaceRoot) await rm(workspaceRoot, { recursive: true, force: true });
  }
});
