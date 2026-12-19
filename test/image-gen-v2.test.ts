import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import {
  createOpenRouterImageTool,
  createNovelAiImageTool,
  createComfyUiImageTool,
  ComfyFairQueue,
  ComfyFairQueuePool,
  createImageTagsTool,
  BooruTagIndex,
  assembleAnimaPrompt,
  escapeComfyParens,
  formatTagForModel,
  stripScoreTagsFromText,
  extractFirstImageFromZip,
  computeHiresSeed,
  roundToMultiple32,
  stripNegativeTags,
  substituteComfyWorkflow,
  workflowAcceptsImages,
  compileMossLayoutPrompt,
  prepareImageGenRegistry,
} from "../src/tools/image-gen/index.js";
import {
  ImageGenUserLimitEngine,
  normalizeImageGenUserLimits,
  type ImageToolCatalogEntry,
} from "../src/budget/image-gen-user-limits.js";
import { createLoadSkillTool } from "../src/tools/load-skill.js";
import { DynamicToolRegistry } from "../src/agent/dynamic-tools.js";
import { setEgressGuardEnabled } from "../src/tools/ssrf.js";
import { validateDecisionsConfig } from "../src/decisions/config.js";
import type { ModelChainEntry } from "../src/agent/model-fallback.js";
import type { FetchClient } from "../src/enrichment/fetch-client.js";
import type { ImageProcessingOptions } from "../src/media/index.js";
import type { AppConfig } from "../src/config/index.js";
import type { UsageCostFilter } from "../src/storage/database.js";

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZcAAAAASUVORK5CYII=",
  "base64",
);

const DEFAULT_INFERENCE_OPTS: ImageProcessingOptions = {
  maxWidth: 1024,
  maxHeight: 1024,
  quality: 80,
};

function makeStubFetchClient(): FetchClient {
  return {
    fetch: async () => {
      throw new Error("stub fetchClient.fetch should not be called");
    },
  } as unknown as FetchClient;
}

function makeChain(overrides: Partial<ModelChainEntry["config"]> & { logicalId?: string }): ModelChainEntry[] {
  return [
    {
      logicalId: overrides.logicalId ?? "test_model",
      config: {
        id: overrides.id ?? "test/model",
        provider: overrides.provider ?? "openrouter",
        api: overrides.api ?? "openrouter-images",
        endpoint: overrides.endpoint ?? "http://127.0.0.1:1",
        api_key: overrides.api_key ?? "test-key",
        input_modalities: ["text", "image"],
        max_tokens: 4096,
        context_window: 4096,
        cost: overrides.cost ?? { input: 0, output: 0, cache_read: 0, cache_write: 0, per_image: 0.03 },
      },
    },
  ];
}

/** Build a valid minimal ZIP archive (Stored method 0 or Deflate method 8) with a Central Directory. */
function makeZip(filename: string, payload: Buffer, method: 0 | 8): Buffer {
  const nameBuf = Buffer.from(filename, "utf8");
  const compressed = method === 8 ? deflateRawSync(payload) : payload;
  const local = Buffer.alloc(30 + nameBuf.byteLength);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(compressed.byteLength, 18);
  local.writeUInt32LE(payload.byteLength, 22);
  local.writeUInt16LE(nameBuf.byteLength, 26);
  nameBuf.copy(local, 30);

  const cdOffset = local.byteLength + compressed.byteLength;
  const cd = Buffer.alloc(46 + nameBuf.byteLength);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(method, 10);
  cd.writeUInt32LE(compressed.byteLength, 20);
  cd.writeUInt32LE(payload.byteLength, 24);
  cd.writeUInt16LE(nameBuf.byteLength, 28);
  cd.writeUInt32LE(0, 42);
  nameBuf.copy(cd, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.byteLength, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([local, compressed, cd, eocd]);
}

async function startServer(
  handler: (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => handler(req, Buffer.concat(chunks), res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("IMAGE-GEN-V2: ZIP extractor", () => {
  it("extracts stored (method 0) and deflated (method 8) PNG entries", () => {
    const z0 = makeZip("image_0.png", TINY_PNG, 0);
    const r0 = extractFirstImageFromZip(z0);
    assert.equal(r0.filename, "image_0.png");
    assert.deepEqual(r0.buffer, TINY_PNG);

    const z8 = makeZip("out.png", TINY_PNG, 8);
    const r8 = extractFirstImageFromZip(z8);
    assert.equal(r8.filename, "out.png");
    assert.deepEqual(r8.buffer, TINY_PNG);
  });

  it("rejects entries exceeding maxBytes", () => {
    const z = makeZip("huge.png", TINY_PNG, 0);
    assert.throws(() => extractFirstImageFromZip(z, 10), /exceeds safety limit/);
  });
});

describe("IMAGE-GEN-V2: OpenRouter /images & chat backends", () => {
  let ws: string;
  beforeEach(async () => {
    setEgressGuardEnabled(false);
    ws = await fs.mkdtemp(path.join(os.tmpdir(), "miku-imggen-or-"));
  });
  afterEach(async () => {
    await fs.rm(ws, { recursive: true, force: true });
  });

  it("posts to /images with input_references, saves image, and records provider usage.cost", async () => {
    await fs.writeFile(path.join(ws, "src.png"), TINY_PNG);
    let capturedPath = "";
    let capturedBody: Record<string, unknown> = {};
    const srv = await startServer((req, body, res) => {
      capturedPath = req.url ?? "";
      capturedBody = JSON.parse(body.toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ b64_json: TINY_PNG.toString("base64"), media_type: "image/png" }],
          usage: { cost: 0.024, output_tokens: 15000 },
        }),
      );
    });

    try {
      const recorded: Array<{ toolName: string; cost: number; images: number }> = [];
      const tool = createOpenRouterImageTool(
        {
          workspaceRoot: ws,
          fetchClient: makeStubFetchClient(),
          downloadSizeLimit: 10 * 1024 * 1024,
          inlineImageMaxBytes: 1024 * 1024,
          inferenceImageOptions: DEFAULT_INFERENCE_OPTS,
          recordToolUsage: (r) => recorded.push({ toolName: r.toolName, cost: r.cost, images: r.usage.images ?? 0 }),
        },
        {
          toolName: "image_edit",
          chains: { default: makeChain({ id: "tencent/hy-image-v3.5-preview", endpoint: `${srv.url}/v1` }) },
          defaultAlias: "default",
        },
      );

      const res = await tool.execute("tc-1", {
        prompt: "Make the sky purple; keep the apple identical.",
        images: ["src.png"],
        aspect_ratio: "16:9",
        image_size: "2K",
        filename: "edited",
      });
      assert.equal(capturedPath, "/v1/images");
      assert.equal(capturedBody.model, "tencent/hy-image-v3.5-preview");
      assert.equal(capturedBody.aspect_ratio, "16:9");
      assert.equal(capturedBody.resolution, "2K");
      assert.ok(Array.isArray(capturedBody.input_references) && capturedBody.input_references.length === 1);
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0]!.toolName, "image_edit");
      assert.equal(recorded[0]!.cost, 0.024);
      assert.equal(recorded[0]!.images, 1);
      const savedPath = path.join(ws, "generated-images", "edited.png");
      assert.deepEqual(await fs.readFile(savedPath), TINY_PNG);
      assert.equal(res.content.some((c) => c.type === "image"), true);
    } finally {
      await srv.close();
    }
  });
});

describe("IMAGE-GEN-V2: NovelAI backend", () => {
  let ws: string;
  beforeEach(async () => {
    setEgressGuardEnabled(false);
    ws = await fs.mkdtemp(path.join(os.tmpdir(), "miku-imggen-nai-"));
  });
  afterEach(async () => {
    await fs.rm(ws, { recursive: true, force: true });
  });

  it("sends v4_prompt with characters + coords and unpacks ZIP response", async () => {
    let capturedBody: Record<string, unknown> = {};
    let capturedAuth = "";
    const srv = await startServer((req, body, res) => {
      capturedAuth = String(req.headers.authorization ?? "");
      capturedBody = JSON.parse(body.toString("utf8"));
      res.writeHead(200, { "content-type": "application/x-zip-compressed" });
      res.end(makeZip("image_0.png", TINY_PNG, 8));
    });

    try {
      const tool = createNovelAiImageTool(
        {
          workspaceRoot: ws,
          fetchClient: makeStubFetchClient(),
          downloadSizeLimit: 10 * 1024 * 1024,
          inlineImageMaxBytes: 1024 * 1024,
          inferenceImageOptions: DEFAULT_INFERENCE_OPTS,
        },
        {
          toolName: "image_novelai",
          chains: {
            default: makeChain({
              id: "nai-diffusion-5",
              provider: "novelai",
              api: "novelai-image",
              endpoint: srv.url,
              api_key: "pst-secret",
            }),
          },
          defaultAlias: "default",
          paramsVersion: 4,
          defaultNegativePrompt: "lowres",
        },
      );

      const res = await tool.execute("tc-2", {
        prompt: "2girls, sunset rooftop, masterpiece",
        negative_prompt: "blurry",
        characters: [
          { prompt: "1girl, silver hair", x: 0.25, y: 0.5 },
          { prompt: "1girl, black hair", negative_prompt: "hat", x: 0.75, y: 0.5 },
        ],
        aspect_ratio: "landscape",
        seed: 42,
        filename: "nai-test",
      });

      assert.equal(capturedAuth, "Bearer pst-secret");
      assert.equal(capturedBody.model, "nai-diffusion-5");
      assert.equal(capturedBody.action, "generate");
      const params = capturedBody.parameters as Record<string, unknown>;
      assert.equal(params.params_version, 4);
      assert.equal(params.width, 1216);
      assert.equal(params.height, 832);
      assert.equal(params.seed, 42);
      assert.equal(params.negative_prompt, "lowres, blurry");
      const v4 = params.v4_prompt as { use_coords: boolean; caption: { char_captions: unknown[] } };
      assert.equal(v4.use_coords, true);
      assert.equal(v4.caption.char_captions.length, 2);
      assert.equal((res.details as { path: string }).path, "./generated-images/nai-test.png");
      assert.deepEqual(await fs.readFile(path.join(ws, "generated-images", "nai-test.png")), TINY_PNG);
    } finally {
      await srv.close();
    }
  });
});

describe("IMAGE-GEN-V2: ComfyUI backend", () => {
  let ws: string;
  beforeEach(async () => {
    setEgressGuardEnabled(false);
    ws = await fs.mkdtemp(path.join(os.tmpdir(), "miku-imggen-comfy-"));
  });
  afterEach(async () => {
    await fs.rm(ws, { recursive: true, force: true });
  });

  it("substitutes numeric & string placeholders and runs /prompt -> /history -> /view", async () => {
    const template = {
      "1": { class_type: "CLIPTextEncode", inputs: { text: "{{prompt}}" } },
      "2": { class_type: "CLIPTextEncode", inputs: { text: "{{negative_prompt}}" } },
      "3": { class_type: "EmptyLatentImage", inputs: { width: "{{width}}", height: "{{height}}", batch_size: 1 } },
      "4": { class_type: "KSampler", inputs: { seed: "{{seed}}", steps: 20 } },
    };
    assert.equal(workflowAcceptsImages(template), false);
    const sub = substituteComfyWorkflow(template, {
      prompt: "1girl, blue sky",
      negativePrompt: "lowres",
      width: 832,
      height: 1216,
      seed: 999,
    });
    assert.equal((sub["3"] as { inputs: { width: number } }).inputs.width, 832);
    assert.equal((sub["4"] as { inputs: { seed: number } }).inputs.seed, 999);

    let historyCalls = 0;
    const srv = await startServer((req, body, res) => {
      if (req.method === "POST" && req.url === "/prompt") {
        const parsed = JSON.parse(body.toString("utf8")) as { prompt: Record<string, { inputs: Record<string, unknown> }> };
        assert.equal(parsed.prompt["1"]!.inputs.text, "1girl, blue sky");
        assert.equal(parsed.prompt["3"]!.inputs.width, 832);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ prompt_id: "job-123" }));
        return;
      }
      if (req.method === "GET" && req.url === "/history/job-123") {
        historyCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        if (historyCalls === 1) {
          res.end(JSON.stringify({}));
        } else {
          res.end(
            JSON.stringify({
              "job-123": {
                status: { completed: true, status_str: "success" },
                outputs: {
                  "1": { images: [{ filename: "ComfyUI_temp_001.png", subfolder: "", type: "temp" }] },
                },
              },
            }),
          );
        }
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/view?")) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(TINY_PNG);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    try {
      const tool = createComfyUiImageTool(
        {
          workspaceRoot: ws,
          fetchClient: makeStubFetchClient(),
          downloadSizeLimit: 10 * 1024 * 1024,
          inlineImageMaxBytes: 1024 * 1024,
          inferenceImageOptions: DEFAULT_INFERENCE_OPTS,
        },
        {
          toolName: "image_anima",
          chains: {
            default: makeChain({
              id: "anima-aesthetic-v1.1",
              provider: "comfyui",
              api: "comfyui",
              endpoint: srv.url,
              api_key: "",
              cost: { input: 0, output: 0, cache_read: 0, cache_write: 0, per_image: 0 },
            }),
          },
          defaultAlias: "default",
          workflowTemplate: template,
          defaultNegativePrompt: "worst quality",
          pollIntervalMs: 200,
        },
      );

      const res = await tool.execute("tc-3", {
        prompt: "1girl, blue sky",
        aspect_ratio: "2:3",
        seed: 777,
        filename: "anima-out",
      });
      assert.equal(historyCalls, 2);
      assert.equal((res.details as { path: string }).path, "./generated-images/anima-out.png");
      assert.deepEqual(await fs.readFile(path.join(ws, "generated-images", "anima-out.png")), TINY_PNG);
    } finally {
      await srv.close();
    }
  });
});

describe("IMAGE-GEN-V2: Per-user imagen limits & live skill-load quota note", () => {
  it("enforces per-user max_images, allowed_tools tiering, and suggests available alternatives", () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0);
    const rows: Array<{ toolName: string; triggerSenderId: string; images: number; costUsd: number; ts: number }> = [];
    const sumFilter = (filter: UsageCostFilter, field: "images" | "costUsd") =>
      rows
        .filter((r) => {
          if (r.ts < filter.since) return false;
          if (filter.until !== undefined && r.ts >= filter.until) return false;
          if (filter.tools && !filter.tools.includes(r.toolName)) return false;
          if (filter.triggerSenderIds && !filter.triggerSenderIds.includes(r.triggerSenderId)) return false;
          return true;
        })
        .reduce((acc, r) => acc + r[field], 0);

    const { rules } = normalizeImageGenUserLimits([
      {
        user: ["@vip:example.org"],
        allowed_tools: ["image_edit", "image_anima", "image_novelai"],
        limits: [],
      },
      {
        user: "*",
        allowed_tools: ["image_edit", "image_anima", "image_novelai"],
        limits: [
          { tool: "image_novelai", max_images: 2, window: { type: "calendar", period: "day", tz: "UTC" } },
          { tool: "image_anima", max_images: 15, window: { type: "calendar", period: "day", tz: "UTC" } },
          { tool: "image_edit", max_images: 5, window: { type: "calendar", period: "day", tz: "UTC" } },
        ],
      },
    ]);

    const engine = new ImageGenUserLimitEngine({
      rules,
      sumUsageCost: (f) => sumFilter(f, "costUsd"),
      sumUsageImages: (f) => sumFilter(f, "images"),
      now: () => now,
    });

    const catalog: ImageToolCatalogEntry[] = [
      { toolName: "image_edit", logicalModelId: "hy_image_35", skill: "image-edit" },
      { toolName: "image_anima", logicalModelId: "anima_local", skill: "image-anima" },
      { toolName: "image_novelai", logicalModelId: "novelai_v5", skill: "image-novelai" },
    ];

    const bob = { userId: "@bob:example.org" };
    const vip = { userId: "@vip:example.org" };

    // Initial availability summary
    const avail0 = engine.formatAvailabilityForUser(bob, "matrix:miku:!room:example.org", catalog);
    assert.ok(avail0?.includes("image_novelai: 2/2 left"));
    assert.ok(avail0?.includes("image_anima: 15/15 left"));

    // Record 2 NovelAI generations for bob
    for (let i = 0; i < 2; i++) {
      rows.push({ toolName: "image_novelai", triggerSenderId: bob.userId, images: 1, costUsd: 0.03, ts: now });
      engine.record({ toolName: "image_novelai", triggerSenderId: bob.userId, images: 1, costUsd: 0.03, ts: now });
    }

    // Bob is now blocked on image_novelai, with image_anima and image_edit suggested as alternatives
    const checkBob = engine.checkTool(bob, "matrix:miku:!room:example.org", "image_novelai", "novelai_v5", catalog);
    assert.equal(checkBob.allowed, false);
    const msg = engine.formatBlockedMessage(bob, "matrix:miku:!room:example.org", checkBob);
    assert.ok(msg.includes("2/2 images"));
    assert.ok(msg.includes("image_anima"));
    assert.ok(msg.includes('load skill "image-anima"'));

    // VIP is unaffected
    const checkVip = engine.checkTool(vip, "matrix:miku:!room:example.org", "image_novelai", "novelai_v5", catalog);
    assert.equal(checkVip.allowed, true);
  });

  it("injects live quota note via load_skill without mutating cached system prompt", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "miku-skill-note-"));
    try {
      await fs.mkdir(path.join(ws, "skills", "image-anima"), { recursive: true });
      await fs.writeFile(
        path.join(ws, "skills", "image-anima", "SKILL.md"),
        "---\nname: image-anima\ndescription: Local anime\ntools:\n  - image_anima\n---\nPrompt guide body.\n",
      );
      const dummyTool = {
        name: "image_anima",
        label: "Anima",
        description: "Anima",
        parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
      };
      const reg = new DynamicToolRegistry([dummyTool as never], []);
      const loadSkill = createLoadSkillTool({
        workspaceRoot: ws,
        skills: {
          listed: [
            {
              name: "image-anima",
              description: "Local anime",
              path: "skills/image-anima/SKILL.md",
              tools: ["image_anima"],
            },
          ],
          inlined: [],
        },
        getRegistry: () => reg,
        sessionId: "sess-1",
        formatPostLoadNote: () => "Image tool quotas for this user: image_anima: 15/15 left.",
      });

      const res = await loadSkill.execute("tc-load", { name: "image-anima" });
      const text = res.content.find((c) => c.type === "text")?.text ?? "";
      assert.ok(text.includes("Prompt guide body."));
      assert.ok(text.includes("Image tool quotas for this user: image_anima: 15/15 left."));
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  });

  it("soft-disables auth-requiring image tools when api_key is empty, keeping keyless comfyui active", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "miku-prep-"));
    try {
      const wfPath = path.join(tmpDir, "anima.json");
      await fs.writeFile(wfPath, JSON.stringify({ "1": { class_type: "CLIPTextEncode", inputs: { text: "{{prompt}}" } } }));
      const cfg = {
        models: {
          default: { id: "m", provider: "openai", endpoint: "http://x", api_key: "k", input_modalities: ["text"], max_tokens: 1000, context_window: 4000 },
          nai: { id: "nai-diffusion-5", provider: "novelai", api: "novelai-image", endpoint: "https://image.novelai.net", api_key: "", input_modalities: ["text"], max_tokens: 1, context_window: 1 },
          anima: { id: "anima", provider: "comfyui", api: "comfyui", endpoint: "http://127.0.0.1:8188", api_key: "", input_modalities: ["text"], max_tokens: 1, context_window: 1 },
        },
        image_gen: {
          tools: {
            image_novelai: { kind: "novelai", model: "nai", skill: "image-novelai" },
            image_anima: { kind: "comfyui", model: "anima", skill: "image-anima", workflow_file: wfPath },
          },
        },
      } as unknown as AppConfig;

      const reg = prepareImageGenRegistry(cfg, { configDir: tmpDir });
      assert.deepEqual(reg.toolNames, ["image_anima"]);
      assert.deepEqual(reg.allConfiguredToolNames, ["image_novelai", "image_anima"]);
      assert.equal(reg.legacyEnabled, false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects image tool names colliding with built-in tools", () => {
    const cfg = {
      models: {
        default: { id: "m", provider: "openai", endpoint: "http://x", api_key: "k", input_modalities: ["text"], max_tokens: 1000, context_window: 4000 },
        or: { id: "t/m", provider: "openrouter", api: "openrouter-images", endpoint: "http://x", api_key: "k", input_modalities: ["text"], max_tokens: 1, context_window: 1 },
      },
      image_gen: {
        tools: {
          send_message: { kind: "openrouter-images", model: "or" },
        },
      },
    } as unknown as AppConfig;
    assert.throws(() => prepareImageGenRegistry(cfg), /collides with built-in tool/);
  });

  it("allows image-only api models in [image_gen.tools.*] while rejecting them on chat lanes", () => {
    const baseCfg = {
      agent: { session_types: { default: { model: "default" } } },
      models: {
        default: { id: "chat-m", provider: "openai", endpoint: "http://x", api_key: "k", input_modalities: ["text"], max_tokens: 1000, context_window: 4000 },
        anima: { id: "anima", provider: "comfyui", api: "comfyui", endpoint: "http://127.0.0.1:8188", api_key: "", input_modalities: ["text"], max_tokens: 1, context_window: 1 },
      },
      image_gen: {
        tools: {
          image_anima: { kind: "comfyui", model: "anima", workflow_file: "x.json" },
        },
      },
    } as unknown as AppConfig;
    assert.doesNotThrow(() => validateDecisionsConfig(baseCfg));

    const badChat = {
      ...baseCfg,
      agent: { session_types: { default: { model: "anima" } } },
    } as unknown as AppConfig;
    assert.throws(() => validateDecisionsConfig(badChat), /image-only wire api/);
  });

  it("correctly increments room-scoped rules & {room_id} partitions from timeline_key", () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0);
    const { rules } = normalizeImageGenUserLimits([
      {
        room: ["!art:example.org"],
        limits: [
          { tool: "image_anima", max_images: 1, partition: "{room_id}", window: { type: "calendar", period: "day", tz: "UTC" } },
        ],
      },
    ]);
    const engine = new ImageGenUserLimitEngine({
      rules,
      sumUsageCost: () => 0,
      sumUsageImages: () => 0,
      now: () => now,
    });
    const catalog: ImageToolCatalogEntry[] = [{ toolName: "image_anima", logicalModelId: "anima_local" }];
    const ctx = { userId: "@bob:example.org", roomId: "!art:example.org" };
    const tl = "matrix:miku:room:!art:example.org";

    assert.equal(engine.checkTool(ctx, tl, "image_anima", "anima_local", catalog).allowed, true);
    engine.record({ toolName: "image_anima", logicalModelId: "anima_local", triggerSenderId: ctx.userId, timelineKey: tl, images: 1, costUsd: 0, ts: now });
    assert.equal(engine.checkTool(ctx, tl, "image_anima", "anima_local", catalog).allowed, false);
  });

  it("enforces in-flight reservations against concurrent calls and evaluates rolling windows live", () => {
    let now = Date.UTC(2026, 11, 17, 12, 0, 0);
    const rows: Array<{ ts: number; images: number }> = [];
    const { rules } = normalizeImageGenUserLimits([
      {
        user: "*",
        limits: [{ tool: "image_anima", max_images: 1, window: { type: "rolling", duration: "1h" } }],
      },
    ]);
    const engine = new ImageGenUserLimitEngine({
      rules,
      sumUsageCost: () => 0,
      sumUsageImages: (f) => rows.filter((r) => r.ts >= f.since && (f.until === undefined || r.ts < f.until)).reduce((a, r) => a + r.images, 0),
      minUsageTs: (f) => rows.find((r) => r.ts >= f.since && (f.until === undefined || r.ts < f.until))?.ts ?? null,
      now: () => now,
    });
    const catalog: ImageToolCatalogEntry[] = [{ toolName: "image_anima", logicalModelId: "anima_local" }];
    const ctx = { userId: "@bob:example.org" };

    // First concurrent call reserves the only slot; second is blocked immediately.
    const r1 = engine.reserveTool(ctx, "matrix:miku:room:!r:hs", "image_anima", "anima_local", catalog);
    assert.equal(r1.allowed, true);
    const r2 = engine.reserveTool(ctx, "matrix:miku:room:!r:hs", "image_anima", "anima_local", catalog);
    assert.equal(r2.allowed, false);

    // Complete r1 and release reservation; now 1 row in SQLite.
    rows.push({ ts: now, images: 1 });
    if (r1.allowed) r1.release();
    assert.equal(engine.checkTool(ctx, "matrix:miku:room:!r:hs", "image_anima", "anima_local", catalog).allowed, false);

    // Advance 61 minutes: rolling window expires immediately without 2x lockout!
    now += 61 * 60_000;
    assert.equal(engine.checkTool(ctx, "matrix:miku:room:!r:hs", "image_anima", "anima_local", catalog).allowed, true);
  });

  it("prevents ComfyUI template double-substitution and rejects non-image workspace refs", async () => {
    const tpl = {
      "1": { inputs: { text: "{{prompt}}" } },
      "2": { inputs: { text: "{{negative_prompt}}" } },
    };
    const sub = substituteComfyWorkflow(tpl, {
      prompt: "literal {{negative_prompt}} and {{seed}}",
      negativePrompt: "SECRET_NEG",
      width: 832,
      height: 1216,
      seed: 42,
    });
    assert.equal((sub["1"] as { inputs: { text: string } }).inputs.text, "literal {{negative_prompt}} and {{seed}}");

    // Non-image workspace file must be rejected before encoding
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "miku-nonimg-"));
    try {
      await fs.writeFile(path.join(ws, "SOUL.md"), "secret persona text");
      const tool = createOpenRouterImageTool(
        {
          workspaceRoot: ws,
          fetchClient: makeStubFetchClient(),
          downloadSizeLimit: 1024 * 1024,
          inlineImageMaxBytes: 1024 * 1024,
          inferenceImageOptions: DEFAULT_INFERENCE_OPTS,
        },
        {
          toolName: "image_edit",
          chains: { default: makeChain({ endpoint: "http://127.0.0.1:1" }) },
          defaultAlias: "default",
        },
      );
      const res = await tool.execute("tc-badref", { prompt: "edit", images: ["SOUL.md"] });
      assert.ok(String((res.details as { error?: string }).error).includes("not a valid image"));
    } finally {
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});

function buildFixtureTagIndex(): BooruTagIndex {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE tags (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      display TEXT NOT NULL,
      category TEXT NOT NULL,
      gelbooru_count INTEGER NOT NULL DEFAULT 0,
      danbooru_count INTEGER NOT NULL DEFAULT 0,
      post_count INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL,
      anima_artist INTEGER NOT NULL DEFAULT 0,
      anima_rank INTEGER NOT NULL DEFAULT 0,
      aliases_text TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE aliases (
      alias TEXT NOT NULL,
      alias_display TEXT NOT NULL,
      target_name TEXT NOT NULL,
      source TEXT NOT NULL,
      PRIMARY KEY (alias, source)
    );
    CREATE INDEX idx_tags_display ON tags(display);
    CREATE INDEX idx_aliases_alias ON aliases(alias);
    CREATE INDEX idx_aliases_display ON aliases(alias_display);
    INSERT INTO meta (key, value) VALUES ('total_tags', '6'), ('anima_artists', '2');
    INSERT INTO tags (name, display, category, gelbooru_count, danbooru_count, post_count, source, anima_artist, anima_rank, aliases_text) VALUES
      ('mordred_(fate)', 'mordred (fate)', 'character', 6100, 6200, 6200, 'both', 0, 0, 'mordred pendragon'),
      ('saber_(fate)', 'saber (fate)', 'character', 20000, 18000, 20000, 'both', 0, 0, 'saber'),
      ('fate/grand_order', 'fate/grand order', 'copyright', 90000, 95000, 95000, 'both', 0, 0, 'fgo'),
      ('ask_(askzy)', 'ask (askzy)', 'artist', 500, 580, 580, 'both', 1, 1561, 'askzy'),
      ('new_artist_2026', 'new artist 2026', 'artist', 0, 80, 80, 'danbooru', 0, 0, ''),
      ('obscure_char', 'obscure char', 'character', 10, 12, 12, 'both', 0, 0, ''),
      ('dan_only_spelling', 'dan only spelling', 'general', 0, 900, 900, 'danbooru', 0, 0, ''),
      ('gel_pref_spelling', 'gel pref spelling', 'general', 950, 0, 950, 'gelbooru', 0, 0, 'dan only spelling');
    INSERT INTO aliases (alias, alias_display, target_name, source) VALUES
      ('mordred_pendragon', 'mordred pendragon', 'mordred_(fate)', 'danbooru'),
      ('saber', 'saber', 'saber_(fate)', 'gelbooru'),
      ('fgo', 'fgo', 'fate/grand_order', 'danbooru'),
      ('askzy', 'askzy', 'ask_(askzy)', 'danbooru'),
      ('dan_only_spelling', 'dan only spelling', 'gel_pref_spelling', 'gelbooru');
    CREATE VIRTUAL TABLE tags_fts USING fts5(
      display,
      aliases_text,
      content='tags',
      content_rowid='id',
      tokenize="unicode61 tokenchars '@/-'"
    );
    INSERT INTO tags_fts(tags_fts) VALUES('rebuild');
  `);
  return new BooruTagIndex(db);
}

describe("IMAGE-GEN-V2: Local booru tag index, image_tags tool & structured Anima prompts", () => {
  it("resolves exact, alias, Gelbooru-preferred, FTS5, and special-char queries safely", () => {
    const idx = buildFixtureTagIndex();
    try {
      // Alias + Anima ComfyUI formatting
      const r1 = idx.lookup("mordred pendragon", { category: "character", format: "anima" });
      assert.equal(r1[0]?.name, "mordred_(fate)");
      assert.equal(formatTagForModel(r1[0]!, "anima"), "mordred \\(fate\\)");
      assert.equal(formatTagForModel(r1[0]!, "novelai"), "mordred (fate)");

      // Artist formatting & Anima 59k rank
      const r2 = idx.lookup("askzy", { category: "artist", format: "anima" });
      assert.equal(r2[0]?.name, "ask_(askzy)");
      assert.equal(r2[0]?.animaArtist, true);
      assert.equal(r2[0]?.animaRank, 1561);
      assert.equal(formatTagForModel(r2[0]!, "anima"), "@ask \\(askzy\\)");
      assert.equal(formatTagForModel(r2[0]!, "novelai"), "artist:ask (askzy)");

      // Taxonomy redirect: Danbooru tag redirects to Gelbooru spelling for format="anima"
      const r3 = idx.lookup("dan_only_spelling", { format: "anima" });
      assert.equal(r3[0]?.name, "gel_pref_spelling");
      const r3Nai = idx.lookup("dan_only_spelling", { format: "novelai" });
      assert.equal(r3Nai[0]?.name, "dan_only_spelling");

      // animaArtistsOnly filter excludes non-Anima artists
      const r4 = idx.lookup("artist", { category: "artist", animaArtistsOnly: true, format: "anima" });
      assert.ok(r4.every((e) => e.animaArtist));

      // FTS5 operator injection / punctuation never throws
      for (const tricky of ['"unclosed', "OR AND NOT", "(fate)***", "fate/grand_order", ":::???"]) {
        assert.doesNotThrow(() => idx.lookup(tricky, { format: "anima" }));
      }
      assert.equal(escapeComfyParens("a (b) \\(c\\)"), "a \\(b\\) \\(c\\)");
      assert.equal(stripScoreTagsFromText("score_9, masterpiece, score_7, 1girl"), "masterpiece, 1girl");
    } finally {
      idx.close();
    }
  });

  it("image_tags executes batch lookups with post counts, Anima badges, and alias notes", async () => {
    const idx = buildFixtureTagIndex();
    try {
      const tool = createImageTagsTool(idx, { defaultFormat: "anima" });
      const res = await tool.execute("tc-tags", {
        queries: [
          { q: "mordred pendragon", category: "character" },
          { q: "askzy", category: "artist" },
          { q: "new artist 2026", category: "artist" },
          { q: "nonexistent_xyz_999", category: "character" },
        ],
      });
      const text = (res.content[0] as { text: string }).text;
      assert.ok(text.includes("`mordred \\(fate\\)`"), text);
      assert.ok(text.includes("`@ask \\(askzy\\)`"), text);
      assert.ok(text.includes("anima ✓ #1561"), text);
      assert.ok(text.includes("not in anima 59k"), text);
      assert.ok(text.includes("no matching tags found"), text);
    } finally {
      idx.close();
    }
  });

  it("assembles structured Anima prompts with canonical ordering, auto-alias, escaping, weights & warnings", () => {
    const idx = buildFixtureTagIndex();
    try {
      const out = assembleAnimaPrompt(
        {
          rating: "safe",
          subject: "1girl, solo",
          characters: ["mordred pendragon", "obscure char"],
          series: ["fgo"],
          artists: ["askzy", "(new artist 2026:1.4)"],
          tags: ["score_9", "long_hair", "(glowing eyes:1.8)"],
          description: "She stands on a balcony (at dusk). Warm city lights shine behind her.",
          negative_prompt: "score_1, score_2, extra fingers",
        },
        {
          tagIndex: idx,
          defaultQualityPrefix: "masterpiece, best quality",
          stripScoreTags: true,
        },
      );
      assert.equal(
        out.prompt,
        "masterpiece, best quality, safe, 1girl, solo, mordred \\(fate\\), obscure char, fate/grand order, @ask \\(askzy\\), (@new artist 2026:1.4), long hair, (glowing eyes:1.8). She stands on a balcony \\(at dusk\\). Warm city lights shine behind her.",
      );
      assert.equal(out.negativePromptExtra, "extra fingers");
      assert.ok(out.resolvedAliases.some((a) => a.includes("mordred pendragon")));
      assert.ok(out.resolvedAliases.some((a) => a.includes("askzy")));
      assert.ok(out.warnings.some((w) => w.includes("obscure char") && w.includes("low post count")));
      assert.ok(out.warnings.some((w) => w.includes("new artist 2026") && w.includes("not in the Anima 2B 59k")));
    } finally {
      idx.close();
    }
  });

  it("comfyui tool with promptPreset=anima sends assembled escaped prompt and surfaces tag notes", async () => {
    const idx = buildFixtureTagIndex();
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "miku-anima-preset-"));
    let receivedPositive = "";
    let receivedNegative = "";
    const server = http.createServer(async (req, res) => {
      if (req.url === "/prompt" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          prompt: Record<string, { inputs: { text?: string } }>;
        };
        receivedPositive = body.prompt["11"]?.inputs.text ?? "";
        receivedNegative = body.prompt["12"]?.inputs.text ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ prompt_id: "p-anima-1" }));
        return;
      }
      if (req.url === "/history/p-anima-1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            "p-anima-1": {
              status: { status_str: "success", completed: true },
              outputs: { "1": { images: [{ filename: "out.png", subfolder: "", type: "temp" }] } },
            },
          }),
        );
        return;
      }
      if (req.url?.startsWith("/view?")) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(TINY_PNG);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    setEgressGuardEnabled(false);

    try {
      const tool = createComfyUiImageTool(
        {
          workspaceRoot: ws,
          fetchClient: makeStubFetchClient(),
          downloadSizeLimit: 1024 * 1024,
          inlineImageMaxBytes: 1024 * 1024,
          inferenceImageOptions: DEFAULT_INFERENCE_OPTS,
        },
        {
          toolName: "image_anima",
          chains: { default: makeChain({ id: "anima-aesthetic-v1.1", provider: "comfyui", endpoint: `http://127.0.0.1:${port}`, api_key: "" }) },
          defaultAlias: "default",
          workflowTemplate: {
            "11": { inputs: { text: "{{prompt}}" } },
            "12": { inputs: { text: "{{negative_prompt}}" } },
            "19": { inputs: { seed: "{{seed}}", width: "{{width}}", height: "{{height}}" } },
          },
          defaultNegativePrompt: "worst quality, low quality",
          promptPreset: "anima",
          stripScoreTags: true,
          defaultQualityPrefix: "masterpiece, best quality",
          tagIndex: idx,
          pollIntervalMs: 20,
        },
      );
      const res = await tool.execute("tc-anima-struct", {
        rating: "safe",
        subject: "1girl, solo",
        characters: ["mordred pendragon"],
        artists: ["askzy"],
        tags: ["score_9", "rainy night"],
        negative_prompt: "score_1, blurry",
      });
      assert.equal(
        receivedPositive,
        "masterpiece, best quality, safe, 1girl, solo, mordred \\(fate\\), @ask \\(askzy\\), rainy night",
      );
      assert.equal(receivedNegative, "worst quality, low quality, blurry");
      const text = (res.content[0] as { text: string }).text;
      assert.ok(text.includes("final prompt:"), text);
      assert.ok(text.includes("auto-resolved tags:"), text);
    } finally {
      server.close();
      idx.close();
      await fs.rm(ws, { recursive: true, force: true });
    }
  });

  it("handles adversarial edge cases: bad_tag sink, comma-packed arrays, weighted aliases, score_N_up, legacy/empty DB & prototype keys", () => {
    // 1. bad_tag sink alias is ignored so valid tags are not hijacked
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE tags (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        display TEXT NOT NULL,
        category TEXT NOT NULL,
        gelbooru_count INTEGER NOT NULL DEFAULT 0,
        danbooru_count INTEGER NOT NULL DEFAULT 0,
        post_count INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL,
        anima_artist INTEGER NOT NULL DEFAULT 0,
        anima_rank INTEGER NOT NULL DEFAULT 0,
        aliases_text TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE aliases (
        alias TEXT NOT NULL,
        alias_display TEXT NOT NULL,
        target_name TEXT NOT NULL,
        source TEXT NOT NULL,
        PRIMARY KEY (alias, source)
      );
      INSERT INTO meta VALUES ('total_tags', '3'), ('anima_artists', '0');
      INSERT INTO tags (name, display, category, gelbooru_count, danbooru_count, post_count, source) VALUES
        ('bad_tag', 'bad tag', 'general', 99999, 0, 99999, 'gelbooru'),
        ('alarmed', 'alarmed', 'general', 0, 5000, 5000, 'danbooru'),
        ('holding_umbrella', 'holding umbrella', 'general', 4000, 4000, 4000, 'both'),
        ('holding', 'holding', 'general', 90000, 90000, 90000, 'both');
      INSERT INTO aliases VALUES ('alarmed', 'alarmed', 'bad_tag', 'gelbooru');
      CREATE VIRTUAL TABLE tags_fts USING fts5(display, aliases_text, content='tags', content_rowid='id', tokenize="unicode61 tokenchars '@/-'");
      INSERT INTO tags_fts(tags_fts) VALUES('rebuild');
    `);
    const sinkIdx = new BooruTagIndex(db);
    try {
      const rAlarmed = sinkIdx.lookup("alarmed", { format: "anima" });
      assert.equal(rAlarmed[0]?.name, "alarmed");
      assert.ok(!rAlarmed.some((e) => e.name === "bad_tag"));

      // FTS5 OR fallback must NOT pollute when exact/AND already matched
      const rUmbrella = sinkIdx.lookup("holding umbrella", { format: "anima", limit: 5 });
      assert.equal(rUmbrella.length, 1);
      assert.equal(rUmbrella[0]?.name, "holding_umbrella");
    } finally {
      sinkIdx.close();
    }

    // 2. Comma-packed weighted tokens, weighted character alias, score_N_up & leading whitespace
    const idx = buildFixtureTagIndex();
    try {
      assert.equal(stripScoreTagsFromText("  score_9, score_8_up, , 1girl"), "1girl");
      const assembled = assembleAnimaPrompt(
        {
          subject: "score_9, 1girl, solo",
          characters: ["(saber:1.5)"],
          artists: ["askzy, (new artist 2026:1.3)"],
          tags: ["(glowing eyes:1.5), (red dress:1.3)", "score_7_up, long hair"],
        },
        { tagIndex: idx, stripScoreTags: true },
      );
      assert.equal(
        assembled.prompt,
        "1girl, solo, (saber \\(fate\\):1.5), @ask \\(askzy\\), (@new artist 2026:1.3), (glowing eyes:1.5), (red dress:1.3), long hair",
      );
      assert.ok(assembled.resolvedAliases.some((a) => a.includes("saber") && a.includes("saber (fate)")));
    } finally {
      idx.close();
    }

    // 3. Legacy DB without anima_rank column works cleanly
    const legacyDb = new Database(":memory:");
    legacyDb.exec(`
      CREATE TABLE tags (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        display TEXT NOT NULL,
        category TEXT NOT NULL,
        gelbooru_count INTEGER NOT NULL DEFAULT 0,
        danbooru_count INTEGER NOT NULL DEFAULT 0,
        post_count INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL,
        anima_artist INTEGER NOT NULL DEFAULT 0,
        aliases_text TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE aliases (alias TEXT, alias_display TEXT, target_name TEXT, source TEXT);
      INSERT INTO tags (name, display, category, post_count, source, anima_artist) VALUES ('ciloranko', 'ciloranko', 'artist', 1000, 'both', 1);
      CREATE VIRTUAL TABLE tags_fts USING fts5(display, aliases_text, content='tags', content_rowid='id');
      INSERT INTO tags_fts(tags_fts) VALUES('rebuild');
    `);
    const legacyIdx = new BooruTagIndex(legacyDb);
    try {
      const r = legacyIdx.lookup("ciloranko", { category: "artist", format: "anima" });
      assert.equal(r[0]?.name, "ciloranko");
      assert.equal(r[0]?.animaRank, 0);
    } finally {
      legacyIdx.close();
    }

    // 4. Empty DB (0 columns in tags) throws on construction
    const emptyDb = new Database(":memory:");
    assert.throws(() => new BooruTagIndex(emptyDb), /missing required ['"]tags['"] table/i);
    emptyDb.close();

    // 5. substituteComfyWorkflow ignores Object.prototype keys like "{{toString}}"
    const subProto = substituteComfyWorkflow(
      { "1": { inputs: { text: "{{toString}}" } } },
      { prompt: "p", negativePrompt: "n", width: 832, height: 1216, seed: 1 },
    );
    assert.equal((subProto["1"] as { inputs: { text: string } }).inputs.text, "{{toString}}");
  });

  it("comfyui workflow presets (standard/hq) substitute hires placeholders, support quality_tags, and reject invalid presets", async () => {
    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "miku-comfy-presets-"));
    const submittedWorkflows: Array<Record<string, { inputs: Record<string, unknown> }>> = [];
    let callSeq = 0;
    const server = http.createServer(async (req, res) => {
      if (req.url === "/prompt" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          prompt: Record<string, { inputs: Record<string, unknown> }>;
        };
        submittedWorkflows.push(body.prompt);
        callSeq += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ prompt_id: `p-preset-${callSeq}` }));
        return;
      }
      if (req.url?.startsWith("/history/p-preset-")) {
        const pid = req.url.slice("/history/".length);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            [pid]: {
              status: { status_str: "success", completed: true },
              outputs: { "1": { images: [{ filename: "out.png", subfolder: "", type: "temp" }] } },
            },
          }),
        );
        return;
      }
      if (req.url?.startsWith("/view?")) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(TINY_PNG);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    setEgressGuardEnabled(false);

    try {
      const stdWf = {
        "11": { inputs: { text: "{{prompt}}" } },
        "19": { inputs: { seed: "{{seed}}", width: "{{width}}", height: "{{height}}", mode: "standard" } },
      };
      const hqWf = {
        "11": { inputs: { text: "{{prompt}}" } },
        "19": { inputs: { seed: "{{seed}}", width: "{{width}}", height: "{{height}}", mode: "hq" } },
        "23": { inputs: { width: "{{hires_width}}", height: "{{hires_height}}" } },
        "25": { inputs: { seed: "{{hires_seed}}" } },
      };
      const tool = createComfyUiImageTool(
        {
          workspaceRoot: ws,
          fetchClient: makeStubFetchClient(),
          downloadSizeLimit: 1024 * 1024,
          inlineImageMaxBytes: 1024 * 1024,
          inferenceImageOptions: DEFAULT_INFERENCE_OPTS,
        },
        {
          toolName: "image_anima",
          chains: { default: makeChain({ id: "anima-aesthetic-v1.1", provider: "comfyui", endpoint: `http://127.0.0.1:${port}`, api_key: "" }) },
          defaultAlias: "default",
          workflowTemplate: stdWf,
          workflowPresets: { standard: stdWf, hq: hqWf },
          defaultWorkflowPreset: "standard",
          hiresScale: 1.5,
          promptPreset: "anima",
          defaultQualityPrefix: "masterpiece, best quality",
          pollIntervalMs: 20,
        },
      );

      // Default call selects standard
      const resStd = await tool.execute("tc-std", { subject: "1girl", seed: 100 });
      assert.equal(submittedWorkflows[0]?.["19"]?.inputs.mode, "standard");
      assert.equal((resStd.details as { quality?: string }).quality, "standard");

      // Explicit quality="hq" + quality_tags="" selects hq, computes hires_width/height/seed, and omits quality prefix
      const resHq = await tool.execute("tc-hq", {
        subject: "1girl",
        aspect_ratio: "2:3",
        quality: "hq",
        quality_tags: "",
        seed: 500,
      });
      assert.equal(submittedWorkflows[1]?.["19"]?.inputs.mode, "hq");
      assert.equal(submittedWorkflows[1]?.["11"]?.inputs.text, "1girl");
      assert.equal(submittedWorkflows[1]?.["23"]?.inputs.width, 1248);
      assert.equal(submittedWorkflows[1]?.["23"]?.inputs.height, 1824);
      assert.equal(submittedWorkflows[1]?.["25"]?.inputs.seed, 1500);
      assert.equal((resHq.details as { quality?: string }).quality, "hq");
      // TINY_PNG is 1x1 — actual output metadata is reported cleanly
      assert.equal((resHq.details as { width?: number }).width, 1);
      assert.equal((resHq.details as { height?: number }).height, 1);

      // Invalid / prototype quality preset is rejected cleanly before submitting
      const resBad = await tool.execute("tc-bad", { subject: "1girl", quality: "toString" });
      assert.ok(String((resBad.details as { error?: string }).error).includes("unknown quality preset"));
      assert.equal(submittedWorkflows.length, 2);

      // roundToMultiple32 & computeHiresSeed edge cases
      assert.equal(roundToMultiple32(832 * 1.5), 1248);
      assert.equal(roundToMultiple32(NaN), 64);
      assert.equal(roundToMultiple32(Infinity), 64);
      assert.equal(roundToMultiple32(-50), 64);
      assert.equal(computeHiresSeed(0), 1000);
      assert.equal(computeHiresSeed(2147483647), 999);
      assert.equal(computeHiresSeed(-2000), 2147482648);
      assert.equal(computeHiresSeed(42.9), 1042);

      // Reference images passed to a non-image preset return an actionable error naming image-capable presets
      const imgTool = createComfyUiImageTool(
        {
          workspaceRoot: ws,
          fetchClient: makeStubFetchClient(),
          downloadSizeLimit: 1024 * 1024,
          inlineImageMaxBytes: 1024 * 1024,
          inferenceImageOptions: DEFAULT_INFERENCE_OPTS,
        },
        {
          toolName: "image_mixed",
          chains: { default: makeChain({ id: "anima", provider: "comfyui", endpoint: `http://127.0.0.1:${port}`, api_key: "" }) },
          defaultAlias: "default",
          workflowTemplate: stdWf,
          workflowPresets: {
            standard: stdWf,
            img2img: { "1": { inputs: { image: "{{image_0}}", text: "{{prompt}}" } } },
          },
          defaultWorkflowPreset: "standard",
        },
      );
      const resImgErr = await imgTool.execute("tc-img-mismatch", {
        prompt: "test",
        quality: "standard",
        images: ["foo.png"],
      });
      const imgErrMsg = String((resImgErr.details as { error?: string }).error);
      assert.ok(imgErrMsg.includes("not supported") && imgErrMsg.includes("img2img"), imgErrMsg);

      // prepareImageGenRegistry supports workflow_presets-only (no workflow_file) and rejects invalid defaults/keys
      const wfDir = await fs.mkdtemp(path.join(os.tmpdir(), "miku-wf-reg-"));
      try {
        const stdPath = path.join(wfDir, "std.json");
        const hqPath = path.join(wfDir, "hq.json");
        await fs.writeFile(stdPath, JSON.stringify(stdWf));
        await fs.writeFile(hqPath, JSON.stringify(hqWf));
        const baseAppCfg = {
          models: {
            local_anima: { id: "anima", provider: "comfyui", api: "comfyui", endpoint: "http://127.0.0.1:8188", api_key: "" },
          },
          image_gen: {
            tools: {
              image_anima: {
                kind: "comfyui",
                model: "local_anima",
                workflow_presets: { standard: stdPath, hq: hqPath },
                default_workflow_preset: "standard",
              },
            },
          },
        } as unknown as Parameters<typeof prepareImageGenRegistry>[0];
        const reg = prepareImageGenRegistry(baseAppCfg);
        assert.equal(reg.tools.length, 1);
        assert.equal(reg.tools[0]?.defaultComfyWorkflowPreset, "standard");
        assert.ok(reg.tools[0]?.comfyWorkflowPresets?.hq);

        // Invalid default_workflow_preset throws
        const badDefaultCfg = structuredClone(baseAppCfg);
        badDefaultCfg.image_gen!.tools!.image_anima!.default_workflow_preset = "missing";
        assert.throws(() => prepareImageGenRegistry(badDefaultCfg), /default_workflow_preset "missing"/);

        // Invalid preset key (e.g. "__proto__" / bad chars) throws
        const badKeyCfg = structuredClone(baseAppCfg);
        badKeyCfg.image_gen!.tools!.image_anima!.workflow_presets = { "bad key!": stdPath };
        badKeyCfg.image_gen!.tools!.image_anima!.default_workflow_preset = "bad key!";
        assert.throws(() => prepareImageGenRegistry(badKeyCfg), /workflow_presets key/);
      } finally {
        await fs.rm(wfDir, { recursive: true, force: true });
      }
    } finally {
      server.close();
      await fs.rm(ws, { recursive: true, force: true });
    }
  });

  it("ComfyFairQueue enforces concurrency=1, interleaves users fairly, prevents idle credit hoarding, and cancels queued waiters cleanly", async () => {
    const q = new ComfyFairQueue(1);
    const order: string[] = [];
    let active = 0;
    let peakActive = 0;

    const makeJob = (label: string, delayMs = 25) => async () => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      order.push(label);
      await new Promise((r) => setTimeout(r, delayMs));
      active -= 1;
      return label;
    };

    // User A submits 3 jobs; User B submits 1 job while A1 is running -> B1 must run immediately after A1!
    const pA1 = q.run("user:A", makeJob("A1", 35));
    const pA2 = q.run("user:A", makeJob("A2", 15));
    const pA3 = q.run("user:A", makeJob("A3", 15));
    const pB1 = q.run("user:B", makeJob("B1", 15));

    // User C submits a job and aborts it while queued -> must never execute
    const ac = new AbortController();
    const pCanceled = q.run("user:C", makeJob("C-aborted", 10), { signal: ac.signal });
    ac.abort();
    await assert.rejects(pCanceled, /abort/i);

    // User D submits a job with a tiny maxWaitMs -> must time out cleanly while queued
    const pTimedOut = q.run("user:D", makeJob("D-timeout", 10), { maxWaitMs: 5 });
    await assert.rejects(pTimedOut, /queue wait timed out/i);

    await Promise.all([pA1, pA2, pA3, pB1]);
    assert.equal(peakActive, 1);
    assert.deepEqual(order, ["A1", "B1", "A2", "A3"]);
    assert.equal(q.activeCount, 0);
    assert.equal(q.pendingCount, 0);
    // Idle drain resets virtualFinish cleanly (zero unbounded map growth & zero cross-idle debt)
    assert.equal(q.trackedUserCount, 0);

    // Returning idle User E arrives while A is running and queues E1, E2 alongside A4 ->
    // E must NOT get idle credit to run both E1 and E2 ahead of A4 (alternates cleanly: A_head, E1, A4, E2)
    order.length = 0;
    const pHead = q.run("user:A", makeJob("A_head", 30));
    const pA4 = q.run("user:A", makeJob("A4", 15));
    const pE1 = q.run("user:E", makeJob("E1", 15));
    const pE2 = q.run("user:E", makeJob("E2", 15));
    await Promise.all([pHead, pA4, pE1, pE2]);
    assert.deepEqual(order, ["A_head", "E1", "A4", "E2"]);

    // GPU-time-weighted fairness: User A runs 36s HQ jobs while User B runs 12s standard jobs ->
    // B gets 3× 12s turns before A's 2nd 36s turn so GPU seconds stay balanced!
    let fakeNow = 0;
    const wq = new ComfyFairQueue(1, () => fakeNow);
    const wOrder: string[] = [];
    const makeTimed = (label: string, gpuMs: number) => async () => {
      wOrder.push(label);
      await new Promise((r) => setTimeout(r, 5));
      fakeNow += gpuMs;
    };
    const wJobs = [
      wq.run("user:hq", makeTimed("HQ1", 36_000)),
      wq.run("user:hq", makeTimed("HQ2", 36_000)),
      wq.run("user:std", makeTimed("STD1", 12_000)),
      wq.run("user:std", makeTimed("STD2", 12_000)),
      wq.run("user:std", makeTimed("STD3", 12_000)),
      wq.run("user:std", makeTimed("STD4", 12_000)),
    ];
    await Promise.all(wJobs);
    assert.deepEqual(wOrder, ["HQ1", "STD1", "STD2", "STD3", "HQ2", "STD4"]);
    assert.equal(wq.trackedUserCount, 0);

    // maxInFlight=2 charges concurrent jobs from the same user additively (no dropped charge)
    let fakeNow2 = 0;
    const q2 = new ComfyFairQueue(2, () => fakeNow2);
    const order2: string[] = [];
    const gates: Array<() => void> = [];
    const hold = (label: string, gpuMs: number) => async () => {
      order2.push(label);
      await new Promise<void>((r) => gates.push(r));
      fakeNow2 += gpuMs;
    };
    const q2A1 = q2.run("user:A", hold("A1", 20_000));
    const q2A2 = q2.run("user:A", hold("A2", 20_000));
    // Wait until both A1 and A2 are active, then queue A3 and B1, B2
    await new Promise((r) => setTimeout(r, 10));
    const q2A3 = q2.run("user:A", async () => { order2.push("A3"); });
    const q2B1 = q2.run("user:B", async () => { order2.push("B1"); fakeNow2 += 10_000; });
    const q2B2 = q2.run("user:B", async () => { order2.push("B2"); fakeNow2 += 10_000; });
    // Release A1 & A2 so A accrues 40s total -> both B1 & B2 (0s, 10s) must run before A3 (40s)!
    gates.shift()!();
    gates.shift()!();
    await Promise.all([q2A1, q2A2, q2A3, q2B1, q2B2]);
    assert.deepEqual(order2.slice(2), ["B1", "B2", "A3"]);

    // ComfyFairQueuePool normalizes endpoints across trailing slashes and casing
    const pool = new ComfyFairQueuePool();
    assert.equal(pool.get("http://ComfyUI:8188/"), pool.get("http://comfyui:8188"));
    assert.notEqual(pool.get("http://comfyui:8188"), pool.get("http://comfyui:8189"));
  });
});

describe("IMAGE-GEN-V2: MOSS layout compiler, optional image pruning, and workflow switches", () => {
  it("compiles normalized 0..1000 top-left boxes to abs_centralized yxyx JSON and validates bounds", () => {
    const ok = compileMossLayoutPrompt(
      "A sleek poster on cream paper",
      {
        meta: ["poster", "anime"],
        canvas: "single",
        items: [
          { label: "text", caption: "Top title", text: "HELLO\nWORLD", bbox: [100, 0, 900, 250] },
          { label: "character", caption: "Hero portrait", bbox: [250, 250, 750, 750], palette: ["indigo", "cream"] },
        ],
      },
      1024,
      1024,
    );
    assert.equal(ok.ok, true);
    if (!ok.ok) return;
    const parsed = JSON.parse(ok.prompt) as {
      summary: { meta?: string[]; canvas?: string; caption: string };
      items: Array<{ label: string; caption: string; text?: string; palette?: string[]; bbox: number[] }>;
      bbox_coord_space: string;
      bbox_format: string;
    };
    assert.equal(parsed.bbox_coord_space, "abs_centralized");
    assert.equal(parsed.bbox_format, "yxyx");
    assert.deepEqual(parsed.summary, {
      meta: ["poster", "anime"],
      canvas: "single",
      caption: "A sleek poster on cream paper",
    });
    assert.deepEqual(parsed.items[0]?.bbox, [-512, -410, -256, 410]);
    assert.equal(parsed.items[0]?.text, "HELLO\nWORLD");
    assert.deepEqual(parsed.items[1]?.bbox, [-256, -256, 256, 256]);
    assert.deepEqual(parsed.items[1]?.palette, ["indigo", "cream"]);

    // Non-square aspect ratio (832x1216)
    const rect = compileMossLayoutPrompt(
      "Portrait",
      { items: [{ label: "object", caption: "Full frame", bbox: [0, 0, 1000, 1000] }] },
      832,
      1216,
    );
    assert.equal(rect.ok, true);
    if (rect.ok) {
      const p = JSON.parse(rect.prompt) as { items: Array<{ bbox: number[] }> };
      assert.deepEqual(p.items[0]?.bbox, [-608, -416, 608, 416]);
    }

    // Rejects missing text on label='text' and inverted boxes
    const missingText = compileMossLayoutPrompt(
      "Poster",
      { items: [{ label: "text", caption: "Title", bbox: [0, 0, 500, 200] }] },
      1024,
      1024,
    );
    assert.equal(missingText.ok, false);

    const badBox = compileMossLayoutPrompt(
      "Poster",
      { items: [{ label: "object", caption: "Broken", bbox: [600, 100, 400, 500] }] },
      1024,
      1024,
    );
    assert.equal(badBox.ok, false);
  });

  it("prunes unused optional {{image_N}} loaders, single-image scalers, and autogrow edges", () => {
    const editTemplate = {
      "10": { class_type: "LoadImage", inputs: { image: "{{image_0}}" } },
      "11": { class_type: "LoadImage", inputs: { image: "{{image_1}}" } },
      "12": { class_type: "LoadImage", inputs: { image: "{{image_2}}" } },
      "20": { class_type: "ImageScaleToTotalPixels", inputs: { image: ["10", 0], megapixels: 1.0 } },
      "21": { class_type: "ImageScaleToTotalPixels", inputs: { image: ["11", 0], megapixels: 1.0 } },
      "22": { class_type: "ImageScaleToTotalPixels", inputs: { image: ["12", 0], megapixels: 1.0 } },
      "30": {
        class_type: "TextEncodeMOSSImageEdit",
        inputs: {
          prompt: "{{prompt}}",
          "images.image_0": ["20", 0],
          "images.image_1": ["21", 0],
          "images.image_2": ["22", 0],
        },
      },
      "40": {
        class_type: "LoraLoaderModelOnly",
        inputs: { lora_name: "adapter.safetensors", strength_model: "{{switch_nsfw_strength}}" },
      },
    };

    const oneImg = substituteComfyWorkflow(editTemplate, {
      prompt: "Change jacket to crimson",
      negativePrompt: "",
      width: 1024,
      height: 1024,
      seed: 7,
      images: ["ref0.png"],
      switchStrengths: { nsfw: 0 },
    });
    assert.ok(oneImg["10"]);
    assert.ok(oneImg["20"]);
    assert.equal(oneImg["11"], undefined);
    assert.equal(oneImg["21"], undefined);
    assert.equal(oneImg["12"], undefined);
    assert.equal(oneImg["22"], undefined);
    const encInputs = (oneImg["30"] as { inputs: Record<string, unknown> }).inputs;
    assert.deepEqual(encInputs["images.image_0"], ["20", 0]);
    assert.equal(encInputs["images.image_1"], undefined);
    assert.equal(encInputs["images.image_2"], undefined);
    assert.equal((oneImg["40"] as { inputs: { strength_model: number } }).inputs.strength_model, 0);

    const twoImgs = substituteComfyWorkflow(editTemplate, {
      prompt: "Combine two refs",
      negativePrompt: "",
      width: 1024,
      height: 1024,
      seed: 7,
      images: ["ref0.png", "ref1.png"],
      switchStrengths: { nsfw: 0.85 },
    });
    assert.ok(twoImgs["10"] && twoImgs["11"] && twoImgs["20"] && twoImgs["21"]);
    assert.equal(twoImgs["12"], undefined);
    assert.equal(twoImgs["22"], undefined);
    const encInputs2 = (twoImgs["30"] as { inputs: Record<string, unknown> }).inputs;
    assert.deepEqual(encInputs2["images.image_0"], ["20", 0]);
    assert.deepEqual(encInputs2["images.image_1"], ["21", 0]);
    assert.equal(encInputs2["images.image_2"], undefined);
    assert.equal((twoImgs["40"] as { inputs: { strength_model: number } }).inputs.strength_model, 0.85);
  });

  it("strips negative tags cleanly and wires switches + requireImages + moss layout end-to-end", async () => {
    assert.equal(
      stripNegativeTags("nsfw, worst quality, bad anatomy, watermark", ["nsfw"]),
      "worst quality, bad anatomy, watermark",
    );

    let capturedWorkflow: Record<string, unknown> = {};
    const srv = await startServer((req, body, res) => {
      const url = req.url ?? "";
      if (url === "/upload/image") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: "uploaded_0.png" }));
        return;
      }
      if (url === "/prompt") {
        capturedWorkflow = (JSON.parse(body.toString("utf8")) as { prompt: Record<string, unknown> }).prompt;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ prompt_id: "pid-moss-1" }));
        return;
      }
      if (url.startsWith("/history/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            "pid-moss-1": {
              status: { status_str: "success", completed: true },
              outputs: { "9": { images: [{ filename: "out.png", type: "temp" }] } },
            },
          }),
        );
        return;
      }
      if (url.startsWith("/view")) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(TINY_PNG);
        return;
      }
      res.writeHead(200);
      res.end("{}");
    });

    const ws = await fs.mkdtemp(path.join(os.tmpdir(), "mikuswarm-moss-test-"));
    try {
      const tool = createComfyUiImageTool(
        {
          workspaceRoot: ws,
          fetchClient: makeStubFetchClient(),
          downloadSizeLimit: 10 * 1024 * 1024,
          inlineImageMaxBytes: 1024 * 1024,
        },
        {
          toolName: "image_moss",
          chains: {
            default: makeChain({
              logicalId: "moss_local",
              id: "moss-image-sft",
              provider: "comfyui",
              api: "comfyui",
              endpoint: srv.url,
              api_key: "",
            }),
          },
          defaultAlias: "default",
          workflowTemplate: {
            "1": { class_type: "CLIPTextEncode", inputs: { text: "{{prompt}}" } },
            "2": { class_type: "CLIPTextEncode", inputs: { text: "{{negative_prompt}}" } },
            "3": { class_type: "LoraLoaderModelOnly", inputs: { strength_model: "{{switch_nsfw_strength}}" } },
            "4": { class_type: "EmptyFlux2LatentImage", inputs: { width: "{{width}}", height: "{{height}}" } },
          },
          promptPreset: "moss",
          defaultWidth: 1024,
          defaultHeight: 1024,
          defaultNegativePrompt: "nsfw, worst quality, bad anatomy",
          switches: {
            nsfw: {
              description: "Enable uncensored adapter LoRA.",
              lora_strength: 0.8,
              prompt_prefix: "trigger_tok",
              strip_negative_tags: ["nsfw"],
            },
          },
          pollIntervalMs: 50,
        },
      );

      // Default (nsfw=false): strength=0, 'nsfw' kept in negative, layout compiled cleanly
      const r1 = await tool.execute("tc-1", {
        prompt: "A minimalist travel poster",
        layout: {
          items: [{ label: "text", caption: "Header", text: "KYOTO", bbox: [100, 50, 900, 200] }],
        },
        seed: 123,
      });
      assert.equal((r1.details as { error?: string }).error, undefined);
      assert.equal((capturedWorkflow["3"] as { inputs: { strength_model: number } }).inputs.strength_model, 0);
      assert.equal((capturedWorkflow["2"] as { inputs: { text: string } }).inputs.text, "nsfw, worst quality, bad anatomy");
      const jsonPrompt1 = JSON.parse((capturedWorkflow["1"] as { inputs: { text: string } }).inputs.text) as {
        summary: { caption: string };
      };
      assert.equal(jsonPrompt1.summary.caption, "A minimalist travel poster");

      // Switch enabled (nsfw=true) with layout: prefix goes inside summary.caption (JSON stays valid!) & 'nsfw' stripped from negative
      const r2 = await tool.execute("tc-2", {
        prompt: "Editorial portrait",
        nsfw: true,
        layout: {
          items: [{ label: "character", caption: "Center figure", bbox: [200, 100, 800, 900] }],
        },
        seed: 124,
      });
      assert.equal((r2.details as { error?: string }).error, undefined);
      assert.equal((capturedWorkflow["3"] as { inputs: { strength_model: number } }).inputs.strength_model, 0.8);
      assert.equal((capturedWorkflow["2"] as { inputs: { text: string } }).inputs.text, "worst quality, bad anatomy");
      const jsonPrompt2 = JSON.parse((capturedWorkflow["1"] as { inputs: { text: string } }).inputs.text) as {
        summary: { caption: string };
      };
      assert.equal(jsonPrompt2.summary.caption, "trigger_tok, Editorial portrait");

      // requireImages=true rejects calls omitting images
      const editTool = createComfyUiImageTool(
        {
          workspaceRoot: ws,
          fetchClient: makeStubFetchClient(),
          downloadSizeLimit: 10 * 1024 * 1024,
          inlineImageMaxBytes: 1024 * 1024,
        },
        {
          toolName: "image_moss_edit",
          chains: {
            default: makeChain({
              logicalId: "moss_local",
              id: "moss-image-sft",
              provider: "comfyui",
              api: "comfyui",
              endpoint: srv.url,
              api_key: "",
            }),
          },
          defaultAlias: "default",
          workflowTemplate: {
            "10": { class_type: "LoadImage", inputs: { image: "{{image_0}}" } },
            "20": { class_type: "CLIPTextEncode", inputs: { text: "{{prompt}}" } },
          },
          requireImages: true,
          pollIntervalMs: 50,
        },
      );
      const missingRes = await editTool.execute("tc-3", { prompt: "Edit this" });
      assert.match((missingRes.details as { error?: string }).error ?? "", /requires 1–4 reference image/i);
    } finally {
      await srv.close();
      await fs.rm(ws, { recursive: true, force: true });
    }
  });
});
