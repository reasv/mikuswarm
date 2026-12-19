import {
  Type,
  type ObjectOptions,
  type Static,
  type TObject,
  type TProperties,
} from "@sinclair/typebox";

/**
 * Strict object schema: unknown keys FAIL validation at load (review issue #29,
 * decision E). Every fixed-shape object in the config tree is built with this
 * helper so a misspelled or stale key (e.g. `enrichment.fetch_concurrency`)
 * fail-fasts with a path-naming error instead of being silently ignored.
 *
 * Dictionary-shaped sections — `Type.Record(...)` like `[models.*]`,
 * `[agent.session_types.*]`, `[rate_limits.llm.*]`, `[matrix.accounts.*]`,
 * `[mcp.servers.*]` — deliberately keep arbitrary keys at the dictionary level;
 * only their VALUE schemas are strict.
 */
function StrictObject<T extends TProperties>(properties: T, options: ObjectOptions = {}): TObject<T> {
  return Type.Object(properties, { ...options, additionalProperties: false });
}

const SessionTypeSchema = StrictObject({
  workspace_files: Type.Optional(Type.Array(Type.String())),
  tail_file: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  session_instruction: Type.Optional(Type.String()),
  tools: Type.Optional(Type.Array(Type.String())),
  // Per-session-type opt-in/out of dynamic tool loading (spec
  // DYNAMIC-TOOL-LOADING §4). Unset default: dynamic applies only to session
  // types WITHOUT an explicit `tools` allowlist (a hand-picked set is already
  // the operator's chosen full set). true forces deferral on; false forces the
  // full catalog immediate. Inert while [agent.tools.dynamic].enabled is false.
  tools_dynamic: Type.Optional(Type.Boolean()),
  skills: Type.Optional(
    Type.Union([
      Type.Literal("all"),
      Type.Literal("none"),
      Type.Array(Type.String()),
    ]),
  ),
  // Model key from the `models` record. Defaults to "default".
  model: Type.Optional(Type.String()),
  // LLM-scheduler priority class (spec CONCURRENCY-AND-RATE-LIMITING §9.3).
  // Priority attaches to the session type (the workload), NOT the model: two
  // session types can share one model/budget yet differ in urgency. Built-in
  // defaults (src/agent/scheduler.ts defaultPriorityForSessionType): default →
  // interactive, proactive → proactive, summarize/condense → background,
  // diary → background_low; unknown types → interactive.
  priority: Type.Optional(Type.Union([
    Type.Literal("interactive"),
    Type.Literal("proactive"),
    Type.Literal("background"),
    Type.Literal("background_low"),
  ])),
  // Per-session-type runaway loop-breakers (ARCHITECTURE.md §9c, §4). When set,
  // they override the global `agent.sessions.max_tool_calls` for sessions of this
  // type and add a turn-count cap. NOT a wall-clock timeout — purely a guard
  // against a degenerate loop. Worker session types (summarize/condense/diary)
  // set these to sane defaults; chat sessions leave them unset (unbounded, falling
  // back to the global cap).
  max_tool_calls: Type.Optional(Type.Integer({ minimum: 1 })),
  max_turns: Type.Optional(Type.Integer({ minimum: 1 })),
  // Per-session-type context-token ceiling — an ARTIFICIAL, tighter OVERRIDE
  // layered on the model's `context_window` (spec CONTEXT-LIMIT-UNIFICATION
  // §2.2/U2). Effective ceiling = `min(context_window, max_context_tokens)`,
  // considering the override only when set — a session type can only TIGHTEN the
  // model ceiling, never raise it. Enforced on ACTUALS (last committed request's
  // provider-reported context size), never estimates; the first request of a
  // session is never blocked locally. Unset = the model's `context_window` is the
  // ceiling (always enforced — never unbounded). Worker session types
  // (summarize/condense/diary) set a conservative value to bound a runaway
  // session; interactive types leave it unset and inherit `context_window`.
  // Cross-field validated at app wiring (must not exceed the resolved model's
  // `context_window`). The name (vs `context_window`) deliberately signals
  // "artificial tightening," not a model property.
  max_context_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
  // Per-session-type USD cost ceiling (spec SESSION-COST-LIMITS §3) — an OVERRIDE
  // of the global `agent.max_session_cost_usd`. Set = wins; unset = inherits the
  // global default (or unlimited when that is also unset). Counts BOTH lanes:
  // agent-loop cost + this session's tool-use cost (`tool_invocations`); captioning
  // is excluded (pool-scoped). Enforced per-session-run on actuals; the first
  // request is never blocked locally. `0` disables the cap for this type even when
  // a global default is set.
  max_session_cost_usd: Type.Optional(Type.Number({ minimum: 0 })),
  // Per-model model-prompt overrides for this session type (ARCHITECTURE.md §8
  // "Model prompts"). Key: a `[models.*]` logical id, or "*" for every model not
  // listed. Value: a `[model_prompts.*]` profile name, or "none" for no model
  // prompt. Beats the model block's own `model_prompt`. Cross-checked at load.
  model_prompts: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.String({ minLength: 1 }))),
});

/**
 * One position of a model-prompt profile: exactly one source (cross-checked at
 * load). `file` is relative to the config directory (made absolute at load);
 * `workspace_file` is relative to the serving agent's workspace root.
 */
const ModelPromptSourceSchema = StrictObject({
  text: Type.Optional(Type.String()),
  file: Type.Optional(Type.String({ minLength: 1 })),
  workspace_file: Type.Optional(Type.String({ minLength: 1 })),
});

/** A named model-prompt profile (`[model_prompts.<name>]`, ARCHITECTURE.md §8 "Model prompts"). */
const ModelPromptProfileSchema = StrictObject({
  // Prepended to the system prompt: the first bytes of the context.
  preamble: Type.Optional(ModelPromptSourceSchema),
  // Appended to the satellite's tail instructions, before <session_instruction>.
  tail: Type.Optional(ModelPromptSourceSchema),
});

const DiarySchema = StrictObject({
  // When false, the diary worker pool does not drain — level-1 summaries still
  // accumulate `diary_status='pending'` and flush if it is later enabled.
  enabled: Type.Optional(Type.Boolean()),
  worker_count: Type.Optional(Type.Integer({ minimum: 1 })),
  max_retries: Type.Optional(Type.Integer({ minimum: 0 })),
  // The new-section token cap enforced per-edit by the diary tool (§8/§8c).
  per_session_budget_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
  // Token ceiling for the recent-memory window (§9a/§10a), shared by the diary
  // session's continuity context and the chat-side recent-diary surfacing layer.
  recency_max_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
  // N most recent EXISTING day files at/before the anchor day to surface (§9a).
  recency_file_count: Type.Optional(Type.Integer({ minimum: 1 })),
});

const SummarizationSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  worker_count: Type.Optional(Type.Integer({ minimum: 1 })),
  generation_threshold_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
  leaf_input_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
  leaf_target_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
  condense_fanout: Type.Optional(Type.Integer({ minimum: 2 })),
  condense_target_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
  summary_max_overage_factor: Type.Optional(Type.Number({ minimum: 1 })),
  // NOTE: summary_wait_timeout_ms was removed with wait-or-omit (spec
  // CONCURRENCY-AND-RATE-LIMITING §7.2): a build now waits until the covering
  // job is terminal — bounded by the job's own retries, not a wall clock.
  max_retries: Type.Optional(Type.Integer({ minimum: 0 })),
  label_cache_ttl_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // Budget-driven eager condensation (spec SUMMARY-LAYER-BUDGET §7).
  // eager_condense_min_children: bootstrap only — minimum run length before a
  // partial-fanout parent is minted (absorption can absorb a single block). 2
  // (default) rejects 1-child "condensations" that are just paraphrases. Bounded
  // 2..condense_fanout; relative upper bound validated at load.
  eager_condense_min_children: Type.Optional(Type.Integer({ minimum: 2 })),
  // eager_absorb_max_children: cap on how many level-n children a regenerated
  // parent P′ may have. 0 = auto (2 × condense_fanout). Bounded
  // condense_fanout..4 × condense_fanout (relative bounds at load).
  eager_absorb_max_children: Type.Optional(Type.Integer({ minimum: 0 })),
});

// Chat-history search & recap tools (ARCHITECTURE.md §9e). The FTS index is always
// built; these knobs tune the absence-gap detection ("since I was gone") and recap's
// summary token budget. Optional — defaults fall back to the shared constants.
//
// Upper bound for the absence-window knobs. Mirrors HORIZON_MS in
// src/search/absence.ts (the absence resolver's look-back window); duplicated here as
// a literal to avoid a config → search module dependency. 30 days in ms.
const SEARCH_HORIZON_MS = 30 * 24 * 60 * 60 * 1000;
const SearchSchema = StrictObject({
  // Numeric knobs carry both minimum AND maximum bounds (review issue #7), mirroring
  // [retrieval]: an unbounded value degrades silently rather than failing fast at
  // load. The two *_ms fields are capped at SEARCH_HORIZON_MS (30 days) — the absence
  // resolver only ever scans that far back (src/search/absence.ts HORIZON_MS), so a
  // larger gap/lookback is meaningless. recap_budget_tokens is the live risk: it
  // bypasses recap's own bounded max_tokens arg and flows straight into summary
  // coverage selection (src/search/coverage.ts), so a fat-fingered value would bloat
  // recap output with no cap; its maximum mirrors [retrieval] auto.max_tokens (100k).
  //
  // Inter-message gap (ms) above which a user counts as having been "away" — the
  // boundary for recap / search_messages since_user_absence.
  absence_gap_ms: Type.Optional(Type.Integer({ minimum: 60_000, maximum: SEARCH_HORIZON_MS })),
  // Fallback recap/absence window (ms) when a user has no messages in the horizon.
  default_lookback_ms: Type.Optional(Type.Integer({ minimum: 60_000, maximum: SEARCH_HORIZON_MS })),
  // Token budget for the summaries recap returns before coarsening to higher levels.
  recap_budget_tokens: Type.Optional(Type.Integer({ minimum: 200, maximum: 100_000 })),
  // Summary search & expansion (§9e "Summary search"). Bounds the expand_summary tool's
  // output — both knobs are safety caps on a single drill-down, so they carry min+max
  // like the others (an unbounded expansion of a high-level summary could fan out into
  // hundreds of events).
  summaries: Type.Optional(
    StrictObject({
      // Max rendered tokens one expand_summary call accumulates before it stops and
      // reports how many constituents were omitted. Default 4000; max mirrors
      // recap_budget_tokens (100k) as the ceiling on a single tool's output.
      expand_token_cap: Type.Optional(Type.Integer({ minimum: 200, maximum: 100_000 })),
      // Max tiers a single expand_summary call may auto-recurse. Default 3; a hard cap
      // keeps a deep drill from blowing up regardless of the per-call `depth` arg.
      expand_max_depth: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })),
    }),
  ),
});

// Passive reaction surfacing (ARCHITECTURE.md §9f). All optional; defaults ship in
// 00-defaults.toml. `enabled` is the master switch for both ingest and the two views.
const ReactionsSchema = StrictObject({
  // Master switch: persist inbound reactions AND surface them in context.
  enabled: Type.Optional(Type.Boolean()),
  // View A: deduped key×count on rich-tier messages.
  show_aggregates: Type.Optional(Type.Boolean()),
  // View B: chronological discrete reaction lines.
  show_discrete: Type.Optional(Type.Boolean()),
  // View B target filter: true = only reactions to the assistant's own messages;
  // false also surfaces reactions to anyone's recent messages. The
  // discrete_other_horizon_messages knob below applies ONLY to those non-self
  // (inter-user) lines — it keeps cross-user reaction chatter tighter than the
  // bot-directed lines.
  discrete_assistant_only: Type.Optional(Type.Boolean()),
  // View B horizon: 0 = the whole rich tier; >0 = only the last N rich messages
  // produce discrete lines. Bounded (mirrors the [search] min/max convention) so a
  // fat-fingered value can't silently degrade.
  discrete_horizon_messages: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
  // View B horizon for NON-self (inter-user) targets, applied independently of
  // discrete_horizon_messages so cross-user reactions can be clamped to just the
  // conversationally-live edge (the reactions that become topics are on recent
  // messages). 0 = whole rich tier; >0 = last N rich messages. Inert while
  // discrete_assistant_only is true (no non-self targets exist).
  discrete_other_horizon_messages: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
  // View B episode splitting: a coalesced (target, emoji) reaction is split into
  // separate lines across a "seam" so temporally-distinct reaction bursts land at
  // their own point in the timeline instead of all at the latest reaction. Between
  // two consecutive reactions to the same message: 0 messages in between → never
  // split; ≥ discrete_split_messages messages in between → split (the conversation
  // moved on); 1..N-1 in between → split only if more than discrete_split_minutes
  // elapsed (so the later reaction reads as happening *after* the intervening msgs).
  // Applies to all View B lines (self and inter-user). Both bounded.
  discrete_split_messages: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
  discrete_split_minutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
  // More than this many senders on one reaction → first 4 + "(and N others)".
  // Minimum 4 (the shown-name count) so "(and N others)" can never go negative.
  discrete_name_cap: Type.Optional(Type.Integer({ minimum: 4, maximum: 1_000 })),
});

// Memory retrieval — hybrid lexical+semantic search over `memory/*.md`, plus
// auto-retrieval injected per trigger (ARCHITECTURE.md §9d). Optional so existing
// configs stay valid; `enabled` is the master switch for the whole index.
const RetrievalEmbeddingRemoteSchema = StrictObject({
  // Unified registry (spec MODEL-FALLBACK §2.3): `[models.*]` block name for the
  // embeddings endpoint — connection (endpoint/id/api_key), rate-limit group, and
  // cost (its `cost.input` is the USD/1M-input-token rate) live on the referenced
  // block. The old inline id/endpoint/api_key/rate_limit_group/cost_per_mtok are
  // gone. NOTE: a `fallback` chain on the referenced model must produce
  // VECTOR-COMPATIBLE embeddings (same `dim` AND embedding space) — the dim check
  // rejects a wrong-width member, but a same-dim different-space model would
  // silently corrupt the cache/index; in practice point fallback at the same
  // model on a different endpoint.
  model: Type.String({ minLength: 1 }),
  // REQUIRED when remote is active — governs the vector index width (§5a/§6).
  dim: Type.Integer({ minimum: 1 }),
  // Chars-per-token estimate used to price a response that omits a token count
  // (§9). Defaults to 4 when unset.
  chars_per_token: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
});

// Primary embedder (ARCHITECTURE.md §9d "Two vector indexes"): an optional
// second vector index served by a GPU or API embedder; the built-in index
// keeps being maintained and serves whenever the primary does not answer in
// time. `model` names a [models.*] block with an OpenAI-compatible
// /embeddings endpoint; its fallback members must serve the SAME model.
const RetrievalEmbeddingPrimarySchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  model: Type.String({ minLength: 1 }),
  dim: Type.Integer({ minimum: 1 }),
  // Query-embed deadline; past it the query uses the built-in index. Default 1000.
  timeout_ms: Type.Optional(Type.Integer({ minimum: 50, maximum: 60_000 })),
  // Diary text derives from user messages: a remote embedder must be ZDR or
  // self-hosted, and the operator says which (one of the two is required).
  zdr: Type.Optional(Type.Boolean()),
  self_hosted: Type.Optional(Type.Boolean()),
  chars_per_token: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
  // Text prepended to the query / to each document before embedding, for models
  // trained with instructions (Qwen3-Embedding, EmbeddingGemma). Both are part
  // of the primary index's model id, so changing either re-embeds. Default "".
  query_prefix: Type.Optional(Type.String()),
  document_prefix: Type.Optional(Type.String()),
});

const RetrievalEmbeddingSchema = StrictObject({
  // Active-model resolution (§5a): 'remote' if the [remote] block is set, else the
  // bundled 'local' ONNX model (the zero-config default + safety net).
  provider: Type.Optional(Type.Union([Type.Literal("local"), Type.Literal("remote")])),
  local: Type.Optional(
    StrictObject({
      model: Type.Optional(Type.String({ minLength: 1 })),
      dim: Type.Optional(Type.Integer({ minimum: 1 })),
      // Override the model's built-in query/passage prefixes ("" = none). Changing
      // either changes the vectors, so the index re-embeds (§9d).
      query_prefix: Type.Optional(Type.String()),
      passage_prefix: Type.Optional(Type.String()),
    }),
  ),
  remote: Type.Optional(RetrievalEmbeddingRemoteSchema),
  primary: Type.Optional(RetrievalEmbeddingPrimarySchema),
});

// One provider of a re-ranking or late-interaction chain (ARCHITECTURE.md §9d).
// `remote`: an HTTP inference server or API; `local`: in process on the ONNX
// runtime the built-in embedder uses.
const RetrievalModelProviderSchema = StrictObject({
  kind: Type.Union([Type.Literal("remote"), Type.Literal("local")]),
  // false = skipped without waiting for a failure (reload the config to apply).
  enabled: Type.Optional(Type.Boolean()),
  // remote: base URL; the provider POSTs to `${endpoint}${path}`.
  endpoint: Type.Optional(Type.String({ minLength: 1 })),
  path: Type.Optional(Type.String()),
  api_key: Type.Optional(Type.String()),
  // remote: the model id sent on the wire; local: a Hugging Face repo id whose
  // files are downloaded once into the data dir. Late interaction: the model
  // this provider serves (must be the index's model or of its family).
  model: Type.Optional(Type.String({ minLength: 1 })),
  // Required for every remote provider: one of the two must be true.
  zdr: Type.Optional(Type.Boolean()),
  self_hosted: Type.Optional(Type.Boolean()),
  // remote re-rankers: "documents" ({ model, query, documents }, the Cohere/Jina
  // /vLLM/Infinity/llama.cpp shape, default) or "texts" ({ query, texts }, TEI).
  request_format: Type.Optional(Type.Union([Type.Literal("documents"), Type.Literal("texts")])),
  // remote re-rankers with request_format "documents": OpenRouter
  // provider-routing preferences, sent verbatim as the request's top-level
  // `provider` object (e.g. { zdr = true } so OpenRouter routes only to
  // zero-data-retention endpoints). Unset = no `provider` object is sent.
  openrouter_routing: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  // Per-member call deadline; unset = the stage's timeout_ms.
  timeout_ms: Type.Optional(Type.Integer({ minimum: 50, maximum: 120_000 })),
  // Re-rankers: score at most this many of the ranked candidates (the first in
  // recall order; person-cued passages are always scored), so a slow member
  // such as a CPU fallback stays within its deadline. The unscored candidates
  // rank after the scored ones. Unset = every candidate.
  max_documents: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
  // Calibrated cutoff of THIS provider's scores (scores differ across models).
  min_score: Type.Optional(Type.Number()),
  // Re-rankers: a ranked passage this provider scores below this (or leaves
  // unscored) is cut before the memory judge, so the decision model is not paid
  // to reject what the cross-encoder already ranks as unrelated. Person-cued
  // passages are never cut by it. Unset = no floor.
  judge_min_score: Type.Optional(Type.Number()),
  // local: a directory holding the model files instead of a download.
  model_dir: Type.Optional(Type.String({ minLength: 1 })),
  // local: pin the Hugging Face download to this commit (40 hex chars); unset = main.
  revision: Type.Optional(Type.String({ pattern: "^[0-9a-f]{40}$" })),
  // local: expected sha256 per model file, e.g. { "onnx/model.onnx" = "<64 hex>" };
  // a download or model_dir file that does not match is refused.
  sha256: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.String({ pattern: "^[0-9a-f]{64}$" }))),
  // local: the ONNX file inside the repo / directory. Default "onnx/model.onnx".
  onnx_file: Type.Optional(Type.String({ minLength: 1 })),
  // local: input token limit (query + passage). Default 512.
  max_tokens: Type.Optional(Type.Integer({ minimum: 16, maximum: 32_768 })),
  // Texts per request / forward pass. Default 16.
  batch_size: Type.Optional(Type.Integer({ minimum: 1, maximum: 1024 })),
  // Late interaction, local: prefixes the model was trained with (e.g. ColBERT's markers).
  query_prefix: Type.Optional(Type.String()),
  document_prefix: Type.Optional(Type.String()),
  // Late interaction, remote: the request field naming the input side
  // ("input_type" with values "query"/"document" by default; "" to omit).
  input_type_field: Type.Optional(Type.String()),
});

const RetrievalRerankSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  // Providers tried in order; health and fallover as for chat models.
  chain: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // Survivors passed to the decision model. Default 8.
  top_n: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  // Per-member deadline; a slow member falls over to the next. Default 1500.
  timeout_ms: Type.Optional(Type.Integer({ minimum: 50, maximum: 120_000 })),
  // "request" (default): the trigger text and its reply target, each with its
  // speaker. "conversation": that plus the last three messages.
  query: Type.Optional(Type.Union([Type.Literal("request"), Type.Literal("conversation")])),
  // The query is clipped to this. Default 1200.
  query_max_chars: Type.Optional(Type.Integer({ minimum: 50, maximum: 20_000 })),
  providers: Type.Optional(Type.Record(Type.String({ minLength: 1 }), RetrievalModelProviderSchema)),
});

const RetrievalLateSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  // The document-side model; the token-vector index belongs to it.
  model: Type.Optional(Type.String({ minLength: 1 })),
  // Other model ids that share the index model's space (e.g. a family's sizes):
  // any of them may encode queries (or documents) against the one index.
  family: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // The late query (trigger + reply target) is capped at this many tokens. Default 64.
  query_max_tokens: Type.Optional(Type.Integer({ minimum: 4, maximum: 1024 })),
  // Late query format: "text" (default: raw trigger + reply text, or conversation
  // window when proactive), "request" (speaker-prefixed trigger + reply target),
  // or "conversation" (request plus the last three messages).
  query: Type.Optional(Type.Union([Type.Literal("text"), Type.Literal("request"), Type.Literal("conversation")])),
  // Character clip applied when `query` is "request" or "conversation". Default 1200.
  query_max_chars: Type.Optional(Type.Integer({ minimum: 50, maximum: 20_000 })),
  // When true and [retrieval.rerank] is enabled, skip late interaction ahead of
  // the cross-encoder and run it only if the cross-encoder fails / does not run.
  // Default false.
  fallback_only: Type.Optional(Type.Boolean()),
  // The newest N indexed blocks outside the recency layer are scored exhaustively
  // on every query; "all" for the whole corpus; 0 (default) = re-rank only.
  exhaustive_blocks: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Literal("all")])),
  // Candidates passed on to the cross-encoder. Default 20.
  top_n: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
  // Late-scored candidates passed to the memory judge when no cross-encoder runs.
  // Default 8.
  judged_top_n: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  // Query encode + MaxSim deadline; past it the stage is skipped. Default 300.
  timeout_ms: Type.Optional(Type.Integer({ minimum: 10, maximum: 120_000 })),
  // Keep the exhaustive window's scan codes in memory. Default true.
  resident: Type.Optional(Type.Boolean()),
  // Scan codes: "turboquant" (native fused kernel, default) or "none" (exact fp32
  // path on the ONNX runtime in a worker). TurboQuant falls back to exact when the
  // native kernel is unavailable.
  quantization: Type.Optional(Type.Union([Type.Literal("turboquant"), Type.Literal("none")])),
  // TurboQuant bits per coordinate. Default 4.
  bits: Type.Optional(Type.Integer({ minimum: 2, maximum: 4 })),
  // Blocks re-scored exactly from the stored vectors after a quantised scan. Default 60.
  rescore: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
  // Document encoding providers (all serving `model` or its family), in order.
  // Background, low priority.
  chain: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // Query encoders, tried in order with health and fallover; default `chain`
  // (the providers serving `model`). Any shared-space member is valid against
  // the index, e.g. a large model on a GPU endpoint first, then a small one on
  // CPU; moving between them, or one going down, never touches the index.
  query_chain: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // Stored precision of the on-disk vectors (exact rescoring and the exact path):
  // "fp16" (default) or "int8" (per-token scale, half the size).
  dtype: Type.Optional(Type.Union([Type.Literal("fp16"), Type.Literal("int8")])),
  // Blocks encoded per indexing batch. Default 4.
  index_batch_size: Type.Optional(Type.Integer({ minimum: 1, maximum: 512 })),
  // Calibrated cutoff of MaxSim scores (mean best-match cosine), per query
  // encoder model id (the model of the member that encoded the query).
  calibration: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.Number())),
  providers: Type.Optional(Type.Record(Type.String({ minLength: 1 }), RetrievalModelProviderSchema)),
});

// One operator memory filter (ARCHITECTURE.md §9c "Memory filters"). Judged
// (`description`), keyword, pattern, or a judged filter with a mechanical
// pre-gate; any of them scoped to a time range.
const RetrievalFilterSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  description: Type.Optional(Type.String({ minLength: 1 })),
  examples: Type.Optional(
    StrictObject({
      hide: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      keep: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    }),
  ),
  // Hide at or above this probability. Default 0.8.
  threshold: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  keywords: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  patterns: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // Date (start of day, agent timezone) or datetime (with a zone, else the
  // agent timezone). `after` inclusive, `before` exclusive; either alone is fine.
  after: Type.Optional(Type.String({ minLength: 1 })),
  before: Type.Optional(Type.String({ minLength: 1 })),
});

// `[retrieval.filters]`: two settings plus any number of named filter tables.
// TypeBox cannot mix fixed and dynamic keys, so the values are checked by
// resolveFilterConfig (src/retrieval/filters/config.ts).
const RetrievalFiltersSchema = Type.Record(
  Type.String({ minLength: 1 }),
  Type.Union([Type.String(), RetrievalFilterSchema]),
);

const RetrievalSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  // §8c — inject the small relevant-memory block inside each trigger's final user
  // turn. Independently disablable (cache-safe placement; risk is distraction).
  auto_retrieval: Type.Optional(Type.Boolean()),
  // Days a per-build memory_retrievals row (and its report) is kept; pruned in
  // the background. 0 = keep forever. Default 90.
  retrievals_retention_days: Type.Optional(Type.Integer({ minimum: 0, maximum: 3650 })),
  // Numeric knobs carry both minimum AND maximum bounds (review issue #10): an
  // unbounded value degrades silently — e.g. a huge candidate_multiplier or
  // max_results blows the `getChunksByRowids` IN-list toward SQLite's bound-parameter
  // limit (32766 since SQLite 3.32; the old 999 default predates it). The maxima are
  // generous (well above every value 00-defaults.toml ships) yet keep the worst-case
  // IN-list — `max_results × candidate_multiplier` = 100 × 50 = 5000 rowids — safely
  // under that ceiling, while still rejecting fat-fingered config at load. A cross-
  // field constraint that TypeBox can't express (fallback_chunk_tokens <=
  // max_chunk_tokens) is enforced in resolveRetrievalConfig (issue #14).
  index: Type.Optional(
    StrictObject({
      worker_count: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 })),
      max_retries: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
      embed_batch_size: Type.Optional(Type.Integer({ minimum: 1, maximum: 2048 })),
      // Oversized header blocks above this many tokens are sub-split (§3); also the
      // embedder's per-input token ceiling.
      max_chunk_tokens: Type.Optional(Type.Integer({ minimum: 16, maximum: 8192 })),
      fallback_chunk_tokens: Type.Optional(Type.Integer({ minimum: 16, maximum: 8192 })),
      fallback_chunk_overlap: Type.Optional(Type.Integer({ minimum: 0, maximum: 8192 })),
    }),
  ),
  query: Type.Optional(
    StrictObject({
      max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      min_score: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
      vector_weight: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
      text_weight: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
      fusion: Type.Optional(Type.Union([Type.Literal("weighted"), Type.Literal("rrf")])),
      rrf_k: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
      candidate_multiplier: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      mmr_enabled: Type.Optional(Type.Boolean()),
      mmr_lambda: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
      temporal_decay_enabled: Type.Optional(Type.Boolean()),
      temporal_decay_half_life_days: Type.Optional(Type.Number({ minimum: 1, maximum: 36500 })),
      // recall_memory excerpt length (characters, match-centred). Default 600.
      excerpt_max_chars: Type.Optional(Type.Integer({ minimum: 80, maximum: 20_000 })),
    }),
  ),
  auto: Type.Optional(
    StrictObject({
      max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      min_score: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
      max_tokens: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
      dedup_against_recency: Type.Optional(Type.Boolean()),
      // User lane (§9d): a lexical-only sub-search keyed on the trigger user's
      // display name(s), reserving a few result slots for "my recent history with
      // this person" alongside the topical lane. Additive to max_results; the whole
      // block stays bounded by max_tokens.
      user_lane_enabled: Type.Optional(Type.Boolean()),
      user_lane_max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      // Lower than the topical floor on purpose — the lane is already name-scoped, so
      // the floor only drops near-noise rather than gating relevance.
      user_lane_min_score: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
      // Match shortened display-name forms by prefix (e.g. "Plaguis"→"Plag") in
      // addition to exact. Exact is always preferred; prefix only fills leftover slots.
      user_lane_prefix_enabled: Type.Optional(Type.Boolean()),
      // Prefix stem length AND the min token length to attempt a prefix at all. Larger
      // = fewer false positives, less tolerance for short nicknames (the FP/recall knob).
      user_lane_prefix_min_chars: Type.Optional(Type.Integer({ minimum: 2, maximum: 64 })),
      // Judged retrieval (§9d): use the `memory` decision point when [decisions] is on.
      judge: Type.Optional(Type.Boolean()),
      // Wide recall: candidates kept after fusing every query and lane. Default 60.
      candidates: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
      // Pre-decay relevance floor of the recall lanes. Default 0.25.
      candidate_min_score: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
      // Candidate slots reserved for user-lane hits. Default 8.
      user_lane_candidates: Type.Optional(Type.Integer({ minimum: 0, maximum: 500 })),
      // Messages of the conversation-window query. Default 6.
      query_messages: Type.Optional(Type.Integer({ minimum: 0, maximum: 50 })),
      // A kept block up to this many tokens is shown whole. Default 400.
      excerpt_max_tokens: Type.Optional(Type.Integer({ minimum: 20, maximum: 8192 })),
      // How the judge's verdicts select: "order" (default) ranks and vetoes,
      // "filter" shows only passages judged relevant (relevance_threshold).
      judge_mode: Type.Optional(Type.Union([Type.Literal("order"), Type.Literal("filter")])),
      // Person-cued recall: per human active in the conversation, the newest N
      // provenance-tagged entries they took part in (outside the recency layer),
      // straight to the judge. Defaults 2 per person, 8 in total.
      person_recent: Type.Optional(Type.Integer({ minimum: 0, maximum: 50 })),
      person_recent_max: Type.Optional(Type.Integer({ minimum: 0, maximum: 200 })),
      // Decision chain down: the floor and cap of the fallback selection. Defaults 0.6 / 2.
      fallback_min_score: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
      fallback_max_results: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
      // Most passages one build sends to the memory decision point, person-cued
      // included; the rest go through the fallback rule. Default 12.
      max_judged: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
      // Most of a decision group's max_in_flight slots memory judging holds at
      // once (a fraction, at least one slot), so routing, records and the
      // send/ending checks always find a free slot. Default 0.5.
      judge_slot_share: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 1 })),
    }),
  ),
  embedding: Type.Optional(RetrievalEmbeddingSchema),
  rerank: Type.Optional(RetrievalRerankSchema),
  late: Type.Optional(RetrievalLateSchema),
  filters: Type.Optional(RetrievalFiltersSchema),
});

// Proactive posting (ARCHITECTURE.md §9g). Opt-in only: inert unless `enabled =
// true` AND at least one channel is listed. Global fields are defaults overridable
// per channel (effective value = channel ?? global ?? hardcoded default).
const ProactiveActiveHoursSchema = StrictObject({
  // Local hours (agent.timezone). Posting is only scheduled within [start, end).
  // Wraps past midnight when end <= start (e.g. start=9, end=1 → 09:00–01:00).
  start: Type.Integer({ minimum: 0, maximum: 23 }),
  end: Type.Integer({ minimum: 0, maximum: 23 }),
});

const ProactiveChannelSchema = StrictObject({
  timeline_key: Type.String({ minLength: 1 }), // required; exact match
  daily_posts: Type.Optional(Type.Integer({ minimum: 0 })),
  min_user_messages: Type.Optional(Type.Integer({ minimum: 0 })),
  dead_channel_backstop_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  min_gap_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  active_hours: Type.Optional(ProactiveActiveHoursSchema),
});

const ProactiveSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()), // global master switch
  session_type: Type.Optional(Type.String({ minLength: 1 })), // session_types key; default "proactive"
  kickoff_prompt: Type.Optional(Type.String()), // final user turn template ({time} substituted)
  // Global defaults, overridable per channel:
  daily_posts: Type.Optional(Type.Integer({ minimum: 0 })),
  min_user_messages: Type.Optional(Type.Integer({ minimum: 0 })),
  dead_channel_backstop_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  min_gap_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  active_hours: Type.Optional(ProactiveActiveHoursSchema),
  channels: Type.Optional(Type.Array(ProactiveChannelSchema)),
});

// Resumable sessions (spec RESUMABLE-SESSIONS §14). Replying to a COMPLETED
// agent message continues its session as a genuine multi-turn rollout instead of
// spawning a fresh one. Off by default per context (`enabled.dm`/`enabled.group`
// both false); every knob is per-context (DM vs group) except `same_user_only`,
// which is global (inert in DMs). Each field is optional so a partial/omitted
// block degrades to the safe code-level default (resume off); 00-defaults.toml
// ships the full explicit block. Cross-field checks live in app.ts.
const ResumeEnabledSchema = StrictObject({
  dm: Type.Optional(Type.Boolean()),
  group: Type.Optional(Type.Boolean()),
});

// Resume time window per context (§7): a reply more than this many ms after the
// session completed → FRESH. 0 or -1 = unlimited.
const ResumeWindowSchema = StrictObject({
  dm: Type.Optional(Type.Integer({ minimum: -1 })),
  group: Type.Optional(Type.Integer({ minimum: -1 })),
});

// Gap-backfill budget for one context (§9.3). Two independent limits; the
// backfill stops at whichever is hit first. 0 = include none (gap off; the
// default), >0 = cap, -1 = unlimited. `max_tokens` excludes the trigger group.
// Cross-field rule (app.ts): the two are never BOTH -1.
const ResumeGapBudgetSchema = StrictObject({
  max_messages: Type.Optional(Type.Integer({ minimum: -1 })),
  max_tokens: Type.Optional(Type.Integer({ minimum: -1 })),
});

const ResumeGapSchema = StrictObject({
  dm: Type.Optional(ResumeGapBudgetSchema),
  group: Type.Optional(ResumeGapBudgetSchema),
});

const ResumeSatelliteSchema = StrictObject({
  // The single satellite knob (§11): repeat the tail instructions in the fresh
  // satellite on resume (default on). `runtime_state` is always re-rendered and
  // `retrieved_memory` is always omitted on resume — neither is configurable.
  tail: Type.Optional(Type.Boolean()),
});

// Work-gate tuning for one context (§7a). The base gate (≥1 non-exempt tool call
// somewhere in scope) is ALWAYS on; only these two knobs are configurable.
const ResumeWorkGateContextSchema = StrictObject({
  // Where the work must appear: `since_last_turn` (strict — in the latest
  // resume-generation's rollout) or `any_in_history` (loose — anywhere so far).
  scope: Type.Optional(
    Type.Union([Type.Literal("since_last_turn"), Type.Literal("any_in_history")]),
  ),
  // Extra tool names (first-party OR `mcp__…`) to treat as non-work, on top of
  // the built-in chat-surface/control exempt set. Lean exempt for anything
  // ambiguous — the safe failure direction is "didn't resume".
  extra_exempt_tools: Type.Optional(Type.Array(Type.String())),
});

const ResumeWorkGateSchema = StrictObject({
  dm: Type.Optional(ResumeWorkGateContextSchema),
  group: Type.Optional(ResumeWorkGateContextSchema),
});

// Follow-up folding (spec FOLLOWUP-FOLDING §9): fold a quick same-sender follow-up
// (forced-split media, a trailing bare-text thought, or an amending re-`@`) into the
// session its immediately-prior triggering message produced, instead of losing it,
// answering it in isolation, or spawning a parallel twin. Three independent levers,
// each a two-clock gate; every field optional so a partial block degrades to the
// safe code default (folding off), with 00-defaults.toml shipping the full block.
// Cross-field checks (each lever's user_gap_ms ≤ wall_clock_ms) live in app.ts.
const FollowUpLeverSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  // Max user-perceived gap (origin-ts diff) trigger→follow-up. Tighter as the
  // address gets more explicit (media loosest, re-`@` tightest).
  user_gap_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // Watch lifetime; absorbs upload/federation/decrypt/caption lag without
  // resurrecting an ancient session.
  wall_clock_ms: Type.Optional(Type.Integer({ minimum: 0 })),
});

const FollowUpSchema = StrictObject({
  media: Type.Optional(FollowUpLeverSchema),
  text: Type.Optional(FollowUpLeverSchema),
  mention: Type.Optional(FollowUpLeverSchema),
});

// Late input (ARCHITECTURE.md §8 "Late input"): trigger edits, late additions,
// redo from scratch, the irreversibility hold and revival. Whole block optional;
// omitting it (or enabled = false) keeps today's behaviour: edits only update
// the stored message, follow-ups fold through the quick windows.
const LateInputSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  // Hold the first irreversible call of a chat session until the trigger's
  // arrival + this. Default 8000.
  hold_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // Each correction extends the hold deadline by this. Default 4000.
  extend_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // Absolute bound on the hold deadline, from the trigger's arrival. Default 20000.
  max_hold_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // Redos from scratch per session; later corrections are interjected. Default 3.
  max_redos: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
  // A request aborted before its first stream event has not written the cache:
  // the redo waits for that event (or the request's end) at most this long. Default 10000.
  first_event_wait_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // Replayed tool results older than this are dropped. Default 300000.
  replay_max_age_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // A settled session is revived only within this long after its run ended. Default 300000.
  revive_max_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // Clock-skew allowance when comparing a message's send time to the run end. Default 0.
  skew_tolerance_ms: Type.Optional(Type.Integer({ minimum: 0 })),
});

// Capability feature gates. Each boolean turns a related group of agent tools ON.
// Every flag is OFF by default: an absent `[features]` table — or an absent key —
// means the feature is disabled, so its tools are NOT registered for ANY session
// type (a global capability gate, composed with `agent.disabled_tools`: a tool
// excluded by EITHER mechanism is unavailable). The feature→tools mapping lives in
// src/app.ts (FEATURE_TOOLS). Turning a flag on (e.g. `[features]\ncharacter_card =
// true`) restores its tools.
//   - character_card → character_card_create / character_card_read / character_card_edit
//   - danbooru       → the `danbooru` search tool
//   - yotsuba        → the `yotsuba` 4chan browsing tool AND the T1 link-preview
//                      enrichment stage (separate from the tool gate; both are
//                      controlled by this single flag, gated further by
//                      [yotsuba.enrichment].enabled for the enrichment stage)
// Skill seeding is implemented: each feature flag seeds its skill templates from
// templates/features/<flag>/skills/ into the workspace on startup.
const FeaturesSchema = StrictObject({
  character_card: Type.Optional(Type.Boolean()),
  danbooru: Type.Optional(Type.Boolean()),
  yotsuba: Type.Optional(Type.Boolean()),
});

const ResumeSchema = StrictObject({
  // Reserve the scarce single resume for the ORIGINAL trigger sender (§6/§7):
  // a reply from a different user → FRESH. Global; inert in DMs (the asker is the
  // only human). Applies to human replies only — explicit agent delegations
  // bypass it (the decision IS the signal).
  same_user_only: Type.Optional(Type.Boolean()),
  enabled: Type.Optional(ResumeEnabledSchema),
  window: Type.Optional(ResumeWindowSchema),
  gap: Type.Optional(ResumeGapSchema),
  satellite: Type.Optional(ResumeSatelliteSchema),
  work_gate: Type.Optional(ResumeWorkGateSchema),
});

const TimelineSchema = StrictObject({
  // How many messages to fetch on first trigger (initial backfill). 0 = none.
  initial_backfill_messages: Type.Optional(Type.Number({ minimum: 0 })),
  // Max history window for initial backfill (ms), measured back from the trigger
  // (the activation moment), not from "now"; whichever limit is reached first.
  initial_backfill_window_ms: Type.Optional(Type.Number({ minimum: 0 })),
  // Timeout for the initial backfill fetch (ms). The first trigger is held this long.
  initial_backfill_timeout_ms: Type.Optional(Type.Number({ minimum: 0 })),
  // Messages per backward-pagination page request during initial backfill.
  // Clamped 1–1000 by the backfill loop; defaults to 100.
  initial_backfill_page_size: Type.Optional(Type.Number({ minimum: 1, maximum: 1000 })),
  // Stop backfill paging after this many consecutive undecryptable (UTD) events
  // (no useful forward progress into key-less history). 0 disables the guard.
  initial_backfill_utd_halt_threshold: Type.Optional(Type.Number({ minimum: 0 })),
  // Re-decryption sweeper: how often (ms) to retry stored UTD events to see if
  // room keys have since arrived. 0 disables the sweeper.
  redecryption_sweep_interval_ms: Type.Optional(Type.Number({ minimum: 0 })),
  // Max UTD events probed per sweep tick (bounds native calls per interval).
  redecryption_sweep_batch: Type.Optional(Type.Number({ minimum: 1 })),
  // Prune events from inactive timelines older than this (days). 0 = no pruning.
  // Drives the Phase 8 retention cleanup job (runs on startup + daily).
  inactive_event_retention_days: Type.Optional(Type.Number({ minimum: 0 })),

  // --- Startup gap backfetch (ARCHITECTURE.md §7c) ---
  // Master on/off switch. When enabled, on startup the bot paginates backward
  // per room from the live head until it reaches the last message it already has
  // (the floor), filling any history missed while it was offline. Off → behaviour
  // is exactly as before (no freeze, no backfetch).
  gap_backfetch_enabled: Type.Optional(Type.Boolean()),
  // Per-room message cap. UNSET or 0 ⇒ UNBOUNDED (the default): page until the gap
  // is fully closed (floor reached) or history is exhausted. A positive value is a
  // purely opt-in safety valve for memory/startup-latency control; under it a
  // permanent hole may remain below the oldest committed gap message (§10).
  gap_backfetch_max_messages: Type.Optional(Type.Number({ minimum: 0 })),
  // Don't fetch messages older than `now - this` (ms). 0 ⇒ no window bound (default).
  gap_backfetch_window_ms: Type.Optional(Type.Number({ minimum: 0 })),
  // Per-room wall-clock budget (ms) for the descent. 0 ⇒ no timeout (default).
  gap_backfetch_timeout_ms: Type.Optional(Type.Number({ minimum: 0 })),
  // Messages per backward-pagination page request (clamped 1–1000). Default 100.
  gap_backfetch_page_size: Type.Optional(Type.Number({ minimum: 1, maximum: 1000 })),
  // Stop paging after this many consecutive undecryptable (UTD) events (no useful
  // forward progress into key-less history). 0 disables the guard. Default 50.
  gap_backfetch_utd_halt_threshold: Type.Optional(Type.Number({ minimum: 0 })),
  // How many rooms are backfetched in parallel on startup (bounded so the descent
  // doesn't hammer the homeserver / shared HTTP limiter). Default 3.
  gap_backfetch_concurrency: Type.Optional(Type.Number({ minimum: 1 })),
});

const PrefillSchema = StrictObject({
  // Master switch. false disables an inherited prefill setting.
  enabled: Type.Boolean(),
  // Literal text the analysis argument must start with (required when enabled).
  text: Type.Optional(Type.String()),
  // Which tool names carry the analysis argument; absent = all tools.
  tools: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // Strip native thinking blocks from outgoing assistant history and storage.
  drop_reasoning: Type.Optional(Type.Boolean()),
});

const DecisionFitsSchema = StrictObject({
  // Question types the member answers. Default: all three.
  question_types: Type.Optional(Type.Array(Type.Union([
    Type.Literal("choice"),
    Type.Literal("score"),
    Type.Literal("noul"),
  ]), { minItems: 1 })),
  // Most questions in one request. Unset = unlimited.
  max_questions: Type.Optional(Type.Integer({ minimum: 1 })),
  // Most options in one `choice` question. Unset = unlimited.
  max_choice_options: Type.Optional(Type.Integer({ minimum: 2 })),
  // Most levels in one `score` question. Unset = unlimited.
  max_score_levels: Type.Optional(Type.Integer({ minimum: 2 })),
  // "any" (default) or "text_or_conversation" for judge models that accept only
  // a string or an `{input, output}` conversation as state.
  state_shapes: Type.Optional(Type.Union([Type.Literal("any"), Type.Literal("text_or_conversation")])),
  // The largest state (tokens) the member actually READS. Defaults to
  // `context_window`; set lower for routes that truncate or degrade silently.
  // The client clamps every state to this itself and never relies on provider
  // truncation.
  state_budget_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
  // "per_request" (default): the state is billed once per request.
  // "per_question": the state is re-billed for every question.
  billing: Type.Optional(Type.Union([Type.Literal("per_request"), Type.Literal("per_question")])),
  // Most images the member reads in one request. Unset = unlimited.
  max_images: Type.Optional(Type.Integer({ minimum: 1 })),
  // Largest JPEG-encoded image (bytes) the member accepts. Unset = unlimited.
  max_image_bytes: Type.Optional(Type.Integer({ minimum: 1024 })),
  // Smallest pixel dimension (both width and height) the member accepts. When
  // an image is narrower or shorter, it is letterbox-padded up to this size
  // for this member (without stretching). Unset = no minimum.
  min_image_side: Type.Optional(Type.Integer({ minimum: 1 })),
  // Largest pixel dimension (both width and height) the member accepts. When
  // an image exceeds this on either axis, it is downscaled inside a
  // `max_image_side × max_image_side` box for this member. Unset = no side cap.
  max_image_side: Type.Optional(Type.Integer({ minimum: 1 })),
  // Image transport: "state_parts" (default; labelled image_url parts after the
  // state) or "images_field" (a top-level `images` array, the native Cloudflare shape).
  images: Type.Optional(Type.Union([Type.Literal("state_parts"), Type.Literal("images_field")])),
  // Longest wait (ms) for this member while a later chain member could still
  // answer, so a stalled member leaves time to fall over. A timeout after the full
  // slot is a health strike. Unset = two thirds of the call's timeout. The last
  // candidate always gets whatever is left of the call's timeout.
  attempt_timeout_ms: Type.Optional(Type.Integer({ minimum: 100 })),
});

const ModelSchema = StrictObject({
  // Model inheritance (spec MODEL-FALLBACK §2.1). When set, the named `[models.*]`
  // block is deep-merged UNDER this one (child fields win, everything else
  // inherited) at config load, BEFORE schema validation — so a VIRTUAL model can
  // reuse a real model's connection properties (endpoint/api/key/cost/window/…)
  // and override only what differs, crucially its own `fallback` chain. Transitive;
  // cycles fail fast at load. The loader strips `inherits` after merging, so a
  // resolved model is a plain real model.
  inherits: Type.Optional(Type.String({ minLength: 1 })),
  // Per-model fallback chain (spec MODEL-FALLBACK §2.1). An ordered list of
  // `[models.*]` block names (logical ids); a request to THIS model is served by
  // the first chain member that is up, transparently. The chain is exactly the
  // one written here — a member's own `fallback` does NOT transitively extend it
  // (§9, head's chain only). Fallbacks live ONLY on models; there is no per-tool
  // or per-session-type fallback config. The model itself is the implicit head, so
  // a chain of `["Y","Z"]` resolves as `[self, Y, Z]`.
  fallback: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // Groups config entries by underlying model on the model behaviour page (spec
  // REFUSAL-HANDLING §12.3): entries with the same family can be shown as one
  // model. Entries without one stay separate.
  family: Type.Optional(Type.String({ minLength: 1 })),
  id: Type.String({ minLength: 1 }),
  // pi-ai provider string. Besides naming the upstream, it drives the OAI
  // provider's compat AUTO-DETECTION (request dialect): e.g. "together" turns
  // on Together's thinking format (`reasoning: {enabled}`), `max_tokens`
  // field, and no-strict-mode — needed when a gateway URL hides the real
  // upstream from URL-based detection.
  provider: Type.String({ minLength: 1 }),
  // Which wire API the endpoint speaks (pi-ai api registry; selects the
  // streamSimple implementation). Default "anthropic-messages".
  api: Type.Optional(Type.Union([
    Type.Literal("anthropic-messages"),
    Type.Literal("openai-completions"),
    Type.Literal("openai-responses"),
    Type.Literal("google-generative-ai"),
    // Image-only wire APIs (spec IMAGE-GEN-V2 §2.1): used only by `[image_gen.tools.*]`.
    Type.Literal("openrouter-images"),
    Type.Literal("novelai-image"),
    Type.Literal("comfyui"),
    // A decision model (ARCHITECTURE.md §8h): typed answers over options the
    // caller defines, served by a System-One-shaped decisions endpoint. Never a
    // chat model: startup refuses it anywhere pi-ai would use it. `endpoint` is
    // the FULL URL of the decisions route.
    Type.Literal("system-one"),
  ])),
  endpoint: Type.String(),
  api_key: Type.String(),
  // The model's accepted INPUT modalities (spec MODEL-FALLBACK §3 capability
  // pre-filter). "text" is the baseline; "image"/"video"/"audio" declare which
  // non-text inputs the model can actually consume. Used as the fallback
  // capability predicate everywhere a request carries non-text content: the
  // agent path requires `includes("image")` when raw session inputs carry images,
  // and each captioning lane requires its own modality (image/video/audio) so a
  // heterogeneous chain never ships e.g. a video to an image-only fallback.
  // Required (mirrors the explicit-config convention) — a text-only model is
  // `["text"]`.
  input_modalities: Type.Array(
    Type.Union([
      Type.Literal("text"),
      Type.Literal("image"),
      Type.Literal("video"),
      Type.Literal("audio"),
    ]),
  ),
  max_tokens: Type.Number({ minimum: 1 }),
  reasoning: Type.Optional(Type.Boolean()),
  // Extended-thinking level requested on every LLM call made with this model
  // (pi-agent-core `thinkingLevel` → pi-ai `options.reasoning`). `reasoning`
  // above is only the CAPABILITY flag on the model descriptor — it never turns
  // thinking on by itself; this field does. Unset or "off" = thinking disabled
  // (requests go out with thinking explicitly off). On adaptive-thinking
  // models (Opus/Sonnet 4.6+) the level maps to an effort hint and the model
  // decides when/how much to think; on older models it maps to a token budget.
  // A non-off level with `reasoning = false` is contradictory (validated
  // fail-fast at app wiring).
  thinking_level: Type.Optional(Type.Union([
    Type.Literal("off"),
    Type.Literal("minimal"),
    Type.Literal("low"),
    Type.Literal("medium"),
    Type.Literal("high"),
    Type.Literal("xhigh"),
  ])),
  // Whether this Anthropic model uses ADAPTIVE thinking (an effort HINT with no
  // additive `max_tokens` budget — the wire cap stays at the issued `max_tokens`
  // and billed output never exceeds it). When set, AUTHORITATIVE for the per-user
  // affordability basis (PER-USER-LIMITS §5): `true` ⇒ reserve 0 thinking tokens
  // inside the issued cap (no over-reservation), `false` ⇒ the flat per-level
  // additive budget. When UNSET, a hardcoded id heuristic (Opus 4.6/4.7, Sonnet
  // 4.6) decides — so set `adaptive_thinking = true` explicitly for adaptive
  // Anthropic models NEWER than that list (e.g. Opus 4.8+) to avoid a phantom
  // reservation that can spuriously deny a within-budget user. Only consulted on
  // the anthropic-messages path; Gemini/OpenAI budgets are derived separately.
  //
  // The same resolved value also selects the WIRE shape on that path: adaptive
  // models are sent `thinking: { type: "adaptive" }` plus the effort level
  // `thinking_level` maps to, non-adaptive ones a token budget. Models that
  // accept ONLY adaptive thinking reject the budget form, so they need
  // `adaptive_thinking = true`. Some of them also reject an explicit "off": for
  // those, either set a `thinking_level` or map off away
  // (`thinking_level_map = { off = null }`), which omits the field and leaves the
  // model on its own default.
  adaptive_thinking: Type.Optional(Type.Boolean()),
  // Per-level remap of `thinking_level` → the provider's wire value for the
  // reasoning-effort knob (pi-ai `Model.thinkingLevelMap`). Needed when the
  // upstream's effort vocabulary differs from pi-ai's `ThinkingLevel` enum
  // ("minimal"|"low"|"medium"|"high"|"xhigh"). Example: GLM-5.2 on Together
  // exposes two efforts, "high" and "max" — map `xhigh = "max"` (and the lower
  // levels to "high") so `thinking_level = "xhigh"` is forwarded on the wire as
  // `reasoning_effort = "max"`. A level mapped to `null` is treated as
  // unsupported (pi-ai clamps away from it). Only consulted on the
  // openai-completions path when `compat.supports_reasoning_effort` is set.
  // Mapping `xhigh` is ALSO what makes `xhigh` selectable at all — pi-ai treats
  // xhigh as a supported level only when it is explicitly mapped here.
  thinking_level_map: Type.Optional(StrictObject({
    off: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    minimal: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    low: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    medium: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    high: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    xhigh: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  })),
  // The model-level context ceiling AND the always-on enforcement base (spec
  // CONTEXT-LIMIT-UNIFICATION §2.1/U1). Operators set it deliberately BELOW the
  // physical provider window to stay clear of edge-case degradation/cost. It is
  // the SOLE model-level limit: the operative per-session ceiling is
  // `min(context_window, session_type.max_context_tokens)`, resolved once and
  // fed to every consumer (enforcement, the pi-ai model descriptor, the
  // text-editor read budget — `resolveSessionContextCeiling`). Required for any
  // model a session type resolves to (fail-fast at app wiring, §2.5) so
  // enforcement is always wired. There is no model-level `max_context_tokens` —
  // it was removed (U2); a tighter ceiling is expressed per session type.
  context_window: Type.Optional(Type.Number({ minimum: 1 })),
  // Cap on the base64-encoded image payload shipped to the provider, NOT raw
  // file bytes. Raw bytes inflate ~4/3 in base64 (formula
  // `4 * ceil(rawBytes / 3)`). Used by `read_image` and by the danbooru
  // `preview` action's inline emission. Anthropic's per-image inline cap is
  // 5 MB base64 — values up to that ceiling are safe.
  image_input_bytes: Type.Optional(Type.Number({ minimum: 1 })),
  // Most images this model accepts in one agent request (for upstreams that
  // reject more, e.g. "At most N image(s) may be provided in one prompt"). When
  // set, each request this model serves keeps the newest N image blocks and
  // replaces older ones with a text placeholder; the transcript is unchanged and
  // other fallback members still get every image. Unset = unlimited.
  max_images: Type.Optional(Type.Integer({ minimum: 1 })),
  // NOTE: `cost` DEEP-MERGES with the inherited block (spec MODEL-FALLBACK §2.1
  // inheritance). A partial override on a virtual model keeps the parent's other
  // rate fields — so to make an inheriting model zero-cost, set ALL rate fields
  // and `per_image` to 0, not just one (zeroing only `input` leaves the inherited
  // `output`/`cache_*`/`per_image` in force).
  cost: Type.Optional(StrictObject({
    input: Type.Number({ minimum: 0 }),
    output: Type.Number({ minimum: 0 }),
    cache_read: Type.Number({ minimum: 0 }),
    cache_write: Type.Number({ minimum: 0 }),
    // Optional flat USD charge per generated image (spec MODEL-FALLBACK §2.3) —
    // used by image-gen models that quote per-image pricing, moved here from the
    // old inline `[image_gen.costs.*].per_image` when the registry was unified.
    per_image: Type.Optional(Type.Number({ minimum: 0 })),
  })),
  streaming: Type.Optional(Type.Boolean()),
  // LLM rate-limit group (spec CONCURRENCY-AND-RATE-LIMITING §9.2): which shared
  // upstream budget this model's requests draw from. Group attaches to the
  // model/endpoint. Unset = `default` — not an error. NEVER derived from the
  // endpoint host (a gateway can multiplex several provider hosts onto one
  // rate-limited account). A non-default value must name a group declared in
  // `[rate_limits.llm.*]` (validated fail-fast at app wiring).
  rate_limit_group: Type.Optional(Type.String({ minLength: 1 })),
  // Per-model override of the interactive-class wall-clock retry budget (spec
  // LLM-FAILURE-HANDLING §6, maintainer decision). The budget bounds only
  // WAITING (admission-queue waits + inter-attempt backoff) and a STUCK attempt
  // that produces zero tokens by the deadline — it never aborts a streaming
  // attempt that has emitted any token (incl. reasoning). A model that is slow
  // to FIRST token can be granted a larger pre-first-token budget here. Unset =
  // fall back to `recovery.llm_request_max_wait_ms`. Only affects
  // interactive-class sessions (chat/proactive); background-class work is
  // unbounded regardless.
  llm_request_max_wait_ms: Type.Optional(Type.Number({ minimum: 1 })),
  // Failure group (ARCHITECTURE.md §8a "Failure groups"): models sharing an
  // upstream whose outages are correlated. Once one member has failed a request
  // (stall, attempts used up on environmental failures, or a status listed under
  // `[failure_groups.<name>]`), the request skips the group's other members on its
  // fallback path, trying them only as a last resort. Request-scoped only: no
  // health state, no probes. Unset = the model is its own group.
  failure_group: Type.Optional(Type.String({ minLength: 1 })),
  // Per-model first-token deadline (ARCHITECTURE.md §8a "Failures fall over"):
  // overrides `recovery.llm_first_token_timeout_ms` while this model serves an
  // attempt — a model with a slow prefill can be given more. Unset = the global.
  llm_first_token_timeout_ms: Type.Optional(Type.Number({ minimum: 1 })),
  // Per-model override of the unhealthy-probe backoff CEILING (spec MODEL-FALLBACK
  // §4.1). While this model is unhealthy the scheduler probes on a capped
  // exponential backoff (base → ×2 → cap); a model with an especially poor
  // fallback can pin a tighter cap here so it returns to the primary sooner.
  // Unset = the global `recovery.llm_probe_backoff_max_ms`.
  llm_probe_backoff_max_ms: Type.Optional(Type.Number({ minimum: 1 })),
  // Per-member capability limits of a `system-one` decision model
  // (ARCHITECTURE.md §8h "Fits"). Models sharing the request body differ in what
  // they accept and in how much state they actually read; a member whose limits a
  // request exceeds is skipped (never sent the request). Only valid with
  // api = "system-one".
  decision: Type.Optional(DecisionFitsSchema),
  compat: Type.Optional(StrictObject({
    supports_cache_control_on_tools: Type.Optional(Type.Boolean()),
    supports_long_cache_retention: Type.Optional(Type.Boolean()),
    supports_eager_tool_input_streaming: Type.Optional(Type.Boolean()),
    send_session_affinity_headers: Type.Optional(Type.Boolean()),
    // Force-enable the openai-completions `reasoning_effort` parameter. pi-ai
    // auto-detects effort support from the endpoint/provider and DISABLES it for
    // `provider = "together"` (that gateway dialect normally only toggles
    // thinking on/off via `reasoning: { enabled }`). Set true when the Together
    // upstream actually honors an effort level (e.g. GLM-5.2's high/max) so
    // `thinking_level` (via `thinking_level_map`) is forwarded as
    // `reasoning_effort`. Unset = keep pi-ai's auto-detection.
    supports_reasoning_effort: Type.Optional(Type.Boolean()),
    // Override whether the system prompt is sent with the OpenAI-style
    // `developer` role. pi-ai uses `developer` whenever `reasoning` is on and it
    // auto-detects the role as supported (true for most providers) — but some
    // OAI-compatible upstreams behind a gateway (e.g. a proxied DeepSeek, whose
    // API only accepts system/user/assistant/tool) reject `developer` with a
    // deserialization 400. Set false to force the plain `system` role. Unset =
    // keep pi-ai's auto-detection.
    supports_developer_role: Type.Optional(Type.Boolean()),
    // openai-responses only. Dynamic tool loading (§10) adds tools mid-session;
    // pi-ai can serialize the load point as `tool_search_call`/`tool_search_output`
    // items carrying the added definitions with `defer_loading: true`, so the
    // `tools` array — the FIRST thing in the Responses API's prompt-cache prefix —
    // never changes and the cached context survives the load. MikuSwarm turns
    // this ON by default (pi-ai's own default is off): without it every load
    // event re-bills the whole context at the uncached/cache-write price. Set
    // false only for a Responses-compatible endpoint that rejects those item
    // types, accepting one full prefix re-write per load event there. (An
    // endpoint that accepts the items but omits `namespace` on the model's
    // function_call for a tool loaded that way is handled without this knob:
    // the bundled pi-ai patch defaults the replayed namespace to the function
    // name — see ARCHITECTURE.md §10 Transport.)
    supports_tool_search: Type.Optional(Type.Boolean()),
    // anthropic-messages only. The same trade-off as `supports_tool_search`, for
    // the Messages API: pi-ai serializes a dynamic tool load as a `tool_reference`
    // block in the loading tool's result, with the added definitions marked
    // `defer_loading`, so the request prefix survives the load. Unset = pi-ai's
    // own per-model detection (on for current first-party Claude models). Set
    // false for an endpoint or intermediary that rejects `tool_reference` blocks:
    // loaded tools then join `tools` as ordinary definitions, at the cost of one
    // full prefix re-write per load event.
    supports_tool_references: Type.Optional(Type.Boolean()),
    // anthropic-messages only. Keeps `tools` fixed for the whole session, the way
    // the Messages API expects mid-conversation tool loading to be set up: the
    // session's whole tool catalog is sent on every request, the immediate tools
    // as ordinary definitions and every other tool with `defer_loading: true`
    // (declared and callable, its definition not loaded into context). Without
    // this option a loaded tool is only added to `tools` at load time, which
    // re-writes the cached prefix once and is rejected by models that bind
    // thinking to the request prefix. The load point itself follows
    // `supports_tool_references`, which is explicit under this option (no
    // auto-detection): `true` = a `tool_reference` block in the loading tool's
    // result; unset/false = the added definitions as text in that result, for an
    // endpoint or intermediary that rejects the block (this relies on the endpoint
    // letting the model call a declared tool no reference surfaced). Default false.
    declare_deferred_tools: Type.Optional(Type.Boolean()),
    // Leave out thinking blocks that were produced before the request prefix last
    // changed. For models that bind each thinking block to the exact system
    // prompt, tools and earlier messages it was produced under, and reject a
    // replay after any of those changed. Two things change the prefix: a session
    // resume (the system prompt is re-rendered), and a dynamic tool load that
    // changes `tools` (any load without `declare_deferred_tools`). Blocks
    // produced after the change are still replayed, and the stored transcript is
    // untouched. Default false.
    drop_stale_thinking: Type.Optional(Type.Boolean()),
    // Override pi-ai's "reasoning_content required on every assistant message"
    // safety net (auto-enabled for `provider = "deepseek"`). When on, pi-ai
    // stamps `reasoning_content: ""` on any assistant turn that carried no
    // thinking block — but DeepSeek V4 Pro thinking mode REJECTS a present-but-
    // empty `reasoning_content` (400 "must be passed back to the API") on those
    // reasoning-less turns (e.g. historical/plain context messages). Per DeepSeek
    // docs the field is optional and ignored on non-tool-call turns, so omitting
    // it is correct; set false to suppress the empty-string stamp. Real reasoning
    // on tool-call turns is emitted independently (thinking-signature path) and
    // is unaffected. Unset = keep pi-ai's auto-detection.
    requires_reasoning_content_on_assistant_messages: Type.Optional(Type.Boolean()),
    // openai-completions only. OpenRouter provider-routing preferences, sent
    // verbatim as the request's top-level `provider` object (OpenRouter's
    // `order`, `only`, `ignore`, `allow_fallbacks`, `zdr`, `sort`,
    // `quantizations`, ...). Pins a model to specific upstream providers or
    // restricts it to zero-data-retention endpoints. A gateway in front of
    // OpenRouter must forward the field for it to take effect. Unset = no
    // `provider` object is sent (OpenRouter's default routing).
    openrouter_routing: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  })),
  prefill: Type.Optional(PrefillSchema),
  // Inject explicit prompt-cache breakpoints at stable prefix boundaries
  // (agent instructions, conversation summary, last stable timeline item) so
  // the shared prefix is reusable across sessions in the same room.
  // openai-responses: for providers with checkpoint-based caching (e.g. Amazon
  // Bedrock for OpenAI models), `prompt_cache_breakpoint` markers on up to 3
  // items (>= 1024 cumulative tokens each; the provider's automatic breakpoint
  // is the 4th). No effect on direct OpenAI, which matches block prefixes.
  // anthropic-messages: up to 2 extra `cache_control` markers (summary, last
  // stable timeline item) next to the system-prompt and last-message markers
  // the driver already places, within Anthropic's limit of 4. Without them a
  // new session re-writes the whole room timeline to the cache.
  // openai-completions: for providers whose Chat Completions cache is
  // explicit-only (no automatic breakpoint, e.g. Kimi K3 on Amazon Bedrock),
  // `prompt_cache_breakpoint` markers on the same three stable messages plus
  // the last message and the previous request's last message, so each
  // agent-loop request reads what the one before it wrote.
  // Ignored on other wire APIs. Default: unset (off).
  // Enable with: cache_breakpoints = "explicit"
  cache_breakpoints: Type.Optional(Type.Literal("explicit")),
  // openai-completions / openai-responses: "required" sends `tool_choice:
  // "required"` on every request whose tools include `no_reply` (chat sessions),
  // so the model cannot end a turn with undelivered text instead of calling
  // `send_message` or `no_reply`. Only for providers that accept the value with
  // the member's reasoning setting; a provider that rejects it fails the request.
  // "auto" restates the default (use it to switch off an inherited "required").
  // Ignored on other wire APIs. Default: unset (the provider default, auto).
  tool_choice: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("required")])),
  // Repetition guard (ARCHITECTURE.md §8a): abort an agent-loop attempt from this
  // model whose streamed output (text, thinking, or a tool call's arguments)
  // collapses into a loop — one unit of at most `max_period` characters repeated
  // back to back, exactly, for at least `min_chars` characters and `min_repeats`
  // copies — then retry it (health-neutral; billed for what streamed). For models
  // known to degenerate on long outputs. Default: unset (off). Enable with an
  // empty table for the defaults: [models.<name>.repetition_guard]
  repetition_guard: Type.Optional(
    Type.Object(
      {
        min_chars: Type.Optional(Type.Integer({ minimum: 64 })),
        max_period: Type.Optional(Type.Integer({ minimum: 1, maximum: 4096 })),
        min_repeats: Type.Optional(Type.Integer({ minimum: 2 })),
      },
      { additionalProperties: false },
    ),
  ),
  // Default model-prompt profile (a `[model_prompts.*]` name) for every session
  // type this model serves; a session type's `model_prompts` overrides it
  // (ARCHITECTURE.md §8 "Model prompts"). Unset = no model prompt.
  model_prompt: Type.Optional(Type.String({ minLength: 1 })),
});

const MatrixAccountSchema = StrictObject({
  homeserver: Type.String(),
  access_token: Type.Optional(Type.String()),
  password: Type.Optional(Type.String()),
  recovery_key: Type.Optional(Type.String()),
  user_id: Type.String(),
  device_id: Type.Optional(Type.String()),
  store_path: Type.String(),
  /**
   * Agent this account belongs to (spec MULTI-AGENT-SUPPORT §4.1).
   * Defaults to the account key when absent. Only valid when an [agents] table
   * is present; a validation error in legacy mode (§4.2).
   */
  agent: Type.Optional(Type.String({ minLength: 1 })),
});

/**
 * Per-bot-account config for a Discord application. Token is auto-redacted
 * by the existing key-name regex (`token` matches `/(api[_-]?key|token|...)/i`).
 */
const DiscordAccountSchema = StrictObject({
  /** Discord bot token — sourced from ${VAR} env substitution. */
  token: Type.String(),
  /** Discord application id — required for application emoji lookup. */
  application_id: Type.Optional(Type.String()),
  /** Guild id allowlist. Absent = all joined guilds are served. */
  guilds: Type.Optional(Type.Array(Type.String())),
  /** Accept DMs from users sharing a guild (default true). */
  dm_enabled: Type.Optional(Type.Boolean()),
  /**
   * Enable the GUILD_MEMBERS privileged intent (roster access). Off by default;
   * requires the intent to be toggled on in the Discord Developer Portal as well.
   */
  member_intent: Type.Optional(Type.Boolean()),
  /**
   * Agent this account belongs to (spec MULTI-AGENT-SUPPORT §4.1).
   * Defaults to the account key when absent. Only valid when an [agents] table
   * is present; a validation error in legacy mode (§4.2).
   */
  agent: Type.Optional(Type.String({ minLength: 1 })),
});

/**
 * Sandbox subsystem config block (spec MULTI-AGENT-SUPPORT §10).
 * Shared shape between the top-level `[sandbox]` and per-agent
 * `[agents.<name>.sandbox]` blocks. Extracted so both reference the same
 * TypeBox schema and `SandboxBlockConfig` can be exported as a named type.
 *
 * This const is defined before the `[browser]` block (which it precedes
 * conceptually) and referenced twice: once in `AgentBlockSchema` (per-agent
 * strict-mode override) and once in `AppConfigSchema` (global sandbox).
 */
const SandboxBlockSchema = StrictObject({
  enabled: Type.Boolean(),
  image: Type.String(),
  container_name: Type.String(),
  network: Type.String(),
  // DNS servers for the sandbox (`docker create --dns`). Unset ⇒
  // ["1.1.1.1", "8.8.8.8"] (historical default — a bridge network where the
  // daemon's embedded resolver is unreachable behind the egress firewall). Set
  // to [] to emit NO --dns: REQUIRED when `network` is a namespace join
  // ("container:…"/"host"), since Docker rejects --dns with a shared netns — the
  // sandbox then inherits that namespace's resolver (e.g. a VPN anchor's tunnel
  // DNS, so its egress + name resolution both ride the tunnel). Non-empty ⇒
  // those servers verbatim.
  dns: Type.Optional(Type.Array(Type.String())),
  workspace_mount: Type.String(),
  // How the sandbox bind source (`docker create -v <src>`) is derived from the
  // workspace root. "host" (default): the resolved path is used as-is — the
  // agent runs on the daemon's own filesystem. "container": the agent itself
  // runs in a container, so the path is translated at startup by inspecting
  // the agent's OWN container mounts over the socket (src/sandbox/host-path.ts)
  // — no host path appears in any config; the compose project stays relocatable.
  workspace_bind_source: Type.Optional(
    Type.Union([Type.Literal("host"), Type.Literal("container")]),
  ),
  exec_timeout_ms: Type.Number({ minimum: 1 }),
  max_output_bytes: Type.Number({ minimum: 1 }),
  stop_on_shutdown: Type.Optional(Type.Boolean()),
  // Resource/isolation knobs (room to grow; passed to `docker create`).
  memory: Type.Optional(Type.String()),
  cpus: Type.Optional(Type.Number({ minimum: 0 })),
  // GPU access (`docker create --gpus <value>`), e.g. "all", "1" or
  // "device=0". Unset (default) ⇒ no --gpus, the sandbox sees no GPU. Requires
  // the NVIDIA Container Toolkit on the daemon host; the driver userspace
  // (nvidia-smi, libcuda) is injected by the runtime, not baked into the image.
  gpus: Type.Optional(Type.String({ minLength: 1 })),
  pids_limit: Type.Optional(Type.Number({ minimum: 1 })),
  read_only_root: Type.Optional(Type.Boolean()),
  env: Type.Optional(Type.Record(Type.String(), Type.String())),
  binds: Type.Optional(Type.Array(Type.String())),
});

/**
 * Per-agent captioning model overrides (spec PER-AGENT-MODEL-OVERRIDES §3/§4).
 * Mirrors the global `[captioning]` two-level shape: `model` is the per-agent
 * shared default; `image`/`video`/`audio` are per-agent per-modality overrides.
 * Strict same-rung shadowing (§4): per-modality wins over per-agent shared, which
 * wins over the corresponding global level — never reorders the existing ladder.
 * All values are `[models.*]` logical names.
 */
const AgentModelsCaptioningSchema = StrictObject({
  /**
   * Per-agent shared caption model — shadows `captioning.model` at rung 2.
   * Rung 1 (per-modality) still wins when the same agent also sets e.g. `image`.
   */
  model: Type.Optional(Type.String({ minLength: 1 })),
  /**
   * Per-agent image caption model — shadows `captioning.image.model` at rung 1.
   * Takes priority over both the per-agent shared `model` and the global image model.
   */
  image: Type.Optional(Type.String({ minLength: 1 })),
  /**
   * Per-agent video caption model — shadows `captioning.video.model` at rung 1.
   * Takes priority over both the per-agent shared `model` and the global video model.
   */
  video: Type.Optional(Type.String({ minLength: 1 })),
  /**
   * Per-agent audio caption model — shadows `captioning.audio.model` at rung 1.
   * Takes priority over both the per-agent shared `model` and the global audio model.
   */
  audio: Type.Optional(Type.String({ minLength: 1 })),
});

/**
 * Per-agent model override table (spec PER-AGENT-MODEL-OVERRIDES §3).
 * All values are `[models.*]` logical names — references into the shared registry,
 * never inline model definitions (§2 design principle 1: the registry stays global).
 * All sub-tables are optional; absent → the role resolves exactly as the global-only
 * behavior (§2 design principle 2: absent = today's behavior, exactly).
 * The override surface mirrors the global role-bearing keys so each knob is
 * discoverable by analogy (§2 design principle 3: per-role, mirroring global keys).
 */
// --- Decision models (ARCHITECTURE.md §8h) ---
// The same table shape serves the global `[decisions]` block and the per-agent
// `[agents.<name>.decisions]` override (every field optional; an agent's tables
// deep-merge over the global ones, except `routing.tasks`, which an agent
// replaces wholesale). Cross-field validation lives in src/decisions/config.ts.
const DecisionThinkingLevelSchema = Type.Union([
  Type.Literal("off"),
  Type.Literal("minimal"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("xhigh"),
]);

const RoutingTaskSchema = StrictObject({
  // What a request of this kind looks like. Becomes the criterion of the task's
  // `noul` routing question, so write it as a description of the request.
  description: Type.String({ minLength: 1 }),
  // Per-task model preference cascade: `[models.*]` keys (chat models) tried in
  // order before normal selection. `model = "x"` is shorthand for `models = ["x"]`.
  model: Type.Optional(Type.String({ minLength: 1 })),
  models: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
  // Thinking effort for the model that heads a session routed to this task.
  thinking_level: Type.Optional(DecisionThinkingLevelSchema),
  // Listed workspace skills preloaded for a session routed to this task.
  skills: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // Workspace-relative files appended to the tail instructions of a routed session.
  tail_files: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // Probability at or above which the task is selected (its `noul` question;
  // tasks are multi-label). Default the point's `min_confidence`.
  threshold: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
});

const RoutingDifficultySchema = StrictObject({
  // Ordered level descriptions, easiest first (a `score` question).
  levels: Type.Array(Type.String({ minLength: 1 }), { minItems: 2 }),
  // Level index ("0".."n-1") → model preference cascade. Only listed levels route.
  models: Type.Optional(Type.Record(Type.String(), Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }))),
  // Level index → thinking level for the session head.
  thinking_levels: Type.Optional(Type.Record(Type.String(), DecisionThinkingLevelSchema)),
});

const DecisionPointCommonFields = {
  // Point switch. A point runs only when both this and `[decisions].enabled` are true.
  enabled: Type.Optional(Type.Boolean()),
  // A `[models.*]` key with api = "system-one" (its fallback chain applies).
  // Unset = `[decisions].model`.
  model: Type.Optional(Type.String({ minLength: 1 })),
  // Hard timeout for this point's evaluation. Unset = `[decisions].timeout_ms`.
  timeout_ms: Type.Optional(Type.Integer({ minimum: 100 })),
  // State cap (tokens). Clamped further to the serving member's state budget.
  state_max_tokens: Type.Optional(Type.Integer({ minimum: 100 })),
  // A member whose state budget is below this is skipped rather than fed a
  // uselessly short window. Default 1000.
  min_state_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
  // Confidence floor for this point's choice/score verdicts.
  min_confidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  // Vision decision chain for this point (a system-one chain whose members read
  // images). Unset = `[decisions].vision_model`.
  vision_model: Type.Optional(Type.String({ minLength: 1 })),
  // When an evaluation of this point goes to the vision chain: "off" (captions
  // only), "uncaptioned" (a subject image has no caption yet), "always" (any
  // subject image). Default per point; every point is "off" without a vision chain.
  vision: Type.Optional(Type.Union([Type.Literal("off"), Type.Literal("uncaptioned"), Type.Literal("always")])),
};

const DecisionRoutingSchema = StrictObject({
  ...DecisionPointCommonFields,
  // Ask, per listed skill (one `noul` each), whether the request needs it, and
  // preload the selected ones. Default true.
  preload_skills: Type.Optional(Type.Boolean()),
  // How many recent messages the routing state carries. Default 10.
  recent_messages: Type.Optional(Type.Integer({ minimum: 0, maximum: 50 })),
  // Operator-defined task categories; `other` is implicit.
  tasks: Type.Optional(Type.Record(Type.String(), RoutingTaskSchema)),
  // Optional fallback axis for requests no category covers.
  difficulty: Type.Optional(RoutingDifficultySchema),
});

const DecisionRecordsSchema = StrictObject({
  ...DecisionPointCommonFields,
  // Probability threshold for a record to be injected. Default 0.6.
  inject_threshold: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  // Maximum bot-message sessions checked as candidates (besides the reply target).
  // Default 3.
  candidates: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
  // Maximum age of unsolicited candidates; explicit replies/follow-ups are exempt. Default 1 hour.
  candidate_max_age_ms: Type.Optional(Type.Integer({ minimum: 1 })),
  // Maximum records injected into a single session. Default 2.
  max_injected: Type.Optional(Type.Integer({ minimum: 0, maximum: 10 })),
});

// Late additions (ARCHITECTURE.md §8 "Late input"): does a message the trigger's
// sender sent after the request (before the bot's first delivery) belong to it?
// Without this point only the quick fold windows decide, as before.
const DecisionLateAdditionSchema = StrictObject({
  ...DecisionPointCommonFields,
  // `belongs` probability at or above which a candidate joins the request. Default 0.7.
  threshold: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  // Candidates are messages sent within this long of the trigger. Default 60000.
  candidate_window_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // Most candidates judged per session (cost and noise bound). Default 8.
  max_judged: Type.Optional(Type.Integer({ minimum: 0, maximum: 50 })),
  // Most messages that join one request, whatever admitted them. Default 3.
  max_folded: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
  // Messages before the trigger in the state. Default 5.
  recent_messages: Type.Optional(Type.Integer({ minimum: 0, maximum: 30 })),
});

// Memory relevance (ARCHITECTURE.md §8h "Memory", §9d "Judged retrieval"): one
// request per surviving memory passage, asking whether it would help respond
// in this conversation. Unlike the other points it is ON by default whenever
// `[decisions]` is on (set `enabled = false` to turn judged retrieval off).
const DecisionMemorySchema = StrictObject({
  ...DecisionPointCommonFields,
  // `relevant` probability at or above which a passage is kept. Default 0.7.
  relevance_threshold: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  // Messages of the conversation window in the state, newest last. Default 8.
  conversation_messages: Type.Optional(Type.Integer({ minimum: 0, maximum: 50 })),
});

// Implicit replies (ARCHITECTURE.md §8 "Late input"): does a bare group message
// reply to a specific recent bot message without the reply function or a
// mention? A yes is handled exactly as an explicit reply to it.
const DecisionImplicitReplySchema = StrictObject({
  ...DecisionPointCommonFields,
  // `replies` probability at or above which the message becomes a reply. Default 0.8.
  threshold: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  // The message must come within this many messages after the bot message. Default 3.
  max_messages_after: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  // ... and within this long of it. Default 120000.
  max_age_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // Recent chat messages before the bot message in the state. Default 6.
  recent_messages: Type.Optional(Type.Integer({ minimum: 0, maximum: 30 })),
});

// The output gate's decision point (spec REFUSAL-HANDLING §6): judged checks at
// every checkpoint. Runs only when `[decisions].enabled` AND this point's
// `enabled` are true. Defaults live in src/decisions/config.ts.
const DecisionChecksSchema = StrictObject({
  ...DecisionPointCommonFields,
  // Fail-open deadlines (timeouts, not targets): past them the output proceeds
  // unjudged and the miss is counted. Defaults 5000 / 15000 / 30000.
  send_deadline_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  ending_deadline_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  background_deadline_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // Style checks skip messages shorter than this (pattern-only checks ignore it). Default 40.
  style_min_chars: Type.Optional(Type.Integer({ minimum: 0 })),
  // Revise bounds: rejections of one message, and per session. Defaults 2 / 6.
  revise_max_consecutive: Type.Optional(Type.Integer({ minimum: 0 })),
  revise_max_per_session: Type.Optional(Type.Integer({ minimum: 0 })),
  // Recent chat messages in the judged state. Default 6.
  recent_messages: Type.Optional(Type.Integer({ minimum: 0, maximum: 50 })),
  // Tokens of the thinking block's tail sent as the `thinking` source. Default 800.
  thinking_tail_tokens: Type.Optional(Type.Integer({ minimum: 0 })),
  // The duplicate-send check (`kind = "duplicate"`, ARCHITECTURE.md §8j
  // "Duplicate sends"): its own decision chain and state limits.
  duplicate: Type.Optional(StrictObject({
    // Decision chain of the duplicate questions. Unset = `[decisions].model`
    // (not this point's `model`, which may be a judge chain for style).
    model: Type.Optional(Type.String({ minLength: 1 })),
    // Newest unseen messages compared with the draft. Default 5.
    max_earlier: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    // Each unseen message's text is clipped to about this many tokens. Default 1500.
    earlier_max_tokens: Type.Optional(Type.Integer({ minimum: 50 })),
  })),
});

// The offline audit worker's decision point (spec REFUSAL-HANDLING §7.6, §10.2;
// DECISION-MODEL §5.8): send-contract diagnosis and the judged checks over
// history and completed sessions. Runs only when `[decisions].enabled` AND this
// point's `enabled` are true; never payee-billed (ledger class `audit`).
// Defaults live in src/audit/config.ts.
const DecisionAuditSchema = StrictObject({
  ...DecisionPointCommonFields,
  // Which audits run. Default both.
  audits: Type.Optional(Type.Array(Type.Union([Type.Literal("send_contract"), Type.Literal("refusal")]))),
  // Check kinds the history pass judges at sends and endings. Default ["refusal", "contract"].
  check_kinds: Type.Optional(Type.Array(Type.Union([Type.Literal("refusal"), Type.Literal("style"), Type.Literal("contract")]))),
  // Share of clean (never nudged) sessions the check pass judges, seeded per
  // session id so re-runs pick the same sample. Nudged sessions are always judged.
  // Default 1 (every session: rates over history stay comparable with live ones).
  sample_clean_sessions: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  // Sessions older than this are never audited; 0 or unset = the whole history.
  audit_backlog_max_age_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // Concurrent audited sessions. Default 1.
  workers: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
  // Minimum pause between two backlog sessions per worker (live sessions are
  // never paced). Default 1000.
  backlog_pace_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // How long after it settles a session waits before it is audited (its record
  // turn and contract record land first). Default 60000.
  settle_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  // Failed decision attempts on one session before it is marked failed. Default 3.
  max_retries: Type.Optional(Type.Integer({ minimum: 0, maximum: 20 })),
  // `self_talk`: the attempt's text holds no message for the users with at least
  // this probability (1 - had_user_message). Default 0.7.
  self_talk_threshold: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  // Ambiguous text naming a tool judged a textual tool call at this probability. Default 0.8.
  textual_tool_call_threshold: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
});

// --- Checks and refusal rules (spec REFUSAL-HANDLING §4, §8.1) ---
// Cross-field validation (built-in merge, regexes, kind/remedy pairs, rule
// models/agents/sites/reasons) lives in src/checks/catalogue.ts and
// src/refusals/rules.ts.
const CheckQuestionSchema = StrictObject({
  // Optional stable name: the question id becomes `<code>__<name>`, and
  // `thresholds` and per-member calibration (`"checks.<code>.<name>"`) can name it.
  name: Type.Optional(Type.String({ pattern: "^[a-z0-9_]+$" })),
  source: Type.Union([
    Type.Literal("message"),
    Type.Literal("analysis"),
    Type.Literal("text"),
    Type.Literal("thinking"),
    Type.Literal("artifact"),
    Type.Literal("rollout"),
  ]),
  instructions: Type.String({ minLength: 1 }),
  criteria: StrictObject({
    true: Type.String({ minLength: 1 }),
    false: Type.String({ minLength: 1 }),
  }),
  threshold: Type.Number({ minimum: 0, maximum: 1 }),
});

const CheckApiSignalSchema = StrictObject({
  // pi-ai api name (e.g. "anthropic-messages"); omitted = any api.
  api: Type.Optional(Type.String({ minLength: 1 })),
  // Raw provider stop reason, compared case-insensitively.
  stop_reason: Type.String({ minLength: 1 }),
  // Provider refusal category; omitted = any category, "" = no category.
  category: Type.Optional(Type.String()),
});

// One check-catalogue entry. A built-in code is overridden field by field, so
// every field is optional here; a new code needs `kind` (and `reason` for a
// refusal check).
const CheckSchema = StrictObject({
  kind: Type.Optional(Type.Union([
    Type.Literal("refusal"),
    Type.Literal("style"),
    Type.Literal("contract"),
    Type.Literal("duplicate"),
  ])),
  enabled: Type.Optional(Type.Boolean()),
  remedy: Type.Optional(Type.Union([Type.Literal("redo"), Type.Literal("revise"), Type.Literal("observe")])),
  reason: Type.Optional(Type.String({ minLength: 1 })),
  description: Type.Optional(Type.String()),
  agent_explanation: Type.Optional(Type.String()),
  checkpoints: Type.Optional(Type.Array(Type.Union([
    Type.Literal("send"),
    Type.Literal("ending"),
    Type.Literal("artifact"),
    Type.Literal("rollout"),
  ]))),
  api_signals: Type.Optional(Type.Array(CheckApiSignalSchema)),
  // JS regex sources; a leading (?i) makes one case-insensitive.
  patterns: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // Word list: word boundaries, case-insensitive.
  words: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // Question gate: questions are asked only when one of these matches (same syntax as patterns).
  prefilter: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  min_chars: Type.Optional(Type.Integer({ minimum: 0 })),
  // Decision chain of this check's questions (a system-one [models.*] key), in a
  // call of its own. Unset = the point's chain (the duplicate chain for a duplicate check).
  model: Type.Optional(Type.String({ minLength: 1 })),
  // With `model`: also ask the questions in the point's call, as a backup used
  // only for questions the check's own chain leaves unanswered. Default false.
  point_backup: Type.Optional(Type.Boolean()),
  questions: Type.Optional(Type.Array(CheckQuestionSchema)),
  // Per-question thresholds, keyed by question name (or source, for an unnamed
  // question): overrides the thresholds of the built-in or configured questions.
  thresholds: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.Number({ minimum: 0, maximum: 1 }))),
});

const RefusalRuleSchema = StrictObject({
  name: Type.String({ minLength: 1 }),
  // Conditions; omitted = any. `tasks` matches when any of the session's routed
  // tasks (or the built-in `proactive` / `other`) is listed; a taskless session never.
  sites: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
  reasons: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
  exclude_reasons: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
  from_models: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
  agents: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
  tasks: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // Chat models tried in order: a [models.*] key, or "@same" (the model that
  // refused), or { model, tries } (tries default 1, at most 10). Repeats allowed.
  models: Type.Array(
    Type.Union([
      Type.String({ minLength: 1 }),
      StrictObject({
        model: Type.String({ minLength: 1 }),
        tries: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
      }),
    ]),
    { minItems: 1 },
  ),
  // Whether a judged (soft) refusal triggers a redo. Default "redo".
  soft: Type.Optional(Type.Union([Type.Literal("redo"), Type.Literal("observe")])),
  // Chat sites, when every entry refused. Default "send_last".
  on_exhausted: Type.Optional(Type.Union([Type.Literal("send_last"), Type.Literal("withhold"), Type.Literal("park")])),
});

const DecisionsSchema = StrictObject({
  // Master switch. Off (default) = no decision model is ever called and every
  // point behaves exactly as without this feature.
  enabled: Type.Optional(Type.Boolean()),
  // Default decision chain for every point: a `[models.*]` key with api = "system-one".
  model: Type.Optional(Type.String({ minLength: 1 })),
  // Hard timeout per evaluation (whole chain). Default 3000.
  timeout_ms: Type.Optional(Type.Integer({ minimum: 100 })),
  // Connection reuse for decision calls. Points send bursts of parallel
  // requests minutes apart; with the default pool (HTTP/1.1, idle sockets kept
  // 4 s) each burst opens fresh TLS connections, which costs a handshake per
  // request on a high-latency link. Either knob gives decision calls a pool of
  // their own: http2 = true negotiates HTTP/2, whose idle connections stay open
  // (pinged) between bursts; keep_alive_ms keeps idle HTTP/1.1 sockets that long
  // (servers often close them sooner). POSTs are not multiplexed, so the pool
  // grows to the largest burst. connection_ttl_ms (default 1800000 with the
  // pool) retires a pooled connection after that long, so one that died
  // silently (a network drop) cannot linger. All unset (default) = the
  // process-wide fetch, as before.
  http2: Type.Optional(Type.Boolean()),
  keep_alive_ms: Type.Optional(Type.Integer({ minimum: 1000, maximum: 3_600_000 })),
  connection_ttl_ms: Type.Optional(Type.Integer({ minimum: 60_000, maximum: 86_400_000 })),
  // Default confidence floor for choice/score verdicts. Default 0.6.
  min_confidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  // Default state cap (tokens). Default 8000.
  state_max_tokens: Type.Optional(Type.Integer({ minimum: 100 })),
  // Two-to-four line operator-written summary of the bot's persona, used in
  // question instructions (never in state).
  persona: Type.Optional(Type.String()),
  // Per-member threshold overrides, keyed by `[models.*]` key: a threshold name
  // ("min_confidence") overrides it for every point, "<point>.<name>" for one.
  calibration: Type.Optional(Type.Record(Type.String(), Type.Record(Type.String(), Type.Number({ minimum: 0, maximum: 1 })))),
  // Default vision decision chain (a system-one chain whose members declare
  // "image" input). Unset = no vision evaluations; every point uses captions.
  vision_model: Type.Optional(Type.String({ minLength: 1 })),
  // Hard timeout of a vision evaluation (whole chain). Default 8000.
  vision_timeout_ms: Type.Optional(Type.Integer({ minimum: 100 })),
  // Most images per evaluation (further capped by the member's decision.max_images). Default 4.
  max_images: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
  // Images are downscaled to at most this many pixels. Default 1000000.
  image_max_pixels: Type.Optional(Type.Integer({ minimum: 1024 })),
  // ... and re-encoded as JPEG under this many bytes. Default 200000.
  max_image_bytes: Type.Optional(Type.Integer({ minimum: 1024 })),
  routing: Type.Optional(DecisionRoutingSchema),
  records: Type.Optional(DecisionRecordsSchema),
  checks: Type.Optional(DecisionChecksSchema),
  audit: Type.Optional(DecisionAuditSchema),
  late_addition: Type.Optional(DecisionLateAdditionSchema),
  implicit_reply: Type.Optional(DecisionImplicitReplySchema),
  memory: Type.Optional(DecisionMemorySchema),
});

const AgentModelsSchema = StrictObject({
  /**
   * Per-session-type model overrides — chat lane (spec PER-AGENT-MODEL-OVERRIDES §3/§4).
   * Flat map: session-type name → `[models.*]` logical name. The agent override
   * shadows the global value at the SAME rung; it never reorders the ladder (§4):
   * rung 1 = type-specific, rung 2 = "default" type, rung 3 = literal "default".
   * Valid keys: declared `[agent.session_types]` keys, the literal `"default"`,
   * or a role-designated type name (`proactive`, `summarize`, `condense`, `diary`).
   * Unknown keys are a startup error (§7 typo/stale-entry protection).
   */
  session_types: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.String({ minLength: 1 }))),
  /**
   * Per-agent captioning model overrides (spec PER-AGENT-MODEL-OVERRIDES §3/§4).
   * See `AgentModelsCaptioningSchema` for the two-level shadowing semantics.
   * Overrides for an unconfigured global `[captioning]` table are a startup error (§7).
   */
  captioning: Type.Optional(AgentModelsCaptioningSchema),
  /**
   * Per-agent image-generation model overrides (spec PER-AGENT-MODEL-OVERRIDES §3/§4).
   * `pro` shadows `image_gen.models.pro`; `flash` shadows `image_gen.models.flash`.
   * Overrides when no global `[image_gen]` table exists are a startup error (§7).
   */
  image_gen: Type.Optional(StrictObject({
    /** Per-agent pro-tier image-gen model — shadows `image_gen.models.pro`. */
    pro: Type.Optional(Type.String({ minLength: 1 })),
    /** Per-agent flash-tier image-gen model — shadows `image_gen.models.flash`. */
    flash: Type.Optional(Type.String({ minLength: 1 })),
    /** Per-agent model overrides for named `[image_gen.tools.<name>]` entries (spec IMAGE-GEN-V2 §2.2). */
    tools: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.String({ minLength: 1 }))),
  })),
  /**
   * Per-agent x_search model overrides (spec PER-AGENT-MODEL-OVERRIDES §3/§4).
   * `model` shadows `x_search.model`; `deep_model` shadows `x_search.deep_model`.
   * The deep→fast fall-through is evaluated after per-agent/global shadowing of each
   * key (§4): when both agent and global `deep_model` are absent, the resolved fast
   * value (the agent's `model` override, if set, else the global `x_search.model`)
   * serves the deep tier. Overrides when no global `[x_search]` table → startup error (§7).
   */
  x_search: Type.Optional(StrictObject({
    /** Per-agent fast x_search model — shadows `x_search.model`. */
    model: Type.Optional(Type.String({ minLength: 1 })),
    /** Per-agent deep x_search model — shadows `x_search.deep_model`. */
    deep_model: Type.Optional(Type.String({ minLength: 1 })),
  })),
});

/**
 * Per-agent identity block (spec MULTI-AGENT-SUPPORT §4.1).
 * Each entry under `[agents.*]` declares one named agent's workspace,
 * and optionally its own sandbox (strict mode, §10) and browser profile (§10a).
 */
const AgentBlockSchema = StrictObject({
  /** Absolute or relative path to this agent's workspace root directory. */
  workspace_root: Type.String({ minLength: 1 }),
  /**
   * Optional summary mirroring donor (spec MULTI-AGENT-SUPPORT §10b).
   * When set, this agent's timelines that share a channel with the named donor
   * agent receive mirrored summaries from the donor rather than generating their
   * own. The donor agent must be declared and must not itself have summaries_from
   * (no chains). Default off: absent → native summarization for all timelines.
   */
  summaries_from: Type.Optional(Type.String({ minLength: 1 })),
  /**
   * Per-agent model overrides (spec PER-AGENT-MODEL-OVERRIDES §3).
   * When set, each sub-table selectively overrides the global model role assignments
   * for this agent — the `[models.*]` registry stays shared. Absent → all roles
   * resolve exactly as today's global-only behavior (§2 design principle 2).
   * Cross-field validated at startup (§7): unknown model names, broken chains,
   * overrides for unconfigured subsystems, and `summaries_from` conflicts all fail.
   */
  models: Type.Optional(AgentModelsSchema),
  /**
   * Per-agent sandbox override (spec MULTI-AGENT-SUPPORT §10 "strict" mode).
   * When set, this agent gets its own dedicated container. Overrides `[sandbox]`
   * wholesale — no per-key merge. Agents without this block share the global
   * `[sandbox]` container ("shared soft-isolation" mode).
   */
  sandbox: Type.Optional(SandboxBlockSchema),
  /**
   * Per-agent browser profile (spec MULTI-AGENT-SUPPORT §10a).
   * When set, this agent gets its own `BrowserSession` (own Manager profile,
   * lazily launched on first use). Agents without this block get no browser tools.
   * Connection settings (`manager_url`, `auth_token`, timeouts, etc.) are
   * inherited from the global `[browser]` block.
   */
  browser: Type.Optional(StrictObject({
    profile_name: Type.String({ minLength: 1 }),
  })),
  /**
   * Per-agent MCP server allowlist (spec PER-AGENT-MCP-SCOPING).
   * When absent (default), this agent sees tools from ALL configured
   * `[mcp.servers.*]` — identical to today's behavior. When present, only
   * tools from the listed servers (`mcp_<server>_*`) are visible to every
   * session of this agent (chat and worker types alike). An empty array `[]`
   * is valid: this agent gets no MCP tools at all. Only meaningful under an
   * `[agents]` table (no legacy-mode variant). Cross-field validated at
   * startup: every listed key must name a configured `[mcp.servers.<key>]`
   * block — a missing key is a startup error (catches typos and stale entries
   * when a server is removed from config).
   */
  mcp_servers: Type.Optional(Type.Array(Type.String())),
  /**
   * Per-agent decision-model overrides (ARCHITECTURE.md §8h). Same shape as
   * `[decisions]`; tables deep-merge over the global block (agent wins), except
   * `routing.tasks`, which replaces the global task map wholesale.
   */
  decisions: Type.Optional(DecisionsSchema),
  /**
   * Per-agent check overrides (spec REFUSAL-HANDLING §4.3): each entry deep-merges
   * over the global `[checks.<code>]` (or built-in) entry of the same code. Only
   * existing codes may be overridden.
   */
  checks: Type.Optional(Type.Record(Type.String({ minLength: 1 }), CheckSchema)),
  /**
   * Per-agent memory filters (ARCHITECTURE.md §9c "Memory filters"): each table
   * deep-merges over the global `[retrieval.filters.<key>]` of the same key
   * (`enabled = false` turns a global filter off for this agent); new keys add
   * filters; `pending` and `model` override the global settings.
   */
  retrieval: Type.Optional(StrictObject({
    filters: Type.Optional(RetrievalFiltersSchema),
  })),
});

/**
 * Sibling-reply suppression settings (spec MULTI-AGENT-SUPPORT §9).
 * Controls whether one in-process bot account can trigger another.
 * Default `replies = "never"` suppresses all sibling triggers.
 */
const SiblingsSchema = StrictObject({
  /**
   * "never" (default): sibling messages are ingested and stored but never
   * trigger a session.
   * "capped": sibling mention/reply triggers only while the chain count is
   * below max_bot_chain; all agents go silent once the cap is reached until
   * a human speaks (spec MULTI-AGENT-SUPPORT §9).
   */
  replies: Type.Optional(
    Type.Union([Type.Literal("never"), Type.Literal("capped")]),
  ),
  /**
   * In "capped" mode: maximum consecutive bot-authored messages allowed
   * since the last human message before all agents go silent.
   * Counting is knob-independent: webhook-authored messages count as human;
   * self, sibling, and flagged third-party bot messages count as bot.
   * Default: 4. Minimum: 1.
   */
  max_bot_chain: Type.Optional(Type.Integer({ minimum: 1 })),
  /**
   * Controls whether genuine third-party Discord bot senders (author.bot set,
   * no webhook_id) can trigger the agent without limit or are subject to the
   * same max_bot_chain window as siblings.
   * "unlimited" (default): today's behaviour — third-party bots trigger without
   * any bot-chain gate, byte-identical to pre-Phase-5b.
   * "capped": third-party bots are subject to the same chain window as siblings.
   * Webhook-authored messages (webhook_id set) are ALWAYS treated as human
   * regardless of this knob — they relay real humans through bridges.
   * Matrix has no reliable bot marker; this knob is Discord-only (spec §9/§14).
   */
  third_party_bots: Type.Optional(
    Type.Union([Type.Literal("unlimited"), Type.Literal("capped")]),
  ),
});

/**
 * Top-level `[discord]` block — a peer of `[matrix]`. Default: enabled = false,
 * no accounts. Validated at startup but not yet consumed by the provider
 * (Discord provider wired in Phase 3+).
 */
const DiscordSchema = StrictObject({
  enabled: Type.Boolean(),
  trigger_hold_ms: Type.Optional(Type.Number({ minimum: 0 })),
  accounts: Type.Optional(Type.Record(Type.String(), DiscordAccountSchema)),
});

/**
 * Per-account config for an IRC connection (spec IRC-SUPPORT-DESIGN §8).
 * `sasl_password` and `server_password` are auto-redacted by the existing
 * secret-key regex (`/(api[_-]?key|token|password|secret|access[_-]?token)/i`).
 */
const IrcAccountSchema = StrictObject({
  /** IRC server hostname or IP address. */
  host: Type.String({ minLength: 1 }),
  /** Server port. Defaults to 6697 (TLS) or 6667 (plaintext) when absent. */
  port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
  /** Connect over TLS. Defaults to true when port is 6697 or absent. */
  tls: Type.Optional(Type.Boolean()),
  /** Requested nick. */
  nick: Type.String({ minLength: 1 }),
  /**
   * Fallback nicks, tried in order when `nick` is unavailable at registration
   * (in use, colliding, temporarily held or rejected). After these the provider
   * tries a few nicks derived from `nick` (`nick_`, `nick__`, `nick1`…`nick3`).
   * Once registered on a fallback it keeps retrying `nick` and switches back
   * when it frees up.
   */
  alt_nicks: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  /** IRC username (ident). Defaults to nick when absent. */
  username: Type.Optional(Type.String({ minLength: 1 })),
  /** IRC real name / gecos. Defaults to nick when absent. */
  realname: Type.Optional(Type.String({ minLength: 1 })),
  /** SASL PLAIN username. When set alongside sasl_password, SASL is required. */
  sasl_user: Type.Optional(Type.String({ minLength: 1 })),
  /**
   * SASL PLAIN password. Redacted by the existing secret-key regex.
   * When set alongside sasl_user, the library requests the `sasl` cap.
   */
  sasl_password: Type.Optional(Type.String()),
  /**
   * Server password (PASS command). Redacted by the existing secret-key regex.
   * Used for server-level authentication independent of SASL.
   */
  server_password: Type.Optional(Type.String()),
  /**
   * Channels to join on connect and rejoin on reconnect.
   * Each entry must start with a channel-prefix character (e.g. `#general`).
   */
  channels: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  /** Accept private messages (queries) from users (default true). */
  dm_enabled: Type.Optional(Type.Boolean()),
  /**
   * Agent this account belongs to (spec MULTI-AGENT-SUPPORT §4.1).
   * Defaults to the account key when absent. Only valid when an [agents] table
   * is present; a validation error in legacy mode.
   */
  agent: Type.Optional(Type.String({ minLength: 1 })),
});

/**
 * Top-level `[irc]` block (spec IRC-SUPPORT-DESIGN §8). Default-off: absent
 * block or `enabled = false` produces byte-identical behaviour to pre-IRC builds.
 */
const IrcSchema = StrictObject({
  enabled: Type.Boolean(),
  /** Trigger debounce window in ms (same semantics as matrix.trigger_hold_ms). */
  trigger_hold_ms: Type.Optional(Type.Number({ minimum: 0 })),
  /**
   * Name of a `[media_hosts.*]` block. When set, `send_message` media is
   * published there and sent as links (ARCHITECTURE.md §6d "Hosted
   * attachments"); unset, IRC sends no attachments. Unknown name = startup error.
   */
  media_host: Type.Optional(Type.String({ minLength: 1 })),
  accounts: Type.Optional(Type.Record(Type.String(), IrcAccountSchema)),
});

/**
 * One `[media_hosts.<name>]` block: a place outbound attachments are published
 * to as public URLs, for providers with no native upload (ARCHITECTURE.md §6d
 * "Hosted attachments"). `directory` writes into `path`, which the operator
 * serves at `base_url` with a static web server.
 */
const MediaHostSchema = StrictObject({
  kind: Type.Literal("directory"),
  /** Directory the files are written to (created when missing). */
  path: Type.String({ minLength: 1 }),
  /** Public URL prefix that serves `path`: absolute http(s), no query or fragment. */
  base_url: Type.String({ minLength: 1 }),
  /** Largest file accepted, in bytes. Default 25 MiB. */
  max_bytes: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Media kinds accepted. Default image, video, audio ("file" is opt-in). */
  types: Type.Optional(
    Type.Array(
      Type.Union([Type.Literal("image"), Type.Literal("video"), Type.Literal("audio"), Type.Literal("file")]),
      { minItems: 1 },
    ),
  ),
});

// Content-addressed attachment store (spec MULTI-AGENT-SUPPORT §11.5 / §13 Phase 5d).
// Default-off: the block must be present AND enabled = true for the store to activate.
// `path` is the store root; it must be on the same filesystem as every agent workspace
// root (validated at startup via a cross-device link() probe — fail-fast with a clear
// error if any workspace is on a different device).
const AttachmentStoreSchema = StrictObject({
  // Master switch. false (or block absent) = no store; behaviour is byte-identical
  // to pre-Phase-5d. No probe runs and no extra I/O occurs when disabled.
  enabled: Type.Optional(Type.Boolean()),
  // Store root directory. Relative paths resolve against cwd (same convention as
  // other dir keys). Must be on the same filesystem as all workspace roots.
  // Default when enabled but unset: "./attachment-store".
  path: Type.Optional(Type.String({ minLength: 1 })),
});

const MediaImageSchema = StrictObject({
  max_total_pixels: Type.Optional(Type.Number({ minimum: 1 })),
  max_total_pixels_hard: Type.Optional(Type.Number({ minimum: 1 })),
  min_shortest_side: Type.Optional(Type.Number({ minimum: 1 })),
  max_bytes: Type.Optional(Type.Number({ minimum: 1 })),
  mozjpeg: Type.Optional(Type.Boolean()),
});

const MediaVideoSchema = StrictObject({
  max_resolution: Type.Optional(Type.Number({ minimum: 1 })),
  max_bytes: Type.Optional(Type.Number({ minimum: 1 })),
  max_duration_seconds: Type.Optional(Type.Number({ minimum: 1 })),
  gpu_acceleration: Type.Optional(Type.Boolean()),
  x264_preset: Type.Optional(Type.String()),
  cache_max_bytes: Type.Optional(Type.Number({ minimum: 0 })),
  cache_target_bytes: Type.Optional(Type.Number({ minimum: 0 })),
});

const MediaAudioSchema = StrictObject({
  max_bytes: Type.Optional(Type.Number({ minimum: 1 })),
  max_duration_seconds: Type.Optional(Type.Number({ minimum: 1 })),
});

const MediaSchema = StrictObject({
  download_size_limit: Type.Optional(Type.Number({ minimum: 1 })),
  image: Type.Optional(MediaImageSchema),
  video: Type.Optional(MediaVideoSchema),
  audio: Type.Optional(MediaAudioSchema),
});

const McpServerSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  url: Type.String({ minLength: 1 }),
  transport: Type.Optional(Type.Union([
    Type.Literal("streamable-http"),
    Type.Literal("sse"),
  ])),
  headers: Type.Optional(Type.Record(Type.String(), Type.String())),
  // Effect class per tool (the tool's bare MCP name), overriding the server's
  // tool annotations (ARCHITECTURE.md §10 "Tool effect classes").
  effects: Type.Optional(Type.Record(Type.String(), Type.Union([
    Type.Literal("redo_safe"),
    Type.Literal("repeatable"),
    Type.Literal("undoable"),
    Type.Literal("irreversible"),
  ]))),
});

const McpSchema = StrictObject({
  servers: Type.Record(Type.String(), McpServerSchema),
  // Bounded background retry for servers whose initial startup connection
  // fails (typically a boot-order artifact: the process is up before its
  // network egress or DNS is ready). On a late success the server's tools are
  // registered and reach every session created afterwards. Defaults
  // (DEFAULT_STARTUP_RETRY in src/mcp/client-pool.ts): 5 attempts, 5s initial
  // delay doubling per attempt, capped at 60s. 0 attempts disables the retry.
  startup_retry_max_attempts: Type.Optional(Type.Integer({ minimum: 0 })),
  startup_retry_initial_delay_ms: Type.Optional(Type.Number({ minimum: 100 })),
  startup_retry_max_delay_ms: Type.Optional(Type.Number({ minimum: 100 })),
});

const EnrichmentSchema = StrictObject({
  worker_count: Type.Optional(Type.Number({ minimum: 1 })),
  fetch_timeout_ms: Type.Optional(Type.Number({ minimum: 1000 })),
  trigger_wait_timeout_ms: Type.Optional(Type.Number({ minimum: 0 })),
  max_previews_per_message: Type.Optional(Type.Number({ minimum: 0 })),
  max_retries: Type.Optional(Type.Number({ minimum: 0 })),
});

// X.com enrichment via the FxTwitter API + the x_fetch tool (ARCHITECTURE.md
// §7a/§10). Top-level rather than [enrichment.fxtwitter]: two consumers share
// it (the enrichment worker and the x_fetch tool), and a flat top-level table
// keeps the two seams' config side by side. No byte caps here — all media fetches ride the
// global media.download_size_limit. The compact-tier truncation (280/140) is
// a renderer constant, not config. Cross-field sanity (default_max_chars <=
// max_chars_limit <= max_total_chars) is validated at app wiring.
const FxTwitterSchema = StrictObject({
  // false → X status URLs are NOT previewed at all (no Synapse fallback —
  // deliberately: the Synapse og-card for X is noise, not signal).
  enabled: Type.Optional(Type.Boolean()),
  // Self-hostable mirror override.
  api_base: Type.Optional(Type.String({ minLength: 1 })),
  fetch_timeout_ms: Type.Optional(Type.Number({ minimum: 1000 })),
  // Rich-tier text cap, applied independently per tweet node (text and
  // community note each). Generous-but-bounded: X premium long posts exceed it.
  max_text_chars: Type.Optional(Type.Integer({ minimum: 1 })),
  // false → individual photo assets instead of the mosaic collage.
  prefer_mosaic: Type.Optional(Type.Boolean()),
  // Per node (tweet and quote each); X's own per-post max is 4.
  max_videos_per_tweet: Type.Optional(Type.Integer({ minimum: 0 })),
  // Extra mirror base-domains recognized as X status hosts, merged into the
  // built-in set (subdomains of each are matched too). For new FixTweet/mirror
  // aliases the ecosystem invents, without a code change.
  extra_status_hosts: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  tool: Type.Optional(StrictObject({
    // Registers x_fetch — independent of the enrichment enable.
    enabled: Type.Optional(Type.Boolean()),
    default_max_chars: Type.Optional(Type.Integer({ minimum: 1 })),
    max_chars_limit: Type.Optional(Type.Integer({ minimum: 1 })),
    // Cap on the assembled document (paginated via offset); the total must
    // accommodate long-form posts, hence well above any single window.
    max_total_chars: Type.Optional(Type.Integer({ minimum: 1 })),
    // Image blocks per call via view_media.
    max_view_blocks: Type.Optional(Type.Integer({ minimum: 1 })),
  })),
});

// YouTube video understanding via yt-dlp (spec/YOUTUBE-VIDEO-UNDERSTANDING.md §9).
// Three sections mirror the three-tier design: [youtube] (master + subprocess
// knobs), [youtube.enrichment] (T1 automatic enrichment), [youtube.tool]
// (T2 youtube_fetch windowing). Cross-field sanity validated at app wiring:
// [youtube.tool]: default_max_chars <= max_chars_limit <= max_total_chars;
// [youtube.enrichment].enabled requires [youtube].enabled.
const YouTubeEnrichmentSchema = StrictObject({
  // T1 enrichment: on by default, gated to caption-eligible messages (analog of
  // captioning.caption_all / caption_assistant_messages gating). `enrich_all`
  // lifts the gate to every message carrying a YouTube link (no LLM cost).
  enabled: Type.Optional(Type.Boolean()),
  enrich_all: Type.Optional(Type.Boolean()),
  // Characters of the folded transcript shown in the T1 link preview head.
  transcript_head_chars: Type.Optional(Type.Integer({ minimum: 1 })),
  // When true, download + store + caption the video thumbnail as a preview_media
  // asset (one image-caption call per link, governed by existing captioning gates).
  thumbnail: Type.Optional(Type.Boolean()),
});

const YouTubeToolSchema = StrictObject({
  // Windowing — identical mechanics and cross-field constraints as [fxtwitter.tool].
  max_total_chars: Type.Optional(Type.Integer({ minimum: 1 })),
  default_max_chars: Type.Optional(Type.Integer({ minimum: 1 })),
  max_chars_limit: Type.Optional(Type.Integer({ minimum: 1 })),
  // Default + cap for workspace file downloads (§6a).
  download_max_height: Type.Optional(Type.Integer({ minimum: 1 })),
});

const YouTubeSchema = StrictObject({
  // Master switch; effective only when yt-dlp binary probe succeeds at startup.
  enabled: Type.Optional(Type.Boolean()),
  // Path to the yt-dlp binary (default "yt-dlp", resolved from PATH).
  yt_dlp_path: Type.Optional(Type.String({ minLength: 1 })),
  // Maximum file size for downloads passed as --max-filesize (bytes).
  max_download_bytes: Type.Optional(Type.Integer({ minimum: 1 })),
  // Max concurrent yt-dlp subprocesses across all callers.
  concurrency: Type.Optional(Type.Integer({ minimum: 1 })),
  // Per-subprocess wall-clock timeout (ms); the process is SIGKILL'd on expiry.
  timeout_ms: Type.Optional(Type.Integer({ minimum: 1 })),
  // Optional cookies file (--cookies) for bot-detection / age-restricted videos.
  // Intentionally not templated here — set it in local config. The field name
  // does not match the secret regex so it is NOT auto-redacted (it is a path,
  // not a secret value).
  cookies_file: Type.Optional(Type.String({ minLength: 1 })),
  enrichment: Type.Optional(YouTubeEnrichmentSchema),
  tool: Type.Optional(YouTubeToolSchema),
});

// Unified registry (spec MODEL-FALLBACK §2.3): captioning models are NAMED
// references into `[models.*]` (connection / provider / cost / rate_limit_group /
// Yotsuba (4chan) enrichment + browsing tool (spec/YOTSUBA-SUPPORT.md §10).
// Three sub-tables: [yotsuba] (transport + rate limiting), [yotsuba.enrichment]
// (T1 link preview enrichment), [yotsuba.preview] (preview parameters),
// [yotsuba.tool] (T2 tool parameters). Cross-field sanity validated at app wiring:
// page_tokens <= page_tokens_max; bases are https:// URLs; extra_hosts are bare
// hostnames. Feature off ([features].yotsuba = false or absent) is valid and inert.
const YotsubaEnrichmentSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  media_boards: Type.Optional(Type.String({ enum: ["all", "worksafe"] })),
  board_previews: Type.Optional(Type.Boolean()),
});

const YotsubaPreviewSchema = StrictObject({
  ambient_chars: Type.Optional(Type.Integer({ minimum: 1 })),
  op_excerpt_words: Type.Optional(Type.Integer({ minimum: 1 })),
  latest_replies: Type.Optional(Type.Integer({ minimum: 0 })),
  replied_to_max: Type.Optional(Type.Integer({ minimum: 0 })),
  replies_max: Type.Optional(Type.Integer({ minimum: 0 })),
  board_threads: Type.Optional(Type.Integer({ minimum: 0 })),
  trigger_headline_chars: Type.Optional(Type.Integer({ minimum: 1 })),
  trigger_link_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
  trigger_group_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
  trigger_group_files: Type.Optional(Type.Integer({ minimum: 0 })),
});

const YotsubaToolConfigSchema = StrictObject({
  page_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
  page_tokens_max: Type.Optional(Type.Integer({ minimum: 1 })),
  files_per_page: Type.Optional(Type.Integer({ minimum: 0 })),
  view_max_files: Type.Optional(Type.Integer({ minimum: 0 })),
  pdf_max_chars: Type.Optional(Type.Integer({ minimum: 0 })),
  catalog_default_limit: Type.Optional(Type.Integer({ minimum: 1 })),
  catalog_max_limit: Type.Optional(Type.Integer({ minimum: 1 })),
  max_download_files: Type.Optional(Type.Integer({ minimum: 1 })),
});

const YotsubaSchema = StrictObject({
  api_base: Type.Optional(Type.String({ minLength: 1 })),
  media_base: Type.Optional(Type.String({ minLength: 1 })),
  site_base: Type.Optional(Type.String({ minLength: 1 })),
  extra_hosts: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  min_request_interval_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  max_in_flight: Type.Optional(Type.Integer({ minimum: 1 })),
  media_min_request_interval_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  media_max_in_flight: Type.Optional(Type.Integer({ minimum: 1 })),
  timeout_ms: Type.Optional(Type.Integer({ minimum: 1 })),
  max_response_bytes: Type.Optional(Type.Integer({ minimum: 1 })),
  enrichment: Type.Optional(YotsubaEnrichmentSchema),
  preview: Type.Optional(YotsubaPreviewSchema),
  tool: Type.Optional(YotsubaToolConfigSchema),
});

// any `fallback` chain live on the referenced block) — the old inline caption
// model block (id/endpoint/api_key/provider/cost/rate_limit_group) is gone.
// NOTE: the per-modality `concurrency` alias (deprecated transitional knob) was
// removed (review issue #29): caption-inference concurrency is governed by the
// captioning rate-limit group's `max_in_flight` ([rate_limits.llm.*], spec §9.4).
const ModalityConfigSchema = StrictObject({
  prompt: Type.Optional(Type.String()),
  max_chars: Type.Optional(Type.Number({ minimum: 1 })),
  max_tokens: Type.Optional(Type.Number({ minimum: 1 })),
  timeout_ms: Type.Optional(Type.Number({ minimum: 1000 })),
  // `[models.*]` block name for this modality; unset = the top-level captioning
  // `model`, else the `default` model.
  model: Type.Optional(Type.String({ minLength: 1 })),
});

// Avatar captions (ARCHITECTURE.md §7a "Avatar captions"): one plain caption per
// unique avatar image on the image caption model; only the prompt and length differ.
const AvatarCaptioningSchema = StrictObject({
  prompt: Type.Optional(Type.String({ minLength: 1 })),
  max_chars: Type.Optional(Type.Integer({ minimum: 1 })),
});

const CaptioningSchema = StrictObject({
  // `[models.*]` block name shared by all modalities unless overridden per
  // modality; unset = the `default` model.
  model: Type.Optional(Type.String({ minLength: 1 })),
  worker_count: Type.Optional(Type.Number({ minimum: 1 })),
  caption_all: Type.Optional(Type.Boolean()),
  caption_assistant_messages: Type.Optional(Type.Boolean()),
  trigger_wait_timeout_ms: Type.Optional(Type.Number({ minimum: 0 })),
  max_retries: Type.Optional(Type.Number({ minimum: 0 })),
  image: Type.Optional(ModalityConfigSchema),
  video: Type.Optional(ModalityConfigSchema),
  audio: Type.Optional(ModalityConfigSchema),
  avatar: Type.Optional(AvatarCaptioningSchema),
});

// Avatar cache + ingest tracker (ARCHITECTURE.md §6b "Avatar tracking"). All
// optional; the tracker is off unless `auto_caption = true` (the cache is still
// filled and read by the avatar and member_info tools).
const AvatarsSchema = StrictObject({
  auto_caption: Type.Optional(Type.Boolean()),
  deny_rooms: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  recheck_interval_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  member_info_image: Type.Optional(Type.Boolean()),
  member_info_image_px: Type.Optional(Type.Integer({ minimum: 16, maximum: 2048 })),
});

const ObservabilityServerSchema = StrictObject({
  // Off by default; the operator opts in via local config (memory:
  // feedback_explicit_deployment_config — ship defaults, set real values
  // explicitly). When false, no server is started.
  enabled: Type.Boolean(),
  // Bind localhost only; the console is for the operator, not end users (spec §1).
  bind: Type.String(),
  port: Type.Integer({ minimum: 1, maximum: 65535 }),
  // When set, required as a bearer token on every request and SSE connection.
  // The key name matches the secret-redaction regex (`token`), so the loader
  // auto-registers the value for redaction in logs and JSON responses.
  //
  // `minLength: 1` enforces the fail-fast distinction (issue #5): the key being
  // ABSENT means auth is intentionally disabled (localhost-operator default),
  // whereas a key PRESENT but empty (e.g. `${MIKUSWARM_CONSOLE_TOKEN}` expanding to
  // "") is a misconfiguration that would otherwise silently open the console —
  // it is rejected at load time. Whitespace-only tokens are caught by the
  // explicit guard in the loader (schema length alone can't see them).
  auth_token: Type.Optional(Type.String({ minLength: 1 })),
});

const ObservabilitySchema = StrictObject({
  server: Type.Optional(ObservabilityServerSchema),
  // Capacity of the in-memory LLM request ring backing GET /api/llm-requests
  // (spec LLM-FAILURE-HANDLING §9.2). Not durable by design — the LLM gateway holds
  // the authoritative wire log; this adds session/priority attribution,
  // admission wait, attempt numbering, and failures that never hit the wire.
  llm_request_ring_size: Type.Optional(Type.Number({ minimum: 1 })),
});

export type ObservabilityServerConfig = Static<typeof ObservabilityServerSchema>;

// Browser-use backend (ARCHITECTURE.md browser section; spec/BROWSER-USE.md).
// Off by default; the harness connects to an operator-run CloakBrowser-Manager
// over HTTP and degrades gracefully if it is down (it does NOT manage the
// container). All fields are set explicitly in local config per the
// explicit-deployment-config convention.
const BrowserSchema = StrictObject({
  enabled: Type.Boolean(),
  // CloakBrowser-Manager base URL (loopback-published REST + CDP-WS proxy).
  manager_url: Type.String({ minLength: 1 }),
  // Matches the Manager's AUTH_TOKEN. Passed as `Authorization: Bearer` on REST
  // and on connectOverCDP (forwarded on the WS upgrade — phase-0 verified). The
  // key name ends in `token`, so the loader auto-registers it for log redaction.
  // Optional + minLength:1: ABSENT means the Manager runs token-less (localhost
  // isolation only); PRESENT-but-empty is a misconfiguration and is rejected.
  auth_token: Type.Optional(Type.String({ minLength: 1 })),
  // The single persistent identity. Resolved by name each boot; created lazily
  // with auto_launch=true if absent. In agents mode, this is unset at the global
  // level (a startup error if set); each agent declares its own profile_name
  // under [agents.<name>.browser]. In legacy mode, absent ⇒ code default "miku"
  // (spec MULTI-AGENT-SUPPORT §10a / §4.2 schema-optional treatment).
  profile_name: Type.Optional(Type.String({ minLength: 1 })),
  // NOTE: `platform` (fingerprint platform spoof) was removed: the Manager now
  // derives the fingerprint platform from its host runtime and rejects the field
  // on profile create, so a stale key fail-fasts here instead of breaking the
  // first browser use of a new profile.
  // Stable fingerprint seed (create-once). 0 (or unset) ⇒ let the Manager pick a
  // random seed once and persist it; a drifting seed defeats the "same person".
  fingerprint_seed: Type.Optional(Type.Number({ minimum: 0 })),
  // Bézier-curve mouse + per-character typing — a stronger "real user" signal.
  humanize: Type.Boolean(),
  // Gate browser act:evaluate (arbitrary JS in the page), mirroring OpenClaw.
  evaluate_enabled: Type.Boolean(),
  // Optional fingerprint screen size (defaults to the Manager's 1920x1080).
  screen_width: Type.Optional(Type.Integer({ minimum: 1 })),
  screen_height: Type.Optional(Type.Integer({ minimum: 1 })),
  // Profile timezone/locale. Default to agent.timezone (and a derived locale)
  // unless overridden here, so the browser and chat persona agree on locale.
  timezone: Type.Optional(Type.String({ minLength: 1 })),
  locale: Type.Optional(Type.String({ minLength: 1 })),
  // Optional egress proxy: http(s)://… or socks5://… (host:port:user:pass is
  // normalized by the Manager). Empty ⇒ direct egress through the hardened bridge.
  proxy: Type.Optional(Type.String()),
  // Match the spoofed timezone/locale to the proxy's exit IP.
  geoip: Type.Boolean(),
  // Auto-handling of JS alert/confirm/prompt so a dialog can never hang a page.
  // alert is always accepted; this controls confirm/prompt.
  dialog_policy: Type.Union([Type.Literal("dismiss"), Type.Literal("accept")]),
  // Truncate AI snapshots to bound context cost.
  snapshot_max_chars: Type.Integer({ minimum: 1000 }),
  // Max child frames (iframes) descended into per snapshot. 0 ⇒ main document
  // only (the pre-frames behavior). Child-frame content is appended under
  // [frame fN: url] boundaries with refs namespaced fN:eN, all still bounded by
  // snapshot_max_chars (a page full of ad iframes can't blow the budget).
  // Ceiling of 256: descending into more than a few dozen frames is already
  // absurd (and bounded by snapshot_max_chars anyway), so a few hundred is a
  // generous hard cap that fail-fasts an obviously fat-fingered value.
  snapshot_max_frames: Type.Integer({ minimum: 0, maximum: 256 }),
  // Per-navigation / per-action / connect (incl. first-launch cold start) timeouts.
  // Floor of 1000ms: a sub-second op/nav/connect timeout would spuriously fail
  // real work; the previous minimum of 1ms was a footgun, not a useful setting.
  nav_timeout_ms: Type.Integer({ minimum: 1000 }),
  act_timeout_ms: Type.Integer({ minimum: 1000 }),
  connect_timeout_ms: Type.Integer({ minimum: 1000 }),
  // Close a session's tab after this much idle, to bound tab growth. Floor is
  // the sweep interval (30000ms, SWEEP_INTERVAL_MS in src/browser/session.ts):
  // a smaller value would reap sessions on the very first sweep after a single
  // op, racing live tool calls (issue #1). Shipped default is 600000, well above
  // this floor.
  session_page_idle_ms: Type.Integer({ minimum: 30000 }),
  // Browser downloads (ARCHITECTURE.md §11b "Downloads"): the shared staging dir
  // AS SEEN BY THE BROWSER container — sent verbatim over CDP in
  // Browser.setDownloadBehavior. When the browser is enabled, set BOTH downloads
  // keys or NEITHER (cross-field validated in app.ts inside the `enabled` guard,
  // not the loader, per the proactive-posting precedent — so setting exactly one
  // is a startup error only when the browser is enabled, consistent with
  // manager_url/auth_token); both unset ⇒ downloads disabled, an explicit opt-in
  // that must match the deployment's mount topology (the bytes land in the
  // browser container's fs).
  downloads_dir: Type.Optional(Type.String({ minLength: 1 })),
  // The SAME storage as seen by the agent process; relative paths resolve against
  // cwd like the other dir keys. Two keys rather than one because only the compose
  // topology mounts both sides at one identical path — standalone (agent on host)
  // inherently sees the staging dir at a different path than the browser does.
  downloads_local_dir: Type.Optional(Type.String({ minLength: 1 })),
});

export type BrowserConfig = Static<typeof BrowserSchema>;

// Image generation/editing via Google's Gemini "nano banana" models. Unified
// registry (spec MODEL-FALLBACK §2.3): the `pro`/`flash` tiers REFERENCE
// `[models.*]` blocks by name — each carrying `endpoint` (the Gemini API root;
// the tool appends `/v1beta/models/<id>:generateContent`), `id` (wire model),
// `api_key`, `cost` (incl. the optional flat `per_image`), and any `fallback`
// chain. `base_url`/`api_key`/`costs` are gone (moved onto the referenced models).
const ComfyUiSwitchSchema = StrictObject({
  description: Type.String({ minLength: 1 }),
  lora_strength: Type.Optional(Type.Number({ minimum: -5.0, maximum: 5.0 })),
  default: Type.Optional(Type.Boolean()),
  prompt_prefix: Type.Optional(Type.String()),
  strip_negative_tags: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
});

export type ComfyUiSwitchConfig = Static<typeof ComfyUiSwitchSchema>;

const ImageGenToolConfigSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  kind: Type.Union([
    Type.Literal("openrouter-images"),
    Type.Literal("novelai"),
    Type.Literal("comfyui"),
    Type.Literal("gemini"),
  ]),
  model: Type.String({ minLength: 1 }),
  models: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.String({ minLength: 1 }))),
  default_model: Type.Optional(Type.String({ minLength: 1 })),
  label: Type.Optional(Type.String({ minLength: 1 })),
  description: Type.Optional(Type.String({ minLength: 1 })),
  skill: Type.Optional(Type.String({ minLength: 1 })),
  timeout_ms: Type.Optional(Type.Number({ minimum: 1000 })),
  output_subdir: Type.Optional(Type.String()),
  max_input_images: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  // OpenRouter-specific: "images" (POST /images, default) or "chat" (POST /chat/completions)
  openrouter_mode: Type.Optional(Type.Union([Type.Literal("images"), Type.Literal("chat")])),
  // NovelAI-specific knobs
  params_version: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
  default_steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  default_scale: Type.Optional(Type.Number({ minimum: 1, maximum: 15 })),
  default_sampler: Type.Optional(Type.String({ minLength: 1 })),
  default_noise_schedule: Type.Optional(Type.String({ minLength: 1 })),
  default_negative_prompt: Type.Optional(Type.String()),
  uc_preset: Type.Optional(Type.Integer({ minimum: 0, maximum: 4 })),
  quality_toggle: Type.Optional(Type.Boolean()),
  // ComfyUI-specific knobs
  workflow_file: Type.Optional(Type.String({ minLength: 1 })),
  workflow_presets: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.String({ minLength: 1 }))),
  default_workflow_preset: Type.Optional(Type.String({ minLength: 1 })),
  hires_scale: Type.Optional(Type.Number({ minimum: 1.0, maximum: 4.0 })),
  default_width: Type.Optional(Type.Integer({ minimum: 64, maximum: 4096 })),
  default_height: Type.Optional(Type.Integer({ minimum: 64, maximum: 4096 })),
  aspect_ratios: Type.Optional(
    Type.Record(
      Type.String({ minLength: 1 }),
      Type.Tuple([Type.Integer({ minimum: 64, maximum: 4096 }), Type.Integer({ minimum: 64, maximum: 4096 })]),
    ),
  ),
  poll_interval_ms: Type.Optional(Type.Integer({ minimum: 200, maximum: 30000 })),
  // Optional structured prompt preset for ComfyUI models (default off).
  prompt_preset: Type.Optional(Type.Union([Type.Literal("anima"), Type.Literal("moss")])),
  strip_score_tags: Type.Optional(Type.Boolean()),
  default_quality_prefix: Type.Optional(Type.String()),
  // When true on an image-accepting ComfyUI tool, require at least one reference image in `images`.
  require_images: Type.Optional(Type.Boolean()),
  // Optional named boolean workflow switches (e.g. toggling an adapter LoRA on/off via {{switch_<name>_strength}}).
  switches: Type.Optional(Type.Record(Type.String({ minLength: 1 }), ComfyUiSwitchSchema)),
});

const ImageGenTagIndexSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  db_path: Type.String({ minLength: 1 }),
  tool_name: Type.Optional(Type.String({ minLength: 1 })),
  default_format: Type.Optional(
    Type.Union([Type.Literal("anima"), Type.Literal("novelai"), Type.Literal("booru")]),
  ),
});

const ImageGenSchema = StrictObject({
  /**
   * Whether legacy `[image_gen.models]` (`image_generate`) is registered.
   * Defaults to true when `[image_gen.tools]` is empty/absent, and false when
   * `[image_gen.tools]` declares v2 tools (so baked defaults in 00-defaults.toml
   * do not leave a stale `image_generate` alongside v2 tools).
   */
  legacy_enabled: Type.Optional(Type.Boolean()),
  models: Type.Optional(
    StrictObject({
      pro: Type.String({ minLength: 1 }),
      flash: Type.String({ minLength: 1 }),
    }),
  ),
  tools: Type.Optional(Type.Record(Type.String({ minLength: 1 }), ImageGenToolConfigSchema)),
  tag_index: Type.Optional(ImageGenTagIndexSchema),
  timeout_ms: Type.Optional(Type.Number({ minimum: 1000 })),
  // Gemini emits the image as output tokens; this must be high or generation is
  // truncated before any image is produced (see src/tools/image-gen.ts).
  max_output_tokens: Type.Optional(Type.Number({ minimum: 256 })),
  output_subdir: Type.Optional(Type.String()),
});

// X.com search via Grok-as-subagent (ARCHITECTURE.md §10).
// Routes through OpenRouter via the LLM gateway — `base_url` is the OpenRouter API root
// (the tool appends `/chat/completions`), `api_key` is sent as
// `Authorization: Bearer` (the field name matches the secret regex, so it
// auto-registers for log redaction). Reuses the existing `${OPENROUTER_BASE_URL}`
// + `${LLM_API_KEY}` — no new credential, no new egress host. Hydration +
// captioning reuse the shared FxTwitter client + the image caption model.
const XSearchSchema = StrictObject({
  // false → x_search is not registered. Defaults to true when the block exists.
  enabled: Type.Optional(Type.Boolean()),
  // Unified registry (spec MODEL-FALLBACK §2.3): the fast/deep tiers REFERENCE
  // `[models.*]` blocks by name (each carrying endpoint/id/api_key/cost +
  // optional `fallback` chain). `base_url`/`api_key`/`cost` are gone — they live
  // on the referenced model. `model` (fast tier) is required when the block
  // exists; `deep_model` defaults to `model`.
  model: Type.String({ minLength: 1 }),
  deep_model: Type.Optional(Type.String({ minLength: 1 })),
  // Wall-clock bound on the Grok reasoning search (slow); graceful timeout.
  timeout_ms: Type.Optional(Type.Number({ minimum: 1000 })),
  // Short-TTL cache of the (expensive) Grok synthesis; 0 disables caching.
  cache_ttl_minutes: Type.Optional(Type.Number({ minimum: 0 })),
  // How many cited tweets to re-fetch verbatim via FxTwitter by default, and the
  // hard cap the `hydrate` parameter is clamped to.
  hydrate_default: Type.Optional(Type.Integer({ minimum: 0 })),
  hydrate_max: Type.Optional(Type.Integer({ minimum: 0 })),
  // Images auto-captioned inline across the hydrated tweets; rest → media tool.
  caption_top: Type.Optional(Type.Integer({ minimum: 0 })),
  // Per-source verbatim text window (chars) in the Sources block.
  source_text_chars: Type.Optional(Type.Integer({ minimum: 1 })),
  // Grok's own inline vision over cited media (cheap; on by default).
  enable_image_understanding: Type.Optional(Type.Boolean()),
  enable_video_understanding: Type.Optional(Type.Boolean()),
  // Overridable subagent scaffold (forces a live cited search; §4.2).
  system_prompt: Type.Optional(Type.String({ minLength: 1 })),
  // Pricing now lives on the referenced `[models.*]` block's `cost` (spec
  // MODEL-FALLBACK §2.3) — the old inline `[x_search.cost]` is gone.
});

// Reverse-image source lookup via SauceNAO (spec SAUCENAO-SOURCE-LOOKUP; backs
// the `find_source` tool). Opt-in (`enabled`, default false). `api_key` is a
// per-account SauceNAO key; the field name matches the secret regex so it
// auto-registers for log redaction. It is OPTIONAL in the schema (so a disabled
// block needn't ship a `${SAUCENAO_API_KEY}` template that would fail startup
// when the env var is unset); the `enabled => api_key` invariant is enforced as
// a cross-field check in app.ts (per the proactive-posting precedent).
// Native Exa is opt-in; child defaults resolve in src/exa/config.ts.
const ExaModeSchema = Type.Union((["auto", "fast", "instant", "deep", "deep-reasoning"] as const).map((value) => Type.Literal(value)));
const ExaEffortSchema = Type.Union((["minimal", "low", "medium", "high", "xhigh"] as const).map((value) => Type.Literal(value)));
const ExaSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()), api_key: Type.Optional(Type.String()),
  request_timeout_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 300000 })),
  max_in_flight: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  requests_per_second: Type.Optional(Type.Number({ minimum: 0.01, maximum: 100 })),
  search: Type.Optional(StrictObject({
    enabled: Type.Optional(Type.Boolean()), default_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })), highlight_chars: Type.Optional(Type.Integer({ minimum: 1, maximum: 20000 })),
    allowed_modes: Type.Optional(Type.Array(ExaModeSchema, { minItems: 1, uniqueItems: true })),
    advanced_timeout_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 300000 })),
  })),
  fetch: Type.Optional(StrictObject({
    enabled: Type.Optional(Type.Boolean()), max_urls: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    display_chars: Type.Optional(Type.Integer({ minimum: 1, maximum: 200000 })),
    extraction_chars: Type.Optional(Type.Integer({ minimum: 1, maximum: 200000 })),
    max_extraction_chars: Type.Optional(Type.Integer({ minimum: 1, maximum: 200000 })),
    content_ttl_hours: Type.Optional(Type.Number({ minimum: 0.01, maximum: 8760 })),
    content_store_max_bytes: Type.Optional(Type.Integer({ minimum: 1 })),
  })),
  research: Type.Optional(StrictObject({
    enabled: Type.Optional(Type.Boolean()), default_effort: Type.Optional(ExaEffortSchema), max_effort: Type.Optional(ExaEffortSchema),
    allowed_data_sources: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 100, pattern: "^[a-z0-9_-]+$" }), { maxItems: 5, uniqueItems: true })),
    max_in_flight: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    poll_interval_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 300000 })),
    wait_timeout_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 3600000 })),
  })),
  fallback: Type.Optional(StrictObject({
    search: Type.Optional(Type.Union([Type.Literal("native"), Type.Literal("none")])),
    fetch: Type.Optional(Type.Union([Type.Literal("native"), Type.Literal("none")])),
  })),
});

const SauceNaoSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  api_key: Type.Optional(Type.String({ minLength: 1 })),
  base_url: Type.Optional(Type.String({ minLength: 1 })), // default https://saucenao.com
  numres: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
  max_results_limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
  min_similarity: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
  db: Type.Optional(Type.Integer({ minimum: 0 })), // default 999 (all indexes)
  timeout_ms: Type.Optional(Type.Number({ minimum: 1000 })),
  max_image_bytes: Type.Optional(Type.Integer({ minimum: 1 })), // upload conditioning cap
  view_max_blocks: Type.Optional(Type.Integer({ minimum: 1 })),
  // In-memory short-window guard for SauceNAO's per-account quota (§4). The long/
  // daily window is surfaced from SauceNAO's own counters, not enforced here.
  rate_limit: Type.Optional(
    StrictObject({
      short_window_max: Type.Optional(Type.Integer({ minimum: 1 })),
      short_window_ms: Type.Optional(Type.Number({ minimum: 1000 })),
      max_wait_ms: Type.Optional(Type.Number({ minimum: 0 })),
    }),
  ),
});

// One LLM rate-limit group = one shared upstream budget (spec §9.2). There is one
// `default` group and everything lands in it unless a model opts into another via
// `rate_limit_group`; extra groups exist only for genuinely separate budgets.
// `max_in_flight` is the only lever (shallow upstream queue → effective priority);
// there is deliberately NO `max_rpm` (§5.1) — the upstream-hard-limit case is
// handled reactively by the unconditional 429/503 backoff (§5.3), which these
// backoff knobs only tune, never enable/disable.
const LlmRateLimitGroupSchema = StrictObject({
  max_in_flight: Type.Optional(Type.Number({ minimum: 1 })),
  // minimum:1 (not 0): backoff is the unconditional §5.3 invariant — a 0 base/max
  // would compute a 0 window for every throttle, disabling it via config.
  backoff_base_ms: Type.Optional(Type.Number({ minimum: 1 })),
  backoff_max_ms: Type.Optional(Type.Number({ minimum: 1 })),
});

// Rate limiting (spec CONCURRENCY-AND-RATE-LIMITING §5/§8/§9). Two independent
// subsystems: the per-host HTTP egress limiter (`[rate_limits.http]`, Design D)
// and the LLM request scheduler's group declarations (`[rate_limits.llm.*]`,
// Design A — src/agent/scheduler.ts).
const RateLimitsSchema = StrictObject({
  // LLM rate-limit groups, keyed by group name (§9.2). Declaring `default` tunes
  // the built-in group; other names become available to `rate_limit_group`.
  llm: Type.Optional(Type.Record(Type.String(), LlmRateLimitGroupSchema)),
  // Per-host HTTP egress limiting, enforced at the `guardedFetch` chokepoint
  // (src/tools/http-limiter.ts). State is keyed per host and shared across callers.
  http: Type.Optional(StrictObject({
    // Generous per-host admission cap (NOT a cross-domain cap). The old
    // `enrichment.fetch_concurrency` cross-domain cap of 6 is removed.
    default_max_in_flight_per_host: Type.Optional(Type.Number({ minimum: 1 })),
    // Optional pure degenerate backstop across all hosts; set far above normal load.
    global_ceiling_max_in_flight: Type.Optional(Type.Number({ minimum: 1 })),
    // 429/503 + Retry-After backoff is always on (§5.3); these only tune it.
    // minimum:1 (and floored in configureHttpLimiter): a 0 base/max would compute
    // a 0 window for every throttle, disabling the invariant via config.
    backoff_base_ms: Type.Optional(Type.Number({ minimum: 1 })),
    backoff_max_ms: Type.Optional(Type.Number({ minimum: 1 })),
    // Optional per-host concurrency overrides, keyed by lowercase hostname.
    per_host_max_in_flight: Type.Optional(Type.Record(Type.String(), Type.Number({ minimum: 1 }))),
  })),
});

// Recovery — request-level resilience (spec LLM-FAILURE-HANDLING §4–§6/§10).
const RecoverySchema = StrictObject({
  // Layer 0 — transparent per-request retry for environmental LLM failures
  // (network/stream reset, timeout, 5xx, 429, mid-stream deaths). Re-issues the
  // exact same request before the run is allowed to fail; the attempt budget is
  // wall-clock (below), not a count. See src/agent/request-retry.ts.
  // Local inter-attempt backoff, applied only while the model is healthy and
  // the group unthrottled (the admission queue is the wait point otherwise).
  llm_request_backoff_base_ms: Type.Optional(Type.Number({ minimum: 0 })),
  llm_request_backoff_max_ms: Type.Optional(Type.Number({ minimum: 0 })),
  // Interactive-class wall-clock retry budget (spec §6): live chat + proactive
  // requests keep retrying within this window, then the session parks
  // `failed-resumable` for manual console resume. Background-class work
  // (summaries/diaries) is deliberately unbounded — it waits out any outage.
  llm_request_max_wait_ms: Type.Optional(Type.Number({ minimum: 1 })),
  // First-token deadline per attempt, interactive class (ARCHITECTURE.md §8a
  // "Stalls fall over"): an attempt with no model-produced event this long after
  // its admission is a stall — aborted, struck against its model, and the request
  // moves to another chain member. Unset = no per-attempt deadline (a stall then
  // ends only at the wall-clock budget, which also falls over).
  llm_first_token_timeout_ms: Type.Optional(Type.Number({ minimum: 1 })),
  // Per-model health (spec §5): consecutive environmental failures before the
  // model turns unhealthy (half-open admission).
  llm_unhealthy_threshold: Type.Optional(Type.Number({ minimum: 1 })),
  // Probe cadence while unhealthy — a per-episode CAPPED EXPONENTIAL BACKOFF
  // (spec MODEL-FALLBACK §4.1, REPLACING the old fixed `llm_probe_interval_ms`).
  // First probe fires `..._base_ms` after turning unhealthy (aggressive, to catch
  // a quick recovery while work rides the fallback), doubling on each failed probe
  // up to `..._max_ms`, reset to base on recovery. A model can pin a tighter cap
  // via its own `models.*.llm_probe_backoff_max_ms`.
  llm_probe_backoff_base_ms: Type.Optional(Type.Number({ minimum: 1 })),
  llm_probe_backoff_max_ms: Type.Optional(Type.Number({ minimum: 1 })),
  // Model fallback, one pass per request (ARCHITECTURE.md §8a "One pass per request"): attempts
  // on a chain's head within one request before that request moves down the
  // chain (1 retry absorbs a blip). Every other member gets one attempt per pass.
  llm_primary_attempts_per_request: Type.Optional(Type.Integer({ minimum: 1 })),
  // User-facing failure notice (spec §8.3): when non-empty, sent verbatim to
  // the session's room when a USER-TRIGGERED chat session stops trying on its
  // own (parked failed-resumable, or its build timed out waiting on summary
  // coverage). Static phrase only — the actual error is never included.
  // Empty/absent = today's silence. Suppressed for proactive and synthetic
  // sessions.
  failure_notice: Type.Optional(Type.String()),
});

// Period cost-limit rule (spec USAGE-COST-LIMITS §5.1). A centralized array of
// own-scope rules; each declares a USD cap over a window and an optional selector
// (which spend it covers). Selector dimensions AND together, OR within a list; an
// omitted dimension is a wildcard; no dimensions = global. TypeBox covers
// shape/bounds — cross-field semantics (name uniqueness, valid IANA tz, parseable
// duration, message applicability) are validated fail-fast in app.ts (§5.2).
const LimitWindowSchema = Type.Union([
  StrictObject({
    type: Type.Literal("rolling"),
    // Trailing-window length, e.g. "24h", "7d", "30d" (parsed in app.ts).
    duration: Type.String({ minLength: 1 }),
  }),
  StrictObject({
    type: Type.Literal("calendar"),
    period: Type.Union([Type.Literal("day"), Type.Literal("week"), Type.Literal("month")]),
    // IANA zone the boundary is computed in. Optional — defaults to
    // `agent.timezone` (then "UTC") at normalization.
    tz: Type.Optional(Type.String({ minLength: 1 })),
  }),
]);

const LimitRuleSchema = StrictObject({
  name: Type.String({ minLength: 1 }),
  max_usd: Type.Number({ minimum: 0 }),
  // Headroom a new spend needs: the rule blocks once less than this is left
  // (`spent >= max_usd - reserve_usd`). Set it to about one call's cost on a rule
  // over expensive single calls, so the last admitted call cannot overshoot far.
  // Omitted/0 = block only at the cap.
  reserve_usd: Type.Optional(Type.Number({ minimum: 0 })),
  window: LimitWindowSchema,
  // Selector dimensions — all optional. Omitted = wildcard.
  classes: Type.Optional(
    Type.Array(
      Type.Union([
        Type.Literal("agent_loop"),
        Type.Literal("tool"),
        Type.Literal("caption"),
        Type.Literal("embedding"),
        Type.Literal("decision"),
        // Offline audit worker (spec REFUSAL-HANDLING §7.6), never payee-billed.
        Type.Literal("audit"),
      ]),
    ),
  ),
  session_types: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  tools: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  models: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // Posted as a timeline reply when a human trigger is refused by this rule
  // (global-rule-typical). `{resets_at}` is templated. Omit to refuse silently.
  trigger_rejection_message: Type.Optional(Type.String()),
  // Agent/account scope (spec MULTI-AGENT-SUPPORT §8): when set, the rule counts
  // only events attributable to the named agent or account. Agents mode only —
  // a startup error in legacy mode (same policy as `[accounts.*].agent`).
  // Only one of `agent`/`account` may be set on a given rule.
  agent: Type.Optional(Type.String({ minLength: 1 })),
  account: Type.Optional(Type.String({ minLength: 1 })),
});

// Per-user cost limits & model selection (spec PER-USER-LIMITS). A SEPARATE
// mechanism from `[[limits]]` above: partitioned per-user (or per shared-pool)
// counters + a per-field cascade + a per-attempt model selection/degradation
// action, gating ONLY the human-triggered agent loop. TypeBox covers shape;
// cross-field semantics (cascade coherence, partition templates, sub-cap ⊆ models,
// space=Phase-2 fatal, single shared pool per rule) live in `normalizeUserLimits`
// (src/budget/normalize-user-limits.ts), invoked fail-fast from app.ts (§9).

// A match dimension (`user`/`room`/`space`): a single glob/exact string OR a list
// of them (OR within the dimension); omitted = wildcard (spec §8.1).
const UserLimitMatchSchema = Type.Union([
  Type.String({ minLength: 1 }),
  Type.Array(Type.String({ minLength: 1 })),
]);

// One budget constraint inside a rule's `limits` set (spec §3.1/§3.5), ANDed with
// the others. No `models` = the fungible total; `models = [...]` = a sub-cap that
// only carves the total. `partition` is a template rendered from the trigger ctx
// (default `{user_id}`); a value shared across users makes it a shared pool (§3.5).
const UserLimitConstraintSchema = StrictObject({
  max_usd: Type.Number({ minimum: 0 }),
  window: LimitWindowSchema,
  models: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  partition: Type.Optional(Type.String()),
});

const ImageGenUserLimitConstraintSchema = StrictObject({
  tool: Type.Optional(Type.String({ minLength: 1 })),
  tools: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  models: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  max_images: Type.Optional(Type.Integer({ minimum: 0 })),
  max_usd: Type.Optional(Type.Number({ minimum: 0 })),
  window: LimitWindowSchema,
  partition: Type.Optional(Type.String()),
});

const ImageGenUserLimitRuleSchema = StrictObject({
  agent: Type.Optional(UserLimitMatchSchema),
  account: Type.Optional(UserLimitMatchSchema),
  user: Type.Optional(UserLimitMatchSchema),
  room: Type.Optional(UserLimitMatchSchema),
  space: Type.Optional(UserLimitMatchSchema),
  allowed_tools: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  rejection_message: Type.Optional(Type.String()),
  limits: Type.Optional(Type.Array(ImageGenUserLimitConstraintSchema)),
});

const UserLimitRuleSchema = StrictObject({
  // Match dimensions — single glob/exact or a list (any matches); omit = wildcard.
  // `space` matching is implemented (§11, schema v32): a rule may scope by Matrix
  // space and `space` is accepted (no longer a normalizer fatal).
  user: Type.Optional(UserLimitMatchSchema),
  room: Type.Optional(UserLimitMatchSchema),
  space: Type.Optional(UserLimitMatchSchema),
  // Ordered preference set (registry block names; virtual or real, incl. upgrades),
  // most-preferred first — the selection/degradation order (§4). Omit = the
  // session-type default model (today's behavior: a cap on the default, no selection).
  models: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  // The constraint set (ANDed), each counter keyed by its `partition` (§3.5).
  limits: Type.Optional(Type.Array(UserLimitConstraintSchema)),
  // Shorthand (§3.4): a top-level `max_usd` (+ optional `window`) the normalizer
  // expands into a single fungible-total constraint. `max_usd` is `Type.Number()`
  // with NO minimum (unlike §8e) — `0` = ban, `< 0` = exempt (no constraint emitted).
  max_usd: Type.Optional(Type.Number()),
  window: Type.Optional(LimitWindowSchema),
  // Templated refusal (§12); cascades INDEPENDENTLY of the model-budget block.
  trigger_rejection_message: Type.Optional(Type.String()),
  // When a preference's `fallback` chain may serve. "per_preference" (default): a
  // preference is selectable when any member of its chain is healthy, in budget and
  // fits, so its chain serves before the next preference is considered (suits
  // same-model chains, e.g. one model on two providers). "after_preferences": every
  // preference's OWN model is tried first, in order; a chain member serves only
  // when no preference's own model can (suits chains of last-resort models).
  // Travels with the model-budget block (the rule that supplies `models`).
  fallback_chains: Type.Optional(Type.Union([Type.Literal("per_preference"), Type.Literal("after_preferences")])),
  // Agent/account scope (spec MULTI-AGENT-SUPPORT §8): same semantics as
  // [[limits]].agent/account — counts only events from the named agent/account.
  agent: Type.Optional(Type.String({ minLength: 1 })),
  account: Type.Optional(Type.String({ minLength: 1 })),
});

// Pluggable tokenizer (spec/TOKENIZER-SWAP.md §5.4). Per-consumer selection: the
// `primary` tokenizer measures everything that bounds what we send the chat model
// (context tiers, summarization, diary, auto-retrieval, search coverage); the
// `retrieval` tokenizer is the memory chunker's, which must match the EMBEDDER, not
// the chat model (switching `primary` must not perturb chunk boundaries/hashes/
// embeddings). Both default to `gpt-tokenizer` (the shipped default + always-on
// fallback). When either is `glm`, `glm_tokenizer_path` is required and readable —
// a cross-field check in app.ts (TypeBox can't express it) fail-fasts otherwise.
const TokenizerKindSchema = Type.Union([Type.Literal("gpt-tokenizer"), Type.Literal("glm")]);
const TokenizerSchema = StrictObject({
  primary: Type.Optional(TokenizerKindSchema),
  retrieval: Type.Optional(TokenizerKindSchema),
  // Path to the GLM `tokenizer.json` (Hugging Face format). Required when either
  // selection is `glm`; loaded once at startup by the native tokenizer.
  glm_tokenizer_path: Type.Optional(Type.String({ minLength: 1 })),
});

// Tool-result context budget (spec TOOL-RESULT-BUDGET). Generic result-shaping
// layer applied at the per-session tool-assembly seam (buildSessionTools).
// Two layers guard against unbounded tool results:
//   Layer 1 — per-result cap: individual results whose text tokens exceed
//     result_max_tokens are truncated. 0 = disabled.
//   Layer 2 — per-turn aggregate clamp: the sum of a turn's result tokens may
//     not exceed (servingWindow − runningContext − result_reserve_tokens).
//     result_min_tokens is the floor each result keeps regardless of the
//     accumulator, so even a late result in an over-budget batch stays useful.
// All three ship in 00-defaults.toml (defaults ON — owner sign-off §2).
const AgentToolsSchema = StrictObject({
  // Layer 1 per-result cap. Any individual result whose estimated text-token
  // count exceeds this is truncated with a visible marker. 0 = disabled.
  result_max_tokens: Type.Optional(Type.Integer({ minimum: 0 })),
  // Layer 2 headroom the turn budget must always hold back — covers the next
  // request's output (max_tokens) plus room for subsequent turns.
  result_reserve_tokens: Type.Optional(Type.Integer({ minimum: 0 })),
  // Layer 2 per-result floor: minimum allowance kept for any single result
  // regardless of how much the turn accumulator has consumed. Must be ≥ 1
  // (a floor of 0 would defeat the purpose of keeping a useful head).
  result_min_tokens: Type.Optional(Type.Integer({ minimum: 1 })),
  // Dynamic session-time tool loading (spec DYNAMIC-TOOL-LOADING). Default OFF:
  // every session gets its full catalog immediately, byte-identical to legacy
  // behavior. When enabled, only `immediate`-matched tools (plus load_skill /
  // tool_search and any always_loaded skill's declared tools) are in the
  // provider tools[] at session start; everything else is deferred — loadable
  // mid-session via load_skill (skills declare tools in frontmatter) or
  // tool_search, cache-safely per provider via pi-ai's addedToolNames contract.
  dynamic: Type.Optional(StrictObject({
    enabled: Type.Optional(Type.Boolean()),
    // Always-loaded core: exact tool names or trailing-`*` globs (e.g.
    // "mcp_medialib_*"). Everything else in the session's catalog starts
    // deferred. Unmatched patterns are inert (catalogs vary per agent/session
    // type). The loading tools are implicitly immediate.
    immediate: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    // Deferred-tool discovery index in the system prompt (spec §8):
    //   "orphans" (default) — only deferred tools NO skill covers; empty ⇒ omitted
    //   "names" — every deferred tool, grouped by owning skill
    //   "descriptions" — as "names" plus truncated per-tool descriptions
    //   "none" — no block (skill descriptions + tool_search only)
    index: Type.Optional(Type.Union([
      Type.Literal("orphans"),
      Type.Literal("names"),
      Type.Literal("descriptions"),
      Type.Literal("none"),
    ])),
  })),
});

// Message-only history backfetch (spec MESSAGE-BACKFETCH §9; ARCHITECTURE.md §7d).
// Console/operator-triggered jobs that page a room's history BELOW its context
// floor into the search-only region (indexed + enriched, never summarized/diaried/
// embedded/rendered). Master switch off by default; per-job targets carry their own
// caps, these are the engine-wide knobs + per-job defaults.
const BackfetchSchema = StrictObject({
  // Master switch. Off ⇒ startJob/resume are no-ops and the console surface is inert.
  enabled: Type.Optional(Type.Boolean()),
  // /messages page size (clamped 1–1000 by the engine). Default 100.
  page_size: Type.Optional(Type.Number({ minimum: 1, maximum: 1000 })),
  // Pause paging while this many backfetched rows await enrichment, so a single job
  // can't flood the pool (§6.4). 0 ⇒ no backlog pause. Default 500.
  max_backlog: Type.Optional(Type.Number({ minimum: 0 })),
  // Optional throttle between pages (ms). 0 ⇒ no throttle (default).
  page_min_interval_ms: Type.Optional(Type.Number({ minimum: 0 })),
  // Default max stored per job for an unbounded ('beginning') target. A hit parks
  // the job 'paused' (resumable). 0 ⇒ unbounded (default).
  default_safety_cap: Type.Optional(Type.Number({ minimum: 0 })),
  // Default per-run wall-clock budget (ms); a hit parks 'paused'. 0 ⇒ none (default).
  default_timeout_ms: Type.Optional(Type.Number({ minimum: 0 })),
  // Consecutive-UTD halt for the 'oldest_decryptable' target. 0 disables. Default 50.
  utd_halt_threshold: Type.Optional(Type.Number({ minimum: 0 })),
  // Default value of a new job's caption_after toggle. NEVER makes the live claimer
  // pick up deferred rows — only drives the post-fetch promote (§7.3). Default false.
  caption_backfetched: Type.Optional(Type.Boolean()),
});

const VisibilityModeEnum = Type.Union([
  Type.Literal("shared"),
  Type.Literal("no_diary"),
  Type.Literal("isolated"),
]);

// Per-channel visibility entry — exact timeline_key (no :thread: suffix) + mode.
const VisibilityChannelSchema = StrictObject({
  // Required; exact match. Must parse via the shared grammar (room/dm kind, no thread
  // suffix). Keys for channels the bot has not yet seen are valid — config routinely
  // predates channel activation.
  timeline_key: Type.String({ minLength: 1 }),
  // Required; one of the three visibility modes.
  mode: VisibilityModeEnum,
});

/**
 * Channel visibility config (ARCHITECTURE.md §9h). All-optional, default-absent block;
 * an unconfigured deployment behaves identically to today (all-shared, zero overhead).
 *
 * Validation rules enforced at app wiring (too dynamic for TypeBox):
 *   - every `timeline_key` must parse with kind room/dm and no :thread: suffix;
 *   - no duplicate `timeline_key` entries.
 */
const VisibilitySchema = StrictObject({
  // Blanket mode for every dm-kind timeline (any provider/account). Defaults to
  // "shared". An exact `[[visibility.channels]]` entry overrides this in either
  // direction for a specific DM.
  dms: Type.Optional(VisibilityModeEnum),
  // Per-channel overrides; exact timeline keys. More specific than `dms`.
  channels: Type.Optional(Type.Array(VisibilityChannelSchema)),
});

// Workspace seeding policy (spec WORKSPACE-TEMPLATE-RECONCILIATION §4).
// Global — seeding policy is deployment-wide; the reconcile itself runs per agent.
// All fields optional with code-level defaults so an absent [seeding] block is valid.
const SeedingSchema = StrictObject({
  // "reconcile"  — ledger-driven per-file reconcile (default).
  // "first-run"  — exact pre-reconcile behavior: emptiness-gated seedWorkspace +
  //                ungated copy-missing seedFeatureSkills; ledger not consulted.
  // "off"        — no workspace/feature seeding at all (config seeding unaffected).
  mode: Type.Optional(Type.Union([
    Type.Literal("reconcile"),
    Type.Literal("first-run"),
    Type.Literal("off"),
  ])),
  // When true (default), a template file that changed upstream AND whose local copy
  // is still byte-identical to the ledger-recorded template version (provably never
  // locally edited) is automatically overwritten with the new template content.
  // Set false to restrict the mechanism to creating new files only.
  update_unmodified: Type.Optional(Type.Boolean()),
});

// Session records (spec SESSION-RECORDS §3, §6.1, §10). Default-on; absent block
// behaves as enabled = true with all defaults from 00-defaults.toml.
const SessionRecordsSchema = StrictObject({
  // Master switch: when false, no record turn runs and no record is injected.
  enabled: Type.Optional(Type.Boolean()),
  // session_record_tool draft budget (per-edit check, like summary_tool). Default 1500.
  max_tokens: Type.Optional(Type.Integer({ minimum: 64 })),
  // Record-turn assistant turns allowed before giving up without a record (§3.2).
  // Default 4.
  max_turns: Type.Optional(Type.Integer({ minimum: 1 })),
  // When true (default), a reply to a bot message injects that message's session
  // record into the new session (spec §6.1, the no-decision-model rule).
  inject_on_reply: Type.Optional(Type.Boolean()),
  // Waiting triggers proceed without the record after this interval from record start.
  // Record production continues under normal LLM request handling. Default 60000.
  wait_timeout_ms: Type.Optional(Type.Integer({ minimum: 1000 })),
  // Legacy alias for wait_timeout_ms; no longer aborts record production.
  timeout_ms: Type.Optional(Type.Integer({ minimum: 1000 })),
});

export const AppConfigSchema = StrictObject({
  app: StrictObject({
    name: Type.String(),
    data_dir: Type.String(),
    log_level: Type.Union([
      Type.Literal("debug"),
      Type.Literal("info"),
      Type.Literal("warn"),
      Type.Literal("error"),
    ]),
    context_dump_dir: Type.String(),
  }),
  // Capability feature gates (off by default). When a feature is off, its tools are
  // not available to the agent in any session type; see FeaturesSchema above.
  features: Type.Optional(FeaturesSchema),
  agent: StrictObject({
    sessions: StrictObject({
      max_concurrent: Type.Number({ minimum: 1 }),
      max_concurrent_dm: Type.Number({ minimum: 1 }),
      max_queued_per_timeline: Type.Optional(Type.Number({ minimum: 1 })),
      forced_completion_retries: Type.Number({ minimum: 0 }),
      // After the forced-completion nudges run out, discard back to the fork point
      // and redo once per failure point on the same model with its own nudge
      // budget (spec REFUSAL-HANDLING §7.5). Default false (00-defaults.toml).
      forced_completion_redo: Type.Optional(Type.Boolean()),
      // Co-target coalescing window (spec DUPLICATE-REPLY-MITIGATION §8): the max
      // age difference between a new reply and a running session's trigger for the
      // two to coalesce (both replied to the SAME message → the second is steered
      // into the first as a co-reply interjection instead of spawning a twin).
      // Short by chat standards (a minute) so only near-simultaneous reactions to
      // the same beat merge. Unset → no coalescing.
      coalesce_window_ms: Type.Optional(Type.Number({ minimum: 0 })),
      // Optional hard cap on tool-call iterations within a single session run.
      // Left unset by default → agent work is unbounded (the loop runs as long as
      // the model emits tool calls). Set a number only if you want a guardrail.
      max_tool_calls: Type.Optional(Type.Number({ minimum: 1 })),
      // Resumable sessions (spec RESUMABLE-SESSIONS §14): reply-to-continue. Off
      // by default per context; the whole block is optional so omitting it leaves
      // resume off. Cross-field validation in app.ts.
      resume: Type.Optional(ResumeSchema),
      // Follow-up folding (spec FOLLOWUP-FOLDING §9): fold quick same-sender
      // follow-ups (media/text/re-`@`) into the prior triggering message's session.
      // Whole block optional; omitting it leaves folding off. Cross-field checks
      // (per-lever user_gap_ms ≤ wall_clock_ms) in app.ts.
      followup: Type.Optional(FollowUpSchema),
      // Late input (ARCHITECTURE.md §8 "Late input"): redo from scratch on a
      // trigger edit or late addition, the irreversibility hold, revival.
      late_input: Type.Optional(LateInputSchema),
    }),
    system: StrictObject({
      fallback_prompt: Type.Optional(Type.String()),
    }),
    session_types: Type.Optional(Type.Record(Type.String(), SessionTypeSchema)),
    // Global per-session-run USD cost ceiling (spec SESSION-COST-LIMITS §3),
    // applied to every session unless a session type overrides it via
    // `session_types.*.max_session_cost_usd`. Counts agent-loop cost +
    // tool-use cost (captioning excluded). Unset = unlimited.
    max_session_cost_usd: Type.Optional(Type.Number({ minimum: 0 })),
    // Fraction of the resolved cost ceiling at which a one-shot, agent-visible
    // budget interjection fires (spec SESSION-COST-LIMITS §2.1). Strictly in
    // (0,1); defaults to 0.8 (00-defaults.toml). Ignored when no ceiling resolves.
    cost_warn_fraction: Type.Optional(Type.Number({ exclusiveMinimum: 0, exclusiveMaximum: 1 })),
    // Per-user limits (spec PER-USER-LIMITS §5.3 / §16 Q1): the minimum affordable
    // OUTPUT tokens below which a model is judged unable to complete a turn within
    // the user's remaining budget — so it is skipped and selection degrades to the
    // next preference (the `viable_min` floor). Larger = degrade earlier (avoid
    // near-useless premium turns); smaller = squeeze the premium model to the last
    // cent. Defaults to 256 (00-defaults.toml). Only consulted when `[[user_limits]]`
    // is active.
    user_limit_min_output_tokens: Type.Optional(Type.Number({ minimum: 1 })),
    disabled_tools: Type.Optional(Type.Array(Type.String())),
    // Named IANA time zone (e.g. "UTC", "America/New_York", "Asia/Tokyo"). All
    // timestamps the agent can see are rendered in this zone; the server's real
    // zone is never exposed. Defaults to "UTC" (00-defaults.toml). Validated as a
    // real named zone at load time — bare numeric offsets like "+09:00" are
    // rejected (see configureAgentTimezone in src/time).
    timezone: Type.Optional(Type.String({ minLength: 1 })),
    // Tool-result context budget (spec TOOL-RESULT-BUDGET §7). All three knobs
    // ship in 00-defaults.toml; see AgentToolsSchema above for per-key docs.
    tools: Type.Optional(AgentToolsSchema),
  }),
  // NOT StrictObject: `models` is a dictionary (arbitrary model names) with a
  // required `default` entry. A strict `{ default }` arm would reject every
  // other model name at the intersect level; the Record arm validates all
  // values (including `default`) against the strict ModelSchema, so unknown
  // keys INSIDE a model block still fail.
  models: Type.Intersect([
    Type.Object({ default: ModelSchema }),
    Type.Record(Type.String(), ModelSchema),
  ]),
  /**
   * Named model-prompt profiles (ARCHITECTURE.md §8 "Model prompts"): per-model
   * system-prompt preamble and tail text, referenced by `[models.*].model_prompt`
   * and `[agent.session_types.*].model_prompts`.
   */
  model_prompts: Type.Optional(Type.Record(Type.String({ minLength: 1 }), ModelPromptProfileSchema)),
  context: StrictObject({
    tiers: StrictObject({
      rich_target_tokens: Type.Number({ minimum: 1 }),
      rich_max_tokens: Type.Number({ minimum: 1 }),
      compact_target_tokens: Type.Number({ minimum: 1 }),
      compact_max_tokens: Type.Number({ minimum: 1 }),
      // Budget-driven eager condensation (spec SUMMARY-LAYER-BUDGET). The split
      // trigger/goal for the summary layer: when rendered > max, a condensation
      // episode fires until rendered ≤ target. 0 (default) disables the feature
      // entirely — byte-identical behavior; summary_max_tokens = 0 means same as
      // target (no hysteresis band). Cross-field relative bounds validated in
      // loader.ts validateConfig.
      summary_target_tokens: Type.Optional(Type.Integer({ minimum: 0 })),
      summary_max_tokens: Type.Optional(Type.Integer({ minimum: 0 })),
    }),
  }),
  // Pluggable tokenizer (spec/TOKENIZER-SWAP.md §5.4). Optional so existing configs
  // stay valid; unset = `gpt-tokenizer` everywhere (behaviour-identical default).
  tokenizer: Type.Optional(TokenizerSchema),
  media: Type.Optional(MediaSchema),
  storage: StrictObject({
    database_path: Type.String(),
    /** SQLite page cache in MiB (`PRAGMA cache_size`); unset = 64. */
    cache_size_mb: Type.Optional(Type.Integer({ minimum: 1 })),
    /** SQLite memory-mapped I/O window in MiB (`PRAGMA mmap_size`); unset/0 = off. */
    mmap_size_mb: Type.Optional(Type.Integer({ minimum: 0 })),
  }),
  /**
   * Legacy single-agent workspace. When `[agents]` is present, `root_dir` is a
   * startup error (mutually exclusive). When absent, the code default
   * `"./workspaces/miku"` is used (spec MULTI-AGENT-SUPPORT §4.2).
   */
  workspace: Type.Optional(StrictObject({
    root_dir: Type.Optional(Type.String()),
  })),
  /**
   * Per-agent identity blocks (spec MULTI-AGENT-SUPPORT §4.1). When present,
   * every account's `agent` field (defaulting to the account key) must match a
   * declared entry, and workspace roots must be pairwise disjoint.
   * Mutually exclusive with `[workspace].root_dir`.
   */
  agents: Type.Optional(Type.Record(Type.String(), AgentBlockSchema)),
  /**
   * Sibling-reply suppression (spec MULTI-AGENT-SUPPORT §9). Controls whether
   * one in-process bot account can trigger another. Default: never trigger.
   */
  siblings: Type.Optional(SiblingsSchema),
  // Docker sandbox: when enabled, shell-shaped tool calls (the `bash` tool and
  // `search_files`/ripgrep) execute inside a long-lived container whose
  // /workspace is the bind-mounted workspace root. Pure byte I/O and image
  // tools stay in-process on the same bind-mounted files. See ARCHITECTURE.md §11a.
  // Optional so existing configs stay valid; when enabled, startup fails fast if
  // Docker/the image/the container are unavailable.
  // In agents mode (§10): acts as the shared-mode sandbox for agents without a
  // per-agent [agents.<name>.sandbox] block. Uses SandboxBlockSchema (same shape).
  sandbox: Type.Optional(SandboxBlockSchema),
  matrix: StrictObject({
    enabled: Type.Boolean(),
    trigger_hold_ms: Type.Number({ minimum: 0 }),
    trigger_group_lookback_ms: Type.Optional(Type.Number({ minimum: 0 })),
    accounts: Type.Record(Type.String(), MatrixAccountSchema),
  }),
  /** Discord provider config. Validated at startup; consumed when enabled (Phase 3+). */
  discord: Type.Optional(DiscordSchema),
  /** IRC provider config (spec IRC-SUPPORT-DESIGN §8). Default-off. */
  irc: Type.Optional(IrcSchema),
  /** Named media hosts for providers without native upload. Default: none. */
  media_hosts: Type.Optional(Type.Record(Type.String({ minLength: 1 }), MediaHostSchema)),
  timeline: Type.Optional(TimelineSchema),
  mcp: Type.Optional(McpSchema),
  enrichment: Type.Optional(EnrichmentSchema),
  fxtwitter: Type.Optional(FxTwitterSchema),
  youtube: Type.Optional(YouTubeSchema),
  captioning: Type.Optional(CaptioningSchema),
  avatars: Type.Optional(AvatarsSchema),
  summarization: Type.Optional(SummarizationSchema),
  diary: Type.Optional(DiarySchema),
  retrieval: Type.Optional(RetrievalSchema),
  search: Type.Optional(SearchSchema),
  reactions: Type.Optional(ReactionsSchema),
  proactive: Type.Optional(ProactiveSchema),
  /** Decision-model integration (ARCHITECTURE.md §8h). Off by default. */
  decisions: Type.Optional(DecisionsSchema),
  // Check catalogue (spec REFUSAL-HANDLING §4): operator checks and overrides of
  // the built-in ones, keyed by check code.
  checks: Type.Optional(Type.Record(Type.String({ minLength: 1 }), CheckSchema)),
  // Refusal fallback rules (spec REFUSAL-HANDLING §8.1). First match in authored
  // order wins; unset/empty = no rule (implicit chain fallover only).
  refusal_fallback: Type.Optional(Type.Array(RefusalRuleSchema)),
  // Channel visibility (ARCHITECTURE.md §9h). Default-absent = all-shared; zero
  // behavior change for deployments that never touch this block.
  visibility: Type.Optional(VisibilitySchema),
  backfetch: Type.Optional(BackfetchSchema),
  character_card: Type.Optional(StrictObject({
    output_subdir: Type.Optional(Type.String()),
    export_subdir: Type.Optional(Type.String()),
    default_excerpt_chars: Type.Optional(Type.Number({ minimum: 256 })),
    max_excerpt_chars: Type.Optional(Type.Number({ minimum: 256 })),
    max_summary_entries: Type.Optional(Type.Number({ minimum: 1 })),
  })),
  user_profiles: Type.Optional(StrictObject({
    root_dir: Type.Optional(Type.String()),
    default_excerpt_chars: Type.Optional(Type.Number({ minimum: 256 })),
    max_excerpt_chars: Type.Optional(Type.Number({ minimum: 256 })),
    // When false, `user_profile_read`/`user_profile_edit` reject explicit
    // targets that don't match the trigger sender's (provider, sender_id).
    // Defaults to true to preserve the previous behavior where the agent can
    // record notes about other room members on the requester's behalf.
    allow_cross_user_targets: Type.Optional(Type.Boolean()),
  })),
  danbooru: Type.Optional(StrictObject({
    base_url: Type.Optional(Type.String()),
    login: Type.Optional(Type.String()),
    api_key: Type.Optional(Type.String()),
    max_regular_tags: Type.Optional(Type.Number({ minimum: 1 })),
    default_limit: Type.Optional(Type.Number({ minimum: 1, maximum: 200 })),
    default_order: Type.Optional(Type.String()),
    download_subdir: Type.Optional(Type.String()),
    // In-tool rate limiter (spec Design D §8.2): paces the JSON API + asset CDN as
    // one account-level budget. Defaults: 500 ms between starts, 2 in flight.
    min_request_interval_ms: Type.Optional(Type.Number({ minimum: 0 })),
    max_in_flight: Type.Optional(Type.Number({ minimum: 1 })),
    // Tag-suggestion ("did you mean") support. When `suggest_on_empty` is true
    // (default), a search that returns zero posts resolves each supplied
    // includeTag through Danbooru's autocomplete + tag-wildcard endpoints and
    // appends real, similar tag names to the result — the agent's recovery hint
    // when it guessed a tag that does not exist. The same resolver backs the
    // explicit `action: "tags"` lookup. `max_suggestions` caps how many
    // candidates each lookup returns (default 6).
    suggest_on_empty: Type.Optional(Type.Boolean()),
    max_suggestions: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })),
  })),
  // Yotsuba (4chan) link previews + browsing tool (spec/YOTSUBA-SUPPORT.md §10).
  // A [yotsuba] table with the feature off is valid and inert.
  yotsuba: Type.Optional(YotsubaSchema),
  network: Type.Optional(StrictObject({
    http_proxy_url: Type.Optional(Type.String()),
    // App-layer SSRF guard (defense-in-depth). When true (default), outbound
    // fetches from caller-supplied URLs resolve DNS and reject private/loopback/
    // link-local/metadata addresses, re-validating every redirect hop. Set false
    // only where the container/network firewall already blocks private egress
    // (see docker/95-docker.toml + docker/egress-rules.sh).
    ssrf_guard: Type.Optional(Type.Boolean()),
  })),
  image_gen: Type.Optional(ImageGenSchema),
  x_search: Type.Optional(XSearchSchema),
  saucenao: Type.Optional(SauceNaoSchema),
  exa: Type.Optional(ExaSchema),
  observability: Type.Optional(ObservabilitySchema),
  browser: Type.Optional(BrowserSchema),
  recovery: Type.Optional(RecoverySchema),
  // Failure groups (ARCHITECTURE.md §8a "Failure groups"), keyed by the name a
  // model's `failure_group` gives. Optional: a group needs no entry. `statuses`:
  // HTTP statuses that, besides stalls and environmental failures, mark the group
  // failed for the request at once (e.g. a gateway that answers an upstream outage
  // with a 4xx). `strike` (default false): those statuses also count against the
  // serving member's health like an environmental failure, so a member that keeps
  // answering one turns unhealthy, is skipped by later requests, and comes back
  // through its background probe.
  failure_groups: Type.Optional(Type.Record(Type.String({ minLength: 1 }), StrictObject({
    statuses: Type.Optional(Type.Array(Type.Integer({ minimum: 100, maximum: 599 }))),
    strike: Type.Optional(Type.Boolean()),
  }))),
  rate_limits: Type.Optional(RateLimitsSchema),
  // Period cost limits (spec USAGE-COST-LIMITS §5): a centralized array of
  // own-scope budget rules enforced across the app by the BudgetEngine. Unset/
  // empty = no period limits (the §8d per-run ceiling is orthogonal, unchanged).
  limits: Type.Optional(Type.Array(LimitRuleSchema)),
  // Per-user cost limits & model selection (spec PER-USER-LIMITS): partitioned
  // per-user / shared-pool budgets + per-attempt model selection/degradation, for
  // the HUMAN-triggered agent loop only. Unset/empty = feature off (zero behavior
  // change). Ordered: precedence is authored order (CSS-style cascade, §8.1).
  user_limits: Type.Optional(Type.Array(UserLimitRuleSchema)),
  // Per-user imagen budgets & tool access tiering (spec IMAGE-GEN-V2 §4).
  image_gen_user_limits: Type.Optional(Type.Array(ImageGenUserLimitRuleSchema)),
  // Content-addressed attachment store (spec MULTI-AGENT-SUPPORT §11.5 / §13 Phase 5d).
  // Default-off: absent block (or enabled = false) → byte-identical behaviour, no probe,
  // no extra I/O. When enabled, the store must share a filesystem with every workspace
  // root (validated at startup via a cross-device link() probe).
  attachment_store: Type.Optional(AttachmentStoreSchema),
  // Cross-channel messaging (spec CROSS-CHANNEL-MESSAGING §10). Default-on. Absent
  // block = both sub-flags true (full feature active). `enabled` is the master
  // switch for send_dm and send_to_channel; `dm_initiation` additionally gates
  // the DM-open leg of send_dm (send_to_channel unaffected). Per-account inbound
  // DM flags (IRC dm_enabled, Discord dmEnabled) also gate outbound initiation
  // on their respective accounts when those flags are false.
  messaging: Type.Optional(StrictObject({
    enabled: Type.Optional(Type.Boolean()),
    dm_initiation: Type.Optional(Type.Boolean()),
  })),
  // Workspace seeding policy (spec WORKSPACE-TEMPLATE-RECONCILIATION §4). Global.
  // Default mode: "reconcile". Default update_unmodified: true. Absent block behaves
  // as mode="reconcile", update_unmodified=true (the safe, full-feature default).
  seeding: Type.Optional(SeedingSchema),
  // Session records (spec SESSION-RECORDS §10). Default-on; absent block = all defaults.
  session_records: Type.Optional(SessionRecordsSchema),
});

export type AppConfig = Static<typeof AppConfigSchema>;
export type SeedingConfig = Static<typeof SeedingSchema>;
export type SummarizationConfig = Static<typeof SummarizationSchema>;
export type DiaryConfig = Static<typeof DiarySchema>;
export type RetrievalConfig = Static<typeof RetrievalSchema>;
export type SearchConfig = Static<typeof SearchSchema>;
export type ReactionsConfig = Static<typeof ReactionsSchema>;
export type ImageGenConfig = Static<typeof ImageGenSchema>;
export type XSearchConfig = Static<typeof XSearchSchema>;
export type SauceNaoConfig = Static<typeof SauceNaoSchema>;
export type BackfetchConfig = Static<typeof BackfetchSchema>;
export type TokenizerConfig = Static<typeof TokenizerSchema>;
export type FxTwitterRawConfig = Static<typeof FxTwitterSchema>;
export type YouTubeRawConfig = Static<typeof YouTubeSchema>;
export type YotsubaRawConfig = Static<typeof YotsubaSchema>;
export type ProactiveConfig = Static<typeof ProactiveSchema>;
export type DecisionsRawConfig = Static<typeof DecisionsSchema>;
export type DecisionFitsConfig = Static<typeof DecisionFitsSchema>;
export type DecisionChecksRawConfig = Static<typeof DecisionChecksSchema>;
export type DecisionAuditRawConfig = Static<typeof DecisionAuditSchema>;
export type CheckRawConfig = Static<typeof CheckSchema>;
export type RefusalRuleRawConfig = Static<typeof RefusalRuleSchema>;
export type ProactiveChannelConfig = Static<typeof ProactiveChannelSchema>;
export type SessionRecordsConfig = Static<typeof SessionRecordsSchema>;
/** Per-agent workspace config (spec MULTI-AGENT-SUPPORT §4.1, §10, §10a). */
export type AgentBlockConfig = Static<typeof AgentBlockSchema>;
/** Sandbox subsystem config block (spec MULTI-AGENT-SUPPORT §10). */
export type SandboxBlockConfig = Static<typeof SandboxBlockSchema>;
/** Per-agent browser profile config (spec MULTI-AGENT-SUPPORT §10a). */
export type AgentBrowserBlockConfig = NonNullable<AgentBlockConfig["browser"]>;
/** Sibling-reply suppression config (spec MULTI-AGENT-SUPPORT §9). */
export type SiblingsConfig = Static<typeof SiblingsSchema>;
/** Content-addressed attachment store config (spec MULTI-AGENT-SUPPORT §11.5 / Phase 5d). */
export type AttachmentStoreConfig = Static<typeof AttachmentStoreSchema>;
/** Tool-result context budget config (spec TOOL-RESULT-BUDGET §7). */
export type AgentToolsConfig = Static<typeof AgentToolsSchema>;
/** Per-account IRC connection config (spec IRC-SUPPORT-DESIGN §8). */
export type IrcAccountConfig = Static<typeof IrcAccountSchema>;
/** Top-level IRC provider config (spec IRC-SUPPORT-DESIGN §8). */
export type IrcConfig = Static<typeof IrcSchema>;
export type MediaHostConfig = Static<typeof MediaHostSchema>;
/** Channel visibility config (ARCHITECTURE.md §9h). */
export type VisibilityConfig = Static<typeof VisibilitySchema>;
/** Cross-channel messaging config (spec CROSS-CHANNEL-MESSAGING §10). */
export type MessagingConfig = NonNullable<AppConfig["messaging"]>;
/** Single `[image_gen.tools.<name>]` entry (spec IMAGE-GEN-V2 §2.2). */
export type ImageGenToolConfig = Static<typeof ImageGenToolConfigSchema>;
/** Single `[[image_gen_user_limits]]` rule (spec IMAGE-GEN-V2 §4). */
export type ImageGenUserLimitRuleConfig = Static<typeof ImageGenUserLimitRuleSchema>;
