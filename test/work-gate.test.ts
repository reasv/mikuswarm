import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { collectExemptToolNames, hasResumableWork } from "../src/agent/work-gate.ts";
import { isHarnessMade, modelToolCalls } from "../src/agent/harness.ts";
import { executeSyntheticCalls } from "../src/agent/synthetic-calls.ts";
import { externalizeImages } from "../src/agent/session-capture.ts";
import { rehydrateImages } from "../src/agent/recovery.ts";

// Tool factories that MUST be flagged exempt (spec RESUMABLE-SESSIONS §7a list).
import { createSendMessageTool } from "../src/tools/send-message.ts";
import { createReactTool } from "../src/tools/react.ts";
import { createEditMessageTool } from "../src/tools/edit-message.ts";
import { createDeleteMessageTool } from "../src/tools/delete-message.ts";
import { createCreatePollTool } from "../src/tools/create-poll.ts";
import { createPollVoteTool } from "../src/tools/poll-vote.ts";
import { createPinsTool } from "../src/tools/pins.ts";
import { createSetProfileTool } from "../src/tools/set-profile.ts";
import { createSpawnSessionTool } from "../src/tools/spawn-session.ts";
import { createDelegateToSessionTool } from "../src/tools/delegate.ts";
import { createMediaTool } from "../src/tools/media.ts";
// SESSION-RECORDS CONTRACT §4: the 4 new exempt control-flow tools.
import { createNoReplyTool } from "../src/tools/no-reply.ts";
import { createLoadSkillTool } from "../src/tools/load-skill.ts";
import { createToolSearchTool } from "../src/tools/tool-search.ts";
import { createSessionRecordTool, SummaryDraft } from "../src/tools/session-record-tool.ts";
// Representative WORK tools that must NOT be flagged exempt.
import { createReactTool as _unused } from "../src/tools/react.ts"; // keep import grouping
import { createWebSearchTool } from "../src/tools/web.ts";
import { createSearchMessagesTool } from "../src/tools/search-messages.ts";
import { createWriteMemoryTool } from "../src/tools/memory.ts";
// The WHOLE first-party tool factory set, for the exhaustive both-directions
// drift test (issue #15) — every work tool too, not just the 11 exempt ones.
import * as allTools from "../src/tools/index.ts";

void _unused;

// ── Transcript builders ──────────────────────────────────────────────────────

function triggerGroup(content = "user request"): AgentMessage {
  return { type: "triggerGroup", content } as unknown as AgentMessage;
}
function interjection(content = "more"): AgentMessage {
  return { type: "interjection", content } as unknown as AgentMessage;
}
function assistantCalls(...toolNames: string[]): AgentMessage {
  return {
    role: "assistant",
    content: toolNames.map((name, i) => ({ type: "toolCall", id: `c${i}`, name, arguments: {} })),
  } as unknown as AgentMessage;
}
function assistantThinking(): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "thinking", thinking: "hmm" }],
  } as unknown as AgentMessage;
}

const EXEMPT = new Set(["send_message", "react", "media"]);

test("work gate: empty transcript has no work", () => {
  assert.equal(hasResumableWork([], { scope: "any_in_history", exemptToolNames: EXEMPT }), false);
});

test("work gate: a rollout of only chat-surface tools is not work", () => {
  const t = [triggerGroup(), assistantCalls("send_message"), assistantCalls("react")];
  assert.equal(hasResumableWork(t, { scope: "any_in_history", exemptToolNames: EXEMPT }), false);
  assert.equal(hasResumableWork(t, { scope: "since_last_turn", exemptToolNames: EXEMPT }), false);
});

test("work gate: a non-exempt tool call is work", () => {
  const t = [triggerGroup(), assistantCalls("web_search")];
  assert.equal(hasResumableWork(t, { scope: "any_in_history", exemptToolNames: EXEMPT }), true);
});

test("work gate: thinking blocks never count as work", () => {
  const t = [triggerGroup(), assistantThinking(), assistantCalls("send_message")];
  assert.equal(hasResumableWork(t, { scope: "any_in_history", exemptToolNames: EXEMPT }), false);
});

test("work gate: since_last_turn ignores work before the latest real user turn", () => {
  // Earlier turn did real work; the LATEST turn (after the 2nd triggerGroup) is
  // pure chat. Strict scope → not resumable; loose scope → still resumable.
  const t = [
    triggerGroup("first"),
    assistantCalls("web_search"),
    triggerGroup("follow-up"),
    assistantCalls("send_message"),
  ];
  assert.equal(hasResumableWork(t, { scope: "since_last_turn", exemptToolNames: EXEMPT }), false);
  assert.equal(hasResumableWork(t, { scope: "any_in_history", exemptToolNames: EXEMPT }), true);
});

test("work gate: since_last_turn counts work in the latest segment", () => {
  const t = [triggerGroup("first"), assistantCalls("send_message"), triggerGroup("more"), assistantCalls("bash")];
  assert.equal(hasResumableWork(t, { scope: "since_last_turn", exemptToolNames: EXEMPT }), true);
});

test("work gate: an interjection is NOT a segment boundary (work after it counts)", () => {
  // Only one real user turn (triggerGroup). The interjection sits within the
  // segment; the work after it still belongs to that segment.
  const t = [triggerGroup(), assistantCalls("send_message"), interjection(), assistantCalls("web_fetch")];
  assert.equal(hasResumableWork(t, { scope: "since_last_turn", exemptToolNames: EXEMPT }), true);
});

test("work gate: extra_exempt_tools demote a would-be work tool (incl. mcp__ names)", () => {
  const t = [triggerGroup(), assistantCalls("mcp__weather__get")];
  const exempt = collectExemptToolNames([], ["mcp__weather__get"]);
  assert.equal(hasResumableWork(t, { scope: "any_in_history", exemptToolNames: exempt }), false);
});

// ── Owner rule: nothing injected counts as work (src/agent/harness.ts) ───────

/** Harness-made pairs exactly as the injection mechanism builds them. */
async function injectedPairs(): Promise<AgentMessage[]> {
  const tool = (name: string): AgentTool =>
    ({ name, label: name, description: name, parameters: {}, execute: async () => ({ content: [{ type: "text", text: "ok" }], details: { session_id: "s-earlier" } }) }) as unknown as AgentTool;
  return executeSyntheticCalls(
    [
      // withDeferredLoads' synthetic select, routing's skill preload, the records point's injection.
      { name: "tool_search", params: { query: "select:read_session_record" }, harness: { kind: "injection", decisionGroup: "g1" } },
      { name: "load_skill", params: { name: "research" }, harness: { kind: "injection", decisionGroup: "g0" } },
      { name: "read_session_record", params: { session_id: "s-earlier" }, harness: { kind: "injection", decisionGroup: "g1" } },
    ],
    [tool("tool_search"), tool("load_skill"), tool("read_session_record")],
    { api: "openai-completions", provider: "p", model: "m" },
  );
}

test("work gate: harness-injected calls never count as work, whatever the tool", async () => {
  const pairs = await injectedPairs();
  // The injected tool is NOT exempt by name: only the harness marker keeps it out.
  const t = [triggerGroup(), ...pairs, assistantCalls("send_message")];
  for (const scope of ["any_in_history", "since_last_turn"] as const) {
    assert.equal(hasResumableWork(t, { scope, exemptToolNames: EXEMPT }), false, scope);
  }
});

test("work gate: the model's own read_session_record call still counts as work", async () => {
  const t = [triggerGroup(), ...(await injectedPairs()), assistantCalls("read_session_record"), assistantCalls("send_message")];
  assert.equal(hasResumableWork(t, { scope: "any_in_history", exemptToolNames: EXEMPT }), true);
});

test("work gate: the harness marker survives transcript persistence and resume loading", async () => {
  const t = [triggerGroup(), ...(await injectedPairs()), assistantCalls("send_message")];
  // The capture's serialization, then the resume path's rehydration.
  const stored = JSON.stringify(externalizeImages(t));
  const loaded = (await rehydrateImages(JSON.parse(stored), async () => null)) as AgentMessage[];
  assert.equal(loaded.filter(isHarnessMade).length, 6);
  assert.equal(hasResumableWork(loaded, { scope: "any_in_history", exemptToolNames: EXEMPT }), false);
  assert.equal(
    hasResumableWork([...loaded, assistantCalls("web_fetch")], { scope: "since_last_turn", exemptToolNames: EXEMPT }),
    true,
  );
});

test("modelToolCalls: only the model's own calls, never a harness-made message's", async () => {
  const [assistant] = await injectedPairs();
  assert.deepEqual(modelToolCalls(assistant), []);
  assert.deepEqual(modelToolCalls(assistantCalls("web_fetch")).map((c) => c.name), ["web_fetch"]);
  assert.deepEqual(modelToolCalls({ role: "toolResult", content: [] }), []);
});

test("collectExemptToolNames reads the per-tool flag and merges extras", () => {
  const tools = [
    { name: "send_message", resumeWorkExempt: true } as unknown as AgentTool,
    { name: "web_search" } as unknown as AgentTool,
  ];
  const set = collectExemptToolNames(tools, ["mcp__x__y"]);
  assert.ok(set.has("send_message"));
  assert.ok(!set.has("web_search"));
  assert.ok(set.has("mcp__x__y"));
});

test("drift: the spec's 15 built-in exempt tools are all flagged resumeWorkExempt", () => {
  // Construct each exempt factory with a stub context (factories build a plain
  // object and never touch the context until execute). The flagged set must equal
  // the spec §7a + SESSION-RECORDS CONTRACT §4 enumeration exactly — a tool that
  // loses its flag, or a new chat-surface/control-flow tool added without one,
  // fails here.
  const stub = {} as never;
  const exemptTools: AgentTool[] = [
    createSendMessageTool(stub),
    createReactTool(stub),
    createEditMessageTool(stub),
    createDeleteMessageTool(stub),
    createCreatePollTool(stub),
    createPollVoteTool(stub),
    createPinsTool(stub),
    createSetProfileTool(stub),
    createSpawnSessionTool(stub),
    createDelegateToSessionTool(stub),
    createMediaTool(stub),
    // SESSION-RECORDS CONTRACT §4: control-flow tools that are resumeWorkExempt.
    createNoReplyTool(),
    createLoadSkillTool(stub),
    createToolSearchTool(stub),
    createSessionRecordTool({ draft: new SummaryDraft(), maxTokens: 1500 }),
  ];
  for (const tool of exemptTools) {
    assert.equal(tool.resumeWorkExempt, true, `${tool.name} must be resumeWorkExempt`);
  }
  const names = collectExemptToolNames(exemptTools);
  assert.deepEqual(
    [...names].sort(),
    [
      "create_poll",
      "delegate_to_session",
      "delete_message",
      "edit_message",
      "load_skill",
      "media",
      "no_reply",
      "pins",
      "poll_vote",
      "react",
      "send_message",
      "session_record_tool",
      "set_profile",
      "spawn_session",
      "tool_search",
    ],
  );
});

test("drift: representative work tools are NOT flagged exempt", () => {
  const stub = {} as never;
  for (const tool of [createWebSearchTool(stub), createSearchMessagesTool(stub), createWriteMemoryTool(stub)]) {
    assert.notEqual(tool.resumeWorkExempt, true, `${tool.name} must count as work`);
  }
});

// ── Issue #15: EXHAUSTIVE both-directions drift over the FULL tool set ────────
//
// The drift tests above pin the 15 exempt names positively and three work tools
// negatively, but neither can catch a stray `resumeWorkExempt: true` accidentally
// added to some OTHER work tool (e.g. `bash`, `browser`, `recap`). This test
// constructs EVERY first-party tool factory exported from `src/tools/index.ts`,
// reads each one's static flag, and asserts the flagged set equals EXACTLY the
// spec §7a + CONTRACT §4 + avatar sixteen — so a stray flag on any of the ~31 work tools
// fails here, and dropping a flag off an exempt tool fails too. It is the
// symmetric closure of the two one-directional tests (which are kept as readable,
// low-dependency guards).

/**
 * The spec §7a built-in exempt set + SESSION-RECORDS CONTRACT §4 additions,
 * verbatim — the EXACT expected flagged set (15 tools).
 */
const SPEC_EXEMPT_NAMES = [
  "avatar",
  "create_poll",
  "delegate_to_session",
  "delete_message",
  "edit_message",
  "load_skill",
  "media",
  "no_reply",
  "pins",
  "poll_vote",
  "react",
  "send_message",
  "session_record_tool",
  "set_profile",
  "spawn_session",
  "tool_search",
] as const;

/**
 * A self-returning, callable Proxy used as a stub context. Every property read
 * returns the same proxy and every call/construct returns it too, so a factory can
 * dereference and chain whatever it likes at CONSTRUCTION time without us modeling
 * real context — the factories build a plain object and only touch context inside
 * `execute` (the same property `resume-exempt.ts` and the drift tests above rely
 * on). `Symbol.toPrimitive` → "" and a missing `then` keep it from masquerading as
 * a number or a thenable.
 */
function tolerantContextStub(): never {
  const fn = function () {
    return stub;
  };
  const stub: unknown = new Proxy(fn, {
    get(_t, prop) {
      if (prop === Symbol.toPrimitive) return () => "";
      if (prop === "then") return undefined;
      return stub;
    },
    apply: () => stub,
    construct: () => stub as object,
  });
  return stub as never;
}

/**
 * Four work-tool factories validate a real `config` block at construction (URL /
 * model-name shape), so the blanket stub can't build them. They get a minimal
 * VALID config; everything else still rides the tolerant stub. All four are work
 * tools — the point is to include them so a stray exempt flag on one is caught.
 */
const STRICT_FACTORY_CONTEXTS: Record<string, () => unknown> = {
  createDanbooruTool: () => ({
    fetchClient: tolerantContextStub(),
    config: { base_url: "https://danbooru.donmai.us", default_order: "id_desc" },
  }),
  createFindSourceTool: () => ({
    workspaceRoot: "/tmp",
    fetchClient: tolerantContextStub(),
    inlineImageMaxBytes: 1000,
    inferenceImageOptions: {},
    modelHasVision: false,
    rateLimiter: tolerantContextStub(),
    config: { base_url: "https://saucenao.com/search.php", api_key: "k" },
  }),
  createImageGenTool: () => ({
    fetchClient: tolerantContextStub(),
    // Unified registry (spec MODEL-FALLBACK §2.3): tiers reference resolved chains.
    chains: {
      pro: [{ logicalId: "ig-pro", config: { id: "gemini-2.5-pro", endpoint: "https://example.org/google", api_key: "k" } }],
      flash: [{ logicalId: "ig-flash", config: { id: "gemini-2.5-flash", endpoint: "https://example.org/google", api_key: "k" } }],
    },
    config: {},
  }),
  createXSearchTool: () => ({
    workspaceRoot: "/tmp",
    fastChain: [{ logicalId: "grok", config: { id: "grok-2", endpoint: "https://example.org/grok", api_key: "k" } }],
    deepChain: [{ logicalId: "grok", config: { id: "grok-2", endpoint: "https://example.org/grok", api_key: "k" } }],
    fxTwitterClient: tolerantContextStub(),
    statusHosts: [],
    fetchClient: tolerantContextStub(),
    downloadSizeLimit: 1000,
    cache: tolerantContextStub(),
    config: {},
  }),
};

test("issue #15: across the ENTIRE first-party tool set, exactly the 16 spec tools are resumeWorkExempt", () => {
  const factoryNames = Object.keys(allTools).filter(
    (k) => k.startsWith("create") && typeof (allTools as Record<string, unknown>)[k] === "function",
  );
  // Sanity: the index really exports the full tool surface, not a stub subset — so
  // a future work tool added there without a context override is exercised here.
  // SESSION-RECORDS adds 3 new factories (session_record_tool, read_session_record,
  // read_session_transcript) → minimum bumped from 38 to 41.
  assert.ok(factoryNames.length >= 41, `expected the full factory set; saw ${factoryNames.length}`);

  const flaggedExempt: string[] = [];
  const builtNames: string[] = [];
  for (const fname of factoryNames) {
    const factory = (allTools as Record<string, (ctx: never) => AgentTool>)[fname]!;
    const ctx = (STRICT_FACTORY_CONTEXTS[fname]?.() ?? tolerantContextStub()) as never;
    const tool = factory(ctx);
    builtNames.push(tool.name);
    if (tool.resumeWorkExempt === true) flaggedExempt.push(tool.name);
  }

  // Every factory built (none silently skipped) and the flagged set is EXACTLY the
  // spec eleven — a stray flag on any work tool, or a dropped flag on an exempt
  // tool, breaks this equality.
  assert.equal(builtNames.length, factoryNames.length, "every tool factory must construct");
  assert.deepEqual(
    [...new Set(flaggedExempt)].sort(),
    [...SPEC_EXEMPT_NAMES].sort(),
    `resumeWorkExempt set drifted from the spec §7a + CONTRACT §4 + avatar sixteen; flagged: ${flaggedExempt.sort().join(", ")}`,
  );
  // And it agrees with the shipped context-free derivation.
  assert.deepEqual(
    [...collectExemptToolNames(
      factoryNames.map((fname) => {
        const ctx = (STRICT_FACTORY_CONTEXTS[fname]?.() ?? tolerantContextStub()) as never;
        return (allTools as Record<string, (c: never) => AgentTool>)[fname]!(ctx);
      }),
    )].sort(),
    [...SPEC_EXEMPT_NAMES].sort(),
  );
});
