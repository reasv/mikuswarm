import type { ProviderCapabilities } from "../types.js";

/**
 * Capability-conditional sections in workspace prompt files (ARCHITECTURE.md §9a
 * "Conditional sections").
 *
 * One agent can serve several platforms, and the same instruction text is not
 * right on all of them: `:shortcode:` custom emoji and reactions are native on
 * some chat providers and simply absent on others. A workspace file therefore
 * marks platform-specific text with HTML-comment directives, resolved per session
 * against the session provider's {@link ProviderCapabilities}:
 *
 * ```
 * <!-- if reactions -->
 * Reactions are often better than replies.
 * <!-- else -->
 * There are no reactions here; a few words or no_reply instead.
 * <!-- end -->
 * ```
 *
 * Grammar (case-sensitive, one directive per comment):
 *   - `<!-- if KEY -->` / `<!-- if !KEY -->` open a block (KEY is one identifier),
 *   - `<!-- else -->` switches to the other branch (optional, at most one),
 *   - `<!-- end -->` closes the innermost open block. Blocks nest.
 *
 * Any other HTML comment (`<!-- if you edit this… -->`, `<!-- end of list -->`)
 * is ordinary text and passes through untouched, exactly as before.
 *
 * Directives never reach the model: a directive alone on its line is removed with
 * the whole line (so a block whose condition holds renders byte-identical to the
 * same file without the directive lines); an inline one is cut in place.
 *
 * Fail safe — resolution never throws:
 *   - an unknown KEY renders nothing for the whole block (both branches);
 *   - an unmatched `else` / `end`, a second `else`, or an `if` with no `end` is
 *     removed and has no effect (its text renders as if the directive were absent);
 *   - every such problem is reported through `onIssue` (the loader logs each
 *     distinct one once per process).
 */

/** Resolved truth value of every known condition key for one session. */
export type PromptConditions = Readonly<Record<PromptConditionKey, boolean>>;

/**
 * Known condition keys and how each derives from {@link ProviderCapabilities}.
 * Names match the capability field they read wherever one maps 1:1; the derived
 * ones (`attachments`, `html`, `markdown`) are named for what the text promises.
 */
const CONDITION_EVALUATORS = {
  /** The `react` / `emoji_list` / `list_reactions` tools exist. */
  reactions: (c: ProviderCapabilities) => c.reactions === true,
  /** `:shortcode:` in an outbound message body renders as a custom emoji. */
  customEmoji: (c: ProviderCapabilities) => c.customEmoji === true,
  /** `send_message` can attach files (`media`). */
  attachments: (c: ProviderCapabilities) => c.maxAttachmentsPerMessage > 0,
  /** `send_message` can send audio as a voice message (`as_voice`). */
  voiceMessages: (c: ProviderCapabilities) => c.voiceMessages,
  /** Outbound messages take an HTML body (`send_message` `html`). */
  html: (c: ProviderCapabilities) => c.formatting === "html",
  /** Outbound messages render Markdown. */
  markdown: (c: ProviderCapabilities) => c.formatting === "markdown",
  edits: (c: ProviderCapabilities) => c.edits,
  deletes: (c: ProviderCapabilities) => c.deletes,
  pins: (c: ProviderCapabilities) => c.pins,
  pollCreate: (c: ProviderCapabilities) => c.pollCreate,
  pollVote: (c: ProviderCapabilities) => c.pollVote,
  threads: (c: ProviderCapabilities) => c.threads,
  history: (c: ProviderCapabilities) => c.history,
  /** Users have profile pictures; the `avatar` tool exists (§10 "Avatar tool"). */
  avatars: (c: ProviderCapabilities) => c.avatars === true,
} satisfies Record<string, (caps: ProviderCapabilities) => boolean>;

export type PromptConditionKey = keyof typeof CONDITION_EVALUATORS;

/** Every known condition key, in declaration order. */
export const PROMPT_CONDITION_KEYS = Object.keys(CONDITION_EVALUATORS) as PromptConditionKey[];

/**
 * Every condition true: the render used when a session's provider is unknown (a
 * timeline that maps to no registered provider, a test, an internal build). It is
 * what each template said before conditional sections existed.
 */
export const ALL_PROMPT_CONDITIONS: PromptConditions = Object.freeze(
  Object.fromEntries(PROMPT_CONDITION_KEYS.map((key) => [key, true])) as Record<PromptConditionKey, boolean>,
);

/** Resolve the condition set for a session's provider; absent → {@link ALL_PROMPT_CONDITIONS}. */
export function promptConditionsFor(caps: ProviderCapabilities | undefined): PromptConditions {
  if (!caps) return ALL_PROMPT_CONDITIONS;
  return Object.freeze(
    Object.fromEntries(
      PROMPT_CONDITION_KEYS.map((key) => [key, CONDITION_EVALUATORS[key](caps)]),
    ) as Record<PromptConditionKey, boolean>,
  );
}

function isKnownKey(key: string): key is PromptConditionKey {
  return Object.prototype.hasOwnProperty.call(CONDITION_EVALUATORS, key);
}

/**
 * One directive comment. Only these exact shapes are directives; every other
 * comment is text. `if` takes exactly one identifier, optionally negated.
 */
const DIRECTIVE_RE = /<!--[ \t]*(?:if[ \t]*(!)?[ \t]*([A-Za-z][A-Za-z0-9_]*)|(else)|(end))[ \t]*-->/g;

interface Directive {
  kind: "if" | "else" | "end";
  negate: boolean;
  key: string;
  /** Removal range in the source (the directive, or its whole line). */
  start: number;
  end: number;
  /** For a matched `if`: the indices of its `else` (or -1) and `end` directives. */
  elseAt: number;
  endAt: number;
  /** False for a directive dropped as malformed (removed, no effect). */
  valid: boolean;
}

/**
 * Resolve the conditional sections of one workspace prompt file.
 *
 * Pure and total: returns `text` unchanged (same string) when it contains no
 * directive, never throws, and never leaves a directive in its output.
 *
 * @param onIssue called once per problem found in this text (unknown key,
 *   unmatched directive); the caller dedupes and logs.
 */
export function resolveConditionalSections(
  text: string,
  conditions: PromptConditions,
  onIssue?: (issue: string) => void,
): string {
  if (!text.includes("<!--")) return text;

  const directives: Directive[] = [];
  DIRECTIVE_RE.lastIndex = 0;
  for (let match = DIRECTIVE_RE.exec(text); match !== null; match = DIRECTIVE_RE.exec(text)) {
    const [whole, bang, key, elseWord] = match;
    const range = lineRange(text, match.index, match.index + whole.length);
    directives.push({
      kind: key !== undefined ? "if" : elseWord !== undefined ? "else" : "end",
      negate: bang === "!",
      key: key ?? "",
      start: range.start,
      end: range.end,
      elseAt: -1,
      endAt: -1,
      valid: true,
    });
  }
  if (directives.length === 0) return text;

  // Pass 1: pair every `if` with its `else` / `end`; anything unpaired is invalid.
  const stack: number[] = [];
  directives.forEach((directive, index) => {
    if (directive.kind === "if") {
      stack.push(index);
      return;
    }
    const open = stack.length > 0 ? directives[stack[stack.length - 1]] : undefined;
    if (directive.kind === "else") {
      if (!open) {
        directive.valid = false;
        onIssue?.("`<!-- else -->` outside any `<!-- if … -->` block was ignored");
      } else if (open.elseAt !== -1) {
        directive.valid = false;
        onIssue?.(`second \`<!-- else -->\` in the \`if ${open.negate ? "!" : ""}${open.key}\` block was ignored`);
      } else {
        open.elseAt = index;
      }
      return;
    }
    if (!open) {
      directive.valid = false;
      onIssue?.("`<!-- end -->` without an open `<!-- if … -->` was ignored");
      return;
    }
    open.endAt = index;
    stack.pop();
  });
  for (const index of stack) {
    const open = directives[index];
    open.valid = false;
    if (open.elseAt !== -1) directives[open.elseAt].valid = false;
    onIssue?.(`\`<!-- if ${open.negate ? "!" : ""}${open.key} -->\` has no \`<!-- end -->\`; the marker was ignored`);
  }
  for (const directive of directives) {
    if (directive.kind === "if" && directive.valid && !isKnownKey(directive.key)) {
      onIssue?.(
        `unknown condition "${directive.key}" — the block was left out (known: ${PROMPT_CONDITION_KEYS.join(", ")})`,
      );
    }
  }

  // Pass 2: emit text between directives while every enclosing branch is active.
  // `active` holds one boolean per open valid block: whether its current branch renders.
  const active: boolean[] = [];
  const kinds: Array<{ value: boolean; unknown: boolean }> = [];
  let out = "";
  let cursor = 0;
  let rendering = true;
  for (const directive of directives) {
    if (rendering && directive.start > cursor) out += text.slice(cursor, directive.start);
    cursor = Math.max(cursor, directive.end);
    if (!directive.valid) continue;
    if (directive.kind === "if") {
      const unknown = !isKnownKey(directive.key);
      const value = unknown ? false : conditions[directive.key as PromptConditionKey] !== directive.negate;
      kinds.push({ value, unknown });
      active.push(value);
    } else if (directive.kind === "else") {
      const top = kinds[kinds.length - 1];
      active[active.length - 1] = top.unknown ? false : !top.value;
    } else {
      kinds.pop();
      active.pop();
    }
    rendering = active.every(Boolean);
  }
  if (rendering && cursor < text.length) out += text.slice(cursor);
  return out;
}

/**
 * The span to delete for a directive at `[start, end)`: the whole line, newline
 * included, when nothing but whitespace shares the line with it; otherwise just
 * the directive itself.
 */
function lineRange(text: string, start: number, end: number): { start: number; end: number } {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const newline = text.indexOf("\n", end);
  const lineEnd = newline === -1 ? text.length : newline;
  if (/^[ \t\r]*$/.test(text.slice(lineStart, start)) && /^[ \t\r]*$/.test(text.slice(end, lineEnd))) {
    return { start: lineStart, end: newline === -1 ? text.length : newline + 1 };
  }
  return { start, end };
}
