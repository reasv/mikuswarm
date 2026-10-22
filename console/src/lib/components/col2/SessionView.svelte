<script lang="ts">
	import { useQueryClient } from '@tanstack/svelte-query';
	import { toast } from 'svelte-sonner';
	import OctagonXIcon from '@lucide/svelte/icons/octagon-x';
	import RotateCcwIcon from '@lucide/svelte/icons/rotate-ccw';
	import { sessionQuery } from '$lib/query/sessions';
	import { sessionDecisionsQuery, sessionRecordQuery } from '$lib/query/session-record';
	import { keys } from '$lib/query/keys';
	import { sessionMemoryRetrievalsQuery } from '$lib/query/memory';
	import { selection } from '$lib/stores/selection.svelte';
	import { contextSummary } from '$lib/stores/context-summary.svelte';
	import { coerceContextMessage, type RolloutMsg } from '$lib/rollout';
	import { recordTurnPending } from '$lib/query/session-poll';
	import { formatTokens, formatUsd } from '$lib/format';
	import { computeCostBudget } from '$lib/cost-budget';
	import { auditSummary } from '$lib/checks';
	import { foldMemoryFilterRows } from '$lib/decisions';
	import type { ToolInvocation } from '$lib/schemas';
	import { abortSession, resumeSession } from '$lib/api/admin.remote';
	import { Button } from '$lib/components/ui/button';
	import VerbatimContext from '$lib/components/verbatim/VerbatimContext.svelte';
	import Rollout from '$lib/components/rollout/Rollout.svelte';
	import LiveRollout from '$lib/components/rollout/LiveRollout.svelte';

	// Reusable across both areas (ARCHITECTURE.md §11): the Conversations Col2
	// renders it bound to `selection.sessionId`; the Pipelines Col3 embeds it with an
	// explicit `sessionId` (a summarize/condense/diary run). When `embedded`, it does
	// NOT publish to the conversations top-bar `contextSummary` nor invalidate the
	// room-session list; the parent passes `onMutated` to refresh pipeline queries.
	let {
		sessionId: sessionIdProp = null,
		embedded = false,
		onMutated
	}: { sessionId?: string | null; embedded?: boolean; onMutated?: () => void } = $props();

	const activeId = $derived(sessionIdProp ?? selection.sessionId);

	const queryClient = useQueryClient();
	// The session, its record and its decisions (spec SESSION-RECORDS §8). The
	// record turn runs after the session completes, so all three keep polling
	// until it has settled (bounded; see `recordTurnPending`).
	// The session query's refetchInterval can run while `session` itself is still
	// being created, so it gets the session data from the query and reaches the
	// record query through a late-bound holder (never through the consts below).
	let recordRef: { data?: { sessionRecord: unknown } } | undefined;
	const session = sessionQuery(() => activeId, {
		recordPending: (data) => recordTurnPending(data, recordRef?.data?.sessionRecord != null)
	});
	const record = sessionRecordQuery(() => activeId, () => session.data);
	recordRef = record;
	const decisions = sessionDecisionsQuery(() => activeId, () => session.data);
	// Memory retrieval builds (spec MEMORY-RETRIEVAL §9); [] on an older backend.
	// Declared before the evaluations, which fold the memory filter rows into them.
	const memory = sessionMemoryRetrievalsQuery(() => activeId, () => session.data);
	const memoryRetrievals = $derived(memory.data ? [...memory.data.retrievals] : []);
	// Memory filter rows outside a build's group become one group (not a card per block).
	const decisionEvaluations = $derived(
		decisions.data ? foldMemoryFilterRows(decisions.data.evaluations, memoryRetrievals) : []
	);
	// Refusal handling (spec REFUSAL-HANDLING §12.1–§12.2): discarded branches,
	// refusal events, the send contract and check descriptions, from the session
	// detail; empty on a pre-feature backend.
	const branches = $derived(session.data?.branches ?? []);
	const refusalEvents = $derived(session.data?.refusalEvents ?? []);
	const contract = $derived(session.data?.contract);
	const checks = $derived(session.data?.checks ?? []);
	const interjections = $derived(session.data?.interjections ?? []);
	// The offline audit's rows (send-contract diagnosis); [] until it has run.
	const audits = $derived(session.data?.audits ?? []);
	const auditLines = $derived(auditSummary(audits));
	// A rollout deep link (`branch` / `call` / `attempt` URL params) applies to the
	// session the URL selects, never to an embedded or explicitly-passed one.
	const focus = $derived(!embedded && sessionIdProp == null ? selection.focus : null);

	let stopping = $state(false);
	let resuming = $state(false);

	// Live trigger turn for the verbatim input view (spec §10a). During a run the
	// persisted transcript head isn't flushed until the first turn_end and this
	// session query isn't refetched mid-run, so the trigger turn would be missing
	// from the verbatim view until the rollout completes. `LiveRollout` hands us the
	// seed's head (the leading final-turn messages) so we can show it immediately.
	let liveHead = $state<RolloutMsg[] | null>(null);
	// Reset when switching sessions so a previous run's head can't bleed through
	// before the new stream's seed arrives.
	$effect(() => {
		activeId;
		liveHead = null;
	});

	/** Invalidate the affected caches after a stop / stream-end. */
	function refreshAfterMutation(id: string) {
		queryClient.invalidateQueries({ queryKey: keys.session(id) });
		if (!embedded && selection.roomKey)
			queryClient.invalidateQueries({ queryKey: keys.roomSessions(selection.roomKey) });
		onMutated?.();
	}

	// Stop button → POST abort. A 409 means the run already settled between render
	// and click (benign — it's no longer in flight), so treat it as success. Either
	// way, refetch so the view flips to the persisted terminal record; the live SSE
	// stream's own `agent_end` → `onStreamEnd` covers the happy path too.
	async function handleStop() {
		const id = activeId;
		if (!id || stopping) return;
		stopping = true;
		try {
			// The 200 contract is `{ sessionId, status: "interrupted" }` (spec §13). Consume
			// the decoded status rather than assuming success: confirm the run was actually
			// interrupted before claiming so, and surface any other status explicitly instead
			// of mislabeling it (e.g. if the backend 200 contract ever drifts).
			const { status } = await abortSession(id);
			if (status === 'interrupted') {
				toast.success('Session stopped');
			} else {
				toast.warning('Session stop returned an unexpected status', { description: status });
			}
		} catch (err) {
			const status = (err as { status?: number })?.status;
			if (status === 409) {
				toast.info('Session was already finished');
			} else {
				toast.error('Failed to stop session', {
					description: (err as { body?: { message?: string } })?.body?.message
				});
			}
		} finally {
			stopping = false;
			refreshAfterMutation(id);
		}
	}

	// Resume button → POST resume (spec CONCURRENCY-AND-RATE-LIMITING §6.2): the
	// agent re-creates the parked (`failed-resumable`) or `interrupted` run from
	// its persisted snapshot + transcript and redoes the failed request (or, when
	// the transcript never flushed — crash before the first turn — rebuilds the
	// context fresh and re-runs), long-polling until the resumed run settles. A
	// 409 means the resume failed again (re-parked), the session is no longer
	// resumable, the session is a synthetic worker-pool one (summarize/condense/
	// diary), a resume is already in flight, the timeline is busy, or there is
	// nothing to redo.
	async function handleResume() {
		const id = activeId;
		if (!id || resuming) return;
		resuming = true;
		toast.info('Resuming session…', { description: 'Redoing the failed request.' });
		try {
			const { status } = await resumeSession(id);
			if (status === 'completed') {
				toast.success('Session resumed and completed');
			} else {
				toast.warning('Session resume returned an unexpected status', { description: status });
			}
		} catch (err) {
			toast.error('Resume failed', {
				description: (err as { body?: { message?: string } })?.body?.message
			});
		} finally {
			resuming = false;
			refreshAfterMutation(id);
		}
	}

	// Verbatim input = frozen snapshot prefix + the transcript's head final user turn
	// (spec §3 / §10a). Rollout = the rest of the transcript (spec §10b).
	const inputMessages = $derived.by(() => {
		const d = session.data;
		if (!d) return [];
		// While running, prefer the live seed's head (the trigger turn) — the
		// persisted transcript head isn't flushed until the first turn_end and this
		// query isn't refetched mid-run, so it would otherwise be empty until the
		// run completes. Falls back to the persisted head (terminal record, or before
		// the seed arrives).
		const headSource =
			isRunning && liveHead ? liveHead : d.transcript.slice(0, d.rolloutStartIndex);
		const head = headSource.map(coerceContextMessage);
		return [...d.contextSnapshot, ...head];
	});
	const rolloutMessages = $derived.by(() => {
		const d = session.data;
		return d ? d.transcript.slice(d.rolloutStartIndex) : [];
	});

	// Auxiliary tool-spend lane (spec AUXILIARY-USAGE-TRACKING §10.3): the
	// per-session rollup (shown as a SECOND line below the §8b actuals, never
	// blended — §9) and the per-call ledger rows keyed by toolCallId for the
	// rollout annotation. `toolUsage` is null/zero when the session spent nothing.
	const toolSpend = $derived.by(() => {
		const tu = session.data?.session.toolUsage;
		return tu && tu.calls > 0 ? tu : null;
	});
	// Combined cost budget (spec SESSION-COST-LIMITS §6): the ONLY place the two
	// lanes are summed — agent-loop cost (§8b) + tool cost (§8c) — against the
	// per-session ceiling. Shown only when a ceiling resolves (else unlimited).
	// The lane-sum / rounding / null-gating live in the pure `computeCostBudget`
	// helper so they are unit-testable; this $derived just feeds it the session.
	const costBudget = $derived(computeCostBudget(session.data?.session));
	const toolUsageByCallId = $derived.by(() => {
		const map = new Map<string, ToolInvocation>();
		for (const row of session.data?.toolInvocations ?? [])
			if (row.toolCallId) map.set(row.toolCallId, row);
		return map;
	});
	const isRunning = $derived(session.data?.session.status === 'running');
	// Resumable statuses (spec CONCURRENCY-AND-RATE-LIMITING §6.2 / Decision D):
	// `failed-resumable` (parked by Layer-2 exhaustion) and `interrupted` (healed
	// after a crash/stop) both carry the snapshot + transcript a resume needs; the
	// agent 409s when the transcript has nothing to redo. Synthetic worker-pool
	// sessions (summarize/condense/diary — ARCHITECTURE.md §9b/§9c) are never
	// chat-resumable: the agent 409s them outright (the pools own their own
	// retries), so don't offer the button at all. Mirrors SYNTHETIC_SESSION_TYPES
	// in src/agent/recovery.ts.
	const SYNTHETIC_SESSION_TYPES = new Set(['summarize', 'condense', 'diary']);
	const isResumable = $derived(
		(session.data?.session.status === 'failed-resumable' ||
			session.data?.session.status === 'interrupted') &&
			!SYNTHETIC_SESSION_TYPES.has(session.data?.session.sessionType ?? '')
	);

	// Session-level actuals (spec TOKEN-USAGE-TRACKING §7.2). Present once the
	// session has committed a request; `usage` is null before that / on legacy rows.
	const actuals = $derived.by(() => {
		const s = session.data?.session;
		if (!s || !s.usage) return null;
		return {
			contextTokens: s.contextTokens ?? null,
			maxContextTokens: s.maxContextTokens ?? null,
			llmRequests: s.llmRequests ?? 0,
			usage: s.usage
		};
	});

	$effect(() => {
		const d = session.data;
		// The conversations top-bar summary belongs to the Conversations area only;
		// an embedded (pipelines Col3) session must not hijack it.
		if (d && !embedded) {
			contextSummary.set({
				tokenEstimate: d.session.tokenEstimate,
				compactTokens: null,
				richTokens: null,
				cacheBoundaries: [],
				live: d.session.status === 'running'
			});
		}
	});

	// When the live stream ends, the persisted record is now authoritative: refetch
	// the session (→ terminal status → persisted rollout) and the room's list badge.
	function onStreamEnd() {
		const id = activeId;
		if (!id) return;
		refreshAfterMutation(id);
	}
</script>

<div class="h-full overflow-y-auto">
	{#if session.isPending}
		<div class="space-y-2 p-4">
			{#each Array(6) as _, i (i)}
				<div class="h-12 animate-pulse rounded bg-muted"></div>
			{/each}
		</div>
	{:else if session.isError}
		<div class="p-4 text-sm text-destructive">{session.error.message}</div>
	{:else}
		<VerbatimContext messages={inputMessages} />
		<div
			class="sticky top-0 flex items-center justify-between border-y bg-background/80 px-3 py-1 text-[10px] font-semibold tracking-wide text-muted-foreground uppercase backdrop-blur"
		>
			<span>Rollout</span>
			{#if isRunning}
				<Button
					variant="destructive"
					size="sm"
					class="h-6 px-2 text-[10px]"
					disabled={stopping}
					onclick={handleStop}
				>
					<OctagonXIcon class="size-3" />
					{stopping ? 'Stopping…' : 'Stop'}
				</Button>
			{:else if isResumable}
				<Button
					variant="outline"
					size="sm"
					class="h-6 px-2 text-[10px]"
					disabled={resuming}
					onclick={handleResume}
				>
					<RotateCcwIcon class="size-3" />
					{resuming ? 'Resuming…' : 'Resume'}
				</Button>
			{/if}
		</div>
		{#if actuals}
			<!-- Session-level actuals (spec TOKEN-USAGE-TRACKING §7.2): current context
			     size (emphasized, with the effective limit when set) + cumulative
			     consumption + request count. Clearly distinct from the frozen-prefix
			     estimate shown in the top bar. -->
			<div
				class="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b bg-background/60 px-3 py-1 font-mono text-[10px] tabular-nums text-muted-foreground"
				title={`actual context ${actuals.contextTokens ?? 'unknown'} tokens${actuals.maxContextTokens ? ` / limit ${actuals.maxContextTokens}` : ''} · input ${actuals.usage.input} · output ${actuals.usage.output} · cache read ${actuals.usage.cacheRead} · cache write ${actuals.usage.cacheWrite} · cost ${actuals.usage.cost} · ${actuals.llmRequests} committed requests`}
			>
				<span class="font-semibold text-foreground">
					ctx {formatTokens(actuals.contextTokens)}{#if actuals.maxContextTokens}
						/ {formatTokens(actuals.maxContextTokens)}{/if}
				</span>
				<span>·</span>
				<span>in {formatTokens(actuals.usage.input)}</span>
				<span>· out {formatTokens(actuals.usage.output)}</span>
				<span>· cr {formatTokens(actuals.usage.cacheRead)}</span>
				<span>· cw {formatTokens(actuals.usage.cacheWrite)}</span>
				{#if actuals.usage.cost > 0}<span>· {formatUsd(actuals.usage.cost)}</span>{/if}
				<span>· {actuals.llmRequests} req</span>
			</div>
		{/if}
		{#if toolSpend}
			<!-- Auxiliary tool spend (spec AUXILIARY-USAGE-TRACKING §9/§10.3): a SECOND,
			     visually distinct line — these are image-gen/tool tokens on a different
			     pricing scale that do NOT count toward the context window, so they are
			     never merged into the LLM-loop figures above. -->
			<div
				class="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b bg-background/40 px-3 py-1 font-mono text-[10px] tabular-nums text-muted-foreground"
				title={`tool spend (separate lane; not context-bearing) · ${toolSpend.calls} calls · input ${toolSpend.inputTokens} · output ${toolSpend.outputTokens} · cost ${toolSpend.cost}`}
			>
				<span class="font-semibold text-foreground">tools</span>
				<span>· {toolSpend.calls} {toolSpend.calls === 1 ? 'call' : 'calls'}</span>
				<span>· in {formatTokens(toolSpend.inputTokens)}</span>
				<span>· out {formatTokens(toolSpend.outputTokens)}</span>
				{#if toolSpend.cost > 0}<span>· {formatUsd(toolSpend.cost)}</span>{/if}
			</div>
		{/if}
		{#if auditLines.length > 0}
			<!-- The offline audit (spec REFUSAL-HANDLING §7.6, §10.2): what it found for
			     this session, also for a session from before the live checks existed. -->
			<div
				class="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b bg-background/40 px-3 py-1 font-mono text-[10px] text-muted-foreground"
				data-testid="audit-summary"
			>
				<span class="font-semibold text-violet-600 dark:text-violet-300">audit</span>
				{#each auditLines as line (line.audit)}
					<span title={`audited ${new Date(line.createdAt).toLocaleString()}`}
						>· {line.audit} {line.status}{line.parts.length > 0 ? `: ${line.parts.join('; ')}` : ''}</span
					>
				{/each}
			</div>
		{/if}
		{#if costBudget}
			<!-- Combined cost budget (spec SESSION-COST-LIMITS §6): agent-loop + tool
			     spend against the per-session ceiling. The ONLY place the two lanes
			     are summed; the lines above keep them separate. Emphasized as the cap
			     nears/exceeds 100%. -->
			<div
				class="flex flex-wrap items-center gap-x-2 gap-y-0.5 border-b bg-background/40 px-3 py-1 font-mono text-[10px] tabular-nums {costBudget.pct >=
				100
					? 'text-destructive'
					: 'text-muted-foreground'}"
				title={`combined session spend (agent-loop + tool) $${costBudget.spent} of $${costBudget.limit} ceiling (${costBudget.pct}%)`}
			>
				<span class="font-semibold {costBudget.pct >= 100 ? 'text-destructive' : 'text-foreground'}"
					>budget</span
				>
				<span>· {formatUsd(costBudget.spent)} / {formatUsd(costBudget.limit)}</span>
				<span>· {costBudget.pct}%</span>
			</div>
		{/if}
		{#if isRunning && activeId}
			{#key activeId}
				<LiveRollout
					sessionId={activeId}
					onEnd={onStreamEnd}
					onHead={(h) => (liveHead = h)}
					onBranchForked={() => queryClient.invalidateQueries({ queryKey: keys.session(activeId) })}
					{decisionEvaluations}
					{branches}
					{refusalEvents}
					{contract}
					{checks}
					{interjections}
					{memoryRetrievals}
				/>
			{/key}
		{:else}
			<Rollout
				messages={rolloutMessages}
				toolUsage={toolUsageByCallId}
				{decisionEvaluations}
				liveStart={session.data?.rolloutStartIndex ?? 0}
				{branches}
				{refusalEvents}
				{contract}
				{checks}
				{audits}
				{interjections}
				{memoryRetrievals}
				{focus}
			/>
		{/if}
	{/if}
</div>
