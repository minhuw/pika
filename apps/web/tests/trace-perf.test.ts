import { describe, expect, it } from "vitest";
import type { SessionTrace, TraceChild, TraceRecord, TraceToolRecord, TraceTurn } from "../src/lib/types";
import {
	type Axis,
	type AxisSegment,
	foldGaps,
	GAP_MS,
	type Interval,
	layoutOverview,
	MAX_AGENT_ROWS,
	makeScale,
	overviewLanes,
	packChildren,
	traceIntervals,
	windowAxis,
	zoomWindow,
} from "../src/trace/axis";
import { childSpan, indexSpawningCalls, recordKey, recordSpan, spawningCall } from "../src/trace/kinds";
import { buildLedger, childrenOf, type LedgerRow, rowForSeq, turnForSeq } from "../src/trace/rows";

const T0 = 1_800_000_000_000;
const at = (ms: number) => T0 + ms;
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const TURN_TOKENS = { input: 10, output: 5, cacheRead: 20, cacheWrite: 0 };

const makeTurn = (index: number, startSeq: number, endSeq: number, time?: number, durationMs = 1_000): TraceTurn => ({
	index,
	startSeq,
	endSeq,
	...(time !== undefined ? { at: time } : {}),
	durationMs,
	userText: `Turn ${index + 1}`,
	modelCalls: 1,
	toolCalls: 1,
	toolErrors: 0,
	cost: 0.01,
	tokens: TURN_TOKENS,
});
const makeTool = (seq: number, callId: string, name: string, extra: Partial<TraceToolRecord> = {}): TraceToolRecord => ({
	kind: "tool",
	seq,
	callId,
	name,
	isError: false,
	...extra,
});
const makeLlm = (seq: number, start: number, end: number, extra: Partial<Extract<TraceRecord, { kind: "llm" }>> = {}): TraceRecord => ({
	kind: "llm",
	seq,
	start,
	end,
	input: 100,
	output: 20,
	cacheRead: 300,
	cacheWrite: 0,
	cost: 0.01,
	...extra,
});
const makeChild = (sessionId: string, extra: Partial<TraceChild> = {}): TraceChild => ({
	sessionId,
	kind: "subagent",
	entryCount: 1,
	tokens: ZERO,
	cost: 0,
	title: `Child ${sessionId}`,
	...extra,
});
const mkTrace = (
	sessionId: string,
	turns: TraceTurn[],
	records: TraceRecord[],
	children: TraceChild[] = [],
	lastMs?: number,
): SessionTrace => ({ sessionId, ...(lastMs !== undefined ? { startedAt: T0, lastAt: at(lastMs) } : {}), turns, records, children });
const ledger = (trace: SessionTrace, extra: Partial<Parameters<typeof buildLedger>[0]> = {}) =>
	buildLedger({ trace, turnOverrides: new Map(), expanded: new Set(), childTrace: () => undefined, ...extra });
const recordTurns = (rows: readonly LedgerRow[]) =>
	new Map(rows.filter((r): r is Extract<LedgerRow, { type: "record" }> => r.type === "record").map((r) => [r.record.seq, r.turnIndex]));

const refSpawningCall = (records: readonly TraceRecord[], child: TraceChild) =>
	records.find(
		(r): r is TraceToolRecord => r.kind === "tool" && (r.callId === child.parentToolCallId || r.childSessionId === child.sessionId),
	);
function refChildSpan(records: readonly TraceRecord[], child: TraceChild) {
	let [start, end] = [child.startedAt, child.lastAt];
	if (start === undefined || end === undefined) {
		const call = refSpawningCall(records, child);
		const span = call ? recordSpan(call) : undefined;
		start ??= span?.start;
		end ??= span?.end;
	}
	return { start, end: end ?? start };
}
function refChildrenOf(list: readonly TraceChild[], record: TraceToolRecord): TraceChild[] {
	const kids = list.filter((c) => c.parentToolCallId === record.callId);
	if (record.childSessionId && !kids.some((c) => c.sessionId === record.childSessionId)) {
		kids.unshift({
			sessionId: record.childSessionId,
			parentToolCallId: record.callId,
			kind: "subagent",
			entryCount: 0,
			tokens: ZERO,
			cost: 0,
			title: "",
		});
	}
	return kids.sort((a, b) => (a.startedAt ?? Number.POSITIVE_INFINITY) - (b.startedAt ?? Number.POSITIVE_INFINITY));
}
const refTurnForSeq = (turns: readonly TraceTurn[], seq: number) => turns.find((t) => t.startSeq <= seq && seq <= t.endSeq);
function refScaleLookups(axis: Axis, breakPx: number, pxPerMs: number) {
	const startX = (i: number) => axis.segments[i].offset * pxPerMs + i * breakPx;
	const endX = (i: number) => startX(i) + (axis.segments[i].end - axis.segments[i].start) * pxPerMs;
	return {
		time(px: number): number {
			const { segments } = axis;
			if (!Number.isFinite(px)) return segments[0].start;
			for (let i = 0; i < segments.length; i++) {
				const x0 = startX(i);
				if (px < x0 && i > 0)
					return (
						axis.gaps[i - 1].start +
						Math.max(0, Math.min(1, (px - endX(i - 1)) / Math.max(1, breakPx))) * (axis.gaps[i - 1].end - axis.gaps[i - 1].start)
					);
				if (px <= endX(i) || i === segments.length - 1)
					return Math.min(segments[i].end, segments[i].start + Math.max(0, px - x0) / pxPerMs);
			}
			return segments[segments.length - 1].end;
		},
		timeAt(p: number): number {
			const clamped = Number.isFinite(p) ? Math.max(0, Math.min(axis.activeMs, p)) : 0;
			for (const s of axis.segments) if (clamped <= s.offset + (s.end - s.start)) return s.start + (clamped - s.offset);
			return axis.segments[axis.segments.length - 1].end;
		},
	};
}
function refWindowAxis(axis: Axis, win: Interval): Axis {
	const [segments, gaps]: [AxisSegment[], Interval[]] = [[], []];
	axis.segments.forEach((s, i) => {
		const [a, b] = [Math.max(win.start, s.offset), Math.min(win.end, s.offset + (s.end - s.start))];
		if (b <= a) return;
		if (segments.length) gaps.push(axis.gaps[i - 1]);
		segments.push({ start: s.start + (a - s.offset), end: s.start + (b - s.offset), offset: a - win.start });
	});
	return segments.length ? { origin: axis.origin, segments, gaps, activeMs: segments.reduce((n, s) => n + s.end - s.start, 0) } : axis;
}

describe("trace indexing equivalence on edge cases", () => {
	it("matches linear spawningCall and childSpan across conflicting, duplicate, partial, and orphan IDs", () => {
		const agent = (seq: number, callId: string, start?: number, end?: number, extra: Partial<TraceToolRecord> = {}) =>
			makeTool(seq, callId, "Agent", {
				...(start !== undefined ? { start: at(start) } : {}),
				...(end !== undefined ? { end: at(end) } : {}),
				...extra,
			});
		const records: TraceRecord[] = [
			makeLlm(1, T0, at(500)),
			agent(2, "call-other", 1_000, 2_000, { childSessionId: "child-session-first" }),
			agent(3, "call-conflict-a", 3_000, 4_000),
			agent(4, "call-conflict-b", 5_000, 6_000),
			agent(5, "call-other-2", 7_000, 8_000, { childSessionId: "child-call-first" }),
			agent(6, "dup-call", 9_000, 9_500),
			agent(7, "dup-call", 10_000, 11_000),
			agent(8, "call-dur", 12_000, undefined, { durationMs: 750 }),
			agent(9, "call-untimed"),
			{ kind: "compaction", seq: 10, at: at(13_000) },
		];
		const children = (
			[
				["child-session-first", { parentToolCallId: "call-conflict-a" }],
				["child-call-first", { parentToolCallId: "call-conflict-b" }],
				["child-dup", { parentToolCallId: "dup-call" }],
				["child-start-only", { parentToolCallId: "call-dur", startedAt: at(12_100) }],
				["child-end-only", { parentToolCallId: "call-dur", lastAt: at(12_900) }],
				["child-own-times", { parentToolCallId: "call-conflict-a", startedAt: at(50), lastAt: at(90) }],
				["child-untimed-call", { parentToolCallId: "call-untimed" }],
				["child-orphan-no-parent", {}],
				["child-orphan-missing", { parentToolCallId: "does-not-exist" }],
			] as const
		).map(([id, extra]) => makeChild(id, extra));
		const trace = mkTrace("edge", [], records, children, 20_000);
		const explicit = indexSpawningCalls(records);
		for (const child of children) {
			const [expectedCall, expectedSpan] = [refSpawningCall(records, child), refChildSpan(records, child)];
			expect([spawningCall(trace, child), spawningCall(trace, child, explicit)]).toEqual([expectedCall, expectedCall]);
			expect([childSpan(trace, child), childSpan(trace, child, explicit)]).toEqual([expectedSpan, expectedSpan]);
		}
		expect([0, 1, 2].map((i) => spawningCall(trace, children[i])?.seq)).toEqual([2, 4, 6]);
	});

	it("matches linear turnForSeq and recordsByTurn on overlapping, touching, unsorted, duplicate, and degenerate turns", () => {
		const turns = (
			[
				[10, 20, 10, 0, 100],
				[0, 5, 10, 1_000],
				[1, 1, 15, 2_000],
				[2, 10, 20, 3_000],
				[3, 10, 20, 4_000],
				[4, 25, 25, 5_000, 0],
				[5, 30, 35, 6_000],
				[6, -5, -2, 7_000],
			] as const
		).map(([i, s, e, ms, dur]) => makeTurn(i, s, e, at(ms), dur));
		const records = (
			[
				[33, 6_100, 6_200],
				[10, 1_100, 1_200],
				[3, 2_100, 2_200],
				[18, 3_100, 3_200],
				[25, 5_100, 5_200],
				[22, 5_500, 5_600],
				[-3, 7_100, 7_200],
				[12, 2_500, 2_600, 999],
				[14, 3_500, 3_600, 5],
			] as const
		).map(([seq, s, e, turn]) => makeLlm(seq, at(s), at(e), turn !== undefined ? { turn } : {}));
		const trace = mkTrace("overlap", turns, records, [], 10_000);
		for (const seq of [-10, -5, -4, -2, -1, 0, 1, 4, 4.5, 5, 7, 10, 12, 15, 15.5, 16, 20, 21, 25, 26, 30, 33, 35, 36, Number.NaN])
			expect(turnForSeq(trace, seq)).toBe(refTurnForSeq(turns, seq));
		const actualTurnBySeq = recordTurns(ledger(trace));
		const validTurnIndexes = new Set(turns.map((t) => t.index));
		for (const r of records) {
			const raw = r.turn ?? refTurnForSeq(turns, r.seq)?.index;
			expect(actualTurnBySeq.get(r.seq)).toBe(raw !== undefined && validTurnIndexes.has(raw) ? raw : undefined);
		}
	});

	it("handles disjoint turns with out-of-order record seqs and empty turn lists identically to linear find", () => {
		const turns = [
			[0, 1, 5, 0],
			[1, 10, 15, 1_000],
			[2, 20, 25, 2_000],
		].map(([i, s, e, ms]) => makeTurn(i, s, e, at(ms), 500));
		const records = [
			[22, 2_100, 2_200],
			[2, 100, 200],
			[12, 1_100, 1_200],
			[7, 700, 800],
			[24, 2_300, 2_400],
		].map(([seq, s, e]) => makeLlm(seq, at(s), at(e)));
		const trace = mkTrace("disjoint-ooo", turns, records, [], 3_000);
		for (const seq of [-1, 0, 1, 2, 5, 6, 9, 10, 12, 15, 16, 20, 22, 25, 26, Number.NaN])
			expect(turnForSeq(trace, seq)).toBe(refTurnForSeq(turns, seq));
		const bySeq = recordTurns(ledger(trace));
		expect([22, 2, 12, 7, 24].map((seq) => bySeq.get(seq))).toEqual([2, 0, 1, undefined, 2]);
		const emptyTrace = mkTrace("empty", [], []);
		expect([
			turnForSeq(emptyTrace, 1),
			ledger(emptyTrace),
			turnForSeq(mkTrace("degen", [makeTurn(0, 10, 5)], [makeLlm(7, T0, at(10))]), 7),
		]).toEqual([undefined, [], undefined]);
	});

	it("matches linear childrenOf ordering, synthetic children, orphan children, and immutability", () => {
		const children: TraceChild[] = [
			makeChild("c-untimed-1", { parentToolCallId: "call-wf" }),
			makeChild("c-late", { parentToolCallId: "call-wf", startedAt: at(5_000), lastAt: at(6_000) }),
			makeChild("c-tie-1", { parentToolCallId: "call-wf", startedAt: at(2_000), lastAt: at(3_000) }),
			makeChild("c-tie-2", { parentToolCallId: "call-wf", startedAt: at(2_000), lastAt: at(4_000) }),
			makeChild("c-untimed-2", { parentToolCallId: "call-wf" }),
			makeChild("c-orphan"),
			makeChild("c-other", { parentToolCallId: "call-single", startedAt: at(1_000), lastAt: at(1_500) }),
		];
		const tools: TraceToolRecord[] = [
			makeTool(2, "call-wf", "SubagentWorkflow", { childSessionId: "c-synth" }),
			makeTool(3, "call-wf", "SubagentWorkflow", { childSessionId: "c-late" }),
			makeTool(4, "call-single", "Agent", { childSessionId: "c-other" }),
			makeTool(5, "call-none", "Agent"),
			makeTool(6, "call-synth-only", "Agent", { childSessionId: "c-only" }),
		];
		const trace = mkTrace("kids", [], tools, children);
		for (const tool of tools) expect(childrenOf(trace, tool)).toEqual(refChildrenOf(children, tool));
		const order = ["c-tie-1", "c-tie-2", "c-late", "c-synth", "c-untimed-1", "c-untimed-2"];
		const copy = childrenOf(trace, tools[0]);
		expect(copy.map((c) => c.sessionId)).toEqual(order);
		copy.reverse();
		expect(childrenOf(trace, tools[0]).map((c) => c.sessionId)).toEqual(order);
	});

	it("matches linear scale time/timeAt and windowAxis across gaps, boundaries, and out-of-range inputs", () => {
		const axis = foldGaps(
			Array.from({ length: 12 }, (_, i) => ({
				start: at(i * (GAP_MS + 30_000)),
				end: at(i * (GAP_MS + 30_000)) + 10_000 + (i % 3) * 5_000,
			})),
		);
		expect(axis.segments).toHaveLength(12);
		const scale = makeScale(axis, 1_000, { breakPx: 20 });
		const ref = refScaleLookups(axis, scale.breakPx, scale.pxPerMs);
		const samplePx = [-50, 0, scale.width, 10_000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
		const samplePos = [-100, 0, axis.activeMs, axis.activeMs + 100, Number.NaN, Number.POSITIVE_INFINITY];
		for (const seg of axis.segments) {
			for (const t of [seg.start, seg.start + 1, (seg.start + seg.end) / 2, seg.end - 1, seg.end]) {
				const px = scale.x(t);
				samplePx.push(px);
				samplePos.push(scale.position(t));
				expect(scale.time(px)).toBeCloseTo(t, 4);
			}
		}
		for (const b of scale.breaks()) samplePx.push(b.x0, b.x0 + 0.001, (b.x0 + b.x1) / 2, b.x1 - 0.001, b.x1);
		for (const px of samplePx) expect(scale.time(px)).toBe(ref.time(px));
		for (const pos of samplePos) expect(scale.timeAt(pos)).toBe(ref.timeAt(pos));
		for (const [start, end] of [
			[0, axis.activeMs],
			[0, 5_000],
			[12_345, 87_654],
			[axis.activeMs - 15_000, axis.activeMs],
			[50_000, 50_000],
			[60_000, 40_000],
			[axis.activeMs + 10, axis.activeMs + 100],
		]) {
			expect(windowAxis(axis, { start, end })).toEqual(refWindowAxis(axis, { start, end }));
		}
	});

	it("preserves rowForSeq precedence (exact > resultSeq > turn startSeq > nearest) while ignoring nested rows", () => {
		const records: TraceRecord[] = [
			makeLlm(2, at(100), at(200), { turn: 0 }),
			makeTool(2, "c-agent", "Agent", { turn: 0, resultSeq: 4, start: at(200), end: at(800), childSessionId: "kid" }),
			makeLlm(11, at(2_100), at(2_500), { turn: 1 }),
		];
		const childTrace: SessionTrace = {
			sessionId: "kid",
			startedAt: at(250),
			lastAt: at(750),
			turns: [],
			records: [makeLlm(10, at(300), at(400))],
			children: [],
		};
		const trace = mkTrace(
			"parent",
			[makeTurn(0, 1, 5, T0), makeTurn(1, 10, 15, at(2_000))],
			records,
			[makeChild("kid", { parentToolCallId: "c-agent", startedAt: at(250), lastAt: at(750) })],
			3_000,
		);
		const rows = ledger(trace, {
			expanded: new Set([recordKey("parent", records[1])]),
			childTrace: (id) => (id === "kid" ? { status: "success", data: childTrace } : undefined),
		});
		for (const [seq, expected] of [
			[2, { type: "record", record: { seq: 2, kind: "llm" } }],
			[4, { type: "record", record: { callId: "c-agent" } }],
			[10, { type: "turn", turn: { index: 1 } }],
			[14, { type: "record", record: { seq: 11 } }],
		] as const) {
			expect(rows[rowForSeq(rows, seq)]).toMatchObject(expected);
		}
		expect(rowForSeq(rows, 0)).toBe(-1);
	});
});

describe("large trace performance without quadratic blowup", () => {
	function buildLargeTrace(turnCount: number): SessionTrace {
		const [turns, records, children]: [TraceTurn[], TraceRecord[], TraceChild[]] = [[], [], []];
		let [seq, time] = [1, T0];
		for (let t = 0; t < turnCount; t++) {
			if (t > 0 && t % 40 === 0) time += GAP_MS + 60_000;
			const [startSeq, turnStart, llmSeq] = [seq++, time, seq++];
			records.push(makeLlm(llmSeq, time, time + 300, { sentAt: time + 20, firstTokenAt: time + 120 }));
			time += 300;
			for (const [j, name, summary] of [
				[0, "read", `src/file_${t}.ts`],
				[1, "bash", `npm test ${t}`],
				[2, "edit", `src/out_${t}.ts`],
			] as const) {
				records.push(
					makeTool(llmSeq, `t${t}_tool_${j}`, name, {
						resultSeq: seq++,
						start: time,
						end: time + 150,
						durationMs: 150,
						isError: j === 1 && t % 50 === 0,
						summary,
					}),
				);
				time += 150;
			}
			const [agentCallId, childId] = [`t${t}_agent`, `child_${t}`];
			records.push(
				makeTool(llmSeq, agentCallId, "Agent", {
					resultSeq: seq++,
					start: time,
					end: time + 800,
					durationMs: 800,
					summary: `worker ${t}`,
					childSessionId: childId,
				}),
			);
			children.push(
				makeChild(childId, {
					parentToolCallId: agentCallId,
					agentType: "worker",
					...(t % 2 === 0 ? { startedAt: time + 10, lastAt: time + 790 } : {}),
				}),
			);
			time += 800;
			turns.push(makeTurn(t, startSeq, seq - 1, turnStart, time - turnStart));
			time += 200;
		}
		return { sessionId: "large-session", startedAt: T0, lastAt: time, turns, records, children };
	}

	it("processes 1,200 turns, 6,000 records, and 1,200 subagent children across axis, kinds, and rows quickly and accurately", () => {
		const N = 1_200;
		const trace = buildLargeTrace(N);
		expect([trace.turns.length, trace.records.length, trace.children.length]).toEqual([N, N * 5, N]);
		const allExpanded = new Map<number, boolean>(trace.turns.map((turn) => [turn.index, true]));

		const t0 = performance.now();
		const axis = foldGaps(traceIntervals(trace));
		const scale = makeScale(axis, 1_200);
		const packing = packChildren(trace);
		const overview = layoutOverview(trace, scale, overviewLanes(true, packing.rows));
		const subAxis = windowAxis(axis, zoomWindow(axis, { start: 0, end: axis.activeMs }, 4, axis.activeMs * 0.5, 1_200, 600));
		for (let i = 0; i < 500; i++) {
			scale.time((i / 499) * scale.width);
			scale.timeAt((i / 499) * axis.activeMs);
		}
		let [resolvedCalls, resolvedSpans, matchedChildren, matchedTurns] = [0, 0, 0, 0];
		for (const child of trace.children) {
			if (spawningCall(trace, child)?.callId === child.parentToolCallId) resolvedCalls++;
			const span = childSpan(trace, child);
			if (span.start !== undefined && span.end !== undefined && span.end >= span.start) resolvedSpans++;
		}
		const fullLedger = ledger(trace, { turnOverrides: allExpanded });
		const filtered = ledger(trace, { filter: { text: "npm test", families: ["shell"], errorsOnly: true } });
		for (const r of trace.records) {
			if (r.kind === "tool" && r.name === "Agent") {
				const kids = childrenOf(trace, r);
				if (kids.length === 1 && kids[0].sessionId === r.childSessionId) matchedChildren++;
			}
			const found = turnForSeq(trace, r.seq);
			if (found && found.startSeq <= r.seq && r.seq <= found.endSeq) matchedTurns++;
		}
		const targetRowIdx = rowForSeq(fullLedger, trace.turns[N - 1].startSeq);
		const elapsedMs = performance.now() - t0;

		expect([axis.segments.length > 20, subAxis.activeMs > 0, packing.rowOf.size, packing.rows <= MAX_AGENT_ROWS]).toEqual([
			true,
			true,
			N,
			true,
		]);
		expect(["turns", "agents", "llm", "provider", "tools"].map((l) => overview.filter((i) => i.lane === l).length)).toEqual([
			N,
			N,
			N,
			N,
			N * 4,
		]);
		expect([resolvedCalls, resolvedSpans, fullLedger.length, filtered.length, matchedChildren, matchedTurns]).toEqual([
			N,
			N,
			N * 6,
			(N / 50) * 2,
			N,
			trace.records.length,
		]);
		expect(
			fullLedger.filter((r): r is Extract<LedgerRow, { type: "record" }> => r.type === "record" && r.turnIndex === undefined),
		).toHaveLength(0);
		expect(fullLedger[targetRowIdx]).toMatchObject({ type: "turn", turn: { index: N - 1 } });
		expect(elapsedMs).toBeLessThan(2_000);
	});

	it("handles 1,000 overlapping turns and 5,000 unturned records without quadratic blowup", () => {
		const [N, R] = [1_000, 5_000];
		const turns = Array.from({ length: N }, (_, i) => makeTurn(i, i * 5 + 1, i * 5 + 12, at(i * 100), 100));
		const records = Array.from({ length: R }, (_, r) => makeLlm(r + 1, at(r * 20), at(r * 20 + 10)));
		const trace = mkTrace("overlap-large", turns, records, [], R * 20);
		const t0 = performance.now();
		const rows = ledger(trace, { turnOverrides: new Map(turns.map((t) => [t.index, true])) });
		let directMatches = 0;
		for (let seq = 1; seq <= R; seq++) if (turnForSeq(trace, seq)?.index === Math.max(0, Math.ceil((seq - 12) / 5))) directMatches++;
		expect([rows.length, directMatches]).toEqual([N + R, R]);
		expect(performance.now() - t0).toBeLessThan(2_000);
	});
});
