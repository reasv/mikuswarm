/**
 * read_image accepts an http(s) URL and decides "is this an image" from the
 * response bytes (then Content-Type), never from the URL's path. CDN image URLs
 * often have no extension (`/media/<id>?format=jpg&name=orig`).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

import { FetchClient } from "../src/enrichment/fetch-client.js";
import { buildInferenceImageOptions } from "../src/media/index.js";
import { createReadImageTool } from "../src/tools/read-image.js";

const PUBLIC_IP = "93.184.216.34";

function stubFetch(respond: (url: string) => { status?: number; body: Buffer; contentType?: string }) {
  const original = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    requested.push(url);
    const r = respond(url);
    const headers = new Headers();
    if (r.contentType) headers.set("content-type", r.contentType);
    return new Response(new Uint8Array(r.body), { status: r.status ?? 200, headers });
  }) as typeof globalThis.fetch;
  return { requested, restore: () => void (globalThis.fetch = original) };
}

async function withTool(run: (tool: ReturnType<typeof createReadImageTool>) => Promise<void>): Promise<void> {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "miku-read-image-url-"));
  const fetchClient = new FetchClient({ timeoutMs: 5000, maxResponseBytes: 10 * 1024 * 1024 });
  try {
    await run(
      createReadImageTool({
        workspaceRoot: workspace,
        maxImageBytes: 3_932_160,
        inferenceImageOptions: buildInferenceImageOptions(undefined),
        fetchClient,
      }),
    );
  } finally {
    fetchClient.stop();
    await rm(workspace, { recursive: true, force: true });
  }
}

test("read_image fetches an extensionless image URL and types it by its bytes", async () => {
  const jpeg = await sharp({ create: { width: 16, height: 9, channels: 3, background: "#123456" } }).jpeg().toBuffer();
  // Served with a generic Content-Type, as some CDNs do.
  const stub = stubFetch(() => ({ body: jpeg, contentType: "application/octet-stream" }));
  try {
    await withTool(async (tool) => {
      const url = `https://${PUBLIC_IP}/media/AbCdEf123?format=jpg&name=orig`;
      const result = await tool.execute("t1", { path: url });
      const img = result.content[1] as { type: "image"; data: string; mimeType: string };
      assert.equal(img.mimeType, "image/jpeg");
      assert.equal(img.data, jpeg.toString("base64"));
      assert.equal((result.details as { path: string }).path, url);
    });
  } finally {
    stub.restore();
  }
});

test("read_image trusts the bytes over a misleading .png URL and Content-Type", async () => {
  const webp = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#abcdef" } }).webp().toBuffer();
  const stub = stubFetch(() => ({ body: webp, contentType: "image/png" }));
  try {
    await withTool(async (tool) => {
      const result = await tool.execute("t1", { path: `https://${PUBLIC_IP}/pic.png` });
      assert.equal((result.content[1] as { mimeType: string }).mimeType, "image/webp");
    });
  } finally {
    stub.restore();
  }
});

test("read_image refuses a URL that returns a web page, with an actionable error", async () => {
  const stub = stubFetch(() => ({ body: Buffer.from("<!DOCTYPE html><html><head><title>x</title></head></html>"), contentType: "text/html; charset=utf-8" }));
  try {
    await withTool(async (tool) => {
      await assert.rejects(
        () => tool.execute("t1", { path: `https://${PUBLIC_IP}/photo.jpg` }),
        /The URL returned an HTML page \(text\/html\), not an image: .*pass the image's own URL/,
      );
    });
  } finally {
    stub.restore();
  }
});

test("read_image reports an HTTP error status for a URL", async () => {
  const stub = stubFetch(() => ({ status: 404, body: Buffer.from("not found"), contentType: "text/plain" }));
  try {
    await withTool(async (tool) => {
      await assert.rejects(() => tool.execute("t1", { path: `https://${PUBLIC_IP}/gone` }), /Failed to fetch image .*: HTTP 404/);
    });
  } finally {
    stub.restore();
  }
});

test("read_image without a fetch client says URLs are not supported here", async () => {
  const tool = createReadImageTool({ workspaceRoot: os.tmpdir(), maxImageBytes: 1000, inferenceImageOptions: buildInferenceImageOptions(undefined) });
  assert.doesNotMatch(tool.description, /http\(s\) image URL/);
  await assert.rejects(() => tool.execute("t1", { path: "https://example.com/a.png" }), /workspace files only here/);
});
