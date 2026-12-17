import Database from "better-sqlite3";
import type { ExaResearchRequest, ExaRun } from "../exa/types.js";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "../observability/index.js";
import type { AttachmentMeta, CanonicalChatEvent, DeletionMarker, MentionInfo, TimelineState } from "../types.js";
import { nanoid } from "nanoid";
import type { RawTokenUsage, SessionUsageTotals } from "../agent/usage.js";
import { buildTimelineKey, parseTimelineKey, roomIdFromTimelineKeyOpt, threadKeyLikePattern } from "./timeline-key.js";
import {
  MARK_ALL_MODEL_BEHAVIOUR_HOURS_DIRTY,
  MODEL_BEHAVIOUR_RAW_TABLE_DDL,
  MODEL_BEHAVIOUR_SCHEMA,
  MODEL_BEHAVIOUR_TABLES_SCHEMA,
} from "./model-behaviour-schema.js";
import { SESSION_AUDITS_SCHEMA } from "./session-audits-schema.js";
import { AVATARS_SCHEMA } from "./avatars-schema.js";
import {
  MEMORY_RETRIEVAL_SCHEMA,
  MEMORY_RETRIEVAL_TABLES_SCHEMA,
  MEMORY_RETRIEVAL_TIMELINE_INDEX,
} from "./memory-retrieval-schema.js";

export interface ExaResearchOrigin {
  agent: string | null;
  timelineKey: string;
  sessionId: string;
  sessionType: string;
  requesterId: string | null;
  /** Raw provider user ID used by user-limit ledger seeds, distinct from auth identity. */
  triggerSenderId?: string | null;
  toolCallId: string;
  budgetPartitions: string[];
  spaceId: string | null;
  accountId?: string | null;
}
export type ExaResearchJobState = "submitting" | "submission_unknown" | "queued" | "running" | "completed" | "failed" | "cancelled";
export interface ExaResearchJob {
  id: string;
  origin: ExaResearchOrigin;
  request: ExaResearchRequest;
  previousJobId?: string;
  remoteId: string | null;
  state: ExaResearchJobState;
  remote: ExaRun | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  accounted: boolean;
}
export interface ExaResearchCost { usd: number; provenance: "reported" | "estimated"; estimateVersion?: string }
interface ExaResearchRow {
  id: string; origin_json: string; request_json: string; previous_job_id: string | null;
  remote_id: string | null; state: ExaResearchJobState; remote_json: string | null;
  last_error: string | null; created_at: number; updated_at: number; accounted: number;
}
/** A deletion marker read with `json_extract(event_json, '$.deleted')` (null when absent or unreadable). */
export function parseDeletionMarker(json: string | null | undefined): DeletionMarker | null {
  if (!json) return null;
  try {
    const marker = JSON.parse(json) as DeletionMarker;
    return typeof marker?.at === "number" ? marker : null;
  } catch {
    return null;
  }
}

function researchJob(row: ExaResearchRow): ExaResearchJob {
  return { id: row.id, origin: JSON.parse(row.origin_json), request: JSON.parse(row.request_json),
    ...(row.previous_job_id ? { previousJobId: row.previous_job_id } : {}), remoteId: row.remote_id,
    state: row.state, remote: row.remote_json ? JSON.parse(row.remote_json) : null,
    lastError: row.last_error, createdAt: row.created_at, updatedAt: row.updated_at, accounted: row.accounted === 1 };
}

/** Audit writes are valid only for the terminal snapshot that was judged. */
interface AuditSnapshot { auditCompletedAt: number | null }
function auditSnapshotCurrent(db: Database.Database, sessionId: string | null | undefined, snapshot: AuditSnapshot): boolean {
  return !!sessionId && !!db.prepare(`select 1 from agent_sessions where id = ?
    and status in ('completed', 'discarded') and completed_at is ?`).get(sessionId, snapshot.auditCompletedAt);
}
function clearOfflineAudit(db: Database.Database, sessionId: string): void {
  db.prepare(`delete from refusal_events where decision_evaluation_id in
    (select id from decision_evaluations where agent_session_id = ? and decision_group like 'audit:%')`).run(sessionId);
  db.prepare(`delete from decision_evaluations where agent_session_id = ? and decision_group like 'audit:%'`).run(sessionId);
  db.prepare(`delete from session_audits where session_id = ?`).run(sessionId);
  // Drop only the audit-derived classification; preserve mechanically derived types.
  db.prepare(`update contract_attempts set failure_types_json =
    (select coalesce(json_group_array(value), '[]') from json_each(failure_types_json) where value != 'self_talk'),
    primary_type = case when primary_type = 'self_talk' then
      (select value from json_each(failure_types_json) where value != 'self_talk' order by key limit 1) else primary_type end
    where agent_session_id = ? and exists (select 1 from json_each(failure_types_json) where value = 'self_talk')`).run(sessionId);
}

/**
 * The resolved replacement content an edit carries: the post-edit body and the
 * serialized attachments (and the post-edit mentions, applied by the updater).
 * Mirrors `EditReplacement` in `src/timeline/edits.ts` but lives here so the
 * storage layer (pending-edit persistence, issue #12) does not depend on the
 * timeline layer. Kept structurally identical. A parked edit stores body and
 * attachments only: replayed, the target keeps its own mentions.
 */
export interface EditReplacementContent {
  body: string;
  attachments: AttachmentMeta[];
  mentions?: MentionInfo;
}

export interface StorageOptions {
  databasePath: string;
  logger?: Logger;
  /** SQLite page-cache size in MiB (`PRAGMA cache_size`); default 64. */
  cacheSizeMb?: number;
  /** Memory-mapped I/O window in MiB (`PRAGMA mmap_size`); default 0 = off. */
  mmapSizeMb?: number;
}

/**
 * Re-decryption give-up ceiling (issue #1). A UTD row whose `redecrypt_attempts`
 * reaches this count is excluded from `getUndecryptedEvents`, so permanently-dead
 * events (megolm keys that will never arrive — e.g. messages sent before the bot
 * joined) leave the oldest-first candidate window and stop starving newer,
 * decryptable rows. At the default sweep interval with exponential backoff this
 * spans well over a day of real-time retries before a row is retired.
 */
export const MAX_REDECRYPT_ATTEMPTS = 12;

/**
 * Clock-skew slack for getRecentRecordedBotSessions' walk floor: a recorded
 * session's bot messages carry provider timestamps, its creation time is ours.
 */
const RECORDED_SESSION_FLOOR_SLACK_MS = 24 * 60 * 60 * 1000;

/**
 * Sentinel `redecrypt_attempts` value marking a row permanently retired from the
 * re-decryption rotation regardless of {@link MAX_REDECRYPT_ATTEMPTS} (e.g. a UTD
 * row with no resolvable room/event id, which can never be re-fetched). Chosen
 * far above the ceiling so it always falls outside the candidate query.
 */
export const REDECRYPT_RETIRED = 1_000_000;

type WriteJob<T> = {
  run: (db: Database.Database) => T;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

export interface TimelineEventRow {
  id: string;
  external_id: string | null;
  timeline_key: string;
  provider: string;
  role: string;
  sender_id: string;
  sender_display_name: string | null;
  body: string;
  timestamp: number;
  received_at: number;
  agent_session_id: string | null;
  event_json: string;
  created_at: number;
  updated_at: number;
  /**
   * 1 when the Discord sender has author.bot = true; 0 when explicitly not a bot;
   * null for Matrix events and legacy rows (pre-Phase-5b). Used for bot-chain
   * counting (spec MULTI-AGENT-SUPPORT §9).
   */
  sender_is_bot: number | null;
  /**
   * 1 when the Discord message was sent via a webhook (webhook_id set); 0 when
   * explicitly not a webhook; null for Matrix events and legacy rows.
   * Webhook-authored messages always count as human for chain-counting.
   */
  sender_is_webhook: number | null;
}

export interface ReplyContextRow {
  event_id: string;
  reply_external_id?: string | null;
  sender_id?: string | null;
  sender_display_name?: string | null;
  body?: string | null;
  html_body?: string | null;
  timestamp?: number | null;
  created_at: number;
  /**
   * Read-time only (never a column): the quoted message's `agent_session_id`
   * when it is a stored bot message sent from a session, resolved by
   * `getEnrichmentData`.
   */
  reply_agent_session_id?: string;
}

export interface LinkPreviewRow {
  id: string;
  event_id: string;
  context: string;
  url: string;
  title?: string | null;
  description?: string | null;
  site_name?: string | null;
  source_kind?: string | null;
  preview_index: number;
  fetched_at?: number | null;
  fetch_status: string;
  error?: string | null;
  /**
   * Structured preview payload for rich renderers (ARCHITECTURE.md §7a). NULL
   * for plain Synapse previews; for `source_kind = 'fx_twitter'` it carries the
   * serialized XTweetPayload (src/fxtwitter/types.ts) the rich renderer
   * consumes. `description` stays the flat-text fallback + FTS source.
   */
  payload_json?: string | null;
  created_at: number;
}

export interface MediaAssetRow {
  id: string;
  event_id: string;
  role: string;
  source_index?: number | null;
  link_preview_id?: string | null;
  local_path?: string | null;
  mime_type?: string | null;
  media_type: string;
  size_bytes?: number | null;
  width?: number | null;
  height?: number | null;
  duration_seconds?: number | null;
  original_filename?: string | null;
  /**
   * sha256 hex hash of the file content (spec MULTI-AGENT-SUPPORT §11.5 / Phase 5d).
   * Always set by the enrichment write path on new rows regardless of whether the
   * content-addressed attachment store is enabled (the hash is computed for filename
   * generation anyway). NULL only on pre-Phase-5d rows. Enables dedup lookups and
   * adoption-sweep verification without re-hashing files.
   */
  content_hash?: string | null;
  detected_content?: string | null;
  detected_metadata_json?: string | null;
  caption?: string | null;
  caption_model?: string | null;
  caption_status: string;
  caption_error?: string | null;
  /** Durable claim-time caption retry counter (mirrors enrichment_retries). */
  caption_attempts?: number;
  /**
   * Auxiliary caption usage/cost (spec AUXILIARY-USAGE-TRACKING §8.1), written
   * atomically with the caption result. Null on legacy rows and when the gateway
   * omitted usage ("unknown", never zero). `caption_cost` is USD;
   * `caption_total_tokens` is input+output+cacheRead. This is a separate lane —
   * never folded into `agent_sessions.usage_*` (§4).
   */
  caption_input_tokens?: number | null;
  caption_output_tokens?: number | null;
  caption_cache_read_tokens?: number | null;
  caption_total_tokens?: number | null;
  caption_cost?: number | null;
  download_status: string;
  /**
   * Channel (timeline_key) the captioned asset belongs to. NOT a `media_assets`
   * column — join-populated by {@link Storage.claimPendingCaptions} (via
   * `event_id → timeline_events`) so the caption worker can attribute its ledger
   * row to a room. Undefined on rows read by paths that don't perform that join.
   */
  timeline_key?: string | null;
  download_error?: string | null;
  created_at: number;
  /** Last-mutated wall clock (bumped on every caption write); seeded to created_at. */
  updated_at?: number | null;
}

export interface TimelineCompactionState {
  schemaVersion: 1;
  timelineKey: string;
  compactStartEventId: string | null;
  richStartEventId: string | null;
  updatedAt: number;
}

export type SummaryStatus = "complete" | "truncated" | "superseded";

export interface Summary {
  id: string;
  timelineKey: string;
  level: number;
  content: string;
  earliestTimestamp: number;
  latestTimestamp: number;
  /**
   * In-memory only — set on synthesized failure placeholders (§9b wait-or-omit)
   * so the contiguity probe (`hasEventsBetweenSummaries`) gets an exact start
   * cursor without lineage rows. Not a column; undefined on rows loaded from
   * the summaries table (whose earliest event resolves through lineage).
   */
  earliestEventId?: string;
  latestEventId: string;
  eventCount: number;
  tokenCount: number;
  modelId: string | null;
  status: SummaryStatus;
  backfillJobId: string | null;
  generatedAt: number;
  createdAt: number;
  /** Donor summary id when this is a mirrored copy (spec §10b); null = native. */
  mirroredFrom: string | null;
}

export type SummarizationJobStatus = "pending" | "processing" | "complete" | "failed";

/**
 * Scheduler priority class carried on a summarization job row (spec
 * CONCURRENCY-AND-RATE-LIMITING §5.5). Mirrors `PriorityClass`
 * (src/agent/scheduler.ts); declared independently so storage stays
 * import-free of the agent layer. Almost always `background`; raised by
 * priority inheritance when a live context build waits on the job.
 */
export type SummarizationJobPriority =
  | "interactive"
  | "proactive"
  | "background"
  | "background_low";

export interface SummarizationJob {
  id: string;
  timelineKey: string;
  level: number;
  status: SummarizationJobStatus;
  priority: SummarizationJobPriority;
  inputStartId: string;
  inputEndId: string;
  inputTokenCount: number | null;
  targetTokenCount: number;
  attempts: number;
  maxRetries: number;
  bestEffortDraft: string | null;
  error: string | null;
  resultSummaryId: string | null;
  createdAt: number;
  updatedAt: number;
  /** Same-level supersession: id of the parent P this absorption job replaces (§9b). Null for ordinary jobs. */
  absorbedParentId: string | null;
  /**
   * Explicit ordered child summary id list for level≥2 condense jobs (§9b
   * post-deployment fix). Null for level-1 jobs and for pre-fix legacy rows
   * enqueued before this column existed. When non-null, the worker builds from
   * exactly these ids rather than re-deriving via a timestamp-span query.
   */
  inputChildIds: string[] | null;
}

/**
 * Diary queue state on a level-1 summary row (ARCHITECTURE.md §9c/§9h).
 * `excluded` is terminal — set when the channel's resolved visibility mode is
 * not "shared" (§9h diary gate); distinct from `skipped` (zero-assistant-message
 * range) so the console can answer "is my visibility config working?" from the
 * pipelines monitor.
 */
export type DiaryStatus = "pending" | "processing" | "done" | "skipped" | "failed" | "excluded";

/**
 * A claimed diary job: the level-1 summary whose participation range the diary
 * session writes about. Carries just what the worker needs — the lineage events
 * are loaded separately via {@link Storage.getSummaryLineage}.
 */
export interface DiaryJob {
  summaryId: string;
  timelineKey: string;
  level: number;
  earliestTimestamp: number;
  latestTimestamp: number;
  /** Persisted attempt count, post-increment at claim time. */
  attempts: number;
}

/**
 * A memory-retrieval chunk as produced by the indexer (ARCHITECTURE.md §9d). The
 * storage layer accepts this structurally for reconciliation; the canonical shape
 * (with docs) lives in `src/retrieval/chunk.ts` as `MemoryChunk`.
 */
export interface MemoryChunkInput {
  id: string;
  path: string;
  ordinal: number;
  source: string;
  startLine: number;
  endLine: number;
  room: string | null;
  entryTs: number;
  text: string;
  tokenCount: number;
  contentHash: string;
}

/** Net effect of one reconcile pass over a file (for logging). */
export interface ReconcileResult {
  inserted: number;
  updated: number;
  deleted: number;
  /** rowids of chunks removed this pass — so the caller can prune their vectors. */
  deletedRowids: number[];
}

/** One lexical (FTS5/BM25) search hit, pre-ranking. */
export interface LexicalHit {
  rowid: number;
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  room: string | null;
  entryTs: number;
  text: string;
  /** sha256 of `text`: the block identity shared by every retrieval table. */
  contentHash: string;
  tokenCount: number;
  /** Owning agent (null in legacy mode). */
  agent: string | null;
  /** Raw SQLite bm25() cost — lower (more negative) is a better match. */
  bm25: number;
}

/**
 * Raw inputs for one event's chat-search projection (ARCHITECTURE.md §9e), joined
 * from timeline_events + aggregated media_assets / link_previews / reply_contexts.
 * The indexer turns this into a `ChatIndexUpsert` (parses mentions from event_json,
 * builds aux_text, computes the content signature). `srcRowid` is the timeline_events
 * implicit rowid, used only as the full-sweep paging cursor.
 */
export interface ChatProjectionInput {
  srcRowid: number;
  eventId: string;
  timelineKey: string;
  senderId: string;
  senderDisplayName: string | null;
  role: string;
  body: string;
  timestamp: number;
  updatedAt: number;
  eventJson: string;
  /** csv of distinct media_type for role='attachment' media, or null. */
  attachmentTypes: string | null;
  attachCount: number;
  /** space-joined complete captions across all media roles (recall over precision). */
  captions: string | null;
  linkCount: number;
  /** space-joined link-preview title/description/site_name. */
  linkText: string | null;
  quotedSenderId: string | null;
  replyCount: number;
}

/** A projected chat-index row ready to upsert, plus its denormalized mentions. */
export interface ChatIndexUpsert {
  eventId: string;
  timelineKey: string;
  senderId: string;
  senderDisplayName: string | null;
  role: string;
  timestamp: number;
  body: string;
  auxText: string;
  hasAttachment: number;
  attachmentTypes: string;
  hasLink: number;
  isReply: number;
  quotedSenderId: string | null;
  mentions: string[];
  contentSig: string;
}

/**
 * Current-identity row from `user_identities` (§6.5). Populated only for
 * providers that supply `SenderInfo.username` (Discord in v1); Matrix events
 * never write here, so a lookup miss is the norm for Matrix senders.
 */
export interface UserIdentityRow {
  provider: string;
  user_id: string;
  username: string;
  display_name: string | null;
  first_seen: number;
  last_seen: number;
  updated_at: number;
}

/**
 * Input for {@link Storage.upsertUserIdentity}. Called at ingest whenever an
 * event's sender carries a `username` field that differs from the stored row
 * (change detection is inside the method). Matrix senders have no `username`,
 * so callers skip the call entirely — the Matrix path writes ZERO rows.
 */
export interface UserIdentityUpsertInput {
  provider: string;
  userId: string;
  username: string;
  displayName?: string | null;
  /** Timestamp of the inbound event (ms epoch). Used for first/last_seen. */
  observedAt: number;
}

/**
 * Resolved current identity for render-time override (§6.5 bullet 2). Both
 * fields may be undefined when the table has no row for the sender (the fallback
 * is the per-event stored values — byte-identical for Matrix).
 */
export interface CurrentIdentity {
  username?: string;
  displayName?: string | null;
}

/**
 * One alias-history row from `user_identity_aliases` (§6.5). Each row records
 * a prior (username, display_name) pair that was demoted when the user's
 * username changed. Bounded at {@link USER_IDENTITY_ALIAS_BOUND} per user;
 * oldest rows (smallest rowid) are evicted when the bound is exceeded.
 */
export interface UserIdentityAliasRow {
  rowid: number;
  provider: string;
  user_id: string;
  username: string;
  display_name: string | null;
  recorded_at: number;
}

/**
 * Maximum number of alias-history rows kept per (provider, user_id). The 17th
 * rename evicts the oldest alias. Chosen conservatively — alias expansion in
 * the retrieval user lane uses only the top 4 — so the table stays bounded even
 * for bots with unusually high rename rates.
 */
export const USER_IDENTITY_ALIAS_BOUND = 16;

/**
 * One reaction (or un-reaction) to persist in the `reactions` store. Built from a
 * generic ReactionStreamEvent (action "add") by the shared reaction-ingest path;
 * providers adapt their native reaction events to that shape at their boundary.
 */
export interface ReactionUpsert {
  reactionEventId: string;
  timelineKey: string;
  targetEventId: string;
  senderId: string;
  senderDisplay: string | null;
  /** Mirrors MatrixReactionKind; narrowed so a bad value can't reach the CHECK. */
  kind: "unicode" | "custom" | "text";
  display: string;
  shortcode: string | null;
  normalizedKey: string;
  reactedAt: number;
  observedAt: number;
}

/**
 * One row of View A — a deduped reaction count on a single target message,
 * grouped by `normalizedKey`. `count` is the number of distinct senders.
 */
export interface ReactionAggregateRow {
  targetEventId: string;
  normalizedKey: string;
  kind: string;
  display: string;
  shortcode: string | null;
  count: number;
}

/**
 * One live (non-tombstoned) reaction row, for View B discrete-line synthesis.
 * Ordered by `reactedAt` ascending so "earliest reactors" fall out naturally.
 */
export interface DiscreteReactionRow {
  reactionEventId: string;
  targetEventId: string;
  /** Timeline key for this reaction row; used to derive the provider for identity resolution. */
  timelineKey: string;
  senderId: string;
  senderDisplay: string | null;
  normalizedKey: string;
  kind: string;
  display: string;
  shortcode: string | null;
  reactedAt: number;
}

/** Net effect of one chat-index reconcile batch (for logging). */
export interface ChatIndexReconcileResult {
  inserted: number;
  updated: number;
  unchanged: number;
}

/** A parsed `search_messages` query against the chat index (ARCHITECTURE.md §9e). */
export interface ChatSearchQuery {
  /** Pre-built, column-scoped FTS5 MATCH expression; undefined = metadata-only search. */
  match?: string;
  /** Restrict to these timeline_keys; undefined = all rooms. */
  timelineKeys?: string[];
  fromSenders?: string[];
  mentions?: string[];
  quotedUsers?: string[];
  isReply?: boolean;
  hasAttachment?: boolean;
  /** Any-of media types (image/video/audio/file). */
  attachmentTypes?: string[];
  hasLink?: boolean;
  afterTs?: number;
  /** Exclusive upper bound (ms). */
  beforeTs?: number;
  limit: number;
  /** Keyset cursor for newest/oldest order (ignored for relevance). */
  cursor?: { timestamp: number; rowid: number };
  order: "newest" | "oldest" | "relevance";
}

/** One chat-index search hit (snippet is built by the caller from body/auxText). */
export interface ChatSearchHit {
  rowid: number;
  eventId: string;
  timelineKey: string;
  senderId: string;
  senderDisplayName: string | null;
  role: string;
  timestamp: number;
  body: string;
  auxText: string;
  hasAttachment: number;
  attachmentTypes: string;
  hasLink: number;
  isReply: number;
  quotedSenderId: string | null;
  /** Raw bm25 cost when ordered by relevance (lower = better); 0 otherwise. */
  bm25: number;
}

export interface ChatSearchResult {
  hits: ChatSearchHit[];
  /** Total matches ignoring limit/cursor — so the agent knows if it saw everything. */
  total: number;
}

/**
 * Query over the summary-content FTS index (`summaries_fts`), backing
 * `search_summaries` (ARCHITECTURE.md §9e). Orthogonal to
 * `ChatSearchQuery` — only the corpus-agnostic axes (text, rooms, time, order,
 * pagination) overlap; summaries add `levels`/`minLevel`/`statuses`. `superseded`
 * summaries are NEVER returned regardless of `statuses` (filtered in SQL).
 */
export interface SummarySearchQuery {
  /** Pre-built FTS5 MATCH expression scoped to the `content` column; undefined = metadata-only. */
  match?: string;
  timelineKeys?: string[];
  /** Restrict to these levels (any-of); undefined = all levels. */
  levels?: number[];
  /** Restrict to level >= this (combinable with `levels`). */
  minLevel?: number;
  /**
   * Allowed statuses; defaults to ['complete','truncated']. 'superseded' is silently
   * dropped from this set — a superseded summary is never searchable (§9e).
   */
  statuses?: SummaryStatus[];
  /** Summary overlaps the window when latest_timestamp >= afterTs and earliest_timestamp <= beforeTs. */
  afterTs?: number;
  beforeTs?: number;
  limit: number;
  /** Keyset cursor for newest/oldest order (ignored for relevance). */
  cursor?: { timestamp: number; rowid: number };
  order: "newest" | "oldest" | "relevance";
}

/** One summary-search hit. `content` is the full summary; the caller builds a snippet. */
export interface SummarySearchHit {
  rowid: number;
  id: string;
  timelineKey: string;
  level: number;
  earliestTimestamp: number;
  latestTimestamp: number;
  eventCount: number;
  tokenCount: number;
  status: SummaryStatus;
  content: string;
  /** Raw bm25 cost when ordered by relevance (lower = better); 0 otherwise. */
  bm25: number;
}

export interface SummarySearchResult {
  hits: SummarySearchHit[];
  total: number;
}

/** Sort key for events/summaries: (timestamp, received_at, id) ascending. */
export interface TimelineCursor {
  timestamp: number;
  receivedAt: number;
  id: string;
}

/** Operator target for a message-only backfetch job (spec MESSAGE-BACKFETCH §6.3). */
export type BackfetchTargetKind = "beginning" | "date" | "oldest_decryptable" | "count";

/** Lifecycle of a backfetch job (spec MESSAGE-BACKFETCH §8.1). */
export type BackfetchJobStatus =
  | "queued"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

/** A `backfetch_jobs` row in camelCase (spec MESSAGE-BACKFETCH §8.1). */
export interface BackfetchJobRow {
  id: string;
  roomId: string;
  accountId: string;
  timelineKey: string;
  targetKind: BackfetchTargetKind;
  /** ISO date for 'date'; positive integer (as text) for 'count'; null otherwise. */
  targetValue: string | null;
  captionAfter: boolean;
  status: BackfetchJobStatus;
  cursorToken: string | null;
  oldestReachedEventId: string | null;
  oldestReachedTs: number | null;
  fetched: number;
  stored: number;
  stopReason: string | null;
  floorEventId: string | null;
  /** Max stored per run (0 = unbounded) and wall-clock budget ms (0 = none). */
  safetyCap: number;
  timeoutMs: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Fields an operator supplies to create a backfetch job. */
export interface BackfetchJobInput {
  roomId: string;
  accountId: string;
  timelineKey: string;
  targetKind: BackfetchTargetKind;
  targetValue?: string | null;
  captionAfter?: boolean;
  safetyCap?: number;
  timeoutMs?: number;
}

/** Mutable progress/state fields patched as a job runs. */
export interface BackfetchJobPatch {
  status?: BackfetchJobStatus;
  cursorToken?: string | null;
  oldestReachedEventId?: string | null;
  oldestReachedTs?: number | null;
  fetched?: number;
  stored?: number;
  stopReason?: string | null;
  floorEventId?: string | null;
  error?: string | null;
}

/** Raw `backfetch_jobs` row shape (snake_case, as stored). */
interface BackfetchJobDbRow {
  id: string;
  room_id: string;
  account_id: string;
  timeline_key: string;
  target_kind: string;
  target_value: string | null;
  caption_after: number;
  status: string;
  cursor_token: string | null;
  oldest_reached_event_id: string | null;
  oldest_reached_ts: number | null;
  fetched: number;
  stored: number;
  stop_reason: string | null;
  floor_event_id: string | null;
  safety_cap: number;
  timeout_ms: number;
  error: string | null;
  created_at: number;
  updated_at: number;
}

function mapBackfetchJobRow(row: BackfetchJobDbRow): BackfetchJobRow {
  return {
    id: row.id,
    roomId: row.room_id,
    accountId: row.account_id,
    timelineKey: row.timeline_key,
    targetKind: row.target_kind as BackfetchTargetKind,
    targetValue: row.target_value,
    captionAfter: row.caption_after === 1,
    status: row.status as BackfetchJobStatus,
    cursorToken: row.cursor_token,
    oldestReachedEventId: row.oldest_reached_event_id,
    oldestReachedTs: row.oldest_reached_ts,
    fetched: row.fetched,
    stored: row.stored,
    stopReason: row.stop_reason,
    floorEventId: row.floor_event_id,
    safetyCap: row.safety_cap,
    timeoutMs: row.timeout_ms,
    error: row.error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface SummaryRow {
  id: string;
  timeline_key: string;
  level: number;
  content: string;
  earliest_timestamp: number;
  latest_timestamp: number;
  latest_event_id: string;
  event_count: number;
  token_count: number;
  model_id: string | null;
  status: SummaryStatus;
  backfill_job_id: string | null;
  generated_at: number;
  created_at: number;
  mirrored_from: string | null;
}

interface SummarizationJobRow {
  id: string;
  timeline_key: string;
  level: number;
  status: SummarizationJobStatus;
  priority: SummarizationJobPriority;
  input_start_id: string;
  input_end_id: string;
  input_token_count: number | null;
  target_token_count: number;
  attempts: number;
  max_retries: number;
  best_effort_draft: string | null;
  error: string | null;
  result_summary_id: string | null;
  created_at: number;
  updated_at: number;
  /** Same-level supersession: id of the parent P this absorption job replaces (§9b). Null for ordinary condense/summarize jobs. */
  absorbed_parent_id: string | null;
  /**
   * Explicit ordered child summary id list for level≥2 condense jobs (§9b
   * post-deployment fix). JSON-encoded string[]. Null for level-1 jobs and for
   * pre-fix legacy level≥2 rows enqueued before this column existed.
   */
  input_child_ids: string | null;
}

function mapSummaryRow(row: SummaryRow): Summary {
  return {
    id: row.id,
    timelineKey: row.timeline_key,
    level: row.level,
    content: row.content,
    earliestTimestamp: row.earliest_timestamp,
    latestTimestamp: row.latest_timestamp,
    latestEventId: row.latest_event_id,
    eventCount: row.event_count,
    tokenCount: row.token_count,
    modelId: row.model_id,
    status: row.status,
    backfillJobId: row.backfill_job_id,
    generatedAt: row.generated_at,
    createdAt: row.created_at,
    mirroredFrom: row.mirrored_from,
  };
}

function mapJobRow(row: SummarizationJobRow): SummarizationJob {
  return {
    id: row.id,
    timelineKey: row.timeline_key,
    level: row.level,
    status: row.status,
    priority: row.priority,
    inputStartId: row.input_start_id,
    inputEndId: row.input_end_id,
    inputTokenCount: row.input_token_count,
    targetTokenCount: row.target_token_count,
    attempts: row.attempts,
    maxRetries: row.max_retries,
    bestEffortDraft: row.best_effort_draft,
    error: row.error,
    resultSummaryId: row.result_summary_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    absorbedParentId: row.absorbed_parent_id,
    inputChildIds: row.input_child_ids != null ? (JSON.parse(row.input_child_ids) as string[]) : null,
  };
}

/** Parameters for inserting a completed or truncated summary with its lineage. */
export interface SummaryInsert {
  id: string;
  timelineKey: string;
  level: number;
  content: string;
  earliestTimestamp: number;
  latestTimestamp: number;
  latestEventId: string;
  eventCount: number;
  tokenCount: number;
  modelId: string | null;
  status: SummaryStatus;
  generatedAt: number;
  /** Ordered leaf event IDs (level 1 only). */
  eventIds?: string[];
  /** Ordered parent summary IDs (level 2+ only). */
  parentIds?: string[];
  /** Job to mark complete with this summary as its result. */
  jobId: string;
  /**
   * Same-level supersession (spec SUMMARY-LAYER-BUDGET §4): when set, this
   * summary P′ replaces the existing parent P (same level). The transaction
   * atomically marks P and the absorbed run members (parentIds − P's original
   * children from summary_parents) as superseded.
   */
  absorbedParentId?: string;
}

/**
 * Parameters for inserting a mirrored summary (no job row to update).
 * Used by the mirror worker to copy donor summaries to secondary timelines.
 */
export interface MirroredSummaryInsert {
  id: string;
  timelineKey: string;
  level: number;
  content: string;
  earliestTimestamp: number;
  latestTimestamp: number;
  latestEventId: string;
  eventCount: number;
  tokenCount: number;
  modelId: string | null;
  status: SummaryStatus;
  generatedAt: number;
  /** Donor summary id this row mirrors (spec §10b). */
  mirroredFrom: string;
  /** Translated secondary event IDs (level 1 only). May be empty for pre-join. */
  eventIds?: string[];
  /** Translated secondary parent summary IDs (level 2+ only). */
  parentIds?: string[];
}

export interface SummarizationJobInsert {
  id: string;
  timelineKey: string;
  level: number;
  inputStartId: string;
  inputEndId: string;
  inputTokenCount: number | null;
  targetTokenCount: number;
  maxRetries: number;
  /** Scheduler class (spec §5.5). Unset = `background` (the normal case). */
  priority?: SummarizationJobPriority;
  /**
   * Same-level supersession (spec SUMMARY-LAYER-BUDGET §4): id of the existing
   * parent P this absorption job replaces. On completion, P and the absorbed
   * run members (new parentIds − P's original children) are marked superseded
   * atomically with P′'s insertion. Null for ordinary condense/summarize jobs.
   */
  absorbedParentId?: string;
  /**
   * Explicit ordered child summary id list for level≥2 condense jobs (§9b
   * post-deployment fix). Required for ALL newly enqueued level≥2 jobs (both
   * eager absorb/bootstrap and lazy fanout paths). Null for level-1 jobs.
   * When set, the worker builds from exactly these ids rather than re-deriving
   * via a timestamp-span query, preventing phantom-eligible-run explosions.
   */
  inputChildIds?: string[];
}

/**
 * Lifecycle status of a durable session record (spec §4 status model).
 *   - `created`     placeholder made, not yet run (in-memory)
 *   - `running`     actively executing (in-memory)
 *   - `completed`   finished normally, incl. no_reply (terminal, default)
 *   - `discarded`   failed/aborted (terminal)
 *   - `interrupted` process stopped mid-run; healed on startup (reserved)
 *   - `suspended`   paused awaiting external input (reserved, future §7)
 *   - `resuming`    auto-resume in progress after a mechanical run failure
 *                   (spec CONCURRENCY-AND-RATE-LIMITING §6.2)
 *   - `failed-resumable` auto-resume exhausted; parked for a manual console
 *                   resume (snapshot + transcript retained; §6.2)
 */
export type AgentSessionStatus =
  | "created"
  | "running"
  | "completed"
  | "discarded"
  | "interrupted"
  | "suspended"
  | "resuming"
  | "failed-resumable";

/**
 * Initial-insert shape for an `agent_sessions` row (spec §4, §5). The runner
 * creates the placeholder at `created`; the snapshot/transcript/timestamp
 * columns are filled in later by the dedicated save/update methods. `status` is
 * supplied by the caller (typically `'created'`).
 *
 * `startedAt` is optional: the chat path inserts at `created` and leaves it
 * null until `markRunning` sets it. Callers that insert directly at `running`
 * (e.g. the summarization worker, which bypasses `created → markRunning`) pass
 * `startedAt` so the row carries a non-null start time from the outset.
 */
export interface AgentSessionInsert {
  id: string;
  timelineKey: string;
  sessionType: string;
  status: AgentSessionStatus;
  modelId?: string | null;
  triggerEventId?: string | null;
  triggerExternalId?: string | null;
  triggerBody?: string | null;
  /**
   * The ORIGINAL trigger sender's durable identity (id + display name) — the
   * identity sender-bound tools (`user_profile_read`/`user_profile_edit`,
   * `recap`'s asker) bind to. Persisted so a manual resume reconstructs the
   * exact same tool bindings instead of substituting the bot's own identity
   * (spec CONCURRENCY-AND-RATE-LIMITING §6.2 "redo the exact same request").
   */
  triggerSenderId?: string | null;
  triggerSenderDisplayName?: string | null;
  /**
   * Gap-backfill lower bound (spec RESUMABLE-SESSIONS §9.2): the timestamp of the
   * ORIGINAL trigger group's latest member (== the trigger event's timestamp; the
   * group only folds in EARLIER same-sender messages). The newest message the
   * session's context already covers, so the gap surfaces only what arrived AFTER
   * it. Nullable on legacy (pre-v27) rows; advanced on each accepted resume to the
   * new trigger's timestamp via {@link Storage.setSessionChatUpperBound}.
   */
  chatUpperBoundTs?: number | null;
  createdAt: number;
  startedAt?: number | null;
  updatedAt: number;
}

/**
 * Insert shape for a `session_interjections` row (ARCHITECTURE.md §8/§11). One row per
 * user message injected into a running session (reply-steer / co-reply). `eventId`/
 * `externalId` are the inbound timeline message's ids (the durable timeline→session
 * link); `body` is the raw inbound text (the search corpus, truncated by the caller).
 */
export interface SessionInterjectionInsert {
  sessionId: string;
  eventId?: string | null;
  externalId?: string | null;
  senderId?: string | null;
  senderDisplayName?: string | null;
  kind: string;
  body: string;
  createdAt: number;
}

/** A persisted `session_interjections` row (snake_case columns), as the console reads it. */
export interface SessionInterjectionRow {
  event_id: string | null;
  external_id: string | null;
  sender_id: string | null;
  sender_display_name: string | null;
  kind: string;
  body: string;
  created_at: number;
}

/**
 * A persisted `agent_sessions` row as stored (snake_case columns). Read-side
 * shape returned by {@link Storage.getAgentSession}; mirrors the table in
 * spec §4 verbatim so the console can render snapshot + transcript directly.
 */
export interface AgentSessionRow {
  id: string;
  timeline_key: string;
  session_type: string;
  status: AgentSessionStatus;
  model_id: string | null;
  trigger_event_id: string | null;
  trigger_external_id: string | null;
  trigger_body: string | null;
  trigger_sender_id: string | null;
  trigger_sender_display_name: string | null;
  context_snapshot_json: string | null;
  context_dump_path: string | null;
  transcript_json: string | null;
  token_estimate: number | null;
  /**
   * Actuals (spec TOKEN-USAGE-TRACKING §4.2): denormalized session-level usage
   * aggregate. Null on legacy rows and on a session that never committed a
   * request (read as "unknown", not zero). `usage_cost` is USD (REAL);
   * `context_tokens` is the last committed request's provider-reported context
   * size (the session's current size).
   */
  llm_requests: number | null;
  usage_input_tokens: number | null;
  usage_output_tokens: number | null;
  usage_cache_read_tokens: number | null;
  usage_cache_write_tokens: number | null;
  usage_cost: number | null;
  context_tokens: number | null;
  /**
   * Single-consumption counter for reply-resume (spec RESUMABLE-SESSIONS §6).
   * `NOT NULL DEFAULT 0`; bumped when a resume is accepted. A completed session
   * is reply-resumable only via a target message whose tagged generation equals
   * this value.
   */
  resume_generation: number;
  /**
   * Gap-backfill lower bound (spec RESUMABLE-SESSIONS §9.2): the timestamp of the
   * trigger group's latest member that this session's context already covers — its
   * original trigger on creation, advanced to each accepted resume's trigger
   * thereafter. The reply-resume gap window is `(chat_upper_bound_ts, new
   * trigger]`. NULL on legacy (pre-v27) rows; on such a row's first resume the gap
   * falls back to the new trigger's timestamp (a one-time bounded fallback).
   */
  chat_upper_bound_ts: number | null;
  /**
   * Routing state chosen by decision-model routing (ARCHITECTURE.md §8h), JSON
   * {@link SessionRoutingState}: preloaded skills + tools (loaded before the first
   * turn), and the routed model / cascade / thinking level. A resume re-applies it
   * so the rollout keeps its model, effort and loaded tools. NULL when unrouted.
   */
  initial_preloads: string | null;
  no_reply: number;
  error: string | null;
  created_at: number;
  started_at: number | null;
  updated_at: number;
  completed_at: number | null;
  /** Send-contract outcome (spec REFUSAL-HANDLING §7.1; v25). Null until recorded. */
  contract_outcome?: string | null;
  /** Forced-completion nudges the session used (v25). */
  contract_nudges?: number | null;
  /** Version of the contract derivation that wrote the outcome (v25). */
  contract_version?: number | null;
  /** Sticky refusal pin, JSON {@link RefusalPin} (spec REFUSAL-HANDLING §8.3; v25). */
  refusal_pin?: string | null;
  /** Redos from scratch after a late input (ARCHITECTURE.md §8 "Late input"; v30). */
  redo_count?: number | null;
}

const AGENT_SESSION_META_COLUMN_NAMES = [
  "id",
  "timeline_key",
  "session_type",
  "status",
  "model_id",
  "trigger_event_id",
  "trigger_external_id",
  "trigger_body",
  "token_estimate",
  "llm_requests",
  "usage_input_tokens",
  "usage_output_tokens",
  "usage_cache_read_tokens",
  "usage_cache_write_tokens",
  "usage_cost",
  "context_tokens",
  "no_reply",
  "error",
  "created_at",
  "started_at",
  "updated_at",
  "completed_at",
  "redo_count",
] as const satisfies readonly (keyof AgentSessionRow)[];

/**
 * Lightweight projection used by session-list reads. The heavyweight persisted
 * context/transcript columns belong to the single-session detail path only; list
 * endpoints must not materialize them merely to discard them in `sessionMeta`.
 */
export type AgentSessionMetaRow = Pick<
  AgentSessionRow,
  (typeof AGENT_SESSION_META_COLUMN_NAMES)[number]
>;

const AGENT_SESSION_META_COLUMNS = AGENT_SESSION_META_COLUMN_NAMES.join(", ");
const AGENT_SESSION_META_COLUMNS_ALIASED = AGENT_SESSION_META_COLUMN_NAMES.map(
  (column) => `s.${column}`,
).join(", ");

// ── Session records (spec SESSION-RECORDS §3.4) ─────────────────────────────

/** Insert payload for {@link Storage.upsertSessionRecord}. */
export interface SessionRecordInsert {
  session_id: string;
  timeline_key: string;
  agent?: string | null;
  text: string;
  token_count: number;
  builds_on?: string[];
  model_id?: string | null;
  created_at: number;
}

/** A persisted `session_records` row (snake_case columns). */
export interface SessionRecordRow {
  session_id: string;
  timeline_key: string;
  agent: string | null;
  text: string;
  token_count: number;
  builds_on: string;           // JSON array of session ids
  model_id: string | null;
  created_at: number;
}

// ── Decision evaluations (spec SESSION-RECORDS §8) ───────────────────────────

/** Insert payload for {@link Storage.insertDecisionEvaluation}. */
export interface DecisionEvaluationInsert {
  ts: number;
  decision_group: string;
  point: string;
  agent?: string | null;
  timeline_key?: string | null;
  agent_session_id?: string | null;
  trigger_event_id?: string | null;
  candidate_session_id?: string | null;
  /** `pattern` = a check's pattern hit, written with no model call (spec REFUSAL-HANDLING §10.1). */
  source: "model" | "heuristic" | "pattern";
  reason?: string | null;
  verdict_json?: string | null;
  answers_json?: string | null;
  state_json?: string | null;
  questions_json?: string | null;
  served_model?: string | null;
  served_version?: string | null;
  latency_ms?: number | null;
  input_tokens?: number | null;
  cost_usd?: number | null;
  /** Check verdict anchor (spec REFUSAL-HANDLING §9): send | ending | artifact | rollout. */
  checkpoint?: string | null;
  /** Branch of the session the judged output belongs to (0 = live transcript). */
  branch_no?: number | null;
  /** The judged tool call (outgoing messages, `no_reply`). */
  tool_call_id?: string | null;
  /** The judged ending attempt (endings without a send). */
  attempt_no?: number | null;
  /** What the verdict did: sent | sent_unjudged | revise | overridden | redo | observed | withheld. */
  consequence?: string | null;
}

/** A persisted `decision_evaluations` row (snake_case columns). */
export interface DecisionEvaluationRow {
  id: number;
  ts: number;
  decision_group: string;
  point: string;
  agent: string | null;
  timeline_key: string | null;
  agent_session_id: string | null;
  trigger_event_id: string | null;
  candidate_session_id: string | null;
  source: string;
  reason: string | null;
  verdict_json: string | null;
  answers_json: string | null;
  state_json: string | null;
  questions_json: string | null;
  served_model: string | null;
  served_version: string | null;
  latency_ms: number | null;
  input_tokens: number | null;
  cost_usd: number | null;
  checkpoint: string | null;
  branch_no: number | null;
  tool_call_id: string | null;
  attempt_no: number | null;
  consequence: string | null;
}

// ── Refusal handling (spec REFUSAL-HANDLING §9, §10.1) ────────────────────────

/** What happened after a detected refusal (`refusal_events.outcome`). */
export type RefusalOutcome =
  | "fallover" // implicit chain fallover, no rule
  | "redo" // a rule entry takes over (`to_model` set)
  | "exhausted_send_last"
  | "exhausted_withheld"
  | "exhausted_parked"
  | "exhausted_no_output" // mechanical job
  | "failed" // no rule and no fallover: terminal as before
  | "observed"; // recorded only

/** Insert payload for {@link Storage.insertRefusalEvent}. */
export interface RefusalEventInsert {
  ts: number;
  /** Null for sessionless jobs (caption). */
  agentSessionId?: string | null;
  branchNo?: number;
  /** Session type name, or an internal site (record_turn|summarize|condense|diary|caption). */
  site: string;
  agent?: string | null;
  timelineKey?: string | null;
  /** The session's task keys; null/omitted = taskless. */
  tasks?: string[] | null;
  /** Logical id of the member that refused. */
  servedModel?: string | null;
  wireModel?: string | null;
  kind: "hard" | "soft";
  checkCode: string;
  reason: string;
  /** Provider category or raw filter stop reason. */
  subReason?: string | null;
  method: "stop_reason" | "provider_category" | "pattern" | "judged";
  /** api | message | analysis | text | thinking | artifact | rollout. */
  source?: string | null;
  probability?: number | null;
  rawStopReason?: string | null;
  category?: string | null;
  /** Provider explanation; stored truncated to {@link REFUSAL_EXPLANATION_MAX_CHARS}. */
  explanation?: string | null;
  /** request | send | ending | artifact | rollout. */
  checkpoint: string;
  ruleName?: string | null;
  outcome: RefusalOutcome;
  toModel?: string | null;
  decisionEvaluationId?: number | null;
}

/** Stored length cap of `refusal_events.explanation` (the provider's free text). */
export const REFUSAL_EXPLANATION_MAX_CHARS = 300;

/** Clock skew allowed between a message's `timestamp` and `received_at` in {@link Storage.listSessionMessagesSince}. */
const SESSION_MESSAGES_SKEW_MS = 60 * 60 * 1000;

/** A bot message of a session, with that session's request (the duplicate-send check). */
export interface SessionMessageRow {
  event: CanonicalChatEvent;
  sessionId: string;
  receivedAt: number;
  /** Null when the session row is gone. */
  session: {
    timelineKey: string;
    sessionType: string;
    triggerEventId: string | null;
    triggerBody: string | null;
    triggerSenderId: string | null;
    triggerSenderDisplayName: string | null;
    /** The stored trigger's deletion marker (null when it is not deleted or not stored). */
    triggerDeleted: DeletionMarker | null;
  } | null;
}

/** A persisted `refusal_events` row (snake_case columns). */
export interface RefusalEventRow {
  id: number;
  ts: number;
  agent_session_id: string | null;
  branch_no: number;
  site: string;
  agent: string | null;
  timeline_key: string | null;
  tasks_json: string | null;
  served_model: string | null;
  wire_model: string | null;
  kind: string;
  check_code: string;
  reason: string;
  sub_reason: string | null;
  method: string;
  source: string | null;
  probability: number | null;
  raw_stop_reason: string | null;
  category: string | null;
  explanation: string | null;
  checkpoint: string;
  rule_name: string | null;
  outcome: string;
  to_model: string | null;
  decision_evaluation_id: number | null;
}

/** One send-contract attempt (spec REFUSAL-HANDLING §7.1) for {@link Storage.insertContractAttempts}. */
export interface ContractAttemptInsert {
  agentSessionId: string;
  branchNo?: number;
  /** 0 before any send-contract redo, 1 inside it. */
  redoNo?: number;
  /** 0 = the original ending, n = the ending after nudge n. */
  attemptNo: number;
  ts?: number | null;
  servedModel?: string | null;
  wireModel?: string | null;
  variant: "original" | "not_sent" | "sent_not_final";
  /** The attempt's failure types (§7.2); empty = a valid ending. */
  failureTypes: string[];
  /** Null = a valid ending. */
  primaryType?: string | null;
}

/** A persisted `contract_attempts` row (snake_case columns). */
export interface ContractAttemptRow {
  id: number;
  agent_session_id: string;
  branch_no: number;
  redo_no: number;
  attempt_no: number;
  ts: number | null;
  served_model: string | null;
  wire_model: string | null;
  variant: string;
  failure_types_json: string;
  primary_type: string | null;
}

/** Per-session send-contract outcome (spec REFUSAL-HANDLING §7.1). */
export type ContractOutcome = "clean" | "recovered" | "gave_up_no_reply" | "redo_recovered" | "exhausted";

/** Sticky refusal pin (spec REFUSAL-HANDLING §8.3): the rule entry the session stays on. */
export interface RefusalPin {
  rule: string;
  model: string;
  at: number;
}

/**
 * Why a span was discarded (ARCHITECTURE.md §8j "Redo and branches"):
 * `refusal_redo` / `contract_redo` (REFUSAL-HANDLING), `edit_redo` /
 * `addition_redo` (a redo from scratch after a trigger edit or a late addition),
 * `revival` (the record turn of a settled session revived by a message), and
 * `turn_aborted` (an in-flight generation aborted to deliver an interjection).
 */
export type SessionBranchReason =
  | "refusal_redo"
  | "contract_redo"
  | "edit_redo"
  | "addition_redo"
  | "revival"
  | "turn_aborted";

/** Insert payload for {@link Storage.insertSessionBranch}; `branch_no` is allocated by the store. */
export interface SessionBranchInsert {
  sessionId: string;
  parentBranchNo?: number;
  /** Index in the parent branch's message list where this branch diverges. */
  forkIndex: number;
  reason: SessionBranchReason;
  checkCode?: string | null;
  decisionEvaluationId?: number | null;
  fromModel?: string | null;
  toModel?: string | null;
  /** The discarded span (JSON array of messages), sanitized like transcripts by the caller. */
  messagesJson: string;
  costUsd?: number | null;
  createdAt?: number;
  /** The timeline event whose arrival discarded the span (late input reasons). */
  causeEventId?: string | null;
}

/** A persisted `agent_session_branches` row (snake_case columns). */
export interface SessionBranchRow {
  session_id: string;
  branch_no: number;
  parent_branch_no: number;
  fork_index: number;
  reason: string;
  check_code: string | null;
  decision_evaluation_id: number | null;
  from_model: string | null;
  to_model: string | null;
  messages_json: string;
  cost_usd: number | null;
  created_at: number;
  cause_event_id: string | null;
}

/** `session_audits.status` (spec REFUSAL-HANDLING §7.6, DECISION-MODEL §5.8). */
export type SessionAuditStatus = "done" | "skipped" | "unauditable" | "failed";

/** Insert payload for {@link Storage.writeSessionAudits}: replaces the row with the same key. */
export interface SessionAuditInsert {
  sessionId: string;
  audit: string;
  /** Per-message audits: the sent message's timeline event id; null/omitted = the whole session. */
  eventId?: string | null;
  status: SessionAuditStatus;
  answersJson?: string | null;
  verdictJson?: string | null;
  confidence?: number | null;
  modelId?: string | null;
  costUsd?: number | null;
  version: number;
  createdAt?: number;
}

/** A persisted `session_audits` row (snake_case columns). */
export interface SessionAuditRow {
  id: number;
  session_id: string;
  audit: string;
  event_id: string | null;
  status: string;
  answers_json: string | null;
  verdict_json: string | null;
  confidence: number | null;
  model_id: string | null;
  cost_usd: number | null;
  version: number;
  created_at: number;
}

/** A diagnosed send-contract attempt's new failure types (the offline audit's `self_talk` etc.). */
export interface ContractAttemptTypesUpdate {
  branchNo: number;
  redoNo: number;
  attemptNo: number;
  failureTypes: string[];
  primaryType: string | null;
}

/** A session the offline audit worker may claim ({@link Storage.listAuditCandidates}). */
export interface AuditCandidateRow {
  id: string;
  timeline_key: string;
  session_type: string;
  status: string;
  created_at: number;
  completed_at: number | null;
  contract_version: number | null;
  contract_nudges: number | null;
  /** 1 when the session ended without a reply (`no_reply`, the `NO_REPLY` text, or no valid ending). */
  no_reply: number;
  trigger_body: string | null;
  trigger_sender_id: string | null;
  trigger_sender_display_name: string | null;
  initial_preloads: string | null;
}

/**
 * The offline audit's backlog priority: sessions with send-contract nudges or a
 * no_reply ending (what the send-contract classification and the judged ending
 * checks read) come before the rest. SQL over `agent_sessions s`.
 */
export const AUDIT_PRIORITY_SQL = `(coalesce(s.contract_nudges, 0) > 0 or s.no_reply = 1)`;

/** One chunk of {@link Storage.auditProgressChunk}: per-session flags, aggregated by the caller. */
export interface AuditProgressChunk {
  /** The keyset position after this chunk; null when the walk reached the end. */
  next: { createdAt: number; id: string } | null;
  rows: Array<{ eligible: number; priority: number; done: Record<string, number> }>;
}

/** One audit the candidate query considers: pending = no row for it since the session last completed. */
export interface AuditQueueAudit {
  name: string;
  /** Only sessions whose send-contract record is derived (`contract_version` set). */
  requiresContract?: boolean;
}

/**
 * Per-session refusal-handling counters for the console's session list chips
 * (spec REFUSAL-HANDLING §12.2): refusal events, redos (rule redos of either
 * kind plus send-contract redos), corrective nudges, and distinct judged calls
 * whose verdict was `revise` or `sent_unjudged`.
 */
export interface SessionCheckChips {
  refused: number;
  redone: number;
  nudged: number;
  revised: number;
  unjudged: number;
}

/**
 * One row of the auxiliary tool-use usage ledger (spec AUXILIARY-USAGE-TRACKING
 * §8.2): a generic per-invocation record for provider calls made by a tool via
 * raw fetch (today `image_generate`). Attributed to the ambient
 * `agent_session_id` but accounted in a SEPARATE lane — never folded into
 * `agent_sessions.usage_*`/`context_tokens` (§4). All usage/cost fields are
 * nullable ("unknown", never a misleading 0).
 */
export interface ToolInvocationRow {
  metadata_json?: string | null;
  id: string;
  agent_session_id: string | null;
  tool_name: string;
  /** The pi-agent-core tool-call id, for matching a ledger row to a rollout block. */
  tool_call_id: string | null;
  model_id: string | null;
  provider: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  /** Generated-image count (nullable; image-gen only). */
  images: number | null;
  /** USD total (`computeUsageCost(...).total`). */
  cost: number | null;
  /** Output artifact reference, e.g. the workspace image path (nullable). */
  ref: string | null;
  created_at: number;
}

/**
 * Insert payload for {@link Storage.insertToolInvocation}. The store generates
 * `id` (nanoid) and `created_at`; the caller supplies attribution + usage/cost.
 */
export interface ToolInvocationInput {
  metadata?: Record<string, unknown> | null;
  agentSessionId: string | null;
  toolName: string;
  toolCallId?: string | null;
  modelId?: string | null;
  provider?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  images?: number | null;
  cost?: number | null;
  ref?: string | null;
}

/**
 * What decision-model routing decided for a session (ARCHITECTURE.md §8h),
 * persisted in `agent_sessions.initial_preloads` so a resume keeps it: the
 * preloaded skills, the routed head model (no per-user limits), the routed
 * cascade (per-user limits), and the routed thinking level.
 *
 * `tools` was removed in W5: tool loading now happens via synthetic `load_skill`
 * calls in the live transcript, derived on resume by `seedFromTranscript`.
 * Old rows that still carry a `tools` array are read-only legacy compat: the
 * field is exposed in `legacyTools` for the resume branch to load into the
 * registry (I3), but is never written again.
 */
export interface SessionRoutingState {
  skills: string[];
  model?: string;
  cascade?: string[];
  thinkingLevel?: string;
  /**
   * The routed session's task keys (multi-label, DECISION-MODEL §5.1a), so a
   * resume, refusal rules and statistics read them without the routing row.
   */
  tasks?: string[];
  /**
   * Legacy compat read-only (I3): present only when the persisted row was written
   * before W5 replaced explicit tool preloads with synthetic load_skill calls.
   * The resume branch loads these into the registry before `seedFromTranscript`
   * so tools are in the right state before transcript-derived additions layer on.
   * Never written; callers must not persist this field.
   */
  legacyTools?: string[];
}

/** Consumer class of a {@link UsageEventRow} (spec USAGE-COST-LIMITS §3). */
export type UsageEventClass = "agent_loop" | "tool" | "caption" | "embedding" | "decision" | "audit";

/**
 * One billable event in the unified usage ledger (spec USAGE-COST-LIMITS §3).
 * `model_id` is always present; attribution columns are null for background
 * (caption/embedding) events. `cost_usd` is the USD priced at commit time (0 for
 * a zero-rate free model — still recorded for its token counts, §2.2).
 */
export interface UsageEventRow {
  id: string;
  ts: number;
  class: UsageEventClass;
  agent_session_id: string | null;
  session_type: string | null;
  timeline_key: string | null;
  trigger_sender_id: string | null;
  tool_name: string | null;
  model_id: string;
  /**
   * The LOGICAL model id — the config block name (spec MODEL-FALLBACK §2.2),
   * distinct from `model_id` (the upstream wire id). Budget scoping / `[[limits]]`
   * `models` selector / console grouping key on THIS; `model_id` is retained for
   * provenance ("actually billed") and health attribution. Backfilled equal to
   * `model_id` for legacy rows (the norm when block name == upstream id).
   */
  logical_model_id: string;
  /**
   * The REQUESTED virtual model id chosen by the per-user selector (spec
   * PER-USER-LIMITS §7), distinct from `logical_model_id` (the SERVED chain member)
   * under active fallback. Per-user sub-caps scope on THIS so an outage backup still
   * counts toward its requested model's sub-cap. Null for pre-feature rows + every
   * non-per-user lane (background/proactive/tool).
   */
  requested_model_id: string | null;
  /**
   * The rendered SHARED-POOL partition key this event belongs to (spec
   * PER-USER-LIMITS §3.5) — a literal (`staff`/`public`), `room:<id>`, `space:<id>`,
   * or `hs:<server>`. Null when the event joins no shared pool (the per-user `{user_id}`
   * default needs no denormalization — it reseeds off `trigger_sender_id`).
   */
  budget_partition: string | null;
  /** Bare Matrix room id derived from `timeline_key` (spec PER-USER-LIMITS §8.3) — the
   *  sturdy room-scoped seed for per-user-per-room counters + per-room pools. */
  room_id: string | null;
  /** Canonical parent space id (resolved + frozen at admission, spec PER-USER-LIMITS
   *  §11) — the space-scoped seed for per-user-per-space counters + per-space pools.
   *  Null when the room has no parent space or the deployment uses no space rules. */
  space_id: string | null;
  /** Model-prompt profile the serving member sent (ARCHITECTURE.md §8 "Model prompts"); null = none / not an agent request. */
  model_prompt: string | null;
  /** Short hash of the exact preamble + tail bytes sent; identifies the text after a prompt-file edit. */
  model_prompt_hash: string | null;
  /** Short hash of the frozen system prompt sent (spec REFUSAL-HANDLING §12.4); null = not recorded. */
  system_prompt_hash: string | null;
  provider: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  images: number | null;
  cost_usd: number;
  ref: string | null;
  created_at: number;
  /** 1 when the row's usage is estimated (an aborted request, ARCHITECTURE.md §8b "Aborted requests"); null otherwise. */
  estimated: number | null;
}

/** One served member's model prompt within a session (see {@link Storage.getSessionModelPrompts}). */
export interface SessionModelPromptRow {
  member: string;
  profile: string;
  hash: string | null;
  requests: number;
}

/**
 * A {@link UsageEventRow} carrying the resolved human channel label (`Name (Space)`
 * from `room_metadata`, else the raw `timeline_key`) for the console's recent
 * paid-calls table. Joined on read; `channel_label` is null only when the event
 * has no `timeline_key` at all.
 */
export interface UsageEventRowWithChannel extends UsageEventRow {
  channel_label: string | null;
}

/**
 * Insert payload for {@link Storage.insertUsageEvent}. The store generates `id`
 * and `created_at`; `ts` defaults to now when omitted. Every other column maps
 * directly to {@link UsageEventRow}.
 */
export interface UsageEventInput {
  ts?: number;
  class: UsageEventClass;
  agentSessionId?: string | null;
  sessionType?: string | null;
  timelineKey?: string | null;
  triggerSenderId?: string | null;
  toolName?: string | null;
  modelId: string;
  /**
   * Logical model id (config block name; spec MODEL-FALLBACK §2.2). Defaults to
   * `modelId` when omitted — the common case where a consumer has no fallback /
   * virtual model, so block name == wire id.
   */
  logicalModelId?: string | null;
  /**
   * Requested virtual model the per-user selector chose (spec PER-USER-LIMITS §7),
   * distinct from `logicalModelId` (served) under active fallback. Omitted by every
   * non-per-user caller → stored null.
   */
  requestedModelId?: string | null;
  /**
   * Rendered shared-pool partition key (spec PER-USER-LIMITS §3.5). Omitted when the
   * event joins no shared pool → stored null. Legacy single-value form of
   * {@link budgetPartitions}; when both are given `budgetPartitions` wins.
   */
  budgetPartition?: string | null;
  /**
   * The FULL set of rendered shared-pool keys this event joins (spec
   * MULTI-SHARED-POOL §4). The first is denormalized on the `budget_partition` scalar
   * (fast-path, unchanged); every additional key spills to `usage_event_partitions`
   * (one child row per overflow pool). Empty / single-element ⇒ no child rows written
   * — per-user-only and single-pool events cost exactly as before. Deduped by the
   * store. Supersedes `budgetPartition` when present.
   */
  budgetPartitions?: string[];
  /**
   * Canonical parent space id of the triggering room (spec PER-USER-LIMITS §11),
   * resolved + frozen at admission. Omitted (no space rules / no parent) → null.
   */
  spaceId?: string | null;
  /** Model-prompt profile + text hash the serving member sent (ARCHITECTURE.md §8 "Model prompts"). */
  modelPrompt?: string | null;
  modelPromptHash?: string | null;
  /** Short hash of the frozen system prompt (spec REFUSAL-HANDLING §12.4). */
  systemPromptHash?: string | null;
  provider?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  images?: number | null;
  costUsd: number;
  ref?: string | null;
  /**
   * The usage is an estimate: a request aborted by the run's signal, whose stream
   * reported no output usage (ARCHITECTURE.md §8b "Aborted requests"). Stored as
   * `estimated = 1`; omitted/false → null.
   */
  estimated?: boolean;
}

/**
 * Selector for {@link Storage.sumUsageCost} — the own-scope filter of a single
 * budget rule (spec USAGE-COST-LIMITS §2/§6.1). `since`/`until` bound the window
 * (ms epoch, half-open `[since, until)`); the dimension arrays AND together, with
 * OR within each list; an omitted dimension is a wildcard.
 */
export interface UsageCostFilter {
  since: number;
  until?: number;
  classes?: string[];
  sessionTypes?: string[];
  tools?: string[];
  models?: string[];
  // Per-user limits seed/recompute dimensions (spec PER-USER-LIMITS §8.3). Same
  // AND-of-dimensions / OR-within-a-list semantics as the columns above.
  /** `trigger_sender_id IN (…)` — the per-user `{user_id}` counter seed. */
  triggerSenderIds?: string[];
  /** `budget_partition IN (…)` — a shared-pool meter seed (the rendered key). */
  partitionKeys?: string[];
  /** `room_id IN (…)` — room-scoped seed (derived bare room id, §16 Q2 choice). */
  roomIds?: string[];
  /** `space_id IN (…)` — space-scoped seed (canonical parent space id, §11). */
  spaceIds?: string[];
  /**
   * A per-user sub-cap's REQUESTED-model scope (spec §7): matches `requested_model_id`,
   * falling back to `logical_model_id` for pre-feature `class = 'agent_loop'` rows
   * whose requested id is null (so an opus-premium sub-cap still counts legacy
   * opus-premium agent-loop spend). Null-requested `class = 'tool'` rows are EXCLUDED
   * — tool spend never seeds a model-scoped sub-cap (issue #14). OR-within-list.
   *
   * AGENT-LOOP-ONLY scoping: the null-fallback clause hardcodes `class = 'agent_loop'`,
   * so this dimension must NOT be combined with a non-agent-loop `classes` filter
   * (e.g. `classes: ['tool']`) — the two would AND into the always-false
   * `class IN ('tool') AND class = 'agent_loop'`, silently under-counting (issue #9).
   * No caller sets both today; keep it that way.
   */
  requestedModelIds?: string[];
  /**
   * Agent/account-scoped rule seeding (spec MULTI-AGENT-SUPPORT §8): restrict to rows
   * whose `timeline_key` starts with one of the given `provider:accountKey` prefixes
   * (e.g. `["matrix:chen", "discord:bot"]`). Generates:
   *   `(timeline_key LIKE 'matrix:chen:%' OR timeline_key LIKE 'discord:bot:%')`
   * NULL `timeline_key` rows (embedding lane) return NULL for LIKE comparisons → excluded
   * automatically. Rows for accounts not in config have non-matching keys → excluded.
   */
  timelineKeyPrefixes?: string[];
}

/**
 * A distinct spend identity in the ledger — a `trigger_sender_id` and, when a rule
 * scopes by them, the `room_id` / `space_id` it spent under. {@link Storage.listUsageIdentities}
 * returns these for {@link UserLimitEngine}'s startup meter seeding (spec PER-USER-LIMITS §14).
 */
export interface UsageIdentity {
  senderId: string;
  roomId?: string;
  spaceId?: string;
}

/**
 * Extract the bare Matrix room id from a `timeline_key` (spec PER-USER-LIMITS §8.3)
 * for the denormalized `room_id` column. Delegates to the shared leaf derivation in
 * `./timeline-key.js` (the SAME regex the timeline layer's `roomIdFromTimelineKey`
 * uses) so room-scoped seeding cannot drift; normalizes `undefined` → `null` for the
 * SQLite column. The leaf lives under `src/storage/` so storage never imports the
 * timeline layer.
 */
function roomIdFromTimelineKey(timelineKey: string | undefined): string | null {
  return roomIdFromTimelineKeyOpt(timelineKey) ?? null;
}

/**
 * Per-session auxiliary tool-spend rollup (spec §8.3, §10.3), derived on read by
 * SUM/COUNT over `usage_events` (class='tool'; was `tool_invocations` before the
 * v25 ledger). A separate lane from the §8b session actuals — shown beside,
 * never blended into, the LLM-loop figures (§9).
 */
export interface SessionToolUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
}

/**
 * Captioning-pool usage aggregate (spec §10.2), derived by SUM/COUNT over
 * `media_assets`. `captionedCount` counts complete captions with recorded usage.
 */
export interface CaptioningUsageAggregate {
  captionedCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCost: number;
}

/**
 * Global cost overview across the three lanes (spec §10.4): the §8b agent-loop
 * cost, the auxiliary tool-call cost, and the captioning cost. Summed
 * independently; presented side-by-side, never as one blended headline (§9).
 */
export interface CostOverview {
  agentLoopCost: number;
  toolCost: number;
  captioningCost: number;
}

/** Spend + counts by class and by model over a window (spec USAGE-COST-LIMITS §7.1 cards). */
export interface UsageSummary {
  since: number;
  /** Server `now` (ms) the window was computed against — the average denominator's upper bound. */
  now: number;
  /**
   * Earliest event ts within `[since, now)`, or null when the window has no events.
   * The console divides spend by the *actual* elapsed range (`now - firstTs`), not the
   * nominal window width, so a 30d view a week into data averages over ~7d (§7.1 cards).
   */
  firstTs: number | null;
  total: number;
  byClass: Array<{ class: string; cost: number; events: number }>;
  byModel: Array<{ model: string; cost: number; events: number }>;
  /**
   * Per-timeline-key rollup, present only when requested (`includeByKey`). The
   * observability handler folds these into a per-agent breakdown (spec
   * CONSOLE-MULTI-AGENT §9) — agent membership is config, not schema, so the
   * storage layer only groups by the raw key. `key` is null for rows with no
   * timeline_key (background caption/embedding).
   */
  byKey?: Array<{ key: string | null; cost: number; events: number }>;
}

/**
 * Optional timeline-key scoping for the console's usage view queries (spec
 * CONSOLE-MULTI-AGENT §9): restrict rows to those whose `timeline_key` starts
 * with any of the given `provider:accountId` prefixes (an agent's account set).
 * Omitted or empty = no filter. Rows with a null `timeline_key` never match.
 */
export interface UsageViewScope {
  timelineKeyPrefixes?: readonly string[];
}

/** One (bucket, group) point of the stacked spend-over-time chart (§7.1). */
export interface UsageTimeseriesRow {
  bucket: number;
  grp: string;
  cost: number;
}

/** One row of the console's recent-sessions table (§7.1 table 5). */
export interface UsageSessionRow {
  sessionId: string;
  modelId: string | null;
  sessionType: string;
  timelineKey: string;
  /** Human room label (`Name (Space)`) from `room_metadata`, falling back to `timelineKey`. */
  channelLabel: string;
  triggerSender: string | null;
  status: string;
  completedAt: number | null;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  agentCost: number;
  toolCost: number;
  toolCalls: number;
}

/** One per-bucket spend point for a single leaderboard user (§7.1 leaderboard cards). */
export interface UsageLeaderboardSeriesPoint {
  bucket: number;
  cost: number;
}

/**
 * One leaderboard entry — the per-actor equivalent of the console's Total-spend card
 * (§7.1 leaderboard tab). `series` carries this actor's per-bucket totals (same
 * `bucketMs` as the page chart) so the card can reuse the sub-period averaging; it is
 * only populated for carded entries (top-N users + the system actors).
 *
 * Two kinds share this shape (`kind`):
 * - `'user'` — a real human, attributed by `trigger_sender_id`; carries a contiguous
 *   `rank` (1..N over humans). `senderId` is the matrix id.
 * - `'system'` — a non-human/self actor (Summarization, Diary, Proactive), attributed
 *   by `session_type`; carries a `comparisonRank` = where it would place if it were a
 *   user. `senderId` holds the actor label.
 */
export interface UsageLeaderboardUser {
  senderId: string;
  displayName: string | null;
  kind: "user" | "system";
  /** Contiguous 1..N rank among humans. Set for `kind:'user'`. */
  rank?: number;
  /** Where this actor would place if it were a user. Set for `kind:'system'`. */
  comparisonRank?: number;
  total: number;
  events: number;
  sessions: number;
  firstTs: number;
  lastTs: number;
  series: UsageLeaderboardSeriesPoint[];
}

/** Reference stats over the non-zero human users in the window (§7.1 leaderboard). */
export interface UsageLeaderboardUserStats {
  count: number;
  average: number;
  median: number;
}

/** Per-actor spend leaderboard over a window (§7.1 leaderboard tab). */
export interface UsageLeaderboard {
  /** Server `now` (ms) the window was computed against — each card's average denominator upper bound. */
  now: number;
  /** Bucket width (ms) of every actor's `series` — hourly for ≤24h windows, daily otherwise. */
  bucketMs: number;
  /**
   * Grand total over EVERY event in the window, including non-attributable
   * (null-sender) spend. The denominator for each actor's share-of-total, matching the
   * Total-spend card; per-actor shares therefore sum to ≤ 100%.
   */
  grandTotal: number;
  /** Average/median spend over the non-zero human users — the System & self reference cards. */
  userStats: UsageLeaderboardUserStats;
  /** Real humans, ranked contiguously 1..N by spend (zero-spend excluded). */
  users: UsageLeaderboardUser[];
  /** Non-human/self actors (Summarization, Diary, Proactive), each with a comparison rank. */
  systemActors: UsageLeaderboardUser[];
}

/**
 * One row per timeline for the observability console's room list (spec §8,
 * `GET /api/rooms`). Aggregated from `timeline_events` with correlated counts;
 * read-only. `display_name` is the cached human room label from `room_metadata`
 * (populated by RoomLabelCache), falling back to `timeline_key` when no label
 * has been resolved yet.
 */
export interface RoomSummaryRow {
  timeline_key: string;
  display_name: string;
  timeline_state: TimelineState;
  last_activity_at: number;
  event_count: number;
  session_count: number;
}

/**
 * One row of the workspace seed ledger (spec WORKSPACE-TEMPLATE-RECONCILIATION §6).
 * Tombstone: row present + local file absent. `origin` is 'seeded' (mechanism
 * created it), 'adopted' (pre-ledger file observed), or 'updated' (hash-gated
 * safe overwrite). `template_hash` is the SHA-256 hex of the last-seen template
 * content. Primary key (agent_name, rel_path).
 * Structurally identical to bootstrap/seed.ts SeedLedgerRow; kept separate so
 * seed.ts stays storage-free. app.ts wires them together without casts.
 */
export interface SeedLedgerRow {
  agent_name: string;
  rel_path: string;
  source: string;
  origin: "seeded" | "adopted" | "updated";
  template_hash: string;
  created_at: number;
  updated_at: number;
}

/**
 * Backing data for a summary in the console detail column (spec §12): the raw
 * timeline events it covers (level-1, via `summary_events`) and/or the child
 * summaries it condenses (level-2+, via `summary_parents`). Both are returned;
 * a given summary populates one or the other depending on its level.
 */
export interface SummaryLineage {
  events: CanonicalChatEvent[];
  children: Summary[];
}

// ── Pipeline monitor (ARCHITECTURE.md §11) ───────────────────────────────────
// A unified read model over the four background worker queues (enrichment,
// captioning, summarization, diary). Counts and item lists are derived from the
// DB (the single source of truth that survives restart); live in-flight state is
// read separately from the pool objects via `PipelineStats`.

/** The four background pipelines surfaced by the monitor. */
export type PipelineId = "enrichment" | "captioning" | "summarization" | "diary";

export const PIPELINE_IDS: readonly PipelineId[] = [
  "enrichment",
  "captioning",
  "summarization",
  "diary",
];

/**
 * Status-bucket counts for a pipeline's full history. Each pool's raw statuses are
 * normalized into these six buckets (e.g. `complete`→`done`; a `pending` row with
 * `attempts > 0` → `retrying`). Enrichment's `inactive` (never-queued) rows are
 * excluded entirely — the monitor only counts events that are/were in the queue.
 */
export interface PipelineCounts {
  pending: number;
  processing: number;
  retrying: number;
  done: number;
  failed: number;
  skipped: number;
  /**
   * Captioning-only: `pending` assets the pool would never claim under the current
   * config (the derived `deferred` status — see {@link CaptionEligibility}). Carved
   * out of `pending` so that count reflects real backlog. Always 0 for the other
   * pools (and for captioning when no eligibility is supplied to
   * {@link Storage.getPipelineCounts}).
   */
  deferred: number;
  /**
   * Diary-only: summary ranges excluded by operator channel-visibility config
   * (ARCHITECTURE.md §9h). Always 0 for the other pools. The `excluded` terminal
   * is distinct from `skipped` (zero-assistant-message ranges) so the console
   * pipelines monitor can answer "is my visibility config working?" separately
   * from "why did the bot skip this?" (zero participation).
   */
  excluded: number;
}

/**
 * Whether the captioning pool would *ever* claim a pending media asset under the
 * current config — mirrors the `claimPendingCaptions` join predicate. A pending
 * asset that is NOT eligible is surfaced by the monitor as the derived `deferred`
 * status: with neither `caption_all` nor `caption_assistant_messages` set, media on
 * non-trigger (and non-assistant) messages parks `pending` indefinitely, so the
 * monitor hides it by default rather than counting it as backlog. Supplied to the
 * pipeline read methods for the captioning pool only; absent ⇒ no `deferred`
 * partition (legacy behaviour: every `pending` asset counts as pending work).
 */
export interface CaptionEligibility {
  /** `caption_all`: caption media in every message ⇒ nothing is ever deferred. */
  captionAll: boolean;
  /** `caption_all || caption_assistant_messages`: also caption assistant-message media. */
  captionAssistant: boolean;
}

/**
 * SQL boolean (over the `te` alias) for "the captioning pool would claim this
 * asset's event". Inlines the two config booleans as literals — they are trusted
 * config, never user input, so the fragment carries no bind params and composes
 * into any WHERE/CASE. Mirrors the {@link Storage.claimPendingCaptions} predicate.
 */
function captionEligibleSql(e: CaptionEligibility, alias = "te"): string {
  if (e.captionAll) return "1"; // every event eligible — nothing deferred
  // `te.is_backfetch = 1` mirrors the claimPendingCaptions predicate (spec
  // MESSAGE-BACKFETCH §7.3): a promoted backfetched 'pending' row IS claimable, so
  // the monitor must count it as real pending, not derived-deferred.
  const clauses = [`${alias}.trigger_group_id is not null`, `${alias}.is_backfetch = 1`];
  if (e.captionAssistant) clauses.push(`${alias}.role = 'assistant'`);
  return `(${clauses.join(" or ")})`;
}

/** JS mirror of {@link captionEligibleSql} for the row projection. */
function captionEligibleRow(row: Record<string, unknown>, e: CaptionEligibility): boolean {
  if (e.captionAll) return true;
  if (row.trigger_group_id != null) return true;
  if (Number(row.is_backfetch ?? 0) === 1) return true;
  return e.captionAssistant && row.role === "assistant";
}

/**
 * Unified list projection of one queue item across the four heterogeneous pools
 * (event / media asset / job row / level-1 summary). The detail responses stay
 * pool-specific (see {@link PipelineItemDetail}); this is the common browsable
 * shape Col2 renders.
 */
export interface PipelineItem {
  pool: PipelineId;
  /** event id | media asset id | job id | summary id. */
  id: string;
  /** Raw pool status (pending/processing/complete/failed/skipped/done/...). */
  status: string;
  /** enrichment_retries | caption_attempts | jobs.attempts | diary_attempts. */
  attempts: number;
  maxRetries: number;
  /** No explicit "retrying" state exists: derived as status===pending && attempts>0. */
  retrying: boolean;
  /** timeline_key, or null when not resolvable. */
  room: string | null;
  createdAt: number;
  /**
   * Reverse-chron sort key surfaced to the client and used as the keyset cursor
   * value. = updated_at for enrichment/captioning/summarization; = latest_timestamp
   * (the covered range's end) for diary, which has no updated_at column.
   */
  updatedAt: number;
  /** Short input descriptor (sender+snippet / filename / job range / date+range). */
  inputSummary: string;
  /** Short output descriptor, or null when not yet produced. */
  outputSummary: string | null;
  /** Persisted error text where the pool stores one, else null. */
  error: string | null;
  /** agent_sessions.id for summarize/condense/diary (latest attempt); null otherwise. */
  sessionId: string | null;
}

/** One keyset-paginated page of {@link PipelineItem}s. */
export interface PipelineItemPage {
  items: PipelineItem[];
  /** Opaque cursor for the next page, or null when the last page was returned. */
  nextCursor: string | null;
}

/** Filters + keyset cursor for {@link Storage.listPipelineItems}. */
export interface PipelineItemQuery {
  status?: string | null;
  room?: string | null;
  cursor?: string | null;
  limit?: number;
}

/** Result of {@link Storage.retryPipelineItem} (Phase 5 manual retry). */
export type PipelineRetryOutcome =
  | { ok: true }
  | { ok: false; code: "not_found" }
  | { ok: false; code: "not_retryable"; itemStatus: string };

/**
 * Per-pool terminal states that are *safe* to manually reset to `pending`
 * (ARCHITECTURE.md §11 / spec §3.7). The deferred-unsafe states are everything
 * else terminal: summarization `complete` (the summary may already be consumed by
 * a higher-level condensation + a diary entry — a regenerate is a cascade delete,
 * not a status flip; note a best-effort *truncated* result is still a `complete`
 * job — `truncated` is a summaries-row status, not a job status) and diary `done`
 * (the memory file is append-only with no dedup, so a re-run would duplicate the
 * day-file entry). `processing` (in-flight) is never here — stop the linked
 * session instead.
 */
export const PIPELINE_SAFE_RETRY: Record<PipelineId, readonly string[]> = {
  enrichment: ["failed", "complete", "skipped"],
  captioning: ["failed", "complete", "skipped"],
  summarization: ["failed"],
  diary: ["failed", "skipped"],
};

/** Opaque reverse-chron keyset cursor: `(sortValue, id)` on `(updatedAt, id)`. */
interface PipelineCursor {
  s: number;
  id: string;
}

function encodePipelineCursor(cursor: PipelineCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodePipelineCursor(raw: string | null | undefined): PipelineCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as PipelineCursor).s === "number" &&
      typeof (parsed as PipelineCursor).id === "string"
    ) {
      return parsed as PipelineCursor;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Per-pool wiring for the unified counts/list read. `scope` is the base predicate
 * that defines "in this pipeline's queue" (e.g. captioning only tracks
 * image/video/audio; enrichment excludes never-queued `inactive` events). `sortCol`
 * /`idCol` drive both the reverse-chron order and the keyset cursor. `project` maps
 * a raw row to the unified {@link PipelineItem}; `done` lists the raw statuses that
 * normalize to the `done` bucket.
 */
interface PipelineListSpec {
  table: string;
  statusCol: string;
  attemptsCol: string;
  roomCol: string;
  sortCol: string;
  idCol: string;
  scope: string | null;
  done: string[];
  /**
   * Optional predicate for the DEFAULT (no status filter) view that supersedes
   * `scope` + the generic `status != 'skipped'` — written to match a pool's partial
   * "active" index verbatim so that primary view is an index walk, not a scan past
   * the skipped bulk. Set for enrichment (the large, skipped-dominated table); other
   * pools fall back to `scope` + `!= 'skipped'`.
   */
  defaultScope?: string;
  /** Full SELECT list + FROM (incl. any join + correlated session subquery). */
  selectFrom: string;
  /**
   * Maps a raw row to a {@link PipelineItem}. `eligibility` is supplied for the
   * captioning pool only, where it relabels an ineligible pending asset's status
   * to the derived `deferred` (consistent with the list/count filtering).
   */
  project: (
    row: Record<string, unknown>,
    defaultMaxRetries: number,
    eligibility?: CaptionEligibility,
  ) => PipelineItem;
}

/**
 * Per-pool wiring for the materialized counts ({@link PIPELINE_COUNTS_SCHEMA}):
 * `done` lists the raw statuses that normalize to the `done` bucket, and
 * `rebuildSelect` is the grouped scan that {@link rebuildPipelineCounts} feeds into
 * `pipeline_counts` at open — its scope/status/attempts columns mirror the trigger
 * definitions and {@link PIPELINE_LIST_SPECS} exactly. The captioning rebuild forces
 * idx_te_caption_eligibility via INDEXED BY so each parent-event probe is a
 * covering-index read rather than a fat heap row (SQLite forbids an alias after
 * INDEXED BY, so timeline_events is referenced unaliased).
 */
interface PipelineCountSpec {
  done: string[];
  /** `select <status>, <retrying>, <elig>, count(*) … group by …` feeding the rebuild. */
  rebuildSelect: string;
}

const PIPELINE_COUNT_SPECS: Record<PipelineId, PipelineCountSpec> = {
  enrichment: {
    done: ["complete"],
    rebuildSelect: `select 'enrichment', enrichment_status, enrichment_retries > 0, 0, count(*)
      from timeline_events where enrichment_status != 'inactive'
      group by enrichment_status, enrichment_retries > 0`,
  },
  captioning: {
    done: ["complete"],
    rebuildSelect: `select 'captioning', ma.caption_status, ma.caption_attempts > 0,
        ${captionEligBitsSql("timeline_events")}, count(*)
      from media_assets ma
      join timeline_events INDEXED BY idx_te_caption_eligibility on timeline_events.id = ma.event_id
      where ma.${captionTrackSql("")}
      group by ma.caption_status, ma.caption_attempts > 0, ${captionEligBitsSql("timeline_events")}`,
  },
  summarization: {
    done: ["complete"],
    rebuildSelect: `select 'summarization', status, attempts > 0, 0, count(*)
      from summarization_jobs group by status, attempts > 0`,
  },
  diary: {
    done: ["done"],
    rebuildSelect: `select 'diary', diary_status, diary_attempts > 0, 0, count(*)
      from summaries where diary_status is not null
      group by diary_status, diary_attempts > 0`,
  },
};

/** Collapse whitespace and clip to `max` chars for a list descriptor. */
function pipelineSnippet(text: string, max = 80): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}

/** ISO day (UTC) for a diary item's covered-range end, for the list descriptor. */
function pipelineDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

const PIPELINE_LIST_SPECS: Record<PipelineId, PipelineListSpec> = {
  enrichment: {
    table: "timeline_events",
    statusCol: "enrichment_status",
    attemptsCol: "enrichment_retries",
    roomCol: "timeline_key",
    sortCol: "updated_at",
    idCol: "id",
    // Exclude never-queued events (assistant turns / nothing enrichable): the
    // monitor only shows events that are/were actually in the enrichment queue.
    scope: "enrichment_status != 'inactive'",
    // Default view also hides `skipped` (every plain message); the merged predicate
    // matches idx_timeline_events_active_updated so it stays an index walk.
    defaultScope: "enrichment_status not in ('inactive', 'skipped')",
    done: ["complete"],
    selectFrom: `select id, enrichment_status as status, enrichment_retries as attempts,
        timeline_key as room, created_at, updated_at,
        sender_display_name, sender_id, body
      from timeline_events`,
    project: (row, maxRetries) => {
      const status = String(row.status);
      const attempts = Number(row.attempts ?? 0);
      const sender =
        (row.sender_display_name as string | null) ?? (row.sender_id as string | null) ?? "unknown";
      const createdAt = Number(row.created_at ?? 0);
      return {
        pool: "enrichment",
        id: String(row.id),
        status,
        attempts,
        maxRetries,
        retrying: status === "pending" && attempts > 0,
        room: (row.room as string | null) ?? null,
        createdAt,
        updatedAt: Number(row.updated_at ?? createdAt),
        inputSummary: `${sender}: ${pipelineSnippet(String(row.body ?? ""))}`,
        // Enrichment does not persist an error string on the row (no column); the
        // produced rows live in the detail response. Output stays in detail.
        outputSummary: null,
        error: null,
        sessionId: null,
      };
    },
  },
  captioning: {
    table: "media_assets",
    statusCol: "ma.caption_status",
    attemptsCol: "ma.caption_attempts",
    roomCol: "te.timeline_key",
    sortCol: "ma.updated_at",
    idCol: "ma.id",
    // The captioning track is image/video/audio assets only (what the pool claims).
    // The unary `+` stops the planner from driving the query off the (media_type,…)
    // count index — three range scans over every tracked asset plus a temp-btree
    // sort — so the default view walks idx_media_assets_updated in order and stops
    // at the page limit, and the status chips keep their (status, updated_at, id)
    // index (ARCHITECTURE.md §11).
    scope: `+${captionTrackSql("ma.")}`,
    done: ["complete"],
    selectFrom: `select ma.id as id, ma.caption_status as status, ma.caption_attempts as attempts,
        te.timeline_key as room, ma.created_at as created_at, ma.updated_at as updated_at,
        ma.original_filename as original_filename, ma.media_type as media_type,
        ma.caption as caption, ma.caption_error as caption_error,
        te.trigger_group_id as trigger_group_id, te.role as role, te.is_backfetch as is_backfetch
      from media_assets ma
      join timeline_events te on te.id = ma.event_id`,
    project: (row, maxRetries, eligibility) => {
      const attempts = Number(row.attempts ?? 0);
      // Derived `deferred`: a fresh pending asset the pool would never claim under
      // the current config (mirrors the list/count filter), surfaced as its own
      // status so the monitor can hide it by default yet badge it distinctly.
      const status =
        eligibility && row.status === "pending" && attempts === 0 && !captionEligibleRow(row, eligibility)
          ? "deferred"
          : String(row.status);
      const createdAt = Number(row.created_at ?? 0);
      const caption = (row.caption as string | null) ?? null;
      return {
        pool: "captioning",
        id: String(row.id),
        status,
        attempts,
        maxRetries,
        retrying: status === "pending" && attempts > 0,
        room: (row.room as string | null) ?? null,
        createdAt,
        updatedAt: Number(row.updated_at ?? createdAt),
        inputSummary: `${(row.original_filename as string | null) ?? "(file)"} · ${row.media_type}`,
        outputSummary: caption ? pipelineSnippet(caption, 100) : null,
        error: (row.caption_error as string | null) ?? null,
        sessionId: null,
      };
    },
  },
  summarization: {
    table: "summarization_jobs",
    statusCol: "status",
    attemptsCol: "attempts",
    roomCol: "timeline_key",
    sortCol: "updated_at",
    idCol: "id",
    scope: null,
    done: ["complete"],
    selectFrom: `select id, status, attempts, max_retries, timeline_key as room,
        created_at, updated_at, level, input_token_count, target_token_count,
        best_effort_draft, error, result_summary_id,
        (select sm.token_count from summaries sm
           where sm.id = summarization_jobs.result_summary_id) as result_token_count,
        (select s.id from agent_sessions s
           where s.trigger_event_id = 'summarize:' || summarization_jobs.id
           order by s.created_at desc limit 1) as session_id
      from summarization_jobs`,
    project: (row, defaultMaxRetries) => {
      const status = String(row.status);
      const attempts = Number(row.attempts ?? 0);
      const createdAt = Number(row.created_at ?? 0);
      const resultSummaryId = (row.result_summary_id as string | null) ?? null;
      const bestEffort = (row.best_effort_draft as string | null) ?? null;
      const resultTokenCount = (row.result_token_count as number | null) ?? null;
      // "to" side: actual produced size once available, shown as actual/target
      // so target-vs-actual drift is visible; falls back to the target budget
      // alone while the job is still pending/running.
      const toLabel =
        resultTokenCount != null
          ? `${resultTokenCount}/${row.target_token_count}`
          : `${row.target_token_count}`;
      return {
        pool: "summarization",
        id: String(row.id),
        status,
        attempts,
        maxRetries: Number(row.max_retries ?? defaultMaxRetries),
        retrying: status === "pending" && attempts > 0,
        room: (row.room as string | null) ?? null,
        createdAt,
        updatedAt: Number(row.updated_at ?? createdAt),
        inputSummary: `L${row.level} · ${row.input_token_count ?? "?"}→${toLabel} tok`,
        outputSummary: resultSummaryId
          ? `→ ${resultSummaryId}`
          : bestEffort
            ? "best-effort draft"
            : null,
        error: (row.error as string | null) ?? null,
        sessionId: (row.session_id as string | null) ?? null,
      };
    },
  },
  diary: {
    table: "summaries",
    statusCol: "diary_status",
    attemptsCol: "diary_attempts",
    roomCol: "timeline_key",
    sortCol: "latest_timestamp",
    idCol: "id",
    // Only the diary-bearing level-1 summaries (level 2+ have NULL diary_status).
    scope: "diary_status is not null",
    done: ["done"],
    selectFrom: `select id, diary_status as status, diary_attempts as attempts,
        timeline_key as room, created_at, latest_timestamp, earliest_timestamp, event_count,
        (select s.id from agent_sessions s
           where s.trigger_event_id = 'diary:' || summaries.id
           order by s.created_at desc limit 1) as session_id
      from summaries`,
    project: (row, defaultMaxRetries) => {
      const status = String(row.status);
      const attempts = Number(row.attempts ?? 0);
      const latestTs = Number(row.latest_timestamp ?? 0);
      return {
        pool: "diary",
        id: String(row.id),
        status,
        attempts,
        maxRetries: defaultMaxRetries,
        retrying: status === "pending" && attempts > 0,
        room: (row.room as string | null) ?? null,
        createdAt: Number(row.created_at ?? 0),
        // summaries has no updated_at; the diary item's recency is its range end.
        updatedAt: latestTs,
        inputSummary: `${pipelineDay(latestTs)} · ${row.event_count} msgs`,
        outputSummary:
          status === "done" ? "entry written" : status === "skipped" ? "no participation" : null,
        // Diary stores no error text on the summary row; the session carries it.
        error: null,
        sessionId: (row.session_id as string | null) ?? null,
      };
    },
  },
};

/**
 * Message-type predicate for the `chat_index` activity queries (§9e) — the same dimensions
 * `search_messages` filters on (`is_reply`/`has_attachment`/`has_link`/`attachment_types`),
 * so `user_activity` can count e.g. only text posts, only images, only attachments. Returns
 * bare-column SQL clauses (no table alias) plus the bound params, AND-combined by the caller.
 * Param names are `@f…`-prefixed to avoid colliding with the queries' room/time/sender binds.
 */
export interface ChatTypeFilter {
  isReply?: boolean;
  hasAttachment?: boolean;
  hasLink?: boolean;
  /** csv tokens from {image,video,audio,file}; OR-matched, and implies has_attachment=1. */
  attachmentTypes?: string[];
}

/**
 * Escape all SQLite LIKE special characters (`\`, `%`, `_`) in `s` so the
 * result is safe to use as a literal prefix in a `LIKE ? ESCAPE '\\'` clause.
 * Must be paired with `ESCAPE '\\'` on the LIKE term; without it the backslash
 * escapes are just literal backslashes and the wildcard meaning is unchanged.
 */
function escapeLikePattern(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function chatTypeFilterClauses(filter: ChatTypeFilter | undefined, params: Record<string, unknown>): string[] {
  const clauses: string[] = [];
  if (!filter) return clauses;
  if (filter.isReply !== undefined) {
    clauses.push("is_reply = @fIsReply");
    params.fIsReply = filter.isReply ? 1 : 0;
  }
  if (filter.hasAttachment !== undefined) {
    clauses.push("has_attachment = @fHasAttachment");
    params.fHasAttachment = filter.hasAttachment ? 1 : 0;
  }
  if (filter.hasLink !== undefined) {
    clauses.push("has_link = @fHasLink");
    params.fHasLink = filter.hasLink ? 1 : 0;
  }
  if (filter.attachmentTypes && filter.attachmentTypes.length > 0) {
    // attachment_types is a csv of the fixed tokens image/video/audio/file — none is a
    // substring of another, so a LIKE per requested type is unambiguous (mirrors searchChat).
    const ors = filter.attachmentTypes.map((t, i) => {
      params[`fAt${i}`] = `%${t}%`;
      return `attachment_types like @fAt${i}`;
    });
    clauses.push(`has_attachment = 1 and (${ors.join(" or ")})`);
  }
  return clauses;
}

export class Storage {
  readonly db: Database.Database;
  private readonly queue: Array<WriteJob<any>> = [];
  private draining = false;
  private closed = false;
  private readonly logger?: Logger;

  private constructor(db: Database.Database, logger?: Logger) {
    this.db = db;
    this.logger = logger;
  }

  static async open(options: StorageOptions): Promise<Storage> {
    await mkdir(path.dirname(options.databasePath), { recursive: true });
    const db = new Database(options.databasePath);
    const storage = new Storage(db, options.logger);
    await storage.write((writer) => {
      writer.pragma("journal_mode = WAL");
      writer.pragma("foreign_keys = ON");
      // Wait up to 5s on a locked database rather than failing immediately with
      // SQLITE_BUSY. The single-writer queue avoids self-contention, but external
      // readers (the observability console reads the DB directly) and the WAL
      // checkpoint can still briefly hold a lock; without busy_timeout a transient
      // lock would surface as a swallowed fire-and-forget write failure.
      writer.pragma("busy_timeout = 5000");
      // Page cache + mmap (ARCHITECTURE.md §11 "Storage read performance"). SQLite's
      // default page cache is ~2 MiB, so on a multi-GB database even an index-only
      // probe re-reads its pages through pread() on every call; a larger cache keeps
      // the hot index pages resident. `cache_size` takes -KiB. mmap (default off,
      // operator opt-in) maps the file's leading `mmap_size` bytes so reads served
      // from the OS page cache bypass the syscall entirely.
      writer.pragma(`cache_size = -${Math.max(1, Math.round((options.cacheSizeMb ?? 64) * 1024))}`);
      if ((options.mmapSizeMb ?? 0) > 0) {
        writer.pragma(`mmap_size = ${Math.round(options.mmapSizeMb! * 1024 * 1024)}`);
      }
      // Distinguish a brand-new database from an existing one BEFORE applying
      // SCHEMA (which uses `if not exists` and so leaves no trace of which case we
      // are in). A fresh DB has no user tables yet; SCHEMA then builds the full
      // latest shape and runMigrations only stamps the version — migration steps
      // run only for an existing DB stamped below LATEST.
      const isFreshDatabase =
        (
          writer
            .prepare(
              `select count(*) as n from sqlite_master where type = 'table' and name = 'timeline_events'`,
            )
            .get() as { n: number }
        ).n === 0;
      if (isFreshDatabase) {
        // Fresh build must be all-or-nothing (issue #7): wrap the full-schema
        // build AND the version stamp in one transaction so a crash mid-build
        // cannot leave a partial set of tables that the next open()'s
        // `timeline_events`-presence probe would misclassify as fresh.
        // runMigrations(fresh) here only stamps user_version and opens NO inner
        // transaction, so there is no nested BEGIN. The existing-DB path keeps its
        // own transaction inside runMigrations (better-sqlite3 forbids nested
        // transactions), so it must NOT be wrapped here.
        writer.transaction(() => {
          writer.exec(SCHEMA);
          runMigrations(writer, true);
        })();
      } else {
        // Existing DB: run runMigrations FIRST (applies any pending MIGRATIONS
        // steps; throws if the DB is stamped above LATEST), then SCHEMA. SCHEMA's
        // `create table/index if not exists` reconciles the existing DB to the
        // genesis shape, creating any object it lacks; it is idempotent on a DB
        // already at the latest shape. The order is retained so any future
        // stepwise migration would land before SCHEMA's latest-shape DDL.
        runMigrations(writer, false, storage.logger);
        writer.exec(SCHEMA);
      }
      // Seed/heal the materialized pipeline counts from the base tables (one grouped
      // index-only scan per pool; the triggers keep them exact from here on).
      rebuildPipelineCounts(writer);
      rebuildTimelineCounts(writer);
    });
    return storage;
  }

  write<T>(run: (db: Database.Database) => T): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Storage is closed"));
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ run, resolve, reject });
      this.drainQueue();
    });
  }

  read<T>(run: (db: Database.Database) => T): T {
    if (this.closed) throw new Error("Storage is closed");
    return run(this.db);
  }

  readAndWrite<T>(run: (db: Database.Database) => T): Promise<T> {
    return this.write((db) => db.transaction(() => run(db))());
  }

  appendTimelineEvent(event: CanonicalChatEvent, enrichmentStatus?: string): Promise<void> {
    return this.write((db) => {
      const now = Date.now();
      db.prepare(
        `insert into timeline_events (
          id, external_id, timeline_key, provider, role, sender_id,
          sender_display_name, body, timestamp, received_at, agent_session_id,
          agent_session_generation, event_json, enrichment_status,
          sender_is_bot, sender_is_webhook, created_at, updated_at
        ) values (
          @id, @externalId, @timelineKey, @provider, @role, @senderId,
          @senderDisplayName, @body, @timestamp, @receivedAt, @agentSessionId,
          @agentSessionGeneration, @eventJson, @enrichmentStatus,
          @senderIsBot, @senderIsWebhook, @createdAt, @updatedAt
        )
        on conflict(id) do update set
          external_id = excluded.external_id,
          timeline_key = excluded.timeline_key,
          provider = excluded.provider,
          role = excluded.role,
          sender_id = excluded.sender_id,
          sender_display_name = excluded.sender_display_name,
          body = excluded.body,
          timestamp = excluded.timestamp,
          received_at = excluded.received_at,
          agent_session_id = excluded.agent_session_id,
          agent_session_generation = excluded.agent_session_generation,
          event_json = excluded.event_json,
          enrichment_status = excluded.enrichment_status,
          sender_is_bot = excluded.sender_is_bot,
          sender_is_webhook = excluded.sender_is_webhook,
          created_at = timeline_events.created_at,
          updated_at = excluded.updated_at`,
      ).run({
        id: event.id,
        externalId: event.externalId ?? null,
        timelineKey: event.timelineKey,
        provider: event.provider,
        role: event.role,
        senderId: event.sender.id,
        senderDisplayName: event.sender.displayName ?? null,
        body: event.body,
        timestamp: event.timestamp,
        receivedAt: event.receivedAt,
        agentSessionId: event.agentSessionId ?? null,
        agentSessionGeneration: event.agentSessionGeneration ?? null,
        eventJson: JSON.stringify(event),
        enrichmentStatus: enrichmentStatus ?? "pending",
        senderIsBot: event.sender.isBot != null ? (event.sender.isBot ? 1 : 0) : null,
        senderIsWebhook: event.sender.isWebhook != null ? (event.sender.isWebhook ? 1 : 0) : null,
        createdAt: now,
        updatedAt: now,
      });
      this.insertIngestLinkPreviews(db, event);
    });
  }

  /**
   * Persist the link previews a provider resolved at ingest time
   * (`event.linkPreviews`, e.g. embeds delivered inside a Discord MESSAGE_CREATE
   * payload) as `link_previews` rows, in the SAME write job as the event row.
   *
   * Runs inside the caller's write/transaction (`db` is the single-writer
   * handle): the rows carry a `link_previews.event_id → timeline_events(id)` FK,
   * so they must never be enqueued as a separate write that could land ahead of
   * the event insert. Any path that persists an inbound event — live ingest on an
   * active timeline (where the pipeline yields to the activation gate before it
   * enqueues the insert), the inactive/held store, trigger-hold flush, backfetch
   * — therefore gets the previews for free and in order. Idempotent
   * (`insert or replace` keyed on `{eventId}:embed:{i}`); a no-op for events
   * without ingest previews (Matrix/IRC, where previews come from enrichment).
   */
  insertIngestLinkPreviews(db: Database.Database, event: CanonicalChatEvent): void {
    const previews = event.linkPreviews;
    if (!previews || previews.length === 0) return;
    const now = Date.now();
    const stmt = db.prepare(
      `insert or replace into link_previews (
        id, event_id, context, url, title, description, site_name,
        source_kind, preview_index, fetched_at, fetch_status, error,
        payload_json, created_at
      ) values (
        @id, @eventId, 'message', @url, @title, @description, null,
        @sourceKind, @previewIndex, @fetchedAt, 'complete', null,
        null, @createdAt
      )`,
    );
    for (let i = 0; i < previews.length; i++) {
      const preview = previews[i]!;
      stmt.run({
        id: `${event.id}:embed:${i}`,
        eventId: event.id,
        url: preview.url,
        title: preview.title ?? null,
        description: preview.description ?? null,
        sourceKind: preview.sourceKind ?? null,
        previewIndex: i,
        fetchedAt: preview.fetchedAt ?? now,
        createdAt: now,
      });
    }
  }

  /**
   * Count bot-authored messages in a timeline since the most recent human message
   * (spec MULTI-AGENT-SUPPORT §9 — "capped" mode chain counter).
   *
   * "Bot-authored" = role='assistant' (self) OR sender_id in siblingUserIds OR
   *   (sender_is_bot=1 AND sender_is_webhook IS NOT 1) — i.e. a genuine Discord bot,
   *   not a webhook.  Webhook-authored messages count as human (always reset the window).
   *
   * Scans timeline_events for the given key, newest-first, up to `scanLimit` rows.
   * Returns the number of consecutive bot-authored messages at the tail of the channel.
   * Stops as soon as a human message is encountered (the window resets).
   *
   * The query is bounded: `scanLimit` = max_bot_chain + 1 (the overshoot tolerance
   * means one extra bot message is allowed to land; the limit bounds the scan).
   * Uses the existing idx_timeline_events_timeline_time index (key, timestamp DESC).
   * This method is SYNCHRONOUS (uses `read()` / the SQLite sync API) so it may be
   * called in the no-await critical section before triggerCoordinator.accept.
   */
  countBotChainLength(
    timelineKey: string,
    siblingUserIds: ReadonlySet<string>,
    scanLimit: number,
  ): number {
    type ChainRow = { role: string; sender_id: string; sender_is_bot: number | null; sender_is_webhook: number | null };
    const rows = this.read((db) =>
      db
        .prepare(
          `select role, sender_id, sender_is_bot, sender_is_webhook
           from timeline_events
           where timeline_key = ?
           order by timestamp desc, received_at desc, id desc
           limit ?`,
        )
        .all(timelineKey, scanLimit) as ChainRow[],
    );
    let count = 0;
    for (const row of rows) {
      const isBotRow =
        row.role === "assistant" ||
        siblingUserIds.has(row.sender_id) ||
        (row.sender_is_bot === 1 && row.sender_is_webhook !== 1);
      if (!isBotRow) break; // human message — window resets here
      count++;
    }
    return count;
  }

  getTimelineEvents(timelineKey: string, limit = 200): CanonicalChatEvent[] {
    const rows = this.read((db) =>
      db
        .prepare(
          `select event_json
           from (
             select event_json, timestamp, received_at, id
             from timeline_events
             where timeline_key = ?
             order by timestamp desc, received_at desc, id desc
             limit ?
           )
           order by timestamp asc, received_at asc, id asc`,
        )
        .all(timelineKey, limit) as Array<{ event_json: string }>,
    );
    return rows.map((row) => JSON.parse(row.event_json) as CanonicalChatEvent);
  }

  getTimelineEventsForContext(
    timelineKey: string,
    retainedStartEventId: string | null | undefined,
    limit = 1000,
  ): CanonicalChatEvent[] {
    if (!retainedStartEventId) return this.getTimelineEvents(timelineKey, limit);

    const cursor = this.read((db) =>
      db
        .prepare(
          `select timestamp, received_at, id
           from timeline_events
           where timeline_key = ? and id = ?`,
        )
        .get(timelineKey, retainedStartEventId) as
        | { timestamp: number; received_at: number; id: string }
        | undefined,
    );
    if (!cursor) return this.getTimelineEvents(timelineKey, limit);

    const rows = this.read((db) =>
      db
        .prepare(
          `select event_json
           from timeline_events
           where timeline_key = @timelineKey
             and timestamp >= @timestamp
             and (
               timestamp > @timestamp
               or (timestamp = @timestamp and received_at > @receivedAt)
               or (timestamp = @timestamp and received_at = @receivedAt and id >= @id)
             )
           order by timestamp asc, received_at asc, id asc
           limit @limit`,
        )
        .all({
          timelineKey,
          timestamp: cursor.timestamp,
          receivedAt: cursor.received_at,
          id: cursor.id,
          limit,
        }) as Array<{ event_json: string }>,
    );
    return rows.map((row) => JSON.parse(row.event_json) as CanonicalChatEvent);
  }

  /**
   * When the stored message was last edited (`last_edit_timestamp`, the edit's
   * origin time): null when never edited, undefined when the row is absent. The
   * console marks an edited message with it (the body is already the edited one).
   */
  getTimelineEventLastEdit(id: string): number | null | undefined {
    const row = this.read((db) =>
      db.prepare(`select last_edit_timestamp from timeline_events where id = ?`).get(id) as
        | { last_edit_timestamp: number | null }
        | undefined,
    );
    return row ? row.last_edit_timestamp : undefined;
  }

  getTimelineEventById(id: string): CanonicalChatEvent | undefined {
    const row = this.read((db) =>
      db
        .prepare(`select event_json from timeline_events where id = ?`)
        .get(id) as { event_json: string } | undefined,
    );
    return row ? (JSON.parse(row.event_json) as CanonicalChatEvent) : undefined;
  }

  /**
   * Whether a stored event entered via message-only backfetch (spec
   * MESSAGE-BACKFETCH §5). Read by the enrichment worker to choose the `deferred`
   * caption state (§7.3). False for any missing row.
   */
  isBackfetchEvent(id: string): boolean {
    const row = this.read((db) =>
      db.prepare(`select is_backfetch from timeline_events where id = ?`).get(id) as
        | { is_backfetch: number }
        | undefined,
    );
    return (row?.is_backfetch ?? 0) === 1;
  }

  /**
   * Read the three eligibility fields used by the YouTube enrichment partition
   * (spec YOUTUBE-VIDEO-UNDERSTANDING.md §5, ARCHITECTURE.md §7e) to determine
   * whether an event qualifies for YouTube T1 enrichment.
   *
   * These mirror the `captionEligibleSql` predicate:
   *   trigger_group_id IS NOT NULL  ← in a trigger group
   *   is_backfetch = 1              ← promoted backfetch
   *   role = 'assistant'            ← assistant message (gated on captionAssistant)
   *
   * A fresh DB read is used (not the in-memory event object) because
   * `setTriggerGroup` may be called AFTER the enrichment worker initially
   * loaded the event, and we want the most current value.
   *
   * Returns null when the event row is absent.
   */
  getEventCaptionEligibilityFields(id: string): {
    triggerGroupId: string | null;
    isBackfetch: boolean;
    role: string;
  } | null {
    const row = this.read((db) =>
      db
        .prepare(`select trigger_group_id, is_backfetch, role from timeline_events where id = ?`)
        .get(id) as
        | { trigger_group_id: string | null; is_backfetch: number; role: string }
        | undefined,
    );
    if (!row) return null;
    return {
      triggerGroupId: row.trigger_group_id ?? null,
      isBackfetch: (row.is_backfetch ?? 0) === 1,
      role: row.role ?? "user",
    };
  }

  /**
   * Count of backfetched events still awaiting/under enrichment (spec
   * MESSAGE-BACKFETCH §6.4 drain-aware pacing): `is_backfetch=1` with
   * enrichment_status in pending/processing. The coordinator pauses paging while
   * this exceeds the configured backlog so a single job can't flood the pool.
   */
  countPendingBackfetchEnrichment(): number {
    const row = this.read((db) =>
      db
        .prepare(
          `select count(*) as c from timeline_events
           where is_backfetch = 1 and enrichment_status in ('pending', 'processing')`,
        )
        .get() as { c: number },
    );
    return row.c;
  }

  /** Current enrichment_status of a stored event, or undefined if absent. */
  getEnrichmentStatus(id: string): string | undefined {
    const row = this.read((db) =>
      db
        .prepare(`select enrichment_status from timeline_events where id = ?`)
        .get(id) as { enrichment_status: string } | undefined,
    );
    return row?.enrichment_status;
  }

  getTimelineCompactionState(timelineKey: string): TimelineCompactionState | undefined {
    const row = this.read((db) =>
      db
        .prepare(`select state_json from timeline_compaction_state where timeline_key = ?`)
        .get(timelineKey) as { state_json: string } | undefined,
    );
    return row ? (JSON.parse(row.state_json) as TimelineCompactionState) : undefined;
  }

  saveTimelineCompactionState(state: TimelineCompactionState): Promise<void> {
    return this.write((db) => {
      // The on-conflict path deliberately omits `timeline_state` from the SET
      // list, so a summarization-pipeline save never clobbers the lifecycle
      // state owned by `setTimelineState`/activation. Symmetric to the note on
      // `setTimelineState` (which conversely leaves `state_json`/the compaction
      // cursors untouched): the two writers update disjoint columns of the same
      // row and never regress each other.
      //
      // The bare insert branch (no existing row) deliberately omits
      // `timeline_state` too, falling back to the column default `'inactive'`.
      // That default is only correct because the sole caller — the summarization
      // pipeline — runs exclusively for already-active timelines, which always
      // already have a row written by `setTimelineState('active')` during
      // activation. So this call always hits the UPDATE path; the insert branch
      // is effectively unreachable today. A FUTURE caller that wrote compaction
      // state before activation would insert with `timeline_state='inactive'`
      // while carrying real cursors, and `pruneInactiveTimelineEvents` would
      // treat the timeline as prunable — so such a caller must seed the
      // lifecycle state explicitly rather than rely on this insert.
      db.prepare(
        `insert into timeline_compaction_state (
          timeline_key, compact_start_event_id, rich_start_event_id, state_json, updated_at
        ) values (
          @timelineKey, @compactStartEventId, @richStartEventId, @stateJson, @updatedAt
        )
        on conflict(timeline_key) do update set
          compact_start_event_id = excluded.compact_start_event_id,
          rich_start_event_id = excluded.rich_start_event_id,
          state_json = excluded.state_json,
          updated_at = excluded.updated_at`,
      ).run({
        timelineKey: state.timelineKey,
        compactStartEventId: state.compactStartEventId,
        richStartEventId: state.richStartEventId,
        stateJson: JSON.stringify(state),
        updatedAt: state.updatedAt,
      });
    });
  }

  /**
   * The context floor event id for a timeline (spec MESSAGE-BACKFETCH §4), or
   * undefined when none is set (the normal state — no backfetch has run). The
   * floor is the oldest event the first-class pipeline may consider; everything
   * strictly below it is the search-only backfetched region.
   */
  getContextFloorEventId(timelineKey: string): string | undefined {
    const row = this.read((db) =>
      db
        .prepare(`select context_floor_event_id from timeline_compaction_state where timeline_key = ?`)
        .get(timelineKey) as { context_floor_event_id: string | null } | undefined,
    );
    return row?.context_floor_event_id ?? undefined;
  }

  /**
   * The context floor resolved to a `(timestamp, received_at, id)` cursor, for the
   * lower-bound clamp in context/summarization queries (§4.4/§4.5). Returns
   * undefined when no floor is set OR the floor event has since been pruned — in
   * both cases callers apply no clamp (a pruned floor can only mean its whole
   * first-class neighbourhood is gone, never that below-floor rows should surface).
   */
  getContextFloorCursor(timelineKey: string): TimelineCursor | undefined {
    const floorId = this.getContextFloorEventId(timelineKey);
    if (!floorId) return undefined;
    return this.getEventCursor(timelineKey, floorId);
  }

  /**
   * Pin the context floor to `eventId` IFF it is currently unset (spec §4.3 —
   * "set once, never moved"). Creates the `timeline_compaction_state` row when
   * absent (a backfetch may target a timeline that has never been activated),
   * seeding the minimal `state_json` + the default `'inactive'` lifecycle exactly
   * like `setTimelineState` so the row is well-formed for every other reader.
   * Returns whether this call set it and the resulting floor id (the freshly-set
   * one, or the pre-existing floor when a prior job/run already pinned it).
   */
  setContextFloorIfUnset(timelineKey: string, eventId: string): Promise<{ set: boolean; floorEventId: string }> {
    return this.write((db) => {
      const now = Date.now();
      const existing = db
        .prepare(`select context_floor_event_id from timeline_compaction_state where timeline_key = ?`)
        .get(timelineKey) as { context_floor_event_id: string | null } | undefined;
      if (existing === undefined) {
        const seedState: TimelineCompactionState = {
          schemaVersion: 1,
          timelineKey,
          compactStartEventId: null,
          richStartEventId: null,
          updatedAt: now,
        };
        db.prepare(
          `insert into timeline_compaction_state (
            timeline_key, compact_start_event_id, rich_start_event_id, state_json,
            context_floor_event_id, updated_at
          ) values (@timelineKey, null, null, @stateJson, @floor, @updatedAt)`,
        ).run({ timelineKey, stateJson: JSON.stringify(seedState), floor: eventId, updatedAt: now });
        return { set: true, floorEventId: eventId };
      }
      if (existing.context_floor_event_id != null) {
        return { set: false, floorEventId: existing.context_floor_event_id };
      }
      db.prepare(
        `update timeline_compaction_state set context_floor_event_id = ?, updated_at = ? where timeline_key = ?`,
      ).run(eventId, now, timelineKey);
      return { set: true, floorEventId: eventId };
    });
  }

  /**
   * Current lifecycle state of a timeline. A missing `timeline_compaction_state`
   * row means the channel has never been triggered, i.e. `'inactive'` (§2).
   */
  getTimelineState(timelineKey: string): TimelineState {
    const row = this.read((db) =>
      db
        .prepare(`select timeline_state from timeline_compaction_state where timeline_key = ?`)
        .get(timelineKey) as { timeline_state: TimelineState } | undefined,
    );
    return row?.timeline_state ?? "inactive";
  }

  /**
   * Every timeline that has been activated (has a `timeline_compaction_state`
   * row in state `'active'`). Drives the eager summarization indexer's startup
   * sweep (`SummarizationIndexer.reconcileAll`) — inactive/never-triggered
   * timelines have no sessions and need no summaries.
   */
  listActiveTimelineKeys(): string[] {
    const rows = this.read((db) =>
      db
        .prepare(
          `select timeline_key from timeline_compaction_state
           where timeline_state = 'active'
           order by timeline_key`,
        )
        .all() as Array<{ timeline_key: string }>,
    );
    return rows.map((row) => row.timeline_key);
  }

  /**
   * The committed high-water mark across a set of timeline keys — the single
   * newest event by the canonical `(timestamp, received_at, id)` ordering used
   * everywhere reads sort. Returns the event's `timestamp`, full canonical `id`,
   * and its provider `externalId` (the gap-backfetch floor; ARCHITECTURE.md §7c
   * §5.1 — the external id is what identifies the floor when it is a bot-sent
   * message stored under an `assistant:…` canonical id, which a re-fetched
   * `matrix:…` candidate id can never match), or `undefined` when none of the
   * keys hold any event. Pass the explicit list of a room's keys (room/DM +
   * thread) so the floor is the max across all its timelines.
   */
  getHighWaterMark(
    timelineKeys: string[],
  ): { timestamp: number; id: string; externalId?: string } | undefined {
    if (timelineKeys.length === 0) return undefined;
    const placeholders = timelineKeys.map(() => "?").join(",");
    const row = this.read((db) =>
      db
        .prepare(
          `select id, timestamp, external_id from timeline_events
           where timeline_key in (${placeholders})
           order by timestamp desc, received_at desc, id desc
           limit 1`,
        )
        .get(...timelineKeys) as
        | { id: string; timestamp: number; external_id: string | null }
        | undefined,
    );
    return row
      ? { timestamp: row.timestamp, id: row.id, externalId: row.external_id ?? undefined }
      : undefined;
  }

  /**
   * The oldest event id currently held for a timeline key by the canonical
   * `(timestamp, received_at, id)` ordering, or undefined when the key holds no
   * events. Used to pin the context floor before the first below-floor backfetch
   * insert (spec MESSAGE-BACKFETCH §4.3): the floor is set to this current-oldest
   * so every paged-in older event sorts strictly below it (§4.5).
   */
  getOldestEventId(timelineKey: string): string | undefined {
    const row = this.read((db) =>
      db
        .prepare(
          `select id from timeline_events
           where timeline_key = ?
           order by timestamp asc, received_at asc, id asc
           limit 1`,
        )
        .get(timelineKey) as { id: string } | undefined,
    );
    return row?.id;
  }

  /**
   * Set a timeline's lifecycle state, upserting the compaction-state row. The
   * insert seeds a minimal valid `state_json`; the on-conflict path touches only
   * `timeline_state`/`updated_at`, preserving the compaction cursors and any
   * existing serialized state written by the summarization pipeline.
   */
  setTimelineState(timelineKey: string, state: TimelineState): Promise<void> {
    return this.write((db) => {
      const now = Date.now();
      // Minimal seed written only on first insert. The on-conflict path below
      // deliberately leaves `state_json` untouched, so this never clobbers real
      // compaction cursors. Keep this shape in sync with the
      // `TimelineCompactionState` written by `saveTimelineCompactionState` — both
      // sites construct the same serialized shape.
      const seedState: TimelineCompactionState = {
        schemaVersion: 1,
        timelineKey,
        compactStartEventId: null,
        richStartEventId: null,
        updatedAt: now,
      };
      db.prepare(
        `insert into timeline_compaction_state (
          timeline_key, compact_start_event_id, rich_start_event_id, state_json,
          timeline_state, updated_at
        ) values (
          @timelineKey, null, null, @stateJson, @state, @updatedAt
        )
        on conflict(timeline_key) do update set
          timeline_state = excluded.timeline_state,
          updated_at = excluded.updated_at`,
      ).run({
        timelineKey,
        stateJson: JSON.stringify(seedState),
        state,
        updatedAt: now,
      });
    });
  }

  /**
   * Cached human room label for a timeline, or `undefined` if none has been
   * resolved yet. Read by RoomLabelCache to decide whether a (re)resolve is due
   * (missing or `resolved_at` older than the TTL).
   */
  getRoomMetadata(timelineKey: string): { displayName: string; resolvedAt: number } | undefined {
    const row = this.read((db) =>
      db
        .prepare(`select display_name, resolved_at from room_metadata where timeline_key = ?`)
        .get(timelineKey) as { display_name: string; resolved_at: number } | undefined,
    );
    return row ? { displayName: row.display_name, resolvedAt: row.resolved_at } : undefined;
  }

  /**
   * Upsert the cached human room label for a timeline. Stamps `resolved_at` so
   * RoomLabelCache can expire stale labels (rooms can be renamed). Written by
   * RoomLabelCache on inbound activity and the startup backfill; read by
   * `listConsoleRooms` and `getRoomMetadata`.
   */
  setRoomDisplayName(timelineKey: string, displayName: string): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert into room_metadata (timeline_key, display_name, resolved_at)
         values (@timelineKey, @displayName, @resolvedAt)
         on conflict(timeline_key) do update set
           display_name = excluded.display_name,
           resolved_at = excluded.resolved_at`,
      ).run({ timelineKey, displayName, resolvedAt: Date.now() });
    });
  }

  /**
   * Upsert channel metadata for a Discord channel (or any provider) at ingest
   * time (spec §6.6). Sets `display_name` (the label `#channel-name (Guild Name)`),
   * `server_id` (guild snowflake for Discord), and `server_name` (guild name).
   *
   * Called by the Discord provider on every inbound message — idempotent; only
   * touches columns whose values have changed. `resolved_at` is bumped only when
   * `display_name`, `server_id`, or `server_name` actually change, so the hot
   * per-message path avoids spurious writes on a quiet channel.
   *
   * Columns absent from a Matrix row stay null; Matrix calls `setRoomDisplayName`
   * directly and never calls this method.
   */
  setChannelMetadata(
    timelineKey: string,
    meta: { displayName: string; serverId?: string; serverName?: string },
  ): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert into room_metadata (timeline_key, display_name, resolved_at, server_id, server_name)
         values (@timelineKey, @displayName, @resolvedAt, @serverId, @serverName)
         on conflict(timeline_key) do update set
           display_name = excluded.display_name,
           resolved_at  = case
             when excluded.display_name is not room_metadata.display_name
               or coalesce(excluded.server_id,   room_metadata.server_id)   is not room_metadata.server_id
               or coalesce(excluded.server_name, room_metadata.server_name) is not room_metadata.server_name
             then excluded.resolved_at
             else room_metadata.resolved_at
           end,
           server_id    = coalesce(excluded.server_id, room_metadata.server_id),
           server_name  = coalesce(excluded.server_name, room_metadata.server_name)`,
      ).run({
        timelineKey,
        displayName: meta.displayName,
        resolvedAt: Date.now(),
        serverId: meta.serverId ?? null,
        serverName: meta.serverName ?? null,
      });
    });
  }

  /**
   * Return the `server_id` for a timeline key from `room_metadata`, or
   * `undefined` when no row exists or the column is null.
   *
   * Used by `serverIdsFor` in app.ts to return the Discord guild id for the
   * `{server_id}` / `{space_id}` per-user-limits partition variable (spec §6.4).
   * Synchronous read on the same SQLite file.
   */
  getChannelServerId(timelineKey: string): string | undefined {
    const row = this.read((db) =>
      db
        .prepare(`select server_id from room_metadata where timeline_key = ?`)
        .get(timelineKey) as { server_id: string | null } | undefined,
    );
    return row?.server_id ?? undefined;
  }

  /**
   * Every distinct timeline key known to the store (events, sessions, or a
   * lifecycle row), regardless of state. Used by the startup room-label backfill
   * to resolve names for currently-idle rooms, and by the startup gap-backfetch
   * room enumeration (ARCHITECTURE.md §7c §6.1) — "all known rooms" (G5), active
   * *and* currently-inactive/pruned, without a native room-list API. The
   * `timeline_compaction_state` arm covers activated rooms whose events were all
   * pruned by retention (the lifecycle row outlives them); thread keys are
   * included and grouped under their room by the coordinator.
   */
  listKnownTimelineKeys(): string[] {
    return this.read((db) =>
      (
        db
          .prepare(
            `select timeline_key from timeline_events
             union
             select timeline_key from agent_sessions
             union
             select timeline_key from timeline_compaction_state`,
          )
          .all() as Array<{ timeline_key: string }>
      ).map((row) => row.timeline_key),
    );
  }

  /**
   * Flip every `'inactive'` event in a timeline to `'pending'` so the enrichment
   * and caption pools pick them up after activation (§4 step 4). Returns the
   * number of rows updated.
   */
  activateTimelineEvents(timelineKey: string): Promise<number> {
    return this.write((db) => {
      const result = db
        .prepare(
          `update timeline_events set enrichment_status = 'pending', updated_at = ?
           where timeline_key = ? and enrichment_status = 'inactive'`,
        )
        .run(Date.now(), timelineKey);
      return result.changes;
    });
  }

  /**
   * Reset timelines stranded in `'activating'` (process crashed mid-activation)
   * back to `'inactive'` so the next trigger re-runs activation. Called on
   * startup, mirroring the stale-claim resets for enrichment/captions/jobs.
   * Returns the number of rows reset.
   *
   * NOTE (#9): this only heals timelines stuck in `'activating'`. It does NOT
   * touch `'active'` timelines. Combined with the retention sweep
   * (`pruneInactiveTimelineEvents`) only touching INACTIVE timelines, this means
   * the activation path's bulk `'inactive'`→`'pending'` flip
   * (`activateTimelineEvents`) MUST happen before the `setTimelineState('active')`
   * promotion: any `'inactive'` event rows left under an `'active'` timeline would
   * be invisible to both recovery paths and thus never enriched or pruned. See
   * the matching comment in `ActivationCoordinator.activateTimeline`.
   */
  resetStaleActivations(): Promise<number> {
    return this.write((db) => {
      const result = db
        .prepare(
          `update timeline_compaction_state set timeline_state = 'inactive', updated_at = ?
           where timeline_state = 'activating'`,
        )
        .run(Date.now());
      return result.changes;
    });
  }

  /**
   * Prune events that belong to *inactive* timelines and are older than
   * `olderThanMs` (a millisecond cutoff: rows with `timestamp < olderThanMs` are
   * deleted). Implements the Phase 8 retention job (spec §3,§13).
   *
   * A timeline is "inactive" when it has no `timeline_compaction_state` row (a
   * never-engaged channel — see `getTimelineState` semantics) OR its row's
   * `timeline_state = 'inactive'`. Events belonging to timelines in any non-
   * inactive state (`activating`/`active`/`backfilling`) are NEVER pruned — only
   * those whose `timeline_key` is absent from the set of non-inactive rows.
   *
   * Returns the number of rows deleted. Runs through the single-writer queue.
   *
   * Ordering invariant: prune treats "no `timeline_compaction_state` row =
   * prunable", which stays safe only because `activateTimeline` writes the
   * `'activating'` state (via `setTimelineState`, which inserts the row) BEFORE
   * storing any backfilled events. Both writes serialize through the
   * single-writer queue, so a concurrent prune can never see backfilled rows
   * while their timeline still lacks a non-`inactive` row (which would delete
   * them out from under an in-flight activation).
   */
  pruneInactiveTimelineEvents(olderThanMs: number): Promise<number> {
    return this.write((db) => {
      const result = db
        .prepare(
          `delete from timeline_events
           where timestamp < ?
             and timeline_key not in (
               select timeline_key from timeline_compaction_state
               where timeline_state != 'inactive'
             )`,
        )
        .run(olderThanMs);
      return result.changes;
    });
  }

  // Scoped by timeline_key (issue #3): two bot accounts sharing a room store the
  // same Matrix event as two rows differing only by canonical id, so an unscoped
  // `(provider, external_id)` lookup would return an arbitrary account's row. The
  // existing `(provider, external_id)` index still serves the query — timeline_key
  // just filters the tiny matched set.
  getTimelineEventByExternalId(
    provider: string,
    externalId: string,
    timelineKey: string,
  ): CanonicalChatEvent | undefined {
    const row = this.read((db) =>
      db
        .prepare(
          `select event_json from timeline_events
           where provider = ? and external_id = ? and timeline_key = ? limit 1`,
        )
        .get(provider, externalId, timelineKey) as { event_json: string } | undefined,
    );
    return row ? (JSON.parse(row.event_json) as CanonicalChatEvent) : undefined;
  }

  /**
   * The stored post-edit body of a message, or `undefined` when the message is
   * not stored or has never been edited (`last_edit_timestamp` null). A provider
   * lookup by id (Matrix fetches the original event) returns the pre-edit
   * content, because an edit is a separate event that never rewrites its target;
   * this is the latest edit the edit-application path recorded. Scoped to the
   * room of `timelineKey` together with its threads, since the lookup can come
   * from a different sub-timeline than the target (mirrors
   * {@link resolveEditTargetTimelineKey}); an exact room-key row wins.
   */
  getEditedBody(timelineKey: string, externalId: string): string | undefined {
    const parsed = parseTimelineKey(timelineKey);
    if (!parsed) return undefined;
    const roomKey = buildTimelineKey({ ...parsed, threadId: undefined });
    const row = this.read(
      (db) =>
        db
          .prepare(
            `select body from timeline_events
             where provider = @provider and external_id = @externalId
               and last_edit_timestamp is not null
               and (timeline_key = @roomKey
                    or timeline_key like @threadPrefix escape '\\')
             order by case when timeline_key = @roomKey then 0 else 1 end,
                      timeline_key
             limit 1`,
          )
          .get({
            provider: parsed.provider,
            externalId,
            roomKey,
            threadPrefix: threadKeyLikePattern(roomKey),
          }) as { body: string } | undefined,
    );
    return row?.body;
  }

  /**
   * Resolve the ACTUAL stored timeline_key of an edit target (issue #4). A
   * re-decrypted `m.replace` placeholder always lands on the room/DM key (its
   * thread relation was megolm-encrypted at store time), but the target original,
   * once decrypted, may live on a thread key (`…:thread:<root>`). Looking the edit
   * up under the placeholder's room key alone would miss a thread target and park
   * the edit under the wrong key, where replay never matches — silent edit loss.
   *
   * Scope: the target is the same Matrix event in the same room/account as the
   * placeholder, so we match `(provider, external_id)` constrained to the
   * placeholder's room base — either the room key itself or any of its thread keys
   * (`<roomKey>:thread:%`). The room base embeds `matrix:<account>:room:<roomId>`,
   * so this preserves the multi-account scoping that the room-key lookup has
   * (issue #3): a different account's row lives under a different base and is never
   * matched. Returns the target's stored timeline_key, or undefined if no target
   * is stored under this room base (caller falls back to the room key → parks).
   * Prefers an exact room-key match (the common room-target case) over a thread one.
   */
  resolveEditTargetTimelineKey(
    provider: string,
    externalId: string,
    roomTimelineKey: string,
  ): string | undefined {
    const row = this.read(
      (db) =>
        db
          .prepare(
            `select timeline_key from timeline_events
             where provider = ? and external_id = ?
               and (timeline_key = @roomKey
                    or timeline_key like @threadPrefix escape '\\')
             order by case when timeline_key = @roomKey then 0 else 1 end,
                      timeline_key
             limit 1`,
          )
          .get(provider, externalId, {
            roomKey: roomTimelineKey,
            // SQLite LIKE: escape %/_/\ in the room key so a roomId containing them
            // can't broaden the match. `:thread:` keys append the root after this.
            threadPrefix: `${roomTimelineKey.replace(/[\\%_]/g, "\\$&")}:thread:%`,
          }) as { timeline_key: string } | undefined,
    );
    return row?.timeline_key;
  }

  updateTimelineEvent(
    id: string,
    updater: (event: CanonicalChatEvent) => CanonicalChatEvent,
  ): Promise<CanonicalChatEvent> {
    return this.write((db) => {
      const row = db
        .prepare(`select event_json from timeline_events where id = ?`)
        .get(id) as { event_json: string } | undefined;
      if (!row) throw new Error(`Timeline event not found: ${id}`);
      const updated = updater(JSON.parse(row.event_json) as CanonicalChatEvent);
      db.prepare(
        `update timeline_events
         set external_id = @externalId,
             timeline_key = @timelineKey,
             provider = @provider,
             role = @role,
             sender_id = @senderId,
             sender_display_name = @senderDisplayName,
             body = @body,
             timestamp = @timestamp,
             received_at = @receivedAt,
             agent_session_id = @agentSessionId,
             event_json = @eventJson,
             updated_at = @updatedAt
         where id = @id`,
      ).run({
        id,
        externalId: updated.externalId ?? null,
        timelineKey: updated.timelineKey,
        provider: updated.provider,
        role: updated.role,
        senderId: updated.sender.id,
        senderDisplayName: updated.sender.displayName ?? null,
        body: updated.body,
        timestamp: updated.timestamp,
        receivedAt: updated.receivedAt,
        agentSessionId: updated.agentSessionId ?? null,
        eventJson: JSON.stringify(updated),
        updatedAt: Date.now(),
      });
      return updated;
    });
  }

  /**
   * Stored undecryptable (UTD) events, oldest first, capped at `limit`. Backed
   * by the `is_undecryptable` generated column + partial index, so this is cheap
   * even with a large timeline. Used by the re-decryption sweeper.
   *
   * Rows whose `redecrypt_attempts` have reached {@link MAX_REDECRYPT_ATTEMPTS}
   * (or the {@link REDECRYPT_RETIRED} sentinel) are excluded (issue #1): a wall of
   * permanently-dead OLD rows must not consume the oldest-first window and starve
   * newer, decryptable rows. Each returned event carries its current attempt count
   * so the sweeper can prune its in-memory backoff map and persist increments.
   */
  getUndecryptedEvents(limit = 100): Array<{ event: CanonicalChatEvent; attempts: number }> {
    const rows = this.read((db) =>
      db
        .prepare(
          `select event_json, redecrypt_attempts
           from timeline_events
           where is_undecryptable = 1 and redecrypt_attempts < @max
           order by timestamp asc
           limit @limit`,
        )
        .all({ limit, max: MAX_REDECRYPT_ATTEMPTS }) as Array<{
        event_json: string;
        redecrypt_attempts: number;
      }>,
    );
    return rows.map((row) => ({
      event: JSON.parse(row.event_json) as CanonicalChatEvent,
      attempts: row.redecrypt_attempts,
    }));
  }

  /**
   * Persist a failed re-decryption probe: bump `redecrypt_attempts` by one (so the
   * row eventually crosses {@link MAX_REDECRYPT_ATTEMPTS} and drops out of the
   * candidate set) while the row is still UTD. Guarded on `is_undecryptable = 1`
   * so a row that decrypted via a concurrent path is not bumped. Returns the new
   * attempt count (or `undefined` if the row no longer exists / is no longer UTD).
   */
  recordRedecryptFailure(eventId: string): Promise<number | undefined> {
    return this.write((db) => {
      const result = db
        .prepare(
          `update timeline_events
             set redecrypt_attempts = redecrypt_attempts + 1, updated_at = ?
           where id = ? and is_undecryptable = 1`,
        )
        .run(Date.now(), eventId);
      if (result.changes === 0) return undefined;
      const row = db
        .prepare(`select redecrypt_attempts from timeline_events where id = ?`)
        .get(eventId) as { redecrypt_attempts: number } | undefined;
      return row?.redecrypt_attempts;
    });
  }

  /**
   * Permanently retire a UTD row from the re-decryption rotation by stamping its
   * `redecrypt_attempts` to the {@link REDECRYPT_RETIRED} sentinel (issue #1).
   * Used for rows that can never be re-fetched (no resolvable room/event id). The
   * row stays UTD (content unchanged) but `getUndecryptedEvents` will never return
   * it again. Guarded on `is_undecryptable = 1` so a decrypted row is untouched.
   */
  retireUndecryptedEvent(eventId: string): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `update timeline_events
           set redecrypt_attempts = ?, updated_at = ?
         where id = ? and is_undecryptable = 1`,
      ).run(REDECRYPT_RETIRED, Date.now(), eventId);
    });
  }

  /**
   * Delete a UTD row outright (issue #9). Used when a re-decryption probe shows
   * the event decrypted to a non-renderable message (sticker / poll / reaction):
   * the native summary comes back `null` *without throwing*, which the live append
   * path never stores, so removing the placeholder matches live parity. Guarded on
   * `is_undecryptable = 1` so a row that became a real decrypted message via a
   * concurrent path is never deleted. Returns `true` when a row was removed.
   */
  deleteUndecryptedEvent(eventId: string): Promise<boolean> {
    return this.write((db) => {
      const result = db
        .prepare(`delete from timeline_events where id = ? and is_undecryptable = 1`)
        .run(eventId);
      return result.changes > 0;
    });
  }

  /**
   * Replace a stored UTD event with its decrypted form. Rebuilds body/event_json
   * from `updater` (which must clear `undecryptable` and set the real
   * body/attachments), sets `enrichment_status` to the value `computeStatus`
   * returns, and bumps `updated_at`. Matched by event id.
   *
   * `computeStatus(updated, timelineState)` decides the post-decrypt enrichment
   * status (issues #5/#6). It is evaluated *inside* the write transaction with the
   * decrypted event and the live `timeline_state` of the row's (possibly re-homed)
   * timeline, so the sweeper and the persisted row agree without the sweeper
   * needing its own read. The chosen status is returned to the caller so its
   * notify decisions match exactly what was stored. The status must be a legal
   * `enrichment_status` value: typically `'inactive'` for inactive timelines, else
   * `'pending'` / `'skipped'` per `needsEnrichment`.
   *
   * The decrypted relation can move the event off the room timeline (a thread
   * message stored UTD has its `m.thread` relation encrypted at store time): the
   * `updater` may return a different `timelineKey`/`threadId`, which is persisted
   * here — the row is re-homed, and the timeline state is read for the NEW key.
   * The canonical id (dedup key) is never changed.
   *
   * Returns `{ event, replaced, status }`. `replaced` is `false` when the row was
   * already non-UTD (the sweeper races backfill/message_summary touches): nothing
   * is written, the existing row is returned, and `status` is its current stored
   * status so the caller can skip re-arming enrichment and the misleading
   * "replaced" log. Returns `undefined` only when no row exists for the id.
   */
  replaceUndecryptedEvent(
    eventId: string,
    updater: (event: CanonicalChatEvent) => CanonicalChatEvent,
    computeStatus: (updated: CanonicalChatEvent, timelineState: TimelineState) => string,
  ): Promise<{ event: CanonicalChatEvent; replaced: boolean; status: string } | undefined> {
    return this.write((db) => {
      const row = db
        .prepare(`select event_json, enrichment_status from timeline_events where id = ?`)
        .get(eventId) as { event_json: string; enrichment_status: string } | undefined;
      if (!row) return undefined;
      const existing = JSON.parse(row.event_json) as CanonicalChatEvent;
      if (!existing.undecryptable) {
        // Already replaced; no-op. Report the existing stored status.
        return { event: existing, replaced: false, status: row.enrichment_status };
      }
      const updated = updater(existing);
      // Resolve the timeline state of the (possibly re-homed) destination key. A
      // missing compaction-state row means the channel was never engaged →
      // 'inactive' (mirrors getTimelineState).
      const stateRow = db
        .prepare(`select timeline_state from timeline_compaction_state where timeline_key = ?`)
        .get(updated.timelineKey) as { timeline_state: TimelineState } | undefined;
      const timelineState: TimelineState = stateRow?.timeline_state ?? "inactive";
      const status = computeStatus(updated, timelineState);
      db.prepare(
        `update timeline_events
         set external_id = @externalId,
             timeline_key = @timelineKey,
             provider = @provider,
             role = @role,
             sender_id = @senderId,
             sender_display_name = @senderDisplayName,
             body = @body,
             timestamp = @timestamp,
             received_at = @receivedAt,
             agent_session_id = @agentSessionId,
             event_json = @eventJson,
             enrichment_status = @enrichmentStatus,
             updated_at = @updatedAt
         where id = @id`,
      ).run({
        id: eventId,
        externalId: updated.externalId ?? null,
        timelineKey: updated.timelineKey,
        provider: updated.provider,
        role: updated.role,
        senderId: updated.sender.id,
        senderDisplayName: updated.sender.displayName ?? null,
        body: updated.body,
        timestamp: updated.timestamp,
        receivedAt: updated.receivedAt,
        agentSessionId: updated.agentSessionId ?? null,
        eventJson: JSON.stringify(updated),
        enrichmentStatus: status,
        updatedAt: Date.now(),
      });
      return { event: updated, replaced: true, status };
    });
  }

  /**
   * Apply a Matrix edit (`m.replace`) to its target message in place (issue #17),
   * mirroring what a normal client shows: the original message is updated, not a
   * new row inserted. The target is located by `(provider, externalId)`; `updater`
   * rebuilds the canonical with the replacement body/attachments while preserving
   * identity (id, timelineKey, role, sender, timestamps) — see
   * {@link applyEditToCanonical}.
   *
   * `enrichment_status` is recomputed via `computeStatus(updated, timelineState)`
   * (the same callback shape as {@link replaceUndecryptedEvent}), evaluated inside
   * the write transaction against the target row's live `timeline_state` so an
   * edit landing on an inactive timeline keeps `'inactive'` and never nudges the
   * pools (issue #6 gating). The chosen status is returned so the caller's notify
   * decisions match exactly what was stored.
   *
   * Returns `{ applied: true, event, status }` on success, or
   * `{ applied: false }` when no target row exists for `(provider, externalId)` —
   * the caller logs and skips, never inserting the edit as a standalone message.
   * Latest-by-origin_server_ts wins on repeated edits (issue #3): the row tracks
   * `last_edit_timestamp`, and an incoming edit older than it is a no-op (returns
   * the already-stored event/status). Equal-or-newer timestamps apply. This
   * mirrors the pending_edits `>=` guard, so the applied and parked paths agree.
   */
  applyEditToTarget(
    provider: string,
    targetExternalId: string,
    timelineKey: string,
    replacement: EditReplacementContent,
    editTimestamp: number,
    updater: (target: CanonicalChatEvent) => CanonicalChatEvent,
    computeStatus: (updated: CanonicalChatEvent, timelineState: TimelineState) => string,
  ): Promise<
    | { applied: true; event: CanonicalChatEvent; status: string }
    | { applied: false; pending: true }
  > {
    return this.write((db) => {
      // Scoped by timeline_key (issue #3): in a multi-account shared room the same
      // Matrix event is stored once per bot account (rows differ only by canonical
      // id), so an unscoped `(provider, external_id)` lookup could edit the wrong
      // account's row. An edit is always same-room/account as its target, so the
      // caller's timelineKey is the correct scope.
      const row = db
        .prepare(
          `select id, event_json, last_edit_timestamp from timeline_events
           where provider = ? and external_id = ? and timeline_key = ? limit 1`,
        )
        .get(provider, targetExternalId, timelineKey) as
        | { id: string; event_json: string; last_edit_timestamp: number | null }
        | undefined;
      if (!row) {
        // The target isn't stored yet (out-of-order sync / backfill). Park the
        // resolved replacement so the append path replays it once the target
        // lands (issue #12). Latest edit wins: insert-or-replace on the PK keeps
        // the newest by edit_timestamp.
        db.prepare(
          `insert into pending_edits (
             provider, target_external_id, timeline_key,
             body, attachments_json, edit_timestamp, created_at
           ) values (
             @provider, @targetExternalId, @timelineKey,
             @body, @attachmentsJson, @editTimestamp, @createdAt
           )
           on conflict(provider, target_external_id, timeline_key) do update set
             body = excluded.body,
             attachments_json = excluded.attachments_json,
             edit_timestamp = excluded.edit_timestamp,
             created_at = excluded.created_at
           where excluded.edit_timestamp >= pending_edits.edit_timestamp`,
        ).run({
          provider,
          targetExternalId,
          timelineKey,
          body: replacement.body,
          attachmentsJson: JSON.stringify(replacement.attachments),
          editTimestamp,
          createdAt: Date.now(),
        });
        return { applied: false, pending: true };
      }

      const existing = JSON.parse(row.event_json) as CanonicalChatEvent;
      // Latest-by-origin_server_ts wins (issue #3): if a newer edit has already
      // been applied to this row, an older incoming edit is a no-op. Without this
      // guard the applied path was last-arrival-wins (unlike the pending_edits
      // path, which has always been latest-wins), so a re-decrypted older edit
      // arriving after a newer live edit could clobber the newer body. Return the
      // already-stored event/status so the caller (e.g. the redecryption sweeper,
      // which retires its placeholder on `applied`) sees a stable result and does
      // not re-arm pools for a stale edit. Equal timestamps still apply (mirrors
      // the pending_edits `>=` guard) — a benign re-application of the same edit.
      if (row.last_edit_timestamp !== null && editTimestamp < row.last_edit_timestamp) {
        const storedStatusRow = db
          .prepare(`select enrichment_status from timeline_events where id = ?`)
          .get(row.id) as { enrichment_status: string } | undefined;
        return {
          applied: true,
          event: existing,
          status: storedStatusRow?.enrichment_status ?? "skipped",
        };
      }
      const updated = updater(existing);
      // The edit-application path never re-homes the target: it edits an existing
      // row by its own timeline. Resolve the target's timeline state for gating.
      const stateRow = db
        .prepare(`select timeline_state from timeline_compaction_state where timeline_key = ?`)
        .get(updated.timelineKey) as { timeline_state: TimelineState } | undefined;
      const timelineState: TimelineState = stateRow?.timeline_state ?? "inactive";
      const status = computeStatus(updated, timelineState);
      db.prepare(
        `update timeline_events
         set body = @body,
             event_json = @eventJson,
             enrichment_status = @enrichmentStatus,
             last_edit_timestamp = @lastEditTimestamp,
             updated_at = @updatedAt
         where id = @id`,
      ).run({
        id: row.id,
        body: updated.body,
        eventJson: JSON.stringify(updated),
        enrichmentStatus: status,
        lastEditTimestamp: editTimestamp,
        updatedAt: Date.now(),
      });
      // Quotes of this message stored before the edit (a reply's reply_contexts
      // row) take the post-edit text too, the way a client's reply preview does.
      // Scoped to quoting events in the target's room and its threads, so a
      // multi-account shared room never touches another account's quotes. A
      // body-less stub stays a stub: the provider could not quote the target
      // (possibly redacted), and the stored copy must not resurrect it.
      const parsedKey = parseTimelineKey(timelineKey);
      if (parsedKey) {
        const roomKey = buildTimelineKey({ ...parsedKey, threadId: undefined });
        db.prepare(
          `update reply_contexts set body = @body
           where reply_external_id = @targetExternalId
             and body is not null
             and event_id in (
               select id from timeline_events
               where provider = @provider
                 and (timeline_key = @roomKey
                      or timeline_key like @threadPrefix escape '\\')
             )`,
        ).run({
          body: updated.body,
          targetExternalId,
          provider,
          roomKey,
          threadPrefix: threadKeyLikePattern(roomKey),
        });
      }
      return { applied: true, event: updated, status };
    });
  }

  /**
   * Record that a stored message was deleted (ARCHITECTURE.md §6 "Message
   * edits"): sets `deleted = marker` in its `event_json` and changes nothing
   * else (not the body, attachments, other columns, `updated_at`, quotes or any
   * index; no trigger watches `event_json`). Located like an edit target, by
   * `(provider, externalId, timelineKey)`, else (`options.lookupTimelineKeys`,
   * a deletion whose provider cannot place its target) in the first of those
   * timelines, with its threads, that holds it. Idempotent: an already-deleted
   * message keeps its first marker (`changed: false`). `undefined` when no such
   * message is stored; `options.onMissing` then runs inside the same write, so
   * a deletion it parks can never miss an append queued after the lookup.
   */
  markTimelineEventDeleted(
    provider: string,
    externalId: string,
    timelineKey: string,
    marker: DeletionMarker,
    options: { lookupTimelineKeys?: readonly string[]; onMissing?: () => void } = {},
  ): Promise<{ event: CanonicalChatEvent; changed: boolean } | undefined> {
    return this.write((db) => {
      let row = db
        .prepare(
          `select id, event_json from timeline_events
           where provider = ? and external_id = ? and timeline_key = ? limit 1`,
        )
        .get(provider, externalId, timelineKey) as { id: string; event_json: string } | undefined;
      for (const key of options.lookupTimelineKeys ?? []) {
        if (row) break;
        const parsed = parseTimelineKey(key);
        if (!parsed) continue;
        const roomKey = buildTimelineKey({ ...parsed, threadId: undefined });
        row = db
          .prepare(
            `select id, event_json from timeline_events
             where provider = @provider and external_id = @externalId
               and (timeline_key = @roomKey or timeline_key like @threadPrefix escape '\\')
             order by case when timeline_key = @roomKey then 0 else 1 end, timeline_key
             limit 1`,
          )
          .get({ provider, externalId, roomKey, threadPrefix: threadKeyLikePattern(roomKey) }) as
          | { id: string; event_json: string }
          | undefined;
      }
      if (!row) {
        options.onMissing?.();
        return undefined;
      }
      const existing = JSON.parse(row.event_json) as CanonicalChatEvent;
      if (existing.deleted) return { event: existing, changed: false };
      const deleted: DeletionMarker = { at: marker.at, ...(marker.by !== undefined ? { by: marker.by } : {}) };
      const updated: CanonicalChatEvent = { ...existing, deleted };
      db.prepare(`update timeline_events set event_json = ? where id = ?`).run(JSON.stringify(updated), row.id);
      return { event: updated, changed: true };
    });
  }

  /**
   * The deletion markers of the deleted messages among `externalIds` stored in
   * the room of `timelineKey` or one of its threads (scoped like
   * {@link getEditedBody}), keyed by external id. Used to render a quote of a
   * deleted message as the deletion placeholder.
   */
  getDeletedMessages(timelineKey: string, externalIds: readonly string[]): Map<string, DeletionMarker> {
    const found = new Map<string, DeletionMarker>();
    const parsed = parseTimelineKey(timelineKey);
    if (!parsed || externalIds.length === 0) return found;
    const roomKey = buildTimelineKey({ ...parsed, threadId: undefined });
    const unique = [...new Set(externalIds)];
    this.read((db) => {
      for (let i = 0; i < unique.length; i += 400) {
        const chunk = unique.slice(i, i + 400);
        const rows = db
          .prepare(
            `select external_id, json_extract(event_json, '$.deleted') as deleted from timeline_events
             where provider = ? and external_id in (${chunk.map(() => "?").join(", ")})
               and (timeline_key = ? or timeline_key like ? escape '\\')
               and json_extract(event_json, '$.deleted') is not null`,
          )
          .all(parsed.provider, ...chunk, roomKey, threadKeyLikePattern(roomKey)) as Array<{ external_id: string; deleted: string }>;
        for (const r of rows) {
          if (!found.has(r.external_id)) found.set(r.external_id, JSON.parse(r.deleted) as DeletionMarker);
        }
      }
    });
    return found;
  }

  /**
   * Look up a parked pending edit for a just-stored event (issue #12), if any,
   * scoped by `(provider, target_external_id, timeline_key)`. Used by the append
   * path to replay an edit that arrived before its target. Read-only; the caller
   * applies it and then calls {@link deletePendingEdit} in the same transaction.
   */
  getPendingEdit(
    db: Database.Database,
    provider: string,
    externalId: string,
    timelineKey: string,
  ): (EditReplacementContent & { editTimestamp: number }) | undefined {
    const row = db
      .prepare(
        `select body, attachments_json, edit_timestamp from pending_edits
         where provider = ? and target_external_id = ? and timeline_key = ?`,
      )
      .get(provider, externalId, timelineKey) as
      | { body: string; attachments_json: string; edit_timestamp: number }
      | undefined;
    if (!row) return undefined;
    return {
      body: row.body,
      attachments: JSON.parse(row.attachments_json) as AttachmentMeta[],
      editTimestamp: row.edit_timestamp,
    };
  }

  /** Delete a replayed pending edit (issue #12). Runs inside the caller's write. */
  deletePendingEdit(
    db: Database.Database,
    provider: string,
    externalId: string,
    timelineKey: string,
  ): void {
    db.prepare(
      `delete from pending_edits
       where provider = ? and target_external_id = ? and timeline_key = ?`,
    ).run(provider, externalId, timelineKey);
  }

  claimPendingEnrichment(limit: number): Promise<string[]> {
    return this.write((db) => {
      const rows = db.prepare(
        `select id from timeline_events
         where enrichment_status = 'pending'
         order by timestamp desc
         limit ?`,
      ).all(limit) as Array<{ id: string }>;
      if (rows.length === 0) return [];
      const update = db.prepare(
        `update timeline_events set enrichment_status = 'processing', updated_at = ?
         where id = ? and enrichment_status = 'pending'`,
      );
      const now = Date.now();
      const claimed: string[] = [];
      for (const row of rows) {
        const result = update.run(now, row.id);
        if (result.changes > 0) claimed.push(row.id);
      }
      return claimed;
    });
  }

  setEnrichmentStatus(eventId: string, status: string, error?: string, retries?: number): Promise<void> {
    return this.write((db) => {
      if (retries != null) {
        db.prepare(
          `update timeline_events set enrichment_status = ?, enrichment_retries = ?, updated_at = ? where id = ?`,
        ).run(status, retries, Date.now(), eventId);
      } else {
        db.prepare(
          `update timeline_events set enrichment_status = ?, updated_at = ? where id = ?`,
        ).run(status, Date.now(), eventId);
      }
    });
  }

  getEnrichmentRetries(eventId: string): number {
    return this.read((db) => {
      const row = db.prepare(
        `select enrichment_retries from timeline_events where id = ?`,
      ).get(eventId) as { enrichment_retries: number } | undefined;
      return row?.enrichment_retries ?? 0;
    });
  }

  resetStaleEnrichment(): Promise<number> {
    return this.write((db) => {
      const result = db.prepare(
        `update timeline_events set enrichment_status = 'pending'
         where enrichment_status = 'processing'`,
      ).run();
      return result.changes;
    });
  }

  setTriggerGroup(triggerEventId: string, eventIds: string[]): Promise<void> {
    if (eventIds.length === 0) return Promise.resolve();
    return this.write((db) => {
      const placeholders = eventIds.map(() => "?").join(", ");
      db.prepare(
        `update timeline_events set trigger_group_id = ?, updated_at = ?
         where id in (${placeholders})`,
      ).run(triggerEventId, Date.now(), ...eventIds);
    });
  }

  insertReplyContext(row: ReplyContextRow): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert or replace into reply_contexts (
          event_id, reply_external_id, sender_id, sender_display_name,
          body, html_body, timestamp, created_at
        ) values (
          @eventId, @replyExternalId, @senderId, @senderDisplayName,
          @body, @htmlBody, @timestamp, @createdAt
        )`,
      ).run({
        eventId: row.event_id,
        replyExternalId: row.reply_external_id ?? null,
        senderId: row.sender_id ?? null,
        senderDisplayName: row.sender_display_name ?? null,
        body: row.body ?? null,
        htmlBody: row.html_body ?? null,
        timestamp: row.timestamp ?? null,
        createdAt: row.created_at,
      });
    });
  }

  insertLinkPreview(row: LinkPreviewRow): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert or replace into link_previews (
          id, event_id, context, url, title, description, site_name,
          source_kind, preview_index, fetched_at, fetch_status, error,
          payload_json, created_at
        ) values (
          @id, @eventId, @context, @url, @title, @description, @siteName,
          @sourceKind, @previewIndex, @fetchedAt, @fetchStatus, @error,
          @payloadJson, @createdAt
        )`,
      ).run({
        id: row.id,
        eventId: row.event_id,
        context: row.context,
        url: row.url,
        title: row.title ?? null,
        description: row.description ?? null,
        siteName: row.site_name ?? null,
        sourceKind: row.source_kind ?? null,
        previewIndex: row.preview_index,
        fetchedAt: row.fetched_at ?? null,
        fetchStatus: row.fetch_status,
        error: row.error ?? null,
        payloadJson: row.payload_json ?? null,
        createdAt: row.created_at,
      });
    });
  }

  insertMediaAsset(row: MediaAssetRow): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert or replace into media_assets (
          id, event_id, role, source_index, link_preview_id, local_path,
          mime_type, media_type, size_bytes, width, height, duration_seconds,
          original_filename, content_hash, detected_content, detected_metadata_json,
          caption, caption_model, caption_status, caption_error, caption_attempts,
          download_status, download_error, created_at, updated_at
        ) values (
          @id, @eventId, @role, @sourceIndex, @linkPreviewId, @localPath,
          @mimeType, @mediaType, @sizeBytes, @width, @height, @durationSeconds,
          @originalFilename, @contentHash, @detectedContent, @detectedMetadataJson,
          @caption, @captionModel, @captionStatus, @captionError, @captionAttempts,
          @downloadStatus, @downloadError, @createdAt, @updatedAt
        )`,
      ).run({
        id: row.id,
        eventId: row.event_id,
        role: row.role,
        sourceIndex: row.source_index ?? null,
        linkPreviewId: row.link_preview_id ?? null,
        localPath: row.local_path ?? null,
        mimeType: row.mime_type ?? null,
        mediaType: row.media_type,
        sizeBytes: row.size_bytes ?? null,
        width: row.width ?? null,
        height: row.height ?? null,
        durationSeconds: row.duration_seconds ?? null,
        originalFilename: row.original_filename ?? null,
        contentHash: row.content_hash ?? null,
        detectedContent: row.detected_content ?? null,
        detectedMetadataJson: row.detected_metadata_json ?? null,
        caption: row.caption ?? null,
        captionModel: row.caption_model ?? null,
        captionStatus: row.caption_status,
        captionError: row.caption_error ?? null,
        captionAttempts: row.caption_attempts ?? 0,
        downloadStatus: row.download_status,
        downloadError: row.download_error ?? null,
        createdAt: row.created_at,
        updatedAt: row.updated_at ?? row.created_at,
      });
    });
  }

  /**
   * Return URLs already covered by ingest-time discord_embed link previews for
   * this event. Called by the enrichment worker before running the
   * DirectLinkPreviewClient fallback so it skips URLs already previewed at
   * ingest (ingest-time previews take precedence per URL — Phase 7 populates
   * them; the precedence logic lands here in Phase 5).
   */
  getIngestLinkPreviewUrls(eventId: string): string[] {
    // Embed URLs are stored with trailing punctuation stripped by embedsToLinkPreviews()
    // in the Discord normalizer, matching DirectLinkPreviewClient's normalization so
    // exclusion matching correctly skips URLs already previewed at ingest.
    const rows = this.db
      .prepare(`select url from link_previews where event_id = ? and source_kind = 'discord_embed'`)
      .all(eventId) as Array<{ url: string }>;
    return rows.map((r) => r.url);
  }

  persistEnrichmentResults(
    eventId: string,
    result: {
      replyContext: ReplyContextRow | null;
      linkPreviews: LinkPreviewRow[];
      mediaAssets: MediaAssetRow[];
    },
  ): Promise<void> {
    return this.readAndWrite((db) => {
      db.prepare(`delete from media_assets where event_id = ?`).run(eventId);
      // Preserve ingest-time discord_embed rows: they are written at ingest
      // (Phase 7) before enrichment runs and take precedence over any rows the
      // enrichment worker would produce for the same URLs. Deleting them here
      // would race against Phase 7's ingest path.
      db.prepare(
        `delete from link_previews where event_id = ? and (source_kind is null or source_kind != 'discord_embed')`,
      ).run(eventId);
      db.prepare(`delete from reply_contexts where event_id = ?`).run(eventId);

      if (result.replyContext) {
        db.prepare(
          `insert or replace into reply_contexts (
            event_id, reply_external_id, sender_id, sender_display_name,
            body, html_body, timestamp, created_at
          ) values (
            @eventId, @replyExternalId, @senderId, @senderDisplayName,
            @body, @htmlBody, @timestamp, @createdAt
          )`,
        ).run({
          eventId: result.replyContext.event_id,
          replyExternalId: result.replyContext.reply_external_id ?? null,
          senderId: result.replyContext.sender_id ?? null,
          senderDisplayName: result.replyContext.sender_display_name ?? null,
          body: result.replyContext.body ?? null,
          htmlBody: result.replyContext.html_body ?? null,
          timestamp: result.replyContext.timestamp ?? null,
          createdAt: result.replyContext.created_at,
        });
      }

      const insertPreview = db.prepare(
        `insert or replace into link_previews (
          id, event_id, context, url, title, description, site_name,
          source_kind, preview_index, fetched_at, fetch_status, error,
          payload_json, created_at
        ) values (
          @id, @eventId, @context, @url, @title, @description, @siteName,
          @sourceKind, @previewIndex, @fetchedAt, @fetchStatus, @error,
          @payloadJson, @createdAt
        )`,
      );
      for (const lp of result.linkPreviews) {
        insertPreview.run({
          id: lp.id,
          eventId: lp.event_id,
          context: lp.context,
          url: lp.url,
          title: lp.title ?? null,
          description: lp.description ?? null,
          siteName: lp.site_name ?? null,
          sourceKind: lp.source_kind ?? null,
          previewIndex: lp.preview_index,
          fetchedAt: lp.fetched_at ?? null,
          fetchStatus: lp.fetch_status,
          error: lp.error ?? null,
          payloadJson: lp.payload_json ?? null,
          createdAt: lp.created_at,
        });
      }

      const insertAsset = db.prepare(
        `insert or replace into media_assets (
          id, event_id, role, source_index, link_preview_id, local_path,
          mime_type, media_type, size_bytes, width, height, duration_seconds,
          original_filename, content_hash, detected_content, detected_metadata_json,
          caption, caption_model, caption_status, caption_error, caption_attempts,
          download_status, download_error, created_at, updated_at
        ) values (
          @id, @eventId, @role, @sourceIndex, @linkPreviewId, @localPath,
          @mimeType, @mediaType, @sizeBytes, @width, @height, @durationSeconds,
          @originalFilename, @contentHash, @detectedContent, @detectedMetadataJson,
          @caption, @captionModel, @captionStatus, @captionError, @captionAttempts,
          @downloadStatus, @downloadError, @createdAt, @updatedAt
        )`,
      );
      for (const ma of result.mediaAssets) {
        insertAsset.run({
          id: ma.id,
          eventId: ma.event_id,
          role: ma.role,
          sourceIndex: ma.source_index ?? null,
          linkPreviewId: ma.link_preview_id ?? null,
          localPath: ma.local_path ?? null,
          mimeType: ma.mime_type ?? null,
          mediaType: ma.media_type,
          sizeBytes: ma.size_bytes ?? null,
          width: ma.width ?? null,
          height: ma.height ?? null,
          durationSeconds: ma.duration_seconds ?? null,
          originalFilename: ma.original_filename ?? null,
          contentHash: ma.content_hash ?? null,
          detectedContent: ma.detected_content ?? null,
          detectedMetadataJson: ma.detected_metadata_json ?? null,
          caption: ma.caption ?? null,
          captionModel: ma.caption_model ?? null,
          captionStatus: ma.caption_status,
          captionError: ma.caption_error ?? null,
          captionAttempts: ma.caption_attempts ?? 0,
          downloadStatus: ma.download_status,
          downloadError: ma.download_error ?? null,
          createdAt: ma.created_at,
          updatedAt: ma.updated_at ?? ma.created_at,
        });
      }

      db.prepare(
        `update timeline_events set enrichment_status = 'complete', updated_at = ? where id = ?`,
      ).run(Date.now(), eventId);
    });
  }

  getEnrichmentData(eventIds: string[]): {
    replyContexts: Map<string, ReplyContextRow>;
    linkPreviews: Map<string, LinkPreviewRow[]>;
    mediaAssets: Map<string, MediaAssetRow[]>;
  } {
    if (eventIds.length === 0) {
      return { replyContexts: new Map(), linkPreviews: new Map(), mediaAssets: new Map() };
    }
    return this.read((db) => {
      const replyContexts = new Map<string, ReplyContextRow>();
      const linkPreviews = new Map<string, LinkPreviewRow[]>();
      const mediaAssets = new Map<string, MediaAssetRow[]>();
      let lookupBotSession: ReturnType<typeof botSessionIdLookup> | undefined;

      const batchSize = 500;
      for (let i = 0; i < eventIds.length; i += batchSize) {
        const batch = eventIds.slice(i, i + batchSize);
        const placeholders = batch.map(() => "?").join(", ");

        const rcRows = db.prepare(
          `select rc.*, e.timeline_key as quote_timeline_key
           from reply_contexts rc
           left join timeline_events e on e.id = rc.event_id
           where rc.event_id in (${placeholders})`,
        ).all(...batch) as (ReplyContextRow & { quote_timeline_key: string | null })[];
        for (const { quote_timeline_key: quoteKey, ...row } of rcRows) {
          // The quoted message's session id when it is a bot message sent from a
          // session (spec SESSION-RECORDS §5: the read_session_record argument is
          // in sight on the quote too, not only on the original message).
          const sessionId =
            quoteKey && row.reply_external_id
              ? (lookupBotSession ??= botSessionIdLookup(db))(quoteKey, row.reply_external_id)
              : undefined;
          replyContexts.set(row.event_id, sessionId ? { ...row, reply_agent_session_id: sessionId } : row);
        }

        const lpRows = db.prepare(
          `select * from link_previews where event_id in (${placeholders})
           order by event_id, context, preview_index`,
        ).all(...batch) as LinkPreviewRow[];
        for (const row of lpRows) {
          const list = linkPreviews.get(row.event_id) ?? [];
          list.push(row);
          linkPreviews.set(row.event_id, list);
        }

        const maRows = db.prepare(
          `select * from media_assets where event_id in (${placeholders})
           order by event_id, role, source_index`,
        ).all(...batch) as MediaAssetRow[];
        for (const row of maRows) {
          const list = mediaAssets.get(row.event_id) ?? [];
          list.push(row);
          mediaAssets.set(row.event_id, list);
        }
      }

      return { replyContexts, linkPreviews, mediaAssets };
    });
  }

  claimPendingCaptions(limit: number, captionAll: boolean, captionAssistantMessages = false): Promise<MediaAssetRow[]> {
    return this.write((db) => {
      // `te.is_backfetch = 1` admits a promoted backfetched row (spec
      // MESSAGE-BACKFETCH §7.3). A backfetched event has no trigger group and is
      // captioned 'deferred' by the enrichment worker, so its presence as 'pending'
      // can ONLY be the operator's retroactive deferred→pending promote — that
      // promote IS the opt-in, claimable regardless of caption_all. It sorts last
      // (bucket 1, old timestamp) so live work always outranks it.
      const rows = db.prepare(
        `select ma.*, te.timeline_key as timeline_key from media_assets ma
         join timeline_events te on ma.event_id = te.id
         where ma.caption_status = 'pending'
           and ma.download_status = 'complete'
           and ma.media_type in ('image', 'video', 'audio')
           and (te.trigger_group_id is not null or ? = 1 or (te.role = 'assistant' and ? = 1)
                or te.is_backfetch = 1)
         order by
           case when te.trigger_group_id is not null then 0 else 1 end,
           te.timestamp desc
         limit ?`,
      ).all(captionAll ? 1 : 0, captionAssistantMessages ? 1 : 0, limit) as MediaAssetRow[];

      if (rows.length === 0) return [];

      // CAS pending → processing, incrementing the durable `caption_attempts`
      // counter in the SAME statement (mirroring claimNextSummarizationJob /
      // claimNextDiaryJob). First claim => attempts = 1; a crash un-sticks the row
      // via resetStaleCaptions without refunding its retry budget. `updated_at` is
      // bumped so the pipeline monitor's reverse-chron sort reflects the claim.
      const now = Date.now();
      const update = db.prepare(
        `update media_assets
         set caption_status = 'processing', caption_attempts = caption_attempts + 1, updated_at = ?
         where id = ? and caption_status = 'pending'`,
      );
      const claimed: MediaAssetRow[] = [];
      for (const row of rows) {
        const result = update.run(now, row.id);
        if (result.changes > 0) {
          claimed.push({
            ...row,
            caption_status: "processing",
            caption_attempts: (row.caption_attempts ?? 0) + 1,
            updated_at: now,
          });
        }
      }
      return claimed;
    });
  }

  updateCaptionResult(
    assetId: string,
    caption: string,
    model: string,
    usage?: RawTokenUsage | null,
    cost?: number | null,
  ): Promise<void> {
    // Auxiliary usage/cost (spec AUXILIARY-USAGE-TRACKING §8.1) written atomically
    // with the caption result. Null when usage is unknown (gateway omitted it) —
    // left NULL, never 0. `caption_total_tokens` = input + output + cacheRead
    // (= prompt + completion on the OpenAI transport). Cost may be 0 (usage known,
    // no rates configured). This lane never touches `agent_sessions.usage_*` (§4).
    const inputTokens = usage ? usage.input : null;
    const outputTokens = usage ? usage.output : null;
    const cacheReadTokens = usage ? usage.cacheRead : null;
    const totalTokens = usage ? usage.input + usage.output + usage.cacheRead : null;
    const captionCost = usage ? cost ?? 0 : null;
    return this.write((db) => {
      db.prepare(
        `update media_assets
         set caption = ?, caption_model = ?, caption_status = 'complete', caption_error = null,
             caption_input_tokens = ?, caption_output_tokens = ?, caption_cache_read_tokens = ?,
             caption_total_tokens = ?, caption_cost = ?, updated_at = ?
         where id = ?`,
      ).run(caption, model, inputTokens, outputTokens, cacheReadTokens, totalTokens, captionCost, Date.now(), assetId);
    });
  }

  /**
   * Retroactively promote deferred backfetched captions to pending (spec
   * MESSAGE-BACKFETCH §7.3) for a timeline key (its base key plus any thread
   * children), optionally bounded to a `[fromTs, toTs]` event-timestamp sub-range.
   * Flips `caption_status` 'deferred' → 'pending' only for downloaded captionable
   * assets on backfetched (`is_backfetch=1`) events; the normal caption pool then
   * drains them under the existing budget gate at lowest priority. Returns the
   * number of rows promoted (so a caller can skip the wake when nothing matched).
   * Bumps `updated_at` so the pipeline monitor reflects the change.
   */
  promoteBackfetchedCaptions(
    timelineKey: string,
    range?: { fromTs?: number | null; toTs?: number | null },
  ): Promise<number> {
    return this.write((db) => {
      const now = Date.now();
      const clauses = [
        "ma.caption_status = 'deferred'",
        "ma.download_status = 'complete'",
        "ma.media_type in ('image', 'video', 'audio')",
        "te.is_backfetch = 1",
        "(te.timeline_key = @key or te.timeline_key like @threadPrefix escape '\\')",
      ];
      const params: Record<string, unknown> = {
        key: timelineKey,
        // SQLite LIKE: escape %/_/\ in the timeline key so a key containing a
        // wildcard can't broaden the match (mirrors resolveEditTargetTimelineKey).
        threadPrefix: `${timelineKey.replace(/[\\%_]/g, "\\$&")}:thread:%`,
        now,
      };
      if (range?.fromTs != null) {
        clauses.push("te.timestamp >= @fromTs");
        params.fromTs = range.fromTs;
      }
      if (range?.toTs != null) {
        clauses.push("te.timestamp <= @toTs");
        params.toTs = range.toTs;
      }
      const result = db
        .prepare(
          `update media_assets
             set caption_status = 'pending', updated_at = @now
           where id in (
             select ma.id from media_assets ma
             join timeline_events te on te.id = ma.event_id
             where ${clauses.join(" and ")}
           )`,
        )
        .run(params);
      return result.changes;
    });
  }

  /**
   * Insert a new backfetch job (spec MESSAGE-BACKFETCH §8.1), status 'queued'.
   * Generates `id` and timestamps. Returns the persisted row.
   */
  insertBackfetchJob(input: BackfetchJobInput): Promise<BackfetchJobRow> {
    return this.write((db) => this.insertBackfetchJobRow(db, input));
  }

  /**
   * Atomic single-flight create (spec §8.2). Checks for an existing non-terminal
   * job (queued/running/paused) for the room and inserts the new job in one
   * synchronous write-queue callback, so two concurrent operator starts for the
   * same room can never both pass the check. Returns the inserted row, or the
   * existing active job when one was found (caller maps that to a 409).
   */
  insertBackfetchJobIfNoActive(
    input: BackfetchJobInput,
  ): Promise<{ inserted: true; job: BackfetchJobRow } | { inserted: false; active: BackfetchJobRow }> {
    return this.write((db) => {
      const existing = db
        .prepare(
          `select * from backfetch_jobs
           where room_id = ? and status in ('queued', 'running', 'paused')
           order by created_at desc limit 1`,
        )
        .get(input.roomId) as BackfetchJobDbRow | undefined;
      if (existing) return { inserted: false, active: mapBackfetchJobRow(existing) };
      return { inserted: true, job: this.insertBackfetchJobRow(db, input) };
    });
  }

  /** Build + insert a backfetch job row. Must run inside a write() callback. */
  private insertBackfetchJobRow(db: Database.Database, input: BackfetchJobInput): BackfetchJobRow {
    const now = Date.now();
    const row: BackfetchJobRow = {
      id: `bfjob_${nanoid(10)}`,
      roomId: input.roomId,
      accountId: input.accountId,
      timelineKey: input.timelineKey,
      targetKind: input.targetKind,
      targetValue: input.targetValue ?? null,
      captionAfter: input.captionAfter ?? false,
      status: "queued",
      cursorToken: null,
      oldestReachedEventId: null,
      oldestReachedTs: null,
      fetched: 0,
      stored: 0,
      stopReason: null,
      floorEventId: null,
      safetyCap: input.safetyCap ?? 0,
      timeoutMs: input.timeoutMs ?? 0,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    db.prepare(
      `insert into backfetch_jobs (
        id, room_id, account_id, timeline_key, target_kind, target_value, caption_after,
        status, cursor_token, oldest_reached_event_id, oldest_reached_ts, fetched, stored,
        stop_reason, floor_event_id, safety_cap, timeout_ms, error, created_at, updated_at
      ) values (
        @id, @roomId, @accountId, @timelineKey, @targetKind, @targetValue, @captionAfter,
        @status, @cursorToken, @oldestReachedEventId, @oldestReachedTs, @fetched, @stored,
        @stopReason, @floorEventId, @safetyCap, @timeoutMs, @error, @createdAt, @updatedAt
      )`,
    ).run({
      ...row,
      captionAfter: row.captionAfter ? 1 : 0,
    });
    return row;
  }

  /** A single backfetch job by id, or undefined. */
  getBackfetchJob(id: string): BackfetchJobRow | undefined {
    const row = this.read((db) =>
      db.prepare(`select * from backfetch_jobs where id = ?`).get(id) as BackfetchJobDbRow | undefined,
    );
    return row ? mapBackfetchJobRow(row) : undefined;
  }

  /** All backfetch jobs, newest first (console list). */
  listBackfetchJobs(limit = 200): BackfetchJobRow[] {
    const rows = this.read((db) =>
      db
        .prepare(`select * from backfetch_jobs order by created_at desc limit ?`)
        .all(limit) as BackfetchJobDbRow[],
    );
    return rows.map(mapBackfetchJobRow);
  }

  /**
   * The single non-terminal job for a room (queued/running/paused), if any —
   * enforces single-flight per room (spec §8.2) so the cursor + floor stay
   * unambiguous. Newest first if (defensively) more than one exists.
   */
  getActiveBackfetchJobForRoom(roomId: string): BackfetchJobRow | undefined {
    const row = this.read((db) =>
      db
        .prepare(
          `select * from backfetch_jobs
           where room_id = ? and status in ('queued', 'running', 'paused')
           order by created_at desc limit 1`,
        )
        .get(roomId) as BackfetchJobDbRow | undefined,
    );
    return row ? mapBackfetchJobRow(row) : undefined;
  }

  /** Jobs in a 'running' or 'queued' state at startup — resumed by the coordinator (spec §8.1). */
  listResumableBackfetchJobs(): BackfetchJobRow[] {
    const rows = this.read((db) =>
      db
        .prepare(`select * from backfetch_jobs where status in ('running', 'queued') order by created_at asc`)
        .all() as BackfetchJobDbRow[],
    );
    return rows.map(mapBackfetchJobRow);
  }

  /** Patch a job's mutable progress/state fields; bumps `updated_at`. */
  updateBackfetchJob(id: string, patch: BackfetchJobPatch): Promise<void> {
    return this.write((db) => {
      const sets: string[] = [];
      const params: Record<string, unknown> = { id, updatedAt: Date.now() };
      const assign = (col: string, key: string, value: unknown): void => {
        sets.push(`${col} = @${key}`);
        params[key] = value;
      };
      if (patch.status !== undefined) assign("status", "status", patch.status);
      if (patch.cursorToken !== undefined) assign("cursor_token", "cursorToken", patch.cursorToken);
      if (patch.oldestReachedEventId !== undefined)
        assign("oldest_reached_event_id", "oldestReachedEventId", patch.oldestReachedEventId);
      if (patch.oldestReachedTs !== undefined)
        assign("oldest_reached_ts", "oldestReachedTs", patch.oldestReachedTs);
      if (patch.fetched !== undefined) assign("fetched", "fetched", patch.fetched);
      if (patch.stored !== undefined) assign("stored", "stored", patch.stored);
      if (patch.stopReason !== undefined) assign("stop_reason", "stopReason", patch.stopReason);
      if (patch.floorEventId !== undefined) assign("floor_event_id", "floorEventId", patch.floorEventId);
      if (patch.error !== undefined) assign("error", "error", patch.error);
      if (sets.length === 0) return;
      db.prepare(
        `update backfetch_jobs set ${sets.join(", ")}, updated_at = @updatedAt where id = @id`,
      ).run(params);
    });
  }

  /** Persist before submitting; replay of a tool invocation returns its original intent. */
  createExaResearchIntent(input: { origin: ExaResearchOrigin; request: ExaResearchRequest; previousJobId?: string }): Promise<{ job: ExaResearchJob; created: boolean }> {
    if (!input.origin.sessionId || !input.origin.toolCallId) return Promise.reject(new Error("Research origin requires session and tool call IDs"));
    const origin = { ...input.origin, budgetPartitions: [...new Set(input.origin.budgetPartitions)] };
    const originJson = JSON.stringify(origin), requestJson = JSON.stringify(input.request);
    return this.readAndWrite((db) => {
      const existing = db.prepare("select * from exa_research_jobs where origin_session_id = ? and tool_call_id = ?")
        .get(origin.sessionId, origin.toolCallId) as ExaResearchRow | undefined;
      if (existing) return { job: researchJob(existing), created: false };
      const id = `exa_job_${nanoid(12)}`, now = Date.now();
      db.prepare(`insert into exa_research_jobs (id, origin_session_id, tool_call_id, origin_json, request_json,
        previous_job_id, state, created_at, updated_at) values (?, ?, ?, ?, ?, ?, 'submitting', ?, ?)`)
        .run(id, origin.sessionId, origin.toolCallId, originJson, requestJson, input.previousJobId ?? null, now, now);
      return { job: researchJob(db.prepare("select * from exa_research_jobs where id = ?").get(id) as ExaResearchRow), created: true };
    });
  }

  getExaResearchJob(id: string): ExaResearchJob | undefined {
    return this.read((db) => {
      const row = db.prepare("select * from exa_research_jobs where id = ?").get(id) as ExaResearchRow | undefined;
      return row && researchJob(row);
    });
  }

  /** Caller applies origin visibility before filtering, counting, or pagination. */
  listExaResearchJobs(): ExaResearchJob[] {
    return this.read((db) => (db.prepare("select * from exa_research_jobs order by created_at desc, id desc").all() as ExaResearchRow[]).map(researchJob));
  }

  updateExaResearchJob(id: string, patch: { remoteId?: string | null; state?: ExaResearchJobState; remote?: ExaRun | null; lastError?: string | null }): Promise<ExaResearchJob> {
    return this.readAndWrite((db) => {
      const row = db.prepare("select * from exa_research_jobs where id = ?").get(id) as ExaResearchRow | undefined;
      if (!row) throw new Error("Unknown research job");
      if (row.accounted) return researchJob(row); // stale polling cannot overwrite finalized output
      if (row.remote_id && patch.remoteId !== undefined && patch.remoteId !== row.remote_id) throw new Error("Research remote ID is immutable");
      if (patch.remote && patch.remote.id !== (patch.remoteId ?? row.remote_id)) throw new Error("Research response does not match remote ID");
      const state = patch.state ?? row.state;
      if (patch.remote && ["completed", "failed", "cancelled"].includes(patch.remote.status)) throw new Error("Terminal research responses require atomic finalization");
      if (["completed", "cancelled"].includes(state) || (state === "failed" && (patch.remoteId ?? row.remote_id))) throw new Error("Remote terminal research states require atomic finalization");
      db.prepare(`update exa_research_jobs set remote_id=?, state=?, remote_json=?, last_error=?, updated_at=? where id=?`)
        .run(patch.remoteId === undefined ? row.remote_id : patch.remoteId, state,
          patch.remote === undefined ? row.remote_json : patch.remote === null ? null : JSON.stringify(patch.remote),
          patch.lastError === undefined ? row.last_error : patch.lastError?.slice(0, 2000) ?? null, Date.now(), id);
      return researchJob(db.prepare("select * from exa_research_jobs where id=?").get(id) as ExaResearchRow);
    });
  }

  /** Terminal output and its unique billable identity commit in one writer transaction. */
  finalizeExaResearchJob(id: string, run: ExaRun, cost: ExaResearchCost): Promise<{ job: ExaResearchJob; newlyAccounted: boolean; event?: UsageEventInput }> {
    if (!["completed", "failed", "cancelled"].includes(run.status)) return Promise.reject(new Error("Research run is not terminal"));
    if (!Number.isFinite(cost.usd) || cost.usd < 0) return Promise.reject(new Error("Research cost must be finite and nonnegative"));
    return this.readAndWrite((db) => {
      const row = db.prepare("select * from exa_research_jobs where id=?").get(id) as ExaResearchRow | undefined;
      if (!row) throw new Error("Unknown research job");
      if (row.remote_id && row.remote_id !== run.id) throw new Error("Research response does not match remote ID");
      if (row.accounted) return { job: researchJob(row), newlyAccounted: false };
      const job = researchJob(row), origin = job.origin, now = Date.now();
      const pools = [...new Set(origin.budgetPartitions)], roomId = roomIdFromTimelineKey(origin.timelineKey);
      const event: UsageEventInput = { ts: now, class: "tool", agentSessionId: origin.sessionId,
        sessionType: origin.sessionType, timelineKey: origin.timelineKey, triggerSenderId: origin.triggerSenderId ?? null,
        toolName: "exa_research", modelId: "exa/research", logicalModelId: "exa/research", provider: "exa",
        budgetPartitions: pools, spaceId: origin.spaceId, costUsd: cost.usd, ref: id };
      db.prepare(`insert into tool_invocations (id, agent_session_id, tool_name, tool_call_id, model_id, provider, cost, ref, metadata_json, created_at)
        values (?, ?, 'exa_research', ?, 'exa/research', 'exa', ?, ?, ?, ?)`)
        .run(`exa_research_tool:${id}`, origin.sessionId, origin.toolCallId, cost.usd, id,
          JSON.stringify({ jobId: id, remoteId: run.id, state: run.status, stopReason: run.stopReason ?? null,
            costProvenance: cost.provenance, ...(cost.estimateVersion ? { estimateVersion: cost.estimateVersion } : {}),
            reportedCost: run.costDollars?.total ?? null }), now);
      const usageId = `exa_research_usage:${id}`;
      db.prepare(`insert into usage_events (id, ts, class, agent_session_id, session_type, timeline_key,
        trigger_sender_id, tool_name, model_id, logical_model_id, provider, budget_partition, room_id, space_id, cost_usd, ref, created_at)
        values (?, ?, 'tool', ?, ?, ?, ?, 'exa_research', 'exa/research', 'exa/research', 'exa', ?, ?, ?, ?, ?, ?)`)
        .run(usageId, now, origin.sessionId, origin.sessionType, origin.timelineKey, origin.triggerSenderId ?? null,
          pools[0] ?? null, roomId, origin.spaceId, cost.usd, id, now);
      const child = db.prepare(`insert into usage_event_partitions (event_id, partition_key, ts, cost_usd, requested_model_id, room_id, space_id, timeline_key)
        values (?, ?, ?, ?, null, ?, ?, ?)`);
      for (const pool of pools.slice(1)) child.run(usageId, pool, now, cost.usd, roomId, origin.spaceId, origin.timelineKey);
      db.prepare(`update exa_research_jobs set remote_id=?, state=?, remote_json=?, last_error=null, accounted=1, updated_at=? where id=?`)
        .run(run.id, run.status, JSON.stringify(run), now, id);
      return { job: researchJob(db.prepare("select * from exa_research_jobs where id=?").get(id) as ExaResearchRow), newlyAccounted: true, event };
    });
  }

  /**
   * Append one row to the auxiliary tool-use usage ledger (spec §8.2). Generates
   * `id` (nanoid) and `created_at`; runs on the single-writer queue. Used by the
   * `image_generate` tool's `recordToolUsage` callback. Never updates
   * `agent_sessions` — the per-session rollup is derived on read (§8.3).
   */
  insertToolInvocation(input: ToolInvocationInput): Promise<void> {
    const row: ToolInvocationRow = {
      id: `toolinv_${nanoid(12)}`,
      agent_session_id: input.agentSessionId,
      metadata_json: input.metadata ? JSON.stringify(input.metadata) : null,
      tool_name: input.toolName,
      tool_call_id: input.toolCallId ?? null,
      model_id: input.modelId ?? null,
      provider: input.provider ?? null,
      input_tokens: input.inputTokens ?? null,
      output_tokens: input.outputTokens ?? null,
      cache_read_tokens: input.cacheReadTokens ?? null,
      cache_write_tokens: input.cacheWriteTokens ?? null,
      images: input.images ?? null,
      cost: input.cost ?? null,
      ref: input.ref ?? null,
      created_at: Date.now(),
    };
    return this.write((db) => {
      db.prepare(
        `insert into tool_invocations (
           id, agent_session_id, tool_name, tool_call_id, model_id, provider,
           input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
           images, cost, ref, metadata_json, created_at
         ) values (
           @id, @agent_session_id, @tool_name, @tool_call_id, @model_id, @provider,
           @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens,
           @images, @cost, @ref, @metadata_json, @created_at
         )`,
      ).run(row);
    });
  }

  /**
   * Per-session auxiliary tool-spend rollup (spec §8.3/§10.3): SUM/COUNT over the
   * ledger for one session. Always returns a zeroed shape (never null) so callers
   * render "0 calls" rather than "unknown" for a session with no tool spend.
   */
  getSessionToolUsage(agentSessionId: string): SessionToolUsage {
    return this.read((db) => {
      const row = db
        .prepare(
          `select
             count(*) as calls,
             coalesce(sum(input_tokens), 0) as inputTokens,
             coalesce(sum(output_tokens), 0) as outputTokens,
             coalesce(sum(cache_read_tokens), 0) as cacheReadTokens,
             coalesce(sum(cache_write_tokens), 0) as cacheWriteTokens,
             coalesce(sum(cost), 0) as cost
           from tool_invocations where agent_session_id = ?`,
        )
        .get(agentSessionId) as SessionToolUsage;
      return row;
    });
  }

  /**
   * The model prompts a session's served members sent (ARCHITECTURE.md §8 "Model
   * prompts"): one row per (served member, profile, text hash) over the session's
   * agent-loop ledger rows, in first-use order. Empty when none was sent.
   */
  getSessionModelPrompts(agentSessionId: string): SessionModelPromptRow[] {
    return this.read((db) => {
      return db
        .prepare(
          `select logical_model_id as member, model_prompt as profile, model_prompt_hash as hash,
                  count(*) as requests
             from usage_events
            where agent_session_id = ? and class = 'agent_loop' and model_prompt is not null
            group by logical_model_id, model_prompt, model_prompt_hash
            order by min(ts)`,
        )
        .all(agentSessionId) as SessionModelPromptRow[];
    });
  }

  /**
   * All ledger rows for a session, newest-first (spec §10.3) — matched into the
   * transcript by `tool_call_id` so the rollout can annotate the right block.
   */
  getToolInvocationsBySession(agentSessionId: string): ToolInvocationRow[] {
    return this.read((db) => {
      return db
        .prepare(
          `select * from tool_invocations where agent_session_id = ? order by created_at desc`,
        )
        .all(agentSessionId) as ToolInvocationRow[];
    });
  }

  /**
   * Captioning-pool usage aggregate (spec §10.2): SUM/COUNT over `media_assets`
   * rows that recorded usage. `captionedCount` counts complete captions whose
   * token usage is present (legacy/unknown rows excluded from the count and sums).
   */
  getCaptioningUsageAggregate(): CaptioningUsageAggregate {
    return this.read((db) => {
      const row = db
        .prepare(
          // The `where` mirrors idx_media_assets_caption_usage's partial predicate
          // (index-only scan over just the rows that recorded usage).
          `select
             count(*) as captionedCount,
             coalesce(sum(caption_input_tokens), 0) as totalInputTokens,
             coalesce(sum(caption_output_tokens), 0) as totalOutputTokens,
             coalesce(sum(caption_cost), 0) as totalCost
           from media_assets where caption_total_tokens is not null`,
        )
        .get() as { captionedCount: number | null; totalInputTokens: number; totalOutputTokens: number; totalCost: number };
      return {
        captionedCount: row.captionedCount ?? 0,
        totalInputTokens: row.totalInputTokens,
        totalOutputTokens: row.totalOutputTokens,
        totalCost: row.totalCost,
      };
    });
  }

  /**
   * Global cost overview across the three lanes (spec §10.4): agent-loop cost
   * (Σ `agent_sessions.usage_cost`), tool cost (Σ `tool_invocations.cost`), and
   * captioning cost (Σ `media_assets.caption_cost`). Three independent SUMs.
   */
  getCostOverview(): CostOverview {
    return this.read((db) => {
      const agentLoop = db
        .prepare(`select coalesce(sum(usage_cost), 0) as c from agent_sessions`)
        .get() as { c: number };
      const tool = db
        .prepare(`select coalesce(sum(cost), 0) as c from tool_invocations`)
        .get() as { c: number };
      const captioning = db
        .prepare(
          `select coalesce(sum(caption_cost), 0) as c from media_assets where caption_total_tokens is not null`,
        )
        .get() as { c: number };
      return { agentLoopCost: agentLoop.c, toolCost: tool.c, captioningCost: captioning.c };
    });
  }

  // ===========================================================================
  // Unified usage ledger (spec USAGE-COST-LIMITS §3/§4). One append-only row per
  // billable event; the source of truth for the BudgetEngine seed/recompute (§6)
  // and the console "Usage & Cost" page (§7). Additive to the per-lane stores —
  // never replaces them.
  // ===========================================================================

  /**
   * Append one billable event to the unified ledger (spec §3.1). Best-effort at
   * the call site (a ledger failure must never fail the underlying work); the
   * store generates `id`/`created_at` and defaults `ts` to now.
   *
   * Ledger correctness invariants (the engine's accuracy rests on both):
   *   1. APPEND-ONLY with a RANDOM PK and NO DEDUP. There is no idempotency key —
   *      nothing here collapses a duplicate logical event. Correctness therefore
   *      requires every capture point (the §3.1 write sites — `recordUsageEvent`,
   *      caption/embedding workers) to fire AT MOST ONCE per logical event; a
   *      double-fire would be counted twice by every covering rule.
   *   2. MICROTASK-DRAINED BEFORE THE ENGINE TICK. The BudgetEngine is seeded once
   *      from a SUM over this table, then kept current by in-memory increments on
   *      each insert; its periodic reconcile runs on a `setInterval` (macrotask).
   *      For seed-then-increment consistency this durable write (queued on the
   *      single-writer microtask queue) and the matching `engine.record()` must
   *      both settle within one synchronous turn + microtask drain, BEFORE any
   *      `tick()` macrotask re-sums the ledger — otherwise a tick could double-count
   *      an increment also reflected in its SUM, or miss one not yet written. The
   *      app-side ordering of `engine.record()` vs this write lives at
   *      `recordUsageEvent` in `src/app.ts`.
   */
  insertUsageEvent(input: UsageEventInput): Promise<void> {
    // The ledger is the durable budget truth and the seed source for the
    // BudgetEngine's per-window SUMs; a non-finite or negative `cost_usd` would
    // poison those sums (and a NaN can never be cleared). Reject such a row at the
    // door — code-level guard, no DDL CHECK (the v25 table may already exist on a
    // live deployment, and a CHECK needs a table rebuild). The dropped row is rare
    // (no caller emits these today) and non-fatal: token counts for that one event
    // are lost, never the underlying work.
    if (!Number.isFinite(input.costUsd) || input.costUsd < 0) {
      this.logger?.warn("usage_event_rejected_bad_cost", {
        class: input.class,
        model: input.modelId,
        costUsd: input.costUsd,
      });
      return Promise.resolve();
    }
    // Shared-pool membership (spec MULTI-SHARED-POOL §4): `budgetPartitions` (or the
    // legacy single `budgetPartition`) is the full set of pools this event joins,
    // deduped and order-preserving. The FIRST goes on the `budget_partition` scalar
    // (fast-path, unchanged); the rest spill to `usage_event_partitions`. A 0/1-key
    // event writes NO child rows — the common per-user-only / single-pool path.
    const poolKeys = [
      ...new Set(
        input.budgetPartitions ?? (input.budgetPartition != null ? [input.budgetPartition] : []),
      ),
    ];
    const overflowPoolKeys = poolKeys.slice(1);
    const now = Date.now();
    const row: UsageEventRow = {
      id: `usage_${nanoid(12)}`,
      ts: input.ts ?? now,
      class: input.class,
      agent_session_id: input.agentSessionId ?? null,
      session_type: input.sessionType ?? null,
      timeline_key: input.timelineKey ?? null,
      trigger_sender_id: input.triggerSenderId ?? null,
      tool_name: input.toolName ?? null,
      model_id: input.modelId,
      // Logical id defaults to the upstream id when a consumer has no fallback /
      // virtual model (spec MODEL-FALLBACK §2.2 — block name == wire id). `||`
      // (not `??`) so an explicit empty string also falls back to `modelId`: a
      // `''` logical id would mis-scope budget (§8e) and mis-group the ledger/
      // console (§7), so it's never a valid stored value.
      logical_model_id: input.logicalModelId || input.modelId,
      // Per-user limits (spec PER-USER-LIMITS §8.3). `requested_model_id` and
      // `budget_partition` come straight from the per-user recorder (null for every
      // other lane). `room_id` is DERIVED here from `timeline_key` so every caller
      // stays simple and the stored id matches what the engine's `room:{room_id}`
      // partition / room-scoped seed uses (same extraction as `roomIdFromTimelineKey`).
      requested_model_id: input.requestedModelId ?? null,
      budget_partition: poolKeys[0] ?? null,
      room_id: roomIdFromTimelineKey(input.timelineKey ?? undefined),
      // Space id (§11) cannot be derived from intrinsic columns — it is supplied by
      // the per-user recorder from the session's frozen resolution (null otherwise).
      space_id: input.spaceId ?? null,
      model_prompt: input.modelPrompt ?? null,
      model_prompt_hash: input.modelPromptHash ?? null,
      system_prompt_hash: input.systemPromptHash ?? null,
      provider: input.provider ?? null,
      input_tokens: input.inputTokens ?? null,
      output_tokens: input.outputTokens ?? null,
      cache_read_tokens: input.cacheReadTokens ?? null,
      cache_write_tokens: input.cacheWriteTokens ?? null,
      images: input.images ?? null,
      cost_usd: input.costUsd,
      ref: input.ref ?? null,
      created_at: now,
      estimated: input.estimated ? 1 : null,
    };
    return this.write((db) => {
      db.prepare(
        `insert into usage_events (
           id, ts, class, agent_session_id, session_type, timeline_key, trigger_sender_id,
           tool_name, model_id, logical_model_id, requested_model_id, budget_partition, room_id, space_id,
           model_prompt, model_prompt_hash, system_prompt_hash,
           provider, input_tokens, output_tokens, cache_read_tokens,
           cache_write_tokens, images, cost_usd, ref, created_at, estimated
         ) values (
           @id, @ts, @class, @agent_session_id, @session_type, @timeline_key, @trigger_sender_id,
           @tool_name, @model_id, @logical_model_id, @requested_model_id, @budget_partition, @room_id, @space_id,
           @model_prompt, @model_prompt_hash, @system_prompt_hash,
           @provider, @input_tokens, @output_tokens, @cache_read_tokens,
           @cache_write_tokens, @images, @cost_usd, @ref, @created_at, @estimated
         )`,
      ).run(row);
      // Overflow shared-pool memberships (spec MULTI-SHARED-POOL §4). Each carries the
      // event's FULL cost (an event's whole spend counts toward every pool it joins —
      // matching the in-memory `record()` which adds the full cost to each covered
      // meter) plus the seed-relevant columns so the reseed's child half filters
      // identically to the scalar half. Same txn as the parent row (atomic).
      if (overflowPoolKeys.length > 0) {
        const child = db.prepare(
          `insert or ignore into usage_event_partitions
             (event_id, partition_key, ts, cost_usd, requested_model_id, room_id, space_id, timeline_key)
           values (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const key of overflowPoolKeys) {
          child.run(
            row.id,
            key,
            row.ts,
            row.cost_usd,
            row.requested_model_id,
            row.room_id,
            row.space_id,
            row.timeline_key,
          );
        }
      }
    });
  }

  /**
   * Σ `cost_usd` over the ledger rows matching one rule's own-scope selector
   * within `[since, until)` (spec §6.1). Used to SEED each BudgetEngine rule at
   * startup and to RECOMPUTE rolling windows on the periodic tick. Dimension
   * arrays AND together (OR within each list); an omitted dimension is wildcard.
   */
  /**
   * Build the shared `WHERE` clause + bound params for {@link sumUsageCost} /
   * {@link minUsageTs} from a {@link UsageCostFilter}. Dimension arrays AND together
   * (OR within each list); an omitted dimension is a wildcard. The per-user
   * `requestedModelIds` dimension (spec PER-USER-LIMITS §7) additionally folds in
   * pre-feature `class = 'agent_loop'` rows whose `requested_model_id` is null by
   * falling back to `logical_model_id` for those, so an `opus-premium` sub-cap still
   * counts legacy `opus-premium` agent-loop spend recorded before this feature
   * shipped — but NOT null-requested tool rows (issue #14; see the clause below).
   */
  private usageCostClauses(
    filter: UsageCostFilter,
    opts: { partitionColumn?: "budget_partition" | "partition_key"; requestedModelLegacy?: boolean } = {},
  ): { clauses: string[]; params: unknown[] } {
    const partitionColumn = opts.partitionColumn ?? "budget_partition";
    const requestedModelLegacy = opts.requestedModelLegacy ?? true;
    const clauses: string[] = ["ts >= ?"];
    const params: unknown[] = [filter.since];
    if (filter.until !== undefined) {
      clauses.push("ts < ?");
      params.push(filter.until);
    }
    const inClause = (column: string, values: string[] | undefined): void => {
      if (!values || values.length === 0) return;
      clauses.push(`${column} in (${values.map(() => "?").join(", ")})`);
      params.push(...values);
    };
    inClause("class", filter.classes);
    inClause("session_type", filter.sessionTypes);
    inClause("tool_name", filter.tools);
    inClause("logical_model_id", filter.models);
    inClause("trigger_sender_id", filter.triggerSenderIds);
    inClause(partitionColumn, filter.partitionKeys);
    inClause("room_id", filter.roomIds);
    inClause("space_id", filter.spaceIds);
    if (filter.requestedModelIds && filter.requestedModelIds.length > 0) {
      const ph = filter.requestedModelIds.map(() => "?").join(", ");
      if (requestedModelLegacy) {
        // The null-fallback (matching pre-feature rows on `logical_model_id`) is gated
        // to `class = 'agent_loop'` so it folds in only legacy AGENT-LOOP spend. Tool
        // rows are also null-requested but must NOT seed a model-scoped sub-cap (issue
        // #14): a sub-cap reserves agent-loop degradation headroom, never a bound on
        // tool usage of the same upstream model — so a `class = 'tool'` null-requested
        // row whose `logical_model_id` happens to match the sub-cap's scope (e.g.
        // x_search→Grok) drops out here, mirroring the in-memory `record` which passes
        // no coverage model for tool spend. Non-null `requested_model_id` rows match by
        // the requested id directly (class-independent — the agent loop is the only
        // lane that stamps it), so no double-count. NOTE (issue #9): this hardcoded
        // `class = 'agent_loop'` makes `requestedModelIds` agent-loop-only scoping —
        // it must not be combined with a non-agent-loop `classes` filter (see the
        // `UsageCostFilter.requestedModelIds` doc), or the two AND to always-empty.
        clauses.push(
          `(requested_model_id in (${ph}) or (requested_model_id is null and class = 'agent_loop' and logical_model_id in (${ph})))`,
        );
        params.push(...filter.requestedModelIds, ...filter.requestedModelIds);
      } else {
        // Child (usage_event_partitions) half of a pool reseed (spec MULTI-SHARED-POOL
        // §4): no legacy null-fallback — overflow rows are born post-feature and carry
        // `requested_model_id` verbatim (null for the tool lane, which is then excluded
        // from a model-scoped sub-cap exactly as the scalar half's `class='tool'` drop).
        // The table has no `class`/`logical_model_id` columns, so the plain form is both
        // correct and the only valid one here.
        clauses.push(`requested_model_id in (${ph})`);
        params.push(...filter.requestedModelIds);
      }
    }
    // Agent/account-scoped rule seeding (spec MULTI-AGENT-SUPPORT §8): generate a LIKE
    // clause per prefix. NULL `timeline_key` rows return NULL for LIKE comparisons and
    // are excluded automatically (embedding lane, never attributed to an agent).
    // Spec §3 warns on out-of-class account keys but accepts them for back-compat, so
    // account keys MAY legally contain `_` (a LIKE single-char wildcard) or `%`. We
    // escape all three LIKE special chars (`\`, `%`, `_`) in every prefix to prevent
    // injection across accounts whose keys differ only at those positions.
    if (filter.timelineKeyPrefixes && filter.timelineKeyPrefixes.length > 0) {
      const likeTerms = filter.timelineKeyPrefixes.map(() => "timeline_key LIKE ? ESCAPE '\\'").join(" OR ");
      clauses.push(`(${likeTerms})`);
      params.push(...filter.timelineKeyPrefixes.map((p) => `${escapeLikePattern(p)}:%`));
    }
    return { clauses, params };
  }

  /**
   * Inner UNION sub-query for a SHARED-POOL reseed (spec MULTI-SHARED-POOL §4): the
   * scalar half (usage_events, first-pool memberships on `budget_partition`) UNION ALL
   * the child half (usage_event_partitions, overflow memberships on `partition_key`).
   * A given (event, pool-key) pair lives in EXACTLY ONE half — the key is either the
   * event's first pool (scalar) or an overflow (child), never both — so UNION ALL never
   * double-counts a single pool key. (The seed always passes ONE partition key per
   * meter; passing several risks counting an event that joins two of them once per half,
   * but no caller does — `seedFilterFor` emits a single key.) Only ts / requested-model /
   * room / space / timeline-key-prefix dimensions reach this path (a shared-pool
   * `seedFilterFor`; the prefixes come from an agent- or account-scoped rule), all of
   * which exist on both tables; class/session/tool/trigger_sender dims are never set here.
   */
  private poolReseedUnion(filter: UsageCostFilter): { sql: string; params: unknown[] } {
    // Enforce the child-half invariant the doc above describes: `usage_event_partitions`
    // has only ts / requested-model / room / space / timeline_key columns, so a filter that ALSO scopes
    // by class / session / tool / logical-model / trigger-sender would emit child SQL
    // referencing a column that does not exist (a runtime error, not a silent wrong sum).
    // A shared-pool `seedFilterFor` never sets these, so tripping this is a caller bug.
    const incompatible =
      (filter.classes?.length ?? 0) > 0 ||
      (filter.sessionTypes?.length ?? 0) > 0 ||
      (filter.tools?.length ?? 0) > 0 ||
      (filter.models?.length ?? 0) > 0 ||
      (filter.triggerSenderIds?.length ?? 0) > 0;
    if (incompatible) {
      throw new Error(
        "poolReseedUnion: a shared-pool (partitionKeys) filter cannot also scope by " +
          "class / sessionType / tool / model / triggerSenderId — those columns do not " +
          "exist on usage_event_partitions (spec MULTI-SHARED-POOL §4).",
      );
    }
    const scalar = this.usageCostClauses(filter, { partitionColumn: "budget_partition" });
    const child = this.usageCostClauses(filter, {
      partitionColumn: "partition_key",
      requestedModelLegacy: false,
    });
    const sql =
      `select ts, cost_usd from usage_events where ${scalar.clauses.join(" and ")} ` +
      `union all ` +
      `select ts, cost_usd from usage_event_partitions where ${child.clauses.join(" and ")}`;
    return { sql, params: [...scalar.params, ...child.params] };
  }

  sumUsageCost(filter: UsageCostFilter): number {
    if (filter.partitionKeys && filter.partitionKeys.length > 0) {
      // Shared-pool meter: sum across the scalar + child union so a pool's spend is
      // complete regardless of which storage each contributing event used (§4).
      const { sql, params } = this.poolReseedUnion(filter);
      return this.read((db) => {
        const row = db
          .prepare(`select coalesce(sum(cost_usd), 0) as c from (${sql})`)
          .get(...params) as { c: number };
        return Number.isFinite(row.c) ? row.c : 0;
      });
    }
    const { clauses, params } = this.usageCostClauses(filter);
    return this.read((db) => {
      const row = db
        .prepare(`select coalesce(sum(cost_usd), 0) as c from usage_events where ${clauses.join(" and ")}`)
        .get(...params) as { c: number };
      // Defense-in-depth: a single non-finite `cost_usd` row (e.g. left behind by a
      // pre-guard write or a degraded backfill) makes SQLite's SUM non-finite and
      // would poison the whole window total. `insertUsageEvent` now rejects such
      // rows at the door (the primary guard); this clamp keeps the read robust if
      // one ever slips in. A finite sum passes through unchanged.
      return Number.isFinite(row.c) ? row.c : 0;
    });
  }

  /**
   * Sum `images` across `usage_events` rows matching `filter` (spec IMAGE-GEN-V2 §4.2).
   * Shares {@link usageCostClauses} so per-user / room / space / agent-prefix / tool /
   * model windows align exactly with {@link sumUsageCost}.
   */
  sumUsageImages(filter: UsageCostFilter): number {
    const { clauses, params } = this.usageCostClauses(filter);
    return this.read((db) => {
      const row = db
        .prepare(`select coalesce(sum(coalesce(images, 0)), 0) as n from usage_events where ${clauses.join(" and ")}`)
        .get(...params) as { n: number };
      return Number.isFinite(row.n) ? row.n : 0;
    });
  }

  /**
   * Earliest `ts` of a ledger row matching one rule's own-scope selector within
   * `[since, until)`, or `null` when none match (spec USAGE-COST-LIMITS §6.1).
   * Mirrors {@link sumUsageCost}'s selector/window filtering. Used OFF the hot path
   * (console + the human-facing refusal message) to compute an accurate rolling
   * ETA — the oldest contributing spend ages out at `minTs + durationMs`, far
   * sooner than the `now + durationMs` upper bound the gate cheaply uses (§5 #5).
   */
  minUsageTs(filter: UsageCostFilter): number | null {
    if (filter.partitionKeys && filter.partitionKeys.length > 0) {
      // Shared-pool meter: oldest contributing spend across the scalar + child union
      // (spec MULTI-SHARED-POOL §4) so the rolling-reset ETA reflects every member.
      const { sql, params } = this.poolReseedUnion(filter);
      return this.read((db) => {
        const row = db.prepare(`select min(ts) as t from (${sql})`).get(...params) as {
          t: number | null;
        };
        return row.t ?? null;
      });
    }
    const { clauses, params } = this.usageCostClauses(filter);
    return this.read((db) => {
      const row = db
        .prepare(`select min(ts) as t from usage_events where ${clauses.join(" and ")}`)
        .get(...params) as { t: number | null };
      return row.t ?? null;
    });
  }

  /**
   * Distinct spend identities present in the ledger since `since` (ms epoch) — the
   * inputs the {@link UserLimitEngine} replays at startup to re-materialize per-user
   * meters that were partially consumed before a restart (spec PER-USER-LIMITS §14).
   * The engine cannot enumerate its meter keys from config alone (they depend on the
   * runtime trigger sender / room / parent space), so it discovers them from the
   * ledger here. Only rows with a non-null `trigger_sender_id` are returned — a
   * per-user `{user_id}` counter has no identity without a sender, and shared pools
   * are re-materialized by replaying whichever senders DID spend (their ctx renders
   * the pool key). `includeRoom` / `includeSpace` collapse the DISTINCT set to just
   * the dimensions some rule actually scopes by, so a config with no room/space rules
   * returns one row per sender rather than one per (sender, room, space).
   */
  listUsageIdentities(opts: {
    since: number;
    includeRoom: boolean;
    includeSpace: boolean;
  }): UsageIdentity[] {
    const cols = ["trigger_sender_id as senderId"];
    if (opts.includeRoom) cols.push("room_id as roomId");
    if (opts.includeSpace) cols.push("space_id as spaceId");
    const sql =
      `select distinct ${cols.join(", ")} from usage_events ` +
      `where ts >= ? and trigger_sender_id is not null`;
    return this.read((db) => {
      const rows = db.prepare(sql).all(opts.since) as Array<{
        senderId: string;
        roomId?: string | null;
        spaceId?: string | null;
      }>;
      return rows.map((r) => ({
        senderId: r.senderId,
        roomId: r.roomId ?? undefined,
        spaceId: r.spaceId ?? undefined,
      }));
    });
  }

  /**
   * `AND`-fragment + params restricting `timeline_key` to an agent's account
   * prefixes ({@link UsageViewScope}, spec CONSOLE-MULTI-AGENT §9). Returns an
   * empty fragment when no prefixes are given. Same LIKE-escape treatment as
   * {@link usageCostClauses}' `timelineKeyPrefixes` (account keys may legally
   * contain `%`/`_`); `column` names the (possibly aliased) key column.
   */
  private usageViewScopeClause(
    scope: UsageViewScope | undefined,
    column = "timeline_key",
  ): { sql: string; params: unknown[] } {
    const prefixes = scope?.timelineKeyPrefixes;
    if (!prefixes || prefixes.length === 0) return { sql: "", params: [] };
    const likeTerms = prefixes.map(() => `${column} LIKE ? ESCAPE '\\'`).join(" OR ");
    return { sql: ` and (${likeTerms})`, params: prefixes.map((p) => `${escapeLikePattern(p)}:%`) };
  }

  /**
   * Spend + counts grouped by class and by model over `[since, now)` (spec §4 /
   * §7.1 cards). One read, two aggregations — plus an optional per-timeline-key
   * rollup (`includeByKey`) the observability handler folds into a per-agent
   * breakdown, and an optional agent scope (spec CONSOLE-MULTI-AGENT §9).
   */
  getUsageSummary(
    since: number,
    now: number,
    opts: UsageViewScope & { includeByKey?: boolean } = {},
  ): UsageSummary {
    const scope = this.usageViewScopeClause(opts);
    return this.read((db) => {
      const byClass = db
        .prepare(
          `select class, coalesce(sum(cost_usd), 0) as cost, count(*) as events
             from usage_events where ts >= ?${scope.sql} group by class order by cost desc`,
        )
        .all(since, ...scope.params) as Array<{ class: string; cost: number; events: number }>;
      // Group by the UPSTREAM wire id actually billed (`model_id`), NOT the
      // logical/virtual block name. This cost page reports what was really spent
      // on which real model: a virtual model (e.g. "default") and any legacy rows
      // sharing its upstream must collapse into one row, otherwise the same model
      // splits across buckets purely by whether the row predates the logical-id
      // column. Budget scoping (`[[limits]].models`, §8e) still keys on
      // `logical_model_id`; only this presentation aggregation uses `model_id`.
      const byModel = db
        .prepare(
          `select model_id as model, coalesce(sum(cost_usd), 0) as cost, count(*) as events
             from usage_events where ts >= ?${scope.sql} group by model_id order by cost desc`,
        )
        .all(since, ...scope.params) as Array<{ model: string; cost: number; events: number }>;
      // Actual data start within the window — anchors the console's per-period averages to
      // the elapsed range rather than the nominal window (null ⇒ no events in window).
      const firstTs = (
        db
          .prepare(`select min(ts) as firstTs from usage_events where ts >= ?${scope.sql}`)
          .get(since, ...scope.params) as {
          firstTs: number | null;
        }
      ).firstTs;
      const total = byClass.reduce((sum, r) => sum + r.cost, 0);
      const summary: UsageSummary = { since, now, firstTs, total, byClass, byModel };
      if (opts.includeByKey) {
        // Per-timeline-key rollup for the handler's per-agent fold (CONSOLE-MULTI-AGENT
        // §9). Bounded by the number of distinct channels, not events. The null-key
        // group (background caption/embedding) rides along as `key: null`.
        summary.byKey = db
          .prepare(
            `select timeline_key as key, coalesce(sum(cost_usd), 0) as cost, count(*) as events
               from usage_events where ts >= ?${scope.sql} group by timeline_key order by cost desc`,
          )
          .all(since, ...scope.params) as Array<{ key: string | null; cost: number; events: number }>;
      }
      return summary;
    });
  }

  /**
   * Stacked spend-over-time, bucketed by `bucketMs`, grouped by class, model, or
   * raw timeline key (spec §7.1 chart). Returns one row per (bucket, group) with
   * summed cost. `groupBy: "key"` groups by `timeline_key` (null keys collapse to
   * `grp: ""`) — the observability handler folds those rows into per-agent series
   * (spec CONSOLE-MULTI-AGENT §9); agent membership is config, not schema.
   */
  getUsageTimeseries(
    since: number,
    bucketMs: number,
    groupBy: "class" | "model" | "key",
    opts: UsageViewScope = {},
  ): UsageTimeseriesRow[] {
    // "model" groups by the UPSTREAM wire id actually billed (`model_id`),
    // consistent with byModel — the cost chart reports real-model spend, not
    // virtual/logical block names (budget scoping still keys on logical, §8e).
    const groupCol =
      groupBy === "model" ? "model_id" : groupBy === "key" ? "coalesce(timeline_key, '')" : "class";
    const scope = this.usageViewScopeClause(opts);
    return this.read((db) => {
      // `cast(... as integer)` forces an integer FLOOR: a bound numeric parameter
      // makes `ts / ?` floating-point in SQLite, so without the cast the bucket
      // expression returns `ts` itself and `group by bucket` would collapse only
      // identical timestamps (one column per event instead of per hour/day).
      return db
        .prepare(
          `select cast(ts / ? as integer) * ? as bucket, ${groupCol} as grp, coalesce(sum(cost_usd), 0) as cost
             from usage_events where ts >= ?${scope.sql}
             group by bucket, grp order by bucket asc`,
        )
        .all(bucketMs, bucketMs, since, ...scope.params) as UsageTimeseriesRow[];
    });
  }

  /**
   * Recent sessions joined with their per-class `usage_events` rollup (spec §7.1
   * table 5): agent-LLM cost vs tool cost per session, plus token totals and
   * channel/type/trigger attribution from `agent_sessions`. Optionally scoped to
   * an agent's account prefixes (spec CONSOLE-MULTI-AGENT §9) so the filtered
   * view returns the most recent `limit` rows OF that agent, not a thinned slice.
   */
  getUsageRecentSessions(limit: number, opts: UsageViewScope = {}): UsageSessionRow[] {
    const scope = this.usageViewScopeClause(opts, "s.timeline_key");
    return this.read((db) => {
      return db
        .prepare(
          `select
             s.id as sessionId,
             s.model_id as modelId,
             s.session_type as sessionType,
             s.timeline_key as timelineKey,
             -- Human room label (Name + parent space) from the cached room_metadata, else
             -- the raw timeline key so the cell still identifies the room before resolution.
             coalesce(
               (select m.display_name from room_metadata m where m.timeline_key = s.timeline_key),
               s.timeline_key
             ) as channelLabel,
             s.trigger_sender_display_name as triggerSender,
             s.status as status,
             s.completed_at as completedAt,
             coalesce(s.llm_requests, 0) as requests,
             coalesce(s.usage_input_tokens, 0) as inputTokens,
             coalesce(s.usage_output_tokens, 0) as outputTokens,
             coalesce(s.usage_cache_read_tokens, 0) as cacheReadTokens,
             coalesce(s.usage_cache_write_tokens, 0) as cacheWriteTokens,
             coalesce(s.usage_cost, 0) as agentCost,
             coalesce(t.toolCost, 0) as toolCost,
             coalesce(t.toolCalls, 0) as toolCalls
           from agent_sessions s
           -- Per-session tool rollup as ONE grouped pass, joined by id, instead of two
           -- correlated subqueries per row. The correlated form forced each session to
           -- probe usage_events via idx_usage_events_class_ts with agent_session_id as a
           -- residual filter -- ~O(N x #tool_events) per console page over a growing
           -- append-only table. Result parity is exact: the subselect groups by
           -- agent_session_id (one row per id; the null-session group never equals a
           -- concrete s.id, so it drops just as the correlated per-row equality did),
           -- and a session with no tool rows gets a null t coalesced to 0 -- matching the
           -- old per-column coalesce. No new index (keeps the append-only table lean).
           left join (
             select agent_session_id, sum(cost_usd) as toolCost, count(*) as toolCalls
             from usage_events
             -- decision rows (§8h) ride the tool lane, keyed by tool_name = point name
             where class in ('tool', 'decision')
             group by agent_session_id
           ) t on t.agent_session_id = s.id
           ${scope.sql ? `where${scope.sql.slice(4)}` : ""}
           order by coalesce(s.completed_at, s.updated_at) desc
           limit ?`,
        )
        .all(...scope.params, limit) as UsageSessionRow[];
    });
  }

  /**
   * Recent paid non-agent-loop events — tool / caption / embedding / decision (spec §7.1
   * table 6), newest first. Optionally scoped to an agent's account prefixes
   * (spec CONSOLE-MULTI-AGENT §9).
   */
  getUsageRecentToolCalls(limit: number, opts: UsageViewScope = {}): UsageEventRowWithChannel[] {
    const scope = this.usageViewScopeClause(opts, "e.timeline_key");
    return this.read((db) => {
      // Left-join the cached room label so the console shows `Name (Space)` rather than
      // a raw timeline key; `channel_label` falls back to the key, and is null only when
      // the event has no timeline_key at all (background caption/embedding).
      return db
        .prepare(
          `select e.*, coalesce(m.display_name, e.timeline_key) as channel_label
             from usage_events e
             left join room_metadata m on m.timeline_key = e.timeline_key
             where e.class in ('tool', 'caption', 'embedding', 'decision')${scope.sql}
             order by e.ts desc limit ?`,
        )
        .all(...scope.params, limit) as UsageEventRowWithChannel[];
    });
  }

  /**
   * Per-actor spend leaderboard over `[since, now)` (spec §7.1 leaderboard tab). The
   * console renders this as a humans-only ranking plus a separate "System & self"
   * block, so two attribution models are returned side by side:
   *
   * - **users** — real humans, attributed by `trigger_sender_id`, ranked contiguously
   *   1..N by spend (zero-spend excluded). Up to `limit` are returned so the console can
   *   paginate to the lowest non-zero spender.
   * - **systemActors** — non-human/self workloads, attributed by `session_type`
   *   (summarize+condense → Summarization, diary → Diary, proactive → Proactive). These
   *   carry a `comparisonRank` = where each *would* place if it were a user. Keyed on
   *   session_type (not sender) because that spend is split across the synthetic `system`
   *   sender AND null-sender tool rows — only the type captures it whole.
   *
   * Background caption/embedding (null session_type AND null sender) belong to neither
   * list but still count in `grandTotal` (the share denominator). `series` (for the
   * sub-period card averages) is computed only for carded entries — the top
   * {@link CARD_COUNT} users plus every system actor — to keep the payload small.
   */
  getUsageLeaderboard(
    since: number,
    now: number,
    bucketMs: number,
    limit: number,
    opts: UsageViewScope = {},
  ): UsageLeaderboard {
    // Agent scope (spec CONSOLE-MULTI-AGENT §9) — applied to every sub-query below,
    // including `grandTotal` (the share denominator matches the filtered Total card).
    const scope = this.usageViewScopeClause(opts);
    // Non-human/self session types, and the display label each maps to.
    const SYSTEM_TYPES = ["summarize", "condense", "diary", "proactive"] as const;
    const SYSTEM_PLACEHOLDERS = SYSTEM_TYPES.map(() => "?").join(", ");
    const ACTOR_CASE =
      "case session_type when 'summarize' then 'Summarization' when 'condense' then 'Summarization' " +
      "when 'diary' then 'Diary' when 'proactive' then 'Proactive' end";
    // How many top users / system actors get a sparkline series.
    const CARD_COUNT = 10;
    return this.read((db) => {
      // Human users: attributed by sender, with system session types excluded (coalesce
      // so a null-type-but-has-sender row still counts as human). Non-zero only, ordered
      // by spend; capped at `limit` for pagination. Display name resolved per-row from the
      // most-recent non-null name on agent_sessions (the ledger only stores the id).
      const users = db
        .prepare(
          `with top as (
             select trigger_sender_id as senderId,
                    coalesce(sum(cost_usd), 0) as total,
                    count(*) as events,
                    count(distinct agent_session_id) as sessions,
                    min(ts) as firstTs,
                    max(ts) as lastTs
               from usage_events
              where ts >= ?${scope.sql} and trigger_sender_id is not null
                and coalesce(session_type, '') not in (${SYSTEM_PLACEHOLDERS})
              group by trigger_sender_id
             having coalesce(sum(cost_usd), 0) > 0
              order by total desc
              limit ?
           )
           select top.senderId, top.total, top.events, top.sessions, top.firstTs, top.lastTs,
                  (select s.trigger_sender_display_name
                     from agent_sessions s
                    where s.trigger_sender_id = top.senderId
                      and s.trigger_sender_display_name is not null
                    order by coalesce(s.completed_at, s.updated_at) desc
                    limit 1) as displayName
             from top
            order by top.total desc`,
        )
        .all(since, ...scope.params, ...SYSTEM_TYPES, limit) as Array<{
        senderId: string;
        total: number;
        events: number;
        sessions: number;
        firstTs: number;
        lastTs: number;
        displayName: string | null;
      }>;

      // System actors: attributed by session_type, collapsed to the display label.
      const actors = db
        .prepare(
          `select ${ACTOR_CASE} as actorKey,
                  coalesce(sum(cost_usd), 0) as total,
                  count(*) as events,
                  count(distinct agent_session_id) as sessions,
                  min(ts) as firstTs,
                  max(ts) as lastTs
             from usage_events
            where ts >= ?${scope.sql} and session_type in (${SYSTEM_PLACEHOLDERS})
            group by actorKey
           having coalesce(sum(cost_usd), 0) > 0
            order by total desc`,
        )
        .all(since, ...scope.params, ...SYSTEM_TYPES) as Array<{
        actorKey: string;
        total: number;
        events: number;
        sessions: number;
        firstTs: number;
        lastTs: number;
      }>;

      // Grand total over EVERY event in the window (incl. non-attributable) — the share
      // denominator, matching the Total-spend card.
      const grandTotal = (
        db
          .prepare(`select coalesce(sum(cost_usd), 0) as t from usage_events where ts >= ?${scope.sql}`)
          .get(since, ...scope.params) as {
          t: number;
        }
      ).t;

      // Per-(sender, bucket) spend for the carded users, feeding each card's sub-period
      // averages (`buildSpendAverages` re-bins these). `cast(... as integer)` forces an
      // integer FLOOR (a bound numeric `?` makes `ts / ?` float in SQLite).
      const seriesBySender = new Map<string, UsageLeaderboardSeriesPoint[]>();
      const cardSenderIds = users.slice(0, CARD_COUNT).map((u) => u.senderId);
      if (cardSenderIds.length > 0) {
        const placeholders = cardSenderIds.map(() => "?").join(", ");
        const rows = db
          .prepare(
            `select trigger_sender_id as senderId,
                    cast(ts / ? as integer) * ? as bucket,
                    coalesce(sum(cost_usd), 0) as cost
               from usage_events
              where ts >= ?${scope.sql} and trigger_sender_id in (${placeholders})
                and coalesce(session_type, '') not in (${SYSTEM_PLACEHOLDERS})
              group by senderId, bucket
              order by bucket asc`,
          )
          .all(bucketMs, bucketMs, since, ...scope.params, ...cardSenderIds, ...SYSTEM_TYPES) as Array<{
          senderId: string;
          bucket: number;
          cost: number;
        }>;
        for (const r of rows) {
          const list = seriesBySender.get(r.senderId) ?? [];
          list.push({ bucket: r.bucket, cost: r.cost });
          seriesBySender.set(r.senderId, list);
        }
      }

      // Per-(actor, bucket) spend for every system actor (there are at most three).
      const seriesByActor = new Map<string, UsageLeaderboardSeriesPoint[]>();
      if (actors.length > 0) {
        const rows = db
          .prepare(
            `select ${ACTOR_CASE} as actorKey,
                    cast(ts / ? as integer) * ? as bucket,
                    coalesce(sum(cost_usd), 0) as cost
               from usage_events
              where ts >= ?${scope.sql} and session_type in (${SYSTEM_PLACEHOLDERS})
              group by actorKey, bucket
              order by bucket asc`,
          )
          .all(bucketMs, bucketMs, since, ...scope.params, ...SYSTEM_TYPES) as Array<{
          actorKey: string;
          bucket: number;
          cost: number;
        }>;
        for (const r of rows) {
          const list = seriesByActor.get(r.actorKey) ?? [];
          list.push({ bucket: r.bucket, cost: r.cost });
          seriesByActor.set(r.actorKey, list);
        }
      }

      // Reference stats over the non-zero human users (the System & self cards).
      const totals = users.map((u) => u.total);
      const count = totals.length;
      const average = count > 0 ? totals.reduce((s, v) => s + v, 0) / count : 0;
      // `totals` is already sorted descending, so the middle element(s) give the median.
      let median = 0;
      if (count > 0) {
        const mid = Math.floor(count / 2);
        median = count % 2 === 1 ? totals[mid] : (totals[mid - 1] + totals[mid]) / 2;
      }

      const userEntries: UsageLeaderboardUser[] = users.map((u, i) => ({
        senderId: u.senderId,
        displayName: u.displayName,
        kind: "user",
        rank: i + 1,
        total: u.total,
        events: u.events,
        sessions: u.sessions,
        firstTs: u.firstTs,
        lastTs: u.lastTs,
        series: seriesBySender.get(u.senderId) ?? [],
      }));

      // comparisonRank = where this actor would sit in the human ranking: one past the
      // number of users who outspent it. `users` is sorted descending.
      const systemEntries: UsageLeaderboardUser[] = actors.map((a) => ({
        senderId: a.actorKey,
        displayName: a.actorKey,
        kind: "system",
        comparisonRank: users.filter((u) => u.total > a.total).length + 1,
        total: a.total,
        events: a.events,
        sessions: a.sessions,
        firstTs: a.firstTs,
        lastTs: a.lastTs,
        series: seriesByActor.get(a.actorKey) ?? [],
      }));

      return {
        now,
        bucketMs,
        grandTotal,
        userStats: { count, average, median },
        users: userEntries,
        systemActors: systemEntries,
      };
    });
  }

  setCaptionStatus(assetId: string, status: string, error?: string): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `update media_assets set caption_status = ?${error ? ", caption_error = ?" : ""}, updated_at = ? where id = ?`,
      ).run(...(error ? [status, error, Date.now(), assetId] : [status, Date.now(), assetId]));
    });
  }

  resetStaleCaptions(): Promise<number> {
    return this.write((db) => {
      const result = db.prepare(
        `update media_assets set caption_status = 'pending', updated_at = ?
         where caption_status = 'processing'`,
      ).run(Date.now());
      return result.changes;
    });
  }

  countPendingCaptions(eventIds: string[]): number {
    if (eventIds.length === 0) return 0;
    return this.read((db) => {
      let total = 0;
      const batchSize = 500;
      for (let i = 0; i < eventIds.length; i += batchSize) {
        const batch = eventIds.slice(i, i + batchSize);
        const placeholders = batch.map(() => "?").join(", ");
        const row = db.prepare(
          `select count(*) as remaining from media_assets
           where event_id in (${placeholders})
             and caption_status in ('pending', 'processing')
             and media_type in ('image', 'video', 'audio')`,
        ).get(...batch) as { remaining: number };
        total += row.remaining;
      }
      return total;
    });
  }

  getMediaAssetsForTriggerGroup(triggerEventId: string): MediaAssetRow[] {
    return this.read((db) => {
      return db.prepare(
        `select ma.* from media_assets ma
         where ma.event_id in (
           select id from timeline_events where trigger_group_id = ?
         )
         and ma.media_type in ('image', 'video', 'audio')
         and ma.download_status = 'complete'
         order by ma.event_id, ma.role, ma.source_index`,
      ).all(triggerEventId) as MediaAssetRow[];
    });
  }

  /**
   * Yotsuba helpers (ARCHITECTURE.md §7f)
   *
   * Look up an existing yotsuba link_previews row by canonical URL across all
   * events. Used by the enrichment worker to reuse capture data when a reply
   * context refers to a URL that was already enriched on another event.
   */
  getYotsubaPreviewByUrl(url: string, timelineKey?: string): { row: LinkPreviewRow; assets: MediaAssetRow[] } | null {
    return this.read((db) => {
      let row: LinkPreviewRow | undefined;
      if (timelineKey) {
        row = db
          .prepare(
            `select lp.* from link_previews lp
             join timeline_events te on te.id = lp.event_id
             where lp.url = ? and lp.source_kind = 'yotsuba'
             and lp.fetch_status = 'complete'
             and te.timeline_key = ?
             order by lp.created_at desc limit 1`,
          )
          .get(url, timelineKey) as LinkPreviewRow | undefined;
      } else {
        row = db
          .prepare(
            `select * from link_previews
             where url = ? and source_kind = 'yotsuba'
             and fetch_status = 'complete'
             order by created_at desc limit 1`,
          )
          .get(url) as LinkPreviewRow | undefined;
      }
      if (!row) return null;
      const assets = db
        .prepare(`select * from media_assets where link_preview_id = ?`)
        .all(row.id) as MediaAssetRow[];
      return { row, assets };
    });
  }

  /**
   * Return all yotsuba link_previews rows (message + reply contexts) for events
   * whose trigger_group_id equals triggerEventId, together with their associated
   * media_assets. Used by the trigger upgrade and by the context builder's
   * yotsuba image-block lane.
   */
  getYotsubaPreviewsForTriggerGroup(triggerEventId: string): Array<{
    row: LinkPreviewRow;
    assets: MediaAssetRow[];
  }> {
    return this.read((db) => {
      const rows = db
        .prepare(
          // Spec §6.4 group order: the trigger message's own refs, then its
          // reply-context refs, then the other grouped events chronologically,
          // each with its message refs before its reply-context refs; refs in
          // order of appearance within a body.
          `select lp.* from link_previews lp
           join timeline_events te on te.id = lp.event_id
           where lp.source_kind = 'yotsuba'
             and lp.fetch_status = 'complete'
             and te.trigger_group_id = ?
           order by case when te.id = ? then 0 else 1 end,
                    te.timestamp, te.received_at, te.id,
                    case when lp.context = 'message' then 0 else 1 end,
                    lp.preview_index`,
        )
        .all(triggerEventId, triggerEventId) as LinkPreviewRow[];
      if (rows.length === 0) return [];
      const previewIds = rows.map((r) => r.id);
      const placeholders = previewIds.map(() => "?").join(",");
      const assets = db
        .prepare(`select * from media_assets where link_preview_id in (${placeholders})`)
        .all(...previewIds) as MediaAssetRow[];
      const assetsByPreview = new Map<string, MediaAssetRow[]>();
      for (const a of assets) {
        if (!a.link_preview_id) continue;
        let arr = assetsByPreview.get(a.link_preview_id);
        if (!arr) { arr = []; assetsByPreview.set(a.link_preview_id, arr); }
        arr.push(a);
      }
      return rows.map((row) => ({ row, assets: assetsByPreview.get(row.id) ?? [] }));
    });
  }

  /**
   * Atomically write the results of a yotsuba trigger upgrade for one trigger
   * group: update payload_json on existing link_previews rows, insert new
   * media_assets, and flip specified asset caption_status from 'deferred' to
   * 'pending'. Single-writer queue.
   */
  writeYotsubaUpgrade(
    payloadUpdates: Array<{ previewId: string; newPayloadJson: string }>,
    newAssets: MediaAssetRow[],
    flipAssetIds: string[],
  ): Promise<void> {
    return this.write((db) => {
      const now = Date.now();
      for (const { previewId, newPayloadJson } of payloadUpdates) {
        db.prepare(
          `update link_previews set payload_json = ? where id = ?`,
        ).run(newPayloadJson, previewId);
      }
      const insertAsset = db.prepare(
        `insert or replace into media_assets (
          id, event_id, role, source_index, link_preview_id, local_path,
          mime_type, media_type, size_bytes, width, height, duration_seconds,
          original_filename, content_hash, caption, caption_model,
          caption_status, caption_error, caption_attempts,
          download_status, download_error, created_at, updated_at
        ) values (
          @id, @eventId, @role, @sourceIndex, @linkPreviewId, @localPath,
          @mimeType, @mediaType, @sizeBytes, @width, @height, @durationSeconds,
          @originalFilename, @contentHash, @caption, @captionModel,
          @captionStatus, @captionError, @captionAttempts,
          @downloadStatus, @downloadError, @createdAt, @updatedAt
        )`,
      );
      for (const ma of newAssets) {
        insertAsset.run({
          id: ma.id,
          eventId: ma.event_id,
          role: ma.role,
          sourceIndex: ma.source_index ?? null,
          linkPreviewId: ma.link_preview_id ?? null,
          localPath: ma.local_path ?? null,
          mimeType: ma.mime_type ?? null,
          mediaType: ma.media_type,
          sizeBytes: ma.size_bytes ?? null,
          width: ma.width ?? null,
          height: ma.height ?? null,
          durationSeconds: ma.duration_seconds ?? null,
          originalFilename: ma.original_filename ?? null,
          contentHash: ma.content_hash ?? null,
          caption: ma.caption ?? null,
          captionModel: ma.caption_model ?? null,
          captionStatus: ma.caption_status,
          captionError: ma.caption_error ?? null,
          captionAttempts: ma.caption_attempts ?? 0,
          downloadStatus: ma.download_status,
          downloadError: ma.download_error ?? null,
          createdAt: ma.created_at,
          updatedAt: ma.updated_at ?? ma.created_at,
        });
      }
      if (flipAssetIds.length > 0) {
        const placeholders = flipAssetIds.map(() => "?").join(",");
        db.prepare(
          `update media_assets set caption_status = 'pending', updated_at = ?
           where id in (${placeholders}) and caption_status = 'deferred'`,
        ).run(now, ...flipAssetIds);
      }
    });
  }

  /**
   * The durable trigger-group membership: the ids of every timeline event whose
   * `trigger_group_id` column names this trigger (written by {@link setTriggerGroup}).
   * Mirrors {@link getMediaAssetsForTriggerGroup}'s key. Synchronous (`read`). Used by
   * the context builder to reconstruct a trigger group whose in-memory
   * `groupedEventIds` was lost — e.g. a resume that re-read the trigger from
   * `event_json` (provider-hold group only), dropping backward-lookback members
   * (FOLLOWUP-FOLDING review #2).
   */
  getTriggerGroupMemberIds(triggerEventId: string): string[] {
    return this.read((db) => {
      const rows = db.prepare(
        `select id from timeline_events where trigger_group_id = ?`,
      ).all(triggerEventId) as Array<{ id: string }>;
      return rows.map((r) => r.id);
    });
  }

  // ── Metadata key-value accessors ──────────────────────────────────

  getMetadata(key: string): string | null {
    const row = this.read((db) =>
      db.prepare(`select value from metadata where key = ?`).get(key) as
        | { value: string }
        | undefined,
    );
    return row ? row.value : null;
  }

  setMetadata(key: string, value: string): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert into metadata (key, value, updated_at)
         values (?, ?, ?)
         on conflict(key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      ).run(key, value, Date.now());
    });
  }

  // ── Exclusive-cursor timeline query ───────────────────────────────

  /**
   * Like getTimelineEventsForContext, but the cursor event is EXCLUDED
   * (id > cursor, not id >=). Used when the cursor event is covered by a
   * summary and must not also render raw.
   *
   * **Fallback on missing cursor (invariant violation):** When the cursor event
   * is not found in `timeline_events`, this method falls back to
   * `getTimelineEvents()` (recent events, no cursor filtering). This is
   * intentional degradation — throwing would be worse than degraded rendering,
   * since the missing cursor requires data corruption or an out-of-order delete
   * to trigger. However, the fallback may return events that are already covered
   * by a summary, potentially causing double-rendering (an event appears both in
   * the summary layer and as a raw event). The warning log emitted in this path
   * is the primary signal for investigation. Callers should not rely on the
   * returned events being disjoint from summary coverage when the warning fires.
   */
  getTimelineEventsAfter(
    timelineKey: string,
    afterEventId: string,
    limit = 1000,
  ): CanonicalChatEvent[] {
    const cursor = this.getEventCursor(timelineKey, afterEventId);
    if (!cursor) {
      if (this.logger) {
        this.logger.warn(
          "getTimelineEventsAfter: cursor event not found, falling back to recent events",
          { timelineKey, afterEventId },
        );
      }
      return this.getTimelineEvents(timelineKey, limit);
    }

    const rows = this.read((db) =>
      db
        .prepare(
          `select event_json
           from timeline_events
           where timeline_key = @timelineKey
             and timestamp >= @timestamp
             and (
               timestamp > @timestamp
               or (timestamp = @timestamp and received_at > @receivedAt)
               or (timestamp = @timestamp and received_at = @receivedAt and id > @id)
             )
           order by timestamp asc, received_at asc, id asc
           limit @limit`,
        )
        .all({
          timelineKey,
          timestamp: cursor.timestamp,
          receivedAt: cursor.receivedAt,
          id: cursor.id,
          limit,
        }) as Array<{ event_json: string }>,
    );
    return rows.map((row) => JSON.parse(row.event_json) as CanonicalChatEvent);
  }

  getEventCursor(timelineKey: string, eventId: string): TimelineCursor | undefined {
    const row = this.read((db) =>
      db
        .prepare(
          `select timestamp, received_at, id from timeline_events
           where timeline_key = ? and id = ?`,
        )
        .get(timelineKey, eventId) as
        | { timestamp: number; received_at: number; id: string }
        | undefined,
    );
    return row ? { timestamp: row.timestamp, receivedAt: row.received_at, id: row.id } : undefined;
  }

  /**
   * Events within the inclusive cursor range [start, end], ordered by
   * (timestamp, received_at, id) ascending. IDs are not chronologically
   * sortable, so callers resolve to cursors first.
   */
  getTimelineEventsBetween(
    timelineKey: string,
    start: TimelineCursor,
    end: TimelineCursor,
  ): CanonicalChatEvent[] {
    const rows = this.read((db) =>
      db
        .prepare(
          `select event_json
           from timeline_events
           where timeline_key = @timelineKey
             and timestamp >= @startTs and timestamp <= @endTs
             and (
               timestamp > @startTs
               or (timestamp = @startTs and received_at > @startRcv)
               or (timestamp = @startTs and received_at = @startRcv and id >= @startId)
             )
             and (
               timestamp < @endTs
               or (timestamp = @endTs and received_at < @endRcv)
               or (timestamp = @endTs and received_at = @endRcv and id <= @endId)
             )
           order by timestamp asc, received_at asc, id asc`,
        )
        .all({
          timelineKey,
          startTs: start.timestamp,
          startRcv: start.receivedAt,
          startId: start.id,
          endTs: end.timestamp,
          endRcv: end.receivedAt,
          endId: end.id,
        }) as Array<{ event_json: string }>,
    );
    return rows.map((row) => JSON.parse(row.event_json) as CanonicalChatEvent);
  }

  // ── Summary queries ───────────────────────────────────────────────

  /**
   * Candidate summaries for context selection: status in (complete,
   * truncated), ordered by earliest_timestamp ASC, level DESC, id ASC. The
   * level DESC tie-break matters: a level-N summary inherits earliest_timestamp
   * from its first child, so the greedy highest-level selection must see the
   * parent before its same-timestamp children or the children win coverage and
   * the parent is skipped (nondeterministically, since SQLite tie order is
   * unstable). id ASC makes the order fully deterministic. When beforeTimestamp
   * is set, only summaries whose coverage ends at or before it (inclusive).
   * The inclusive bound prevents a coverage gap when a summary's
   * latestTimestamp exactly equals an event's timestamp (millisecond
   * collision from Matrix batch sends — §6).
   */
  getSummaryCandidates(timelineKey: string, beforeTimestamp?: number): Summary[] {
    const rows = this.read((db) => {
      if (beforeTimestamp != null) {
        return db
          .prepare(
            `select * from summaries
             where timeline_key = ? and status in ('complete', 'truncated')
               and latest_timestamp <= ?
             order by earliest_timestamp asc, level desc, id asc`,
          )
          .all(timelineKey, beforeTimestamp) as SummaryRow[];
      }
      return db
        .prepare(
          `select * from summaries
           where timeline_key = ? and status in ('complete', 'truncated')
           order by earliest_timestamp asc, level desc, id asc`,
        )
        .all(timelineKey) as SummaryRow[];
    });
    return rows.map(mapSummaryRow);
  }

  /**
   * All summaries (every level, status complete/truncated) overlapping the inclusive
   * window [start, end] across a room set (undefined = all rooms), for `recap`'s
   * coverage selection (§9e). Overlap = latest_timestamp >= start AND
   * earliest_timestamp <= end. Ordered by timeline_key then earliest_timestamp
   * (ties broken by level DESC, id ASC for deterministic coverage selection).
   */
  getSummariesInWindow(opts: {
    timelineKeys?: string[];
    start: number;
    end: number;
  }): Summary[] {
    // An empty timelineKeys array means "match nothing" — visibility has excluded every
    // requested room. Return empty immediately rather than running an unfiltered query.
    if (opts.timelineKeys !== undefined && opts.timelineKeys.length === 0) return [];
    const rows = this.read((db) => {
      const where: string[] = [
        "status in ('complete', 'truncated')",
        "latest_timestamp >= @start",
        "earliest_timestamp <= @end",
      ];
      const params: Record<string, unknown> = { start: opts.start, end: opts.end };
      if (opts.timelineKeys && opts.timelineKeys.length > 0) {
        const keys = opts.timelineKeys.map((k, i) => {
          params[`tk${i}`] = k;
          return `@tk${i}`;
        });
        where.push(`timeline_key in (${keys.join(", ")})`);
      }
      return db
        .prepare(
          `select * from summaries where ${where.join(" and ")}
           order by timeline_key asc, earliest_timestamp asc, level desc, id asc`,
        )
        .all(params) as SummaryRow[];
    });
    return rows.map(mapSummaryRow);
  }

  getSummaryById(id: string, timelineKey?: string): Summary | undefined {
    const row = this.read((db) => {
      if (timelineKey) {
        return db
          .prepare(`select * from summaries where id = ? and timeline_key = ?`)
          .get(id, timelineKey) as SummaryRow | undefined;
      }
      return db.prepare(`select * from summaries where id = ?`).get(id) as SummaryRow | undefined;
    });
    return row ? mapSummaryRow(row) : undefined;
  }

  /**
   * Level-N summary IDs already condensed into a completed (or best-effort
   * `truncated`) level-(N+1) summary — i.e. they appear as a `parent_id` of
   * such a higher-level summary (spec SUMMARIZATION-JOB-INPUT-INTEGRITY §3.2,
   * Fix A). These are no longer condensation candidates: re-condensing a range
   * already represented one level up is pure duplicate work and the trigger
   * behind the field case (Defect A). Lineage-keyed (not timestamp-overlap),
   * so it survives the producing job row being pruned and also suppresses
   * re-condensation under a manually inserted / out-of-band higher-level
   * summary. `truncated` higher summaries count toward the covered set (open
   * question A1 resolved: the range IS represented; re-condensing it is the
   * same waste). Pure read.
   */
  getCondensedSummaryIds(timelineKey: string, level: number): Set<string> {
    const rows = this.read((db) =>
      db
        .prepare(
          `select distinct sp.parent_id as id
             from summary_parents sp
             join summaries child on child.id = sp.parent_id
             join summaries higher on higher.id = sp.summary_id
            where child.timeline_key = ?
              and child.level = ?
              and higher.level = ?
              and higher.status in ('complete', 'truncated')`,
        )
        .all(timelineKey, level, level + 1) as Array<{ id: string }>,
    );
    return new Set(rows.map((r) => r.id));
  }

  /** Summaries at a given level, status in (complete, truncated), ordered by earliest_timestamp ASC (ties broken by id). */
  getSummariesByLevel(timelineKey: string, level: number): Summary[] {
    const rows = this.read((db) =>
      db
        .prepare(
          `select * from summaries
           where timeline_key = ? and level = ? and status in ('complete', 'truncated')
           order by earliest_timestamp asc, id asc`,
        )
        .all(timelineKey, level) as SummaryRow[],
    );
    return rows.map(mapSummaryRow);
  }

  /**
   * Summaries in the inclusive earliest_timestamp range bounded by two summary
   * IDs (resolved internally), ordered by earliest_timestamp ASC (tie-broken by id).
   * When `level` is provided, only summaries at that level are returned.
   */
  getSummariesBetween(timelineKey: string, startId: string, endId: string, level?: number): Summary[] {
    const start = this.getSummaryById(startId, timelineKey);
    const end = this.getSummaryById(endId, timelineKey);
    if (!start || !end) return [];

    // Precondition: boundary summaries must have a status that passes the range
    // query's `status in ('complete', 'truncated')` filter. A superseded boundary
    // would be found here (getSummaryById has no status filter) but excluded from
    // the range results, silently producing incomplete output.
    const validStatuses = new Set<string>(["complete", "truncated"]);
    if (!validStatuses.has(start.status)) {
      throw new Error(
        `getSummariesBetween: start boundary summary "${startId}" has status "${start.status}" ` +
        `which is excluded by the range query (requires 'complete' or 'truncated')`,
      );
    }
    if (!validStatuses.has(end.status)) {
      throw new Error(
        `getSummariesBetween: end boundary summary "${endId}" has status "${end.status}" ` +
        `which is excluded by the range query (requires 'complete' or 'truncated')`,
      );
    }
    const levelFilter = level != null ? "and level = @level" : "";
    const rows = this.read((db) =>
      db
        .prepare(
          `select * from summaries
           where timeline_key = @timelineKey and status in ('complete', 'truncated')
             ${levelFilter}
             and earliest_timestamp >= @startTs and earliest_timestamp <= @endTs
             and (
               earliest_timestamp > @startTs
               or (earliest_timestamp = @startTs and id >= @startId)
             )
             and (
               earliest_timestamp < @endTs
               or (earliest_timestamp = @endTs and id <= @endId)
             )
           order by earliest_timestamp asc, id asc`,
        )
        .all({
          timelineKey,
          ...(level != null ? { level } : {}),
          startTs: start.earliestTimestamp,
          startId: start.id,
          endTs: end.earliestTimestamp,
          endId: end.id,
        }) as SummaryRow[],
    );
    return rows.map(mapSummaryRow);
  }

  /**
   * The (timestamp, received_at, id) cursor of a summary's earliest covered raw
   * event, resolved through the lineage tables: a recursive ordinal-0 walk down
   * `summary_parents` to the chronologically-first level-1 descendant, then its
   * ordinal-0 `summary_events` row. Undefined when lineage is missing or the
   * event row itself is gone (e.g. retention-deleted).
   */
  getSummaryEarliestEventCursor(timelineKey: string, summaryId: string): TimelineCursor | undefined {
    const row = this.read((db) =>
      db
        .prepare(
          `with recursive chain(summary_id) as (
             select @summaryId
             union all
             select sp.parent_id from summary_parents sp
               join chain on sp.summary_id = chain.summary_id
              where sp.ordinal = 0
           )
           -- CROSS JOIN pins chain as the outer loop and the unary + keeps
           -- ordinal off the index choice, so each step seeks the summary_events
           -- PK; left to itself the planner builds an automatic index over the
           -- whole table on every call.
           select se.event_id as event_id from chain
             cross join summary_events se on se.summary_id = chain.summary_id
            where +se.ordinal = 0
            limit 1`,
        )
        .get({ summaryId }) as { event_id: string } | undefined,
    );
    if (!row) return undefined;
    return this.getEventCursor(timelineKey, row.event_id);
  }

  /**
   * True when at least one raw timeline event exists strictly BETWEEN two
   * summaries' coverage — i.e. after `prev`'s last covered event and before
   * `next`'s first covered event. This is the contiguity test behind the
   * summary-layer coverage cursor (§9b, `makeContiguityProbe`): the cursor may
   * advance across `next` only when nothing un-covered would be skipped.
   * Bounds resolve to full (timestamp, received_at, id) cursors via
   * `prev.latestEventId` and `next`'s lineage (or its in-memory
   * `earliestEventId` for synthesized placeholders); when a bound cannot be
   * resolved (lineage absent, or the event row retention-deleted), it degrades
   * to a timestamp-only INCLUSIVE bound — for the start bound `timestamp >=
   * prev.latestTimestamp`, for the end bound `timestamp <=
   * next.earliestTimestamp` — so collision-adjacent events (including a
   * surviving same-millisecond sibling of a deleted boundary event) count as
   * "between" and the cursor stops rather than silently skipping them. This
   * errs in the no-drop direction: an event at exactly the boundary timestamp
   * that prev actually covered stalls the cursor at prev and double-renders
   * (layer + raw) until retention removes it — degraded but safe; the
   * alternative (exclusive start) would let an un-covered same-ms sibling
   * slip behind the cursor and vanish from context.
   */
  hasEventsBetweenSummaries(timelineKey: string, prev: Summary, next: Summary): boolean {
    const after = this.getEventCursor(timelineKey, prev.latestEventId);
    const before = next.earliestEventId
      ? this.getEventCursor(timelineKey, next.earliestEventId)
      : this.getSummaryEarliestEventCursor(timelineKey, next.id);
    const afterCond = after
      ? `(timestamp > @aTs
          or (timestamp = @aTs and received_at > @aRcv)
          or (timestamp = @aTs and received_at = @aRcv and id > @aId))`
      : `timestamp >= @aTs`;
    const beforeCond = before
      ? `(timestamp < @bTs
          or (timestamp = @bTs and received_at < @bRcv)
          or (timestamp = @bTs and received_at = @bRcv and id < @bId))`
      : `timestamp <= @bTs`;
    const row = this.read((db) =>
      db
        .prepare(
          // The plain timestamp bounds are implied by the cursor predicates but
          // are the only range SQLite can seek on (it does not derive one from
          // the OR form); without them every probe scans the whole timeline.
          // The same redundant bound is on every cursor query in this file.
          `select 1 as hit from timeline_events
           where timeline_key = @timelineKey
             and timestamp >= @aTs and timestamp <= @bTs
             and ${afterCond} and ${beforeCond}
           limit 1`,
        )
        .get({
          timelineKey,
          aTs: after?.timestamp ?? prev.latestTimestamp,
          ...(after ? { aRcv: after.receivedAt, aId: after.id } : {}),
          bTs: before?.timestamp ?? next.earliestTimestamp,
          ...(before ? { bRcv: before.receivedAt, bId: before.id } : {}),
        }) as { hit: number } | undefined,
    );
    return row != null;
  }

  /** True if any summary at level >= minLevel falls between two timestamps (inclusive). */
  hasSummaryBetween(
    timelineKey: string,
    minLevel: number,
    afterTimestamp: number,
    beforeTimestamp: number,
  ): boolean {
    const row = this.read((db) =>
      db
        .prepare(
          `select 1 from summaries
           where timeline_key = ? and level >= ? and status in ('complete', 'truncated')
             and earliest_timestamp >= ? and latest_timestamp <= ?
           limit 1`,
        )
        .get(timelineKey, minLevel, afterTimestamp, beforeTimestamp) as { 1: number } | undefined,
    );
    return row != null;
  }

  // ── Mirror worker support (spec MULTI-AGENT-SUPPORT §10b, Phase 5c) ──────

  /**
   * The earliest_timestamp of the first (oldest) summary on a donor timeline.
   * Used for inverse-topology eligibility: if the secondary's first event is
   * older than this, the secondary has history predating the donor's coverage
   * start and cannot be mirrored.
   */
  getFirstSummaryEarliestTimestamp(timelineKey: string): number | undefined {
    const row = this.read((db) =>
      db
        .prepare(
          `select min(earliest_timestamp) as ts from summaries
           where timeline_key = ? and level = 1 and status in ('complete', 'truncated')`,
        )
        .get(timelineKey) as { ts: number | null } | undefined,
    );
    return row?.ts ?? undefined;
  }

  /**
   * The latestTimestamp of the most recently mirrored L1 summary on the secondary
   * (where mirrored_from IS NOT NULL). Used by the sweep to find un-mirrored
   * donor summaries since the last mirror pass.
   */
  /**
   * The maximum summary level on a timeline, or undefined if no summaries.
   */
  getMaxSummaryLevel(timelineKey: string): number | undefined {
    const row = this.read((db) =>
      db
        .prepare(
          `select max(level) as lvl from summaries
           where timeline_key = ? and status in ('complete', 'truncated')`,
        )
        .get(timelineKey) as { lvl: number | null } | undefined,
    );
    return row?.lvl ?? undefined;
  }

  /**
   * All summaries on a timeline with the given status, ordered by
   * earliest_timestamp ASC (ties broken by level DESC, id ASC).
   */
  getSummariesByStatus(timelineKey: string, status: SummaryStatus): Summary[] {
    const rows = this.read((db) =>
      db
        .prepare(
          `select * from summaries where timeline_key = ? and status = ?
           order by earliest_timestamp asc, level desc, id asc`,
        )
        .all(timelineKey, status) as SummaryRow[],
    );
    return rows.map(mapSummaryRow);
  }

  /**
   * The most recent event on a timeline with timestamp <= beforeTimestamp.
   * Used as a latestEventId anchor for pre-join mirror summaries.
   */
  getLatestEventBeforeTimestamp(
    timelineKey: string,
    beforeTimestamp: number,
  ): { id: string } | undefined {
    return this.read((db) =>
      db
        .prepare(
          `select id from timeline_events
           where timeline_key = ? and timestamp <= ?
           order by timestamp desc, received_at desc, id desc
           limit 1`,
        )
        .get(timelineKey, beforeTimestamp) as { id: string } | undefined,
    );
  }

  /**
   * True if the timeline has at least one native (non-mirrored) summary.
   * Used for the one-way liveness flip: once this returns true, mirroring is
   * permanently off for this timeline.
   */
  hasNativeSummaries(timelineKey: string): boolean {
    const row = this.read((db) =>
      db
        .prepare(
          `select 1 from summaries where timeline_key = ? and mirrored_from is null limit 1`,
        )
        .get(timelineKey),
    );
    return row != null;
  }

  /**
   * Return the secondary's summary id that mirrors the given donor summary, or
   * undefined if not yet mirrored. Used for idempotency in the mirror sweep.
   */
  getMirroredSummaryIdByDonor(secondaryTimelineKey: string, donorSummaryId: string): string | undefined {
    const row = this.read((db) =>
      db
        .prepare(
          `select id from summaries where timeline_key = ? and mirrored_from = ? limit 1`,
        )
        .get(secondaryTimelineKey, donorSummaryId) as { id: string } | undefined,
    );
    return row?.id;
  }

  /**
   * External id + ordinal for events in a summary's lineage (`summary_events`).
   * Used by the mirror worker to translate donor event ids into secondary event
   * ids via `(provider, external_id)`.
   */
  getSummaryEventExternalIds(
    summaryId: string,
  ): Array<{ eventId: string; externalId: string | null; ordinal: number }> {
    return this.read((db) =>
      db
        .prepare(
          `select se.event_id, te.external_id, se.ordinal
             from summary_events se
             left join timeline_events te on te.id = se.event_id
            where se.summary_id = ?
            order by se.ordinal asc`,
        )
        .all(summaryId) as Array<{ eventId: string; externalId: string | null; ordinal: number }>,
    );
  }

  /**
   * Find a timeline event on a specific timeline by `(provider, external_id)`.
   * Used to translate donor lineage event ids into secondary event ids.
   */
  getEventByExternalIdOnTimeline(
    provider: string,
    externalId: string,
    timelineKey: string,
  ): { id: string } | undefined {
    return this.read((db) =>
      db
        .prepare(
          `select id from timeline_events
           where provider = ? and external_id = ? and timeline_key = ?
           limit 1`,
        )
        .get(provider, externalId, timelineKey) as { id: string } | undefined,
    );
  }

  /**
   * Ordered parent ids (donor-level child summaries) for a L2+ summary.
   * Used by the mirror worker to reconstruct the condensation tree.
   */
  getSummaryParentIds(summaryId: string): string[] {
    const rows = this.read((db) =>
      db
        .prepare(
          `select parent_id from summary_parents where summary_id = ? order by ordinal asc`,
        )
        .all(summaryId) as Array<{ parent_id: string }>,
    );
    return rows.map((r) => r.parent_id);
  }

  /**
   * All completed/truncated summaries on a timeline at a given level, ordered
   * ascending. Used by the mirror sweep to find L2+ trees to copy.
   */
  getAllCompletedSummariesByLevel(timelineKey: string, level: number): Summary[] {
    const rows = this.read((db) =>
      db
        .prepare(
          `select * from summaries
           where timeline_key = ? and level = ? and status in ('complete', 'truncated')
           order by earliest_timestamp asc, id asc`,
        )
        .all(timelineKey, level) as SummaryRow[],
    );
    return rows.map(mapSummaryRow);
  }

  /**
   * The earliest event timestamp on a timeline, or undefined if no events.
   * Used for the inverse-topology eligibility check.
   */
  getFirstEventTimestamp(timelineKey: string): number | undefined {
    const row = this.read((db) =>
      db
        .prepare(
          `select min(timestamp) as ts from timeline_events where timeline_key = ?`,
        )
        .get(timelineKey) as { ts: number | null } | undefined,
    );
    return row?.ts ?? undefined;
  }

  /**
   * The latest summary's latestTimestamp on a timeline at level 1, or undefined
   * if no L1 summaries. Used for liveness / coverage checks in the mirror sweep.
   */
  getLatestSummaryTimestamp(timelineKey: string): number | undefined {
    const row = this.read((db) =>
      db
        .prepare(
          `select max(latest_timestamp) as ts from summaries
           where timeline_key = ? and level = 1 and status in ('complete', 'truncated')`,
        )
        .get(timelineKey) as { ts: number | null } | undefined,
    );
    return row?.ts ?? undefined;
  }

  /**
   * Update the status of a summary row. Used by the mirror sweep to propagate
   * donor status changes (superseded/truncated) to mirror copies.
   */
  updateSummaryStatus(id: string, status: SummaryStatus): Promise<void> {
    return this.write((db) => {
      db.prepare(`update summaries set status = ? where id = ?`).run(status, id);
    });
  }

  /**
   * Insert a mirrored summary (no job row to mark complete). Like
   * `insertSummaryWithLineage` but sets `mirrored_from` and skips the job
   * update. For L1 mirrors: sets diary_status='pending' so the diary pool
   * writes an authentic entry from the secondary's own timeline.
   */
  insertMirroredSummary(insert: MirroredSummaryInsert): Promise<void> {
    return this.write((db) => {
      const now = Date.now();
      const diaryStatus = insert.level === 1 ? "pending" : null;
      db.prepare(
        `insert into summaries (
          id, timeline_key, level, content, earliest_timestamp, latest_timestamp,
          latest_event_id, event_count, token_count, model_id, status,
          backfill_job_id, generated_at, created_at, diary_status, diary_attempts,
          mirrored_from
        ) values (
          @id, @timelineKey, @level, @content, @earliestTimestamp, @latestTimestamp,
          @latestEventId, @eventCount, @tokenCount, @modelId, @status,
          null, @generatedAt, @createdAt, @diaryStatus, 0, @mirroredFrom
        )`,
      ).run({
        id: insert.id,
        timelineKey: insert.timelineKey,
        level: insert.level,
        content: insert.content,
        earliestTimestamp: insert.earliestTimestamp,
        latestTimestamp: insert.latestTimestamp,
        latestEventId: insert.latestEventId,
        eventCount: insert.eventCount,
        tokenCount: insert.tokenCount,
        modelId: insert.modelId,
        status: insert.status,
        generatedAt: insert.generatedAt,
        createdAt: now,
        diaryStatus,
        mirroredFrom: insert.mirroredFrom,
      });

      if (insert.eventIds && insert.eventIds.length > 0) {
        const stmt = db.prepare(
          `insert into summary_events (summary_id, event_id, ordinal) values (?, ?, ?)`,
        );
        insert.eventIds.forEach((eventId, ordinal) => stmt.run(insert.id, eventId, ordinal));
      }

      if (insert.parentIds && insert.parentIds.length > 0) {
        const stmt = db.prepare(
          `insert into summary_parents (summary_id, parent_id, ordinal) values (?, ?, ?)`,
        );
        insert.parentIds.forEach((parentId, ordinal) => stmt.run(insert.id, parentId, ordinal));
      }
    });
  }

  /**
   * Insert a summarization job for a timeline, bypassing the indexer's
   * isMirroredTimeline check. Used by the mirror worker's liveness fallback to
   * seed a native job when the donor is stalled (spec §10b donor-liveness).
   * Returns the new job id.
   */
  insertNativeSummarizationJobForMirroredTimeline(
    timelineKey: string,
    inputStartId: string,
    inputEndId: string,
    inputTokenCount: number,
    targetTokenCount: number,
    maxRetries: number,
  ): Promise<string> {
    const jobId = `sumjob_${nanoid(10)}`;
    return this.insertSummarizationJob({
      id: jobId,
      timelineKey,
      level: 1,
      inputStartId,
      inputEndId,
      inputTokenCount,
      targetTokenCount,
      maxRetries,
    }).then(() => jobId);
  }

  /**
   * Insert a completed/truncated summary, its lineage rows, and mark the source
   * job complete — all in one transaction. No floor is persisted (the coverage
   * cursor is derived from latest_event_id).
   */
  insertSummaryWithLineage(insert: SummaryInsert): Promise<void> {
    return this.readAndWrite((db) => {
      const hasEventIds = insert.eventIds != null && insert.eventIds.length > 0;
      const hasParentIds = insert.parentIds != null && insert.parentIds.length > 0;
      if (hasEventIds && hasParentIds) {
        throw new Error("Summary cannot have both eventIds and parentIds");
      }
      if (insert.level === 1 && !hasEventIds) {
        throw new Error("Level-1 summary must have eventIds");
      }
      if (insert.level > 1 && !hasParentIds) {
        throw new Error("Level 2+ summary must have parentIds");
      }
      const now = Date.now();
      // Diary queue (ARCHITECTURE.md §9c): every LEVEL-1 summary gets queued for a
      // diary entry, unconditionally (NOT gated on [diary].enabled — when the
      // feature is off the pool simply doesn't drain, so rows accumulate as
      // 'pending' and flush when it's turned on). Level 2+ summaries get NULL: the
      // diary is written from raw participation, never from condensed summaries.
      const diaryStatus = insert.level === 1 ? "pending" : null;
      db.prepare(
        `insert into summaries (
          id, timeline_key, level, content, earliest_timestamp, latest_timestamp,
          latest_event_id, event_count, token_count, model_id, status,
          backfill_job_id, generated_at, created_at, diary_status, diary_attempts
        ) values (
          @id, @timelineKey, @level, @content, @earliestTimestamp, @latestTimestamp,
          @latestEventId, @eventCount, @tokenCount, @modelId, @status,
          null, @generatedAt, @createdAt, @diaryStatus, 0
        )`,
      ).run({
        id: insert.id,
        timelineKey: insert.timelineKey,
        level: insert.level,
        content: insert.content,
        earliestTimestamp: insert.earliestTimestamp,
        latestTimestamp: insert.latestTimestamp,
        latestEventId: insert.latestEventId,
        eventCount: insert.eventCount,
        tokenCount: insert.tokenCount,
        modelId: insert.modelId,
        status: insert.status,
        generatedAt: insert.generatedAt,
        createdAt: now,
        diaryStatus,
      });

      if (insert.eventIds && insert.eventIds.length > 0) {
        const stmt = db.prepare(
          `insert into summary_events (summary_id, event_id, ordinal) values (?, ?, ?)`,
        );
        insert.eventIds.forEach((eventId, ordinal) => stmt.run(insert.id, eventId, ordinal));
      }

      if (insert.parentIds && insert.parentIds.length > 0) {
        const stmt = db.prepare(
          `insert into summary_parents (summary_id, parent_id, ordinal) values (?, ?, ?)`,
        );
        insert.parentIds.forEach((parentId, ordinal) => stmt.run(insert.id, parentId, ordinal));
      }

      // Same-level supersession (spec SUMMARY-LAYER-BUDGET §4): absorption job
      // landing P′ atomically supersedes the old parent P and the absorbed run
      // members (parentIds − P's original children). All three writes are inside
      // this transaction so selection, candidacy, and search exclusion are
      // immediate and consistent.
      if (insert.absorbedParentId) {
        const absorbedParentId = insert.absorbedParentId;
        // Get P's original children (the level-n summaries P was condensed from).
        const originalChildIds = new Set<string>(
          (db
            .prepare(`select parent_id from summary_parents where summary_id = ? order by ordinal asc`)
            .all(absorbedParentId) as Array<{ parent_id: string }>
          ).map((r) => r.parent_id),
        );
        // Run members = parentIds that are NOT P's original children.
        const runMemberIds = (insert.parentIds ?? []).filter((pid) => !originalChildIds.has(pid));
        // Mark P as superseded.
        db.prepare(`update summaries set status = 'superseded' where id = ?`).run(absorbedParentId);
        // Mark absorbed run members as superseded.
        if (runMemberIds.length > 0) {
          const placeholders = runMemberIds.map(() => "?").join(", ");
          db.prepare(`update summaries set status = 'superseded' where id in (${placeholders})`).run(
            ...runMemberIds,
          );
        }
      }

      const jobUpdate = db.prepare(
        `update summarization_jobs set status = 'complete', result_summary_id = ?, updated_at = ?
         where id = ?`,
      ).run(insert.id, now, insert.jobId);
      if (jobUpdate.changes !== 1) {
        throw new Error(
          `insertSummaryWithLineage: expected to update exactly 1 job row for "${insert.jobId}", ` +
          `but ${jobUpdate.changes} rows matched — rolling back`,
        );
      }
    });
  }

  // ── Summarization job queue ───────────────────────────────────────

  insertSummarizationJob(job: SummarizationJobInsert): Promise<void> {
    return this.write((db) => {
      const now = Date.now();
      db.prepare(
        `insert into summarization_jobs (
          id, timeline_key, level, status, priority, input_start_id, input_end_id,
          input_token_count, target_token_count, attempts, max_retries,
          absorbed_parent_id, input_child_ids, created_at, updated_at
        ) values (
          @id, @timelineKey, @level, 'pending', @priority, @inputStartId, @inputEndId,
          @inputTokenCount, @targetTokenCount, 0, @maxRetries,
          @absorbedParentId, @inputChildIds, @createdAt, @updatedAt
        )`,
      ).run({
        id: job.id,
        timelineKey: job.timelineKey,
        level: job.level,
        priority: job.priority ?? "background",
        inputStartId: job.inputStartId,
        inputEndId: job.inputEndId,
        inputTokenCount: job.inputTokenCount,
        targetTokenCount: job.targetTokenCount,
        maxRetries: job.maxRetries,
        absorbedParentId: job.absorbedParentId ?? null,
        inputChildIds: job.inputChildIds != null ? JSON.stringify(job.inputChildIds) : null,
        createdAt: now,
        updatedAt: now,
      });
    });
  }

  getSummarizationJobById(id: string): SummarizationJob | undefined {
    const row = this.read((db) =>
      db.prepare(`select * from summarization_jobs where id = ?`).get(id) as
        | SummarizationJobRow
        | undefined,
    );
    return row ? mapJobRow(row) : undefined;
  }

  /** Active (pending or processing) jobs for a timeline + level. */
  getActiveSummarizationJobs(timelineKey: string, level: number): SummarizationJob[] {
    const rows = this.read((db) =>
      db
        .prepare(
          `select * from summarization_jobs
           where timeline_key = ? and level = ? and status in ('pending', 'processing')
           order by created_at asc`,
        )
        .all(timelineKey, level) as SummarizationJobRow[],
    );
    return rows.map(mapJobRow);
  }

  /**
   * Terminally failed level-N jobs for a timeline. Drives the builder's
   * wait-or-omit failure placeholder (spec §7.2): a range whose job exhausted
   * retries with no salvageable draft renders as an explicit "couldn't
   * summarize" marker in the summary layer instead of silently dropping events.
   */
  getFailedSummarizationJobs(timelineKey: string, level: number): SummarizationJob[] {
    const rows = this.read((db) =>
      db
        .prepare(
          `select * from summarization_jobs
           where timeline_key = ? and level = ? and status = 'failed'
           order by created_at asc`,
        )
        .all(timelineKey, level) as SummarizationJobRow[],
    );
    return rows.map(mapJobRow);
  }

  /** All processing jobs for a timeline (any level). */
  getProcessingSummarizationJobs(timelineKey: string): SummarizationJob[] {
    const rows = this.read((db) =>
      db
        .prepare(
          `select * from summarization_jobs
           where timeline_key = ? and status = 'processing'
           order by created_at asc`,
        )
        .all(timelineKey) as SummarizationJobRow[],
    );
    return rows.map(mapJobRow);
  }

  /**
   * Claim the highest-priority, oldest pending job via CAS (pending →
   * processing). Priority order is the scheduler class ranking (spec §5.5):
   * an escalated job is claimed ahead of unrelated background work; FIFO
   * (created_at) within a class. The SAME transaction increments attempts
   * (first claim => attempts = 1), bounding crash-loops. Returns the claimed
   * job (post-update) or undefined.
   */
  claimNextSummarizationJob(): Promise<SummarizationJob | undefined> {
    return this.readAndWrite((db) => {
      const row = db
        .prepare(
          `select * from summarization_jobs
           where status = 'pending'
           order by case priority
                      when 'interactive' then 3
                      when 'proactive' then 2
                      when 'background' then 1
                      else 0
                    end desc,
                    created_at asc
           limit 1`,
        )
        .get() as SummarizationJobRow | undefined;
      if (!row) return undefined;
      const now = Date.now();
      const result = db
        .prepare(
          `update summarization_jobs
           set status = 'processing', attempts = attempts + 1, updated_at = ?
           where id = ? and status = 'pending'`,
        )
        .run(now, row.id);
      if (result.changes === 0) return undefined;
      return mapJobRow({ ...row, status: "processing", attempts: row.attempts + 1, updated_at: now });
    });
  }

  /**
   * Priority inheritance, job-row half (spec §5.5): raise a job's priority so
   * `claimNextSummarizationJob` picks it next and the worker admits its LLM
   * request at the waiter's class. Raise-only — a job already at or above the
   * requested class is left unchanged (escalation never demotes) — and only
   * non-terminal (pending/processing) rows are touched. Returns true when the
   * row was actually raised.
   */
  escalateSummarizationJob(jobId: string, priority: SummarizationJobPriority): Promise<boolean> {
    return this.write((db) => {
      const result = db
        .prepare(
          `update summarization_jobs
           set priority = @priority, updated_at = @now
           where id = @jobId
             and status in ('pending', 'processing')
             and (case priority
                    when 'interactive' then 3
                    when 'proactive' then 2
                    when 'background' then 1
                    else 0
                  end)
               < (case @priority
                    when 'interactive' then 3
                    when 'proactive' then 2
                    when 'background' then 1
                    else 0
                  end)`,
        )
        .run({ jobId, priority, now: Date.now() });
      return result.changes > 0;
    });
  }

  /** Set a job back to pending for retry, recording the error. */
  retrySummarizationJob(jobId: string, error: string): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `update summarization_jobs set status = 'pending', error = ?, updated_at = ? where id = ?`,
      ).run(error, Date.now(), jobId);
    });
  }

  /**
   * Return a cleanly-DRAINED job to 'pending' with the claim-time attempts
   * increment compensated (spec LLM-FAILURE-HANDLING §7): a drain abort is not
   * a semantic failure — the work never produced a judged draft — so it must
   * not consume the job's retry budget. Only the clean drain path compensates;
   * a hard process crash never reaches this decrement, so a job that *crashes*
   * the worker repeatedly still walks to 'failed' (the crash-loop bound).
   * Guarded on `status = 'processing'` so it can never double-decrement or
   * overwrite a terminal/re-pending row.
   */
  returnSummarizationJobToPending(jobId: string): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `update summarization_jobs
         set status = 'pending', attempts = max(attempts - 1, 0), updated_at = ?
         where id = ? and status = 'processing'`,
      ).run(Date.now(), jobId);
    });
  }

  failSummarizationJob(jobId: string, error: string): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `update summarization_jobs set status = 'failed', error = ?, updated_at = ? where id = ?`,
      ).run(error, Date.now(), jobId);
    });
  }

  /**
   * Remove a job row entirely. Used for obsolete/unbuildable level-2+ condense
   * jobs (legacy eager rows, vanished/superseded declared children): jobs must
   * never linger as terminal 'failed' rows — the reconciler enqueues a fresh,
   * well-formed replacement when the work is still needed.
   */
  deleteSummarizationJob(jobId: string): Promise<void> {
    return this.write((db) => {
      db.prepare(`delete from summarization_jobs where id = ?`).run(jobId);
    });
  }

  saveBestEffortDraft(jobId: string, draft: string): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `update summarization_jobs set best_effort_draft = ?, updated_at = ? where id = ?`,
      ).run(draft, Date.now(), jobId);
    });
  }

  /** Reset stale 'processing' claims to 'pending' on startup (attempts left as-is). */
  resetStaleSummarizationJobs(): Promise<number> {
    return this.write((db) => {
      const result = db
        .prepare(
          `update summarization_jobs set status = 'pending', updated_at = ?
           where status = 'processing'`,
        )
        .run(Date.now());
      return result.changes;
    });
  }

  // ── Diary queue (ARCHITECTURE.md §9c) ─────────────────────────────
  //
  // The `diary_status` column on level-1 summary rows IS the queue — identical
  // to the enrichment_status / caption_status / summarization_jobs.status idiom.
  // No separate job/queue table. Only 'pending' rows are ever claimed → the DB
  // is the sole idempotency authority (correctness never depends on file state).

  /**
   * Claim the oldest pending diary job via CAS (pending → processing). The SAME
   * transaction increments+persists `diary_attempts` (first claim => attempts =
   * 1), so a crash un-sticks the row (via {@link resetStaleDiary}) without
   * refunding its retry budget. Returns the claimed job (post-update) or
   * undefined.
   */
  claimNextDiaryJob(): Promise<DiaryJob | undefined> {
    return this.readAndWrite((db) => {
      const row = db
        .prepare(
          `select id, timeline_key, level, earliest_timestamp, latest_timestamp, diary_attempts
           from summaries
           where level = 1 and diary_status = 'pending'
           order by latest_timestamp asc
           limit 1`,
        )
        .get() as
        | {
            id: string;
            timeline_key: string;
            level: number;
            earliest_timestamp: number;
            latest_timestamp: number;
            diary_attempts: number;
          }
        | undefined;
      if (!row) return undefined;
      const result = db
        .prepare(
          `update summaries
           set diary_status = 'processing', diary_attempts = diary_attempts + 1
           where id = ? and diary_status = 'pending'`,
        )
        .run(row.id);
      if (result.changes === 0) return undefined;
      return {
        summaryId: row.id,
        timelineKey: row.timeline_key,
        level: row.level,
        earliestTimestamp: row.earliest_timestamp,
        latestTimestamp: row.latest_timestamp,
        attempts: row.diary_attempts + 1,
      };
    });
  }

  /**
   * Read a level-1 summary's current diary status. Undefined when the summary
   * row is missing or carries no diary status (level 2+). Used by the diary
   * worker's post-claim terminality guard to avoid overwriting a row that
   * already left 'processing'.
   */
  getDiaryStatus(summaryId: string): DiaryStatus | undefined {
    const row = this.read((db) =>
      db.prepare(`select diary_status from summaries where id = ?`).get(summaryId) as
        | { diary_status: string | null }
        | undefined,
    );
    return (row?.diary_status ?? undefined) as DiaryStatus | undefined;
  }

  /** Set a level-1 summary's diary status (done / skipped / failed / pending-retry). */
  setDiaryStatus(summaryId: string, status: DiaryStatus): Promise<void> {
    return this.write((db) => {
      db.prepare(`update summaries set diary_status = ? where id = ?`).run(status, summaryId);
    });
  }

  /**
   * Diary twin of {@link returnSummarizationJobToPending} (spec
   * LLM-FAILURE-HANDLING §7): return a cleanly-drained diary job to 'pending'
   * with the claim-time `diary_attempts` increment compensated. Guarded on
   * `diary_status = 'processing'` — never touches a terminal or re-pending row.
   */
  returnDiaryJobToPending(summaryId: string): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `update summaries
         set diary_status = 'pending', diary_attempts = max(diary_attempts - 1, 0)
         where id = ? and diary_status = 'processing'`,
      ).run(summaryId);
    });
  }

  /**
   * Reset stale 'processing' diary claims to 'pending' on startup (attempts left
   * as-is, so a crash doesn't refund the retry budget). Mirrors
   * resetStaleEnrichment / resetStaleCaptions / resetStaleSummarizationJobs.
   */
  resetStaleDiary(): Promise<number> {
    return this.write((db) => {
      const result = db
        .prepare(`update summaries set diary_status = 'pending' where diary_status = 'processing'`)
        .run();
      return result.changes;
    });
  }

  // ── Memory retrieval index (ARCHITECTURE.md §9d) ──────────────────
  // `memory_chunks` is the corpus index; reconciliation is a content-hash set-diff
  // per file (§7). The DB — keyed on chunk `id = hash(path+text)` — is the sole
  // idempotency authority; correctness never depends on when a file write happened.

  /**
   * Reconcile a single file's chunks against the index (§7). New/changed-hash
   * chunks (a different `id`) are inserted with `embed_status='pending'`; chunks no
   * longer present are deleted; chunks present in both with shifted line/ordinal
   * metadata are updated in place (text identical → embedding preserved). FTS rows
   * follow via triggers. Runs in one transaction so a search never sees a torn diff.
   */
  /**
   * Reconcile a file's chunks into the index (§7). `newChunkStatus` is the
   * `embed_status` stamped on freshly-inserted chunks: `'pending'` in the normal
   * (provider-present) path so the embed worker picks them up, or `'skip'` in the
   * lexical-only path (no active provider) so the pending queue doesn't grow
   * unbounded (#2). `resetAllEmbeddings()` re-queues `'skip'` rows when a provider
   * later becomes active, keeping the round-trip consistent (§5a).
   */
  reconcileMemoryChunks(
    path: string,
    chunks: MemoryChunkInput[],
    newChunkStatus: "pending" | "skip" = "pending",
    // In agents mode: the owning agent's name. NULL = legacy mode (no agent stamp).
    agent: string | null = null,
  ): Promise<ReconcileResult> {
    return this.readAndWrite((db) => {
      // Query existing rows owned by THIS agent (including NULL for legacy mode).
      // IS ? handles NULL correctly: "agent IS NULL" when agent = null.
      const existing = db
        .prepare(
          `select rowid, id, ordinal, start_line, end_line from memory_chunks
           where path = ? and agent is ?`,
        )
        .all(path, agent) as Array<{
        rowid: number;
        id: string;
        ordinal: number;
        start_line: number;
        end_line: number;
      }>;
      const existingById = new Map(existing.map((r) => [r.id, r]));
      const now = Date.now();
      const insertStmt = db.prepare(
        `insert into memory_chunks (
           agent, id, path, ordinal, source, start_line, end_line, room, entry_ts,
           text, token_count, content_hash, embed_status, indexed_at
         ) values (
           @agent, @id, @path, @ordinal, @source, @startLine, @endLine, @room, @entryTs,
           @text, @tokenCount, @contentHash, @embedStatus, @now
         )`,
      );
      const updateStmt = db.prepare(
        `update memory_chunks set ordinal = @ordinal, start_line = @startLine, end_line = @endLine
         where id = @id and agent is @agent`,
      );
      // Stamp-in-place (spec §7.1): in agents mode, a NULL-agent row whose id
      // matches an incoming chunk gets its agent set to this agent's name — no
      // re-chunk, no re-embed (embedding is preserved). Rowids are stable so the
      // vector index remains valid. Only applicable in agents mode (agent !== null).
      const stampNullStmt =
        agent !== null
          ? db.prepare(
              `update memory_chunks set agent = ?, ordinal = ?, start_line = ?, end_line = ?
               where path = ? and id = ? and agent is null`,
            )
          : null;
      const deleteStmt = db.prepare(
        `delete from memory_chunks where id = ? and agent is ?`,
      );

      let inserted = 0;
      let updated = 0;
      const deletedRowids: number[] = [];
      const seen = new Set<string>();
      for (const c of chunks) {
        // A chunk id is sha256(path\0text), so two byte-identical chunks in one
        // file share an id. The first occurrence inserts/updates and records the
        // id in `seen`; skip any later duplicate so we don't hit the UNIQUE
        // constraint (which would abort the whole reconcile transaction). The id
        // is already in `seen`, so the delete pass below won't prune its row.
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        const prev = existingById.get(c.id);
        if (!prev) {
          // In agents mode: check if a NULL-agent row with this (path, id) exists —
          // if so, stamp it in-place rather than inserting a new row (§7.1).
          if (stampNullStmt !== null) {
            const stamped = stampNullStmt.run(agent, c.ordinal, c.startLine, c.endLine, c.path, c.id);
            if (stamped.changes > 0) {
              // Stamped an existing NULL row — treat as an update (no new embedding needed).
              updated += 1;
              continue;
            }
          }
          insertStmt.run({
            agent,
            id: c.id,
            path: c.path,
            ordinal: c.ordinal,
            source: c.source,
            startLine: c.startLine,
            endLine: c.endLine,
            room: c.room,
            entryTs: c.entryTs,
            text: c.text,
            tokenCount: c.tokenCount,
            contentHash: c.contentHash,
            embedStatus: newChunkStatus,
            now,
          });
          inserted += 1;
        } else if (
          prev.ordinal !== c.ordinal ||
          prev.start_line !== c.startLine ||
          prev.end_line !== c.endLine
        ) {
          updateStmt.run({
            id: c.id,
            agent,
            ordinal: c.ordinal,
            startLine: c.startLine,
            endLine: c.endLine,
          });
          updated += 1;
        }
      }
      for (const r of existing) {
        if (!seen.has(r.id)) {
          deleteStmt.run(r.id, agent);
          deletedRowids.push(r.rowid);
        }
      }
      return { inserted, updated, deleted: deletedRowids.length, deletedRowids };
    });
  }

  /**
   * All distinct file paths currently represented in the index (for sweep pruning).
   * In agents mode pass the owning agent name to restrict to that agent's paths;
   * omit (undefined) to return paths across all agents (legacy / cleanup sweeps).
   */
  listMemoryChunkPaths(agent?: string | null): string[] {
    return this.read((db) => {
      const rows =
        agent !== undefined
          ? (db
              .prepare(`select distinct path from memory_chunks where agent is ?`)
              .all(agent) as Array<{ path: string }>)
          : (db
              .prepare(`select distinct path from memory_chunks`)
              .all() as Array<{ path: string }>);
      return rows.map((r) => r.path);
    });
  }

  /**
   * Drop every chunk for a path (a file deleted out from under the index). In agents
   * mode pass the owning agent name so only that agent's rows are removed; omit
   * (undefined) to delete across all agents (e.g. legacy-NULL orphan cleanup).
   */
  deleteMemoryChunksForPath(path: string, agent?: string | null): Promise<number> {
    return this.write((db) => {
      return agent !== undefined
        ? db.prepare(`delete from memory_chunks where path = ? and agent is ?`).run(path, agent)
            .changes
        : db.prepare(`delete from memory_chunks where path = ?`).run(path).changes;
    });
  }

  /**
   * Lexical (FTS5/BM25) candidate search (§4/§8a). `match` is a pre-built FTS5 MATCH
   * expression (the tool sanitizes free text into it). Optional room/time filters
   * apply to the joined `memory_chunks` metadata. Ordered best-first (bm25 ascending).
   */
  searchMemoryLexical(opts: {
    match: string;
    limit: number;
    room?: string;
    afterTs?: number;
    beforeTs?: number;
    /** In agents mode: restrict results to this agent's chunks. Null/absent = no filter (legacy). */
    agent?: string | null;
    /** Restrict to these chunk rowids (a scoped search). */
    rowids?: number[];
  }): LexicalHit[] {
    return this.read((db) => {
      const clauses: string[] = ["memory_chunks_fts match @match"];
      const params: Record<string, unknown> = { match: opts.match, limit: opts.limit };
      if (opts.rowids !== undefined) {
        // Integers only (they come from the index), interpolated to avoid the
        // bound-parameter limit on large scopes.
        const ids = opts.rowids.filter((r) => Number.isInteger(r));
        clauses.push(ids.length > 0 ? `c.rowid in (${ids.join(",")})` : "0");
      }
      if (opts.room !== undefined) {
        clauses.push("c.room = @room");
        params.room = opts.room;
      }
      if (opts.afterTs !== undefined) {
        clauses.push("c.entry_ts >= @afterTs");
        params.afterTs = opts.afterTs;
      }
      if (opts.beforeTs !== undefined) {
        // Exclusive: `beforeTs` is the start of the day AFTER the `before` filter, so
        // the `before` day is fully inclusive (review issue #12).
        clauses.push("c.entry_ts < @beforeTs");
        params.beforeTs = opts.beforeTs;
      }
      // In agents mode: filter to the calling session's agent so each agent only
      // recalls its own memory corpus (spec §7.1). NULL-agent rows are excluded in
      // agents mode (they are un-stamped legacy rows, safe-by-default). Legacy mode
      // (agent is null/undefined): no filter, all rows visible as before.
      if (opts.agent !== undefined && opts.agent !== null) {
        clauses.push("c.agent = @agent");
        params.agent = opts.agent;
      }
      const rows = db
        .prepare(
          `select c.rowid as rowid, c.id as id, c.path as path, c.start_line as startLine,
                  c.end_line as endLine, c.room as room, c.entry_ts as entryTs, c.text as text,
                  c.content_hash as contentHash, c.token_count as tokenCount, c.agent as agent,
                  bm25(memory_chunks_fts) as bm25
           from memory_chunks_fts
           join memory_chunks c on c.rowid = memory_chunks_fts.rowid
           where ${clauses.join(" and ")}
           order by bm25 asc
           limit @limit`,
        )
        .all(params) as LexicalHit[];
      return rows;
    });
  }

  /**
   * Fetch chunk metadata + text by rowid (for vector-only hits that weren't in the
   * lexical candidate set, §8a). Optional room/time filters mirror the lexical query
   * so the same constraints apply to the semantic half.
   */
  getChunksByRowids(
    rowids: number[],
    filters?: {
      room?: string;
      afterTs?: number;
      beforeTs?: number;
      /** In agents mode: restrict results to this agent's chunks. Null/absent = no filter. */
      agent?: string | null;
    },
  ): LexicalHit[] {
    if (rowids.length === 0) return [];
    return this.read((db) => {
      const placeholders = rowids.map(() => "?").join(",");
      const clauses = [`rowid in (${placeholders})`];
      const params: unknown[] = [...rowids];
      if (filters?.room !== undefined) {
        clauses.push("room = ?");
        params.push(filters.room);
      }
      if (filters?.afterTs !== undefined) {
        clauses.push("entry_ts >= ?");
        params.push(filters.afterTs);
      }
      if (filters?.beforeTs !== undefined) {
        // Exclusive start-of-next-day bound (review issue #12); mirrors searchMemoryLexical.
        clauses.push("entry_ts < ?");
        params.push(filters.beforeTs);
      }
      // In agents mode: restrict to the calling agent's chunks (spec §7.1).
      if (filters?.agent !== undefined && filters.agent !== null) {
        clauses.push("agent = ?");
        params.push(filters.agent);
      }
      const rows = db
        .prepare(
          `select rowid, id, path, start_line as startLine, end_line as endLine, room,
                  entry_ts as entryTs, text, content_hash as contentHash,
                  token_count as tokenCount, agent, 0 as bm25
           from memory_chunks where ${clauses.join(" and ")}`,
        )
        .all(...params) as LexicalHit[];
      return rows;
    });
  }

  /**
   * Return all distinct `timeline_key` values from `chat_index` whose key starts with
   * one of the given account-prefix strings. Used by §7.2 to scope `rooms:"all"` to
   * the accounts owned by the calling session's agent. Each prefix is
   * `"<provider>:<accountKey>:"` (trailing colon). An empty prefix list returns [].
   */
  getDistinctTimelineKeysForAccountPrefixes(prefixes: string[]): string[] {
    if (prefixes.length === 0) return [];
    return this.read((db) => {
      // One LIKE clause per prefix (SQLite does not support LIKE with an array).
      // Escape LIKE special chars in each prefix (spec §3 accepts out-of-class keys
      // like underscores for back-compat, so the prefix may contain `_` wildcards).
      const clauses = prefixes.map(() => "timeline_key like ? escape '\\'").join(" or ");
      const params = prefixes.map((p) => `${escapeLikePattern(p)}%`);
      const rows = db
        .prepare(`select distinct timeline_key from chat_index where ${clauses}`)
        .all(...params) as Array<{ timeline_key: string }>;
      return rows.map((r) => r.timeline_key);
    });
  }

  /**
   * Return all distinct `timeline_key` values present in `chat_index`.
   * Used by the channel-visibility isolation filter (ARCHITECTURE.md §9h) to
   * materialize the key list for the `rooms:"all"` path when isolation is
   * configured, so isolated non-viewer keys can be dropped before the query.
   * This mirrors the `resolveRoomsForAgent` idiom but without an account-prefix
   * restriction.
   */
  getDistinctTimelineKeys(): string[] {
    return this.read((db) => {
      const rows = db
        .prepare("select distinct timeline_key from chat_index")
        .all() as Array<{ timeline_key: string }>;
      return rows.map((r) => r.timeline_key);
    });
  }

  /** Read a single `index_meta` value (active model id/dim, corpus signature). */
  getIndexMeta(key: string): string | undefined {
    return this.read((db) => {
      const row = db.prepare(`select value from index_meta where key = ?`).get(key) as
        | { value: string }
        | undefined;
      return row?.value;
    });
  }

  /** Upsert a single `index_meta` value. */
  setIndexMeta(key: string, value: string): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert into index_meta (key, value) values (?, ?)
         on conflict(key) do update set value = excluded.value`,
      ).run(key, value);
    });
  }

  // ── Chat-history search index (ARCHITECTURE.md §9e, src/search/) ───────────────

  /**
   * Join the projection inputs for chat-search indexing. With `eventId`, returns that
   * one event (incremental reconcile after persist / caption / edit). Otherwise returns
   * a full-sweep page of `limit` events with `timeline_events.rowid > afterRowid`,
   * ordered by rowid so the caller can keyset-page the whole corpus. Undecryptable
   * events project with an empty body (harmless); they re-project when re-decryption
   * bumps `updated_at` and changes the body.
   */
  getChatProjectionInputs(opts: {
    eventId?: string;
    afterRowid?: number;
    limit?: number;
  }): ChatProjectionInput[] {
    return this.read((db) => {
      const selectCols = `
        e.rowid as srcRowid, e.id as eventId, e.timeline_key as timelineKey,
        e.sender_id as senderId, e.sender_display_name as senderDisplayName,
        e.role as role, e.body as body, e.timestamp as timestamp,
        e.updated_at as updatedAt, e.event_json as eventJson,
        -- group_concat without ORDER BY is order-unstable, which would let aux_text
        -- (and the derived content_sig) flap across runs for multi-attachment /
        -- multi-link events, churning the FTS projection. Each concat below pins a
        -- deterministic order by a stable column: media_type for the DISTINCT set
        -- (order expr must match the distinct expr), and the (ordinal, primary-key)
        -- pair for the others (source_index/preview_index are nullable/duplicable,
        -- so the text id PK is the stable tiebreaker).
        (select group_concat(distinct ma.media_type order by ma.media_type) from media_assets ma
           where ma.event_id = e.id and ma.role = 'attachment') as attachmentTypes,
        (select count(*) from media_assets ma
           where ma.event_id = e.id and ma.role = 'attachment') as attachCount,
        -- Unary + on caption_status: left to itself the planner seeks the
        -- (caption_status, ...) index and walks every captioned asset per event.
        (select group_concat(ma.caption, ' ' order by ma.source_index, ma.id) from media_assets ma
           where ma.event_id = e.id and +ma.caption_status = 'complete'
             and ma.caption is not null and ma.caption <> '') as captions,
        (select count(*) from link_previews lp where lp.event_id = e.id) as linkCount,
        (select group_concat(
                  trim(coalesce(lp.title,'') || ' ' || coalesce(lp.description,'') || ' '
                       || coalesce(lp.site_name,'')), ' ' order by lp.preview_index, lp.id)
           from link_previews lp where lp.event_id = e.id) as linkText,
        (select rc.sender_id from reply_contexts rc where rc.event_id = e.id) as quotedSenderId,
        (select count(*) from reply_contexts rc where rc.event_id = e.id) as replyCount`;
      if (opts.eventId !== undefined) {
        return db
          .prepare(`select ${selectCols} from timeline_events e where e.id = ?`)
          .all(opts.eventId) as ChatProjectionInput[];
      }
      return db
        .prepare(
          `select ${selectCols} from timeline_events e
           where e.rowid > @afterRowid order by e.rowid limit @limit`,
        )
        .all({
          afterRowid: opts.afterRowid ?? 0,
          limit: opts.limit ?? 500,
        }) as ChatProjectionInput[];
    });
  }

  /**
   * Set-diff a batch of projected rows into `chat_index` (+ `chat_mentions`) in one
   * transaction. A row whose `content_sig` is unchanged is left untouched (no FTS
   * churn — the `chat_index_au` trigger is gated on body/aux_text anyway, but skipping
   * the write entirely avoids even evaluating it). Inserts/updates rewrite the row and
   * replace its mention set. Returns counts + the max source rowid for cursor advance.
   */
  upsertChatIndexRows(rows: ChatIndexUpsert[]): Promise<ChatIndexReconcileResult> {
    return this.readAndWrite((db) => {
      const existing = db.prepare(
        `select rowid, content_sig as sig from chat_index where event_id = ?`,
      );
      const insertRow = db.prepare(
        `insert into chat_index (
           event_id, timeline_key, sender_id, sender_display_name, role, timestamp,
           body, aux_text, has_attachment, attachment_types, has_link, is_reply,
           quoted_sender_id, content_sig, indexed_at
         ) values (
           @eventId, @timelineKey, @senderId, @senderDisplayName, @role, @timestamp,
           @body, @auxText, @hasAttachment, @attachmentTypes, @hasLink, @isReply,
           @quotedSenderId, @contentSig, @now
         )`,
      );
      const updateRow = db.prepare(
        `update chat_index set
           timeline_key = @timelineKey, sender_id = @senderId,
           sender_display_name = @senderDisplayName, role = @role, timestamp = @timestamp,
           body = @body, aux_text = @auxText, has_attachment = @hasAttachment,
           attachment_types = @attachmentTypes, has_link = @hasLink, is_reply = @isReply,
           quoted_sender_id = @quotedSenderId, content_sig = @contentSig, indexed_at = @now
         where event_id = @eventId`,
      );
      const deleteMentions = db.prepare(`delete from chat_mentions where event_id = ?`);
      const insertMention = db.prepare(
        `insert or ignore into chat_mentions (event_id, user_id) values (?, ?)`,
      );
      const now = Date.now();
      let inserted = 0;
      let updated = 0;
      let unchanged = 0;
      for (const r of rows) {
        const prev = existing.get(r.eventId) as { rowid: number; sig: string } | undefined;
        if (prev && prev.sig === r.contentSig) {
          unchanged += 1;
          continue;
        }
        const params = {
          eventId: r.eventId,
          timelineKey: r.timelineKey,
          senderId: r.senderId,
          senderDisplayName: r.senderDisplayName,
          role: r.role,
          timestamp: r.timestamp,
          body: r.body,
          auxText: r.auxText,
          hasAttachment: r.hasAttachment,
          attachmentTypes: r.attachmentTypes,
          hasLink: r.hasLink,
          isReply: r.isReply,
          quotedSenderId: r.quotedSenderId,
          contentSig: r.contentSig,
          now,
        };
        if (prev) {
          updateRow.run(params);
          updated += 1;
        } else {
          insertRow.run(params);
          inserted += 1;
        }
        // Replace the mention set for this event.
        deleteMentions.run(r.eventId);
        for (const userId of r.mentions) insertMention.run(r.eventId, userId);
      }
      return { inserted, updated, unchanged };
    });
  }

  /** Count indexed events (optionally within a room set) — for the search trailer. */
  countChatIndex(timelineKeys?: string[]): number {
    // An empty array (all rooms filtered by visibility) means "match nothing", not "all
    // rooms" — the same safety guarantee as getHighWaterMark's empty-list early return.
    if (timelineKeys !== undefined && timelineKeys.length === 0) return 0;
    return this.read((db) => {
      if (timelineKeys && timelineKeys.length > 0) {
        const keys = timelineKeys.map((_, i) => `@k${i}`);
        const params: Record<string, string> = {};
        timelineKeys.forEach((k, i) => (params[`k${i}`] = k));
        const row = db
          .prepare(
            `select count(*) as n from chat_index where timeline_key in (${keys.join(", ")})`,
          )
          .get(params) as { n: number };
        return row.n;
      }
      return (db.prepare(`select count(*) as n from chat_index`).get() as { n: number }).n;
    });
  }

  /** Remove a single event's chat-index row (and, via trigger, its mentions). */
  deleteChatIndexForEvent(eventId: string): Promise<number> {
    return this.write((db) => {
      return db.prepare(`delete from chat_index where event_id = ?`).run(eventId).changes;
    });
  }

  /** Drop chat-index rows whose source event no longer exists (sweep prune). */
  pruneChatIndexOrphans(): Promise<number> {
    return this.write((db) => {
      return db.prepare(
        `delete from chat_index
         where not exists (select 1 from timeline_events e where e.id = chat_index.event_id)`,
      ).run().changes;
    });
  }

  /**
   * Execute a parsed chat-search query (`search_messages`, ARCHITECTURE.md §9e) over
   * `chat_index` (+ `chat_index_fts` when a text MATCH is present, + `chat_mentions`
   * for the mention filter). Returns the requested page plus the unpaginated `total`
   * so the tool can tell the agent whether it saw every match. All filters are
   * AND-combined. Ordering: newest/oldest are keyset-paginated on (timestamp, rowid);
   * relevance (bm25) returns the first page only (the tool documents this).
   */
  searchChatIndex(q: ChatSearchQuery): ChatSearchResult {
    // An empty timelineKeys array means "match nothing" — visibility has excluded every
    // requested room. Return zero hits immediately rather than running an unfiltered query.
    if (q.timelineKeys !== undefined && q.timelineKeys.length === 0) {
      return { hits: [], total: 0 };
    }
    return this.read((db) => {
      const where: string[] = [];
      const params: Record<string, unknown> = {};
      const ftsJoin = q.match ? "join chat_index_fts f on f.rowid = ci.rowid" : "";
      if (q.match) {
        where.push("chat_index_fts match @match");
        params.match = q.match;
      }
      const inClause = (col: string, values: string[], prefix: string): void => {
        const keys = values.map((v, i) => {
          params[`${prefix}${i}`] = v;
          return `@${prefix}${i}`;
        });
        where.push(`${col} in (${keys.join(", ")})`);
      };
      if (q.timelineKeys && q.timelineKeys.length > 0) {
        inClause("ci.timeline_key", q.timelineKeys, "tk");
      }
      if (q.fromSenders && q.fromSenders.length > 0) {
        inClause("ci.sender_id", q.fromSenders, "fs");
      }
      if (q.quotedUsers && q.quotedUsers.length > 0) {
        inClause("ci.quoted_sender_id", q.quotedUsers, "qu");
      }
      if (q.mentions && q.mentions.length > 0) {
        const keys = q.mentions.map((v, i) => {
          params[`mn${i}`] = v;
          return `@mn${i}`;
        });
        where.push(
          `exists (select 1 from chat_mentions m
                   where m.event_id = ci.event_id and m.user_id in (${keys.join(", ")}))`,
        );
      }
      if (q.isReply !== undefined) {
        where.push("ci.is_reply = @isReply");
        params.isReply = q.isReply ? 1 : 0;
      }
      if (q.hasAttachment !== undefined) {
        where.push("ci.has_attachment = @hasAttachment");
        params.hasAttachment = q.hasAttachment ? 1 : 0;
      }
      if (q.hasLink !== undefined) {
        where.push("ci.has_link = @hasLink");
        params.hasLink = q.hasLink ? 1 : 0;
      }
      if (q.attachmentTypes && q.attachmentTypes.length > 0) {
        // attachment_types is a csv of the fixed tokens image/video/audio/file — none
        // is a substring of another, so a LIKE per requested type is unambiguous.
        const ors = q.attachmentTypes.map((t, i) => {
          params[`at${i}`] = `%${t}%`;
          return `ci.attachment_types like @at${i}`;
        });
        where.push(`ci.has_attachment = 1 and (${ors.join(" or ")})`);
      }
      if (q.afterTs !== undefined) {
        where.push("ci.timestamp >= @afterTs");
        params.afterTs = q.afterTs;
      }
      if (q.beforeTs !== undefined) {
        where.push("ci.timestamp < @beforeTs");
        params.beforeTs = q.beforeTs;
      }

      const whereSql = where.length > 0 ? `where ${where.join(" and ")}` : "";

      const totalRow = db
        .prepare(`select count(*) as n from chat_index ci ${ftsJoin} ${whereSql}`)
        .get(params) as { n: number };

      // Keyset cursor (newest/oldest only). Relevance can't keyset on bm25 cheaply, so
      // it returns the first page; the tool notes this in its output.
      const pageWhere = [...where];
      const pageParams: Record<string, unknown> = { ...params, limit: q.limit };
      let orderSql: string;
      if (q.order === "relevance" && q.match) {
        orderSql = "order by bm25(chat_index_fts) asc";
      } else {
        const desc = q.order !== "oldest";
        if (q.cursor) {
          const cmp = desc ? "<" : ">";
          pageWhere.push(
            `(ci.timestamp ${cmp} @curTs or (ci.timestamp = @curTs and ci.rowid ${cmp} @curRowid))`,
          );
          pageParams.curTs = q.cursor.timestamp;
          pageParams.curRowid = q.cursor.rowid;
        }
        orderSql = desc
          ? "order by ci.timestamp desc, ci.rowid desc"
          : "order by ci.timestamp asc, ci.rowid asc";
      }
      const pageWhereSql = pageWhere.length > 0 ? `where ${pageWhere.join(" and ")}` : "";
      const bm25Sel = q.match ? "bm25(chat_index_fts) as bm25" : "0 as bm25";
      const hits = db
        .prepare(
          `select ci.rowid as rowid, ci.event_id as eventId, ci.timeline_key as timelineKey,
                  ci.sender_id as senderId, ci.sender_display_name as senderDisplayName,
                  ci.role as role, ci.timestamp as timestamp, ci.body as body,
                  ci.aux_text as auxText, ci.has_attachment as hasAttachment,
                  ci.attachment_types as attachmentTypes, ci.has_link as hasLink,
                  ci.is_reply as isReply, ci.quoted_sender_id as quotedSenderId, ${bm25Sel}
           from chat_index ci ${ftsJoin} ${pageWhereSql} ${orderSql} limit @limit`,
        )
        .all(pageParams) as ChatSearchHit[];
      return { hits, total: totalRow.n };
    });
  }

  /**
   * Keyword search over `summaries_fts` (ARCHITECTURE.md §9e), backing
   * `search_summaries`. Mirrors {@link searchChatIndex}: optional
   * FTS join when `match` is set (else a metadata-only scan), keyset pagination on
   * `(latest_timestamp, rowid)` for newest/oldest, and bm25 ordering for relevance.
   * `superseded` is always excluded — it is dropped from the requested `statuses` set
   * before the query, so it can never be returned. Pure read.
   */
  searchSummaries(q: SummarySearchQuery): SummarySearchResult {
    // An empty timelineKeys array means "match nothing" — visibility has excluded every
    // requested room. Return zero hits immediately rather than running an unfiltered query.
    if (q.timelineKeys !== undefined && q.timelineKeys.length === 0) {
      return { hits: [], total: 0 };
    }
    return this.read((db) => {
      const where: string[] = [];
      const params: Record<string, unknown> = {};
      const ftsJoin = q.match ? "join summaries_fts f on f.rowid = s.rowid" : "";
      if (q.match) {
        where.push("summaries_fts match @match");
        params.match = q.match;
      }
      // Status: default complete+truncated; superseded is never searchable, so strip
      // it from whatever was requested. An empty set after stripping matches nothing.
      const statuses = (q.statuses ?? ["complete", "truncated"]).filter(
        (st) => st !== "superseded",
      );
      const statusKeys = statuses.map((st, i) => {
        params[`st${i}`] = st;
        return `@st${i}`;
      });
      where.push(
        statusKeys.length > 0 ? `s.status in (${statusKeys.join(", ")})` : "0",
      );
      if (q.timelineKeys && q.timelineKeys.length > 0) {
        const keys = q.timelineKeys.map((k, i) => {
          params[`tk${i}`] = k;
          return `@tk${i}`;
        });
        where.push(`s.timeline_key in (${keys.join(", ")})`);
      }
      if (q.levels && q.levels.length > 0) {
        const keys = q.levels.map((lv, i) => {
          params[`lv${i}`] = lv;
          return `@lv${i}`;
        });
        where.push(`s.level in (${keys.join(", ")})`);
      }
      if (q.minLevel !== undefined) {
        where.push("s.level >= @minLevel");
        params.minLevel = q.minLevel;
      }
      // Window overlap (not containment): a summary touches [after, before] if its span
      // intersects it — mirrors getSummariesInWindow's overlap test.
      if (q.afterTs !== undefined) {
        where.push("s.latest_timestamp >= @afterTs");
        params.afterTs = q.afterTs;
      }
      if (q.beforeTs !== undefined) {
        where.push("s.earliest_timestamp <= @beforeTs");
        params.beforeTs = q.beforeTs;
      }

      const whereSql = `where ${where.join(" and ")}`;
      const totalRow = db
        .prepare(`select count(*) as n from summaries s ${ftsJoin} ${whereSql}`)
        .get(params) as { n: number };

      const pageWhere = [...where];
      const pageParams: Record<string, unknown> = { ...params, limit: q.limit };
      let orderSql: string;
      if (q.order === "relevance" && q.match) {
        orderSql = "order by bm25(summaries_fts) asc";
      } else {
        const desc = q.order !== "oldest";
        if (q.cursor) {
          const cmp = desc ? "<" : ">";
          pageWhere.push(
            `(s.latest_timestamp ${cmp} @curTs or (s.latest_timestamp = @curTs and s.rowid ${cmp} @curRowid))`,
          );
          pageParams.curTs = q.cursor.timestamp;
          pageParams.curRowid = q.cursor.rowid;
        }
        orderSql = desc
          ? "order by s.latest_timestamp desc, s.rowid desc"
          : "order by s.latest_timestamp asc, s.rowid asc";
      }
      const pageWhereSql = `where ${pageWhere.join(" and ")}`;
      const bm25Sel = q.match ? "bm25(summaries_fts) as bm25" : "0 as bm25";
      const hits = db
        .prepare(
          `select s.rowid as rowid, s.id as id, s.timeline_key as timelineKey,
                  s.level as level, s.earliest_timestamp as earliestTimestamp,
                  s.latest_timestamp as latestTimestamp, s.event_count as eventCount,
                  s.token_count as tokenCount, s.status as status, s.content as content, ${bm25Sel}
           from summaries s ${ftsJoin} ${pageWhereSql} ${orderSql} limit @limit`,
        )
        .all(pageParams) as SummarySearchHit[];
      return { hits, total: totalRow.n };
    });
  }

  /**
   * Re-converge `summaries_fts` with the `summaries` table (ARCHITECTURE.md §9e). The
   * insert/delete triggers keep the FTS live for new/removed summaries, and the v13->v14
   * migration rebuilds it for pre-existing rows — this startup sweep is the
   * belt-and-suspenders net that repairs any trigger gap (mirrors how the chat index
   * reconciles on boot).
   *
   * Convergence uses the FTS5 `'rebuild'` command rather than an anti-join: `summaries_fts`
   * is an EXTERNAL-CONTENT table, so a `select … from summaries_fts where rowid = ?` probe
   * reads column values back from the `summaries` content table — it cannot tell whether
   * a given rowid is actually present in the FTS *index*, which makes a "rows not in FTS"
   * anti-join silently a no-op. `'rebuild'` re-derives the entire index from the content
   * table, which is the authoritative convergence primitive and is cheap here because
   * summaries are deliberately few (hierarchical condensation), unlike raw events.
   *
   * The `'rebuild'` is gated behind a cheap count-mismatch check so an unchanged DB skips
   * the O(all summaries) rewrite on every boot. We compare the number of searchable
   * summaries (`status in ('complete','truncated')`) against the number of rows actually
   * indexed in `summaries_fts`. For the *index* count we read the `summaries_fts_docsize`
   * shadow table, NOT `select count(*) from summaries_fts`: on an external-content table
   * the latter counts through to the `summaries` content table (so it can't reveal an
   * un-indexed row), whereas `_docsize` holds exactly one row per indexed docid and so
   * reflects the true index population. Every summary is inserted `complete`/`truncated`
   * and the insert trigger indexes it, so in steady state the two counts are equal; they
   * diverge only when a trigger gap (or a pre-existing/partially-built DB) left rows
   * un-indexed — exactly when a rebuild is warranted. Any divergence (including the
   * never-written `superseded` case, which would leave a stale FTS row) errs toward
   * rebuilding, i.e. correctness over cost. If the `_docsize` probe ever fails we fall
   * back to an unconditional rebuild rather than risk a stale index.
   */
  reconcileSummariesFts(): Promise<void> {
    return this.write((db) => {
      let needsRebuild = true;
      try {
        const searchable = (
          db
            .prepare(
              `select count(*) as n from summaries where status in ('complete', 'truncated')`,
            )
            .get() as { n: number }
        ).n;
        const indexed = (
          db.prepare(`select count(*) as n from summaries_fts_docsize`).get() as { n: number }
        ).n;
        needsRebuild = searchable !== indexed;
      } catch {
        // _docsize unavailable / probe failed → rebuild unconditionally (correctness over cost).
        needsRebuild = true;
      }
      if (needsRebuild) {
        db.prepare(`insert into summaries_fts(summaries_fts) values ('rebuild')`).run();
      }
    });
  }

  /**
   * A sender's message timestamps (descending), for absence-gap detection in `recap`
   * / `search_messages` since_user_absence (§9e). Reads the chat index (which carries
   * the (sender_id, timestamp) index); callers run `ensureFreshForQuery` first so a
   * just-arrived "what did I miss" message is already present. `timelineKeys` scopes to
   * a room set (undefined = all rooms); `sinceTs` bounds the lookback horizon.
   */
  getChatSenderTimestamps(opts: {
    senderId: string;
    timelineKeys?: string[];
    sinceTs?: number;
    limit?: number;
  }): number[] {
    // An empty timelineKeys array means "match nothing" — visibility has excluded every
    // requested room. Return empty immediately rather than running an unfiltered query.
    if (opts.timelineKeys !== undefined && opts.timelineKeys.length === 0) return [];
    return this.read((db) => {
      const where: string[] = ["sender_id = @senderId"];
      const params: Record<string, unknown> = {
        senderId: opts.senderId,
        limit: opts.limit ?? 5000,
      };
      if (opts.timelineKeys && opts.timelineKeys.length > 0) {
        const keys = opts.timelineKeys.map((k, i) => {
          params[`tk${i}`] = k;
          return `@tk${i}`;
        });
        where.push(`timeline_key in (${keys.join(", ")})`);
      }
      if (opts.sinceTs !== undefined) {
        where.push("timestamp >= @sinceTs");
        params.sinceTs = opts.sinceTs;
      }
      const rows = db
        .prepare(
          `select timestamp from chat_index where ${where.join(" and ")}
           order by timestamp desc limit @limit`,
        )
        .all(params) as Array<{ timestamp: number }>;
      return rows.map((r) => r.timestamp);
    });
  }

  /**
   * Per-(sender, room) message-activity aggregates over a window, for the
   * `user_activity` tool (§9e) — the admin's inactive-user view. With `senderId`,
   * scopes to one user; otherwise returns every sender (the tool aggregates into a
   * roster). Counts/first/last come straight off the (sender_id, timestamp) index.
   */
  aggregateChatActivity(opts: {
    senderId?: string;
    timelineKeys?: string[];
    sinceTs?: number;
    untilTs?: number;
    filter?: ChatTypeFilter;
  }): Array<{ senderId: string; timelineKey: string; count: number; firstAt: number; lastAt: number }> {
    // An empty timelineKeys array means "match nothing" — visibility has excluded every
    // requested room. Return empty immediately rather than running an unfiltered query.
    if (opts.timelineKeys !== undefined && opts.timelineKeys.length === 0) return [];
    return this.read((db) => {
      const where: string[] = [];
      const params: Record<string, unknown> = {};
      if (opts.senderId !== undefined) {
        where.push("sender_id = @senderId");
        params.senderId = opts.senderId;
      }
      if (opts.timelineKeys && opts.timelineKeys.length > 0) {
        const keys = opts.timelineKeys.map((k, i) => {
          params[`tk${i}`] = k;
          return `@tk${i}`;
        });
        where.push(`timeline_key in (${keys.join(", ")})`);
      }
      if (opts.sinceTs !== undefined) {
        where.push("timestamp >= @sinceTs");
        params.sinceTs = opts.sinceTs;
      }
      if (opts.untilTs !== undefined) {
        where.push("timestamp < @untilTs");
        params.untilTs = opts.untilTs;
      }
      where.push(...chatTypeFilterClauses(opts.filter, params));
      const whereSql = where.length > 0 ? `where ${where.join(" and ")}` : "";
      return db
        .prepare(
          `select sender_id as senderId, timeline_key as timelineKey, count(*) as count,
                  min(timestamp) as firstAt, max(timestamp) as lastAt
           from chat_index ${whereSql}
           group by sender_id, timeline_key
           order by sender_id asc, timeline_key asc`,
        )
        .all(params) as Array<{
        senderId: string;
        timelineKey: string;
        count: number;
        firstAt: number;
        lastAt: number;
      }>;
    });
  }

  /**
   * Bounded roster for the all-users `user_activity` view (§9e, review #6). Ranking is by
   * **total messages across all rooms** per sender, so a naive `LIMIT` on the per-(sender,
   * room) rows would be wrong (it could cut mid-sender or drop a top sender's room). Instead
   * this pushes the bound into SQL correctly in two passes over the same window:
   *   1. rank senders by their global total (`group by sender_id`), take the top `limit`;
   *   2. fetch the per-(sender, room) breakdown only for those sender ids.
   * Also returns `totalSenders` — the count of senders matching the window (and the
   * `maxMessages` threshold when set) — so the tool's "(+N more)" overflow line can report
   * the true sender count without materializing every group. The per-room rows for one sender
   * are contiguous; the tool aggregates them.
   *
   * `order` ranks senders by global total: `"most"` (default) for the most-active view,
   * `"least"` for the inactive view (least-active first). `maxMessages` keeps only senders
   * whose total is `<= maxMessages` (the "who's gone quiet below N" threshold). Both bound
   * the *posting* roster; users who never posted have no `chat_index` row and are surfaced
   * separately by the tool's `include_silent` membership union (§9e).
   */
  topChatActivity(opts: {
    timelineKeys?: string[];
    sinceTs?: number;
    untilTs?: number;
    limit: number;
    order?: "most" | "least";
    maxMessages?: number;
    filter?: ChatTypeFilter;
  }): {
    rows: Array<{ senderId: string; timelineKey: string; count: number; firstAt: number; lastAt: number }>;
    totalSenders: number;
  } {
    // An empty timelineKeys array means "match nothing" — visibility has excluded every
    // requested room. Return empty immediately rather than running an unfiltered query.
    if (opts.timelineKeys !== undefined && opts.timelineKeys.length === 0) {
      return { rows: [], totalSenders: 0 };
    }
    return this.read((db) => {
      const where: string[] = [];
      const params: Record<string, unknown> = {};
      if (opts.timelineKeys && opts.timelineKeys.length > 0) {
        const keys = opts.timelineKeys.map((k, i) => {
          params[`tk${i}`] = k;
          return `@tk${i}`;
        });
        where.push(`timeline_key in (${keys.join(", ")})`);
      }
      if (opts.sinceTs !== undefined) {
        where.push("timestamp >= @sinceTs");
        params.sinceTs = opts.sinceTs;
      }
      if (opts.untilTs !== undefined) {
        where.push("timestamp < @untilTs");
        params.untilTs = opts.untilTs;
      }
      where.push(...chatTypeFilterClauses(opts.filter, params));
      const whereSql = where.length > 0 ? `where ${where.join(" and ")}` : "";
      const dir = opts.order === "least" ? "asc" : "desc";
      const havingSql = opts.maxMessages !== undefined ? "having count(*) <= @maxMessages" : "";

      // totalSenders honours the maxMessages threshold (so "(+N more)" counts only senders
      // that pass the filter). Without it, a cheap count(distinct) suffices.
      const totalSenders =
        opts.maxMessages !== undefined
          ? (
              db
                .prepare(
                  `select count(*) as n from (
                     select sender_id from chat_index ${whereSql}
                     group by sender_id ${havingSql})`,
                )
                .get({ ...params, maxMessages: opts.maxMessages }) as { n: number }
            ).n
          : (
              db
                .prepare(`select count(distinct sender_id) as n from chat_index ${whereSql}`)
                .get(params) as { n: number }
            ).n;

      // Pass 1: the limit-N senders by global total across rooms, ranked per `order`.
      const pass1Params: Record<string, unknown> = { ...params, limit: opts.limit };
      if (opts.maxMessages !== undefined) pass1Params.maxMessages = opts.maxMessages;
      const top = db
        .prepare(
          `select sender_id as senderId from chat_index ${whereSql}
           group by sender_id ${havingSql}
           order by count(*) ${dir}, sender_id asc
           limit @limit`,
        )
        .all(pass1Params) as Array<{ senderId: string }>;
      if (top.length === 0) return { rows: [], totalSenders };

      // Pass 2: per-room breakdown for exactly those senders.
      const senderParams: Record<string, unknown> = { ...params };
      const senderPlaceholders = top.map((s, i) => {
        senderParams[`sid${i}`] = s.senderId;
        return `@sid${i}`;
      });
      const detailWhere = [...where, `sender_id in (${senderPlaceholders.join(", ")})`];
      const rows = db
        .prepare(
          `select sender_id as senderId, timeline_key as timelineKey, count(*) as count,
                  min(timestamp) as firstAt, max(timestamp) as lastAt
           from chat_index where ${detailWhere.join(" and ")}
           group by sender_id, timeline_key
           order by sender_id asc, timeline_key asc`,
        )
        .all(senderParams) as Array<{
        senderId: string;
        timelineKey: string;
        count: number;
        firstAt: number;
        lastAt: number;
      }>;
      return { rows, totalSenders };
    });
  }

  /**
   * Scope-wide totals for a window — the denominator and actual data span behind a
   * `user_activity` report (§9e). The `total*`/`first*`/`last*` fields honour the optional
   * type `filter` (so "% of total" and the considered span describe the *matching* subset),
   * while `corpusFirstAt`/`corpusLastAt` ignore the type filter and report the span of the
   * underlying corpus in the same room/window scope. That split keeps the coverage footnote
   * honest: "30d requested, only 3d on record" is a property of the corpus, so filtering to
   * (say) images must NOT make the warning fire just because images are recent. All `*At`
   * fields are null when their respective set is empty.
   */
  chatActivityScope(opts: {
    timelineKeys?: string[];
    sinceTs?: number;
    untilTs?: number;
    filter?: ChatTypeFilter;
  }): {
    totalMessages: number;
    distinctSenders: number;
    firstAt: number | null;
    lastAt: number | null;
    corpusFirstAt: number | null;
    corpusLastAt: number | null;
  } {
    // An empty timelineKeys array means "match nothing" — visibility has excluded every
    // requested room. Return zero/null immediately rather than running an unfiltered query.
    if (opts.timelineKeys !== undefined && opts.timelineKeys.length === 0) {
      return { totalMessages: 0, distinctSenders: 0, firstAt: null, lastAt: null, corpusFirstAt: null, corpusLastAt: null };
    }
    return this.read((db) => {
      const where: string[] = [];
      const params: Record<string, unknown> = {};
      if (opts.timelineKeys && opts.timelineKeys.length > 0) {
        const keys = opts.timelineKeys.map((k, i) => {
          params[`tk${i}`] = k;
          return `@tk${i}`;
        });
        where.push(`timeline_key in (${keys.join(", ")})`);
      }
      if (opts.sinceTs !== undefined) {
        where.push("timestamp >= @sinceTs");
        params.sinceTs = opts.sinceTs;
      }
      if (opts.untilTs !== undefined) {
        where.push("timestamp < @untilTs");
        params.untilTs = opts.untilTs;
      }
      const whereSql = where.length > 0 ? `where ${where.join(" and ")}` : "";
      // The type filter lives INSIDE conditional aggregates rather than the WHERE, so the
      // same single pass yields both the filtered totals and the unfiltered corpus span.
      const typeClauses = chatTypeFilterClauses(opts.filter, params);
      const match = typeClauses.length > 0 ? typeClauses.join(" and ") : "1";
      return db
        .prepare(
          `select coalesce(sum(case when ${match} then 1 else 0 end), 0) as totalMessages,
                  count(distinct case when ${match} then sender_id end) as distinctSenders,
                  min(case when ${match} then timestamp end) as firstAt,
                  max(case when ${match} then timestamp end) as lastAt,
                  min(timestamp) as corpusFirstAt,
                  max(timestamp) as corpusLastAt
           from chat_index ${whereSql}`,
        )
        .get(params) as {
        totalMessages: number;
        distinctSenders: number;
        firstAt: number | null;
        lastAt: number | null;
        corpusFirstAt: number | null;
        corpusLastAt: number | null;
      };
    });
  }

  // ── Embedding queue (the `embed_status` column IS the queue, §7) ───
  // Mirrors the enrichment/caption/diary worker idiom: poll 'pending' → CAS-claim a
  // batch to 'processing' (attempts++) → embed → 'done' (or 'failed'/'skip').

  /** Claim up to `limit` pending chunks for embedding (CAS pending→processing). */
  claimPendingEmbedChunks(limit: number): Promise<
    Array<{
      rowid: number;
      id: string;
      contentHash: string;
      text: string;
      source: string;
      /** Attempt count AFTER this claim's increment. */
      attempts: number;
    }>
  > {
    return this.readAndWrite((db) => {
      const rows = db
        .prepare(
          `select rowid, id, content_hash as contentHash, text, source, embed_attempts as attempts
           from memory_chunks where embed_status = 'pending'
           order by indexed_at asc limit ?`,
        )
        .all(limit) as Array<{
        rowid: number;
        id: string;
        contentHash: string;
        text: string;
        source: string;
        attempts: number;
      }>;
      if (rows.length === 0) return [];
      const claim = db.prepare(
        `update memory_chunks set embed_status = 'processing', embed_attempts = embed_attempts + 1
         where rowid = ? and embed_status = 'pending'`,
      );
      return rows
        .filter((r) => claim.run(r.rowid).changes > 0)
        .map((r) => ({ ...r, attempts: r.attempts + 1 }));
    });
  }

  /** Reset stale 'processing' embed claims to 'pending' on startup (§7). */
  resetStaleEmbedding(): Promise<number> {
    return this.write(
      (db) =>
        db
          .prepare(`update memory_chunks set embed_status = 'pending' where embed_status = 'processing'`)
          .run().changes,
    );
  }

  /**
   * Delete `memory_vec` rows whose `chunk_id` no longer has a `memory_chunks` row
   * (#8). A chunk deleted by reconcile *after* `pruneVectors` but *before* the embed
   * worker's `upsert` leaves an orphan vector with no owning chunk — harmless to
   * correctness (search filters unmatched KNN hits) but an unbounded space leak.
   * Run at startup alongside `resetStaleEmbedding`. No-op (returns 0) if `memory_vec`
   * doesn't exist yet (lexical-only / semantic half never came up).
   */
  sweepOrphanVectors(): Promise<number> {
    return this.write((db) => {
      const exists =
        (
          db
            .prepare(
              `select count(*) as n from sqlite_master where type = 'table' and name = 'memory_vec'`,
            )
            .get() as { n: number }
        ).n > 0;
      if (!exists) return 0;
      return db
        .prepare(
          `delete from memory_vec
           where chunk_id not in (select rowid from memory_chunks)`,
        )
        .run().changes;
    });
  }

  /** Mark a chunk embedded: status='done', record the model it was embedded with. */
  setEmbedDone(rowid: number, modelId: string): Promise<void> {
    return this.write((db) => {
      db.prepare(`update memory_chunks set embed_status = 'done', model_id = ? where rowid = ?`).run(
        modelId,
        rowid,
      );
    });
  }

  /**
   * Set a chunk's embed status (failed-retry → 'pending', exhausted → 'failed', or
   * 'skip' when embeddings are disabled). `maxRetries` chooses pending vs failed.
   */
  setEmbedFailed(rowid: number, attempts: number, maxRetries: number): Promise<void> {
    const status = attempts > maxRetries ? "failed" : "pending";
    return this.write((db) => {
      db.prepare(`update memory_chunks set embed_status = ? where rowid = ?`).run(status, rowid);
    });
  }

  /** Mark chunks 'skip' (embeddings intentionally off — lexical-only chunk, §6). */
  skipPendingEmbedding(): Promise<number> {
    return this.write(
      (db) =>
        db
          .prepare(`update memory_chunks set embed_status = 'skip' where embed_status = 'pending'`)
          .run().changes,
    );
  }

  /**
   * Invalidate the vector index for a model switch (§5a): every embedded/failed/skip
   * chunk goes back to 'pending' and loses its `model_id`, so the worker re-embeds
   * with the new active model. The lexical index is untouched. Returns the count.
   */
  resetAllEmbeddings(): Promise<number> {
    return this.write(
      (db) =>
        db
          .prepare(
            `update memory_chunks set embed_status = 'pending', model_id = null
             where embed_status in ('done', 'failed', 'skip')`,
          )
          .run().changes,
    );
  }

  /** Count chunks still awaiting embedding (for worker idle detection / logs). */
  countPendingEmbedding(): number {
    return this.read(
      (db) =>
        (
          db
            .prepare(`select count(*) as n from memory_chunks where embed_status = 'pending'`)
            .get() as { n: number }
        ).n,
    );
  }

  /** Document-embedding cache lookup (§5e): identical text+model never re-embeds. */
  getCachedEmbedding(textHash: string, modelId: string): Buffer | undefined {
    return this.read((db) => {
      const row = db
        .prepare(`select embedding from embedding_cache where text_hash = ? and model_id = ?`)
        .get(textHash, modelId) as { embedding: Buffer } | undefined;
      return row?.embedding;
    });
  }

  /** Store a document embedding in the cache (§5e). */
  putCachedEmbedding(textHash: string, modelId: string, embedding: Buffer): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert into embedding_cache (text_hash, model_id, embedding) values (?, ?, ?)
         on conflict(text_hash, model_id) do update set embedding = excluded.embedding`,
      ).run(textHash, modelId, embedding);
    });
  }

  // ── Agent sessions (durable session record) ───────────────────────
  // Spec §3–§5: a session's durable record is the frozen context prefix
  // (snapshot, written once) plus its transcript (rewritten atomically at each
  // turn boundary). The snapshot and transcript live in separate columns so the
  // large immutable prefix is NOT re-serialized through the single-writer queue
  // on every cheap transcript flush.

  /** Insert the initial `agent_sessions` placeholder row (spec §5, status='created'). */
  insertAgentSession(row: AgentSessionInsert): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert into agent_sessions (
          id, timeline_key, session_type, status, model_id,
          trigger_event_id, trigger_external_id, trigger_body,
          trigger_sender_id, trigger_sender_display_name,
          chat_upper_bound_ts,
          no_reply, created_at, started_at, updated_at
        ) values (
          @id, @timelineKey, @sessionType, @status, @modelId,
          @triggerEventId, @triggerExternalId, @triggerBody,
          @triggerSenderId, @triggerSenderDisplayName,
          @chatUpperBoundTs,
          0, @createdAt, @startedAt, @updatedAt
        )`,
      ).run({
        id: row.id,
        timelineKey: row.timelineKey,
        sessionType: row.sessionType,
        status: row.status,
        modelId: row.modelId ?? null,
        triggerEventId: row.triggerEventId ?? null,
        triggerExternalId: row.triggerExternalId ?? null,
        triggerBody: row.triggerBody ?? null,
        triggerSenderId: row.triggerSenderId ?? null,
        triggerSenderDisplayName: row.triggerSenderDisplayName ?? null,
        chatUpperBoundTs: row.chatUpperBoundTs ?? null,
        createdAt: row.createdAt,
        startedAt: row.startedAt ?? null,
        updatedAt: row.updatedAt,
      });
    });
  }

  /**
   * Accept a reply-resume of a COMPLETED session (spec RESUMABLE-SESSIONS §6):
   * atomically flip `completed → resuming` AND increment `resume_generation` in a
   * single CAS, returning the new generation, or `undefined` when the row is no
   * longer `completed` (already resumed by a racing reply, or never completed).
   *
   * The `where status = 'completed'` guard is the durable single-consumption
   * point: only the first accepted resume of a given state mutates the row, so the
   * prior run's outputs (tagged with the pre-bump generation on their
   * `timeline_events` rows) become stale forever and the same state can never be
   * continued twice. The in-memory fork guard (app.ts) is the synchronous
   * first-line defense; this CAS is the authoritative, cross-restart backstop.
   * Status moves through `resuming` exactly as the manual/failure resume path,
   * so `markRunning`/`markCompleted` drive the rest of the lifecycle unchanged.
   */
  acceptResumeGeneration(sessionId: string): Promise<number | undefined> {
    return this.readAndWrite((db) => {
      const now = Date.now();
      const result = db
        .prepare(
          `update agent_sessions
             set status = 'resuming',
                 resume_generation = resume_generation + 1,
                 updated_at = @now
           where id = @id and status = 'completed'`,
        )
        .run({ id: sessionId, now });
      if (result.changes === 0) return undefined;
      clearOfflineAudit(db, sessionId);
      const row = db
        .prepare(`select resume_generation from agent_sessions where id = ?`)
        .get(sessionId) as { resume_generation: number } | undefined;
      return row?.resume_generation;
    });
  }

  /**
   * Record a user interjection injected into a running session (ARCHITECTURE.md
   * §8/§11). Fire-and-forget on the single-writer queue, written at the steer site
   * after a successful inject; the `_ai` trigger maintains `session_interjections_fts`
   * so the session becomes reachable by the interjection's text. Cascades with the
   * parent session row.
   */
  insertSessionInterjection(row: SessionInterjectionInsert): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert into session_interjections (
          session_id, event_id, external_id, sender_id, sender_display_name,
          kind, body, created_at
        ) values (
          @sessionId, @eventId, @externalId, @senderId, @senderDisplayName,
          @kind, @body, @createdAt
        )`,
      ).run({
        sessionId: row.sessionId,
        eventId: row.eventId ?? null,
        externalId: row.externalId ?? null,
        senderId: row.senderId ?? null,
        senderDisplayName: row.senderDisplayName ?? null,
        kind: row.kind,
        body: row.body,
        createdAt: row.createdAt,
      });
    });
  }

  /**
   * Surface a no-op `agent_sessions` write. The session save/update methods all
   * target `where id = @id`; if that id does not exist the UPDATE silently
   * affects zero rows and the caller is none the wiser. A zero-change write here
   * means a wiring bug (the placeholder insert failed, or the row was deleted)
   * is losing snapshot/transcript/status data. We log a structured warning so
   * the no-op is visible, but deliberately do NOT throw: these run on the
   * fire-and-forget flush path (single-writer queue), and throwing could
   * destabilize it or reject unrelated queued writes.
   */
  private warnIfNoSessionRow(method: string, id: string, changes: number): void {
    if (changes === 0 && this.logger) {
      this.logger.warn(`${method}: no agent_sessions row matched id`, {
        method,
        sessionId: id,
      });
    }
  }

  /**
   * A session's request was re-rooted (ARCHITECTURE.md §8 "Late input"): its
   * trigger message was deleted by its sender and the first surviving part of
   * its trigger group became the trigger. The row's trigger columns follow, so
   * `getSessionIdForRequestEvent` and the duplicate check read the new root;
   * the reply-resume upper bound never moves back.
   */
  updateAgentSessionTrigger(
    id: string,
    trigger: { eventId: string; externalId?: string; body?: string; timestamp: number },
  ): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `update agent_sessions
            set trigger_event_id = @eventId, trigger_external_id = @externalId, trigger_body = @body,
                chat_upper_bound_ts = max(coalesce(chat_upper_bound_ts, 0), @timestamp), updated_at = @updatedAt
          where id = @id`,
      ).run({
        id,
        eventId: trigger.eventId,
        externalId: trigger.externalId ?? null,
        body: trigger.body ?? null,
        timestamp: trigger.timestamp,
        updatedAt: Date.now(),
      });
    });
  }

  /**
   * Update a session's status and any of the lifecycle timestamps/flags. Only
   * the fields provided in `opts` are written; `updated_at` is always bumped
   * (defaulting to now). Mirrors `markRunning/markCompleted/markDiscarded` from
   * spec §5.
   *
   * `started_at`/`completed_at` are forward-only (write-once in practice): the
   * lifecycle sets each exactly once (`markRunning`, `markCompleted`/
   * `markDiscarded`), and callers never rewind them. This is intentional — the
   * timestamps record when the session first entered each phase.
   */
  updateAgentSessionStatus(
    id: string,
    status: AgentSessionStatus,
    opts: {
      startedAt?: number;
      completedAt?: number;
      noReply?: boolean;
      error?: string | null;
      updatedAt?: number;
    } = {},
  ): Promise<void> {
    return this.write((db) => {
      if (status !== "completed" && status !== "discarded") clearOfflineAudit(db, id);
      const sets: string[] = ["status = @status", "updated_at = @updatedAt"];
      const params: Record<string, unknown> = {
        id,
        status,
        updatedAt: opts.updatedAt ?? Date.now(),
      };
      if (opts.startedAt !== undefined) {
        sets.push("started_at = @startedAt");
        params.startedAt = opts.startedAt;
      }
      if (opts.completedAt !== undefined) {
        sets.push("completed_at = @completedAt");
        params.completedAt = opts.completedAt;
      }
      if (opts.noReply !== undefined) {
        sets.push("no_reply = @noReply");
        params.noReply = opts.noReply ? 1 : 0;
      }
      if (opts.error !== undefined) {
        sets.push("error = @error");
        params.error = opts.error;
      }
      const result = db
        .prepare(`update agent_sessions set ${sets.join(", ")} where id = @id`)
        .run(params);
      this.warnIfNoSessionRow("updateAgentSessionStatus", id, result.changes);
    });
  }

  /**
   * Persist the frozen context snapshot for a session (spec §3). Written ONCE,
   * when the build completes at session creation: the snapshot prefix, its
   * on-disk dump path, and the snapshot token estimate.
   *
   * The large snapshotJson is stored in agent_session_payloads (not
   * agent_sessions) so list queries never read the blob. context_dump_path and
   * token_estimate stay in agent_sessions (they are small and read by the detail
   * path's single-row fetch).
   */
  saveAgentSessionSnapshot(
    id: string,
    snapshot: {
      snapshotJson: string;
      dumpPath: string | null;
      tokenEstimate: number | null;
      updatedAt?: number;
    },
  ): Promise<void> {
    return this.write((db) => {
      const result = db
        .prepare(
          `update agent_sessions set
            context_dump_path = @dumpPath,
            token_estimate = @tokenEstimate,
            updated_at = @updatedAt
           where id = @id`,
        )
        .run({
          id,
          dumpPath: snapshot.dumpPath ?? null,
          tokenEstimate: snapshot.tokenEstimate ?? null,
          updatedAt: snapshot.updatedAt ?? Date.now(),
        });
      this.warnIfNoSessionRow("saveAgentSessionSnapshot", id, result.changes);
      if (result.changes > 0) {
        // Upsert the snapshot blob; ON CONFLICT UPDATE touches only
        // context_snapshot_json so an already-written transcript_json survives.
        db.prepare(
          `insert into agent_session_payloads (session_id, context_snapshot_json, transcript_json)
           values (@id, @snapshotJson, null)
           on conflict(session_id) do update set context_snapshot_json = excluded.context_snapshot_json`,
        ).run({ id, snapshotJson: snapshot.snapshotJson });
      }
    });
  }

  /**
   * Flush the session transcript (spec §3). Cheap, repeated at each turn
   * boundary. Touches ONLY `transcript_json` (in agent_session_payloads) and
   * `updated_at` (in agent_sessions); never re-serializes the large immutable
   * snapshot. The ON CONFLICT UPDATE touches only transcript_json so an
   * already-written context_snapshot_json survives intact.
   */
  saveAgentSessionTranscript(
    id: string,
    transcriptJson: string,
    updatedAt?: number,
  ): Promise<void> {
    return this.write((db) => {
      const now = updatedAt ?? Date.now();
      const result = db
        .prepare(`update agent_sessions set updated_at = @updatedAt where id = @id`)
        .run({ id, updatedAt: now });
      this.warnIfNoSessionRow("saveAgentSessionTranscript", id, result.changes);
      if (result.changes > 0) {
        db.prepare(
          `insert into agent_session_payloads (session_id, context_snapshot_json, transcript_json)
           values (@id, null, @transcriptJson)
           on conflict(session_id) do update set transcript_json = excluded.transcript_json`,
        ).run({ id, transcriptJson });
      }
    });
  }

  /**
   * Persist the session-level usage aggregate (spec TOKEN-USAGE-TRACKING §4.2).
   * Enqueued once per committed request via `attachSessionCapture`'s tracker
   * subscription — sessions make single-digit-to-low-tens of requests, so one
   * write per commit is negligible (no debounce needed). Touches the usage
   * columns, `model_id` (the actually-billed model, via `coalesce` so a null
   * arg never clobbers a recorded model), + `updated_at`; the large immutable
   * snapshot/transcript columns are untouched. `contextTokens` may be null (no
   * request committed yet) and is written through as such.
   */
  updateAgentSessionUsage(
    id: string,
    totals: SessionUsageTotals,
    modelId?: string | null,
  ): Promise<void> {
    return this.write((db) => {
      const result = db
        .prepare(
          `update agent_sessions set
            model_id = coalesce(@modelId, model_id),
            llm_requests = @llmRequests,
            usage_input_tokens = @inputTokens,
            usage_output_tokens = @outputTokens,
            usage_cache_read_tokens = @cacheReadTokens,
            usage_cache_write_tokens = @cacheWriteTokens,
            usage_cost = @cost,
            context_tokens = @contextTokens,
            updated_at = @updatedAt
           where id = @id`,
        )
        .run({
          id,
          modelId: modelId ?? null,
          llmRequests: totals.llmRequests,
          inputTokens: totals.inputTokens,
          outputTokens: totals.outputTokens,
          cacheReadTokens: totals.cacheReadTokens,
          cacheWriteTokens: totals.cacheWriteTokens,
          cost: totals.cost,
          contextTokens: totals.contextTokens ?? null,
          updatedAt: Date.now(),
        });
      this.warnIfNoSessionRow("updateAgentSessionUsage", id, result.changes);
    });
  }

  /**
   * Startup healing (spec §4): flip any session left mid-flight (`running` or
   * `created`) to `interrupted`, before the provider delivers events. No
   * auto-resume — but an `interrupted` row with viable resume material stays
   * MANUALLY resumable from the console (Decision D; the resume endpoint
   * accepts `failed-resumable` and `interrupted` alike). A session that died
   * while `resuming` (mid auto-resume) is healed to `failed-resumable` instead
   * — its snapshot + transcript are intact, so it too stays manually resumable
   * (spec CONCURRENCY-AND-RATE-LIMITING §6.2). Mirrors
   * `resetStaleActivations`/`resetStaleSummarizationJobs`. Returns the number of
   * rows healed.
   */
  resetStaleSessions(): Promise<number> {
    return this.write((db) => {
      const now = Date.now();
      const interrupted = db
        .prepare(
          `update agent_sessions set status = 'interrupted', updated_at = ?
           where status in ('running', 'created')`,
        )
        .run(now);
      const parked = db
        .prepare(
          `update agent_sessions set status = 'failed-resumable', updated_at = ?
           where status = 'resuming'`,
        )
        .run(now);
      return interrupted.changes + parked.changes;
    });
  }

  /** Read a single session record by id (spec §4), or undefined if absent. */
  getAgentSession(id: string): AgentSessionRow | undefined {
    return this.read((db) =>
      db
        .prepare(
          `select s.*, p.context_snapshot_json, p.transcript_json
           from agent_sessions s
           left join agent_session_payloads p on p.session_id = s.id
           where s.id = ?`,
        )
        .get(id) as AgentSessionRow | undefined,
    );
  }

  /**
   * One session's metadata columns only, without the context/transcript
   * payload blobs (the per-call gate of `read_session_record` needs the
   * timeline key and status, never the multi-MB rollout).
   */
  getAgentSessionMeta(id: string): AgentSessionMetaRow | undefined {
    return this.read((db) =>
      db
        .prepare(`select ${AGENT_SESSION_META_COLUMNS} from agent_sessions where id = ?`)
        .get(id) as AgentSessionMetaRow | undefined,
    );
  }

  /** A session's persisted transcript JSON (the payload table only), or null when absent. */
  getAgentSessionTranscriptJson(id: string): string | null {
    const row = this.read((db) =>
      db
        .prepare(`select transcript_json from agent_session_payloads where session_id = ?`)
        .get(id) as { transcript_json: string | null } | undefined,
    );
    return row?.transcript_json ?? null;
  }

  /**
   * The `agent_session_id` of each stored bot message among `externalIds` in
   * the room of `timelineKey` (its threads included, scoped like
   * {@link getEditedBody}). Messages without one (human messages, or bot
   * messages not sent from a session) are absent from the map. Used to show
   * the session id beside bot messages fetched from the provider by
   * `read_messages`, which carry no session attribution of their own.
   */
  getAgentSessionIdsByExternalIds(timelineKey: string, externalIds: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (externalIds.length === 0) return out;
    this.read((db) => {
      const lookup = botSessionIdLookup(db);
      for (const externalId of new Set(externalIds)) {
        const sessionId = lookup(timelineKey, externalId);
        if (sessionId) out.set(externalId, sessionId);
      }
    });
    return out;
  }

  /**
   * Persist a routed session's initial preloads (ARCHITECTURE.md §8h). Written
   * once at creation, after the placeholder insert (FIFO on the single-writer
   * queue), so a later resume re-applies exactly the same loaded tool set.
   */
  setSessionInitialPreloads(id: string, preloads: SessionRoutingState): Promise<void> {
    return this.write((db) => {
      const result = db
        .prepare(`update agent_sessions set initial_preloads = @json, updated_at = @updatedAt where id = @id`)
        .run({ id, json: JSON.stringify(preloads), updatedAt: Date.now() });
      this.warnIfNoSessionRow("setSessionInitialPreloads", id, result.changes);
    });
  }

  /** The routed initial preloads of a session (ARCHITECTURE.md §8h), or undefined. */
  getSessionInitialPreloads(id: string): SessionRoutingState | undefined {
    const row = this.read((db) =>
      db.prepare(`select initial_preloads from agent_sessions where id = ?`).get(id) as
        | { initial_preloads: string | null }
        | undefined,
    );
    if (!row?.initial_preloads) return undefined;
    try {
      const parsed = JSON.parse(row.initial_preloads) as Record<string, unknown>;
      const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
      // `tools` was stored by sessions created before W5 (tool loading now happens
      // via synthetic load_skill calls in the transcript).  Exposed as `legacyTools`
      // so the resume branch can load them into the registry before seedFromTranscript
      // (I3 compat, read-only — never written back).
      const legacyTools = strings(parsed["tools"]);
      return {
        skills: strings(parsed["skills"]),
        ...(typeof parsed["model"] === "string" ? { model: parsed["model"] } : {}),
        ...(Array.isArray(parsed["cascade"]) ? { cascade: strings(parsed["cascade"]) } : {}),
        ...(typeof parsed["thinkingLevel"] === "string" ? { thinkingLevel: parsed["thinkingLevel"] } : {}),
        ...(strings(parsed["tasks"]).length > 0 ? { tasks: strings(parsed["tasks"]) } : {}),
        ...(legacyTools.length > 0 ? { legacyTools } : {}),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Advance a session's gap-backfill lower bound (spec RESUMABLE-SESSIONS §9.2) to
   * `ts` — the latest member of the trigger group that just resumed it (== that
   * trigger's timestamp). Called on each accepted reply-resume AFTER the gap is
   * built from the prior bound, so the NEXT resume's gap starts where this one
   * ends. Single-writer write; mirrors `updateAgentSessionStatus`/`markRunning`.
   */
  setSessionChatUpperBound(id: string, ts: number): Promise<void> {
    return this.write((db) => {
      const result = db
        .prepare(
          `update agent_sessions set chat_upper_bound_ts = @ts, updated_at = @updatedAt where id = @id`,
        )
        .run({ id, ts, updatedAt: Date.now() });
      this.warnIfNoSessionRow("setSessionChatUpperBound", id, result.changes);
    });
  }

  /**
   * Sessions for a room, reverse-chron by creation (spec §8,
   * `GET /api/rooms/:key/sessions`). Matches the room key AND its thread
   * sub-timelines (`<roomKey>:thread:<root>`), so the room subsumes its threads
   * exactly as `listConsoleRooms` aggregates them — a session that landed on a
   * thread timeline stays reachable from its room. Read-only.
   *
   * Uses a UNION ALL of two separate index range probes on
   * idx_agent_sessions_timeline rather than an OR+LIKE, which forces a full
   * table scan through all overflow-page blob chains. The thread arm uses a
   * lexicographic range [key:thread:, key:thread;) — the semicolon (ASCII 59)
   * is immediately above the colon (58), so every `key:thread:<id>` falls in
   * this range. No LIKE metacharacter escaping is needed for range comparisons.
   */
  getAgentSessionsByTimeline(timelineKey: string, limit = 100): AgentSessionMetaRow[] {
    const threadFrom = `${timelineKey}:thread:`;
    const threadTo = `${timelineKey}:thread;`;
    return this.read((db) =>
      db
        .prepare(
          `select ${AGENT_SESSION_META_COLUMNS} from agent_sessions
           where timeline_key = @key
           union all
           select ${AGENT_SESSION_META_COLUMNS} from agent_sessions
           where timeline_key >= @threadFrom and timeline_key < @threadTo
           order by created_at desc
           limit @limit`,
        )
        .all({ key: timelineKey, threadFrom, threadTo, limit }) as AgentSessionMetaRow[],
    );
  }

  /**
   * Filtered/searched sessions for a timeline, reverse-chron by creation (console
   * sessions filter, ARCHITECTURE.md §11). All filters are AND-combined; within a
   * category (`statuses`, `sessionTypes`) the values are OR'd via `in (...)`.
   * `triggerMatch` is an already-sanitized, column-agnostic FTS5 MATCH expression
   * (built by `sanitizeTriggerFtsMatch` in the handler, mirroring `searchChatIndex`'s
   * match-agnostic contract). When present, a session matches if the text hits its
   * **trigger** body (`agent_sessions_fts`) **OR** any of its **interjection** bodies
   * (`session_interjections_fts`) — both are user messages the session acted on, so the
   * "timeline message → session" debug path finds the session by either (§8/§11). The
   * two are OR'd via subqueries (not a JOIN) so a session is returned once regardless of
   * how many interjections match. With no filters this degenerates to the same result
   * as `getAgentSessionsByTimeline`. Read-only.
   */
  searchAgentSessionsByTimeline(
    timelineKey: string,
    opts: {
      triggerMatch?: string;
      statuses?: AgentSessionStatus[];
      sessionTypes?: string[];
      limit?: number;
    } = {},
  ): AgentSessionMetaRow[] {
    const limit = opts.limit ?? 100;
    const threadFrom = `${timelineKey}:thread:`;
    const threadTo = `${timelineKey}:thread;`;
    return this.read((db) => {
      // Room + its thread sub-timelines — two index-range probes via a rowid
      // IN subquery instead of an OR+LIKE, which prevents the planner from
      // using idx_agent_sessions_timeline and causes a full table scan through
      // all blob overflow-page chains. The subquery materialises only rowids (8
      // bytes each) so its cost is proportional to the matching rows, not the
      // table size. The FTS and interjection filters below then probe by s.rowid
      // against the actual agent_sessions table (not the CTE), so the
      // FTS external-content index's rowid mapping stays correct.
      const where: string[] = [
        `s.rowid in (
           select rowid from agent_sessions where timeline_key = @timelineKey
           union all
           select rowid from agent_sessions
             where timeline_key >= @threadFrom and timeline_key < @threadTo
         )`,
      ];
      const params: Record<string, unknown> = {
        timelineKey,
        threadFrom,
        threadTo,
        limit,
      };
      if (opts.triggerMatch) {
        params.ftsMatch = opts.triggerMatch;
        where.push(
          `(s.rowid in (select rowid from agent_sessions_fts where agent_sessions_fts match @ftsMatch)
            or exists (
              select 1 from session_interjections si
              where si.session_id = s.id
                and si.rowid in (
                  select rowid from session_interjections_fts
                  where session_interjections_fts match @ftsMatch
                )
            ))`,
        );
      }
      const inClause = (col: string, values: string[], prefix: string): void => {
        const keys = values.map((v, i) => {
          params[`${prefix}${i}`] = v;
          return `@${prefix}${i}`;
        });
        where.push(`${col} in (${keys.join(", ")})`);
      };
      if (opts.statuses && opts.statuses.length > 0) {
        inClause("s.status", opts.statuses, "st");
      }
      if (opts.sessionTypes && opts.sessionTypes.length > 0) {
        inClause("s.session_type", opts.sessionTypes, "ty");
      }
      return db
        .prepare(
          `select ${AGENT_SESSION_META_COLUMNS_ALIASED} from agent_sessions s
           where ${where.join(" and ")}
           order by s.created_at desc
           limit @limit`,
        )
        .all(params) as AgentSessionMetaRow[];
    });
  }

  /**
   * Distinct `session_type` values present for a timeline (console sessions filter,
   * ARCHITECTURE.md §11). Backs the type-filter options — statuses are a fixed enum
   * the UI knows, but session types are open-ended, so the filter offers exactly the
   * types that actually occur in this room. Ordered for a stable menu. Read-only.
   *
   * Uses a UNION ALL of two index-range probes (same pattern as
   * getAgentSessionsByTimeline) to avoid a full table scan.
   */
  getAgentSessionTimelineFacets(timelineKey: string): { types: string[] } {
    const threadFrom = `${timelineKey}:thread:`;
    const threadTo = `${timelineKey}:thread;`;
    return this.read((db) => {
      const rows = db
        .prepare(
          `select distinct session_type from (
             select session_type from agent_sessions where timeline_key = @key
             union all
             select session_type from agent_sessions
               where timeline_key >= @threadFrom and timeline_key < @threadTo
           )
           order by session_type`,
        )
        .all({ key: timelineKey, threadFrom, threadTo }) as Array<{ session_type: string }>;
      return { types: rows.map((r) => r.session_type) };
    });
  }

  /**
   * Count `agent_sessions` rows for a timeline of a given session type created
   * at/after `since` (ARCHITECTURE.md §9g). Backs the proactive scheduler's
   * derived daily budget: because the placeholder row is inserted at session
   * start and persists regardless of outcome, this count includes sent AND
   * `NO_REPLY` (and even crash-discarded) proactive sessions with no extra state.
   * Read-only. The `idx_agent_sessions_timeline(timeline_key, created_at)` index
   * covers the timeline+time predicate; session_type is filtered in-row (the
   * per-tick frequency is far too low to warrant a dedicated index).
   */
  countSessionsByType(timelineKey: string, sessionType: string, since: number): number {
    return this.read((db) => {
      const row = db
        .prepare(
          `select count(*) as n from agent_sessions
           where timeline_key = ? and session_type = ? and created_at >= ?`,
        )
        .get(timelineKey, sessionType, since) as { n: number };
      return row.n;
    });
  }

  /**
   * One row per ROOM for the console room list (spec §8, `GET /api/rooms`),
   * reverse-chron by latest activity. The anchor set is the UNION of timelines
   * that have `timeline_events` OR have `agent_sessions` rows (issue #6): a
   * timeline whose events were pruned (§13 delete-events / retention sweep) but
   * whose sessions persist must still appear so its sessions stay reachable via
   * room→session drill-down.
   *
   * Thread sub-timelines (`<roomKey>:thread:<root>`) are first-class timelines
   * with their own context/summarization (matrix/inbound.ts), but they resolve to
   * their parent room's label and would otherwise list as indistinguishable
   * duplicate "rooms". So each anchor is mapped to its canonical room key (the
   * `:thread:<root>` suffix stripped) and the union is **grouped by room**: one row
   * per room, with `event_count`/`session_count` summed and `last_activity_at`
   * maxed across the room and all its threads. The room→session drill-down
   * (`getAgentSessionsByTimeline` &c.) matches the same room+threads set, so the
   * aggregated count stays consistent and thread sessions remain reachable.
   * `display_name`/`timeline_state` come from the room key itself. `last_activity_at`
   * per timeline is its max event timestamp, falling back to the latest session
   * activity (`max(created_at, updated_at)`) when no events survive, so reverse-chron
   * ordering stays sensible. Pure read.
   *
   * Perf shape (this is the console's 5s-poll hot query): per-timeline counts and
   * the event max come from ONE grouped-aggregation pass over each table's covering
   * timeline index (`idx_timeline_events_timeline_time`, `idx_agent_sessions_timeline`)
   * — no per-anchor correlated scans. The earlier correlated-subquery form scanned
   * the full timeline_events index twice (anchor UNION + per-anchor counts) and was
   * the last >1s console query at production scale. The session-activity fallback
   * stays a correlated seek deliberately: coalesce short-circuits it to event-less
   * timelines only, so `updated_at` (not in any covering index — reading it walks
   * each row past the fat trigger_body payload) is fetched for those few rows
   * instead of every session.
   */
  listConsoleRooms(limit = 500): RoomSummaryRow[] {
    return this.read((db) =>
      db
        .prepare(
          `with per_timeline as (
             -- Trigger-maintained (TIMELINE_COUNTS_SCHEMA): a few hundred rows,
             -- never a scan of the event/session tables.
             select timeline_key, event_count, session_count, last_event_at
               from timeline_counts
              where event_count > 0 or session_count > 0
           ),
           mapped as (
             select
               -- Canonical room key: strip a :thread:<root> suffix so a room and its
               -- threads collapse to one row. ':thread:' only ever appears as the
               -- live-inserted separator (matrix/inbound.ts), never inside a room id.
               case when timeline_key like '%:thread:%'
                    then substr(timeline_key, 1,
                                instr(timeline_key, ':thread:') - 1)
                    else timeline_key end as room_key,
               event_count,
               session_count,
               coalesce(
                 last_event_at,
                 (select max(max(s.created_at, s.updated_at)) from agent_sessions s
                    where s.timeline_key = per_timeline.timeline_key),
                 0
               ) as last_activity_at
             from per_timeline
           ),
           rooms as (
             select room_key,
                    max(last_activity_at) as last_activity_at,
                    sum(event_count) as event_count,
                    sum(session_count) as session_count
             from mapped
             group by room_key
           )
           select
             rooms.room_key as timeline_key,
             coalesce(
               (select m.display_name from room_metadata m
                 where m.timeline_key = rooms.room_key),
               rooms.room_key
             ) as display_name,
             coalesce(
               (select c.timeline_state from timeline_compaction_state c
                 where c.timeline_key = rooms.room_key),
               'inactive'
             ) as timeline_state,
             rooms.last_activity_at as last_activity_at,
             rooms.event_count as event_count,
             rooms.session_count as session_count
           from rooms
           order by last_activity_at desc
           limit ?`,
        )
        .all(limit) as RoomSummaryRow[],
    );
  }

  /**
   * Backing data for a summary (spec §12 detail column): the raw timeline events
   * it covers (`summary_events`, ordered) and the child summaries it condenses
   * (`summary_parents`, ordered). Returns both arrays; one is typically empty
   * depending on the summary's level. Pure read.
   */
  getSummaryLineage(id: string): SummaryLineage {
    return this.read((db) => {
      const eventRows = db
        .prepare(
          `select te.event_json as event_json
             from summary_events se
             join timeline_events te on te.id = se.event_id
            where se.summary_id = ?
            order by se.ordinal asc`,
        )
        .all(id) as Array<{ event_json: string }>;
      const childRows = db
        .prepare(
          `select s.* from summary_parents sp
             join summaries s on s.id = sp.parent_id
            where sp.summary_id = ?
            order by sp.ordinal asc`,
        )
        .all(id) as SummaryRow[];
      return {
        events: eventRows.map((row) => JSON.parse(row.event_json) as CanonicalChatEvent),
        children: childRows.map(mapSummaryRow),
      };
    });
  }

  /**
   * A single media asset by its id (= `${eventId}:attach:${index}`, which is
   * also the `attachmentId` carried in externalized image refs — see
   * `mediaAssetToAttachmentMeta`). Backs `GET /api/media/:ref`. Pure read.
   */
  getMediaAssetById(id: string): MediaAssetRow | undefined {
    return this.read((db) =>
      db.prepare(`select * from media_assets where id = ?`).get(id) as
        | MediaAssetRow
        | undefined,
    );
  }

  // ── Pipeline monitor reads (ARCHITECTURE.md §11) ──────────────────────────

  /**
   * Status-bucket counts for a pipeline's full history (the `/api/pipelines`
   * dashboard feed). Read from the trigger-maintained `pipeline_counts` table
   * ({@link PIPELINE_COUNTS_SCHEMA}) — a handful of bucket rows per pool, never a
   * scan of the pool table — and folded into the {@link PipelineCounts} buckets:
   * a `pending` row with `attempts > 0` is `retrying` (no explicit state exists);
   * for captioning, `eligibility` splits fresh `pending` rows into real backlog
   * vs the derived `deferred` bucket by applying the config to each bucket's packed
   * parent-event facts ({@link captionEligibleBits}). `excluded` is diary-only.
   * DB-derived (survives restart; rebuilt from the base tables at every open).
   * Pure read.
   */
  getPipelineCounts(pool: PipelineId, eligibility?: CaptionEligibility): PipelineCounts {
    const spec = PIPELINE_COUNT_SPECS[pool];
    const rows = this.read(
      (db) =>
        db
          .prepare(`select status, retrying, elig, n from pipeline_counts where pool = ?`)
          .all(pool) as Array<{ status: string; retrying: number; elig: number; n: number }>,
    );
    const counts: PipelineCounts = {
      pending: 0,
      processing: 0,
      retrying: 0,
      done: 0,
      failed: 0,
      skipped: 0,
      deferred: 0,
      excluded: 0,
    };
    for (const row of rows) {
      // Clamp: a bucket can only go negative through drift the next open() heals.
      const n = Math.max(0, row.n);
      if (n === 0) continue;
      if (row.status === "pending") {
        if (row.retrying) counts.retrying += n;
        else if (pool === "captioning" && eligibility && !captionEligibleBits(row.elig, eligibility))
          counts.deferred += n;
        else counts.pending += n;
      } else if (row.status === "processing") counts.processing += n;
      else if (spec.done.includes(row.status)) counts.done += n;
      else if (row.status === "failed") counts.failed += n;
      else if (row.status === "skipped") counts.skipped += n;
      else if (row.status === "excluded" && pool === "diary") counts.excluded += n;
    }
    return counts;
  }

  /**
   * Recompute the materialized `pipeline_counts` table from the base tables
   * (see {@link PIPELINE_COUNTS_SCHEMA}). Runs automatically at every open; exposed
   * for tests and operator repair.
   */
  rebuildPipelineCounts(): Promise<void> {
    return this.write((db) => rebuildPipelineCounts(db));
  }

  /**
   * Recompute the materialized `timeline_counts` table (see
   * {@link TIMELINE_COUNTS_SCHEMA}). Runs automatically at every open; exposed for
   * tests and operator repair.
   */
  rebuildTimelineCounts(): Promise<void> {
    return this.write((db) => rebuildTimelineCounts(db));
  }

  /**
   * One keyset-paginated page of a pipeline's items (the `/api/pipelines/:pool/items`
   * feed), reverse-chron on `(updatedAt, id)`. `status`/`room` are optional indexed
   * filters. The cursor is opaque (base64 of `(sortValue, id)`); a fetched-one-extra
   * probe sets `nextCursor`. `defaultMaxRetries` is the pool's configured retry cap,
   * stamped onto items whose pool has no per-row max (enrichment/captioning/diary;
   * summarization carries its own `max_retries`). Pure read.
   */
  listPipelineItems(
    pool: PipelineId,
    query: PipelineItemQuery,
    defaultMaxRetries: number,
    eligibility?: CaptionEligibility,
  ): PipelineItemPage {
    const spec = PIPELINE_LIST_SPECS[pool];
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const cursor = decodePipelineCursor(query.cursor);

    const where: string[] = [];
    const params: Record<string, unknown> = {};
    // The default (no-chip) view of a pool with a `defaultScope` uses that single
    // predicate instead of `scope` (which it already implies) so the planner stays
    // on the pool's partial "active" index; every other branch uses `scope`.
    const usesDefaultScope = !query.status && spec.defaultScope != null;
    if (spec.scope && !usesDefaultScope) where.push(spec.scope);
    // Captioning `deferred` (never-claimed pending under the current config). The
    // fragment inlines its config booleans, so it needs no bind params. Only the
    // captioning pool supplies `eligibility`; absent ⇒ no deferred partition.
    const eligibleSql = pool === "captioning" && eligibility ? captionEligibleSql(eligibility) : null;
    const deferredSql = eligibleSql
      ? `${spec.statusCol} = 'pending' and ${spec.attemptsCol} = 0 and not ${eligibleSql}`
      : null;
    // `pending`/`retrying` are the two count buckets that share the raw `pending`
    // status (retrying = pending with prior attempts); filter on the same predicate
    // the counts use so a chip's rows match its badge. Any other value is a raw
    // status match.
    if (query.status === "retrying") {
      where.push(`${spec.statusCol} = 'pending' and ${spec.attemptsCol} > 0`);
    } else if (query.status === "pending") {
      // The `pending` chip mirrors the honest count: deferred (never-claimed)
      // captioning rows are excluded — they live under the `deferred` chip.
      where.push(`${spec.statusCol} = 'pending' and ${spec.attemptsCol} = 0`);
      if (eligibleSql) where.push(eligibleSql);
    } else if (query.status === "deferred" && deferredSql) {
      where.push(deferredSql);
    } else if (query.status) {
      where.push(`${spec.statusCol} = @status`);
      params.status = query.status;
    } else {
      // Default (unfiltered) view: hide the terminal-noise that otherwise drowns
      // the list into an all-message timeline — `skipped` (nothing to do) for every
      // pool, `excluded` (visibility-gated, diary-only) and captioning's
      // config-`deferred` pending. All stay reachable via their explicit chip.
      // `defaultScope` (enrichment) folds the `skipped` + scope exclusion into the
      // one index-matching predicate; pools without it fall back to `scope` (pushed
      // above) + plain inequality filters.
      where.push(spec.defaultScope ?? `${spec.statusCol} not in ('skipped', 'excluded')`);
      if (deferredSql) where.push(`not (${deferredSql})`);
    }
    if (query.room) {
      where.push(`${spec.roomCol} = @room`);
      params.room = query.room;
    }
    if (cursor) {
      where.push(
        `(${spec.sortCol} < @cursorSort or (${spec.sortCol} = @cursorSort and ${spec.idCol} < @cursorId))`,
      );
      params.cursorSort = cursor.s;
      params.cursorId = cursor.id;
    }
    // Fetch one extra row to learn whether a further page exists.
    params.limit = limit + 1;

    const whereSql = where.length > 0 ? `where ${where.join(" and ")}` : "";
    const sql = `${spec.selectFrom} ${whereSql}
      order by ${spec.sortCol} desc, ${spec.idCol} desc
      limit @limit`;

    const rows = this.read(
      (db) => db.prepare(sql).all(params) as Array<Record<string, unknown>>,
    );
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items = pageRows.map((row) => spec.project(row, defaultMaxRetries, eligibility));
    const last = items[items.length - 1];
    const nextCursor =
      hasMore && last ? encodePipelineCursor({ s: last.updatedAt, id: last.id }) : null;
    return { items, nextCursor };
  }

  /**
   * A single pipeline item by id (backs `/api/pipelines/:pool/items/:id`), using
   * the same projection + scope as {@link listPipelineItems}. Returns undefined
   * when the id is unknown OR falls outside the pool's scope (e.g. a non
   * image/video/audio media asset, or an `inactive` enrichment event) — so an
   * out-of-track id reads as a 404, never a partial item. Pure read.
   */
  getPipelineItem(
    pool: PipelineId,
    id: string,
    defaultMaxRetries: number,
    eligibility?: CaptionEligibility,
  ): PipelineItem | undefined {
    const spec = PIPELINE_LIST_SPECS[pool];
    const where = [spec.scope, `${spec.idCol} = @id`].filter(Boolean).join(" and ");
    const sql = `${spec.selectFrom} where ${where} limit 1`;
    const row = this.read(
      (db) => db.prepare(sql).get({ id }) as Record<string, unknown> | undefined,
    );
    return row ? spec.project(row, defaultMaxRetries, eligibility) : undefined;
  }

  /**
   * Manual retry (ARCHITECTURE.md §11, Phase 5): re-enqueue a terminal item —
   * status→pending, attempts→0, error cleared. Gated by per-pool safety
   * ({@link PIPELINE_SAFE_RETRY}): `processing` (in-flight) and the deferred unsafe
   * states (summarization `complete`, diary `done`) are rejected with
   * `not_retryable` (the caller maps that to a 409). The reset is idempotent and
   * goes through the single-writer queue; the pool re-claims on its next tick (the
   * server additionally pokes the pool's notify seam for immediacy). Terminal safe
   * states are never auto-claimed, so the read-then-write needs no extra CAS.
   */
  async retryPipelineItem(pool: PipelineId, id: string): Promise<PipelineRetryOutcome> {
    const item = this.getPipelineItem(pool, id, 0);
    if (!item) return { ok: false, code: "not_found" };
    if (!PIPELINE_SAFE_RETRY[pool].includes(item.status)) {
      return { ok: false, code: "not_retryable", itemStatus: item.status };
    }
    const now = Date.now();
    await this.write((db) => {
      switch (pool) {
        case "enrichment":
          db.prepare(
            `update timeline_events set enrichment_status = 'pending', enrichment_retries = 0, updated_at = ? where id = ?`,
          ).run(now, id);
          break;
        case "captioning":
          db.prepare(
            `update media_assets set caption_status = 'pending', caption_attempts = 0, caption_error = null, updated_at = ? where id = ?`,
          ).run(now, id);
          break;
        case "summarization":
          db.prepare(
            `update summarization_jobs set status = 'pending', attempts = 0, error = null, updated_at = ? where id = ?`,
          ).run(now, id);
          break;
        case "diary":
          db.prepare(
            `update summaries set diary_status = 'pending', diary_attempts = 0 where id = ?`,
          ).run(id);
          break;
      }
    });
    return { ok: true };
  }

  /**
   * Bulk retry (ARCHITECTURE.md §11, Phase 5): reset every `failed` item in a pool
   * to `pending` (attempts→0, error cleared). Restricted to the unambiguously-safe
   * `failed` state — a thin wrapper over the per-item reset. Returns the count
   * re-enqueued. Goes through the single-writer queue.
   */
  retryFailedPipelineItems(pool: PipelineId): Promise<number> {
    const now = Date.now();
    return this.write((db) => {
      switch (pool) {
        case "enrichment":
          return db
            .prepare(
              `update timeline_events set enrichment_status = 'pending', enrichment_retries = 0, updated_at = ? where enrichment_status = 'failed'`,
            )
            .run(now).changes;
        case "captioning":
          return db
            .prepare(
              `update media_assets set caption_status = 'pending', caption_attempts = 0, caption_error = null, updated_at = ?
               where caption_status = 'failed' and media_type in ('image', 'video', 'audio')`,
            )
            .run(now).changes;
        case "summarization":
          return db
            .prepare(
              `update summarization_jobs set status = 'pending', attempts = 0, error = null, updated_at = ? where status = 'failed'`,
            )
            .run(now).changes;
        case "diary":
          return db
            .prepare(`update summaries set diary_status = 'pending', diary_attempts = 0 where diary_status = 'failed'`)
            .run().changes;
      }
    });
  }

  // --- Passive reaction store (ARCHITECTURE.md §6/§9f) ---

  /**
   * Upsert one reaction (action "add"). Idempotent on duplicate delivery:
   * `insert or ignore` keyed on the reaction's own event id leaves any existing
   * row (including a tombstoned one) untouched. Note `or ignore` also swallows
   * CHECK-constraint failures (e.g. a `kind` outside the allowed set) silently —
   * the narrowed `ReactionUpsert.kind` union is the compile-time guard against that.
   */
  upsertReaction(row: ReactionUpsert): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert or ignore into reactions (
           reaction_event_id, timeline_key, target_event_id, sender_id, sender_display,
           kind, display, shortcode, normalized_key, reacted_at, observed_at
         ) values (
           @reactionEventId, @timelineKey, @targetEventId, @senderId, @senderDisplay,
           @kind, @display, @shortcode, @normalizedKey, @reactedAt, @observedAt
         )`,
      ).run(row);
    });
  }

  /**
   * Tombstone a reaction (un-react): set `redacted_at` once. The `redacted_at is
   * null` guard makes a duplicate redaction a no-op and preserves the first
   * removal's timestamp. Returns rows updated — 0 when the id is unknown (a
   * redaction of a non-reaction event, or a reaction never surfaced) or already
   * tombstoned.
   */
  tombstoneReaction(reactionEventId: string, redactedAt: number): Promise<number> {
    return this.write(
      (db) =>
        db
          .prepare(
            `update reactions set redacted_at = @redactedAt
             where reaction_event_id = @reactionEventId and redacted_at is null`,
          )
          .run({ reactionEventId, redactedAt }).changes,
    );
  }

  /**
   * Bulk-tombstone all live reactions on a target message, regardless of emoji or
   * sender. Used for Discord `MESSAGE_REACTION_REMOVE_ALL` (spec §10.1).
   * Idempotent: a second call returns 0 changed rows but does not error.
   * Returns the count of rows newly tombstoned (0 when none were live).
   */
  tombstoneReactionsByTargetEvent(targetEventId: string, redactedAt: number): Promise<number> {
    return this.write(
      (db) =>
        db
          .prepare(
            `update reactions set redacted_at = @redactedAt
             where target_event_id = @targetEventId and redacted_at is null`,
          )
          .run({ targetEventId, redactedAt }).changes,
    );
  }

  /**
   * Bulk-tombstone all live reactions on a target message for one specific
   * `normalized_key` (emoji). Used for Discord `MESSAGE_REACTION_REMOVE_EMOJI`
   * (spec §10.1). Idempotent: a second call returns 0 changed rows.
   * Returns the count of rows newly tombstoned (0 when none were live).
   */
  tombstoneReactionsByTargetAndKey(
    targetEventId: string,
    normalizedKey: string,
    redactedAt: number,
  ): Promise<number> {
    return this.write(
      (db) =>
        db
          .prepare(
            `update reactions set redacted_at = @redactedAt
             where target_event_id = @targetEventId
               and normalized_key = @normalizedKey
               and redacted_at is null`,
          )
          .run({ targetEventId, normalizedKey, redactedAt }).changes,
    );
  }

  /**
   * View A: deduped reaction counts for a batch of target messages, keyed by
   * target event id. Each value is that message's reactions grouped by
   * `normalizedKey` with a distinct-sender count, ordered count desc then display
   * asc (matching `react`/`list_reactions`). Tombstoned rows are excluded; targets
   * with no live reactions are simply absent from the map.
   *
   * Matches purely on `target_event_id` (a globally-unique Matrix event id) — not
   * on timeline_key, which is not derivable from a reaction event (see the
   * reactions schema). The caller passes the exact event ids it is rendering, so
   * there is no cross-room leakage.
   */
  getReactionAggregates(targetEventIds: string[]): Map<string, ReactionAggregateRow[]> {
    const result = new Map<string, ReactionAggregateRow[]>();
    if (targetEventIds.length === 0) return result;
    return this.read((db) => {
      const batchSize = 500;
      for (let i = 0; i < targetEventIds.length; i += batchSize) {
        const batch = targetEventIds.slice(i, i + batchSize);
        const placeholders = batch.map(() => "?").join(", ");
        const rows = db
          .prepare(
            // Bare aggregates over a GROUP BY pick an arbitrary row in SQLite, so a
            // normalized_key group whose rows differ only by a variation selector
            // (`❤️` vs `❤`) would yield a non-deterministic glyph + sort key. Take a
            // stable representative for each non-grouped column via min(). `kind` is
            // constant within a normalized_key group (unicode glyph vs custom mxc://),
            // so min(kind) is a coherent pairing, not an arbitrary cross-row mix.
            // The final `normalized_key asc` is a total-order tiebreaker (the GROUP BY
            // key is unique per group) so equal-(count, display) groups don't sort in
            // SQLite-undefined order. Together this makes the result byte-for-byte
            // deterministic (ARCHITECTURE.md §9 invariant).
            `select target_event_id as targetEventId, normalized_key as normalizedKey,
                    min(kind) as kind, min(display) as display, min(shortcode) as shortcode,
                    count(distinct sender_id) as count
             from reactions
             where target_event_id in (${placeholders})
               and redacted_at is null
             group by target_event_id, normalized_key
             order by count desc, display asc, normalized_key asc`,
          )
          .all(...batch) as ReactionAggregateRow[];
        for (const row of rows) {
          const list = result.get(row.targetEventId);
          if (list) list.push(row);
          else result.set(row.targetEventId, [row]);
        }
      }
      return result;
    });
  }

  /**
   * View B: live (non-tombstoned) reactions on a batch of target messages, ordered
   * oldest-first by `reacted_at`. The caller (context builder) coalesces these per
   * (target, normalizedKey) and applies the recency horizon + name cap. Flat list
   * across all targets. Matches on `target_event_id` only (see
   * {@link getReactionAggregates}).
   */
  getDiscreteReactions(targetEventIds: string[]): DiscreteReactionRow[] {
    if (targetEventIds.length === 0) return [];
    return this.read((db) => {
      const rows: DiscreteReactionRow[] = [];
      const batchSize = 500;
      for (let i = 0; i < targetEventIds.length; i += batchSize) {
        const batch = targetEventIds.slice(i, i + batchSize);
        const placeholders = batch.map(() => "?").join(", ");
        rows.push(
          ...(db
            .prepare(
              `select reaction_event_id as reactionEventId, target_event_id as targetEventId,
                      timeline_key as timelineKey,
                      sender_id as senderId, sender_display as senderDisplay,
                      normalized_key as normalizedKey, kind, display, shortcode,
                      reacted_at as reactedAt
               from reactions
               where target_event_id in (${placeholders})
                 and redacted_at is null
               order by reacted_at asc, reaction_event_id asc`,
            )
            .all(...batch) as DiscreteReactionRow[]),
        );
      }
      return rows;
    });
  }

  // ── User identity store (§6.5) ───────────────────────────────────────────────
  // Data-presence-driven: only called by the ingest path when the sender has a
  // `username` field. Matrix senders never have one, so the Matrix path is a
  // guaranteed zero-write path (no config knob, no predicate — falls out of data
  // absence). Discord (Phase 7) will write here for every username-carrying event.

  /**
   * Upsert the current identity for a known sender.
   *
   * Three cases:
   * 1. No existing row → INSERT current values (first sight).
   * 2. Existing row; `username` unchanged → UPDATE `last_seen` only (no alias row).
   * 3. Existing row; `username` changed → demote old (username, display_name) to
   *    `user_identity_aliases`, UPDATE current row, evict aliases beyond bound.
   *
   * `displayName`-only changes (username same) update the current row without
   * creating an alias entry, since retrieval alias expansion keys on usernames.
   * isSelf senders are included — operator-side bot renames are absorbed this way.
   */
  async upsertUserIdentity(input: UserIdentityUpsertInput): Promise<void> {
    return this.write((db) => {
      const existing = db
        .prepare(
          `select username, display_name from user_identities
           where provider = ? and user_id = ?`,
        )
        .get(input.provider, input.userId) as
        | { username: string; display_name: string | null }
        | undefined;

      const now = input.observedAt;

      if (!existing) {
        // Case 1: first sight — insert current values.
        db.prepare(
          `insert into user_identities
             (provider, user_id, username, display_name, first_seen, last_seen, updated_at)
           values (?, ?, ?, ?, ?, ?, ?)`,
        ).run(input.provider, input.userId, input.username, input.displayName ?? null, now, now, now);
        return;
      }

      const usernameChanged = existing.username !== input.username;

      if (usernameChanged) {
        // Case 3: username changed — demote old identity to alias history.
        db.prepare(
          `insert into user_identity_aliases
             (provider, user_id, username, display_name, recorded_at)
           values (?, ?, ?, ?, ?)`,
        ).run(input.provider, input.userId, existing.username, existing.display_name, now);

        // Evict oldest aliases when the bound is exceeded (bound = 16).
        // Count current aliases, delete lowest rowids beyond the cap.
        const count = (
          db
            .prepare(
              `select count(*) as n from user_identity_aliases
               where provider = ? and user_id = ?`,
            )
            .get(input.provider, input.userId) as { n: number }
        ).n;

        if (count > USER_IDENTITY_ALIAS_BOUND) {
          const excess = count - USER_IDENTITY_ALIAS_BOUND;
          db.prepare(
            `delete from user_identity_aliases
             where provider = ? and user_id = ?
               and rowid in (
                 select rowid from user_identity_aliases
                 where provider = ? and user_id = ?
                 order by rowid asc
                 limit ?
               )`,
          ).run(input.provider, input.userId, input.provider, input.userId, excess);
        }
      }

      if (usernameChanged || existing.display_name !== (input.displayName ?? null)) {
        // Username or display_name changed: update current row.
        db.prepare(
          `update user_identities
           set username = ?, display_name = ?, last_seen = ?, updated_at = ?
           where provider = ? and user_id = ?`,
        ).run(
          input.username,
          input.displayName ?? null,
          now,
          now,
          input.provider,
          input.userId,
        );
      } else {
        // Case 2: nothing changed — only bump last_seen.
        db.prepare(
          `update user_identities set last_seen = ?
           where provider = ? and user_id = ?`,
        ).run(now, input.provider, input.userId);
      }
    });
  }

  /**
   * Batch-resolve current identities for a set of (provider, userId) pairs.
   * Returns a `Map<"provider:userId", CurrentIdentity>` for render-time
   * overrides (§6.5 bullet 2). Pairs with no row in `user_identities` are
   * absent from the map — the caller falls back to per-event stored values,
   * making Matrix (which never writes here) byte-identical with no config knob.
   *
   * Implemented as one query per `(provider, user_id)` batch rather than a
   * single parameterized IN over a compound PK — SQLite's handling of multi-
   * column IN is not concise and the typical per-window unique-sender count is
   * small (< 20). For very large windows the per-batch overhead is negligible
   * vs the rendering work that follows.
   */
  getUserIdentityMap(
    pairs: ReadonlyArray<{ provider: string; userId: string }>,
  ): Map<string, CurrentIdentity> {
    if (pairs.length === 0) return new Map();
    return this.read((db) => {
      const result = new Map<string, CurrentIdentity>();
      const stmt = db.prepare(
        `select username, display_name from user_identities
         where provider = ? and user_id = ?`,
      );
      for (const { provider, userId } of pairs) {
        const row = stmt.get(provider, userId) as
          | { username: string; display_name: string | null }
          | undefined;
        if (row) {
          result.set(`${provider}:${userId}`, {
            username: row.username,
            displayName: row.display_name,
          });
        }
      }
      return result;
    });
  }

  /**
   * Batch-resolve human-facing labels for a set of bare sender ids (MXIDs /
   * Discord snowflakes — no provider qualifier, matching how the per-user-limits
   * ledger stores `trigger_sender_id`). Powers the console's per-user displays.
   *
   * Per id: `username` + `display_name` come from `user_identities` (Discord
   * writes both; Matrix never writes here, so both miss), and a missing display
   * name falls back to the most recent non-null
   * `agent_sessions.trigger_sender_display_name` — the same unified lookup the
   * usage leaderboard uses, covering Matrix senders. Ids with neither source
   * resolve to `{ null, null }` and the caller renders the raw id.
   *
   * The id is matched WITHOUT the provider column: the two providers' id spaces
   * cannot collide (MXIDs start with `@`, snowflakes are numeric), and the
   * limits ledger only has the bare id. Ties (never expected) break on the
   * most recently updated identity row.
   */
  getUserLabels(
    userIds: ReadonlyArray<string>,
  ): Map<string, { displayName: string | null; username: string | null }> {
    if (userIds.length === 0) return new Map();
    return this.read((db) => {
      const result = new Map<string, { displayName: string | null; username: string | null }>();
      // Seed every requested id with nulls so the map always has an entry per id.
      for (const userId of userIds) {
        result.set(userId, { displayName: null, username: null });
      }

      // Batch user_identities lookup (one query, not N per-user statements).
      // The id spaces cannot collide (MXIDs start with '@', snowflakes are
      // numeric), so matching by user_id alone without the provider column is
      // safe and intentional. `order by updated_at desc` puts the most-recent
      // row first; the loop below takes the first hit per user_id.
      const idPlaceholders = userIds.map(() => "?").join(", ");
      const identityRows = db
        .prepare(
          `select user_id, username, display_name from user_identities
            where user_id in (${idPlaceholders})
            order by updated_at desc`,
        )
        .all(...userIds) as Array<{
        user_id: string;
        username: string;
        display_name: string | null;
      }>;

      const identityMap = new Map<string, { username: string; display_name: string | null }>();
      for (const row of identityRows) {
        if (!identityMap.has(row.user_id)) {
          identityMap.set(row.user_id, { username: row.username, display_name: row.display_name });
        }
      }

      // Apply identity results; collect users that still need a display name.
      const needFallback: string[] = [];
      for (const userId of userIds) {
        const identity = identityMap.get(userId);
        if (identity) {
          result.set(userId, { displayName: identity.display_name, username: identity.username });
          if (identity.display_name === null) needFallback.push(userId);
        } else {
          needFallback.push(userId);
        }
      }

      // Batch fallback: most-recent non-null display name per user from
      // agent_sessions. Uses idx_agent_sessions_sender_recent (partial index on
      // trigger_sender_id, coalesce(completed_at, updated_at) desc, where
      // trigger_sender_display_name is not null) — one index seek per user.
      // Window function picks the first (most-recent) row per sender in one pass.
      if (needFallback.length > 0) {
        const fbPlaceholders = needFallback.map(() => "?").join(", ");
        const fallbackRows = db
          .prepare(
            `select trigger_sender_id as userId, trigger_sender_display_name as name
             from (
               select trigger_sender_id, trigger_sender_display_name,
                      row_number() over (
                        partition by trigger_sender_id
                        order by coalesce(completed_at, updated_at) desc
                      ) as rn
               from agent_sessions
               where trigger_sender_id in (${fbPlaceholders})
                 and trigger_sender_display_name is not null
             )
             where rn = 1`,
          )
          .all(...needFallback) as Array<{ userId: string; name: string }>;

        for (const row of fallbackRows) {
          const existing = result.get(row.userId);
          if (existing) {
            result.set(row.userId, { ...existing, displayName: row.name });
          }
        }
      }

      return result;
    });
  }

  /**
   * Retrieve recent alias usernames for one sender, most-recent first (highest
   * rowid first). Used by the retrieval user lane (§6.5 bullet 3) to expand
   * the alias-history names for "history with this person" recall across renames.
   * The alias expansion bound is: current username + up to `limit` distinct
   * prior usernames. The caller passes limit = 4 (current + 4 ≤ 5 names total).
   */
  getUserIdentityAliases(
    provider: string,
    userId: string,
    limit: number,
  ): string[] {
    return this.read((db) => {
      const rows = db
        .prepare(
          `select username from user_identity_aliases
           where provider = ? and user_id = ?
           order by rowid desc
           limit ?`,
        )
        .all(provider, userId, limit) as Array<{ username: string }>;
      return rows.map((r) => r.username);
    });
  }

  // ── DM opt-out store (§7) ────────────────────────────────────────────────────

  /**
   * Return the opt-out row for (provider, userId), or undefined when not set.
   */
  getDmOptout(
    provider: string,
    userId: string,
  ): { createdAt: number; originTimelineKey: string | null; originSessionId: string | null } | undefined {
    return this.read((db) => {
      const row = db
        .prepare(
          `select created_at, origin_timeline_key, origin_session_id
           from dm_optouts where provider = ? and user_id = ?`,
        )
        .get(provider, userId) as
        | { created_at: number; origin_timeline_key: string | null; origin_session_id: string | null }
        | undefined;
      if (!row) return undefined;
      return {
        createdAt: row.created_at,
        originTimelineKey: row.origin_timeline_key,
        originSessionId: row.origin_session_id,
      };
    });
  }

  /**
   * Record a DM opt-out for (provider, userId). Idempotent — an existing row is
   * left unchanged (the original request timestamp and provenance are preserved).
   */
  async setDmOptout(input: {
    provider: string;
    userId: string;
    createdAt: number;
    originTimelineKey?: string | null;
    originSessionId?: string | null;
  }): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert into dm_optouts
           (provider, user_id, created_at, origin_timeline_key, origin_session_id)
         values (?, ?, ?, ?, ?)
         on conflict(provider, user_id) do nothing`,
      ).run(
        input.provider,
        input.userId,
        input.createdAt,
        input.originTimelineKey ?? null,
        input.originSessionId ?? null,
      );
    });
  }

  /**
   * Clear a DM opt-out (opt-in). No-op when no row exists.
   */
  async clearDmOptout(provider: string, userId: string): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `delete from dm_optouts where provider = ? and user_id = ?`,
      ).run(provider, userId);
    });
  }

  /**
   * Record the known peer user-id for a DM channel (spec CROSS-CHANNEL-MESSAGING §6.1).
   * Called on every inbound non-self message in a dm-kind timeline and after
   * openDm() succeeds, so the proactive scheduler can look up the peer without
   * scanning message history. Upsert — last writer wins (peer ids are stable).
   */
  async setDmPeer(
    provider: string,
    accountId: string,
    dmChannelId: string,
    peerUserId: string,
  ): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert into dm_peers (provider, account_id, dm_channel_id, peer_user_id)
         values (?, ?, ?, ?)
         on conflict(provider, account_id, dm_channel_id)
         do update set peer_user_id = excluded.peer_user_id`,
      ).run(provider, accountId, dmChannelId, peerUserId);
    });
  }

  /**
   * Look up the peer user-id for a DM channel.
   * Returns undefined when no row has been recorded yet.
   */
  getDmPeer(provider: string, accountId: string, dmChannelId: string): string | undefined {
    return this.read((db) => {
      const row = db
        .prepare(
          `select peer_user_id from dm_peers
           where provider = ? and account_id = ? and dm_channel_id = ?`,
        )
        .get(provider, accountId, dmChannelId) as { peer_user_id: string } | undefined;
      return row?.peer_user_id;
    });
  }

  /**
   * Fuzzy-search the user_identities corpus for candidate users matching `query`
   * (spec CROSS-CHANNEL-MESSAGING §5.1 / §4.3). Matches against user_id,
   * username, and display_name using LIKE substring search.
   *
   * Returns at most `limit` rows (default 10), ordered by recency of last
   * observed activity. Optionally scoped to one `provider`.
   */
  searchUserIdentities(
    query: string,
    opts?: { provider?: string; limit?: number },
  ): Array<{
    provider: string;
    userId: string;
    username: string;
    displayName: string | null;
    lastSeen: number | null;
  }> {
    return this.read((db) => {
      const pattern = `%${query}%`;
      const limit = opts?.limit ?? 10;
      const rows = opts?.provider
        ? db
            .prepare(
              `select provider, user_id, username, display_name, last_seen
               from user_identities
               where provider = ?
                 and (user_id like ? or username like ? or display_name like ?)
               order by coalesce(last_seen, updated_at) desc
               limit ?`,
            )
            .all(opts.provider, pattern, pattern, pattern, limit) as Array<{
            provider: string;
            user_id: string;
            username: string;
            display_name: string | null;
            last_seen: number | null;
          }>
        : db
            .prepare(
              `select provider, user_id, username, display_name, last_seen
               from user_identities
               where user_id like ? or username like ? or display_name like ?
               order by coalesce(last_seen, updated_at) desc
               limit ?`,
            )
            .all(pattern, pattern, pattern, limit) as Array<{
            provider: string;
            user_id: string;
            username: string;
            display_name: string | null;
            last_seen: number | null;
          }>;
      return rows.map((r) => ({
        provider: r.provider,
        userId: r.user_id,
        username: r.username,
        displayName: r.display_name,
        lastSeen: r.last_seen,
      }));
    });
  }

  /**
   * Find DM timeline keys where a given user_id has posted, for user-id sugar in
   * `read_messages(room: userId)` (spec CROSS-CHANNEL-MESSAGING §4.6). Returns
   * up to `limit` distinct keys (default 5), most recent first.
   */
  findDmTimelineKeysForUser(
    userId: string,
    opts?: { limit?: number },
  ): string[] {
    return this.read((db) => {
      const rows = db
        .prepare(
          `select distinct timeline_key
           from timeline_events
           where sender_id = ? and instr(timeline_key, ':dm:') > 0
           order by max(timestamp) over (partition by timeline_key) desc
           limit ?`,
        )
        .all(userId, opts?.limit ?? 5) as Array<{ timeline_key: string }>;
      return rows.map((r) => r.timeline_key);
    });
  }

  /**
   * Retrieve the most recent assistant (self-sent) event in a given timeline.
   * Used by `read_messages(anchor: "last_self")` to find the starting point.
   * Returns undefined when no assistant event is stored for that timeline.
   */
  getLastAssistantEvent(timelineKey: string): import("../types.js").CanonicalChatEvent | undefined {
    return this.read((db) => {
      const row = db
        .prepare(
          `select event_json
           from timeline_events
           where timeline_key = ? and role = 'assistant'
           order by timestamp desc, received_at desc, id desc
           limit 1`,
        )
        .get(timelineKey) as { event_json: string } | undefined;
      if (!row) return undefined;
      return JSON.parse(row.event_json) as import("../types.js").CanonicalChatEvent;
    });
  }

  /**
   * Bot messages other sessions stored in `timelineKey` after `after`
   * (`received_at`), newest first, with the request of the session that sent
   * each (the duplicate-send check, ARCHITECTURE.md §8j "Duplicate sends").
   * `excludeSessionId`'s own messages are left out. The `timestamp` lower bound
   * (an hour of skew under `after`) keeps the read on the timeline index.
   */
  listSessionMessagesSince(opts: {
    timelineKey: string;
    after: number;
    excludeSessionId: string;
    limit: number;
  }): SessionMessageRow[] {
    return this.read((db) => {
      const rows = db
        .prepare(
          `select te.id, te.agent_session_id, te.received_at, te.event_json,
                  s.timeline_key as session_timeline_key, s.session_type, s.trigger_event_id,
                  s.trigger_body, s.trigger_sender_id, s.trigger_sender_display_name,
                  json_extract(t.event_json, '$.deleted') as trigger_deleted
             from timeline_events te
             left join agent_sessions s on s.id = te.agent_session_id
             left join timeline_events t on t.id = s.trigger_event_id
            where te.timeline_key = @timelineKey and te.timestamp >= @floor and te.received_at > @after
              and te.role = 'assistant' and te.agent_session_id is not null and te.agent_session_id != @exclude
            order by te.received_at desc, te.id desc
            limit @limit`,
        )
        .all({
          timelineKey: opts.timelineKey,
          floor: opts.after - SESSION_MESSAGES_SKEW_MS,
          after: opts.after,
          exclude: opts.excludeSessionId,
          limit: Math.max(1, opts.limit),
        }) as Array<{
          id: string;
          agent_session_id: string;
          received_at: number;
          event_json: string;
          session_timeline_key: string | null;
          session_type: string | null;
          trigger_event_id: string | null;
          trigger_body: string | null;
          trigger_sender_id: string | null;
          trigger_sender_display_name: string | null;
          trigger_deleted: string | null;
        }>;
      return rows.map((row) => ({
        event: JSON.parse(row.event_json) as CanonicalChatEvent,
        sessionId: row.agent_session_id,
        receivedAt: row.received_at,
        session: row.session_timeline_key === null
          ? null
          : {
              timelineKey: row.session_timeline_key,
              sessionType: row.session_type ?? "default",
              triggerEventId: row.trigger_event_id,
              triggerBody: row.trigger_body,
              triggerSenderId: row.trigger_sender_id,
              triggerSenderDisplayName: row.trigger_sender_display_name,
              triggerDeleted: parseDeletionMarker(row.trigger_deleted),
            },
      }));
    });
  }

  /**
   * The DM timelines of one account with `userId`, newest activity first: the
   * recorded DM peers (`dm_peers`) and the DMs the user posted in (DMs stored
   * before peers were recorded). Indexed reads only (`idx_dm_peers_peer`,
   * `idx_timeline_events_dm_sender`, `idx_timeline_events_timeline_time`): it
   * runs on every judged `send_dm` (the duplicate check's target, §8j).
   */
  dmTimelineKeysForPeer(provider: string, accountId: string, userId: string): string[] {
    return this.read((db) => dmTimelineKeysForPeerIn(db, provider, accountId, userId));
  }

  // ── Workspace seed ledger (spec WORKSPACE-TEMPLATE-RECONCILIATION §6) ────────

  /** Read one ledger row synchronously (outside the write queue). */
  getSeedLedgerRow(agentName: string, relPath: string): SeedLedgerRow | undefined {
    return this.read((db) => {
      return db
        .prepare(
          `select agent_name, rel_path, source, origin, template_hash, created_at, updated_at
           from workspace_seed_ledger
           where agent_name = ? and rel_path = ?`,
        )
        .get(agentName, relPath) as SeedLedgerRow | undefined;
    });
  }

  /** List all ledger rows for one agent synchronously (outside the write queue). */
  listSeedLedgerRows(agentName: string): SeedLedgerRow[] {
    return this.read((db) => {
      return db
        .prepare(
          `select agent_name, rel_path, source, origin, template_hash, created_at, updated_at
           from workspace_seed_ledger
           where agent_name = ?`,
        )
        .all(agentName) as SeedLedgerRow[];
    });
  }

  /** Upsert (insert-or-replace) a ledger row through the single-writer queue. */
  upsertSeedLedgerRow(row: SeedLedgerRow): Promise<void> {
    return this.write((db) => {
      const now = Date.now();
      db.prepare(
        `insert into workspace_seed_ledger
           (agent_name, rel_path, source, origin, template_hash, created_at, updated_at)
         values (@agentName, @relPath, @source, @origin, @templateHash, @createdAt, @updatedAt)
         on conflict(agent_name, rel_path) do update set
           source = excluded.source,
           origin = excluded.origin,
           template_hash = excluded.template_hash,
           updated_at = excluded.updated_at`,
      ).run({
        agentName: row.agent_name,
        relPath: row.rel_path,
        source: row.source,
        origin: row.origin,
        templateHash: row.template_hash,
        createdAt: row.created_at ?? now,
        updatedAt: row.updated_at ?? now,
      });
    });
  }

  // ── Session records (spec SESSION-RECORDS §3.4) ─────────────────────────────

  /**
   * Insert or replace a session record row (spec §3.4). A resume generation
   * overwrites the prior row; `created_at` is replaced to the new production
   * time. Runs through the single-writer queue.
   */
  upsertSessionRecord(row: SessionRecordInsert): Promise<void> {
    return this.write((db) => {
      db.prepare(
        `insert or replace into session_records
           (session_id, timeline_key, agent, text, token_count, builds_on, model_id, created_at)
         values
           (@sessionId, @timelineKey, @agent, @text, @tokenCount, @buildsOn, @modelId, @createdAt)`,
      ).run({
        sessionId: row.session_id,
        timelineKey: row.timeline_key,
        agent: row.agent ?? null,
        text: row.text,
        tokenCount: row.token_count,
        buildsOn: JSON.stringify(row.builds_on ?? []),
        modelId: row.model_id ?? null,
        createdAt: row.created_at,
      });
    });
  }

  /** Durable generation outcome, separate from the relevance decision and record text. */
  setSessionRecordGeneration(sessionId: string, status: string, reason: string | null = null): Promise<void> {
    return this.write((db) => {
      db.prepare(`insert into session_record_generation (session_id, status, reason, updated_at)
        values (?, ?, ?, ?) on conflict(session_id) do update set
        status=excluded.status, reason=excluded.reason, updated_at=excluded.updated_at`)
        .run(sessionId, status, reason, Date.now());
    });
  }

  getSessionRecordGeneration(sessionId: string): { status: string; reason: string | null } | undefined {
    return this.read((db) => {
      const row = db.prepare("select status, reason from session_record_generation where session_id = ?")
        .get(sessionId) as { status: string; reason: string | null } | undefined;
      if (row) return row;
      // Older runs may have a terminal outcome on the harness marker. Project
      // metadata only; never infer a work-gate skip from a missing record.
      const legacy = db.prepare(`select json_extract(j.value, '$.harness.status') status,
          json_extract(j.value, '$.harness.reason') reason
        from agent_session_payloads p, json_each(p.transcript_json) j
        where p.session_id=? and json_extract(j.value, '$.harness.kind')='record_turn'
        order by cast(j.key as integer) desc limit 1`).get(sessionId) as
        { status: string | null; reason: string | null } | undefined;
      return legacy?.status ? { status: legacy.status, reason: legacy.reason } : undefined;
    });
  }

  /** Look up a session record by its session id. Read-only. */
  getSessionRecord(sessionId: string): SessionRecordRow | undefined {
    return this.read((db) =>
      db
        .prepare(`select * from session_records where session_id = ?`)
        .get(sessionId) as SessionRecordRow | undefined,
    );
  }

  /**
   * The sessions behind the newest bot messages of a timeline, for the records
   * decision point's candidates (spec SESSION-RECORDS §6.2): one row per session
   * (its newest bot message at or before `toTimestamp`), only sessions that have
   * a record visible to `agent` (a record with no agent, or no `agent` given,
   * matches any), newest first, at most `limit`. Read-only.
   *
   * Bounded: the timeline's bot messages of recorded sessions are walked
   * newest-first over the (timeline_key, timestamp, …) index, stopping after
   * `limit` sessions or once every recorded session of the timeline was found, and
   * never below the earliest recorded session's creation time (minus a skew slack),
   * so the cost tracks recency rather than the room's whole history.
   */
  getRecentRecordedBotSessions(
    timelineKey: string,
    toTimestamp: number,
    limit: number,
    agent?: string | null,
  ): Array<{ sessionId: string; eventId: string; timestamp: number }> {
    if (limit <= 0) return [];
    return this.read((db) => {
      const out: Array<{ sessionId: string; eventId: string; timestamp: number }> = [];
      const agentArg = agent ?? null;
      // The recorded sessions of this timeline: how many there are (the walk stops
      // once all were found) and the earliest creation time among them (no bot
      // message of a recorded session predates it, modulo clock skew between the
      // provider's timestamps and ours, hence the slack). Without a creation time
      // for every one there is no floor.
      const stats = db
        .prepare(
          `select count(*) as n, count(a.id) as known, min(a.created_at) as earliest
           from session_records sr left join agent_sessions a on a.id = sr.session_id
           where sr.timeline_key = @timelineKey
             and (sr.agent is null or @agent is null or sr.agent = @agent)`,
        )
        .get({ timelineKey, agent: agentArg }) as { n: number; known: number; earliest: number | null };
      if (stats.n === 0) return out;
      const floor =
        stats.known === stats.n && stats.earliest !== null
          ? stats.earliest - RECORDED_SESSION_FLOOR_SLACK_MS
          : Number.MIN_SAFE_INTEGER;
      const want = Math.min(limit, stats.n);
      const seen = new Set<string>();
      const walk = db
        .prepare(
          `select te.id, te.timestamp, te.agent_session_id from timeline_events te
           where te.timeline_key = @timelineKey
             and te.timestamp <= @toTimestamp and te.timestamp >= @floor
             and te.role = 'assistant' and te.agent_session_id is not null
             and exists (
               select 1 from session_records sr
               where sr.session_id = te.agent_session_id
                 and (sr.agent is null or @agent is null or sr.agent = @agent)
             )
           order by te.timestamp desc, te.received_at desc, te.id desc`,
        )
        .iterate({ timelineKey, toTimestamp, floor, agent: agentArg }) as IterableIterator<{
        id: string;
        timestamp: number;
        agent_session_id: string;
      }>;
      for (const row of walk) {
        if (seen.has(row.agent_session_id)) continue;
        seen.add(row.agent_session_id);
        out.push({ sessionId: row.agent_session_id, eventId: row.id, timestamp: row.timestamp });
        if (out.length >= want) break;
      }
      return out;
    });
  }

  // ── Decision evaluations (spec SESSION-RECORDS §8) ───────────────────────────

  /**
   * Record one decision-model evaluation (spec §8). Runs through the
   * single-writer queue; `id` is generated by SQLite AUTOINCREMENT and returned
   * (refusal events and session branches link to it).
   */
  insertDecisionEvaluation(row: DecisionEvaluationInsert, snapshot?: AuditSnapshot): Promise<number> {
    return this.write((db) => {
      if (snapshot && !auditSnapshotCurrent(db, row.agent_session_id, snapshot)) return 0;
      const result = db.prepare(
        `insert into decision_evaluations
           (ts, decision_group, point, agent, timeline_key, agent_session_id,
            trigger_event_id, candidate_session_id, source, reason,
            verdict_json, answers_json, state_json, questions_json,
            served_model, served_version, latency_ms, input_tokens, cost_usd,
            checkpoint, branch_no, tool_call_id, attempt_no, consequence)
         values
           (@ts, @decisionGroup, @point, @agent, @timelineKey, @agentSessionId,
            @triggerEventId, @candidateSessionId, @source, @reason,
            @verdictJson, @answersJson, @stateJson, @questionsJson,
            @servedModel, @servedVersion, @latencyMs, @inputTokens, @costUsd,
            @checkpoint, @branchNo, @toolCallId, @attemptNo, @consequence)`,
      ).run({
        ts: row.ts,
        decisionGroup: row.decision_group,
        point: row.point,
        agent: row.agent ?? null,
        timelineKey: row.timeline_key ?? null,
        agentSessionId: row.agent_session_id ?? null,
        triggerEventId: row.trigger_event_id ?? null,
        candidateSessionId: row.candidate_session_id ?? null,
        source: row.source,
        reason: row.reason ?? null,
        verdictJson: row.verdict_json ?? null,
        answersJson: row.answers_json ?? null,
        stateJson: row.state_json ?? null,
        questionsJson: row.questions_json ?? null,
        servedModel: row.served_model ?? null,
        servedVersion: row.served_version ?? null,
        latencyMs: row.latency_ms ?? null,
        inputTokens: row.input_tokens ?? null,
        costUsd: row.cost_usd ?? null,
        checkpoint: row.checkpoint ?? null,
        branchNo: row.branch_no ?? null,
        toolCallId: row.tool_call_id ?? null,
        attemptNo: row.attempt_no ?? null,
        consequence: row.consequence ?? null,
      });
      return Number(result.lastInsertRowid);
    });
  }

  /**
   * All decision evaluations for a given agent session, ordered by `ts` asc.
   * Returns an empty array when no rows exist. Read-only.
   */
  getDecisionEvaluationsForSession(sessionId: string): DecisionEvaluationRow[] {
    return this.read((db) =>
      db
        .prepare(
          `select * from decision_evaluations where agent_session_id = ? order by ts asc`,
        )
        .all(sessionId) as DecisionEvaluationRow[],
    );
  }

  /**
   * Rewrite the consequence of recorded check evaluations (spec
   * REFUSAL-HANDLING §9): a gate records its rows when the verdict is in, and a
   * later action on it (a redo that found no usable model, an override) may
   * change what the verdict did. Empty `ids` is a no-op.
   */
  updateDecisionEvaluationConsequence(ids: readonly number[], consequence: string): Promise<void> {
    if (ids.length === 0) return Promise.resolve();
    return this.write((db) => {
      const stmt = db.prepare(`update decision_evaluations set consequence = ? where id = ?`);
      for (const id of ids) stmt.run(consequence, id);
    });
  }

  /**
   * Re-anchor the statistics of a discarded span to the branch a fork stored it
   * in (spec REFUSAL-HANDLING §9): the session's live-branch (0 / null)
   * `decision_evaluations` rows whose `tool_call_id` is one of `toolCallIds` or
   * whose id is in `evaluationIds`, the soft `refusal_events` linked to them,
   * and the hard `refusal_events` written after `sinceTs` (requests issued
   * inside the span). One transaction; returns the rows moved per table.
   */
  reanchorSessionBranch(
    sessionId: string,
    args: { branchNo: number; toolCallIds?: readonly string[]; evaluationIds?: readonly number[]; sinceTs?: number },
  ): Promise<{ decisions: number; refusals: number }> {
    const toolCallIds = [...new Set(args.toolCallIds ?? [])];
    const evaluationIds = [...new Set(args.evaluationIds ?? [])];
    return this.write((db) => {
      const moved = new Set<number>();
      const live = `agent_session_id = @sessionId and coalesce(branch_no, 0) = 0`;
      const selectByCall = db.prepare(`select id from decision_evaluations where ${live} and tool_call_id = @toolCallId`);
      const selectById = db.prepare(`select id from decision_evaluations where ${live} and id = @id`);
      for (const toolCallId of toolCallIds) {
        for (const row of selectByCall.all({ sessionId, toolCallId }) as Array<{ id: number }>) moved.add(row.id);
      }
      for (const id of evaluationIds) {
        for (const row of selectById.all({ sessionId, id }) as Array<{ id: number }>) moved.add(row.id);
      }
      const moveDecision = db.prepare(`update decision_evaluations set branch_no = @branchNo where id = @id`);
      const moveLinked = db.prepare(
        `update refusal_events set branch_no = @branchNo
          where agent_session_id = @sessionId and branch_no = 0 and decision_evaluation_id = @id`,
      );
      let refusals = 0;
      for (const id of moved) {
        moveDecision.run({ branchNo: args.branchNo, id });
        refusals += moveLinked.run({ branchNo: args.branchNo, sessionId, id }).changes;
      }
      if (args.sinceTs !== undefined && Number.isFinite(args.sinceTs)) {
        refusals += db
          .prepare(
            `update refusal_events set branch_no = @branchNo
              where agent_session_id = @sessionId and branch_no = 0 and kind = 'hard' and ts > @sinceTs`,
          )
          .run({ branchNo: args.branchNo, sessionId, sinceTs: args.sinceTs }).changes;
      }
      return { decisions: moved.size, refusals };
    });
  }

  // ── Refusal handling (spec REFUSAL-HANDLING §9, §10.1) ───────────────────────

  /** Record one detected refusal; returns the row id. */
  insertRefusalEvent(row: RefusalEventInsert, snapshot?: AuditSnapshot): Promise<number> {
    const explanation =
      row.explanation == null ? null : row.explanation.slice(0, REFUSAL_EXPLANATION_MAX_CHARS);
    return this.write((db) => {
      if (snapshot && !auditSnapshotCurrent(db, row.agentSessionId, snapshot)) return 0;
      const result = db.prepare(
        `insert into refusal_events
           (ts, agent_session_id, branch_no, site, agent, timeline_key, tasks_json,
            served_model, wire_model, kind, check_code, reason, sub_reason, method,
            source, probability, raw_stop_reason, category, explanation, checkpoint,
            rule_name, outcome, to_model, decision_evaluation_id)
         values
           (@ts, @agentSessionId, @branchNo, @site, @agent, @timelineKey, @tasksJson,
            @servedModel, @wireModel, @kind, @checkCode, @reason, @subReason, @method,
            @source, @probability, @rawStopReason, @category, @explanation, @checkpoint,
            @ruleName, @outcome, @toModel, @decisionEvaluationId)`,
      ).run({
        ts: row.ts,
        agentSessionId: row.agentSessionId ?? null,
        branchNo: row.branchNo ?? 0,
        site: row.site,
        agent: row.agent ?? null,
        timelineKey: row.timelineKey ?? null,
        tasksJson: row.tasks == null ? null : JSON.stringify(row.tasks),
        servedModel: row.servedModel ?? null,
        wireModel: row.wireModel ?? null,
        kind: row.kind,
        checkCode: row.checkCode,
        reason: row.reason,
        subReason: row.subReason ?? null,
        method: row.method,
        source: row.source ?? null,
        probability: row.probability ?? null,
        rawStopReason: row.rawStopReason ?? null,
        category: row.category ?? null,
        explanation,
        checkpoint: row.checkpoint,
        ruleName: row.ruleName ?? null,
        outcome: row.outcome,
        toModel: row.toModel ?? null,
        decisionEvaluationId: row.decisionEvaluationId ?? null,
      });
      return Number(result.lastInsertRowid);
    });
  }

  /** A session's refusal events, oldest first. */
  listRefusalEvents(sessionId: string): RefusalEventRow[] {
    return this.read((db) =>
      db
        .prepare(`select * from refusal_events where agent_session_id = ? order by ts asc, id asc`)
        .all(sessionId) as RefusalEventRow[],
    );
  }

  /**
   * Record send-contract attempts (spec REFUSAL-HANDLING §7.1), one transaction.
   * Upserts on `(agent_session_id, branch_no, redo_no, attempt_no)`, so the live
   * writer and the history backfill can both write a session.
   */
  insertContractAttempts(rows: ContractAttemptInsert[]): Promise<void> {
    if (rows.length === 0) return Promise.resolve();
    return this.write((db) => {
      const stmt = db.prepare(
        `insert into contract_attempts
           (agent_session_id, branch_no, redo_no, attempt_no, ts, served_model, wire_model,
            variant, failure_types_json, primary_type)
         values
           (@agentSessionId, @branchNo, @redoNo, @attemptNo, @ts, @servedModel, @wireModel,
            @variant, @failureTypesJson, @primaryType)
         on conflict(agent_session_id, branch_no, redo_no, attempt_no) do update set
           ts = excluded.ts,
           served_model = excluded.served_model,
           wire_model = excluded.wire_model,
           variant = excluded.variant,
           failure_types_json = excluded.failure_types_json,
           primary_type = excluded.primary_type`,
      );
      db.transaction(() => {
        for (const row of rows) {
          stmt.run({
            agentSessionId: row.agentSessionId,
            branchNo: row.branchNo ?? 0,
            redoNo: row.redoNo ?? 0,
            attemptNo: row.attemptNo,
            ts: row.ts ?? null,
            servedModel: row.servedModel ?? null,
            wireModel: row.wireModel ?? null,
            variant: row.variant,
            failureTypesJson: JSON.stringify(row.failureTypes),
            primaryType: row.primaryType ?? null,
          });
        }
      })();
    });
  }

  /** A session's send-contract attempts in (branch, redo, attempt) order. */
  listContractAttempts(sessionId: string): ContractAttemptRow[] {
    return this.read((db) =>
      db
        .prepare(
          `select * from contract_attempts where agent_session_id = ?
           order by branch_no asc, redo_no asc, attempt_no asc`,
        )
        .all(sessionId) as ContractAttemptRow[],
    );
  }

  /**
   * Record offline audit results (spec REFUSAL-HANDLING §7.6, DECISION-MODEL §5.8)
   * in one transaction: each row replaces the one with the same (session, audit,
   * event) key, and `attemptTypes` rewrites the failure types of the named
   * `contract_attempts` rows (the audit's judged `self_talk` / `textual_tool_call`).
   */
  writeSessionAudits(
    rows: readonly SessionAuditInsert[],
    opts: { attemptTypes?: { sessionId: string; updates: readonly ContractAttemptTypesUpdate[] }; auditCompletedAt?: number | null } = {},
  ): Promise<void> {
    if (rows.length === 0 && !opts.attemptTypes?.updates.length) return Promise.resolve();
    return this.write((db) => {
      const remove = db.prepare(
        `delete from session_audits where session_id = ? and audit = ? and coalesce(event_id, '') = ?`,
      );
      const insert = db.prepare(
        `insert into session_audits
           (session_id, audit, event_id, status, answers_json, verdict_json, confidence, model_id, cost_usd,
            version, created_at)
         values
           (@sessionId, @audit, @eventId, @status, @answersJson, @verdictJson, @confidence, @modelId, @costUsd,
            @version, @createdAt)`,
      );
      const updateAttempt = db.prepare(
        `update contract_attempts set failure_types_json = @types, primary_type = @primary
          where agent_session_id = @sessionId and branch_no = @branchNo and redo_no = @redoNo
            and attempt_no = @attemptNo`,
      );
      db.transaction(() => {
        if ("auditCompletedAt" in opts && rows.some((row) => !auditSnapshotCurrent(db, row.sessionId, { auditCompletedAt: opts.auditCompletedAt ?? null }))) return;
        for (const row of rows) {
          remove.run(row.sessionId, row.audit, row.eventId ?? "");
          insert.run({
            sessionId: row.sessionId,
            audit: row.audit,
            eventId: row.eventId ?? null,
            status: row.status,
            answersJson: row.answersJson ?? null,
            verdictJson: row.verdictJson ?? null,
            confidence: row.confidence ?? null,
            modelId: row.modelId ?? null,
            costUsd: row.costUsd ?? null,
            version: row.version,
            createdAt: row.createdAt ?? Date.now(),
          });
        }
        const attempts = opts.attemptTypes;
        for (const u of attempts?.updates ?? []) {
          updateAttempt.run({
            sessionId: attempts!.sessionId,
            branchNo: u.branchNo,
            redoNo: u.redoNo,
            attemptNo: u.attemptNo,
            types: JSON.stringify(u.failureTypes),
            primary: u.primaryType,
          });
        }
      })();
    });
  }

  /** Remove historical partial-run audits; leave live gate rows and their billing intact. */
  reconcileOfflineAudits(): Promise<void> {
    return this.write((db) => {
      const rows = db.prepare(`select distinct s.id from agent_sessions s join decision_evaluations d
        on d.agent_session_id = s.id where d.decision_group like 'audit:%'
        and (s.status not in ('completed', 'discarded') or d.ts < s.completed_at)`).all() as Array<{ id: string }>;
      db.transaction(() => { for (const row of rows) clearOfflineAudit(db, row.id); })();
    });
  }

  /** A session's audit rows, oldest first. */
  listSessionAudits(sessionId: string): SessionAuditRow[] {
    return this.read((db) =>
      db
        .prepare(`select * from session_audits where session_id = ? order by created_at asc, id asc`)
        .all(sessionId) as SessionAuditRow[],
    );
  }

  /**
   * One page of sessions the offline audit worker still has to audit (spec
   * REFUSAL-HANDLING §7.6, DECISION-MODEL §5.8): not mid-run, not an excluded
   * (generation) session type, settled (`completed_at`, else `updated_at`, at or
   * before `settledBefore`), and pending for at least one of `audits` (no
   * whole-session row for it written since the session last completed, so a
   * resumed session is audited again). The backlog walks oldest-first with a
   * `(created_at, id)` keyset cursor (`after`); the live lane passes `order:
   * "desc"` with `settledSince` to take the newest recently settled sessions.
   */
  listAuditCandidates(opts: {
    audits: readonly AuditQueueAudit[];
    excludeSessionTypes: readonly string[];
    settledBefore: number;
    order: "asc" | "desc";
    limit: number;
    after?: { createdAt: number; id: string };
    settledSince?: number;
    minCreatedAt?: number;
    /** Only sessions with nudges or a no_reply ending ({@link AUDIT_PRIORITY_SQL}). */
    priority?: boolean;
  }): AuditCandidateRow[] {
    if (opts.audits.length === 0) return [];
    return this.read((db) => {
      const params: unknown[] = [];
      const pending = opts.audits.map((audit) => {
        params.push(audit.name);
        return `(${audit.requiresContract ? "s.contract_version is not null and " : ""}not exists (
            select 1 from session_audits a
             where a.session_id = s.id and a.audit = ? and a.event_id is null
               and a.created_at >= coalesce(s.completed_at, 0)))`;
      });
      const where: string[] = [
        `s.status in ('completed', 'discarded')`,
        `coalesce(s.completed_at, s.updated_at) <= ?`,
        `(${pending.join(" or ")})`,
      ];
      const head: unknown[] = [opts.settledBefore];
      const types = [...opts.excludeSessionTypes];
      if (types.length > 0) {
        where.push(`s.session_type not in (${types.map(() => "?").join(", ")})`);
        head.push(...types);
      }
      const tail: unknown[] = [];
      if (opts.settledSince !== undefined) {
        where.push(`coalesce(s.completed_at, s.updated_at) >= ?`);
        tail.push(opts.settledSince);
      }
      if (opts.minCreatedAt !== undefined) {
        where.push(`s.created_at >= ?`);
        tail.push(opts.minCreatedAt);
      }
      if (opts.priority) where.push(AUDIT_PRIORITY_SQL);
      if (opts.after) {
        const cmp = opts.order === "asc" ? ">" : "<";
        where.push(`(s.created_at ${cmp} ? or (s.created_at = ? and s.id ${cmp} ?))`);
        tail.push(opts.after.createdAt, opts.after.createdAt, opts.after.id);
      }
      const dir = opts.order === "asc" ? "asc" : "desc";
      // Parameter order follows the WHERE clause order.
      const ordered = [head[0], ...params, ...head.slice(1), ...tail];
      const sql = `select s.id, s.timeline_key, s.session_type, s.status, s.created_at, s.completed_at,
                          s.contract_version, s.contract_nudges, s.no_reply, s.trigger_body, s.trigger_sender_id,
                          s.trigger_sender_display_name, s.initial_preloads
                     from agent_sessions s
                    where ${where[0]} and ${where[1]} and ${where[2]}${where.length > 3 ? ` and ${where.slice(3).join(" and ")}` : ""}
                    order by s.created_at ${dir}, s.id ${dir}
                    limit ?`;
      return db.prepare(sql).all(...ordered, opts.limit) as AuditCandidateRow[];
    });
  }

  /**
   * One keyset chunk of the offline audit's backlog count (oldest first): per
   * session whether it is auditable now (settled, not a generation type, inside
   * the age bound), whether it has the backlog priority, and per audit whether a
   * whole-session row exists since it last completed. Bounded by `limit`; the
   * caller walks the chunks off the request path and aggregates.
   */
  auditProgressChunk(opts: {
    audits: readonly string[];
    excludeSessionTypes: readonly string[];
    settledBefore: number;
    minCreatedAt?: number;
    after?: { createdAt: number; id: string };
    limit: number;
  }): AuditProgressChunk {
    return this.read((db) => {
      const done = opts.audits.map(
        (_a, i) => `exists (select 1 from session_audits a where a.session_id = s.id and a.audit = @a${i} and a.event_id is null
                     and a.created_at >= coalesce(s.completed_at, 0)) as d${i}`,
      );
      const types = opts.excludeSessionTypes.map((_t, i) => `@t${i}`);
      const params: Record<string, string | number> = {
        settledBefore: opts.settledBefore,
        minCreatedAt: opts.minCreatedAt ?? 0,
        cts: opts.after?.createdAt ?? -1,
        cid: opts.after?.id ?? "",
        limit: opts.limit,
      };
      opts.audits.forEach((a, i) => (params[`a${i}`] = a));
      opts.excludeSessionTypes.forEach((t, i) => (params[`t${i}`] = t));
      const rows = db
        .prepare(
          `select s.id, s.created_at,
                  (s.status in ('completed', 'discarded')
                    and coalesce(s.completed_at, s.updated_at) <= @settledBefore
                    and s.created_at >= @minCreatedAt
                    ${types.length > 0 ? `and s.session_type not in (${types.join(", ")})` : ""}) as eligible,
                  ${AUDIT_PRIORITY_SQL} as priority
                  ${done.length > 0 ? `, ${done.join(", ")}` : ""}
             from agent_sessions s
            where s.created_at > @cts or (s.created_at = @cts and s.id > @cid)
            order by s.created_at, s.id
            limit @limit`,
        )
        .all(params) as Array<Record<string, string | number>>;
      const last = rows[rows.length - 1];
      return {
        next: rows.length < opts.limit || !last ? null : { createdAt: Number(last.created_at), id: String(last.id) },
        rows: rows.map((r) => ({
          eligible: Number(r.eligible),
          priority: Number(r.priority),
          done: Object.fromEntries(opts.audits.map((a, i) => [a, Number(r[`d${i}`])])),
        })),
      };
    });
  }

  /**
   * Persist a session's send-contract outcome (spec REFUSAL-HANDLING §7.1). A
   * null outcome = no run reached a verdict (aborted/failed), still stamped.
   */
  setAgentSessionContract(
    sessionId: string,
    contract: { outcome: ContractOutcome | null; nudges: number; version: number },
  ): Promise<void> {
    return this.write((db) => {
      const result = db
        .prepare(
          `update agent_sessions
              set contract_outcome = @outcome, contract_nudges = @nudges, contract_version = @version
            where id = @id`,
        )
        .run({ id: sessionId, ...contract });
      this.warnIfNoSessionRow("setAgentSessionContract", sessionId, result.changes);
    });
  }

  /**
   * Replace a session's derived send-contract record in one transaction (spec
   * REFUSAL-HANDLING §7.1, DECISION-MODEL §5.8): its `contract_attempts` rows are
   * deleted and `attempts` inserted, and the outcome, nudge count and derivation
   * version are stamped. A re-derivation (a resumed session's second completion,
   * a version bump) therefore never leaves stale rows. With `onlyIfStale`,
   * nothing is written when the row already carries `version` or higher, so the
   * history reconciliation never overwrites a live completion's write. Resolves
   * whether it wrote.
   */
  replaceSessionContract(
    sessionId: string,
    contract: {
      attempts: Omit<ContractAttemptInsert, "agentSessionId">[];
      outcome: ContractOutcome | null;
      nudges: number;
      version: number;
    },
    opts: { onlyIfStale?: boolean } = {},
  ): Promise<boolean> {
    return this.write((db) => {
      const insert = db.prepare(
        `insert into contract_attempts
           (agent_session_id, branch_no, redo_no, attempt_no, ts, served_model, wire_model,
            variant, failure_types_json, primary_type)
         values
           (@agentSessionId, @branchNo, @redoNo, @attemptNo, @ts, @servedModel, @wireModel,
            @variant, @failureTypesJson, @primaryType)`,
      );
      return db.transaction((): boolean => {
        const row = db
          .prepare(`select contract_version as v from agent_sessions where id = ?`)
          .get(sessionId) as { v: number | null } | undefined;
        if (!row) {
          this.warnIfNoSessionRow("replaceSessionContract", sessionId, 0);
          return false;
        }
        if (opts.onlyIfStale && row.v !== null && row.v >= contract.version) return false;
        db.prepare(`delete from contract_attempts where agent_session_id = ?`).run(sessionId);
        for (const a of contract.attempts) {
          insert.run({
            agentSessionId: sessionId,
            branchNo: a.branchNo ?? 0,
            redoNo: a.redoNo ?? 0,
            attemptNo: a.attemptNo,
            ts: a.ts ?? null,
            servedModel: a.servedModel ?? null,
            wireModel: a.wireModel ?? null,
            variant: a.variant,
            failureTypesJson: JSON.stringify(a.failureTypes),
            primaryType: a.primaryType ?? null,
          });
        }
        db.prepare(
          `update agent_sessions
              set contract_outcome = @outcome, contract_nudges = @nudges, contract_version = @version
            where id = @id`,
        ).run({ id: sessionId, outcome: contract.outcome, nudges: contract.nudges, version: contract.version });
        return true;
      })();
    });
  }

  /**
   * One keyset page of sessions the send-contract reconciliation still has to
   * derive (spec REFUSAL-HANDLING §7.1): a persisted transcript, a missing or
   * lower `contract_version`, not mid-run, and not a synthetic generation type.
   * Ordered by rowid; pass the last `rowid` back as `afterRowid`.
   */
  listContractReconcileBatch(opts: {
    version: number;
    afterRowid: number;
    limit: number;
    excludeSessionTypes: readonly string[];
  }): Array<{ rowid: number; id: string; status: string; transcript_json: string }> {
    return this.read((db) => {
      const types = [...opts.excludeSessionTypes];
      const placeholders = types.map(() => "?").join(", ");
      return db
        .prepare(
          `select s.rowid as rowid, s.id as id, s.status as status, p.transcript_json as transcript_json
             from agent_sessions s
             join agent_session_payloads p on p.session_id = s.id
            where s.rowid > ?
              and p.transcript_json is not null
              and (s.contract_version is null or s.contract_version < ?)
              and s.status not in ('created', 'running', 'resuming')
              ${types.length > 0 ? `and s.session_type not in (${placeholders})` : ""}
            order by s.rowid
            limit ?`,
        )
        .all(opts.afterRowid, opts.version, ...types, opts.limit) as Array<{
        rowid: number;
        id: string;
        status: string;
        transcript_json: string;
      }>;
    });
  }

  /** How many sessions {@link listContractReconcileBatch} would still visit (progress logs). */
  countContractReconcilePending(version: number, excludeSessionTypes: readonly string[]): number {
    return this.read((db) => {
      const types = [...excludeSessionTypes];
      const placeholders = types.map(() => "?").join(", ");
      const row = db
        .prepare(
          `select count(*) as n
             from agent_sessions s
             join agent_session_payloads p on p.session_id = s.id
            where p.transcript_json is not null
              and (s.contract_version is null or s.contract_version < ?)
              and s.status not in ('created', 'running', 'resuming')
              ${types.length > 0 ? `and s.session_type not in (${placeholders})` : ""}`,
        )
        .get(version, ...types) as { n: number };
      return row.n;
    });
  }

  /**
   * Persist a discarded span as a new branch of the session (spec
   * REFUSAL-HANDLING §9). `branch_no` is allocated as max+1 for the session in
   * the same write, so concurrent forks never collide; returns it.
   */
  insertSessionBranch(row: SessionBranchInsert): Promise<number> {
    return this.write((db) => {
      const next = (
        db
          .prepare(`select coalesce(max(branch_no), 0) + 1 as n from agent_session_branches where session_id = ?`)
          .get(row.sessionId) as { n: number }
      ).n;
      db.prepare(
        `insert into agent_session_branches
           (session_id, branch_no, parent_branch_no, fork_index, reason, check_code,
            decision_evaluation_id, from_model, to_model, messages_json, cost_usd, created_at,
            cause_event_id)
         values
           (@sessionId, @branchNo, @parentBranchNo, @forkIndex, @reason, @checkCode,
            @decisionEvaluationId, @fromModel, @toModel, @messagesJson, @costUsd, @createdAt,
            @causeEventId)`,
      ).run({
        sessionId: row.sessionId,
        branchNo: next,
        parentBranchNo: row.parentBranchNo ?? 0,
        forkIndex: row.forkIndex,
        reason: row.reason,
        checkCode: row.checkCode ?? null,
        decisionEvaluationId: row.decisionEvaluationId ?? null,
        fromModel: row.fromModel ?? null,
        toModel: row.toModel ?? null,
        messagesJson: row.messagesJson,
        costUsd: row.costUsd ?? null,
        createdAt: row.createdAt ?? Date.now(),
        causeEventId: row.causeEventId ?? null,
      });
      return next;
    });
  }

  /** A session's `session_interjections` rows in delivery order (console session view). */
  listSessionInterjections(sessionId: string): SessionInterjectionRow[] {
    return this.read((db) =>
      db
        .prepare(
          `select event_id, external_id, sender_id, sender_display_name, kind, body, created_at
             from session_interjections where session_id = ? order by created_at asc, rowid asc`,
        )
        .all(sessionId) as SessionInterjectionRow[],
    );
  }

  /** A session's discarded branches in `branch_no` order. */
  listSessionBranches(sessionId: string): SessionBranchRow[] {
    return this.read((db) =>
      db
        .prepare(`select * from agent_session_branches where session_id = ? order by branch_no asc`)
        .all(sessionId) as SessionBranchRow[],
    );
  }

  /**
   * Session-list chip counters for a page of sessions (spec REFUSAL-HANDLING
   * §12.2), keyed by session id; sessions with nothing to show are absent.
   * `redone` counts rule redos (`refusal_events.outcome = 'redo'`, hard or soft:
   * a soft redo's branch is the same redo) plus send-contract redo branches.
   * Judged calls are distinct (branch, checkpoint, tool call, attempt) anchors,
   * as split calls and pattern rows of one evaluation share theirs. Read-only.
   */
  getSessionCheckChips(sessionIds: readonly string[]): Map<string, SessionCheckChips> {
    const out = new Map<string, SessionCheckChips>();
    if (sessionIds.length === 0) return out;
    const anchor = `coalesce(d.branch_no, 0) || '|' || coalesce(d.checkpoint, '') || '|' ||
      coalesce(d.tool_call_id, '') || '|' || coalesce(d.attempt_no, '') || '|' ||
      case when d.tool_call_id is null and d.attempt_no is null then d.id else '' end`;
    const judged = (consequence: string) =>
      `(select count(distinct ${anchor}) from decision_evaluations d
         where d.agent_session_id = s.id and d.point = 'checks' and d.consequence = '${consequence}')`;
    return this.read((db) => {
      // SQLite's default host-parameter limit is far above a list page; chunk anyway.
      for (let i = 0; i < sessionIds.length; i += 500) {
        const ids = sessionIds.slice(i, i + 500);
        const rows = db
          .prepare(
            `select s.id as id,
               (select count(*) from refusal_events r where r.agent_session_id = s.id) as refused,
               (select count(*) from refusal_events r
                  where r.agent_session_id = s.id and r.outcome = 'redo')
                 + (select count(*) from agent_session_branches b
                  where b.session_id = s.id and b.reason = 'contract_redo') as redone,
               coalesce(s.contract_nudges, 0) as nudged,
               ${judged("revise")} as revised,
               ${judged("sent_unjudged")} as unjudged
             from agent_sessions s
             where s.id in (${ids.map(() => "?").join(", ")})`,
          )
          .all(...ids) as Array<SessionCheckChips & { id: string }>;
        for (const { id, ...chips } of rows) {
          if (chips.refused + chips.redone + chips.nudged + chips.revised + chips.unjudged > 0) out.set(id, chips);
        }
      }
      return out;
    });
  }

  /** Set (or clear, with null) a session's sticky refusal pin (spec REFUSAL-HANDLING §8.3). */
  setAgentSessionRefusalPin(id: string, pin: RefusalPin | null): Promise<void> {
    return this.write((db) => {
      const result = db
        .prepare(`update agent_sessions set refusal_pin = @json where id = @id`)
        .run({ id, json: pin === null ? null : JSON.stringify(pin) });
      this.warnIfNoSessionRow("setAgentSessionRefusalPin", id, result.changes);
    });
  }

  /** One more redo from scratch (ARCHITECTURE.md §8 "Late input"). */
  bumpAgentSessionRedoCount(id: string): Promise<void> {
    return this.write((db) => {
      const result = db.prepare(`update agent_sessions set redo_count = redo_count + 1 where id = ?`).run(id);
      this.warnIfNoSessionRow("bumpAgentSessionRedoCount", id, result.changes);
    });
  }

  /**
   * The session a request message belongs to: the newest chat session whose
   * trigger is this event or the trigger of this event's trigger group
   * (ARCHITECTURE.md §8 "Late input": a reply to the request resolves to it).
   */
  getSessionIdForRequestEvent(eventId: string): string | undefined {
    const row = this.read((db) =>
      db.prepare(
        `select s.id as id from agent_sessions s
          where s.trigger_event_id = coalesce(
            (select trigger_group_id from timeline_events where id = @id), @id)
          order by s.created_at desc limit 1`,
      ).get({ id: eventId }) as { id: string } | undefined,
    );
    return row?.id;
  }

  /** Take an event out of its trigger group (a grouped part was deleted). */
  clearTriggerGroupMember(eventId: string): Promise<void> {
    return this.write((db) => {
      db.prepare(`update timeline_events set trigger_group_id = null, updated_at = ? where id = ?`).run(Date.now(), eventId);
    });
  }

  /** A session's sticky refusal pin, or undefined (none, or an unreadable value). */
  getAgentSessionRefusalPin(id: string): RefusalPin | undefined {
    const row = this.read((db) =>
      db.prepare(`select refusal_pin from agent_sessions where id = ?`).get(id) as
        | { refusal_pin: string | null }
        | undefined,
    );
    if (!row?.refusal_pin) return undefined;
    try {
      const parsed = JSON.parse(row.refusal_pin) as Record<string, unknown>;
      if (typeof parsed["rule"] !== "string" || typeof parsed["model"] !== "string") return undefined;
      return { rule: parsed["rule"], model: parsed["model"], at: typeof parsed["at"] === "number" ? parsed["at"] : 0 };
    } catch {
      return undefined;
    }
  }

  close(): void {
    this.closed = true;
    this.rejectPendingWrites();
    this.db.close();
  }

  async waitForIdle(): Promise<void> {
    while (!this.closed && (this.draining || this.queue.length > 0)) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  private rejectPendingWrites(): void {
    while (this.queue.length > 0) {
      const job = this.queue.shift();
      job?.reject(new Error("Storage is closed"));
    }
  }

  private drainQueue(): void {
    if (this.draining) return;
    this.draining = true;
    queueMicrotask(() => {
      while (this.queue.length > 0) {
        const job = this.queue.shift();
        if (!job) continue;
        try {
          job.resolve(job.run(this.db));
        } catch (error) {
          job.reject(error);
        }
      }
      this.draining = false;
      if (this.queue.length > 0) this.drainQueue();
    });
  }
}

// User-identity store (§6.5). Two tables shared between the canonical SCHEMA
// (fresh DBs) and the v4→v5 migration (existing DBs) so the two can never drift.
// Both uses are `create … if not exists`, so re-running is idempotent.
//
// user_identities: current row per (provider, user_id) — upserted at ingest
//   whenever a sender carries a `username` field. Matrix events never set username,
//   so the entire Matrix path is a guaranteed zero-write path (no config knob;
//   behaviour difference falls out of data absence).
//
// user_identity_aliases: prior (username, display_name) values, one row per rename
//   event. AUTOINCREMENT rowid gives natural insertion order so eviction (keep the
//   newest 16) is a "delete lowest rowids" operation — no timestamp column needed
//   for ordering, though `recorded_at` is carried for diagnostics. Without-rowid
//   is intentionally avoided — the AUTOINCREMENT guarantee ("never reuse a rowid")
//   is the ordering invariant for eviction; WITHOUT ROWID has no such guarantee.
//
// Migration note: purely additive DDL. No data backfill of any kind — existing
//   rows carry no provider-shaped data that would benefit from it, and §11.2's
//   standing rule (any migration touching provider-shaped data must carry an explicit
//   provider predicate) is trivially satisfied here by the absence of any back-fill.
const USER_IDENTITIES_SCHEMA = `
create table if not exists user_identities (
  provider     text not null,
  user_id      text not null,
  username     text not null,
  display_name text,
  first_seen   integer not null,
  last_seen    integer not null,
  updated_at   integer not null,
  primary key (provider, user_id)
) without rowid;

-- For console / diagnostic lookups by provider.
create index if not exists idx_user_identities_provider_updated
  on user_identities(provider, updated_at desc);

create table if not exists user_identity_aliases (
  -- AUTOINCREMENT: never reuse a rowid, so "delete lowest rowid" always evicts
  -- the oldest alias regardless of any later inserts. The eviction invariant
  -- (keep newest 16) holds correctly even across table compaction.
  rowid        integer primary key autoincrement,
  provider     text not null,
  user_id      text not null,
  username     text not null,
  display_name text,
  -- Timestamp of the EVENT that observed the rename (not wall-clock at insert).
  recorded_at  integer not null
);

-- Core access patterns: ordered alias listing for retrieval expansion and
-- for eviction (both order by rowid, one asc one desc, both filtered by user).
create index if not exists idx_user_identity_aliases_user
  on user_identity_aliases(provider, user_id, rowid);
`;

// Memory-retrieval index DDL (ARCHITECTURE.md §9d). Shared verbatim by the
// fresh-DB SCHEMA (interpolated below) and the v6→v7 migration step, so the two
// can never drift. Plain SQLite + built-in FTS5 only — NO extension load is
// required here. The `sqlite-vec` `memory_vec` virtual table is NOT created here:
// it depends on the extension being loaded on the connection and on the active
// embedding model's dimension, so it is created at retrieval-subsystem init time
// (§5b), leaving lexical search fully functional with zero native deps.
const RETRIEVAL_SCHEMA = `
create table if not exists memory_chunks (
  -- AUTOINCREMENT so a deleted chunk's rowid is NEVER reused: the vector index
  -- (memory_vec) keys on this rowid, and a reused rowid could otherwise bind a
  -- stale vector to a different chunk (§9d). Orphaned vec rows are also pruned on
  -- delete, but the no-reuse guarantee makes a mismatch impossible regardless.
  rowid         integer primary key autoincrement,
  -- Owner agent (spec MULTI-AGENT-SUPPORT §7.1): NULL in legacy mode; stamped by
  -- the reconciliation indexer in agents mode. Uniqueness is (agent, id) — not id
  -- alone — so two agents with identical seeded files get two rows, one per owner.
  agent         text,
  id            text not null,
  path          text not null,
  ordinal       integer not null,
  source        text not null default 'memory',
  start_line    integer not null,
  end_line      integer not null,
  room          text,
  entry_ts      integer not null,
  text          text not null,
  token_count   integer not null,
  content_hash  text not null,
  model_id      text,
  embed_status  text not null default 'pending'
                  check(embed_status in ('pending','processing','done','failed','skip')),
  embed_attempts integer not null default 0,
  indexed_at    integer not null,
  unique(agent, id)
);

create index if not exists idx_chunks_embed on memory_chunks(embed_status)
  where embed_status in ('pending','processing');
create index if not exists idx_chunks_path on memory_chunks(path);
create index if not exists idx_chunks_agent on memory_chunks(agent);

-- Lexical index: external-content FTS5 over memory_chunks (unicode61, English).
create virtual table if not exists memory_chunks_fts using fts5(
  text, room, content='memory_chunks', content_rowid='rowid'
);

-- Triggers mirror memory_chunks → FTS. External-content tables require the special
-- 'delete' command (with the old column values) to retract a row before re-add.
create trigger if not exists memory_chunks_ai after insert on memory_chunks begin
  insert into memory_chunks_fts(rowid, text, room) values (new.rowid, new.text, new.room);
end;
create trigger if not exists memory_chunks_ad after delete on memory_chunks begin
  insert into memory_chunks_fts(memory_chunks_fts, rowid, text, room)
    values ('delete', old.rowid, old.text, old.room);
end;
-- The update trigger is gated on the FTS-indexed columns (review issue #11): most
-- memory_chunks updates touch only embed_status/model_id/embed_attempts (the embed
-- queue), which the lexical index does not care about. Without this WHEN guard every
-- such update — and resetAllEmbeddings rewrites EVERY row's embed_status — would
-- delete+reinsert the FTS row needlessly. IS NOT (not <>) so a NULL room is
-- compared correctly. This trigger carries its when-guard from genesis.
create trigger if not exists memory_chunks_au after update on memory_chunks
  when new.text is not old.text or new.room is not old.room
begin
  insert into memory_chunks_fts(memory_chunks_fts, rowid, text, room)
    values ('delete', old.rowid, old.text, old.room);
  insert into memory_chunks_fts(rowid, text, room) values (new.rowid, new.text, new.room);
end;

-- Document-embedding cache (§5e): identical text under the same model never
-- re-embeds. Keyed by content_hash (= hash(text)) + model_id.
create table if not exists embedding_cache (
  text_hash text not null,
  model_id  text not null,
  embedding blob not null,
  primary key (text_hash, model_id)
);

-- Single-key/value metadata: active embedding model + dim, corpus signature (§6).
create table if not exists index_meta (
  key   text primary key,
  value text not null
);
`;

// Chat-history search index (ARCHITECTURE.md §9e). A denormalized, search-optimized
// projection of timeline_events: one row per searchable event, flattening the
// scattered searchable text (message body + image captions + link-preview text) and
// the filter metadata (attachment presence/type, links, replies, quoted sender) that
// otherwise live across media_assets / link_previews / reply_contexts / event_json.
// Rebuilt incrementally by the reconciliation indexer (src/search/) as bodies, edits,
// captions and previews settle — the same content-hash set-diff idiom as the memory
// index above. `chat_mentions` denormalizes event_json.mentions for an indexed
// "who was mentioned" join. `chat_index_fts` is external-content FTS5 over the two
// searchable columns; the tools' `scope` selects which column set MATCH applies to.
const CHAT_SEARCH_SCHEMA = `
create table if not exists chat_index (
  -- AUTOINCREMENT for the same reason memory_chunks uses it: the FTS docid keys on
  -- this rowid, and never reusing a deleted row's id keeps the external-content FTS
  -- mapping unambiguous.
  rowid               integer primary key autoincrement,
  -- Cascade-delete with the source event: when a timeline_events row is removed
  -- (pruneInactiveTimelineEvents / deleteUndecryptedEvent), its denormalized
  -- search projection must go too, or search_messages keeps surfacing the
  -- deleted event from chat_index's OWN stored body copy until the next startup
  -- orphan sweep (a privacy/consistency leak across restarts — review #4). The
  -- chat_index_ad AFTER DELETE trigger fires on the cascade, transitively
  -- cleaning chat_index_fts + chat_mentions (recursive triggers are on by
  -- default). PRAGMA foreign_keys is ON (Storage.open), so this takes effect.
  event_id            text not null unique references timeline_events(id) on delete cascade,
  timeline_key        text not null,
  sender_id           text not null,
  sender_display_name text,
  role                text not null,
  timestamp           integer not null,
  body                text not null default '',   -- default search scope
  aux_text            text not null default '',   -- captions + link-preview text (opt-in scope)
  has_attachment      integer not null default 0, -- 1 if any role='attachment' media
  attachment_types    text not null default '',   -- csv subset of image,video,audio,file
  has_link            integer not null default 0,
  is_reply            integer not null default 0,
  quoted_sender_id    text,
  content_sig         text not null,              -- hash of all projected inputs (dirty check)
  indexed_at          integer not null
);
create index if not exists idx_chat_index_room_time on chat_index(timeline_key, timestamp);
create index if not exists idx_chat_index_sender_time on chat_index(sender_id, timestamp);
create index if not exists idx_chat_index_quoted on chat_index(quoted_sender_id, timestamp)
  where quoted_sender_id is not null;

create table if not exists chat_mentions (
  event_id text not null,
  user_id  text not null,
  primary key (event_id, user_id)
);
create index if not exists idx_chat_mentions_user on chat_mentions(user_id);

-- Lexical index: external-content FTS5 over chat_index. No tokenize= clause, so
-- the FTS5 default (unicode61, no stemming) applies — same as memory_chunks_fts.
create virtual table if not exists chat_index_fts using fts5(
  body, aux_text, content='chat_index', content_rowid='rowid'
);
create trigger if not exists chat_index_ai after insert on chat_index begin
  insert into chat_index_fts(rowid, body, aux_text) values (new.rowid, new.body, new.aux_text);
end;
create trigger if not exists chat_index_ad after delete on chat_index begin
  insert into chat_index_fts(chat_index_fts, rowid, body, aux_text)
    values ('delete', old.rowid, old.body, old.aux_text);
  -- Mentions are keyed by event_id, not rowid, so drop them alongside the index row.
  delete from chat_mentions where event_id = old.event_id;
end;
-- Gated on the FTS-indexed columns: a projection upsert that only touches metadata
-- (e.g. has_link flipping) must not churn the FTS row. IS NOT compares NULLs safely.
create trigger if not exists chat_index_au after update on chat_index
  when new.body is not old.body or new.aux_text is not old.aux_text
begin
  insert into chat_index_fts(chat_index_fts, rowid, body, aux_text)
    values ('delete', old.rowid, old.body, old.aux_text);
  insert into chat_index_fts(rowid, body, aux_text) values (new.rowid, new.body, new.aux_text);
end;
`;

// Summary-content search index (ARCHITECTURE.md §9e, "Summary search"). An
// external-content FTS5 table over `summaries.content`, so a summary is reachable by
// keyword — not only by time window via `recap`. Mirrors `memory_chunks_fts` /
// `chat_index_fts`, but simpler: a summary's `content` is **immutable after insert**
// (a summary row is created once by `insertSummaryWithLineage`; later only its
// `status` flips — and only ever to `superseded`, which no code path writes today —
// or the row is deleted). Immutable content means there is NO update trigger to guard:
// plain insert/delete suffice. `superseded` rows stay in the FTS table and are filtered
// out at QUERY time (`status in ('complete','truncated')`), which is simpler and safer
// than mutating FTS on a (currently nonexistent) supersede. `summaries.id` is a TEXT
// PK, but the table is not WITHOUT ROWID, so it has the implicit integer `rowid` the
// external-content FTS docid maps onto.
const SUMMARY_SEARCH_SCHEMA = `
create virtual table if not exists summaries_fts using fts5(
  content, content='summaries', content_rowid='rowid'
);
create trigger if not exists summaries_ai after insert on summaries begin
  insert into summaries_fts(rowid, content) values (new.rowid, new.content);
end;
create trigger if not exists summaries_ad after delete on summaries begin
  insert into summaries_fts(summaries_fts, rowid, content) values ('delete', old.rowid, old.content);
end;
`;

// Session trigger-message search index (console sessions filter, ARCHITECTURE.md §11).
// External-content FTS5 over `agent_sessions.trigger_body` so the console can keyword-
// search the message that launched a session. Mirrors `summaries_fts` / `chat_index_fts`,
// but the source column is set ONCE at session creation and effectively immutable (later
// updates only flip status / write usage rollups — never `trigger_body`). So no separate
// reconciliation indexer is needed: the triggers keep the index exact. The `au` trigger is
// gated on `trigger_body` actually changing (IS NOT compares NULLs safely) so the steady
// stream of status/usage updates on a row never churns the FTS index. `agent_sessions.id`
// is a TEXT PK but the table is not WITHOUT ROWID, so it has the implicit integer `rowid`
// the external-content FTS docid maps onto (same as `summaries`).
const AGENT_SESSIONS_FTS_SCHEMA = `
create virtual table if not exists agent_sessions_fts using fts5(
  trigger_body, content='agent_sessions', content_rowid='rowid'
);
create trigger if not exists agent_sessions_ai after insert on agent_sessions begin
  insert into agent_sessions_fts(rowid, trigger_body) values (new.rowid, new.trigger_body);
end;
create trigger if not exists agent_sessions_ad after delete on agent_sessions begin
  insert into agent_sessions_fts(agent_sessions_fts, rowid, trigger_body)
    values ('delete', old.rowid, old.trigger_body);
end;
create trigger if not exists agent_sessions_au after update on agent_sessions
  when new.trigger_body is not old.trigger_body
begin
  insert into agent_sessions_fts(agent_sessions_fts, rowid, trigger_body)
    values ('delete', old.rowid, old.trigger_body);
  insert into agent_sessions_fts(rowid, trigger_body) values (new.rowid, new.trigger_body);
end;
`;

// Per-session **interjection** store (console sessions filter, ARCHITECTURE.md §8/§11).
// An interjection is a user message injected into an already-running session (a reply
// steered into the live run, or a co-target co-reply — see §8 "Steering"); it plays the
// same role as the session's trigger but arrives mid-run, and there can be many. So
// unlike the single `agent_sessions.trigger_body` column, interjections need a child
// table. Each row denormalizes the inbound message that drove the interjection — its
// timeline `event_id`/`external_id` (the durable "timeline message → session" link the
// debug path follows), sender, kind, and the raw `body` (truncated like `trigger_body`)
// — so a session is reachable by an interjection's text exactly as it is by its trigger.
// `body` is written once at injection and never updated, so (like `summaries_fts`) the
// external-content FTS5 index needs only insert/delete sync triggers, no update guard.
// `on delete cascade` from `agent_sessions` (FKs ON) keeps the children + their FTS rows
// consistent if a session row is ever removed; the `_ad` trigger cleans the FTS on the
// cascade (recursive triggers are on by default).
const SESSION_INTERJECTIONS_SCHEMA = `
create table if not exists session_interjections (
  -- AUTOINCREMENT: the external-content FTS docid keys on this rowid; never reusing a
  -- deleted row's id keeps the FTS mapping unambiguous (same idiom as chat_index).
  rowid               integer primary key autoincrement,
  session_id          text not null references agent_sessions(id) on delete cascade,
  event_id            text,   -- internal timeline event id (null for non-timeline injects)
  external_id         text,   -- Matrix $… id of the inbound message
  sender_id           text,
  sender_display_name text,
  kind                text not null,            -- 'reply' | 'co-reply' | 'follow-up' | 'edit' | 'revival' | 'addition'
  body                text not null default '', -- raw inbound body (search corpus)
  created_at          integer not null
);
create index if not exists idx_session_interjections_session
  on session_interjections(session_id, created_at);
create index if not exists idx_session_interjections_event
  on session_interjections(event_id) where event_id is not null;
create virtual table if not exists session_interjections_fts using fts5(
  body, content='session_interjections', content_rowid='rowid'
);
create trigger if not exists session_interjections_ai after insert on session_interjections begin
  insert into session_interjections_fts(rowid, body) values (new.rowid, new.body);
end;
create trigger if not exists session_interjections_ad after delete on session_interjections begin
  insert into session_interjections_fts(session_interjections_fts, rowid, body)
    values ('delete', old.rowid, old.body);
end;
`;

// Passive reaction store (ARCHITECTURE.md §6/§9f): the
// source of truth for emoji reactions the agent passively perceives. Deliberately
// NOT part of the timeline — a reaction is a mutable many-to-one relation (N
// senders, add/remove over time) folded onto one target message, injected only at
// render time (Views A/B). Keeping reactions out of `timeline_events` keeps them
// out of summarization, chat search, diary and recap, all of which iterate it.
//
// No foreign key to `timeline_events`: `target_event_id` is the *external* provider
// event id (== CanonicalChatEvent.externalId), not the internal `timeline_events.id`,
// and a reaction may legitimately reference a message not (or no longer) stored.
// `if not exists` makes this block safe to run both as the fresh-DB schema and as
// the v14->v15 migration (which simply re-execs it), so the two cannot drift.
const REACTIONS_SCHEMA = `
create table if not exists reactions (
  -- The reaction event's OWN provider-native id. Redactions name this id, so an
  -- un-react is a single UPDATE ... where reaction_event_id = ? — no content matching.
  reaction_event_id text primary key,
  -- Room-level locality hint (matrix:{account}:room:{roomId}) — informational
  -- only. A reaction event carries just a room id; the target message's
  -- authoritative timeline_key (dm vs room vs :thread:root) is NOT derivable from
  -- it, and there is an ingest-vs-persist race. So reactions are matched to their
  -- target purely by the globally-unique target_event_id (a provider-native event id
  -- is unique across rooms); this column is for debugging/console context, never the
  -- join key.
  timeline_key      text not null,
  -- The annotated message's provider-native event id (== CanonicalChatEvent.externalId).
  -- This, not timeline_key, is the authoritative match key for both views.
  target_event_id   text not null,
  sender_id         text not null,
  -- Display name at observation time (untrusted; for View B prose lines only).
  sender_display    text,
  kind              text not null check(kind in ('unicode', 'custom', 'text')),
  -- Glyph for unicode, :shortcode: for custom, literal for text.
  display           text not null,
  shortcode         text,
  -- Canonical grouping key: mxc:// for custom, glyph without variation selectors
  -- for unicode. Dedup/aggregation (View A) groups on this.
  normalized_key    text not null,
  reacted_at        integer not null,   -- origin_server_ts of the reaction
  observed_at       integer not null,   -- when we ingested it
  -- Non-NULL once removed (un-react): a tombstone. Tombstoned rows render in
  -- neither view but are kept so the aggregate count stays honest and a duplicate
  -- redaction is a no-op.
  redacted_at       integer
);
-- Both views match by target_event_id (View A aggregates per target, View B fetches
-- live rows for a target set). Partial on the live rows since tombstones never
-- render. Carries reacted_at so View B's oldest-first scan is fully index-served and
-- View A's target+live-row filter is index-served. View A's aggregation itself still
-- hits the heap: it groups on normalized_key and counts distinct sender_id, neither
-- of which is in the index. Fine at the rich tier's small row counts.
create index if not exists idx_reactions_by_target
  on reactions(target_event_id, reacted_at) where redacted_at is null;
`;

// Auxiliary tool-use usage ledger DDL (spec AUXILIARY-USAGE-TRACKING §8.2),
// shared verbatim between the canonical SCHEMA (fresh DBs) and the v20→v21
// migration step (existing DBs) so the two can never drift. Both uses are
// `create … if not exists`, so applying it twice is harmless.
const TOOL_INVOCATIONS_SCHEMA = `
create table if not exists tool_invocations (
  id text primary key,
  agent_session_id text,
  tool_name text not null,
  tool_call_id text,
  model_id text,
  provider text,
  input_tokens integer,
  output_tokens integer,
  cache_read_tokens integer,
  cache_write_tokens integer,
  images integer,
  cost real,
  ref text,
  metadata_json text,
  created_at integer not null
);

create index if not exists idx_tool_invocations_session
  on tool_invocations(agent_session_id, created_at);
`;

// Unified usage ledger DDL (spec USAGE-COST-LIMITS §3). One row per BILLABLE
// event across every consumer class (agent_loop / tool / caption / embedding) —
// the single source of truth for all cross-cutting usage queries (period
// budgets, console charts, both console tables). The per-lane stores
// (agent_sessions.usage_*, media_assets.caption_*) are retained as denormalized
// caches; this is an ADDITIONAL unified write, never folded back into them
// (§3.1). `model_id` is NOT NULL (every billable event names the model it
// priced against); attribution columns are nullable (caption/embedding are
// background, not session-scoped). `cost_usd` defaults 0 so a zero-rate
// (free-model) event still records its token/request counts while staying
// invisible to the BudgetEngine (§2.2). Shared verbatim between the canonical
// SCHEMA (fresh DBs) and the v24→v25 migration step (existing DBs) so the two
// can never drift; both uses are `create … if not exists`, idempotent.
//
// APPEND-ONLY, RANDOM PK, NO DEDUP: the `id` is a random `usage_<nanoid>` (or a
// `usage_bf_*` backfill key), never a natural/idempotency key — nothing collapses
// a duplicate logical event, so each capture point must fire at most once. The
// engine's seed-then-increment consistency additionally requires each insert to be
// microtask-drained before its `setInterval` tick. See `insertUsageEvent` for the
// full statement of both invariants.
const USAGE_EVENTS_SCHEMA = `
create table if not exists usage_events (
  id text primary key,
  ts integer not null,
  class text not null,
  agent_session_id text,
  session_type text,
  timeline_key text,
  trigger_sender_id text,
  tool_name text,
  model_id text not null,
  -- Logical model id (config block name; spec MODEL-FALLBACK §2.2), distinct from
  -- model_id (upstream wire id). Budget selectors + console grouping key on this.
  logical_model_id text not null default '',
  -- Per-user limits (spec PER-USER-LIMITS §8.3) — all three nullable, written for
  -- the human agent loop only; null for legacy rows + background/proactive lanes.
  --   requested_model_id: the REQUESTED virtual model the per-user selector chose
  --     (§7), distinct from logical_model_id (the SERVED chain member) under active
  --     fallback. Per-user sub-caps scope on THIS so an outage backup still counts
  --     toward its requested model's sub-cap.
  --   budget_partition: the rendered SHARED-POOL key (§3.5) this event belongs to
  --     (literal/room/space/hs); null when the event joins no shared pool. Pool
  --     membership is a cascade outcome, irreducible from intrinsic columns.
  --   room_id: the bare Matrix room id (derived from timeline_key) for room-scoped
  --     per-user counters + per-room pools — sturdier than a timeline_key LIKE.
  --   space_id: the canonical parent space id (resolved + frozen at admission, §11)
  --     for space-scoped per-user counters + per-space pools. Null when the room has
  --     no parent space, or for a deployment without space rules.
  requested_model_id text,
  budget_partition text,
  room_id text,
  space_id text,
  -- Model prompts (ARCHITECTURE.md §8 "Model prompts"; added v23): the profile the
  -- serving member sent and a short hash of its exact preamble + tail bytes. Null
  -- for requests without a model prompt and for non-agent lanes.
  model_prompt text,
  model_prompt_hash text,
  provider text,
  input_tokens integer,
  output_tokens integer,
  cache_read_tokens integer,
  cache_write_tokens integer,
  images integer,
  cost_usd real not null default 0,
  ref text,
  created_at integer not null,
  -- Short hash of the frozen system prompt the request carried (spec
  -- REFUSAL-HANDLING §12.4; added v25). Null for non-agent lanes.
  system_prompt_hash text,
  -- 1 when the output tokens are estimated from streamed deltas: a request
  -- aborted mid-stream reports no output usage (ARCHITECTURE.md §8 "Late input";
  -- added v30). Null otherwise.
  estimated integer
);

-- NB: there is intentionally NO session_type index. Session-scoped budget rules
-- (the spec's flagship) sumUsageCost over "ts >= window.start" plus a residual
-- "session_type in (...)" filter -- served by idx_usage_events_ts (the range bounds
-- the scan; the type filter is cheap on the windowed slice). Add a dedicated
-- idx_usage_events_sessiontype_ts only for a high-volume deployment running long
-- rolling session rules where the windowed scan grows costly.
create index if not exists idx_usage_events_ts        on usage_events(ts);
create index if not exists idx_usage_events_session   on usage_events(agent_session_id, ts);
create index if not exists idx_usage_events_class_ts   on usage_events(class, ts);
create index if not exists idx_usage_events_model_ts   on usage_events(model_id, ts);
create index if not exists idx_usage_events_logical_model_ts on usage_events(logical_model_id, ts);
create index if not exists idx_usage_events_tool_ts    on usage_events(tool_name, ts);
-- Per-user limits seed/recompute indexes (spec PER-USER-LIMITS §8.3): per-user
-- counters reseed off trigger_sender_id; shared pools off budget_partition; room
-- scoping off the derived room_id; requested-model sub-caps off requested_model_id.
create index if not exists idx_usage_events_sender_ts on usage_events(trigger_sender_id, ts);
create index if not exists idx_usage_events_partition_ts on usage_events(budget_partition, ts);
create index if not exists idx_usage_events_requested_model_ts on usage_events(requested_model_id, ts);
create index if not exists idx_usage_events_room_ts on usage_events(room_id, ts);
create index if not exists idx_usage_events_space_ts on usage_events(space_id, ts);

-- Overflow shared-pool memberships (spec MULTI-SHARED-POOL §4 Option A). A single
-- usage_events row can carry only ONE budget_partition value, so when an event joins
-- 2+ distinct shared pools (a nested rule, e.g. per-space AND global-fleet caps) the
-- FIRST pool key is denormalized on usage_events.budget_partition (the scalar
-- fast-path — unchanged) and every ADDITIONAL key is spilled here, one row per
-- (event, pool). Per-user-only events and single-pool events write NOTHING here.
-- A shared-pool meter re-seeds by UNIONing its scalar-column matches with its child
-- matches (usageCostClauses / poolReseedUnion), so a key's spend sums correctly no
-- matter which storage each contributing event used — no per-key mode registry, no
-- back-fill. Columns mirror the usage_events seed dimensions so the child half of the
-- union applies the SAME window / requested-model / room / space filters without a
-- join back. WITHOUT ROWID keeps membership rows compact (the PK is the identity).
create table if not exists usage_event_partitions (
  event_id           text not null,
  partition_key      text not null,
  ts                 integer not null,
  cost_usd           real not null,
  -- Requested virtual model (spec PER-USER-LIMITS §7) for pool SUB-CAP scoping; null
  -- for the tool lane (which never seeds a model-scoped sub-cap, issue #14) — mirrors
  -- the scalar path. No legacy null-fallback here: child rows are born post-feature.
  requested_model_id text,
  -- Room / space narrowing for a shared pool declared on a room/space-matched rule
  -- (mirrors usage_events.room_id / space_id so the union half filters identically).
  room_id            text,
  space_id           text,
  -- Agent/account narrowing for a shared pool declared on an agent- or account-scoped
  -- rule (mirrors usage_events.timeline_key; added v21).
  timeline_key       text,
  primary key (event_id, partition_key)
) without rowid;
create index if not exists idx_uep_partition_ts on usage_event_partitions(partition_key, ts);
`;

// media_assets table + its indexes, factored out of the canonical SCHEMA so the
// v28->v29 CHECK-widening rebuild recreates the EXACT same shape (fresh and
// rebuilt DBs can't drift). The two are separate consts because the rebuild
// recreates indexes as a distinct post-copy step.
const MEDIA_ASSETS_SCHEMA = `
create table if not exists media_assets (
  id text primary key,
  event_id text not null references timeline_events(id) on delete cascade,
  role text not null,
  source_index integer,
  link_preview_id text references link_previews(id) on delete cascade,
  local_path text,
  mime_type text,
  media_type text not null,
  size_bytes integer,
  width integer,
  height integer,
  duration_seconds real,
  original_filename text,
  -- sha256 hex hash of the file content (spec MULTI-AGENT-SUPPORT §11.5 / Phase 5d).
  -- Always set on new rows (store enabled or not); NULL only on pre-Phase-5d rows.
  -- Added via the v9→v10 migration for existing DBs.
  content_hash text,
  detected_content text,
  detected_metadata_json text,
  caption text,
  caption_model text,
  -- 'deferred' (spec MESSAGE-BACKFETCH §7.3): a captionable asset on a backfetched
  -- (is_backfetch=1) event. The enrichment worker assigns it instead of 'pending'
  -- so the row is INERT — claimPendingCaptions never considers 'deferred', even
  -- under caption_all=true — until an operator retroactively promotes it
  -- (deferred → pending) for a room/range. Keeps backfetch captioning opt-in and
  -- decoupled from the always-on text indexing.
  caption_status text not null default 'pending'
    check(caption_status in ('pending', 'processing', 'complete', 'failed', 'skipped', 'deferred')),
  caption_error text,
  -- Durable caption retry counter (ARCHITECTURE.md §11 pipeline monitor). Mirrors
  -- timeline_events.enrichment_retries / summarization_jobs.attempts /
  -- summaries.diary_attempts: incremented at claim time inside the CAS so "what's
  -- retrying" survives a restart and is visible to the DB-derived pipeline counts
  -- (the captioning pool previously tracked this in-memory only).
  caption_attempts integer not null default 0,
  -- Auxiliary caption usage/cost (spec AUXILIARY-USAGE-TRACKING §8.1), written
  -- atomically with the caption result. Nullable: legacy rows and gateways that
  -- omit usage read as "unknown" (never 0). caption_total_tokens =
  -- input+output+cacheRead; caption_cost is USD. A separate lane from
  -- agent_sessions.usage_* (§4). Added via the v20->v21 migration for existing DBs.
  caption_input_tokens integer,
  caption_output_tokens integer,
  caption_cache_read_tokens integer,
  caption_total_tokens integer,
  caption_cost real,
  download_status text not null default 'complete'
    check(download_status in ('complete', 'failed')),
  download_error text,
  created_at integer not null,
  -- Last-mutated wall clock, bumped on every caption claim/result/status write.
  -- The pipeline monitor sorts the captioning queue reverse-chron on this (= "most
  -- recently processed"); media_assets otherwise only carried created_at. Inserts
  -- seed it to created_at; the v7→v8 migration backfills existing rows likewise.
  updated_at integer
);
`;

const MEDIA_ASSETS_INDEXES = `
create index if not exists idx_media_assets_event
  on media_assets(event_id, role, source_index);

create index if not exists idx_media_assets_preview
  on media_assets(link_preview_id)
  where link_preview_id is not null;

create index if not exists idx_media_assets_caption_eligible
  on media_assets(caption_status, download_status, media_type)
  where caption_status in ('pending', 'processing');

-- Pipeline monitor: keyset pagination of the captioning queue, reverse-chron on
-- (updated_at, id) across full history (ARCHITECTURE.md §11).
create index if not exists idx_media_assets_updated
  on media_assets(updated_at, id);

-- Pipeline monitor: status-filtered keyset pagination ("what is failing?"). The
-- pre-existing partial index only covers pending/processing; a status=failed /
-- complete / skipped list must filter+sort without a full scan, so a non-partial
-- composite ordered to match the keyset sort (status, updated_at, id) is needed
-- (spec §3.4; ARCHITECTURE.md §11).
create index if not exists idx_media_assets_status_updated
  on media_assets(caption_status, updated_at, id);

-- Pipeline monitor: covering index for the boot-time captioning rebuild of the
-- materialized pipeline_counts table (rebuildPipelineCounts) — an index-only scan
-- over (media_type, caption_status, caption_attempts) that never touches the
-- media_assets heap (ARCHITECTURE.md §11).
create index if not exists idx_media_assets_counts
  on media_assets(media_type, caption_status, caption_attempts)
  where media_type in ('image', 'video', 'audio');

-- Captioning usage + cost aggregates (getCaptioningUsageAggregate, polled with the
-- dashboard, and getCostOverview's sum(caption_cost)): one covering index over the
-- four usage columns so both are index-only scans over compact entries instead of
-- walks of the media_assets heap (ARCHITECTURE.md §11). Supersedes the single-column
-- idx_media_assets_caption_cost, dropped here.
-- Partial over the rows that recorded usage: the four usage columns are written
-- together by the one caption-usage write (updateCaptionResult), so a row without
-- caption_total_tokens has no usage or cost to sum, and both aggregates filter on
-- the same predicate to stay index-only.
create index if not exists idx_media_assets_caption_usage
  on media_assets(caption_total_tokens, caption_input_tokens, caption_output_tokens, caption_cost)
  where caption_total_tokens is not null;
drop index if exists idx_media_assets_caption_cost;
`;

// Message-only history backfetch jobs (spec MESSAGE-BACKFETCH §8.1;
// ARCHITECTURE.md §7d). Persistent + resumable: a console/operator-triggered job
// that pages a room's history BELOW its context floor into the search-only
// region. Resumability is trivial (no atomicity — the search-only region is never
// rendered/summarized, so every committed page is independently consistent): on
// restart a `running` job resumes from `cursor_token`. Single-flight per room
// keeps the cursor + floor unambiguous. DDL shared with the v28→v29 migration.
const BACKFETCH_JOBS_SCHEMA = `
create table if not exists backfetch_jobs (
  id text primary key,
  room_id text not null,
  account_id text not null,
  timeline_key text not null,
  -- The operator target (spec §6.3): how the descent decides where to stop.
  target_kind text not null
    check(target_kind in ('beginning', 'date', 'oldest_decryptable', 'count')),
  -- ISO date for 'date'; positive integer for 'count'; NULL for the others.
  target_value text,
  -- §7.3 sugar: run the deferred→pending caption promote for this job's own
  -- fetched range on completion. The promote stands alone (operator action); this
  -- flag is convenience only and never makes the live claimer pick up deferred rows.
  caption_after integer not null default 0,
  status text not null default 'queued'
    check(status in ('queued', 'running', 'paused', 'completed', 'failed', 'cancelled')),
  -- Backward continuation token (§6.2): the next_batch of the last page fetched.
  cursor_token text,
  oldest_reached_event_id text,
  oldest_reached_ts integer,
  -- Progress counters (fetched = summaries seen; stored = newly-committed rows).
  fetched integer not null default 0,
  stored integer not null default 0,
  -- Last BackwardPaginateStopReason of a run segment (telemetry / why it paused).
  stop_reason text,
  -- The floor this job pinned for its timeline key (audit; §4.3). NULL until the
  -- first below-floor insert sets it (or reuses a pre-existing floor).
  floor_event_id text,
  -- Optional per-run safety caps (§6.3): max stored (0 = unbounded) and wall-clock
  -- budget ms (0 = none). Combinable with any primary target.
  safety_cap integer not null default 0,
  timeout_ms integer not null default 0,
  error text,
  created_at integer not null,
  updated_at integer not null
);

create index if not exists idx_backfetch_jobs_status
  on backfetch_jobs(status, created_at);
create index if not exists idx_backfetch_jobs_room
  on backfetch_jobs(room_id, created_at desc);
`;

// DM opt-out store (spec CROSS-CHANNEL-MESSAGING §7). DDL shared between
// fresh-DB SCHEMA (interpolated below) and the v13→v14 migration step.
const DM_OPTOUTS_SCHEMA = `
create table if not exists dm_optouts (
  provider             text not null,
  user_id              text not null,
  -- epoch-ms when the opt-out was requested.
  created_at           integer not null,
  -- Provenance: where/when the request was made (for the §5.4 error message).
  origin_timeline_key  text,
  origin_session_id    text,
  primary key (provider, user_id)
) without rowid;
`;

/**
 * Records the known peer user-id for each DM channel (v14→v15).
 * Written on every inbound message from a non-self sender in a dm-kind timeline,
 * and on successful send_dm openDm(). Used by the proactive scheduler's opt-out
 * gate to fail closed when no message history is available to derive the peer.
 */
const DM_PEERS_SCHEMA = `
create table if not exists dm_peers (
  provider       text not null,
  account_id     text not null,
  dm_channel_id  text not null,
  peer_user_id   text not null,
  primary key (provider, account_id, dm_channel_id)
) without rowid;

-- The DMs of one account with a user (send_dm's duplicate-check target, §8j).
create index if not exists idx_dm_peers_peer
  on dm_peers(provider, account_id, peer_user_id);
`;

/**
 * Workspace seed ledger (§6, spec WORKSPACE-TEMPLATE-RECONCILIATION). Tracks,
 * per agent and per template-relative path, that the reconcile mechanism placed
 * or observed a file and which template content hash (SHA-256 hex) it last saw.
 * Tombstone is row-present + file-absent (no flag column). Keyed by agent name
 * so a relocated workspace retains its history; '__legacy__' is used in legacy
 * mode (matching agentWorkspaceMap). WITHOUT ROWID keeps membership rows compact.
 */
const WORKSPACE_SEED_LEDGER_SCHEMA = `
create table if not exists workspace_seed_ledger (
  agent_name    text not null,
  rel_path      text not null,
  source        text not null,
  origin        text not null,
  template_hash text not null,
  created_at    integer not null,
  updated_at    integer not null,
  primary key (agent_name, rel_path)
) without rowid;
`;

// Canonical schema. This is the COMPLETE current schema with every constraint
// baked in from the start, expressed entirely with idempotent
// `create … if not exists` DDL: a fresh database executes this block, is built
// directly at the final shape, and is stamped `user_version = LATEST` by
// `runMigrations`. Structurally it is still the genesis (v1) shape — the only
// MIGRATIONS step so far (v1→v2) is a data-only cleanup that changes no DDL.
// Evolve the schema by editing this block in place (keeping it idempotent), and
// only add a MIGRATIONS step for a rename/transform — or a data fix on existing
// rows — that `if not exists` cannot express.
/** SQL boolean: the media asset row (`alias`) is on the captioning track. */
function captionTrackSql(alias: string): string {
  return `${alias}media_type in ('image', 'video', 'audio')`;
}

/**
 * Captioning eligibility facts of a parent `timeline_events` row (`alias`), packed
 * into one integer for the `pipeline_counts.elig` bucket key: bit 1 = has a
 * trigger group, bit 2 = backfetched, bit 4 = assistant-authored. The config-relative
 * eligible/deferred decision ({@link captionEligibleSql}) is applied to these bits at
 * read time ({@link captionEligibleBits}), so a config flip reclassifies the counts
 * live without touching the table.
 */
function captionEligBitsSql(alias: string): string {
  return `((case when ${alias}.trigger_group_id is not null then 1 else 0 end)
    + (case when ${alias}.is_backfetch = 1 then 2 else 0 end)
    + (case when ${alias}.role = 'assistant' then 4 else 0 end))`;
}

/** JS mirror of {@link captionEligibleSql} over a packed {@link captionEligBitsSql} value. */
function captionEligibleBits(bits: number, e: CaptionEligibility): boolean {
  if (e.captionAll) return true;
  if (bits & 1) return true; // trigger group
  if (bits & 2) return true; // backfetched (promoted rows are claimable)
  return e.captionAssistant && (bits & 4) !== 0;
}

/**
 * Materialized pipeline status counts (ARCHITECTURE.md §11 "Count aggregate cost").
 * One row per `(pool, raw status, retrying, elig)` bucket, kept exact by the
 * triggers below on every insert/update/delete of the four pool tables, so the
 * dashboard's `/api/pipelines` poll reads a handful of rows instead of scanning
 * hundreds of thousands of index entries per request. The table is a cache of the
 * base tables, not a source of truth: {@link rebuildPipelineCounts} recomputes it
 * from scratch at every `Storage.open()`, so any drift (a write that predates the
 * triggers, a hand edit) is healed on the next boot.
 *
 * Bucket key semantics: `retrying` = attempts > 0 (the monitor's derived state);
 * `elig` = captioning only, the parent event's packed eligibility facts
 * ({@link captionEligBitsSql}) — 0 for every other pool. Scope predicates mirror
 * the list specs: enrichment excludes `inactive`, captioning tracks
 * image/video/audio, diary tracks summaries with a non-null `diary_status`.
 *
 * Cascade note: a `timeline_events` delete cascades to its media_assets AFTER the
 * parent row is gone, so a child-level delete trigger could no longer read the
 * parent's eligibility bits. The parent's BEFORE DELETE trigger therefore settles
 * its assets' buckets (with the bits still readable), and the child AFTER DELETE
 * trigger only acts when the parent still exists (a direct asset delete).
 */
const PIPELINE_COUNTS_SCHEMA = `
create table if not exists pipeline_counts (
  pool text not null,
  status text not null,
  retrying integer not null,
  elig integer not null,
  n integer not null,
  primary key (pool, status, retrying, elig)
) without rowid;

-- enrichment: timeline_events(enrichment_status, enrichment_retries), scope != inactive
create trigger if not exists pc_te_ai after insert on timeline_events
  when new.enrichment_status != 'inactive' begin
  insert into pipeline_counts (pool, status, retrying, elig, n)
    values ('enrichment', new.enrichment_status, new.enrichment_retries > 0, 0, 1)
    on conflict (pool, status, retrying, elig) do update set n = n + 1;
end;
create trigger if not exists pc_te_au after update of enrichment_status, enrichment_retries on timeline_events
  when old.enrichment_status is not new.enrichment_status
    or (old.enrichment_retries > 0) is not (new.enrichment_retries > 0) begin
  update pipeline_counts set n = n - 1
    where old.enrichment_status != 'inactive'
      and pool = 'enrichment' and status = old.enrichment_status
      and retrying = (old.enrichment_retries > 0) and elig = 0;
  insert into pipeline_counts (pool, status, retrying, elig, n)
    select 'enrichment', new.enrichment_status, new.enrichment_retries > 0, 0, 1
    where new.enrichment_status != 'inactive'
    on conflict (pool, status, retrying, elig) do update set n = n + 1;
end;
create trigger if not exists pc_te_ad after delete on timeline_events
  when old.enrichment_status != 'inactive' begin
  update pipeline_counts set n = n - 1
    where pool = 'enrichment' and status = old.enrichment_status
      and retrying = (old.enrichment_retries > 0) and elig = 0;
end;

-- captioning: media_assets(caption_status, caption_attempts) x parent eligibility bits,
-- scope media_type in (image, video, audio)
--
-- REPLACE-conflict fix: "insert or replace into media_assets" uses SQLite REPLACE
-- conflict resolution, which deletes the conflicting row without firing DELETE
-- triggers (recursive_triggers is off; turning it on is a global semantic change).
-- pc_ma_bi (BEFORE INSERT) reads the old row while it is still present and settles
-- its captioning bucket; pc_ma_ai (AFTER INSERT) then adds the new row's bucket,
-- keeping counts exact. For a plain INSERT with no conflict the WHEN subquery
-- returns NULL (no row), so the trigger body is skipped.
create trigger if not exists pc_ma_bi before insert on media_assets
  when (select ${captionTrackSql("")} from media_assets where id = new.id) begin
  update pipeline_counts set n = n - 1
    where (pool, status, retrying, elig) in (
      select 'captioning', ma.caption_status, ma.caption_attempts > 0,
        ${captionEligBitsSql("te")}
      from media_assets ma join timeline_events te on te.id = ma.event_id
      where ma.id = new.id and ma.${captionTrackSql("")}
    );
end;
create trigger if not exists pc_ma_ai after insert on media_assets
  when new.${captionTrackSql("")} begin
  insert into pipeline_counts (pool, status, retrying, elig, n)
    values ('captioning', new.caption_status, new.caption_attempts > 0,
      coalesce((select ${captionEligBitsSql("timeline_events")} from timeline_events where id = new.event_id), 0), 1)
    on conflict (pool, status, retrying, elig) do update set n = n + 1;
end;
create trigger if not exists pc_ma_au after update of caption_status, caption_attempts, media_type, event_id on media_assets
  when old.caption_status is not new.caption_status
    or (old.caption_attempts > 0) is not (new.caption_attempts > 0)
    or old.media_type is not new.media_type
    or old.event_id is not new.event_id begin
  update pipeline_counts set n = n - 1
    where old.${captionTrackSql("")}
      and pool = 'captioning' and status = old.caption_status
      and retrying = (old.caption_attempts > 0)
      and elig = coalesce((select ${captionEligBitsSql("timeline_events")} from timeline_events where id = old.event_id), 0);
  insert into pipeline_counts (pool, status, retrying, elig, n)
    select 'captioning', new.caption_status, new.caption_attempts > 0,
      coalesce((select ${captionEligBitsSql("timeline_events")} from timeline_events where id = new.event_id), 0), 1
    where new.${captionTrackSql("")}
    on conflict (pool, status, retrying, elig) do update set n = n + 1;
end;
create trigger if not exists pc_ma_ad after delete on media_assets
  when old.${captionTrackSql("")}
    and exists (select 1 from timeline_events where id = old.event_id) begin
  update pipeline_counts set n = n - 1
    where pool = 'captioning' and status = old.caption_status
      and retrying = (old.caption_attempts > 0)
      and elig = coalesce((select ${captionEligBitsSql("timeline_events")} from timeline_events where id = old.event_id), 0);
end;
-- parent event removal: settle its assets' buckets while the bits are still readable
-- (the cascade fires the child triggers only after the parent row is gone)
create trigger if not exists pc_te_bd before delete on timeline_events begin
  insert into pipeline_counts (pool, status, retrying, elig, n)
    select 'captioning', ma.caption_status, ma.caption_attempts > 0,
      ${captionEligBitsSql("old")}, -count(*)
    from media_assets ma
    where ma.event_id = old.id and ma.${captionTrackSql("")}
    group by ma.caption_status, ma.caption_attempts > 0
    on conflict (pool, status, retrying, elig) do update set n = n + excluded.n;
end;
-- parent eligibility facts changing (trigger-group assignment, backfetch promotion):
-- move the event's assets between elig buckets
create trigger if not exists pc_te_au_elig after update of trigger_group_id, is_backfetch, role on timeline_events
  when old.trigger_group_id is not new.trigger_group_id
    or old.is_backfetch is not new.is_backfetch
    or old.role is not new.role begin
  insert into pipeline_counts (pool, status, retrying, elig, n)
    select 'captioning', ma.caption_status, ma.caption_attempts > 0,
      ${captionEligBitsSql("old")}, -count(*)
    from media_assets ma
    where ma.event_id = old.id and ma.${captionTrackSql("")}
    group by ma.caption_status, ma.caption_attempts > 0
    on conflict (pool, status, retrying, elig) do update set n = n + excluded.n;
  insert into pipeline_counts (pool, status, retrying, elig, n)
    select 'captioning', ma.caption_status, ma.caption_attempts > 0,
      ${captionEligBitsSql("new")}, count(*)
    from media_assets ma
    where ma.event_id = new.id and ma.${captionTrackSql("")}
    group by ma.caption_status, ma.caption_attempts > 0
    on conflict (pool, status, retrying, elig) do update set n = n + excluded.n;
end;

-- summarization: summarization_jobs(status, attempts), no scope
create trigger if not exists pc_sj_ai after insert on summarization_jobs begin
  insert into pipeline_counts (pool, status, retrying, elig, n)
    values ('summarization', new.status, new.attempts > 0, 0, 1)
    on conflict (pool, status, retrying, elig) do update set n = n + 1;
end;
create trigger if not exists pc_sj_au after update of status, attempts on summarization_jobs
  when old.status is not new.status or (old.attempts > 0) is not (new.attempts > 0) begin
  update pipeline_counts set n = n - 1
    where pool = 'summarization' and status = old.status
      and retrying = (old.attempts > 0) and elig = 0;
  insert into pipeline_counts (pool, status, retrying, elig, n)
    values ('summarization', new.status, new.attempts > 0, 0, 1)
    on conflict (pool, status, retrying, elig) do update set n = n + 1;
end;
create trigger if not exists pc_sj_ad after delete on summarization_jobs begin
  update pipeline_counts set n = n - 1
    where pool = 'summarization' and status = old.status
      and retrying = (old.attempts > 0) and elig = 0;
end;

-- diary: summaries(diary_status, diary_attempts), scope diary_status is not null
create trigger if not exists pc_su_ai after insert on summaries
  when new.diary_status is not null begin
  insert into pipeline_counts (pool, status, retrying, elig, n)
    values ('diary', new.diary_status, new.diary_attempts > 0, 0, 1)
    on conflict (pool, status, retrying, elig) do update set n = n + 1;
end;
create trigger if not exists pc_su_au after update of diary_status, diary_attempts on summaries
  when old.diary_status is not new.diary_status
    or (old.diary_attempts > 0) is not (new.diary_attempts > 0) begin
  update pipeline_counts set n = n - 1
    where old.diary_status is not null
      and pool = 'diary' and status = old.diary_status
      and retrying = (old.diary_attempts > 0) and elig = 0;
  insert into pipeline_counts (pool, status, retrying, elig, n)
    select 'diary', new.diary_status, new.diary_attempts > 0, 0, 1
    where new.diary_status is not null
    on conflict (pool, status, retrying, elig) do update set n = n + 1;
end;
create trigger if not exists pc_su_ad after delete on summaries
  when old.diary_status is not null begin
  update pipeline_counts set n = n - 1
    where pool = 'diary' and status = old.diary_status
      and retrying = (old.diary_attempts > 0) and elig = 0;
end;
`;

/**
 * Recompute {@link PIPELINE_COUNTS_SCHEMA}'s table from the base tables — the
 * boot-time seed/heal (every `Storage.open()`), a one-off grouped scan per pool
 * (index-only via idx_timeline_events_enrichment_counts / idx_media_assets_counts +
 * idx_te_caption_eligibility). Runs inside one transaction so a reader never sees a
 * half-rebuilt table.
 */
function rebuildPipelineCounts(db: Database.Database): void {
  db.transaction(() => {
    db.exec("delete from pipeline_counts");
    for (const pool of PIPELINE_IDS) {
      db.exec(
        `insert into pipeline_counts (pool, status, retrying, elig, n)
         ${PIPELINE_COUNT_SPECS[pool].rebuildSelect}`,
      );
    }
  })();
}

/**
 * Materialized per-timeline counts behind the console rooms list
 * ({@link Storage.listConsoleRooms}), which the console polls every few seconds.
 * Counting `timeline_events` / `agent_sessions` per timeline on read is a full
 * index scan on the agent's main thread, so, like `pipeline_counts`, the numbers
 * are kept exact by triggers and recomputed at every open
 * ({@link rebuildTimelineCounts}); the table is a cache, never a source of truth.
 * Both tables are written with plain INSERTs (no REPLACE), so the delete triggers
 * see every removal. `last_event_at` is re-derived by an index seek on the
 * `(timeline_key, timestamp, …)` index whenever an event leaves a timeline.
 */
const TIMELINE_COUNTS_SCHEMA = `
create table if not exists timeline_counts (
  timeline_key text primary key,
  event_count integer not null default 0,
  last_event_at integer,
  session_count integer not null default 0
) without rowid;

create trigger if not exists tc_te_ai after insert on timeline_events begin
  insert into timeline_counts (timeline_key, event_count, last_event_at)
    values (new.timeline_key, 1, new.timestamp)
    on conflict (timeline_key) do update set
      event_count = event_count + 1,
      last_event_at = max(coalesce(last_event_at, excluded.last_event_at), excluded.last_event_at);
end;
create trigger if not exists tc_te_ad after delete on timeline_events begin
  update timeline_counts set
      event_count = event_count - 1,
      last_event_at = (select max(timestamp) from timeline_events where timeline_key = old.timeline_key)
    where timeline_key = old.timeline_key;
end;
create trigger if not exists tc_te_au after update of timeline_key, timestamp on timeline_events
  when old.timeline_key is not new.timeline_key or old.timestamp is not new.timestamp begin
  update timeline_counts set
      event_count = event_count - 1,
      last_event_at = (select max(timestamp) from timeline_events where timeline_key = old.timeline_key)
    where timeline_key = old.timeline_key;
  insert into timeline_counts (timeline_key, event_count, last_event_at)
    values (new.timeline_key, 1, new.timestamp)
    on conflict (timeline_key) do update set
      event_count = event_count + 1,
      last_event_at = max(coalesce(last_event_at, excluded.last_event_at), excluded.last_event_at);
end;

create trigger if not exists tc_as_ai after insert on agent_sessions begin
  insert into timeline_counts (timeline_key, session_count) values (new.timeline_key, 1)
    on conflict (timeline_key) do update set session_count = session_count + 1;
end;
create trigger if not exists tc_as_ad after delete on agent_sessions begin
  update timeline_counts set session_count = session_count - 1
    where timeline_key = old.timeline_key;
end;
create trigger if not exists tc_as_au after update of timeline_key on agent_sessions
  when old.timeline_key is not new.timeline_key begin
  update timeline_counts set session_count = session_count - 1
    where timeline_key = old.timeline_key;
  insert into timeline_counts (timeline_key, session_count) values (new.timeline_key, 1)
    on conflict (timeline_key) do update set session_count = session_count + 1;
end;
`;

/**
 * Recompute {@link TIMELINE_COUNTS_SCHEMA}'s table from the base tables — the
 * boot-time seed/heal (every `Storage.open()`), one grouped index-only scan per
 * table, inside one transaction so a reader never sees a half-rebuilt table.
 */
function rebuildTimelineCounts(db: Database.Database): void {
  db.transaction(() => {
    db.exec("delete from timeline_counts");
    db.exec(
      `insert into timeline_counts (timeline_key, event_count, last_event_at, session_count)
       select timeline_key, sum(event_count), max(last_event_at), sum(session_count)
         from (
           select timeline_key, count(*) as event_count, max(timestamp) as last_event_at,
                  0 as session_count
             from timeline_events group by timeline_key
           union all
           select timeline_key, 0, null, count(*) from agent_sessions group by timeline_key
         )
        group by timeline_key`,
    );
  })();
}

// Refusal handling (spec REFUSAL-HANDLING §9, §10.1; added v25). Shared by SCHEMA
// (fresh DBs) and the v24→v25 step, so both build the same shape.
//   refusal_events: one row per detected refusal, hard (API signal) or judged.
//   contract_attempts: one row per send-contract attempt (§7.1): the original
//     ending (attempt 0) and the ending after each forced-completion nudge.
//   agent_session_branches: one row per discarded span of a redo (§9). The live
//     transcript (agent_session_payloads.transcript_json) is branch 0; a fork at
//     index k of a parent branch stores the parent's messages[k:].
const REFUSAL_HANDLING_SCHEMA = `
create table if not exists refusal_events (
  id                     integer primary key autoincrement,
  ts                     integer not null,
  agent_session_id       text,              -- null for sessionless jobs (caption)
  branch_no              integer not null default 0,
  site                   text not null,     -- session type name, or record_turn|summarize|condense|diary|caption
  agent                  text,
  timeline_key           text,
  tasks_json             text,              -- JSON array of the session's task keys; null = taskless
  served_model           text,              -- logical id of the member that refused
  wire_model             text,
  kind                   text not null,     -- 'hard' | 'soft'
  check_code             text not null,
  reason                 text not null,     -- built-in or operator-defined refusal reason
  sub_reason             text,              -- provider category or raw filter stop reason
  method                 text not null,     -- stop_reason|provider_category|pattern|judged
  source                 text,              -- api|message|analysis|text|thinking|artifact|rollout
  probability            real,
  raw_stop_reason        text,
  category               text,
  explanation            text,              -- provider explanation, <= 300 chars
  checkpoint             text not null,     -- request|send|ending|artifact|rollout
  rule_name              text,
  outcome                text not null,     -- fallover|redo|exhausted_*|failed|observed
  to_model               text,
  decision_evaluation_id integer
);
create index if not exists idx_refusal_events_session on refusal_events(agent_session_id, ts);
create index if not exists idx_refusal_events_ts on refusal_events(ts);

create table if not exists contract_attempts (
  id                 integer primary key autoincrement,
  agent_session_id   text not null,
  branch_no          integer not null default 0,
  redo_no            integer not null default 0,  -- 0 before any send-contract redo, 1 inside it
  attempt_no         integer not null,            -- 0 = the original ending, n = the ending after nudge n
  ts                 integer,
  served_model       text,
  wire_model         text,
  variant            text not null,               -- 'original' | 'not_sent' | 'sent_not_final'
  failure_types_json text not null,               -- JSON array of failure types ([] = valid ending)
  primary_type       text,                        -- null = valid ending
  unique(agent_session_id, branch_no, redo_no, attempt_no)
);
create index if not exists idx_contract_attempts_ts on contract_attempts(ts);

create table if not exists agent_session_branches (
  session_id             text not null references agent_sessions(id) on delete cascade,
  branch_no              integer not null,          -- 1.. per session; 0 is the live transcript
  parent_branch_no       integer not null default 0,
  fork_index             integer not null,          -- index in the parent's message list where it diverges
  reason                 text not null,             -- SessionBranchReason
  check_code             text,
  decision_evaluation_id integer,
  from_model             text,
  to_model               text,
  messages_json          text not null,             -- the discarded span, sanitized like transcripts
  cost_usd               real,
  created_at             integer not null,
  -- The timeline event whose arrival discarded the span (a trigger edit, a late
  -- addition, a reviving message); null for the other reasons (added v30).
  cause_event_id         text,
  primary key (session_id, branch_no)
);`;

const EXA_RESEARCH_SCHEMA = `
create table if not exists exa_research_jobs (
  id text primary key,
  origin_session_id text not null,
  tool_call_id text not null,
  origin_json text not null,
  request_json text not null,
  previous_job_id text,
  remote_id text unique,
  state text not null check(state in ('submitting','submission_unknown','queued','running','completed','failed','cancelled')),
  remote_json text,
  last_error text,
  accounted integer not null default 0 check(accounted in (0,1)),
  created_at integer not null,
  updated_at integer not null,
  unique(origin_session_id, tool_call_id)
);
create index if not exists idx_exa_research_recovery on exa_research_jobs(state, updated_at);
`;

const SCHEMA = `
create table if not exists timeline_events (
  id text primary key,
  external_id text,
  timeline_key text not null,
  provider text not null,
  role text not null check(role in ('user', 'assistant')),
  sender_id text not null,
  sender_display_name text,
  body text not null,
  timestamp integer not null,
  received_at integer not null,
  agent_session_id text,
  -- Resumable sessions (spec RESUMABLE-SESSIONS §6): the resume_generation the
  -- owning session held when this (bot-sent) message was tagged. NULL on inbound
  -- rows and on pre-migration sends, treated as generation 0. A reply-resume
  -- accepts a completed session only via a target message whose generation equals
  -- the session's CURRENT agent_sessions.resume_generation (older becomes FRESH),
  -- so a superseded output can never re-consume an already-continued state.
  agent_session_generation integer,
  event_json text not null,
  enrichment_status text not null default 'pending'
    check(enrichment_status in ('inactive', 'pending', 'processing', 'complete', 'failed', 'skipped')),
  enrichment_retries integer not null default 0,
  -- origin_server_ts of the most recent edit (m.replace) applied to this row, or
  -- NULL if the row has never been edited. The edit-application paths use this to
  -- enforce latest-by-origin_server_ts wins (issue #3): an incoming edit whose
  -- timestamp is older than this is a no-op, so an out-of-order delivery (notably a
  -- re-decrypted older edit arriving after a newer live edit across the
  -- live/redecryption boundary) can never clobber a newer edit. Mirrors the
  -- pending_edits latest-wins guard for the not-yet-stored-target case.
  last_edit_timestamp integer,
  -- Count of re-decryption probe attempts that did not yield decrypted content
  -- (still-UTD or unfetchable). The re-decryption sweeper increments this per
  -- failed probe and excludes rows at/above a ceiling from its candidate query
  -- so permanently-dead UTD rows (keys will never arrive) can't starve the
  -- oldest-first window and stall recovery of newer decryptable events. A large
  -- sentinel value marks a row permanently retired (e.g. missing room/event id).
  redecrypt_attempts integer not null default 0,
  trigger_group_id text,
  -- Provenance marker (spec MESSAGE-BACKFETCH §5): 1 iff this row entered via the
  -- message-only history backfetch (ARCHITECTURE.md §7d) — paged in from BELOW the
  -- room's context floor and kept search-only (indexed + enriched, never
  -- summarized/diaried/embedded/rendered). Immutable per-event, distinct from the
  -- movable context_floor_event_id which records *visibility*. Used by the
  -- enrichment worker to defer captioning (§7.3) and by the caption claim/promote
  -- path. Default 0 = the ordinary live/initial/gap ingest.
  is_backfetch integer not null default 0,
  created_at integer not null,
  updated_at integer not null,
  -- Discord bot/webhook sender flags (spec MULTI-AGENT-SUPPORT §9, Phase 5b).
  -- NULL for Matrix events and pre-Phase-5b legacy rows; 0 or 1 for Discord.
  -- sender_is_bot: 1 iff author.bot = true on the Discord message.
  -- sender_is_webhook: 1 iff webhook_id is set on the Discord message.
  -- Both stored explicitly so the chain counter can query them without JSON.
  -- Webhook-authored messages always count as human regardless of sender_is_bot.
  sender_is_bot integer,
  sender_is_webhook integer,
  -- Generated from event_json so undecryptable (UTD) events are cheaply
  -- queryable by the re-decryption sweeper without scanning every row's JSON.
  -- VIRTUAL (computed on read/index): the partial index below makes lookups
  -- O(matches) without storing a redundant column per row. This column is
  -- created here by the canonical SCHEMA on a fresh DB.
  -- Derived from event_json, so late keys still resolve old rows across restarts
  -- (vs an in-memory UTD set).
  is_undecryptable integer generated always as
    (case when json_extract(event_json, '$.undecryptable') is not null then 1 else 0 end) virtual
);

create index if not exists idx_timeline_events_timeline_time
  on timeline_events(timeline_key, timestamp, received_at, id);

-- The DM timelines a user posted in, newest first (findDmTimelineKeysForUser,
-- dmTimelineKeysForPeer): DM rows only, so it stays small.
create index if not exists idx_timeline_events_dm_sender
  on timeline_events(sender_id, timeline_key, timestamp)
  where instr(timeline_key, ':dm:') > 0;

-- Partial index over the is_undecryptable generated column so the re-decryption
-- sweeper finds stored UTD events cheaply (O(matches), no full JSON scan).
-- redecrypt_attempts is carried in the index so the sweeper's candidate query
-- (is_undecryptable = 1 and redecrypt_attempts < :max, ordered by timestamp)
-- skips exhausted rows without touching the heap.
create index if not exists idx_timeline_events_undecryptable
  on timeline_events(is_undecryptable, redecrypt_attempts, timestamp)
  where is_undecryptable = 1;

create index if not exists idx_timeline_events_external
  on timeline_events(provider, external_id)
  where external_id is not null;

create index if not exists idx_timeline_events_enrichment
  on timeline_events(enrichment_status, timestamp desc)
  where enrichment_status in ('pending', 'processing');

-- Pipeline monitor: keyset pagination of the enrichment queue, reverse-chron on
-- (updated_at, id) across full history (ARCHITECTURE.md §11).
create index if not exists idx_timeline_events_updated
  on timeline_events(updated_at, id);

-- Pipeline monitor: status-filtered keyset pagination ("what is failing?"). The
-- pre-existing partial index only covers pending/processing; a status=failed /
-- complete / skipped list must filter+sort without a full scan, so a non-partial
-- composite ordered to match the keyset sort (status, updated_at, id) is needed
-- (spec §3.4; ARCHITECTURE.md §11).
create index if not exists idx_timeline_events_status_updated
  on timeline_events(enrichment_status, updated_at, id);

-- Pipeline monitor: the DEFAULT (no status chip) enrichment list — now the primary
-- browsing view — hides the noise (inactive never-queued rows + the skipped bulk of
-- every plain message), reverse-chron on (updated_at, id). A partial index over only
-- the non-noise minority lets that view be a clean keyset walk instead of scanning
-- past the skipped majority on idx_timeline_events_updated. The predicate matches the
-- emitted default-view WHERE term verbatim (PipelineListSpec defaultScope) so the
-- planner can use it (ARCHITECTURE.md §11).
create index if not exists idx_timeline_events_active_updated
  on timeline_events(updated_at, id)
  where enrichment_status not in ('inactive', 'skipped');

-- Pipeline monitor: covering index for the boot-time enrichment rebuild of the
-- materialized pipeline_counts table (rebuildPipelineCounts). A partial index over
-- the non-inactive rows carrying (enrichment_status, enrichment_retries) lets that
-- grouped scan skip the fat body/event_json overflow pages entirely. Partial
-- predicate mirrors the rebuild's WHERE term so the planner can use it
-- (ARCHITECTURE.md §11).
create index if not exists idx_timeline_events_enrichment_counts
  on timeline_events(enrichment_status, enrichment_retries)
  where enrichment_status != 'inactive';

-- Captioning eligibility probe: covering index that lets the boot-time
-- pipeline_counts rebuild's join be index-only. SQLite prefers the PK autoindex for
-- te.id = ma.event_id lookups and then reads the full heap row, which forces
-- traversal of the fat event_json overflow pages to reach the post-event_json
-- columns (trigger_group_id, is_backfetch, role). This index stores those columns
-- compactly; the rebuild forces it via INDEXED BY so each probe is a covering-index
-- scan with no heap access (ARCHITECTURE.md §11).
create index if not exists idx_te_caption_eligibility
  on timeline_events(id, trigger_group_id, is_backfetch, role);

create index if not exists idx_timeline_events_trigger_group
  on timeline_events(trigger_group_id)
  where trigger_group_id is not null;

create table if not exists metadata (
  key text primary key,
  value text not null,
  updated_at integer not null
);

create table if not exists timeline_compaction_state (
  timeline_key text primary key,
  compact_start_event_id text,
  rich_start_event_id text,
  state_json text not null,
  timeline_state text not null default 'inactive'
    check(timeline_state in ('inactive', 'activating', 'active', 'backfilling')),
  -- Context floor (spec MESSAGE-BACKFETCH §4; ARCHITECTURE.md §7d): the oldest
  -- event id the FIRST-CLASS pipeline (context rendering + summarization) may
  -- consider for this timeline. NULL = no floor = today's behaviour exactly (the
  -- normal state for every room that has never been backfetched). Set ONCE to the
  -- timeline's current-oldest event id, immediately before the first below-floor
  -- backfetch insert, and never moved by this feature (moving it down — making the
  -- search-only region first-class — is the deferred full-backfetch feature §12).
  -- An event id (not a timestamp) for exact positioning, resolved to
  -- (timestamp, received_at, id) via the cursor lookup, same convention as
  -- compact_start_event_id / rich_start_event_id.
  context_floor_event_id text,
  updated_at integer not null
);

create table if not exists room_metadata (
  timeline_key text primary key,
  display_name text not null,
  resolved_at integer not null,
  -- Discord: guild (server) snowflake for serverIdsFor() / {server_id} partition var.
  -- Null for Matrix rows and any provider that does not set server scope.
  server_id    text,
  server_name  text
);

create table if not exists reply_contexts (
  event_id text primary key references timeline_events(id) on delete cascade,
  reply_external_id text,
  sender_id text,
  sender_display_name text,
  sender_username text,
  body text,
  html_body text,
  timestamp integer,
  created_at integer not null
);
-- Edit application refreshes every quote of the edited message by this column.
create index if not exists idx_reply_contexts_reply_external_id on reply_contexts(reply_external_id);

create table if not exists link_previews (
  id text primary key,
  event_id text not null references timeline_events(id) on delete cascade,
  context text not null,
  url text not null,
  title text,
  description text,
  site_name text,
  source_kind text,
  preview_index integer not null,
  fetched_at integer,
  fetch_status text not null,
  error text,
  payload_json text,
  created_at integer not null
);

create index if not exists idx_link_previews_event
  on link_previews(event_id, context, preview_index);

${MEDIA_ASSETS_SCHEMA}
${MEDIA_ASSETS_INDEXES}

create table if not exists summaries (
  id text primary key,
  timeline_key text not null,
  level integer not null,
  content text not null,
  earliest_timestamp integer not null,
  latest_timestamp integer not null,
  latest_event_id text not null,
  event_count integer not null,
  token_count integer not null,
  model_id text,
  status text not null default 'complete'
    check(status in ('complete', 'truncated', 'superseded')),
  backfill_job_id text,
  generated_at integer not null,
  created_at integer not null,
  -- Diary queue (ARCHITECTURE.md §9c). Set to 'pending' on every LEVEL-1 summary
  -- insert (unconditionally, regardless of [diary].enabled); NULL for level 2+.
  -- The DiaryWorkerPool drains 'pending' rows, mirroring the
  -- enrichment_status/caption_status/summarization_jobs.status idiom. NULL passes
  -- the CHECK (level 2+ never gets a diary entry).
  diary_status text
    check(diary_status in ('pending', 'processing', 'done', 'skipped', 'failed', 'excluded')),
  diary_attempts integer not null default 0,
  -- Summary mirroring (spec MULTI-AGENT-SUPPORT §10b, Phase 5c). NULL for native
  -- summaries; set to the donor's summary id for mirrored copies. A timeline is
  -- "one-way flipped" to native once any row with mirrored_from IS NULL exists.
  mirrored_from text
);

create index if not exists idx_summaries_timeline
  on summaries(timeline_key, latest_timestamp);

-- Mirror bookkeeping: idempotency check (secondary timeline + donor summary id →
-- the mirror row's id). Partial unique index: only rows that ARE mirrors.
-- UNIQUE prevents duplicate mirror inserts racing between onDonorComplete and
-- sweep() — both use a read-guard + async write, so both can pass the guard
-- before either commits. The constraint makes exactly one row land.
create unique index if not exists idx_summaries_mirrored_from
  on summaries(timeline_key, mirrored_from)
  where mirrored_from is not null;

create index if not exists idx_summaries_level
  on summaries(timeline_key, level, earliest_timestamp);

-- Diary claim path: oldest pending level-1 summary first.
create index if not exists idx_summaries_diary
  on summaries(diary_status, latest_timestamp)
  where diary_status in ('pending', 'processing');

-- Pipeline monitor: keyset pagination of the diary queue (the diary-bearing
-- level-1 summaries), reverse-chron on (latest_timestamp, id). summaries has no
-- updated_at; the diary item's natural recency is its covered range's end
-- (ARCHITECTURE.md §11).
create index if not exists idx_summaries_diary_list
  on summaries(latest_timestamp, id)
  where diary_status is not null;

-- Pipeline monitor: status-filtered keyset pagination of the diary queue ("what is
-- failing?"). The diary list sorts by latest_timestamp (summaries has no
-- updated_at), so the composite is (diary_status, latest_timestamp, id), partial on
-- the diary-bearing rows to mirror idx_summaries_diary_list (spec §3.4;
-- ARCHITECTURE.md §11).
create index if not exists idx_summaries_diary_status_updated
  on summaries(diary_status, latest_timestamp, id)
  where diary_status is not null;

create table if not exists summary_events (
  summary_id text not null references summaries(id) on delete cascade,
  event_id text not null,
  ordinal integer not null,
  primary key (summary_id, event_id)
);

create index if not exists idx_summary_events_event
  on summary_events(event_id);

create table if not exists summary_parents (
  summary_id text not null references summaries(id) on delete cascade,
  parent_id text not null references summaries(id) on delete cascade,
  ordinal integer not null,
  primary key (summary_id, parent_id)
);

create index if not exists idx_summary_parents_parent
  on summary_parents(parent_id);

create table if not exists summarization_jobs (
  id text primary key,
  timeline_key text not null,
  level integer not null,
  status text not null default 'pending'
    check(status in ('pending', 'processing', 'complete', 'failed')),
  priority text not null default 'background'
    check(priority in ('interactive', 'proactive', 'background', 'background_low')),
  input_start_id text not null,
  input_end_id text not null,
  input_token_count integer,
  target_token_count integer not null,
  attempts integer not null default 0,
  max_retries integer not null default 2,
  best_effort_draft text,
  error text,
  result_summary_id text references summaries(id) on delete set null,
  -- Same-level supersession (spec SUMMARY-LAYER-BUDGET §4): id of the parent P
  -- this absorption job replaces. On completion, P and the absorbed run members
  -- (parentIds − P's original children) are marked superseded atomically with
  -- P′'s insertion. NULL for ordinary condense/summarize jobs.
  absorbed_parent_id text,
  -- Explicit ordered child summary id list for level≥2 condense jobs (§9b
  -- post-deployment fix, v13→v14). JSON-encoded text[]. NULL for level-1 jobs
  -- and for pre-fix legacy rows enqueued before this column existed.
  input_child_ids text,
  created_at integer not null,
  updated_at integer not null
);

create index if not exists idx_summarization_jobs_status
  on summarization_jobs(status, created_at)
  where status in ('pending', 'processing');

create index if not exists idx_summarization_jobs_timeline
  on summarization_jobs(timeline_key, level, status);

-- Pipeline monitor: keyset pagination of the summarization queue, reverse-chron
-- on (updated_at, id) across full history (ARCHITECTURE.md §11).
create index if not exists idx_summarization_jobs_updated
  on summarization_jobs(updated_at, id);

-- Pipeline monitor: status-filtered keyset pagination ("what is failing?"). The
-- pre-existing partial index only covers pending/processing; a status=failed /
-- complete list must filter+sort without a full scan, so a non-partial composite
-- ordered to match the keyset sort (status, updated_at, id) is needed (spec §3.4;
-- ARCHITECTURE.md §11).
create index if not exists idx_summarization_jobs_status_updated
  on summarization_jobs(status, updated_at, id);

-- Edits (m.replace) that arrived/decrypted BEFORE their target message was
-- stored (plausible during backfill or out-of-order sync). The live/decrypt edit
-- path applies an edit to its target in place; when the target is missing it
-- parks the resolved replacement here instead of dropping it, and the append path
-- replays it once the target lands (issue #12). Keyed by
-- (provider, target_external_id, timeline_key) — scoped by timeline_key for the
-- same multi-account-shared-room reason as the edit lookup (issue #3): two bot
-- accounts in one room store the same Matrix event as two rows differing only by
-- canonical id, so a pending edit must target the right account's row. Latest
-- edit wins (insert-or-replace on the PK keeps the newest by edit_timestamp).
create table if not exists pending_edits (
  provider text not null,
  target_external_id text not null,
  timeline_key text not null,
  -- Resolved replacement content (post-edit body + serialized AttachmentMeta[]),
  -- already extracted from m.new_content so apply-time needs no re-parse.
  body text not null,
  attachments_json text not null,
  -- Origin timestamp of the edit event, used for latest-wins when several edits
  -- target the same not-yet-stored message.
  edit_timestamp integer not null,
  created_at integer not null,
  primary key (provider, target_external_id, timeline_key)
);

-- Durable session record (spec §3-§5): metadata and lifecycle columns. The
-- heavyweight frozen context prefix and appended transcript live in the
-- companion agent_session_payloads table (keyed by session id) so that
-- list/query paths never touch the large blobs; only the single-session detail
-- path joins against them. See the status model in spec section 4.
create table if not exists agent_sessions (
  id text primary key,
  timeline_key text not null,
  session_type text not null default 'default',
  status text not null
    check(status in ('created', 'running', 'completed', 'discarded', 'interrupted', 'suspended',
                     'resuming', 'failed-resumable')),
  model_id text,
  trigger_event_id text,
  trigger_external_id text,
  trigger_body text,
  trigger_sender_id text,
  trigger_sender_display_name text,
  context_dump_path text,
  token_estimate integer,
  -- Actuals (spec TOKEN-USAGE-TRACKING §4.2): denormalized session-level
  -- aggregate of provider-reported usage. All nullable so legacy rows read as
  -- "unknown" rather than a misleading zero. Per-request usage already lives
  -- verbatim inside transcript_json (Decision D1); these are the cheap rollup.
  llm_requests integer,
  usage_input_tokens integer,
  usage_output_tokens integer,
  usage_cache_read_tokens integer,
  usage_cache_write_tokens integer,
  usage_cost real,
  context_tokens integer,
  -- Resumable sessions (spec RESUMABLE-SESSIONS §6): the single-consumption
  -- counter. Bumped atomically when a reply-resume is ACCEPTED (status →
  -- resuming), so the prior run's outputs (tagged with the pre-bump value on
  -- their timeline_events rows) become stale forever and a state can be
  -- continued at most once. A linear chain works (each resume's new sends carry
  -- the bumped value); branching from a superseded output degrades to FRESH.
  resume_generation integer not null default 0,
  -- Resumable sessions (spec RESUMABLE-SESSIONS §9.2): the gap-backfill lower
  -- bound — the timestamp of the trigger group's latest member the session's
  -- context already covers (its original trigger on creation, advanced to each
  -- accepted resume's trigger). The reply-resume gap window is
  -- (chat_upper_bound_ts, new trigger]. Nullable: legacy (pre-v27) rows are NULL
  -- and fall back to the new trigger's timestamp on their first resume.
  chat_upper_bound_ts integer,
  -- Decision-model routing (ARCHITECTURE.md §8h): JSON { skills, tools } preloaded
  -- before the first turn, re-applied on resume. NULL for unrouted sessions. (v22)
  initial_preloads text,
  no_reply integer not null default 0,
  error text,
  created_at integer not null,
  started_at integer,
  updated_at integer not null,
  completed_at integer,
  -- Refusal handling (spec REFUSAL-HANDLING §7.1, §8.3; added v25). The send-contract
  -- outcome (clean|recovered|gave_up_no_reply|redo_recovered|exhausted), nudges used
  -- and the contract-derivation version; the sticky refusal pin, JSON { rule, model, at }.
  contract_outcome text,
  contract_nudges integer,
  contract_version integer,
  refusal_pin text,
  -- Late input (ARCHITECTURE.md §8 "Late input"; added v30): redos from scratch
  -- after a trigger edit or a late addition.
  redo_count integer not null default 0
);

create index if not exists idx_agent_sessions_timeline
  on agent_sessions(timeline_key, created_at desc);

create index if not exists idx_agent_sessions_status
  on agent_sessions(status, updated_at desc);

-- Expression index for ORDER BY coalesce(completed_at, updated_at) DESC: used
-- by getUsageRecentSessions (LIMIT walk, no full scan) and getUserLabels
-- fallback. The expression must match the query's ORDER BY verbatim.
create index if not exists idx_agent_sessions_recent
  on agent_sessions(coalesce(completed_at, updated_at) desc);

-- Partial index for getUserLabels per-sender fallback: covers only rows that
-- carry a non-null display name so the index is small. The leading column is
-- trigger_sender_id (equality probe per user), secondary key puts the most
-- recent row first so a LIMIT 1 reads exactly one entry per user.
create index if not exists idx_agent_sessions_sender_recent
  on agent_sessions(trigger_sender_id, coalesce(completed_at, updated_at) desc)
  where trigger_sender_display_name is not null;

-- Cost overview: covering index for sum(usage_cost) in getCostOverview so the
-- aggregate is an index-only scan on the small cost column (ARCHITECTURE.md §11).
create index if not exists idx_agent_sessions_usage_cost
  on agent_sessions(usage_cost);

-- Pipeline monitor: the summarization/diary item lists resolve each item's latest
-- background session with a correlated probe on trigger_event_id
-- ('summarize:<job>' / 'diary:<summary>', newest first). Without this index every
-- probe is a full agent_sessions scan — one per listed row (ARCHITECTURE.md §11).
create index if not exists idx_agent_sessions_trigger_event
  on agent_sessions(trigger_event_id, created_at desc);

-- Blob side-table: holds only the heavyweight frozen context snapshot and the
-- appended transcript, keyed by session_id (1:1 with agent_sessions). Written
-- lazily (null until the session saves each payload). Cascades on delete.
-- Keeping the blobs out of agent_sessions ensures every query that does not
-- need them avoids traversing overflow-page chains for those columns.
create table if not exists agent_session_payloads (
  session_id text primary key references agent_sessions(id) on delete cascade,
  context_snapshot_json text,
  transcript_json text
);

${AGENT_SESSIONS_FTS_SCHEMA}
${SESSION_INTERJECTIONS_SCHEMA}

-- Auxiliary tool-use usage ledger (spec AUXILIARY-USAGE-TRACKING §8.2): one row
-- per billable raw-fetch tool call (today image_generate). Attributed to the
-- ambient session but a SEPARATE accounting lane — never folded into
-- agent_sessions.usage_* (§4). All usage/cost fields nullable ("unknown", not 0).
-- DDL shared with the v20→v21 migration via TOOL_INVOCATIONS_SCHEMA.
${TOOL_INVOCATIONS_SCHEMA}
-- Unified usage ledger (spec USAGE-COST-LIMITS §3): one row per billable event
-- across all consumer classes, the source of truth for cross-cutting usage
-- queries. Mirrors tool_invocations (one-to-one) and adds per-request agent-loop
-- rows + caption + embedding. DDL shared with the v24-to-v25 migration step.
${USAGE_EVENTS_SCHEMA}
${RETRIEVAL_SCHEMA}
${CHAT_SEARCH_SCHEMA}
${SUMMARY_SEARCH_SCHEMA}
${REACTIONS_SCHEMA}
${BACKFETCH_JOBS_SCHEMA}
${USER_IDENTITIES_SCHEMA}
${DM_OPTOUTS_SCHEMA}
${DM_PEERS_SCHEMA}
${WORKSPACE_SEED_LEDGER_SCHEMA}
${PIPELINE_COUNTS_SCHEMA}
${TIMELINE_COUNTS_SCHEMA}
-- Session records (spec SESSION-RECORDS §3.4): one row per completed work-gated
-- session, written by the record turn. The primary key is agent_sessions.id. A
-- resume overwrites the row (created_at is replaced). Indexed by session_id only:
-- all lookups start from a known agent_session_id.
create table if not exists session_records (
  session_id   text primary key,  -- references agent_sessions.id
  timeline_key text not null,
  agent        text,              -- owning agent name; null in single-agent mode
  text         text not null,
  token_count  integer not null,
  builds_on    text not null default '[]',  -- JSON array of session ids injected
  model_id     text,              -- model that served the record turn
  created_at   integer not null   -- epoch ms; replaced on a later resume generation
);
-- Generation is independent of whether any later request selects the record.
create table if not exists session_record_generation (
  session_id text primary key,
  status text not null check(status in ('writing', 'written', 'skipped', 'failed')),
  reason text,
  updated_at integer not null
);
-- Decision-model evaluation log (spec SESSION-RECORDS §8): one row per evaluation
-- request. Enables inspecting what the model was given and what it decided.
create table if not exists decision_evaluations (
  id                   integer primary key autoincrement,
  ts                   integer not null,
  decision_group       text not null,
  point                text not null,          -- 'routing' | 'records' | 'checks'
  agent                text,
  timeline_key         text,
  agent_session_id     text,
  trigger_event_id     text,
  candidate_session_id text,                   -- records point only
  source               text not null,          -- 'model' | 'heuristic' | 'pattern'
  reason               text,                   -- fallback reason
  verdict_json         text,
  answers_json         text,                   -- with probabilities/confidences
  state_json           text,                   -- state sent (capped 64 KiB, marker when cut)
  questions_json       text,                   -- questions sent (capped 16 KiB)
  served_model         text,
  served_version       text,
  latency_ms           integer,
  input_tokens         integer,
  cost_usd             real,
  -- Anchor + consequence of a check verdict (spec REFUSAL-HANDLING §9; added v25):
  -- checkpoint (send|ending|artifact|rollout), the live-transcript branch, the judged
  -- tool call or ending attempt, and what the verdict did (sent|sent_unjudged|revise|
  -- overridden|redo|observed|withheld). Pattern hits are rows with source 'pattern'.
  checkpoint           text,
  branch_no            integer,
  tool_call_id         text,
  attempt_no           integer,
  consequence          text
);
create index if not exists idx_decision_evaluations_session
  on decision_evaluations(agent_session_id, ts);
create index if not exists idx_decision_evaluations_ts
  on decision_evaluations(ts);
${REFUSAL_HANDLING_SCHEMA}
${MODEL_BEHAVIOUR_SCHEMA}
${SESSION_AUDITS_SCHEMA}
${EXA_RESEARCH_SCHEMA}
${MEMORY_RETRIEVAL_SCHEMA}
${AVATARS_SCHEMA}`;

// SCHEMA above defines the complete current shape with idempotent
// `create … if not exists` DDL, so a fresh database is built directly at the
// final shape and stamped straight to LATEST. To evolve the schema, edit SCHEMA
// in place (it stays idempotent) and, only if a column/table rename or a data
// transform on existing rows is needed that `create if not exists` cannot
// express, bump LATEST_SCHEMA_VERSION and add an ordered step to MIGRATIONS.
export const LATEST_SCHEMA_VERSION = 36;

/**
 * v1 → v2 (data-only, no DDL): one-off cleanup of duplicated bot self-messages.
 * Before `appendIfMissing` deduped by `(provider, external_id, timeline_key)` and
 * `send_message` merged into an echo-created row (`ingestAssistantSend`), a
 * bot-sent message could be stored twice — once under its
 * `assistant:{session}:{eventId}:{chunk}` canonical id (the send tool's append)
 * and once under `matrix:{account}:{eventId}` (the sync-echo race, or the gap
 * backfetch re-keying self-sent history). The duplicate shares the original's
 * timestamp but has a later received_at, so it sorts outside a summarization
 * job's declared cursor range while the timestamp-cutoff level-1 render still
 * includes it — tripping the declared-vs-rendered input-integrity assertion.
 *
 * Keep the `assistant:` row (it carries the session attribution), remap every
 * reference to the `matrix:` duplicate onto it, and delete the duplicate:
 * - `summary_events` lineage: drop the dup's row when the summary already lists
 *   the assistant sibling (both rows were rendered), else remap.
 * - `summaries.latest_event_id` / `summarization_jobs.input_{start,end}_id` /
 *   `timeline_compaction_state` cursors: remap to the assistant sibling (it
 *   sorts immediately below the dup — same timestamp, earlier received_at — so
 *   every cursor stays semantically in place).
 * - The dup's enrichment artifacts (`media_assets`/`link_previews`/
 *   `reply_contexts`) are deleted with it; the assistant row has its own.
 * - `chat_index` cleans itself via the ON DELETE CASCADE + its FTS triggers.
 */
function cleanupAssistantEchoDuplicates(db: Database.Database): void {
  db.exec(`
    create temp table dup_pairs as
      select m.id as dup_id, min(a.id) as keep_id
      from timeline_events m
      join timeline_events a
        on a.provider = m.provider
       and a.external_id = m.external_id
       and a.timeline_key = m.timeline_key
       and a.id like 'assistant:%'
      where m.id like 'matrix:%'
        and m.external_id is not null
        and m.role = 'assistant'
      group by m.id;
  `);
  remapDuplicateEventLineage(db, "dup_pairs");
  db.exec(`
    delete from media_assets where event_id in (select dup_id from dup_pairs);
    delete from link_previews where event_id in (select dup_id from dup_pairs);
    delete from reply_contexts where event_id in (select dup_id from dup_pairs);

    delete from timeline_events where id in (select dup_id from dup_pairs);

    drop table dup_pairs;
  `);
}

/**
 * The shared reference remap of the duplicate-row cleanups (v1→v2, v34→v35).
 * `pairs` names a temp table of `(dup_id, keep_id)`: each duplicate timeline row
 * and the twin that survives it. Moves every summary-side reference onto the
 * twin: `summary_events` lineage (the dup's row dropped when the summary already
 * lists the twin, else remapped), `summaries.latest_event_id`,
 * `summarization_jobs.input_{start,end}_id` and the `timeline_compaction_state`
 * cursors. The twin sorts next to the dup (same message, same timeline), so every
 * cursor stays semantically in place. The tables it touches all exist at v1.
 */
function remapDuplicateEventLineage(db: Database.Database, pairs: string): void {
  db.exec(`
    delete from summary_events
    where exists (
      select 1 from ${pairs} dp
      where dp.dup_id = summary_events.event_id
        and exists (
          select 1 from summary_events se2
          where se2.summary_id = summary_events.summary_id
            and se2.event_id = dp.keep_id
        )
    );
    update summary_events
    set event_id = (select dp.keep_id from ${pairs} dp where dp.dup_id = summary_events.event_id)
    where event_id in (select dup_id from ${pairs});

    update summaries
    set latest_event_id = (select dp.keep_id from ${pairs} dp where dp.dup_id = summaries.latest_event_id)
    where latest_event_id in (select dup_id from ${pairs});

    update summarization_jobs
    set input_start_id = (select dp.keep_id from ${pairs} dp where dp.dup_id = summarization_jobs.input_start_id)
    where input_start_id in (select dup_id from ${pairs});
    update summarization_jobs
    set input_end_id = (select dp.keep_id from ${pairs} dp where dp.dup_id = summarization_jobs.input_end_id)
    where input_end_id in (select dup_id from ${pairs});

    update timeline_compaction_state
    set compact_start_event_id = (select dp.keep_id from ${pairs} dp where dp.dup_id = timeline_compaction_state.compact_start_event_id)
    where compact_start_event_id in (select dup_id from ${pairs});
    update timeline_compaction_state
    set rich_start_event_id = (select dp.keep_id from ${pairs} dp where dp.dup_id = timeline_compaction_state.rich_start_event_id)
    where rich_start_event_id in (select dup_id from ${pairs});
    update timeline_compaction_state
    set context_floor_event_id = (select dp.keep_id from ${pairs} dp where dp.dup_id = timeline_compaction_state.context_floor_event_id)
    where context_floor_event_id in (select dup_id from ${pairs});
  `);
}

// Minimal HTML-entity decode for blockquote text recovered from a stored
// htmlBody (the native renderer escapes only these plus numeric references).
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

// Render a blockquote's inner HTML to trimmed plain-text lines (tags stripped
// after <br>/block-close breaks, entities decoded last so escaped text never
// reads as markup). Leading/trailing blank lines are dropped.
function blockquoteHtmlToText(inner: string): string[] {
  const text = decodeHtmlEntities(
    inner
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li|ul|ol|blockquote|pre|h[1-6]|table|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  );
  const lines = text.split("\n").map((line) => line.trim());
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * v2 → v3 (data-only, no DDL): repair reply bodies over-stripped by the native
 * reply-fallback stripper. Until the matching native fix, `strip_reply_fallback`
 * treated ANY leading `>`-prefixed lines of a reply body as the legacy rich-reply
 * fallback. Clients that omit the (deprecated since Matrix 1.3) fallback — Cinny,
 * Element X — send replies whose body is just the user's text; when that text
 * itself started with a markdown quote (`> …` / `>…` greentext), the quote lines
 * were deleted at ingest, and a whole-quote reply persisted as an empty body.
 *
 * The formatted body kept the content: after `<mx-reply>` stripping it begins
 * with the user's own `<blockquote>`. Rebuild the plain body from it:
 *  - candidates: replies (`event_json.replyTo` set) whose stored `htmlBody`
 *    starts with `<blockquote`;
 *  - skip rows whose body still contains the blockquote's first line — those
 *    came from fallback-sending clients and were stripped correctly;
 *  - repaired body = the blockquote text as `> `-prefixed lines, a blank line,
 *    then the surviving remainder (if any); both the `body` column and
 *    `event_json.body` are rewritten.
 *
 * Follow-on stores: `chat_index` needs no touch-up — the startup `reconcileAll`
 * sweep re-projects every event and the changed `content_sig` marks repaired
 * rows dirty. `reply_contexts` rows quoting a repaired event get the repaired
 * text where the stored context body exactly equals the damaged body (the
 * whole-quote case fell back to a formatted-body render at enrichment time and
 * is left as-is). Summaries generated from damaged renders are LLM output and
 * are not recomputed. Rows whose quote nests another blockquote are skipped
 * rather than risk a wrong rebuild.
 */
function repairReplyFallbackOverstrip(db: Database.Database): void {
  const candidates = db
    .prepare(
      `select id, external_id, body, event_json from timeline_events
       where json_extract(event_json, '$.replyTo') is not null
         and json_extract(event_json, '$.htmlBody') like '<blockquote%'`,
    )
    .all() as Array<{
    id: string;
    external_id: string | null;
    body: string;
    event_json: string;
  }>;
  if (candidates.length === 0) return;

  const updateEvent = db.prepare(
    "update timeline_events set body = ?, event_json = ?, updated_at = ? where id = ?",
  );
  const updateReplyContext = db.prepare(
    "update reply_contexts set body = ? where reply_external_id = ? and body = ?",
  );
  // Fold to lowercase alphanumeric words for the already-carries-the-quote
  // check: plain body and formatted body render the same source through
  // different markdown/HTML paths (`**bold**` vs `bold`, stray punctuation
  // differences), so only the word content is comparable.
  const scrub = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();

  for (const row of candidates) {
    let eventJson: Record<string, unknown>;
    try {
      eventJson = JSON.parse(row.event_json) as Record<string, unknown>;
    } catch {
      continue;
    }
    const htmlBody = typeof eventJson.htmlBody === "string" ? eventJson.htmlBody : "";
    // Attribute values may contain a literal `>` (Cinny emits
    // `<blockquote data-md=">">`), so the open tag can't end at the first `>`
    // — skip over quoted attribute strings when finding it.
    const match = /^<blockquote\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/blockquote>/i.exec(
      htmlBody,
    );
    if (!match || match[1].toLowerCase().includes("<blockquote")) continue;
    const quoteLines = blockquoteHtmlToText(match[1]);
    if (quoteLines.length === 0) continue;
    const remainder = row.body.trim();
    if (remainder !== "") {
      // Non-empty body: repair only when it verifiably lost the quote. A
      // word-free quote (pure punctuation) can't be checked — leave it alone
      // rather than risk prepending a duplicate.
      const quoteKey = scrub(quoteLines[0]);
      if (quoteKey === "" || scrub(row.body).includes(quoteKey)) continue;
    }

    const quote = quoteLines.map((line) => (line === "" ? ">" : `> ${line}`)).join("\n");
    const repaired = remainder === "" ? quote : `${quote}\n\n${remainder}`;
    eventJson.body = repaired;
    updateEvent.run(repaired, JSON.stringify(eventJson), Date.now(), row.id);
    if (row.external_id) updateReplyContext.run(repaired, row.external_id, row.body);
  }
}

/**
 * v3→v4 (spec MULTI-SHARED-POOL §6): create the overflow-membership child table
 * that lets one event belong to 2+ distinct shared pools. Purely ADDITIVE — a new
 * empty table + index, no back-fill. Existing `budget_partition` scalar rows stay
 * the authoritative store for their pool (the reseed UNIONs scalar + child), so a
 * pool's pre-v4 history is found unchanged by the scalar half; nothing to migrate.
 * `if not exists` makes it idempotent and harmless if SCHEMA (which also carries the
 * DDL) already ran. Runs BEFORE SCHEMA in `open()`, so it must create its own table.
 */
function addUsageEventPartitions(db: Database.Database): void {
  db.exec(
    `create table if not exists usage_event_partitions (
       event_id           text not null,
       partition_key      text not null,
       ts                 integer not null,
       cost_usd           real not null,
       requested_model_id text,
       room_id            text,
       space_id           text,
       primary key (event_id, partition_key)
     ) without rowid;
     create index if not exists idx_uep_partition_ts on usage_event_partitions(partition_key, ts);`,
  );
}

/**
 * v4→v5 (purely additive DDL): create `user_identities` and
 * `user_identity_aliases` for the §6.5 identity-mutation machinery. No data
 * backfill of any kind — the tables start empty on existing databases and
 * populate as new events arrive. `if not exists` makes the step idempotent and
 * harmless if SCHEMA (which also carries the DDL) already ran.
 *
 * Migration note §11.2: this migration reasons about NO provider-shaped data,
 * so no provider predicate is needed. The tables are purely additive and start
 * empty; all future writes carry an explicit `provider` column value from the
 * calling code.
 */
function addUserIdentityTables(db: Database.Database): void {
  db.exec(USER_IDENTITIES_SCHEMA);
}

/**
 * v5→v6 (purely additive DDL): add `server_id` and `server_name` columns to
 * `room_metadata` so Discord channel→guild mappings can be stored at ingest
 * time (spec §6.6, §6.4). Both columns are nullable; existing Matrix rows keep
 * null values and are unaffected. `if not exists` / `ALTER TABLE ADD COLUMN`
 * is idempotent on SQLite — a re-run on an already-migrated DB is harmless.
 *
 * SQLite's ALTER TABLE ADD COLUMN does not support `if not exists`, but since
 * this migration runs exactly once (version gate prevents double-execution), that
 * is fine. The SCHEMA's `create table if not exists room_metadata` already carries
 * the new columns, so fresh databases never reach this step.
 */
function addRoomMetadataServerColumns(db: Database.Database): void {
  // Use PRAGMA table_info to guard against double-add when a test simulates
  // an older user_version on a database that was physically created at v6+.
  // SQLite does not support `ADD COLUMN IF NOT EXISTS`, so we check manually.
  const cols = (db.pragma("table_info(room_metadata)") as Array<{ name: string }>)
    .map((r) => r.name);
  if (!cols.includes("server_id")) {
    db.exec("alter table room_metadata add column server_id text");
  }
  if (!cols.includes("server_name")) {
    db.exec("alter table room_metadata add column server_name text");
  }
}

/**
 * v6→v7 (spec MULTI-AGENT-SUPPORT §7.1): add `agent` column to `memory_chunks`
 * and change the uniqueness constraint from `UNIQUE(id)` to `UNIQUE(agent, id)`,
 * allowing two agents to index the same chunk-id (identical seeded files) as two
 * distinct rows, one per owner. Existing rows get `agent = NULL` (legacy /
 * not-yet-stamped); the reconciliation indexer stamps them on the first agents-mode
 * walk (stamp-in-place — no re-chunk, no re-embed, rowids preserved so the vector
 * index stays valid). SQLite cannot drop an inline UNIQUE constraint, so this
 * requires a full table rebuild: create new table, copy data with explicit rowids,
 * drop the old table, rename, rebuild the FTS index, and recreate triggers.
 */
function addMemoryChunksAgentColumn(db: Database.Database): void {
  db.exec(`
    create table memory_chunks_new (
      rowid          integer primary key autoincrement,
      agent          text,
      id             text not null,
      path           text not null,
      ordinal        integer not null,
      source         text not null default 'memory',
      start_line     integer not null,
      end_line       integer not null,
      room           text,
      entry_ts       integer not null,
      text           text not null,
      token_count    integer not null,
      content_hash   text not null,
      model_id       text,
      embed_status   text not null default 'pending'
                       check(embed_status in ('pending','processing','done','failed','skip')),
      embed_attempts integer not null default 0,
      indexed_at     integer not null,
      unique(agent, id)
    );
    insert into memory_chunks_new(
      rowid, agent, id, path, ordinal, source, start_line, end_line, room, entry_ts,
      text, token_count, content_hash, model_id, embed_status, embed_attempts, indexed_at
    )
    select rowid, null, id, path, ordinal, source, start_line, end_line, room, entry_ts,
           text, token_count, content_hash, model_id, embed_status, embed_attempts, indexed_at
    from memory_chunks;
    drop trigger if exists memory_chunks_ai;
    drop trigger if exists memory_chunks_ad;
    drop trigger if exists memory_chunks_au;
    drop table memory_chunks;
    alter table memory_chunks_new rename to memory_chunks;
    create index if not exists idx_chunks_embed on memory_chunks(embed_status)
      where embed_status in ('pending','processing');
    create index if not exists idx_chunks_path on memory_chunks(path);
    create index if not exists idx_chunks_agent on memory_chunks(agent);
    insert into memory_chunks_fts(memory_chunks_fts) values('rebuild');
    create trigger memory_chunks_ai after insert on memory_chunks begin
      insert into memory_chunks_fts(rowid, text, room) values (new.rowid, new.text, new.room);
    end;
    create trigger memory_chunks_ad after delete on memory_chunks begin
      insert into memory_chunks_fts(memory_chunks_fts, rowid, text, room)
        values ('delete', old.rowid, old.text, old.room);
    end;
    create trigger memory_chunks_au after update on memory_chunks
      when new.text is not old.text or new.room is not old.room
    begin
      insert into memory_chunks_fts(memory_chunks_fts, rowid, text, room)
        values ('delete', old.rowid, old.text, old.room);
      insert into memory_chunks_fts(rowid, text, room) values (new.rowid, new.text, new.room);
    end;
  `);
}

/**
 * v7→v8 (spec MULTI-AGENT-SUPPORT §9, Phase 5b): add `sender_is_bot` and
 * `sender_is_webhook` columns to `timeline_events`. Both columns are nullable
 * INTEGER; NULL means "not a Discord event" (Matrix rows, legacy rows). Fresh
 * Discord rows written after this migration carry 0 or 1; rows written before
 * remain NULL (they predate bot-flag extraction and are treated as "unknown",
 * which is safe — unknown senders count as "not a third-party bot" for the
 * chain counter, so the window is never inadvertently extended by legacy rows).
 */
function addSenderBotColumns(db: Database.Database): void {
  const cols = (db.pragma("table_info(timeline_events)") as Array<{ name: string }>)
    .map((r) => r.name);
  if (!cols.includes("sender_is_bot")) {
    db.exec("alter table timeline_events add column sender_is_bot integer");
  }
  if (!cols.includes("sender_is_webhook")) {
    db.exec("alter table timeline_events add column sender_is_webhook integer");
  }
}

/**
 * v8→v9 (spec MULTI-AGENT-SUPPORT §10b, Phase 5c): add `mirrored_from` column
 * to `summaries` and its bookkeeping index.
 *
 * The target index is UNIQUE on (timeline_key, mirrored_from) WHERE mirrored_from
 * IS NOT NULL — this prevents duplicate mirror inserts racing between
 * onDonorComplete and sweep().
 *
 * Migration must handle a database where this migration was run from earlier
 * uncommitted code that created a plain (non-unique) index.  Steps:
 *
 *   1. Add column if absent (NULL for all pre-existing native rows).
 *   2. Deduplicate any existing mirror rows (same timeline_key + mirrored_from),
 *      keeping the row with the lowest SQLite rowid (earliest insert) — a dev DB
 *      that ran the earlier plain-index version may already have duplicates.
 *   3. Drop the plain index if it exists (so we can recreate it as UNIQUE).
 *   4. Create the UNIQUE partial index.
 */
function addSummaryMirroredFrom(db: Database.Database): void {
  const cols = (db.pragma("table_info(summaries)") as Array<{ name: string }>)
    .map((r) => r.name);
  if (!cols.includes("mirrored_from")) {
    db.exec("alter table summaries add column mirrored_from text");
  }
  // Dedupe: for each (timeline_key, mirrored_from) group keep the earliest rowid.
  db.exec(`
    delete from summaries
    where mirrored_from is not null
      and rowid not in (
        select min(rowid)
        from summaries
        where mirrored_from is not null
        group by timeline_key, mirrored_from
      )
  `);
  // Drop the plain index if it exists (created by earlier uncommitted code or a
  // previous run of this migration that did not make it UNIQUE).
  db.exec(`drop index if exists idx_summaries_mirrored_from`);
  // Create the UNIQUE partial index.
  db.exec(`
    create unique index idx_summaries_mirrored_from
      on summaries(timeline_key, mirrored_from)
      where mirrored_from is not null
  `);
}

/**
 * v9 → v10: add `content_hash TEXT` to `media_assets`.
 *
 * Nullable; NULL only on pre-Phase-5d rows. The enrichment write path always
 * sets it on new rows, store enabled or not — the hash is computed for
 * filename generation anyway (spec MULTI-AGENT-SUPPORT §11.5 / §13 Phase 5d).
 * Enables dedup lookups and adoption-sweep verification without re-hashing.
 *
 * SQLite does not support `ADD COLUMN IF NOT EXISTS` before 3.45; idempotency
 * is handled via the `PRAGMA table_info` guard (same pattern as v5→v6 and
 * v7→v8 migrations).
 */
function addMediaAssetsContentHash(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(media_assets)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "content_hash")) {
    db.exec("ALTER TABLE media_assets ADD COLUMN content_hash TEXT");
  }
}

/**
 * v10 → v11: split heavyweight blob columns out of agent_sessions.
 *
 * `context_snapshot_json` and `transcript_json` were stored inline in
 * agent_sessions, causing every query that reads ANY later column (metadata,
 * usage, timestamps) to traverse SQLite overflow-page chains for those blobs
 * (~950 MB + ~90 MB on large deployments). Console list/search queries ran
 * 1.5-2.3 s each and were polled every 5-8 s, saturating the event loop.
 *
 * Fix: move the blobs to agent_session_payloads (session_id PK + FK, cascades
 * on delete) so all scan/filter/sort paths never read them. Add three indexes:
 *   - idx_agent_sessions_recent: expression index on
 *     coalesce(completed_at, updated_at) DESC for getUsageRecentSessions LIMIT
 *     walk and getUserLabels ORDER BY.
 *   - idx_agent_sessions_sender_recent: partial index on
 *     (trigger_sender_id, coalesce(completed_at, updated_at) DESC) WHERE
 *     trigger_sender_display_name IS NOT NULL for the getUserLabels fallback.
 *
 * The three timeline queries (getAgentSessionsByTimeline,
 * searchAgentSessionsByTimeline, getAgentSessionTimelineFacets) are also fixed
 * in this version by replacing OR+LIKE with UNION ALL index-range probes.
 *
 * Migration runtime: one INSERT..SELECT (copies blobs), then two DROP COLUMN
 * statements. SQLite 3.35.0+ required for DROP COLUMN (runtime is 3.53.1).
 * On a production-scale table with ~6,500 rows and ~1 GB of blob data the
 * INSERT..SELECT reads every blob page once; expect 10-60 s depending on I/O.
 * The three new indexes are built in the same transaction.
 */
function splitSessionPayloads(db: Database.Database): void {
  // Check first: if agent_sessions was already created without the blob columns
  // (a fresh v11 DB), skip the copy/drop steps entirely — they would fail with
  // "no such column" on the SELECT, and there is nothing to migrate.
  const sessionCols = (db.pragma("table_info(agent_sessions)") as Array<{ name: string }>)
    .map((r) => r.name);
  const hasSnapshotCol = sessionCols.includes("context_snapshot_json");
  const hasTranscriptCol = sessionCols.includes("transcript_json");

  // 1. Create the side table (idempotent — `if not exists`; it is also in SCHEMA
  //    for fresh DBs, so it may already exist when this step runs on an
  //    existing-then-downgraded test database).
  db.exec(`
    create table if not exists agent_session_payloads (
      session_id text primary key references agent_sessions(id) on delete cascade,
      context_snapshot_json text,
      transcript_json text
    )
  `);

  // 2. Copy blobs from agent_sessions to the side table; only run when the
  //    source columns actually exist (they are absent on fresh v11 DBs).
  if (hasSnapshotCol || hasTranscriptCol) {
    db.exec(`
      insert or ignore into agent_session_payloads
        (session_id, context_snapshot_json, transcript_json)
      select id, context_snapshot_json, transcript_json
        from agent_sessions
       where context_snapshot_json is not null
          or transcript_json is not null
    `);

    // 3. Drop the two blob columns. SQLite 3.35.0+ required; production runtime
    //    is 3.53.1. Each DROP COLUMN is O(schema rewrite), not a table copy.
    if (hasSnapshotCol) {
      db.exec("alter table agent_sessions drop column context_snapshot_json");
    }
    if (hasTranscriptCol) {
      db.exec("alter table agent_sessions drop column transcript_json");
    }
  }

  // 4. Add the new indexes (idempotent via `if not exists`).
  db.exec(`
    create index if not exists idx_agent_sessions_recent
      on agent_sessions(coalesce(completed_at, updated_at) desc);

    create index if not exists idx_agent_sessions_sender_recent
      on agent_sessions(trigger_sender_id, coalesce(completed_at, updated_at) desc)
      where trigger_sender_display_name is not null;
  `);
}

/**
 * v11 → v12: add `absorbed_parent_id TEXT` to `summarization_jobs`.
 *
 * Nullable; NULL on all pre-existing rows (they are ordinary condense/summarize
 * jobs). Set by the eager-condensation path (spec SUMMARY-LAYER-BUDGET §4) to
 * track which existing parent P an absorption job replaces, so that on job
 * completion the landing transaction can atomically mark P and the absorbed run
 * members as superseded. Pure additive DDL; uses PRAGMA table_info idempotency
 * guard (same pattern as v5→v6, v7→v8, v9→v10 migrations).
 */
function addAbsorbedParentIdColumn(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(summarization_jobs)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "absorbed_parent_id")) {
    db.exec("ALTER TABLE summarization_jobs ADD COLUMN absorbed_parent_id TEXT");
  }
}

/**
 * v12 → v13 (spec CHANNEL-VISIBILITY §6.1, ARCHITECTURE.md §9h): widen the
 * `summaries.diary_status` CHECK constraint to include the new `'excluded'`
 * terminal status, which the diary gate sets for channels whose resolved
 * visibility mode is not "shared".
 *
 * SQLite cannot ALTER a CHECK constraint in place, so this requires a full
 * table rebuild — the same pattern as the v6→v7 `memory_chunks` rebuild:
 *   1. CREATE TABLE summaries_new with the widened CHECK.
 *   2. INSERT…SELECT preserving explicit rowids (external-content `summaries_fts`
 *      addresses by rowid — mismatched rowids would corrupt the FTS index).
 *   3. DROP the old table and RENAME the new one.
 *   4. Recreate the `summaries_ai`/`summaries_ad` triggers and all indexes.
 *   5. Rebuild the FTS index (`INSERT INTO summaries_fts … VALUES('rebuild')`).
 */
function widenDiaryStatusConstraint(db: Database.Database): void {
  // SQLite with foreign_keys=ON cascade-deletes child rows on DROP TABLE of the
  // parent (confirmed empirically). `summary_events` and `summary_parents` both
  // reference `summaries(id) ON DELETE CASCADE`, so we must save their contents
  // to temp tables, clear them before the drop (safe — deleting from children
  // never triggers parent cascade), then restore after the rename.
  db.exec(`
    create temp table _summary_events_bak as select * from summary_events;
    create temp table _summary_parents_bak as select * from summary_parents;
    delete from summary_events;
    delete from summary_parents;

    create table summaries_new (
      id text primary key,
      timeline_key text not null,
      level integer not null,
      content text not null,
      earliest_timestamp integer not null,
      latest_timestamp integer not null,
      latest_event_id text not null,
      event_count integer not null,
      token_count integer not null,
      model_id text,
      status text not null default 'complete'
        check(status in ('complete', 'truncated', 'superseded')),
      backfill_job_id text,
      generated_at integer not null,
      created_at integer not null,
      diary_status text
        check(diary_status in ('pending', 'processing', 'done', 'skipped', 'failed', 'excluded')),
      diary_attempts integer not null default 0,
      mirrored_from text
    );

    insert into summaries_new(
      rowid, id, timeline_key, level, content, earliest_timestamp, latest_timestamp,
      latest_event_id, event_count, token_count, model_id, status, backfill_job_id,
      generated_at, created_at, diary_status, diary_attempts, mirrored_from
    )
    select
      rowid, id, timeline_key, level, content, earliest_timestamp, latest_timestamp,
      latest_event_id, event_count, token_count, model_id, status, backfill_job_id,
      generated_at, created_at, diary_status, diary_attempts, mirrored_from
    from summaries;

    drop trigger if exists summaries_ai;
    drop trigger if exists summaries_ad;
    drop table summaries;
    alter table summaries_new rename to summaries;

    -- Restore FK child tables (now safe — summaries IDs are fully in place).
    insert into summary_events(summary_id, event_id, ordinal)
      select summary_id, event_id, ordinal from _summary_events_bak;
    insert into summary_parents(summary_id, parent_id, ordinal)
      select summary_id, parent_id, ordinal from _summary_parents_bak;
    drop table _summary_events_bak;
    drop table _summary_parents_bak;

    create index if not exists idx_summaries_timeline
      on summaries(timeline_key, latest_timestamp);
    create unique index if not exists idx_summaries_mirrored_from
      on summaries(timeline_key, mirrored_from)
      where mirrored_from is not null;
    create index if not exists idx_summaries_level
      on summaries(timeline_key, level, earliest_timestamp);
    create index if not exists idx_summaries_diary
      on summaries(diary_status, latest_timestamp)
      where diary_status in ('pending', 'processing');
    create index if not exists idx_summaries_diary_list
      on summaries(latest_timestamp, id)
      where diary_status is not null;
    create index if not exists idx_summaries_diary_status_updated
      on summaries(diary_status, latest_timestamp, id)
      where diary_status is not null;

    create trigger summaries_ai after insert on summaries begin
      insert into summaries_fts(rowid, content) values (new.rowid, new.content);
    end;
    create trigger summaries_ad after delete on summaries begin
      insert into summaries_fts(summaries_fts, rowid, content) values ('delete', old.rowid, old.content);
    end;

    insert into summaries_fts(summaries_fts) values('rebuild');
  `);
}

/**
 * v13→v14: add `input_child_ids TEXT` to `summarization_jobs` (§9b
 * post-deployment fix). Purely additive DDL; uses PRAGMA table_info idempotency
 * guard (same pattern as v5→v6, v7→v8, v9→v10, v11→v12 migrations).
 *
 * After adding the column, DELETE any non-complete row that has
 * `absorbed_parent_id` set and `input_child_ids` null — these are the live
 * poisoned eager jobs from the pre-fix deployment that used span-based input
 * re-derivation and could expand to 600+ summaries. Deletion (not a terminal
 * 'failed' status) is deliberate: every summarization job must eventually
 * complete, failed level-2+ rows block the evaluator's chunk-skip guard from
 * re-condensing the range, and the pipeline monitor treats lingering failed
 * rows as actionable. The next reconcile re-evaluates the timeline from
 * scratch and enqueues a fresh job that carries the explicit child id list
 * and passes the span-integrity guard.
 */
function addInputChildIdsColumn(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(summarization_jobs)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "input_child_ids")) {
    db.exec("ALTER TABLE summarization_jobs ADD COLUMN input_child_ids TEXT");
  }
  // Delete poisoned legacy eager rows outright (see doc comment above). The
  // deletion is logged by the migration runner's structured event; the run
  // members remain uncondensed and re-eligible, and the next reconcile
  // enqueues a fresh job with an explicit child list.
  db.exec(`
    delete from summarization_jobs
    where absorbed_parent_id is not null
      and input_child_ids is null
      and status != 'complete'
  `);
}

/**
 * v14→v15: cleanup for deployments that ran the original v13→v14, which marked
 * poisoned eager rows status='failed' instead of deleting them. Failed rows
 * must not linger (jobs either complete or are removed), so delete any row the
 * old migration cancelled. No-op on databases migrated by the current v13→v14.
 */
function deleteCancelledPoisonedJobs(db: Database.Database): void {
  db.exec(`
    delete from summarization_jobs
    where absorbed_parent_id is not null
      and input_child_ids is null
      and status = 'failed'
  `);
}

/**
 * v15→v16: backfill same-level supersessions that were missed because the
 * worker pool omitted `absorbedParentId` from its `insertSummaryWithLineage`
 * calls (both success and truncation paths). The supersession block inside
 * that function never fired, leaving the old parent P and the absorbed run
 * members still status='complete' even after the replacement P' was written.
 *
 * For every completed absorb job whose result summary is present and
 * complete/truncated, retroactively supersede P and the run members
 * (input_child_ids − P's original children from summary_parents). Idempotent:
 * already-superseded rows are unaffected by the status filter.
 */
function supersedeOrphanedAbsorbedParents(db: Database.Database): void {
  const jobs = db
    .prepare(
      `select j.absorbed_parent_id as parentId, j.input_child_ids as childIdsJson
       from summarization_jobs j
       join summaries rs on rs.id = j.result_summary_id
         and rs.status in ('complete', 'truncated')
       where j.status = 'complete'
         and j.absorbed_parent_id is not null
         and j.input_child_ids is not null
         and j.result_summary_id is not null`,
    )
    .all() as Array<{ parentId: string; childIdsJson: string }>;

  for (const { parentId, childIdsJson } of jobs) {
    let allChildIds: unknown;
    try {
      allChildIds = JSON.parse(childIdsJson);
    } catch {
      continue;
    }
    if (!Array.isArray(allChildIds)) continue;

    const originalChildren = new Set<string>(
      (
        db
          .prepare(`select parent_id from summary_parents where summary_id = ?`)
          .all(parentId) as Array<{ parent_id: string }>
      ).map((r) => r.parent_id),
    );
    const runMembers = (allChildIds as string[]).filter((id) => !originalChildren.has(id));

    db.prepare(
      `update summaries set status = 'superseded' where id = ? and status in ('complete', 'truncated')`,
    ).run(parentId);

    if (runMembers.length > 0) {
      const placeholders = runMembers.map(() => "?").join(", ");
      db.prepare(
        `update summaries set status = 'superseded' where id in (${placeholders}) and status in ('complete', 'truncated')`,
      ).run(...runMembers);
    }
  }
}

/** v16→v17: create dm_optouts table (spec CROSS-CHANNEL-MESSAGING §7). Purely additive DDL. */
function addDmOptoutsTable(db: Database.Database): void {
  db.exec(DM_OPTOUTS_SCHEMA);
}

/** v17→v18: create dm_peers table (spec CROSS-CHANNEL-MESSAGING §6.1). Purely additive DDL. */
function addDmPeersTable(db: Database.Database): void {
  db.exec(DM_PEERS_SCHEMA);
}

/** v18→v19: create workspace_seed_ledger table (spec WORKSPACE-TEMPLATE-RECONCILIATION §6). Purely additive DDL. */
function addWorkspaceSeedLedger(db: Database.Database): void {
  db.exec(WORKSPACE_SEED_LEDGER_SCHEMA);
}

/**
 * v19→v20: one-off repair of reply quotes stored before by-id lookups became
 * edit-aware. Reply-context enrichment used to take the quoted body from the
 * provider's by-id fetch, which returns the original event (a Matrix edit is a
 * separate event), so a reply to an already-edited message stored its pre-edit
 * text; and an edit arriving after a reply never touched the stored quote.
 *
 * For every `reply_contexts` row whose target has an applied edit
 * (`last_edit_timestamp` set), the body becomes the target's stored post-edit
 * body, choosing the target exactly as `Storage.getEditedBody` does: same
 * provider, in the quoting event's room or one of its threads (never another
 * account's room), an exact room-key row over a thread row. Body-less stubs are
 * left alone, matching the live refresh in `applyEditToTarget`.
 */
function repairStaleEditedQuotes(db: Database.Database): void {
  const candidates = db
    .prepare(
      `select rc.event_id as eventId, rc.body as quoteBody,
              e.timeline_key as quoteKey, t.timeline_key as targetKey, t.body as targetBody
       from reply_contexts rc
       join timeline_events e on e.id = rc.event_id
       join timeline_events t
         on t.provider = e.provider and t.external_id = rc.reply_external_id
       where t.last_edit_timestamp is not null
         and rc.body is not null`,
    )
    .all() as Array<{
    eventId: string;
    quoteBody: string;
    quoteKey: string;
    targetKey: string;
    targetBody: string;
  }>;
  if (candidates.length === 0) return;

  const roomKeyOf = (key: string): string | undefined => {
    const parsed = parseTimelineKey(key);
    return parsed ? buildTimelineKey({ ...parsed, threadId: undefined }) : undefined;
  };
  const chosen = new Map<string, { quoteBody: string; targetKey: string; targetBody: string; exact: boolean }>();
  for (const candidate of candidates) {
    const roomKey = roomKeyOf(candidate.quoteKey);
    if (!roomKey || roomKeyOf(candidate.targetKey) !== roomKey) continue;
    const exact = candidate.targetKey === roomKey;
    const previous = chosen.get(candidate.eventId);
    if (
      !previous ||
      (exact && !previous.exact) ||
      (exact === previous.exact && candidate.targetKey < previous.targetKey)
    ) {
      chosen.set(candidate.eventId, { ...candidate, exact });
    }
  }

  const update = db.prepare("update reply_contexts set body = ? where event_id = ?");
  for (const [eventId, target] of chosen) {
    if (target.quoteBody !== target.targetBody) update.run(target.targetBody, eventId);
  }
}

/**
 * v20→v21: add `timeline_key` to `usage_event_partitions` and back-fill it from the
 * parent `usage_events` row. A shared pool on an agent- or account-scoped
 * `[[user_limits]]` rule re-seeds with a `timeline_key LIKE` filter, which the
 * union's child half could not apply: the column was missing, so startup failed
 * with `no such column: timeline_key`. Every child row is written in the same
 * transaction as its parent, so the back-fill finds every parent. PRAGMA
 * table_info guard keeps the step idempotent.
 */
function addUsageEventPartitionsTimelineKey(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(usage_event_partitions)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "timeline_key")) {
    db.exec("ALTER TABLE usage_event_partitions ADD COLUMN timeline_key TEXT");
  }
  db.exec(
    `update usage_event_partitions
        set timeline_key = (select u.timeline_key from usage_events u where u.id = usage_event_partitions.event_id)
      where timeline_key is null`,
  );
}

/**
 * v21→v22: add `agent_sessions.initial_preloads` (decision-model routing,
 * ARCHITECTURE.md §8h) — the skills/tools a routed session started with, so a
 * resume recomputes the same loaded tool set. Nullable, no back-fill: every
 * existing session was unrouted. PRAGMA table_info guard keeps it idempotent.
 */
/**
 * v22→v23: add `usage_events.model_prompt` + `model_prompt_hash` (model prompts,
 * ARCHITECTURE.md §8 "Model prompts"). Nullable, no back-fill: no earlier request
 * carried a model prompt. PRAGMA table_info guard keeps it idempotent.
 */
function addUsageEventModelPrompt(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(usage_events)").all() as Array<{ name: string }>;
  // No table yet: SCHEMA (which runs after the migrations) creates it at the latest shape.
  if (cols.length === 0) return;
  if (!cols.some((c) => c.name === "model_prompt")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN model_prompt TEXT");
  }
  if (!cols.some((c) => c.name === "model_prompt_hash")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN model_prompt_hash TEXT");
  }
}

function addAgentSessionInitialPreloads(db: Database.Database): void {
  const cols = db.prepare("PRAGMA table_info(agent_sessions)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "initial_preloads")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN initial_preloads TEXT");
  }
}

/**
 * v23→v24: create `session_records` and `decision_evaluations` tables
 * (spec SESSION-RECORDS §3.4 and §8). Purely additive DDL; fresh DBs get
 * both tables from SCHEMA directly.
 */
function addSessionRecordsTables(db: Database.Database): void {
  db.exec(`
    create table if not exists session_records (
      session_id   text primary key,
      timeline_key text not null,
      agent        text,
      text         text not null,
      token_count  integer not null,
      builds_on    text not null default '[]',
      model_id     text,
      created_at   integer not null
    );
    create table if not exists decision_evaluations (
      id                   integer primary key autoincrement,
      ts                   integer not null,
      decision_group       text not null,
      point                text not null,
      agent                text,
      timeline_key         text,
      agent_session_id     text,
      trigger_event_id     text,
      candidate_session_id text,
      source               text not null,
      reason               text,
      verdict_json         text,
      answers_json         text,
      state_json           text,
      questions_json       text,
      served_model         text,
      served_version       text,
      latency_ms           integer,
      input_tokens         integer,
      cost_usd             real
    );
    create index if not exists idx_decision_evaluations_session
      on decision_evaluations(agent_session_id, ts);
    create index if not exists idx_decision_evaluations_ts
      on decision_evaluations(ts);
  `);
}

/**
 * v24→v25: refusal handling (spec REFUSAL-HANDLING §9, §10.1). Creates
 * `refusal_events`, `contract_attempts` and `agent_session_branches` (shared DDL
 * with SCHEMA), and adds the send-contract and refusal-pin columns to
 * `agent_sessions`, the verdict anchor + consequence columns to
 * `decision_evaluations`, and `system_prompt_hash` to `usage_events`. Nullable
 * columns, no back-fill. PRAGMA table_info guards keep it idempotent; a table
 * that does not exist yet is left to SCHEMA (which runs after the migrations).
 */
function addRefusalHandlingTables(db: Database.Database): void {
  db.exec(REFUSAL_HANDLING_SCHEMA);
  const addColumns = (table: string, columns: Array<[string, string]>): void => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (cols.length === 0) return;
    for (const [name, type] of columns) {
      if (!cols.some((c) => c.name === name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  };
  addColumns("agent_sessions", [
    ["contract_outcome", "TEXT"],
    ["contract_nudges", "INTEGER"],
    ["contract_version", "INTEGER"],
    ["refusal_pin", "TEXT"],
  ]);
  addColumns("decision_evaluations", [
    ["checkpoint", "TEXT"],
    ["branch_no", "INTEGER"],
    ["tool_call_id", "TEXT"],
    ["attempt_no", "INTEGER"],
    ["consequence", "TEXT"],
  ]);
  addColumns("usage_events", [["system_prompt_hash", "TEXT"]]);
}

/**
 * v25→v26: model behaviour statistics (spec REFUSAL-HANDLING §12.3, §12.4):
 * `behaviour_snapshots`, `behaviour_changes`, the hourly rollup tables and their
 * dirty-hour queue, plus the session-time and session-message indexes and the
 * dirty-marking triggers on the raw tables (shared DDL with SCHEMA, see
 * src/storage/model-behaviour-schema.ts). Every hour with history is marked dirty so
 * the rollup service fills the tables in the background. Idempotent; a raw table a
 * very old database lacks is left to SCHEMA, which runs after the migrations.
 */
function addModelBehaviourTables(db: Database.Database): void {
  db.exec(MODEL_BEHAVIOUR_TABLES_SCHEMA);
  const exists = (table: string) =>
    (db.prepare(`select count(*) as n from sqlite_master where type = 'table' and name = ?`).get(table) as { n: number }).n > 0;
  for (const ddl of MODEL_BEHAVIOUR_RAW_TABLE_DDL) {
    if (exists(ddl.table)) db.exec(ddl.sql);
  }
  if (["agent_sessions", "usage_events", "refusal_events"].every(exists)) db.exec(MARK_ALL_MODEL_BEHAVIOUR_HOURS_DIRTY);
}

/**
 * v26→v27: the offline audit worker's `session_audits` table (spec
 * REFUSAL-HANDLING §7.6, §10.2; DECISION-MODEL §5.8) and its dirty-hour triggers
 * (shared DDL with SCHEMA, src/storage/session-audits-schema.ts). Idempotent; on a
 * very old database without `agent_sessions` it is left to SCHEMA, which runs
 * after the migrations.
 */
function addSessionAuditsTable(db: Database.Database): void {
  const exists = (table: string) =>
    (db.prepare(`select count(*) as n from sqlite_master where type = 'table' and name = ?`).get(table) as { n: number }).n > 0;
  if (!exists("agent_sessions") || !exists("model_behaviour_dirty_hours")) return;
  db.exec(SESSION_AUDITS_SCHEMA);
}

// v29→v30 (ARCHITECTURE.md §8 "Late input"): agent_sessions.redo_count and
// usage_events.estimated, agent_session_branches.cause_event_id. Idempotent: a column already present is left alone.
function addLateInputColumns(db: Database.Database): void {
  const has = (table: string, column: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
  const exists = (table: string) =>
    (db.prepare(`select count(*) as n from sqlite_master where type = 'table' and name = ?`).get(table) as { n: number }).n > 0;
  if (exists("agent_sessions") && !has("agent_sessions", "redo_count")) {
    db.exec("ALTER TABLE agent_sessions ADD COLUMN redo_count integer not null default 0");
  }
  if (exists("usage_events") && !has("usage_events", "estimated")) {
    db.exec("ALTER TABLE usage_events ADD COLUMN estimated integer");
  }
  if (exists("agent_session_branches") && !has("agent_session_branches", "cause_event_id")) {
    db.exec("ALTER TABLE agent_session_branches ADD COLUMN cause_event_id text");
  }
}

/**
 * The rows the old deletion path wiped (ARCHITECTURE.md §6 "Message edits"): a
 * deletion used to go through the edit path as an empty replacement, leaving
 * the row with an empty body, no attachments and `last_edit_timestamp` set to
 * the deletion's time. A human's message (a webhook's and another bot's
 * excluded: an embed-only message such a sender edits looks the same) or the
 * agent's own (its sends always have a body, and `edit_message` refuses empty
 * text). The SQL condition, shared by the v31 and v32 steps.
 */
const WIPED_ROW_CONDITION = `body = ''
       and last_edit_timestamp is not null
       and coalesce(json_array_length(json_extract(event_json, '$.attachments')), 0) = 0`;
const HUMAN_OR_OWN_CONDITION = `(role = 'assistant'
            or (role = 'user' and coalesce(sender_is_bot, 0) = 0 and coalesce(sender_is_webhook, 0) = 0))`;

function hasTimelineEvents(db: Database.Database): boolean {
  return (db.prepare(`select count(*) as n from sqlite_master where type = 'table' and name = 'timeline_events'`).get() as { n: number }).n > 0;
}

/** Mark every wiped row (`WIPED_ROW_CONDITION`) of a human or the agent: `deleted.at` = that time, deleter unknown. */
function markWipedRows(db: Database.Database): void {
  db.prepare(
    `update timeline_events
     set event_json = json_set(event_json, '$.deleted', json_object('at', last_edit_timestamp))
     where ${WIPED_ROW_CONDITION}
       and ${HUMAN_OR_OWN_CONDITION}
       and json_extract(event_json, '$.deleted') is null`,
  ).run();
}

/**
 * v30→v31 (data-only, ARCHITECTURE.md §6 "Message edits"): messages wiped by the
 * old deletion path get the deletion marker, so the recent tiers show the
 * deletion placeholder instead of an empty message. Nothing else on the row
 * changes. Idempotent: a row already marked is left alone.
 */
function markWipedDeletions(db: Database.Database): void {
  if (!hasTimelineEvents(db)) return;
  markWipedRows(db);
}

/**
 * v31→v32 (data-only): repairs what the first v31 step did. It also marked
 * another bot's or a webhook's edited embed-only message (an empty body, no
 * attachments, edited), which was never deleted: those markers are removed,
 * and only markers that step could have made (no deleter, `at` equal to the
 * row's `last_edit_timestamp`, a wiped row), never one a live deletion set. It
 * skipped the agent's own messages, wiped when someone deleted them: those are
 * marked now. Idempotent.
 */
function repairWipedDeletionMarkers(db: Database.Database): void {
  if (!hasTimelineEvents(db)) return;
  db.prepare(
    `update timeline_events
     set event_json = json_remove(event_json, '$.deleted')
     where role = 'user'
       and (coalesce(sender_is_bot, 0) = 1 or coalesce(sender_is_webhook, 0) = 1)
       and ${WIPED_ROW_CONDITION}
       and json_type(event_json, '$.deleted') = 'object'
       and json_type(event_json, '$.deleted.by') is null
       and json_extract(event_json, '$.deleted.at') = last_edit_timestamp`,
  ).run();
  markWipedRows(db);
}

/**
 * v32→v33 (data-only): another agent of this deployment is another bot to this
 * agent, so v31/v32 left this agent's copy of a sibling agent's wiped message
 * unmarked (a bot's empty edited message can be an edited embed-only one). The
 * sibling's own copy of the same message (`role = 'assistant'`, the same
 * `(provider, external_id)`) carries a deletion marker when it was wiped (v32
 * marks it), and an agent's sends always have a body: that marker tells a
 * deletion apart. Such a wiped bot row (not a webhook's) gets the marker
 * (`deleted.at` = its own `last_edit_timestamp`, deleter unknown). Idempotent.
 */
function markSiblingWipedDeletions(db: Database.Database): void {
  if (!hasTimelineEvents(db)) return;
  db.prepare(
    `update timeline_events
     set event_json = json_set(event_json, '$.deleted', json_object('at', last_edit_timestamp))
     where role = 'user'
       and coalesce(sender_is_bot, 0) = 1 and coalesce(sender_is_webhook, 0) = 0
       and external_id is not null
       and ${WIPED_ROW_CONDITION}
       and json_extract(event_json, '$.deleted') is null
       and exists (
         select 1 from timeline_events own
          where own.provider = timeline_events.provider
            and own.external_id = timeline_events.external_id
            and own.role = 'assistant'
            and json_type(own.event_json, '$.deleted') = 'object'
       )`,
  ).run();
}

/**
 * v33→v34 (ARCHITECTURE.md §9d "Judged retrieval", §9c "Memory filters"): the
 * memory-retrieval tables (participant tags from provenance, judged-filter
 * verdicts and hits, late-interaction token vectors, per-index failures, the
 * per-build retrieval rows) and the sender display-name history index on
 * `timeline_events`. Pure additions; every statement is idempotent. The
 * participant-tag backfill is not a migration: the indexer tags every block
 * that has no provenance row yet, so existing blocks are tagged once, in the
 * background, after startup.
 */
function addMemoryRetrievalTables(db: Database.Database): void {
  db.exec(MEMORY_RETRIEVAL_TABLES_SCHEMA);
  const exists = (db.prepare(`select count(*) as n from sqlite_master where type = 'table' and name = 'timeline_events'`).get() as { n: number }).n > 0;
  if (exists) db.exec(MEMORY_RETRIEVAL_TIMELINE_INDEX);
}

/** What {@link cleanupIrcSelfEchoDuplicates} changed, logged by the runner. */
type IrcSelfEchoCleanupReport = {
  deleted: number;
  converted: number;
  artifactsMoved: number;
};

/**
 * v34→v35 (data-only, spec MEDIA-HOSTING §8.2): the IRC normalizer used to store
 * the echo of the agent's own message as `role = 'user'` (with `sender.isSelf`),
 * so the echo missed the assistant echo merge and every message the agent sent
 * on IRC was stored twice: the send row and a self "user" twin with the same
 * `(provider, external_id, timeline_key)`. The later lines of a multi-line send
 * have their own external ids and no send row, so they exist only as self
 * "user" rows. IRC rows only; IRC rows always carry an external id.
 *
 * - A self "user" row with an assistant twin is deleted after every reference
 *   to it moves to the twin: the summary-side references
 *   ({@link remapDuplicateEventLineage}), `agent_sessions.trigger_event_id`,
 *   `decision_evaluations.trigger_event_id`, `agent_session_branches.cause_event_id`,
 *   `session_interjections.event_id`, `session_audits.event_id` (dropped when the
 *   twin already has that audit), `timeline_events.trigger_group_id` (rows grouped
 *   under the dup, and the dup's own group when the twin has none) and the
 *   `backfetch_jobs` event cursors. Its enrichment artifacts move to the twin when
 *   the twin has none of that kind (media and link previews together, the reply
 *   context alone) and are deleted otherwise; `chat_index` and `chat_mentions`
 *   go with the row (FK cascade and the `chat_index_ad` trigger).
 * - A self "user" row with no twin is converted in place: `role = 'assistant'` in
 *   the column and in `event_json`, everything else (`sender.isSelf`, no session
 *   attribution) as an echo-only assistant row is stored today. `chat_index`
 *   re-projects it in the startup sweep (`role` is in its content signature).
 *
 * Idempotent: a second run finds no self "user" IRC rows.
 */
function cleanupIrcSelfEchoDuplicates(db: Database.Database): IrcSelfEchoCleanupReport | undefined {
  if (!hasTimelineEvents(db)) return undefined;
  const tableExists = (table: string) =>
    (db.prepare(`select count(*) as n from sqlite_master where type = 'table' and name = ?`).get(table) as { n: number }).n > 0;
  const selfUser = (alias: string) => `${alias}.provider = 'irc'
        and ${alias}.external_id is not null
        and ${alias}.role = 'user'
        and json_extract(${alias}.event_json, '$.sender.isSelf') = 1`;
  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;

  db.exec(`
    drop table if exists temp.irc_echo_pairs;
    create temp table irc_echo_pairs (dup_id text primary key, keep_id text not null);
    insert into irc_echo_pairs (dup_id, keep_id)
      select u.id, min(a.id)
      from timeline_events u
      join timeline_events a
        on a.provider = u.provider
       and a.external_id = u.external_id
       and a.timeline_key = u.timeline_key
       and a.role = 'assistant'
      where ${selfUser("u")}
      group by u.id;
  `);
  const deleted = count(`select count(*) as n from irc_echo_pairs`);
  let artifactsMoved = 0;

  if (deleted > 0) {
    remapDuplicateEventLineage(db, "irc_echo_pairs");
    const remap = (table: string, column: string) => {
      if (!tableExists(table)) return;
      db.exec(`
        update ${table}
        set ${column} = (select dp.keep_id from irc_echo_pairs dp where dp.dup_id = ${table}.${column})
        where ${column} in (select dup_id from irc_echo_pairs);
      `);
    };
    remap("agent_sessions", "trigger_event_id");
    remap("decision_evaluations", "trigger_event_id");
    remap("agent_session_branches", "cause_event_id");
    remap("session_interjections", "event_id");
    remap("backfetch_jobs", "floor_event_id");
    remap("backfetch_jobs", "oldest_reached_event_id");
    if (tableExists("session_audits")) {
      // Unique per (session, audit, event): the twin's own audit wins.
      db.exec(`
        update or ignore session_audits
        set event_id = (select dp.keep_id from irc_echo_pairs dp where dp.dup_id = session_audits.event_id)
        where event_id in (select dup_id from irc_echo_pairs);
        delete from session_audits where event_id in (select dup_id from irc_echo_pairs);
      `);
    }
    // Trigger groups name their trigger event's id.
    db.exec(`
      update timeline_events
      set trigger_group_id = (select dp.keep_id from irc_echo_pairs dp where dp.dup_id = timeline_events.trigger_group_id)
      where trigger_group_id in (select dup_id from irc_echo_pairs);
      update timeline_events
      set trigger_group_id = (
        select d.trigger_group_id from irc_echo_pairs dp join timeline_events d on d.id = dp.dup_id
        where dp.keep_id = timeline_events.id and d.trigger_group_id is not null
        order by dp.dup_id limit 1
      )
      where trigger_group_id is null
        and id in (
          select dp.keep_id from irc_echo_pairs dp join timeline_events d on d.id = dp.dup_id
          where d.trigger_group_id is not null
        );
    `);

    // Enrichment artifacts: the twin's own win; a twin without any takes the dup's.
    const before = count(
      `select (select count(*) from media_assets where event_id in (select dup_id from irc_echo_pairs))
            + (select count(*) from link_previews where event_id in (select dup_id from irc_echo_pairs))
            + (select count(*) from reply_contexts where event_id in (select dup_id from irc_echo_pairs)) as n`,
    );
    db.exec(`
      drop table if exists temp.irc_echo_media_moves;
      create temp table irc_echo_media_moves as
        select dp.dup_id, dp.keep_id from irc_echo_pairs dp
        where not exists (select 1 from media_assets ma where ma.event_id = dp.keep_id)
          and not exists (select 1 from link_previews lp where lp.event_id = dp.keep_id);
      update link_previews
      set event_id = (select m.keep_id from irc_echo_media_moves m where m.dup_id = link_previews.event_id)
      where event_id in (select dup_id from irc_echo_media_moves);
      update media_assets
      set event_id = (select m.keep_id from irc_echo_media_moves m where m.dup_id = media_assets.event_id)
      where event_id in (select dup_id from irc_echo_media_moves);
      drop table irc_echo_media_moves;
      update or ignore reply_contexts
      set event_id = (select dp.keep_id from irc_echo_pairs dp where dp.dup_id = reply_contexts.event_id)
      where event_id in (select dup_id from irc_echo_pairs);
    `);
    const left = count(
      `select (select count(*) from media_assets where event_id in (select dup_id from irc_echo_pairs))
            + (select count(*) from link_previews where event_id in (select dup_id from irc_echo_pairs))
            + (select count(*) from reply_contexts where event_id in (select dup_id from irc_echo_pairs)) as n`,
    );
    artifactsMoved = before - left;
    db.exec(`
      delete from media_assets where event_id in (select dup_id from irc_echo_pairs);
      delete from link_previews where event_id in (select dup_id from irc_echo_pairs);
      delete from reply_contexts where event_id in (select dup_id from irc_echo_pairs);
    `);
    if (tableExists("chat_mentions")) {
      db.exec(`delete from chat_mentions where event_id in (select dup_id from irc_echo_pairs);`);
    }
    db.exec(`delete from timeline_events where id in (select dup_id from irc_echo_pairs);`);
  }
  db.exec(`drop table irc_echo_pairs;`);

  const converted = db
    .prepare(
      `update timeline_events
       set role = 'assistant',
           event_json = json_replace(event_json, '$.role', 'assistant'),
           updated_at = ?
       where ${selfUser("timeline_events")}`,
    )
    .run(Date.now()).changes;

  return { deleted, converted, artifactsMoved };
}

// Ordered migration steps, indexed so the step at index `i` migrates a database
// at `user_version = i` up to `user_version = i + 1`. Index 0 (v0→v1) is
// deliberately absent: a v0 stamp only ever belongs to a fresh DB, which SCHEMA
// builds directly at the latest shape (runMigrations then just stamps LATEST).
// A step may return a report of counts; the runner logs it after the commit.
const MIGRATIONS: Array<((db: Database.Database) => Record<string, number> | void) | undefined> = [
  undefined,
  cleanupAssistantEchoDuplicates,
  repairReplyFallbackOverstrip,
  addUsageEventPartitions,
  addUserIdentityTables,
  addRoomMetadataServerColumns,
  addMemoryChunksAgentColumn,
  addSenderBotColumns,
  addSummaryMirroredFrom,
  addMediaAssetsContentHash,
  splitSessionPayloads,
  addAbsorbedParentIdColumn,
  widenDiaryStatusConstraint,
  addInputChildIdsColumn,
  deleteCancelledPoisonedJobs,          // v14→v15
  supersedeOrphanedAbsorbedParents,     // v15→v16
  addDmOptoutsTable,                    // v16→v17
  addDmPeersTable,                      // v17→v18
  addWorkspaceSeedLedger,               // v18→v19
  repairStaleEditedQuotes,              // v19→v20
  addUsageEventPartitionsTimelineKey,   // v20→v21
  addAgentSessionInitialPreloads,       // v21→v22
  addUsageEventModelPrompt,             // v22→v23
  addSessionRecordsTables,              // v23→v24
  addRefusalHandlingTables,             // v24→v25
  addModelBehaviourTables,              // v25→v26
  addSessionAuditsTable,                // v26→v27
  (db) => {
    const columns = db.prepare("PRAGMA table_info(tool_invocations)").all() as Array<{ name: string }>;
    if (columns.length && !columns.some((column) => column.name === "metadata_json")) db.exec("ALTER TABLE tool_invocations ADD COLUMN metadata_json TEXT");
  },                                   // v27→v28 paid service provenance
  (db) => { db.exec(EXA_RESEARCH_SCHEMA); }, // v28→v29 durable Exa research
  addLateInputColumns,                  // v29→v30 late input
  markWipedDeletions,                   // v30→v31 deletion markers on wiped rows
  repairWipedDeletionMarkers,           // v31→v32 bot/webhook false markers out, own rows in
  markSiblingWipedDeletions,            // v32→v33 sibling agents' wiped messages marked
  // ── Memory retrieval (judged retrieval, filters, late interaction) ────────────
  addMemoryRetrievalTables,             // v33→v34 memory retrieval tables
  cleanupIrcSelfEchoDuplicates,         // v34→v35 IRC self-echo twins out, orphans to assistant
  (db) => { db.exec(AVATARS_SCHEMA); }, // v35→v36 avatar caption cache (avatar_images, user_avatars)
];

// PRAGMA user_version-based migration runner. Runs inside open()'s write
// callback (single-writer queue).
//   - Fresh DB (`isFresh`): SCHEMA has already built every table/index at the
//     latest shape (which includes every data fix by construction), so
//     runMigrations only STAMPS user_version to LATEST.
//   - Existing DB below LATEST: apply MIGRATIONS[current..<LATEST] in order,
//     then stamp LATEST. open() runs this before SCHEMA so any legacy-shape
//     ALTERs land before SCHEMA's latest-shape DDL.
//   - Existing DB already at LATEST: idempotent no-op.
//   - Existing DB ABOVE LATEST: throw — refuse to open forward-versioned data.
//     This is what guards a database stamped by a newer build until it is
//     explicitly re-stamped.
//
// `create table/index if not exists` in SCHEMA makes re-running open() on an
// up-to-date database harmless.
/**
 * {@link Storage.dmTimelineKeysForPeer} over a database handle (also the
 * duplicate check's calibration replay, `src/audit/duplicate-calibration.ts`).
 */
export function dmTimelineKeysForPeerIn(
  db: Database.Database,
  provider: string,
  accountId: string,
  userId: string,
): string[] {
  const prefix = `${provider}:${accountId}:dm:`;
  const keys = new Set<string>();
  const peers = db
    .prepare(`select dm_channel_id from dm_peers where provider = ? and account_id = ? and peer_user_id = ?`)
    .all(provider, accountId, userId) as Array<{ dm_channel_id: string }>;
  for (const row of peers) keys.add(buildTimelineKey({ provider, accountId, kind: "dm", channelId: row.dm_channel_id }));
  const posted = db
    .prepare(
      `select distinct timeline_key from timeline_events
        where sender_id = ? and instr(timeline_key, ':dm:') > 0 and substr(timeline_key, 1, ?) = ?`,
    )
    .all(userId, prefix.length, prefix) as Array<{ timeline_key: string }>;
  for (const row of posted) keys.add(row.timeline_key);
  // Newest by the DM's last stored message (either side); one with none is oldest.
  const lastIn = db.prepare(`select max(timestamp) as last from timeline_events where timeline_key = ?`);
  return [...keys]
    .map((key) => ({ key, last: (lastIn.get(key) as { last: number | null } | undefined)?.last ?? 0 }))
    .sort((a, b) => b.last - a.last || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((entry) => entry.key);
}

function runMigrations(db: Database.Database, isFresh: boolean, logger?: Logger): void {
  const current = Number((db.pragma("user_version", { simple: true }) as number) ?? 0);

  if (current > LATEST_SCHEMA_VERSION) {
    throw new Error(
      `Database schema version ${current} is newer than this build supports (${LATEST_SCHEMA_VERSION}). ` +
        `Refusing to open to avoid corrupting forward-versioned data.`,
    );
  }
  if (current === LATEST_SCHEMA_VERSION) {
    // Already at the latest version. Idempotent no-op.
    return;
  }

  // A fresh DB reports user_version = 0 but its tables were just built at the
  // latest shape by SCHEMA — there is no legacy column to add, so skip the steps
  // and only stamp the version.
  if (isFresh) {
    db.pragma(`user_version = ${LATEST_SCHEMA_VERSION}`);
    return;
  }

  // Existing DB below LATEST: apply each ordered step from `current` up to LATEST
  // in one transaction. A step at index i migrates a v(i) DB up to v(i+1).
  const reports: Array<{ from: number; to: number; report: Record<string, number> }> = [];
  db.transaction(() => {
    for (let version = current; version < LATEST_SCHEMA_VERSION; version++) {
      const step = MIGRATIONS[version];
      const report = step ? step(db) : undefined;
      if (report) reports.push({ from: version, to: version + 1, report });
    }
    // PRAGMA does not accept bound parameters; LATEST_SCHEMA_VERSION is a
    // compile-time integer constant, so interpolation here is safe.
    db.pragma(`user_version = ${LATEST_SCHEMA_VERSION}`);
  })();
  for (const { from, to, report } of reports) {
    logger?.info("storage_migration_step", { from, to, ...report });
  }
  logger?.info("storage_schema_migrated", { from: current, to: LATEST_SCHEMA_VERSION });
}

/**
 * A lookup for the `agent_session_id` of the stored bot message `externalId`
 * in the room of `timelineKey` (threads included; an exact room-key row wins,
 * scoped like `Storage.getEditedBody`). Undefined for human messages and for
 * bot messages not sent from a session. One prepared statement per lookup
 * function, so batch callers create it once.
 */
function botSessionIdLookup(
  db: Database.Database,
): (timelineKey: string, externalId: string) => string | undefined {
  const stmt = db.prepare(
    `select agent_session_id from timeline_events
     where provider = @provider and external_id = @externalId
       and agent_session_id is not null
       and (timeline_key = @roomKey
            or timeline_key like @threadPrefix escape '\\')
     order by case when timeline_key = @roomKey then 0 else 1 end
     limit 1`,
  );
  return (timelineKey, externalId) => {
    const parsed = parseTimelineKey(timelineKey);
    if (!parsed) return undefined;
    const roomKey = buildTimelineKey({ ...parsed, threadId: undefined });
    const row = stmt.get({
      provider: parsed.provider,
      externalId,
      roomKey,
      threadPrefix: threadKeyLikePattern(roomKey),
    }) as { agent_session_id: string } | undefined;
    return row?.agent_session_id;
  };
}
