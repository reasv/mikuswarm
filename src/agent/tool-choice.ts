/**
 * Model-scoped forced tool calls (`[models.<name>].tool_choice = "required"`).
 *
 * Some models end a turn with plain text instead of calling `send_message`,
 * even though text is never delivered (ARCHITECTURE.md §8 "Turn contract").
 * Where the provider accepts it, `tool_choice = "required"` removes that
 * failure at the API: every response must contain a tool call, so a turn can
 * only end through `send_message` or `no_reply`.
 *
 * The transform is applied per serving fallback member through the onPayload
 * hook (gated on `compat.toolChoice`, set in `createModelFromConfig`), and only
 * to a request whose tools include `no_reply`: a session without that tool has
 * no call that ends a turn silently, so forcing a call there could never end.
 * That covers every chat session and leaves background sessions (summaries,
 * diary) untouched.
 */

declare module "@earendil-works/pi-ai" {
  interface OpenAICompletionsCompat {
    /** "required" = this member sends `tool_choice: "required"` on send-contract requests. */
    toolChoice?: "required";
  }
  interface OpenAIResponsesCompat {
    /** "required" = this member sends `tool_choice: "required"` on send-contract requests. */
    toolChoice?: "required";
  }
}

/** The tool whose presence marks a request as one a tool call can always end. */
const SILENT_ENDING_TOOL = "no_reply";

/** Wire APIs whose `tool_choice` takes the string "required". */
const REQUIRED_TOOL_CHOICE_APIS: ReadonlySet<string> = new Set(["openai-completions", "openai-responses"]);

/** The name of a wire tool: Chat Completions nests it under `function`, Responses does not. */
function wireToolName(tool: unknown): string | undefined {
  if (!tool || typeof tool !== "object") return undefined;
  const t = tool as { name?: unknown; function?: { name?: unknown } };
  if (typeof t.name === "string") return t.name;
  return typeof t.function?.name === "string" ? t.function.name : undefined;
}

/**
 * Set `tool_choice: "required"` on a request payload when its tools include
 * `no_reply`. Returns a new object; any other payload is returned unchanged.
 */
export function applyRequiredToolChoice(payload: Record<string, unknown>): Record<string, unknown> {
  const tools = payload["tools"];
  if (!Array.isArray(tools) || !tools.some((tool) => wireToolName(tool) === SILENT_ENDING_TOOL)) return payload;
  return { ...payload, tool_choice: "required" };
}

/**
 * Build the onPayload injector. Gates on the serving member's descriptor
 * (`compat.toolChoice === "required"`) and its wire API, so a fallback member
 * without the option passes its payloads through unchanged.
 */
export function makeToolChoiceInjector(): (payload: unknown, model: unknown) => unknown {
  return (payload: unknown, model: unknown): unknown => {
    const m = model as { api?: unknown; compat?: Record<string, unknown> } | undefined;
    if (m?.compat?.["toolChoice"] !== "required") return payload;
    if (typeof m.api !== "string" || !REQUIRED_TOOL_CHOICE_APIS.has(m.api)) return payload;
    if (!payload || typeof payload !== "object") return payload;
    return applyRequiredToolChoice(payload as Record<string, unknown>);
  };
}
