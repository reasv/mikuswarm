# Memory filters: canonical block identity, threshold-free verdicts, pre-judged new entries

**Status**: PROPOSAL (2026-10-22). Not implemented. Target ARCHITECTURE.md home once built: §9c "Memory filters" (evaluation, verdict cache, configuration) and §9d (auto-retrieval's filter calls).

## 1. Summary

Judged memory filters (ARCHITECTURE.md §9c) decide lazily, on the read path: a block without a fresh cached verdict is judged when a surface is about to show it, one decision request per block, all of a call's blocks in parallel. That keeps old entries free until they are read and makes a filter edit cheap (no backfill), and both properties stay. Four changes remove the waste and the read-path bursts around them:

1. **Canonical block identity.** Verdicts are keyed by a hash of the block's trimmed text, so the same entry has one identity on every surface and across whitespace-only changes to its file.
2. **The threshold leaves the verdict key.** A verdict stores the probability; whether it hides is decided at read time against the current threshold, so a threshold edit re-judges nothing.
3. **New entries are pre-judged at index time.** When the indexer stores chunks of a recent diary entry, a background worker judges that entry's pending filters, one block per request, at low concurrency. Older entries keep today's lazy judging, so a filter edit still needs no backfill.
4. **Read-path judging is capped.** The lazy fallback stays for whatever has no fresh verdict, with a bounded number of requests in flight per call.

## 2. How it works today

- **Surfaces** (`FilterSurface`): `auto_retrieval` (the judged retrieval build, §9d), `recency_layer` (the recent diary days rendered into context), `diary_writer` (the diary job's continuity window), `search_memory` and `recall_memory` (the memory tools).
- **Blocks.** Auto-retrieval passes its retrieval chunks (`filterBlockOf`, the chunk's `content_hash`). The recency layer and the diary writer pass each day file through `splitFileBlocks`, one block per diary header, hashed as the raw slice (`sha256(segment)`). The chunker (`chunkMemoryFile`) hashes the same raw slice, except for oversized blocks, which it sub-splits into token windows.
- **Cache.** `memory_filter_verdicts (agent, content_hash, filter_key, filter_hash, probability, hidden, model, served_version, evaluated_at)`. A verdict is fresh when its `filter_hash` equals the filter's current hash, which covers the description, examples, **threshold**, keywords/patterns (the pre-gate) and the time range.
- **Judging.** `MemoryFilterService.enforce` classifies the blocks, then sends one `memoryFilterPoint` request per block with pending judged filters, all in parallel, bounded by the point's timeout. Concurrent identical requests share one flight. An unanswered block follows `[retrieval.filters].pending`. When the filters are judged by the memory point's own chain, auto-retrieval asks them inside its relevance requests instead of separately.
- The recency layer and the diary writer pass no decision group, so each block's request is its own decision group.

## 3. Measurements (one production deployment, three agents, 14 days to 2026-10-22)

Filter-only requests by surface:

| surface | model requests | distinct block hashes | distinct current index entries | hashes absent from the index |
|---|---|---|---|---|
| auto_retrieval | 1,624 | 1,564 | 1,535 | 18 |
| recency_layer | 776 | 784 | 322 | 209 |
| diary_writer | 182 | 181 | 106 | 74 |
| search_memory | 61 | 65 | 13 | 52 |
| **all** | **2,643** | | **1,881** | |

- Auto-retrieval's volume is lazy judging of older entries as they surface. That is the design working, and this proposal leaves it alone.
- The recency layer spent 776 requests on 322 current entries. Of its 784 hashes, 575 are current entries modulo trailing whitespace, mapping to only 322 entries: the same entry was re-judged as the whitespace around it changed while its day file was being written. Another 209 hashes match no current entry under any whitespace variant (text that later changed, or a file not yet indexed); §11 asks to trace these.
- Requests repeating an already-judged hash: 153, mostly verdicts made stale by a filter edit. A threshold-only edit is enough to re-judge every block.
- Entries judged on more than one surface: 89 of 1,881.
- **New entries are judged anyway.** Of the chunks indexed in the window, the share with a cached verdict (modulo trailing whitespace) was 98% for the busiest agent, 87% for the second, and 1 of 3 for an agent with three entries. Every session renders the newest diary days, so nearly every new entry is judged within a day of being written. Pre-judging new entries therefore adds almost no requests.
- **Cost is small.** Filter-only requests were 3.5% of the deployment's decision spend (all decision points together cost about $1.2 a week). What this proposal addresses is read-path latency, bursts and re-judging.
- **The burst.** After a threshold edit made every verdict stale, the first context build after a quiet period sent 23 single-block requests at once. Twelve hit the head model's 2 s attempt slot on cold connections, three consecutive timeouts marked the head model unhealthy, and every decision point fell back to the next chain member until a health probe succeeded.
- **Batching was measured and rejected.** Judging 240 real blocks 8 or 24 per request (one question per block, each told to judge only its entry) was fast (p50 0.39 s and 0.55 s) but agreed with single-block verdicts on only 96% and 95% of blocks, almost all in one direction: hides rose from 17 to 22 and 24. The likeliest cause is cross-talk between entries. Single-block requests stay.

## 4. Design

### 4.1 Canonical block identity

- The filter service computes a block's verdict key itself: `sha256` of the block text with leading and trailing whitespace removed. It ignores the caller's `contentHash` for the cache (the caller's hash stays the key of the returned state map, so callers do not change).
- Every surface therefore shares one cache entry per entry text. A whitespace-only change to the surrounding file no longer invalidates a verdict.
- Oversized blocks: the recency layer and the diary writer see the whole block, while auto-retrieval sees the chunker's sub-chunks. They remain different units with separate verdicts, as today (rare: a diary block over `max_chunk_tokens`).
- `memory_filter_hits` keeps recording the block's citation and its canonical key.

### 4.2 Threshold out of the verdict key

- `filter_hash` drops `threshold`; it still covers the description, examples, pre-gate (keywords, patterns) and time range, which change what is asked.
- A cached verdict hides when `probability >= threshold` with the filter's current threshold, decided at read time. The stored `hidden` column is no longer read for this (kept for history; written as the decision at evaluation time).
- A verdict without a probability (none exist for judged filters today; defensive) counts as not fresh.

### 4.3 Pre-judging new entries at index time

- **Trigger.** `MemoryIndexer.reconcileFileInner` already learns from `reconcileMemoryChunks` how many chunks were inserted, and calls `onChunksInserted`. It additionally passes the inserted chunks' paths, so a pre-judge worker can wake.
- **Unit.** The worker re-reads each touched day file and splits it with `splitFileBlocks`, the same unit the recency layer and the diary writer judge, keyed canonically (§4.1). Auto-retrieval's chunk of the same entry has the same canonical key unless the block is oversized.
- **Scope: new entries only.** A block is pre-judged when its entry time (the header's end timestamp, else the file day) is within `[retrieval.filters].prejudge_days` of now and it has a pending judged filter (in time scope, past its pre-gate, no fresh verdict). Older blocks are never pre-judged. Nothing walks the corpus, at startup or after a filter edit: an edit re-judges only the new entries the worker meets afterwards, and everything else stays lazy.
- **Requests.** One block per request through `memoryFilterPoint`, exactly as the read path asks today; priority `background`; at most `prejudge_concurrency` in flight per agent; the point's chain (`[retrieval.filters].model` when set). Verdicts go through `storeVerdicts`, so the read path finds them.
- **Failure.** A failed or timed-out request leaves the block pending; the read path judges it lazily if it surfaces first, else the next index event of that file retries it. No retry loop of its own.
- **Restarts.** The worker keeps no queue: at startup it runs once over the files whose day falls within `prejudge_days`, which judges only blocks still pending.
- **Billing and attribution.** Decision usage class, attributed to the agent with no session or payee, so it counts toward the decision `[[limits]]` caps but not a user's. Rows carry the surface `prejudge` and land in no session view.
- **Off cases.** No judged filters, the memory point disabled for the agent, or `prejudge_days = 0`: the worker does nothing.

### 4.4 Lazy fallback (unchanged in behaviour)

Every surface still runs `enforce`, which uses cached verdicts and judges the rest on the spot. Correctness never depends on the pre-judge having run: today's still-growing day file, a failed pre-judge, an entry older than the window, or a filter edited after the entry was written all fall back to the read path exactly as today.

### 4.5 Read-path burst cap

- `enforce` sends at most `[retrieval.filters].max_parallel` filter-only requests at a time per call; the rest wait for a slot, still within the call's deadline. Blocks still waiting at the deadline follow `pending`.
- The recency layer and the diary writer pass the context build's decision group when one exists, so their rows group with the build.
- Out of scope: a burst of simultaneous timeouts counts as one health strike per request (a separate, general scheduler issue).

## 5. Configuration

`[retrieval.filters]` gains three plain settings (the parser currently accepts only `pending` and `model` as plain keys):

| key | default | meaning |
|---|---|---|
| `prejudge_days` | `2` | Pre-judge entries whose entry time is within this many days; `0` turns pre-judging off. The default matches the recency layer's default `[diary].recency_file_count` of two day files. |
| `prejudge_concurrency` | `2` | Pre-judge requests in flight per agent. |
| `max_parallel` | `4` | Read-path filter-only requests in flight per `enforce` call. |

No other setting changes. A filter's `threshold` remains a filter setting; only its role in the verdict key changes.

## 6. Data

- No migration. Existing verdict rows are keyed by raw hashes and carry the old `filter_hash` (which included the threshold), so after the upgrade they are simply never matched; each block is re-judged once, lazily or by the pre-judge worker, the next time it matters. Measured scale: about 1,900 entries over 14 days across all surfaces, a few cents.
- Optional cleanup: verdict rows whose `filter_hash` matches no current filter can be pruned; out of scope here.

## 7. Observability

- `memory_filter_prejudged { agent, files, blocks, judged, failed, ms }` per worker pass (counts only).
- Decision rows from the worker carry `surface: "prejudge"`; the console groups them per surface like other filter-only rows outside a build.
- The Memory page's filter audit reads `memory_filter_hits` and needs no change.

## 8. Tests

- Canonical key: the same entry with different trailing whitespace hits one verdict, from the recency layer and from auto-retrieval.
- Threshold: editing only the threshold re-judges nothing, and the hide decision follows the new threshold.
- Pre-judge: an inserted chunk of a new entry is judged once in the background; an entry older than `prejudge_days` is not; nothing is judged at startup beyond pending blocks inside the window; a filter edit does not trigger a corpus pass.
- Fallback: with the worker disabled or failing, read-path behaviour equals today's.
- Burst cap: at most `max_parallel` requests in flight; blocks past the deadline follow `pending`.

## 9. Cost and effect

- New entries: at most a few percent more requests than today (the measured share of new entries already judged was 87–98% per agent), and fewer overall, since each entry is judged once instead of once per whitespace state.
- Old entries: unchanged (lazy).
- Filter edits: no backfill; a threshold edit costs nothing.
- Read path: context builds rarely wait on filter requests, and a build can no longer fire every pending block at the head model at once.

## 10. Alternatives considered

- **Pre-judge every block** (corpus pass after each filter edit): rejected, because a question change would need a full backfill.
- **Batch several blocks per request**: rejected on the cross-talk measurement in §3.
- **Turn the filter off**: an operator choice per deployment, already one config line.

## 11. Open questions

1. **Model changes.** A verdict records the model and version that made it. Should a change of the filters' serving model invalidate verdicts? This proposal says no: thresholds are not per model, and re-judging on every model change would be a backfill by another name. The new model judges new entries and anything re-judged after an edit.
2. **The 209 recency-layer hashes that match no current entry.** Trace them during implementation (edited entries, the unindexed current day file, or something else) and confirm the canonical key covers what it should.
