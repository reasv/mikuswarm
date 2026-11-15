import assert from "node:assert/strict";
import test from "node:test";
import { applyRequiredToolChoice, makeToolChoiceInjector } from "../src/agent/tool-choice.js";
import { createModelFromConfig } from "../src/agent/factory.js";
import type { ModelConfig } from "../src/config/schema.js";

const completionsTools = [
  { type: "function", function: { name: "send_message", parameters: {} } },
  { type: "function", function: { name: "no_reply", parameters: {} } },
];
const responsesTools = [
  { type: "function", name: "send_message", parameters: {} },
  { type: "function", name: "no_reply", parameters: {} },
];

test("applyRequiredToolChoice forces a call only when no_reply is among the tools", () => {
  assert.equal(applyRequiredToolChoice({ tools: completionsTools })["tool_choice"], "required");
  assert.equal(applyRequiredToolChoice({ tools: responsesTools })["tool_choice"], "required");
  const background = { tools: [{ type: "function", function: { name: "summary_tool" } }] };
  assert.equal(applyRequiredToolChoice(background), background);
  const noTools = { messages: [] };
  assert.equal(applyRequiredToolChoice(noTools), noTools);
});

test("applyRequiredToolChoice does not mutate its input", () => {
  const payload = { tools: completionsTools, tool_choice: "auto" };
  const out = applyRequiredToolChoice(payload);
  assert.equal(payload.tool_choice, "auto");
  assert.equal(out["tool_choice"], "required");
  assert.equal(out["tools"], completionsTools);
});

test("the injector follows the serving member's option and wire API", () => {
  const inject = makeToolChoiceInjector();
  const payload = { tools: completionsTools };
  const on = (api: string) => ({ api, compat: { toolChoice: "required" } });
  assert.equal((inject(payload, on("openai-completions")) as Record<string, unknown>)["tool_choice"], "required");
  assert.equal((inject({ tools: responsesTools }, on("openai-responses")) as Record<string, unknown>)["tool_choice"], "required");
  // Another wire API, a member without the option, and a missing descriptor pass through.
  assert.equal(inject(payload, on("anthropic-messages")), payload);
  assert.equal(inject(payload, { api: "openai-completions", compat: {} }), payload);
  assert.equal(inject(payload, undefined), payload);
  assert.equal(inject(undefined, on("openai-completions")), undefined);
});

test("createModelFromConfig carries tool_choice on the wire descriptor", () => {
  const base = {
    id: "m",
    provider: "openai",
    api: "openai-completions",
    endpoint: "https://example.invalid/v1",
    api_key: "k",
    max_tokens: 1000,
    context_window: 100000,
    input_modalities: ["text"],
  } as unknown as ModelConfig;
  const compatOf = (cfg: ModelConfig) => (createModelFromConfig(cfg) as { compat?: Record<string, unknown> }).compat ?? {};
  assert.equal(compatOf({ ...base, tool_choice: "required" } as ModelConfig)["toolChoice"], "required");
  assert.equal(compatOf({ ...base, tool_choice: "auto" } as ModelConfig)["toolChoice"], undefined);
  assert.equal(compatOf(base)["toolChoice"], undefined);
});
