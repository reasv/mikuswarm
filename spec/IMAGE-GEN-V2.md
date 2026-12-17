# IMAGE-GEN-V2 — Multi-Backend Image Generation, Model-Specific Tools & Per-User Quotas

**Status**: IMPLEMENTED — superseded by `ARCHITECTURE.md` §4, §8e/§8f, §10; retained for review

---

## 1. Motivation & Goals

The original `image_generate` tool was hardcoded to a single vendor wire protocol (Google Gemini `:generateContent`) and two fixed model aliases (`pro` / `flash`), with fleet-wide `[[limits]]` only.

Real deployments combine heterogeneous image backends whose **prompt grammars, parameters, cost structures, and strengths are fundamentally incompatible**:

- **Multimodal / unified edit & general models** (e.g. OpenRouter Unified Image API `POST /v1/images`, or Gemini `:generateContent`): natural-language descriptions, multi-image reference editing, text rendering, no negative prompts.
- **Specialized anime diffusion APIs** (e.g. NovelAI Image Generation API): tag + prose prompts, `negative_prompt` (undesired content), structured multi-character captions & spatial coordinates (`v4_prompt.caption.char_captions`), standard aspect presets, seed control, img2img/reference support.
- **Local ComfyUI workflow backends**: arbitrary diffusion/editing models driven by operator-supplied ComfyUI API workflow JSON templates (`{{prompt}}`, `{{negative_prompt}}`, `{{width}}`, `{{height}}`, `{{seed}}`, optional uploaded reference images), zero marginal API cost, GPU-bound.

Silently swapping between incompatible backends behind one tool degrades output quality (a NovelAI prompt with emphasis braces and character blocks fails on a local Cosmos/Qwen workflow or an instruction-editing model). Instead, this spec introduces:

1. **Distinct, config-driven image tools (`[image_gen.tools.<name>]`)**, each bound to a backend kind (`openrouter-images`, `novelai`, `comfyui`, `gemini`) with a schema tailored to that backend's native capabilities.
2. **Per-model skills and cache-safe live quota visibility**: each tool pairs with a dedicated skill containing model-specific prompt craft; when an image skill is loaded via `load_skill` (or the editor view hook), a one-line per-user quota summary for all configured image tools is appended to the tool result (outside the cached system prompt).
3. **Imagen-specific per-user budgets & access tiering (`[[image_gen_user_limits]]`)**, mirroring `[[user_limits]]` (`user`, `room`, `space`, `agent`, `account` matchers + per-user/shared-pool windows), supporting both **`max_images`** (count caps — essential for $0 local GPU models and subscription-included quotas) and **`max_usd`** (spend caps), seeded directly from existing `usage_events` rows with **zero SQLite schema migrations**.
4. **Full backward compatibility**: legacy `[image_gen.models]` (`pro` / `flash`) continues to register `image_generate` unchanged when configured.

---

## 2. Configuration Schema

### 2.1 `[models.*].api` Extensions

Three non-chat wire APIs are added to the `[models.*].api` union (like `system-one`, startup validation rejects them on any chat/session-type/captioning lane):

- `"openrouter-images"` — OpenRouter Unified Image API (`POST <endpoint>/images`) or, when `openrouter_mode = "chat"` on the tool, OpenRouter chat-completions image output (`POST <endpoint>/chat/completions` with `modalities: ["image", "text"]`).
- `"novelai-image"` — NovelAI image generation API (`POST <endpoint>/ai/generate-image`).
- `"comfyui"` — ComfyUI HTTP API (`<endpoint>` base URL, e.g. `http://127.0.0.1:8188`).

### 2.2 `[image_gen]` & `[image_gen.tools.<name>]`

```toml
[image_gen]
timeout_ms = 120000
max_output_tokens = 32768
output_subdir = "generated-images"

# Legacy Gemini-only path (optional — omitted on v2-only deployments):
# [image_gen.models]
# pro = "imagegen-pro"
# flash = "imagegen-flash"

# Named, model-specific image tools (each key registers an AgentTool of that name):
[image_gen.tools.image_edit]
enabled = true                       # default true
kind = "openrouter-images"           # "openrouter-images" | "novelai" | "comfyui" | "gemini"
model = "my_edit_model"              # primary [models.*] block name (supports [models.*].fallback)
# Optional same-grammar model aliases exposed via a `model` enum parameter:
# models = { fast = "my_fast_edit", hq = "my_hq_edit" }
# default_model = "hq"
label = "Edit or generate image"     # optional display label
description = "..."                  # optional override of generated tool description
skill = "image-edit"                 # optional skill name cited in actionable errors
timeout_ms = 120000                  # optional per-tool override
output_subdir = "generated-images"   # optional per-tool override
max_input_images = 6                 # optional (default 6; up to 20 on openrouter-images)
openrouter_mode = "images"           # "images" (default, POST /images) | "chat" (POST /chat/completions)

[image_gen.tools.image_novelai]
enabled = true
kind = "novelai"
model = "novelai_v5"
# models = { v5 = "novelai_v5", v45 = "novelai_v45" }
# default_model = "v5"
skill = "image-novelai"
params_version = 4                   # default 4 (V5); 3 for V4/V4.5
default_steps = 28                   # default 28
default_scale = 5.0                  # default 5.0 (CFG)
default_sampler = "k_euler_ancestral"
default_noise_schedule = "karras"
default_negative_prompt = "lowres, bad anatomy, bad hands, text, error, missing fingers, cropped, worst quality, low quality, jpeg artifacts, signature, watermark, blurry"
uc_preset = 0
quality_toggle = true

[image_gen.tools.image_local_anime]
enabled = true
kind = "comfyui"
model = "local_comfyui_model"
skill = "image-local-anime"
workflow_file = "/app/config/comfyui/workflow.json"  # relative to config dir or absolute
default_width = 832
default_height = 1216
default_negative_prompt = "worst quality, low quality, blurry, jpeg artifacts"
poll_interval_ms = 1000
aspect_ratios = { "1:1" = [1024, 1024], "2:3" = [832, 1216], "3:2" = [1216, 832], "3:4" = [896, 1152], "4:3" = [1152, 896], "9:16" = [768, 1344], "16:9" = [1344, 768] }
```

**Validation & Soft-Disable Rules:**
- Tool names must match `/^[a-z][a-z0-9_]*$/` and cannot collide with built-in non-image tool names (nor `"image_generate"` when legacy `[image_gen.models]` is also present).
- Every referenced `[models.*]` block must exist and resolve to a valid chain.
- **Credential soft-disable:** For auth-requiring backends (`openrouter-images`, `novelai`, `gemini`), if every member in the primary model chain has an empty `api_key` (e.g. an unset `${NOVELAI_API_KEY}`), startup logs a single `image_gen_tool_disabled_no_api_key` warning and skips registering that tool rather than failing boot. `comfyui` requires no API key and always registers when `enabled = true` and `workflow_file` loads cleanly.
- **Per-agent overrides:** `[agents.<name>.models.image_gen]` keeps optional `pro`/`flash` and adds optional `tools: Record<string, string>` (mapping tool name → `[models.*]` override) and `disabled_image_tools?: string[]` (optional per-agent opt-out).
- **Known tools & side effects:** Every registered `[image_gen.tools.*]` name is added to `knownTools` for `[[limits]]` validation and classified as `"repeatable"` in `src/tools/side-effects.ts` (never `resumeWorkExempt`).

---

## 3. Backend Wire Contracts

All four backends share `src/tools/image-gen/shared.ts` for: reference-image loading (`FetchClient` + SSRF guard + 6 MiB budget), exclusive `wx` workspace file saving (`output_subdir`), MIME sniffing & allow-listed extensions, inline preview conditioning (`conditionImageBufferForInference`), `runFetchWithFallback`, fleet `BudgetEngine` + per-user `ImageGenUserLimitEngine` checks, and `recordToolUsage` (`tool_invocations` + `usage_events` with `class = "tool"`, `toolName`, `images = 1`, `costUsd`).

### 3.1 `openrouter-images` (`src/tools/image-gen/openrouter.ts`)

- **Tool parameters:** `prompt` (required), `images?` (1..`max_input_images` workspace paths or URLs for editing/compositing), `aspect_ratio?` (`1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `4:5`, `5:4`, `9:16`, `16:9`, `21:9`), `image_size?` (`1K`, `2K`, `4K`), `model?` (present only when `models` map is configured), `filename?`.
- **Mode `"images"` (default):** `POST <endpoint>/images` with `Authorization: Bearer <api_key>`, JSON body:
  ```json
  {
    "model": "<member.config.id>",
    "prompt": "<prompt>",
    "response_format": "b64_json",
    "aspect_ratio": "<aspect_ratio>",
    "resolution": "<image_size>",
    "input_references": [
      { "type": "image_url", "image_url": { "url": "data:<mime>;base64,<b64>" } }
    ]
  }
  ```
  - Reads `data[0].b64_json` (or downloads `data[0].url` via `fetchClient` if a provider ignores `response_format`).
  - Usage/cost: uses provider-reported `usage.cost` when numeric, otherwise `computeUsageCost(costRatesOf(member.config), { input, output, images: 1 })`.
- **Mode `"chat"`:** `POST <endpoint>/chat/completions` with `modalities: ["image", "text"]`, `image_config: { aspect_ratio, image_size }`, user message content parts (`image_url` data URIs + `text`), extracting the image from `choices[0].message.images[0].image_url.url` (data URI) or base64 content parts.

### 3.2 `novelai` (`src/tools/image-gen/novelai.ts`)

- **Tool parameters:**
  - `prompt` (required): global scene/style tags & caption (`base_caption`).
  - `negative_prompt?`: undesired content appended to or replacing `default_negative_prompt` (configurable; default appends to base UC unless `replace_negative: true`).
  - `characters?`: optional array (up to 6) of `{ prompt: string, negative_prompt?: string, x?: number, y?: number }` (`0.0–1.0` normalized canvas center; when any character supplies `x`/`y`, `use_coords: true`, else `false`).
  - `aspect_ratio?`: `"portrait"` (`832x1216`), `"landscape"` (`1216x832`), `"square"` (`1024x1024`), `"tall"` (`768x1344`), `"wide"` (`1344x768`), plus standard ratios (`2:3`, `3:2`, `1:1`, `9:16`, `16:9`) mapped to the nearest valid multiple-of-64 NAI resolution.
  - `seed?`: integer `0..4294967295`.
  - `steps?`: integer `1..50` (defaults to `default_steps`, capped cleanly to prevent accidental Anlas blowups).
  - `scale?`: number `1..15` (CFG, defaults to `default_scale`).
  - `image?`: optional workspace path or URL for img2img (`strength?` default `0.6`, `noise?` default `0.0`).
  - `model?`: present only when `models` map is configured.
  - `filename?`.
- **Wire request:** `POST <endpoint>/ai/generate-image` (default endpoint `https://image.novelai.net`), `Authorization: Bearer <api_key>`, `Accept: application/x-zip-compressed, application/octet-stream`.
  - Populates `input`, `model`, `action` (`"generate"` or `"img2img"`), and `parameters` (`params_version`, `width`, `height`, `steps`, `scale`, `sampler`, `noise_schedule`, `seed`, `n_samples: 1`, `ucPreset`, `qualityToggle`, `negative_prompt`, `v4_prompt`, `v4_negative_prompt`, plus `image`/`strength`/`noise` for img2img).
- **ZIP response decoding:** Pure-Node ZIP parser (`src/tools/image-gen/zip.ts`) using `node:zlib.inflateRawSync` (supporting stored method 0 and deflated method 8, reading central directory or local file headers) to extract the first `.png`/`.webp`/`.jpg` entry with a 64 MiB uncompressed safety cap. Zero new runtime dependencies.

### 3.3 `comfyui` (`src/tools/image-gen/comfyui.ts`)

- **Tool parameters:**
  - `prompt` (required): positive prompt.
  - `negative_prompt?`: optional extra negative tags (merged with `default_negative_prompt`, or full override if `replace_negative: true`).
  - `aspect_ratio?`: keys from `aspect_ratios` (default `1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `9:16`, `16:9`), mapped to `[width, height]`.
  - `seed?`: optional integer `0..2147483647` (random when omitted).
  - `images?`: optional reference images (only exposed when the workflow template contains `{{image_0}}` placeholders; uploaded via `POST <endpoint>/upload/image` and substituted with the returned ComfyUI filename).
  - `filename?`.
- **Template substitution:** Deep-clones the parsed workflow JSON object. Exact-token string values (`"{{width}}"`, `"{{height}}"`, `"{{seed}}"`) are replaced with their **numeric** values; string values containing `{{prompt}}`, `{{negative_prompt}}`, `{{image_0}}`, etc. perform string interpolation.
- **Execution lifecycle:**
  1. `POST <endpoint>/prompt` with `{ prompt: substitutedWorkflow, client_id }` → `{ prompt_id }`.
  2. Poll `GET <endpoint>/history/<prompt_id>` every `poll_interval_ms` (default `1000ms`) until `history[prompt_id]` exists and `status.completed` (or `outputs` non-empty) or `status.status_str === "error"`.
  3. On `AbortSignal` (session cancel or timeout), fire best-effort `POST <endpoint>/interrupt` and `POST <endpoint>/queue` `{ delete: [prompt_id] }` so the GPU isn't wasted on an abandoned turn.
  4. Locate the first image entry across `outputs[*].images` (preferring `type === "output"`, falling back to `type === "temp"` so `PreviewImage` workflows work cleanly without accumulating disk files in ComfyUI).
  5. Fetch bytes via `GET <endpoint>/view?filename=...&subfolder=...&type=...`, sniff MIME, save to workspace, return inline preview.
  6. Note: ComfyUI does **not** use the cloud LLM rate-limit scheduler by default (local GPU has its own queue); concurrency is serialized cleanly by ComfyUI's own queue.

### 3.4 `gemini` (`src/tools/image-gen/gemini.ts`)

- Preserves the existing Gemini `:generateContent` implementation verbatim (both for `[image_gen.tools.<name>]` with `kind = "gemini"` and legacy `[image_gen.models]`).

---

## 4. Per-User Imagen Budgets & Tiering (`[[image_gen_user_limits]]`)

### 4.1 Schema & Matching

```toml
[[image_gen_user_limits]]
# Matchers (same anchored-glob semantics as [[user_limits]]; first matching rule wins):
# agent = "miku"                  # optional agent scope
# account = "matrix:miku"         # optional account scope
# user = ["@owner:example.org"]   # optional (omitted or "*" = wildcard)
# room = ["!room:example.org"]    # optional
# space = ["!space:example.org"]  # optional

# Explicit access control (optional; omitted = all configured image tools allowed):
allowed_tools = ["image_edit", "image_anima", "image_novelai"]

# Optional custom message template when blocked:
rejection_message = "You've reached your image generation limit for now (resets {resets_at})."

# Constraints (ANDed; each window tracks images and/or USD):
limits = [
  { tool = "image_edit",    max_images = 5,  window = { type = "calendar", period = "day", tz = "UTC" } },
  { tool = "image_anima",   max_images = 15, window = { type = "calendar", period = "day", tz = "UTC" } },
  { tool = "image_novelai", max_images = 3,  window = { type = "calendar", period = "day", tz = "UTC" } },
  # Also supports:
  #   tools = ["image_edit", "image_novelai"]   # multi-tool shared cap
  #   models = ["novelai_v5"]                   # logical-model cap
  #   max_usd = 0.50                            # spend cap (combinable with max_images)
  #   partition = "all-users"                   # shared pool (default "{user_id}")
]
```

### 4.2 Seeding & Accounting (Zero Schema Migrations)

- `Storage.sumUsageImages(filter: UsageCostFilter): number` sums `coalesce(images, 0)` from `usage_events` using the existing `usageCostClauses` WHERE builder (`class = 'tool'`, `tool_name`, `logical_model_id`, `trigger_sender_id`, `room_id`, `space_id`, `timeline_key_prefixes`, `ts >= since`).
- `ImageGenUserLimitEngine` (`src/budget/image-gen-user-limits.ts`) maintains lazy per-meter `{ images, costUsd, resetsAt }` state seeded from `usage_events` on first access or window rollover, and incremented synchronously in `budgetHooks.record` whenever a `class === "tool"` row with `images > 0` (or matching an image tool name) is recorded.
- Supports both `per-user` (`{user_id}`) and shared-pool partitions (`all-users`, `{room_id}`, `{space_id}`, static strings).
- When a `triggerSenderId` is absent (e.g. a proactive/synthetic session with no human user), per-user `{user_id}` rules are skipped cleanly while fleet `[[limits]]` still apply.

### 4.3 Runtime Gating & Alternatives

When an image tool executes:
1. Check `ImageGenUserLimitEngine.checkTool(ctx, timelineKey, toolName, logicalModelId)`:
   - If `toolName` is disallowed by `allowed_tools` or any covering constraint is at/over `max_images` or `max_usd`, return a clear, actionable tool error containing:
     - Why it was blocked (disallowed tier vs cap hit, `used/max`, exact `resetsAt`).
     - Which **other** configured image tools ARE currently available for this user (with remaining counts and their `skill` name so the model can switch cleanly with one `load_skill` call).
2. Check fleet `BudgetEngine` (`[[limits]]`) as before.

---

## 5. Activation, Discovery & Prompt-Cache Safety

Following `CLAUDE.md` ("Agent-facing tools: activation & discovery design"):

1. **Deferred by default:** All image tools stay deferred behind skills (never in `immediate`), keeping always-on token cost minimal.
2. **One focused skill per model/tool** (e.g. `image-edit`, `image-anima`, `image-novelai`), each declaring `tools: [<tool_name>]` and `requires_any_tools: [<tool_name>]`:
   - If a tool is not configured or soft-disabled (missing API key), its skill is automatically hidden from `<available_skills>` by `skillRequirementsMet`.
   - Separate skills prevent prompt-grammar bleed between tag-based diffusion models and natural-language multimodal editors.
3. **Cache-safe live quota injection on skill load:**
   - `createLoadSkillTool` (and `wrapEditorWithSkillActivation`) accepts an optional `formatPostLoadNote?: (ctx: { skillName: string; addedToolNames: string[]; alreadyLoaded: string[]; catalogToolNames: readonly string[] }) => string | undefined`.
   - When a loaded skill activates (or references) any configured image tool, the callback appends a compact one-line summary of the triggering user's live remaining quotas across **all** cataloged image tools, e.g.:
     ```
     Image tool availability for this user: image_anima (15/15 left today), image_edit (5/5 left today), image_novelai (0/3 left today, resets 00:00 UTC).
     ```
   - Because this runs inside the mid-session `load_skill` tool result, it **never mutates the cached system prompt prefix** and immediately tells the agent which image tools are usable for this user before it writes a model-specific prompt.
4. **Always-on nudges:** A short entry in `TOOLS.md` disambiguating art lookup (`danbooru`) vs image generation/editing skills (`image-*`), plus routing task alignment (`[decisions.routing.tasks.image_generation]`).

---

## 6. Test Plan

- **Unit tests (`test/image-gen.test.ts` + new `test/image-gen-v2.test.ts`):**
  - OpenRouter `/images` (base64 + URL fallback + `input_references` + `usage.cost` + `openrouter_mode = "chat"`).
  - NovelAI request payload (`v4_prompt`, `char_captions` + `centers`, `params_version`, img2img) and pure-Node ZIP extraction (stored + deflate + corrupted/oversized guards).
  - ComfyUI workflow template substitution (numeric vs string placeholders, ref image upload, `/prompt` → `/history` polling → `/view` fetch, `PreviewImage`/`temp` support, abort → `/interrupt`).
  - Credential soft-disable (missing `api_key` skips tool without boot crash; `comfyui` works keyless).
  - `ImageGenUserLimitEngine`: per-user `max_images` + `max_usd`, `allowed_tools` tiering, shared-pool partitions, window rollover, seeding from SQLite `usage_events`, live quota summary formatting, actionable error with alternatives.
  - `load_skill` post-load quota note injection.
  - Legacy `[image_gen.models]` (`pro`/`flash`) backward compatibility.
- **Type-check & full suite:** `npx tsc --noEmit` and `npm test` green with zero regressions.
