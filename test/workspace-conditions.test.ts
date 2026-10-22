import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  resolveConditionalSections,
  promptConditionsFor,
  ALL_PROMPT_CONDITIONS,
  PROMPT_CONDITION_KEYS,
  type PromptConditions,
} from "../src/workspace/conditions.js";
import { loadWorkspace } from "../src/workspace/loader.js";
import { renderSystemPrompt, renderSatelliteBlock } from "../src/workspace/prompt.js";
import { createLoadSkillTool } from "../src/tools/load-skill.js";
import { DynamicToolRegistry } from "../src/agent/dynamic-tools.js";
import { IrcProvider } from "../src/irc/provider.js";
import { DiscordProvider } from "../src/discord/provider.js";
import { MatrixProvider } from "../src/matrix/provider.js";
import { FAKE_CAPABILITIES } from "./helpers/fake-provider.js";
import { AgentSessionFactory } from "../src/agent/factory.js";
import type { AppConfig } from "../src/config/index.js";
import type { CanonicalChatEvent, ProviderCapabilities } from "../src/types.js";
import type { AgentTool } from "@earendil-works/pi-agent-core";

const DIRECTIVE = /<!--\s*(if\b|else\s*-->|end\s*-->)/;

function with_(overrides: Partial<Record<keyof PromptConditions, boolean>>): PromptConditions {
  return { ...ALL_PROMPT_CONDITIONS, ...overrides };
}

function resolve(text: string, conditions: PromptConditions = ALL_PROMPT_CONDITIONS) {
  const issues: string[] = [];
  const out = resolveConditionalSections(text, conditions, (issue) => issues.push(issue));
  return { out, issues };
}

const IRC_CAPS: ProviderCapabilities = new IrcProvider({} as never).capabilities;
const DISCORD_CAPS: ProviderCapabilities = new DiscordProvider({ accounts: {} } as never).capabilities;
const MATRIX_CAPS: ProviderCapabilities = new MatrixProvider({} as never).capabilities;

describe("resolveConditionalSections", () => {
  it("returns the same string when there is no directive", () => {
    const text = "# Title\n\n<!-- an ordinary comment -->\n- line\n";
    assert.equal(resolve(text).out, text);
    assert.equal(resolveConditionalSections("plain", ALL_PROMPT_CONDITIONS), "plain");
  });

  it("renders the if-branch when the condition holds, removing directive lines whole", () => {
    const text = "a\n<!-- if reactions -->\nyes\n<!-- else -->\nno\n<!-- end -->\nb\n";
    assert.equal(resolve(text, with_({ reactions: true })).out, "a\nyes\nb\n");
    assert.equal(resolve(text, with_({ reactions: false })).out, "a\nno\nb\n");
  });

  it("supports negation", () => {
    const text = "<!-- if !customEmoji -->\nliteral\n<!-- end -->\nrest";
    assert.equal(resolve(text, with_({ customEmoji: false })).out, "literal\nrest");
    assert.equal(resolve(text, with_({ customEmoji: true })).out, "rest");
  });

  it("cuts inline directives in place", () => {
    const text = "- body.<!-- if customEmoji --> Emoji render.<!-- else --> Sent literally.<!-- end -->\n";
    assert.equal(resolve(text, with_({ customEmoji: true })).out, "- body. Emoji render.\n");
    assert.equal(resolve(text, with_({ customEmoji: false })).out, "- body. Sent literally.\n");
  });

  it("tolerates surrounding whitespace and CRLF line endings", () => {
    const text = "a\r\n  <!--   if   reactions   -->  \r\nyes\r\n\t<!-- end -->\r\nb";
    assert.equal(resolve(text, with_({ reactions: true })).out, "a\r\nyes\r\nb");
    assert.equal(resolve(text, with_({ reactions: false })).out, "a\r\nb");
  });

  it("nests: an inner block renders only when every enclosing branch is active", () => {
    const text = [
      "<!-- if customEmoji -->",
      "emoji",
      "<!-- if reactions -->",
      "emoji+react",
      "<!-- else -->",
      "emoji-only",
      "<!-- end -->",
      "<!-- else -->",
      "no-emoji",
      "<!-- if reactions -->",
      "react-only",
      "<!-- end -->",
      "<!-- end -->",
      "",
    ].join("\n");
    assert.equal(resolve(text, with_({ customEmoji: true, reactions: true })).out, "emoji\nemoji+react\n");
    assert.equal(resolve(text, with_({ customEmoji: true, reactions: false })).out, "emoji\nemoji-only\n");
    assert.equal(resolve(text, with_({ customEmoji: false, reactions: true })).out, "no-emoji\nreact-only\n");
    assert.equal(resolve(text, with_({ customEmoji: false, reactions: false })).out, "no-emoji\n");
  });

  it("leaves ordinary comments that merely start with if/end untouched", () => {
    const text = "<!-- if you edit this, keep it short -->\n<!-- end of list -->\n<!-- If reactions -->\n";
    const { out, issues } = resolve(text);
    assert.equal(out, text);
    assert.deepEqual(issues, []);
  });

  it("an unknown key leaves the whole block out (both branches) and reports it", () => {
    const text = "a\n<!-- if reactionz -->\nx\n<!-- else -->\ny\n<!-- end -->\nb\n";
    const { out, issues } = resolve(text);
    assert.equal(out, "a\nb\n");
    assert.equal(issues.length, 1);
    assert.match(issues[0], /unknown condition "reactionz"/);
    assert.match(issues[0], /known: reactions, customEmoji/);
    assert.equal(resolve("<!-- if !nope -->\nx\n<!-- end -->\n").out, "");
  });

  it("stray else/end and a second else are removed with no effect", () => {
    const stray = resolve("a\n<!-- end -->\nb\n<!-- else -->\nc\n");
    assert.equal(stray.out, "a\nb\nc\n");
    assert.equal(stray.issues.length, 2);

    const twoElse = resolve("<!-- if reactions -->\nx\n<!-- else -->\ny\n<!-- else -->\nz\n<!-- end -->\n", with_({ reactions: false }));
    assert.equal(twoElse.out, "y\nz\n");
    assert.match(twoElse.issues[0], /second `<!-- else -->`/);
  });

  it("an if without end is ignored: its text renders as if unmarked", () => {
    const { out, issues } = resolve("a\n<!-- if reactions -->\nx\n<!-- else -->\ny\n", with_({ reactions: false }));
    assert.equal(out, "a\nx\ny\n");
    assert.equal(issues.length, 1);
    assert.match(issues[0], /has no `<!-- end -->`/);
  });

  it("an unclosed outer block does not disturb a well-formed inner one", () => {
    const text = "<!-- if customEmoji -->\nouter\n<!-- if reactions -->\ninner\n<!-- end -->\ntail\n";
    const { out } = resolve(text, with_({ customEmoji: false, reactions: false }));
    assert.equal(out, "outer\ntail\n");
  });

  it("never leaves a directive in the output, whatever the input", () => {
    const pieces = ["<!-- if reactions -->", "<!-- if !html -->", "<!-- if bogus -->", "<!-- else -->", "<!-- end -->", "text", "\n", " "];
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let round = 0; round < 500; round++) {
      let text = "";
      for (let i = 0; i < 12; i++) text += pieces[Math.floor(rand() * pieces.length)];
      for (const conditions of [ALL_PROMPT_CONDITIONS, promptConditionsFor(IRC_CAPS)]) {
        const out = resolveConditionalSections(text, conditions);
        assert.doesNotMatch(out, DIRECTIVE, `round ${round}: ${JSON.stringify(text)}`);
      }
    }
  });
});

describe("promptConditionsFor", () => {
  it("absent capabilities → every condition true", () => {
    assert.equal(promptConditionsFor(undefined), ALL_PROMPT_CONDITIONS);
    assert.ok(PROMPT_CONDITION_KEYS.every((key) => ALL_PROMPT_CONDITIONS[key]));
  });

  it("maps capability fields, with absent optional booleans as false", () => {
    const fake = promptConditionsFor(FAKE_CAPABILITIES);
    assert.equal(fake.reactions, false);
    assert.equal(fake.customEmoji, false);
    assert.equal(fake.attachments, true);
    assert.equal(fake.html, false);
  });

  it("IRC has no reactions, custom emoji, attachments, voice, HTML or history", () => {
    const irc = promptConditionsFor(IRC_CAPS);
    for (const key of ["reactions", "customEmoji", "attachments", "voiceMessages", "html", "history"] as const) {
      assert.equal(irc[key], false, key);
    }
  });

  it("Matrix and Discord render custom emoji in message bodies", () => {
    assert.equal(promptConditionsFor(MATRIX_CAPS).customEmoji, true);
    assert.equal(promptConditionsFor(DISCORD_CAPS).customEmoji, true);
    assert.equal(promptConditionsFor(MATRIX_CAPS).html, true);
    assert.equal(promptConditionsFor(DISCORD_CAPS).html, false);
  });
});

// ── The shipped templates ────────────────────────────────────────────────────

const TEMPLATES = path.resolve(import.meta.dirname, "..", "templates", "workspace");
const TEMPLATE_FILES = ["AGENTS.md", "TOOLS.md", "TAIL.md"];

describe("workspace templates", () => {
  it("contain only well-formed directives with known keys", async () => {
    for (const file of TEMPLATE_FILES) {
      const text = await readFile(path.join(TEMPLATES, file), "utf8");
      for (const conditions of [ALL_PROMPT_CONDITIONS, promptConditionsFor(IRC_CAPS)]) {
        const { out, issues } = resolve(text, conditions);
        assert.deepEqual(issues, [], file);
        assert.doesNotMatch(out, DIRECTIVE, file);
      }
    }
  });

  it("Matrix renders exactly the unconditional (every-condition-true) text", async () => {
    for (const file of TEMPLATE_FILES) {
      const text = await readFile(path.join(TEMPLATES, file), "utf8");
      assert.equal(resolve(text, promptConditionsFor(MATRIX_CAPS)).out, resolve(text).out, file);
    }
  });

  it("the full-capability render keeps today's emoji, reaction and media guidance verbatim", async () => {
    const tail = resolve(await readFile(path.join(TEMPLATES, "TAIL.md"), "utf8")).out;
    assert.ok(tail.includes(
      "## Style\n\n" +
      "- Prefer `:shortcode:` custom emoji or kaomoji over standard unicode emoji in message bodies.\n" +
      "- Kaomoji and custom emoji are welcome. Use them to add flavor and personality.\n" +
      "- Keep messages short unless length is warranted.\n" +
      "- Reactions are often better than replies. Prefer custom emoji.\n\n## Skills",
    ));
    const agents = resolve(await readFile(path.join(TEMPLATES, "AGENTS.md"), "utf8")).out;
    assert.ok(agents.includes(
      "- ASCII emoticons and kaomoji are allowed when they fit the mood.\n" +
      "- Reactions are encouraged and are often better than a reply.\n",
    ));
    assert.match(agents, /\n\n## Custom Emoji\n\n- Prefer custom emoji shortcodes[^\n]*\n- Custom emoji are learned[^\n]*\n- One reaction per message is usually enough\.\n\n## Memory, History, and Continuity/);
    const tools = resolve(await readFile(path.join(TEMPLATES, "TOOLS.md"), "utf8")).out;
    assert.ok(tools.includes(
      "- `message`: the text body. `:shortcode:` patterns resolve to custom emoji automatically.\n",
    ));
    assert.ok(tools.includes(
      "- `media`: workspace-relative file path or HTTP URL, uploaded as an attachment. `as_voice`: send audio as a voice message.\n",
    ));
    assert.ok(tools.includes(
      "- Long messages are chunked automatically. Custom HTML via `html` disables chunking and must fit the size limit.\n\n" +
      "## Reactions & Custom Emoji\n\n",
    ));
    assert.ok(tools.includes("Use this for `reply_to_id`, `react`, etc."));
    assert.ok(tools.includes("| Raw room history, or one event by id | `read_messages`"));
  });

  it("IRC renders no shortcode, reaction, upload, voice or HTML guidance", async () => {
    const irc = promptConditionsFor(IRC_CAPS);
    const all = (await Promise.all(TEMPLATE_FILES.map(async (file) =>
      resolve(await readFile(path.join(TEMPLATES, file), "utf8"), irc).out))).join("\n");
    assert.doesNotMatch(all, /Prefer `:shortcode:`|resolve to custom emoji|emoji_list|`react`|as_voice|`html`|read_messages|## Custom Emoji|## Reactions/);
    assert.match(all, /`:shortcode:` is sent as literal text/);
    assert.match(all, /kaomoji or ASCII emoticons/);
    assert.match(all, /There are no reactions here/);
    assert.match(all, /No uploads here/);
  });

  it("Discord keeps everything but the HTML sentence (it has no html parameter)", async () => {
    const tools = await readFile(path.join(TEMPLATES, "TOOLS.md"), "utf8");
    const discord = resolve(tools, promptConditionsFor(DISCORD_CAPS)).out;
    const full = resolve(tools).out;
    assert.equal(
      discord,
      full.replace(" Custom HTML via `html` disables chunking and must fit the size limit.", ""),
    );
    for (const file of ["AGENTS.md", "TAIL.md"]) {
      const text = await readFile(path.join(TEMPLATES, file), "utf8");
      assert.equal(resolve(text, promptConditionsFor(DISCORD_CAPS)).out, resolve(text).out, file);
    }
  });
});

// ── Loader + prompt assembly ────────────────────────────────────────────────

let tmpDir: string;
beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "miku-conditions-test-"));
});
afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

function trigger(): CanonicalChatEvent {
  return {
    id: "evt-1",
    externalId: "$evt1",
    timelineKey: "irc:acct:room:#chan",
    provider: "irc",
    role: "user",
    sender: { id: "alice", displayName: "Alice", isSelf: false },
    body: "hi",
    timestamp: Date.parse("2026-05-26T14:00:00.000Z"),
    receivedAt: Date.now(),
  } as CanonicalChatEvent;
}

describe("loadWorkspace conditions", () => {
  async function seed() {
    const marked = "intro\n<!-- if reactions -->\nREACT\n<!-- else -->\nWORDS\n<!-- end -->\n";
    await writeFile(path.join(tmpDir, "AGENTS.md"), `A ${marked}`);
    await writeFile(path.join(tmpDir, "TOOLS.md"), `T ${marked}`);
    await writeFile(path.join(tmpDir, "TAIL.md"), `TAIL ${marked}`);
    const inlined = path.join(tmpDir, "skills", "core");
    await mkdir(inlined, { recursive: true });
    await writeFile(path.join(inlined, "SKILL.md"), `---\nname: core\ndescription: core\nalways_loaded: true\n---\n\n${marked}`);
    const listed = path.join(tmpDir, "skills", "extra");
    await mkdir(listed, { recursive: true });
    await writeFile(path.join(listed, "SKILL.md"), `---\nname: extra\ndescription: extra things\n---\n\n${marked}`);
  }

  it("resolves files, tail and inlined skills; markers never reach the system prompt or satellite", async () => {
    await seed();
    const ws = await loadWorkspace(tmpDir, undefined, { conditions: promptConditionsFor(IRC_CAPS) });
    const prompt = renderSystemPrompt(ws);
    const satellite = renderSatelliteBlock({ timelineKey: "irc:acct:room:#chan", trigger: trigger(), activeSessions: [] }, ws);
    for (const text of [prompt, satellite]) {
      assert.doesNotMatch(text, /<!--/);
      assert.doesNotMatch(text, /REACT/);
      assert.match(text, /WORDS/);
    }
    assert.equal(ws.conditions?.reactions, false);
  });

  it("without conditions renders every branch-true text (today's behaviour)", async () => {
    await seed();
    const ws = await loadWorkspace(tmpDir);
    assert.equal(ws.files.get("AGENTS.md"), "A intro\nREACT\n");
    assert.equal(ws.tailContent, "TAIL intro\nREACT\n");
    assert.equal(ws.conditions, undefined);
  });

  it("load_skill resolves the skill body against the session's conditions", async () => {
    await seed();
    const ws = await loadWorkspace(tmpDir, undefined, { conditions: promptConditionsFor(IRC_CAPS) });
    const registry = new DynamicToolRegistry([{ name: "send_message" } as AgentTool], ["send_message"]);
    const tool = createLoadSkillTool({
      workspaceRoot: tmpDir,
      skills: ws.skills,
      getRegistry: () => registry,
      sessionId: "s1",
      conditions: ws.conditions,
    });
    const result = await tool.execute("t1", { name: "extra" });
    const text = (result.content[0] as { type: "text"; text: string }).text;
    assert.match(text, /WORDS/);
    assert.doesNotMatch(text, /REACT|<!--/);
  });

  it("logs each distinct marker problem once per process", async () => {
    await writeFile(path.join(tmpDir, "AGENTS.md"), "x\n<!-- if nonsuch -->\ny\n<!-- end -->\n");
    const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const logger = { warn: (message: string, fields?: Record<string, unknown>) => warnings.push({ message, fields }) };
    const first = await loadWorkspace(tmpDir, undefined, { conditions: ALL_PROMPT_CONDITIONS, logger });
    await loadWorkspace(tmpDir, undefined, { conditions: ALL_PROMPT_CONDITIONS, logger });
    assert.equal(first.files.get("AGENTS.md"), "x\n");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].message, "workspace_condition_marker_invalid");
    assert.equal(warnings[0].fields?.file, "AGENTS.md");
    assert.match(String(warnings[0].fields?.issue), /unknown condition "nonsuch"/);
  });
});

describe("AgentSessionFactory per-session conditions", () => {
  it("resolves conditions from the session timeline's provider capabilities", () => {
    const seen: string[] = [];
    const factory = new AgentSessionFactory({
      config: { agent: { session_types: {} } } as unknown as AppConfig,
      contextBuilder: {} as never,
      getActiveSessions: () => [],
      resolveProviderCapabilities: (key) => {
        seen.push(key);
        return key.startsWith("irc:") ? IRC_CAPS : key.startsWith("matrix:") ? MATRIX_CAPS : undefined;
      },
    });
    const optionsFor = (key: string) =>
      (factory as unknown as { workspaceLoadOptions(key: string): { conditions: PromptConditions } }).workspaceLoadOptions(key).conditions;
    assert.equal(optionsFor("irc:acct:room:#chan").reactions, false);
    assert.equal(optionsFor("matrix:acct:room:!r:example.org").reactions, true);
    assert.equal(optionsFor("unknown:acct:room:x"), ALL_PROMPT_CONDITIONS);
    assert.deepEqual(seen, ["irc:acct:room:#chan", "matrix:acct:room:!r:example.org", "unknown:acct:room:x"]);
  });
});
