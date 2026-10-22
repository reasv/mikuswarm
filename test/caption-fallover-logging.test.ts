/**
 * Caption fallovers are visible (ARCHITECTURE.md §7a "Caption worker pool", §8a):
 * a failed or abandoned member attempt that falls over logs
 * `llm_request_attempt_failed` (with the member tried next) and the member that
 * finally served logs `llm_request_fallover_served`; an attempt the client
 * abandons on its own timeout logs `caption_attempt_abandoned` and is billed as an
 * estimated `caption` ledger row. The happy path logs nothing new.
 */

import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  InferenceClient,
  abandonedAttemptUsageEvent,
  estimateAbandonedCaptionInput,
  ABANDONED_IMAGE_TOKENS,
  type AbandonedCaptionAttempt,
} from "../src/captioning/inference-client.js";
import { runFetchWithFallback, type ModelChainEntry } from "../src/agent/model-fallback.js";
import type { Logger } from "../src/observability/logger.js";
import { Storage } from "../src/storage/index.js";

interface Line {
  level: string;
  message: string;
  fields: Record<string, unknown>;
}

function captureLogger(lines: Line[]): Logger {
  const at = (level: string) => (message: string, fields: Record<string, unknown> = {}) => {
    lines.push({ level, message, fields });
  };
  const logger: Logger = {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    child: () => logger,
  };
  return logger;
}

type Behaviour = { kind: "ok"; caption: string } | { kind: "status"; status: number } | { kind: "hang" };

async function server(behaviour: Behaviour): Promise<{ url: string; hits: () => number; close: () => Promise<void> }> {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    req.on("data", () => {});
    req.on("end", () => {
      if (behaviour.kind === "hang") return; // never answers
      res.setHeader("content-type", "application/json");
      if (behaviour.kind === "status") {
        res.statusCode = behaviour.status;
        res.end(JSON.stringify({ error: "upstream unavailable" }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ model: "wire-ok", choices: [{ message: { content: behaviour.caption } }], usage: null }));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const address = srv.address();
  if (!address || typeof address === "string") throw new Error("no address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    hits: () => hits,
    close: () =>
      new Promise<void>((resolve, reject) => {
        srv.closeAllConnections();
        srv.close((e) => (e ? reject(e) : resolve()));
      }),
  };
}

function member(logicalId: string, url: string, cost?: { input: number; output: number }): ModelChainEntry {
  return {
    logicalId,
    config: {
      id: `wire-${logicalId}`,
      endpoint: url,
      api_key: "k",
      input_modalities: ["text", "image"],
      max_tokens: 256,
      context_window: 128_000,
      ...(cost ? { cost: { input: cost.input, output: cost.output, cache_read: 0, cache_write: 0 } } : {}),
    } as never,
  };
}

async function withImage(run: (file: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "caption-fallover-"));
  const file = path.join(dir, "img.png");
  await writeFile(file, "bytes");
  try {
    await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a 5xx head that falls over logs the failed attempt and the member that served", async () => {
  await withImage(async (filePath) => {
    const head = await server({ kind: "status", status: 503 });
    const fb = await server({ kind: "ok", caption: "from-fallback" });
    const lines: Line[] = [];
    const abandoned: AbandonedCaptionAttempt[] = [];
    try {
      const client = new InferenceClient({
        modality: "image",
        chain: [member("head", head.url), member("fb", fb.url)],
        prompt: "describe",
        maxChars: 100,
        maxTokens: 256,
        logger: captureLogger(lines),
        onAbandonedAttempt: (a) => abandoned.push(a),
      });
      const result = await client.caption({ filePath, mimeType: "image/png", filename: "img.png", ref: "asset-1" });
      assert.equal(result.caption, "from-fallback");
      assert.equal(result.logicalModelId, "fb", "the served member is unchanged");

      const failed = lines.filter((l) => l.message === "llm_request_attempt_failed");
      assert.equal(failed.length, 1);
      assert.equal(failed[0]!.level, "warn");
      assert.deepEqual(
        { ...failed[0]!.fields, elapsedMs: typeof failed[0]!.fields.elapsedMs, errorMessage: typeof failed[0]!.fields.errorMessage },
        {
          consumer: "caption:image",
          ref: "asset-1",
          member: "head",
          model: "wire-head",
          class: "environmental",
          status: 503,
          abandoned: false,
          attempt: 1,
          elapsedMs: "number",
          errorMessage: "string",
          next: "fb",
        },
      );
      const served = lines.filter((l) => l.message === "llm_request_fallover_served");
      assert.equal(served.length, 1);
      assert.equal(served[0]!.fields.member, "fb");
      assert.equal(served[0]!.fields.consumer, "caption:image");
      assert.equal(served[0]!.fields.ref, "asset-1");
      assert.deepEqual(served[0]!.fields.failed, ["head"]);
      assert.equal(lines.some((l) => l.message === "caption_attempt_abandoned"), false, "a 5xx is not an abandoned call");
      assert.equal(abandoned.length, 0);
    } finally {
      await head.close();
      await fb.close();
    }
  });
});

test("an attempt abandoned at the client timeout is logged and billed as an estimate", async () => {
  await withImage(async (filePath) => {
    const head = await server({ kind: "hang" });
    const fb = await server({ kind: "ok", caption: "from-fallback" });
    const lines: Line[] = [];
    const abandoned: AbandonedCaptionAttempt[] = [];
    try {
      const client = new InferenceClient({
        modality: "image",
        chain: [member("head", head.url, { input: 1, output: 4 }), member("fb", fb.url)],
        prompt: "describe",
        maxChars: 100,
        maxTokens: 256,
        timeoutMs: 150,
        logger: captureLogger(lines),
        onAbandonedAttempt: (a) => abandoned.push(a),
      });
      const result = await client.caption({
        filePath,
        mimeType: "image/png",
        filename: "img.png",
        ref: "asset-2",
        timelineKey: "irc:acct:room:#x",
      });
      assert.equal(result.caption, "from-fallback");
      assert.equal(result.logicalModelId, "fb");
      assert.equal(head.hits(), 1, "the abandoned request reached the head");

      const gaveUp = lines.find((l) => l.message === "caption_attempt_abandoned");
      assert.ok(gaveUp, "caption_attempt_abandoned logged");
      assert.equal(gaveUp.level, "warn");
      assert.equal(gaveUp.fields.member, "head");
      assert.equal(gaveUp.fields.cause, "timeout");
      assert.equal(gaveUp.fields.estimated, true);
      assert.equal(gaveUp.fields.ref, "asset-2");

      const failed = lines.find((l) => l.message === "llm_request_attempt_failed");
      assert.equal(failed?.fields.abandoned, true);
      assert.equal(failed?.fields.next, "fb");

      assert.equal(abandoned.length, 1);
      const a = abandoned[0]!;
      assert.equal(a.logicalModelId, "head");
      assert.equal(a.model, "wire-head");
      assert.equal(a.cause, "timeout");
      assert.equal(a.usage.output, 0);
      assert.ok(a.usage.input >= ABANDONED_IMAGE_TOKENS, "input estimated from the request (flat image + prompt)");
      assert.equal(a.cost, a.usage.input / 1e6, "priced at the abandoned member's own input rate");

      // The ledger row it becomes: class caption, the member's logical id, estimated.
      const storage = await Storage.open({ databasePath: ":memory:" });
      try {
        await storage.insertUsageEvent(abandonedAttemptUsageEvent(a));
        const rows = storage.read((db) =>
          db.prepare("select class, model_id, logical_model_id, timeline_key, input_tokens, output_tokens, cost_usd, ref, estimated from usage_events").all(),
        ) as Array<Record<string, unknown>>;
        assert.deepEqual(rows, [
          {
            class: "caption",
            model_id: "wire-head",
            logical_model_id: "head",
            timeline_key: "irc:acct:room:#x",
            input_tokens: a.usage.input,
            output_tokens: 0,
            cost_usd: a.cost,
            ref: "asset-2",
            estimated: 1,
          },
        ]);
      } finally {
        storage.close();
      }
    } finally {
      await head.close();
      await fb.close();
    }
  });
});

test("the happy path logs nothing", async () => {
  await withImage(async (filePath) => {
    const head = await server({ kind: "ok", caption: "fine" });
    const fb = await server({ kind: "ok", caption: "unused" });
    const lines: Line[] = [];
    try {
      const client = new InferenceClient({
        modality: "image",
        chain: [member("head", head.url), member("fb", fb.url)],
        prompt: "describe",
        maxChars: 100,
        maxTokens: 256,
        timeoutMs: 5_000,
        logger: captureLogger(lines),
        onAbandonedAttempt: () => assert.fail("nothing is abandoned"),
      });
      const result = await client.caption({ filePath, mimeType: "image/png", filename: "img.png", ref: "asset-3" });
      assert.equal(result.caption, "fine");
      assert.equal(result.logicalModelId, "head");
      assert.deepEqual(lines, []);
      assert.equal(fb.hits(), 0);
    } finally {
      await head.close();
      await fb.close();
    }
  });
});

test("runFetchWithFallback: the last member's failure logs next=null and nothing is served", async () => {
  const lines: Line[] = [];
  await assert.rejects(
    runFetchWithFallback(
      [member("a", "http://a"), member("b", "http://b")],
      { consumer: "embedding", priority: "background", logger: captureLogger(lines) },
      async (m) => ({ ok: false, kind: "environmental", status: 502, error: new Error(`${m.logicalId} down`) }),
    ),
    /b down/,
  );
  const failed = lines.filter((l) => l.message === "llm_request_attempt_failed").map((l) => [l.fields.member, l.fields.next]);
  assert.deepEqual(failed, [["a", "b"], ["b", null]]);
  assert.equal(lines.some((l) => l.message === "llm_request_fallover_served"), false);
});

test("estimateAbandonedCaptionInput charges media by modality", () => {
  assert.ok(estimateAbandonedCaptionInput("image", "describe", undefined) > ABANDONED_IMAGE_TOKENS);
  const audio = estimateAbandonedCaptionInput("audio", "", { processedRange: [0, 10] });
  const video = estimateAbandonedCaptionInput("video", "", { processedRange: [5, 15] });
  assert.equal(audio, 320);
  assert.equal(video, 3000);
});
