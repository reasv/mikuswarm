import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  createOpenRouterImageTool,
  createNovelAiImageTool,
  createComfyUiImageTool,
  extractFirstImageFromZip,
  substituteComfyWorkflow,
  workflowAcceptsImages,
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
