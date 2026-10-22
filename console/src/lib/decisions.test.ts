import { describe, expect, it } from 'vitest';
import { Schema } from 'effect';
import rows from '$lib/server/api/demo/decision-evaluations.json';
import { DecisionEvaluation } from '$lib/schemas';
import {
	fallbackReasonsLabel,
	foldMemoryFilterRows,
	groupDecisions,
	memoryVerdictLabel,
	parseAnswers,
	parseMemoryVerdict,
	parseRecordsVerdict,
	parseRoutingVerdict,
	recencyFilterLabel,
	routingLabelAnswers,
	rowTopConfidence,
	rowVerdictLabel,
	summarizeDecisionGroup
} from '$lib/decisions';

// `decision-evaluations.json` is written by the real DecisionEngine
// (test/decision-evaluation-fixture.test.ts), so these tests read the shapes the
// agent actually stores, not hand-made ones.
const evaluations: DecisionEvaluation[] = rows.map((row, i) =>
	Schema.decodeUnknownSync(DecisionEvaluation)({ ...row, id: i + 1, ts: 1000 + i, latencyMs: 100 })
);
const routing = evaluations.find((r) => r.point === 'routing')!;
const records = evaluations.filter((r) => r.point === 'records');

describe('decision rows as the engine writes them', () => {
	it('parses the routing verdict (the point describe output)', () => {
		expect(parseRoutingVerdict(routing.verdictJson)).toEqual({
			task: 'image',
			tasks: ['image'],
			models: ['image-chat'],
			skills: ['image-generation'],
			tailFiles: []
		});
		expect(rowVerdictLabel(routing)).toBe('image · image-chat · +image-generation');
	});

	it('reads multi-label routing: every selected task, and the per-label answers', () => {
		const multi = {
			...routing,
			verdictJson: JSON.stringify({ task: 'image', tasks: ['image', 'research'], models: ['image-chat'] }),
			answersJson: JSON.stringify({
				task__research: { type: 'noul', noul: 0.7 },
				task__image: { type: 'noul', noul: 0.91 },
				task__coding: { type: 'noul', noul: 0.05 },
				'skill__web-research': { type: 'noul', noul: 0.2 },
				difficulty: { type: 'score', score: 2, probabilities: { '2': 0.8 }, confidence: 0.8 }
			})
		};
		expect(parseRoutingVerdict(multi.verdictJson)?.tasks).toEqual(['image', 'research']);
		expect(rowVerdictLabel(multi)).toBe('image + research · image-chat');
		expect(routingLabelAnswers(multi)).toEqual({
			tasks: [
				{ key: 'image', probability: 0.91, selected: true },
				{ key: 'research', probability: 0.7, selected: true },
				{ key: 'coding', probability: 0.05, selected: false }
			],
			skills: [{ key: 'web-research', probability: 0.2, selected: false }]
		});
		// A row written before multi-label routing: `tasks` falls back to its single task.
		expect(parseRoutingVerdict('{"task":"other"}')?.tasks).toEqual(['other']);
		expect(routingLabelAnswers(routing).tasks.map((t) => [t.key, t.selected])).toEqual([
			['image', true],
			['research', false]
		]);
	});

	it('parses the answer map keyed by question name', () => {
		const answers = parseAnswers(routing.answersJson);
		expect(Object.keys(answers)).toEqual([
			'task__image',
			'task__research',
			'skill__image-generation',
			'skill__web-research'
		]);
		expect(answers.task__image).toEqual({ type: 'noul', noul: 0.91 });
		expect(rowTopConfidence(routing)).toBe(0.91);

		const injectedRow = records.find((r) => r.candidateSessionId === 'ses_v8n2ke')!;
		expect(parseAnswers(injectedRow.answersJson)).toEqual({ relevant: { type: 'noul', noul: 0.83 } });
		expect(parseRecordsVerdict(injectedRow.verdictJson)).toEqual({
			inject: true,
			relevance: 0.83,
			candidateSessionId: 'ses_v8n2ke'
		});
	});

	it('summarizes a records group over every candidate, with mixed sources', () => {
		const s = summarizeDecisionGroup(records, ['ses_v8n2ke']);
		expect(s.point).toBe('records');
		expect(s.verdict).toBe('injected ses_v8n2ke');
		expect(s.candidates).toBe(3);
		expect(s.topConfidence).toBe(0.83);
		expect(s.sources).toEqual({ model: 2, heuristic: 1 });
		expect(fallbackReasonsLabel(s)).toBe('error');
	});

	it('says "nothing injected" when the rollout shows no injection', () => {
		expect(summarizeDecisionGroup(records, []).verdict).toBe('nothing injected');
	});

	it('falls back to the rows own verdicts when the rollout is unknown', () => {
		expect(summarizeDecisionGroup(records).injected).toEqual(['ses_v8n2ke']);
	});

	it('groups rows by decision group in order', () => {
		expect([...groupDecisions(evaluations).keys()]).toEqual(['dg-routing-demo', 'dg-records-demo']);
	});
});

describe('defensive parsing', () => {
	it('returns empty/null for missing or malformed columns', () => {
		expect(parseAnswers(null)).toEqual({});
		expect(parseAnswers('not json')).toEqual({});
		expect(parseAnswers('[{"label":"x","probability":0.9}]')).toEqual({});
		expect(parseRoutingVerdict('{"model":"x"}')).toBeNull();
		expect(parseRecordsVerdict(null)).toBeNull();
	});

	it('labels a heuristic routing fallback and counts repeated reasons', () => {
		const base = { ...routing, source: 'heuristic', answersJson: null, verdictJson: '{"task":"other"}' };
		const s = summarizeDecisionGroup([
			{ ...base, reason: 'timeout' },
			{ ...base, id: 99, reason: 'timeout' }
		]);
		expect(s.verdict).toBe('other | other');
		expect(s.topConfidence).toBeNull();
		expect(fallbackReasonsLabel(s)).toBe('timeout ×2');
	});
});

describe('memory rows (spec MEMORY-RETRIEVAL §5, §7)', () => {
	const memoryRow = (verdict: unknown, extra: Partial<DecisionEvaluation> = {}): DecisionEvaluation => ({
		...routing,
		point: 'memory',
		decisionGroup: 'dg-memory',
		verdictJson: typeof verdict === 'string' ? verdict : JSON.stringify(verdict),
		answersJson: JSON.stringify({ relevant: { type: 'noul', noul: 0.82 } }),
		...extra
	});
	const passage = (o: Record<string, unknown>) => ({
		citation: 'memory/2025-01-02.md:3-9 · general',
		contentHash: 'abc',
		keep: true,
		relevant: 0.82,
		aboutParticipant: 0.3,
		scores: { hybrid: 0.5, late: null, rerank: 0.4 },
		...o
	});

	it('labels relevance rows: keep, drop, hidden, not judged', () => {
		expect(rowVerdictLabel(memoryRow(passage({})))).toBe('keep p=0.82');
		expect(rowVerdictLabel(memoryRow(passage({ keep: false, relevant: 0.1 })))).toBe('drop p=0.10');
		expect(rowVerdictLabel(memoryRow(passage({ hiddenBy: ['habit'] })))).toBe('hidden by habit');
		expect(rowVerdictLabel(memoryRow(passage({ keep: false, relevant: null, aboutParticipant: null })))).toBe(
			'not judged'
		);
		expect(parseMemoryVerdict(JSON.stringify(passage({ scores: { hybrid: 0.5, late: null, bad: 'x' } })))).toMatchObject({
			kind: 'relevance',
			scores: { hybrid: 0.5, late: null }
		});
	});

	it('labels filter-only rows: hidden, shown, unjudged', () => {
		const filterRow = (filters: unknown) =>
			memoryRow({ citation: 'memory/a.md:1-4', contentHash: 'h', surface: 'recency_layer', filters });
		expect(rowVerdictLabel(filterRow({ habit: { probability: 0.9, hidden: true }, other: { probability: 0.1, hidden: false } }))).toBe(
			'hidden by habit'
		);
		expect(rowVerdictLabel(filterRow({ habit: { probability: 0.2, hidden: false } }))).toBe('shown');
		expect(rowVerdictLabel(filterRow(null))).toBe('unjudged');
		const v = parseMemoryVerdict(filterRow({ habit: { probability: 'x' } }).verdictJson);
		expect(v).toEqual({ kind: 'filter', citation: 'memory/a.md:1-4', contentHash: 'h', surface: 'recency_layer', filters: {} });
		expect(memoryVerdictLabel(v!)).toBe('shown');
	});

	it('summarizes a retrieval group as kept of judged, plus hidden', () => {
		const s = summarizeDecisionGroup([
			memoryRow(passage({})),
			memoryRow(passage({ keep: false, relevant: 0.2 }), { id: 2 }),
			memoryRow(passage({ hiddenBy: ['habit'] }), { id: 3 })
		]);
		expect(s.point).toBe('memory');
		expect(s.verdict).toBe('kept 1 of 3, 1 hidden');
		expect(s.candidates).toBe(3);
		const filters = summarizeDecisionGroup([
			memoryRow({ citation: 'a', contentHash: 'h', surface: 'recall_memory', filters: { k: { probability: 0.9, hidden: true } } }),
			memoryRow({ citation: 'b', contentHash: 'i', surface: 'recall_memory', filters: {} }, { id: 2 })
		]);
		expect(filters.verdict).toBe('hid 1 of 2');
	});

	it('degrades malformed memory verdicts to null', () => {
		expect(parseMemoryVerdict(null)).toBeNull();
		expect(parseMemoryVerdict('{oops')).toBeNull();
		expect(parseMemoryVerdict('{"citation":"x"}')).toBeNull();
		expect(rowVerdictLabel(memoryRow('{oops'))).toBeNull();
		expect(summarizeDecisionGroup([memoryRow('[]')]).verdict).toBe('—');
	});
});

describe('memory filter rows outside a build (foldMemoryFilterRows)', () => {
	const filterRow = (
		id: number,
		surface: string,
		filters: unknown,
		extra: Partial<DecisionEvaluation> = {}
	): DecisionEvaluation => ({
		...routing,
		id,
		ts: 5000 + id,
		point: 'memory',
		decisionGroup: `own-${id}`,
		source: filters === null ? 'heuristic' : 'model',
		reason: filters === null ? 'timeout' : null,
		verdictJson: JSON.stringify({ citation: `memory/a.md:${id}`, contentHash: `h${id}`, surface, filters }),
		...extra
	});
	const shown = { refusals: { probability: 0.1, hidden: false } };
	const hidden = { refusals: { probability: 0.9, hidden: true } };

	it('joins build-time rows to the nearest build and the rest to one group per surface', () => {
		const rows = [
			filterRow(1, 'recency_layer', shown),
			filterRow(2, 'recency_layer', hidden),
			filterRow(3, 'recency_layer', null),
			filterRow(4, 'search_memory', shown),
			filterRow(5, 'search_memory', shown),
			filterRow(6, 'auto_retrieval', shown, { decisionGroup: 'build-b' }),
			routing
		];
		const builds = [
			{ ts: 1000, decisionGroup: 'build-a' },
			{ ts: 5002, decisionGroup: 'build-b' },
			{ ts: 9000, decisionGroup: null }
		];
		const folded = foldMemoryFilterRows(rows, builds);
		expect(folded.map((r) => r.decisionGroup)).toEqual([
			'build-b',
			'build-b',
			'build-b',
			'memory-filter:search_memory',
			'memory-filter:search_memory',
			'build-b',
			routing.decisionGroup
		]);
		expect([...groupDecisions(folded).keys()]).toEqual(['build-b', 'memory-filter:search_memory', routing.decisionGroup]);
	});

	it('groups every surface on its own when the session has no build', () => {
		const folded = foldMemoryFilterRows([filterRow(1, 'recency_layer', shown), filterRow(2, 'recency_layer', null)]);
		expect(new Set(folded.map((r) => r.decisionGroup))).toEqual(new Set(['memory-filter:recency_layer']));
		expect(summarizeDecisionGroup(folded)).toMatchObject({ verdict: 'nothing hidden', candidates: 2 });
	});

	it('labels the recency rows a build holds', () => {
		const rows = [filterRow(1, 'recency_layer', shown), filterRow(2, 'recency_layer', hidden), filterRow(3, 'recency_layer', null), filterRow(4, 'recency_layer', null)];
		expect(recencyFilterLabel(rows)).toBe('recency layer: 4 blocks, 1 hidden, timeout ×2');
		expect(recencyFilterLabel([filterRow(1, 'recency_layer', shown)])).toBe('recency layer: 1 block, nothing hidden');
		expect(recencyFilterLabel([filterRow(1, 'auto_retrieval', shown), routing])).toBeNull();
	});
});
