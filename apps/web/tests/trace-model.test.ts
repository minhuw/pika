import { describe, expect, it } from "vitest";
import { backgroundLabel, linkTicket, reportsFromDetails, reportTone, traceTicket, turnReports } from "../src/lib/tickets";
import type { SessionTrace, TraceChild, TraceRecord, TraceToolRecord, TraceTurn } from "../src/lib/types";
import {
	axisTicks, centreWindow, clampWindow, foldGaps, GAP_MS, hitTest, isFullWindow, layoutOverview, makeScale,
	MAX_AGENT_ROWS, MIN_WINDOW_MS, overviewLanes, packChildren, panWindow, tickStep, traceIntervals, windowAxis, zoomWindow,
} from "../src/trace/axis";
import { normalizeTrace } from "../src/trace/data";
import { formatClock, formatElapsed, formatFineCost, formatGap, formatPhase, formatSpan, formatTick, middleTruncate } from "../src/trace/format";
import { cacheHit, childRanPast, childSpan, hasProviderTiming, llmPhases, recordBadge, recordFamily, recordGlyph, recordKey, recordName, recordSummary, showsToolName, toolFamily, toolName, turnStart } from "../src/trace/kinds";
import { currentStop, initialReplay, replayReducer, type ReplayState } from "../src/trace/replay";
import { buildLedger, defaultTurnExpanded, NO_FILTER, rowForSeq, type LedgerInput } from "../src/trace/rows";
import { assistantMessage, entry, header, iso, summary, toolCall, toolResultMessage, turn, userMessage } from "./support/fixtures";
import { traceOf } from "./support/server";
import { BATCH_REPORT, CALLS_RETURN, MAIN, ticketFamily } from "./support/tickets";

const T = 1_800_000_000_000;
const w = (start: number, end: number) => ({ start, end });
const twoStretch = foldGaps([w(T, T + 60_000), w(T + 3_600_000, T + 3_660_000)]);
const scaleOf = (t: SessionTrace, width = 1000) => makeScale(foldGaps(traceIntervals(t)), width);
const tool = (seq: number, name: string, start: number, end: number, extra: Partial<TraceToolRecord> = {}): TraceToolRecord => ({
	kind: "tool", seq, turn: 0, callId: `c${seq}-${name}`, name, start, end, durationMs: end - start, isError: false, ...extra,
});
const llm = (seq: number, start: number, end: number, extra: Partial<Extract<TraceRecord, { kind: "llm" }>> = {}): TraceRecord => ({
	kind: "llm", seq, turn: 0, start, end, input: 100, output: 20, cacheRead: 300, cacheWrite: 0, cost: 0.01, ...extra,
});
const traceTurn = (index: number, startSeq: number, endSeq: number, at: number, durationMs: number): TraceTurn => ({
	index, startSeq, endSeq, at, durationMs, userText: `Prompt ${index + 1}`, modelCalls: 1, toolCalls: 1, toolErrors: 0, cost: 0.01, tokens: { input: 1, output: 1, cacheRead: 1, cacheWrite: 0 },
});
const trace = (records: TraceRecord[], turns: TraceTurn[], extra: Partial<SessionTrace> = {}): SessionTrace => ({
	sessionId: "s", startedAt: turns[0]?.at ?? T, lastAt: T + 1e7, turns, records, children: [], ...extra,
});
const traceChild = (sessionId: string, extra: Partial<TraceChild> = {}): TraceChild => ({
	sessionId, kind: "subagent", entryCount: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0, title: "", ...extra,
});

describe("gap folding", () => {
	it("merges activity and folds idle gaps longer than two minutes", () => {
		const axis = foldGaps([w(T, T + 10_000), w(T + 5_000, T + 30_000), w(T + 30_000 + GAP_MS - 1, T + 30_000 + GAP_MS + 9_999), w(T + 3_600_000, T + 3_620_000)]);
		const s1End = T + 30_000 + GAP_MS + 9_999;
		expect(axis).toEqual({
			origin: T,
			activeMs: 30_000 + GAP_MS + 9_999 + 20_000,
			segments: [{ start: T, end: s1End, offset: 0 }, { start: T + 3_600_000, end: T + 3_620_000, offset: 30_000 + GAP_MS + 9_999 }],
			gaps: [{ start: s1End, end: T + 3_600_000 }],
		});
	});

	it("gives instants a minimum length without overlapping the next segment", () => {
		const axis = foldGaps([w(T, T), w(T + 500_000, T + 500_000)]);
		expect([axis.segments.map((s) => s.end - s.start), axis.gaps.length, foldGaps([]).activeMs]).toEqual([[1000, 1000], 1, 1000]);
	});

	it("maps time to x with fixed-width breaks, and back", () => {
		const scale = makeScale(twoStretch, 1000, { breakPx: 40 });
		expect(scale.breakPx).toBe(40);
		expect(scale.pxPerMs).toBeCloseTo(960 / 120_000);
		expect([scale.x(T), scale.x(T + 60_000), scale.x(T + 3_600_000), scale.x(T + 3_660_000)]).toEqual([0, 480, 520, 1000]);
		const mid = scale.x((T + 60_000 + T + 3_600_000) / 2);
		expect(mid).toBeGreaterThan(480);
		expect(mid).toBeLessThan(520);
		expect(scale.breaks()).toEqual([{ x0: 480, x1: 520, gap: w(T + 60_000, T + 3_600_000) }]);
		for (const t of [T, T + 30_000, T + 3_630_000, T + 3_660_000]) expect(scale.time(scale.x(t))).toBeCloseTo(t, -1);
		expect([scale.position(T + 3_630_000), scale.position(T + 1_000_000), scale.timeAt(90_000)]).toEqual([90_000, 60_000, T + 3_630_000]);
	});

	it("keeps breaks to a third of the width when there are many gaps", () => {
		const scale = makeScale(foldGaps(Array.from({ length: 20 }, (_, i) => w(T + i * 1_000_000, T + i * 1_000_000 + 10_000))), 600);
		expect(scale.breaks()).toHaveLength(19);
		expect(scale.breakPx * 19).toBeLessThanOrEqual(600 * 0.33 + 1e-6);
		expect(scale.x(T + 19_000_000 + 10_000)).toBeCloseTo(600);
	});

	it("labels ticks with elapsed wall-clock time, gaps included", () => {
		const ticks = axisTicks(makeScale(twoStretch, 1000, { breakPx: 40 }), 72);
		expect([ticks[0], ticks.some((t) => t.elapsed === 3_600_000)]).toEqual([{ x: 0, elapsed: 0 }, true]);
		for (let i = 1; i < ticks.length; i++) expect(ticks[i].x - ticks[i - 1].x).toBeGreaterThanOrEqual(72 * 0.7);
	});
});

describe("zoom window", () => {
	const axis = twoStretch;
	const full = w(0, axis.activeMs);

	it("clamps a window to the session and to the narrowest window", () => {
		expect(axis.activeMs).toBe(120_000);
		for (const [win, exp] of [[w(-5_000, 10_000), w(0, 15_000)], [w(115_000, 130_000), w(105_000, 120_000)], [w(-1, 1e9), full], [w(50_000, 50_100), w(50_000, 50_000 + MIN_WINDOW_MS)]] as const) {
			expect(clampWindow(axis, win)).toEqual(exp);
		}
		expect([isFullWindow(axis, undefined), isFullWindow(axis, full), isFullWindow(axis, w(0, 60_000))]).toEqual([true, true, false]);
	});

	it("clips the axis to the window, keeping the gaps inside it and the origin", () => {
		expect(windowAxis(axis, w(30_000, 90_000))).toMatchObject({
			origin: T, activeMs: 60_000, gaps: axis.gaps,
			segments: [{ start: T + 30_000, end: T + 60_000, offset: 0 }, { start: T + 3_600_000, end: T + 3_630_000, offset: 30_000 }],
		});
		expect(windowAxis(axis, w(10_000, 20_000))).toMatchObject({ segments: [{ start: T + 10_000, end: T + 20_000, offset: 0 }], gaps: [] });
	});

	it("keeps the anchor under the pointer, across a break too", () => {
		for (const [win, x] of [[full, 300], [full, 700], [w(40_000, 80_000), 420]] as const) {
			const t = makeScale(windowAxis(axis, win), 1000).time(x);
			const next = zoomWindow(axis, win, 3, makeScale(axis, 1000).position(t), 1000, x);
			expect(next.end - next.start).toBeCloseTo((win.end - win.start) / 3);
			expect(makeScale(windowAxis(axis, next), 1000).x(t)).toBeCloseTo(x, 0);
		}
		expect(zoomWindow(axis, full, 2, 60_000)).toEqual(w(30_000, 90_000));
	});

	it("stops zooming at the session's ends and at the narrowest window", () => {
		expect(zoomWindow(axis, w(0, 10_000), 0.25, 0, 1000, 0)).toEqual(w(0, 40_000));
		expect(zoomWindow(axis, w(110_000, 120_000), 0.25, 120_000, 1000, 1000)).toEqual(w(80_000, 120_000));
		expect(zoomWindow(axis, w(50_000, 60_000), 0.001, 55_000)).toEqual(full);
		const deep = zoomWindow(axis, full, 1e6, 30_000, 1000, 250);
		expect(deep.end - deep.start).toBe(MIN_WINDOW_MS);
		expect(deep.start).toBeGreaterThanOrEqual(29_000);
		expect(deep.end).toBeLessThanOrEqual(31_000);
	});

	it("pans in active time, stopping at the ends, and centres on a position", () => {
		expect([panWindow(axis, w(0, 10_000), -5_000), panWindow(axis, w(0, 10_000), 1e9), centreWindow(axis, w(0, 10_000), 70_000), centreWindow(axis, w(0, 10_000), 1_000)]).toEqual([
			w(0, 10_000), w(110_000, 120_000), w(65_000, 75_000), w(0, 10_000),
		]);
		const across = panWindow(axis, w(50_000, 60_000), 5_000);
		expect(across).toEqual(w(55_000, 65_000));
		expect(windowAxis(axis, across).segments.map((s) => [s.start - T, s.end - T])).toEqual([[55_000, 60_000], [3_600_000, 3_605_000]]);
	});

	it("drops records outside the window and cuts those crossing its edges", () => {
		const t = trace([llm(2, T + 1_000, T + 4_000), tool(3, "bash", T + 4_000, T + 9_000), tool(4, "read", T + 9_500, T + 9_800)], [traceTurn(0, 1, 6, T, 10_000)]);
		const traceAxis = foldGaps(traceIntervals(t));
		const items = layoutOverview(t, makeScale(windowAxis(traceAxis, w(5_000, 7_000)), 1000), overviewLanes());
		expect(items.map((i) => [i.key, i.x0, i.x1]).sort()).toEqual([["t:s:c3-bash", 0, 1000], ["turn:0", 0, 1000]]);
		expect(hitTest(items, 2, (overviewLanes()[1].y0 + overviewLanes()[1].y1) / 2)).toBeUndefined();
		expect(layoutOverview(t, makeScale(traceAxis, 1000), overviewLanes())).toHaveLength(4);
	});

	it("labels ticks in tenths of a second only below a second", () => {
		expect([formatTick(2_530_500, 500), formatTick(2_530_000, 500), formatTick(3_725_200, 100)]).toEqual(["42:10.5", "42:10", "1:02:05.2"]);
		for (const ms of [0, 2_530_500, 3_725_200]) expect(formatTick(ms, 1_000)).toBe(formatClock(ms));
		const scale = makeScale(windowAxis(axis, w(1_234, 3_234)), 1000);
		expect(tickStep(scale, 72, 100)).toBe(200);
		const ticks = axisTicks(scale, 72, 100);
		expect(ticks.length).toBeGreaterThan(5);
		expect(ticks.every((t) => t.elapsed % 200 === 0)).toBe(true);
		expect(ticks.slice(0, 3).map((t) => formatTick(t.elapsed, 200))).toEqual(["0:01.4", "0:01.6", "0:01.8"]);
		expect(tickStep(makeScale(foldGaps([w(T, T + 1_000)]), 800), 72)).toBe(1_000);
	});
});

describe("overview layout and hit-testing", () => {
	const t = trace(
		[llm(2, T + 1000, T + 4000, { thinking: true }), tool(2, "bash", T + 4000, T + 9000, { isError: true }), tool(2, "read", T + 4000, T + 4100), { kind: "compaction", seq: 5, turn: 0, at: T + 9500, tokensBefore: 1000 }],
		[traceTurn(0, 1, 6, T, 10_000)],
		{ children: [traceChild("child", { startedAt: T + 5000, lastAt: T + 8000, entryCount: 3, title: "c" })] },
	);
	const items = layoutOverview(t, scaleOf(t), overviewLanes());

	it("puts each record in its lane and stacks overlapping tools", () => {
		const byKey = new Map(items.map((i) => [i.key, i]));
		expect([byKey.get("turn:0")?.lane, byKey.get("l:s:2")?.lane, byKey.get("child:child")?.lane]).toEqual(["turns", "llm", "agents"]);
		const [bash, read] = [byKey.get("t:s:c2-bash")!, byKey.get("t:s:c2-read")!];
		expect(bash).toMatchObject({ lane: "tools", error: true, family: "shell" });
		expect(read.y0).not.toBe(bash.y0);
		expect(read.x1 - read.x0).toBeGreaterThanOrEqual(1.5);
	});

	it("hits records before turns, and widens thin bars", () => {
		const [read, llmItem, turnItem] = ["t:s:c2-read", "l:s:2", "turn:0"].map((k) => items.find((i) => i.key === k)!);
		const midY = (i: { y0: number; y1: number }) => (i.y0 + i.y1) / 2;
		const thin = { ...read, key: "thin", x0: 600, x1: 601 };
		expect([
			hitTest(items, read.x0 + 1, midY(read))?.key, hitTest([thin], 598, midY(read))?.key, hitTest([thin], 596, midY(read)),
			hitTest(items, (llmItem.x0 + llmItem.x1) / 2, midY(llmItem))?.key, hitTest(items, 900, midY(turnItem))?.key, hitTest(items, 500, 500),
		]).toEqual([read.key, "thin", undefined, "l:s:2", "turn:0", undefined]);
	});
});

describe("provider timing", () => {
	it.each([
		["derives a model call's phases from its timing", llm(2, T, T + 6000, { sentAt: T + 20, responseAt: T + 330, firstTokenAt: T + 1440, firstToken: "thinking" }), { request: T + 20, headers: T + 330, firstToken: T + 1440, end: T + 6000, ttft: 1420, streaming: 4560, kind: "thinking" }],
		["falls back to the call's start without sentAt and leaves out unknown headers", llm(2, T, T + 3000, { firstTokenAt: T + 500 }), { request: T, headers: undefined, firstToken: T + 500, end: T + 3000, ttft: 500, streaming: 2500 }],
	])("%s", (_name, record, expected) => expect(llmPhases(record)).toEqual(expected));

	it("has no phases without a first token, or for anything but a model call", () => {
		expect([llm(2, T, T + 3000, { sentAt: T + 10, responseAt: T + 200 }), tool(3, "bash", T, T + 100), llm(2, T, T + 3000, { firstTokenAt: Number.NaN })].map(llmPhases)).toEqual([undefined, undefined, undefined]);
	});

	it("clamps times into the call's span and keeps them in order", () => {
		expect(llmPhases(llm(2, T, T + 3000, { sentAt: T - 50, responseAt: T + 9000, firstTokenAt: T + 4000 }))).toMatchObject({ request: T, headers: T + 3000, firstToken: T + 3000, end: T + 3000, ttft: 3000, streaming: 0 });
		expect(llmPhases(llm(2, T, T + 3000, { sentAt: T + 800, firstTokenAt: T + 400 }))).toMatchObject({ request: T + 800, firstToken: T + 800, ttft: 0 });
	});

	it("formats phases finer than spans", () => {
		expect([0, 310, 1420, 12_340, 90_000].map(formatPhase)).toEqual(["0 ms", "310 ms", "1.42 s", "12.3 s", "1m 30s"]);
	});

	const timed = trace([llm(2, T + 1000, T + 4000, { sentAt: T + 1020, firstTokenAt: T + 2000 }), llm(4, T + 5000, T + 8000)], [traceTurn(0, 1, 6, T, 10_000)]);
	const untimed = trace([llm(2, T + 1000, T + 4000), llm(4, T + 5000, T + 8000)], [traceTurn(0, 1, 6, T, 10_000)]);

	it("adds the provider row above the model calls only for sessions with timing", () => {
		const lanes = overviewLanes(true);
		expect([hasProviderTiming(timed), hasProviderTiming(untimed), lanes.map((l) => l.lane), lanes[1].label, overviewLanes().some((l) => l.lane === "provider")]).toEqual([
			true, false, ["turns", "provider", "llm", "tools", "agents"], "Provider", false,
		]);
		for (let i = 1; i < lanes.length; i++) expect(lanes[i].y0).toBeGreaterThan(lanes[i - 1].y1);
		expect(overviewLanes(false)).toEqual(overviewLanes());
	});

	it("puts each timed call on the provider row, from its request to its end, under its model call's key", () => {
		const scale = scaleOf(timed);
		const items = layoutOverview(timed, scale, overviewLanes(true));
		const provider = items.filter((i) => i.lane === "provider");
		expect([provider.map((i) => i.key), provider[0].phases?.ttft]).toEqual([["l:s:2"], 980]);
		expect(provider[0].x0).toBeCloseTo(scale.x(T + 1020));
		expect(provider[0].x1).toBeCloseTo(scale.x(T + 4000));
		const hit = hitTest(items, (provider[0].x0 + provider[0].x1) / 2, (provider[0].y0 + provider[0].y1) / 2);
		expect([hit?.lane, hit?.record?.seq, layoutOverview(timed, scale, overviewLanes()).some((i) => i.lane === "provider")]).toEqual(["provider", 2, false]);
	});
});

describe("replay", () => {
	const go = (state: ReplayState, action: Parameters<typeof replayReducer>[1]) => replayReducer(state, action);

	it("sweeps at the chosen speed and pauses at the end", () => {
		let s = initialReplay(60_000);
		expect(s).toEqual({ status: "stopped", speed: 10, position: 0, duration: 60_000 });
		expect((s = go(s, { type: "tick", dt: 1000 })).position).toBe(0);
		expect((s = go(go(s, { type: "play" }), { type: "tick", dt: 1000 })).position).toBe(10_000);
		expect((s = go(go(s, { type: "speed", speed: 60 }), { type: "tick", dt: 1000 }))).toMatchObject({ position: 60_000, status: "paused" });
		expect(go(s, { type: "play" }).position).toBe(0);
	});

	it("pauses, toggles, scrubs, and stops", () => {
		let s = go(go(initialReplay(10_000), { type: "play" }), { type: "toggle" });
		expect([s.status, go(s, { type: "tick", dt: 500 }).position]).toEqual(["paused", 0]);
		expect((s = go(s, { type: "seek", position: 99_999 })).position).toBe(10_000);
		expect((s = go(s, { type: "seek", position: -5 })).position).toBe(0);
		expect((s = go(s, { type: "toggle" })).status).toBe("playing");
		expect((s = go(s, { type: "stop" }))).toMatchObject({ status: "stopped", position: 0 });
		expect(go(s, { type: "seek", position: 400 })).toMatchObject({ status: "paused", position: 400 });
	});

	it("steps from stop to stop with reduced motion", () => {
		const stops = [0, 100, 450, 900];
		let s = go(initialReplay(1000), { type: "play" });
		expect([(s = go(s, { type: "step", stops })).position, (s = go(s, { type: "step", stops })).position]).toEqual([100, 450]);
		expect((s = go(go(s, { type: "step", stops }), { type: "step", stops }))).toMatchObject({ position: 1000, status: "paused" });
		expect([currentStop(stops, 449), currentStop(stops, 450), currentStop(stops, -1), go(s, { type: "duration", duration: 500 }).position]).toEqual([1, 2, -1, 500]);
	});
});

describe("record kinds", () => {
	it("sorts tools into the palette's families with short badges", () => {
		const cases: [string, string, string][] = [
			["bash", "shell", "BASH"], ["powershell", "shell", "PWSH"], ["read", "read", "READ"], ["grep", "read", "GREP"], ["find", "read", "FIND"], ["ls", "read", "LS"],
			["glob", "read", "GLOB"], ["web_fetch", "read", "WEB"], ["web_search", "read", "WEB"], ["edit", "write", "EDIT"], ["write", "write", "WRITE"], ["apply_patch", "write", "PATCH"],
			["codemode", "write", "CODE"], ["Agent", "agent", "AGENT"], ["SubagentWorkflow", "agent", "FLOW"], ["mcp__github__create_issue", "other", "MCP"], ["mcp__exa__web_search_exa", "read", "WEB"], ["todo_write", "other", "TOOL"],
		];
		for (const [name, family, badge] of cases) {
			const r = tool(1, name, T, T + 1);
			expect([name, recordFamily(r), recordBadge(r)]).toEqual([name, family, badge]);
		}
		expect([
			toolFamily("Bash"), recordBadge(llm(1, T, T + 1)), recordGlyph(tool(1, "grep", T, T)), recordGlyph(tool(1, "mcp__github__create_issue", T, T)),
			recordGlyph(llm(1, T, T)), showsToolName(tool(1, "read", T, T)), showsToolName(tool(1, "mcp__github__create_issue", T, T)),
			recordKey("s", tool(4, "bash", T, T)), recordSummary(llm(1, T, T, { error: "overloaded" })), recordSummary(llm(1, T, T, { toolCalls: 2 })),
		]).toEqual(["shell", "LLM", "search", "mcp", "model", false, true, "t:s:c4-bash", "overloaded", "2 tool calls"]);
		expect(cacheHit(llm(1, T, T))).toBeCloseTo(0.75);
	});

	it("formats elapsed times, spans, gaps, and costs densely", () => {
		expect([
			formatElapsed(62_345), formatElapsed(3_723_000), formatElapsed(400), formatClock(3_720_000),
			formatSpan(840), formatSpan(3_420), formatSpan(65_000), formatSpan(undefined),
			formatGap(47 * 60_000), formatGap(150 * 60_000), formatFineCost(0.0123), formatFineCost(0),
			middleTruncate("/home/me/code/pi-extensions/services/pika/web", 20), middleTruncate("/short", 20),
		]).toEqual(["+1:02.3", "+1:02:03", "+0:00.4", "1:02:00", "840ms", "3.4s", "1m 05s", "—", "47 min", "2.5 h", "$0.012", "", "/home/me…es/pika/web", "/short"]);
	});
});

describe("ledger rows", () => {
	const turns = [traceTurn(0, 1, 5, T, 20_000), traceTurn(1, 6, 9, T + 60_000, 20_000)];
	const records: TraceRecord[] = [
		llm(2, T + 1000, T + 2000, { toolCalls: 2 }), tool(2, "bash", T + 2000, T + 5000, { isError: true, summary: "npm test" }),
		tool(2, "read", T + 2000, T + 2100, { summary: "src/api.ts" }), llm(4, T + 6000, T + 7000, { text: "Done." }),
		{ ...llm(7, T + 61_000, T + 62_000), turn: 1 }, { ...tool(7, "Agent", T + 62_000, T + 70_000, { summary: "worker: Fix tests", childSessionId: "child" }), turn: 1 },
	];
	const ledger = (extra: Partial<LedgerInput> = {}) => buildLedger({ trace: trace(records, turns), turnOverrides: new Map(), expanded: new Set(), childTrace: () => undefined, ...extra });

	it("groups records under turn headers and names the tools each model call made", () => {
		const rows = ledger();
		expect(rows.map((r) => (r.type === "turn" ? `#${r.turn.index}` : r.type === "record" ? r.key : r.type))).toEqual(["#0", "l:s:2", "t:s:c2-bash", "t:s:c2-read", "l:s:4", "#1", "l:s:7", "t:s:c7-Agent"]);
		expect([rows[1].type === "record" && rows[1].calls, rows[0].type === "turn" && rows[0].window, rows[7].type === "record" && rows[7].children.map((c) => c.sessionId)]).toEqual([["bash", "read"], w(T, T + 20_000), ["child"]]);
	});

	it("collapses turns, and expands all of 40 or fewer but only the last three of more", () => {
		expect(ledger({ turnOverrides: new Map([[0, false]]) }).map((r) => r.key)).toEqual(["turn:s:0", "turn:s:1", "l:s:7", "t:s:c7-Agent"]);
		expect([[0, 40], [0, 41], [37, 41], [38, 41], [40, 41]].map(([i, n]) => defaultTurnExpanded(i, n))).toEqual([true, false, false, true, true]);
	});

	it("filters by text, family, errors, and time range, showing matches even in collapsed turns", () => {
		const keys = (input: Partial<LedgerInput>) => ledger({ turnOverrides: new Map([[0, false]]), ...input }).flatMap((r) => (r.type === "record" ? [r.key] : []));
		expect([
			keys({ filter: { ...NO_FILTER, text: "npm" } }), keys({ filter: { ...NO_FILTER, text: "READ api" } }),
			keys({ filter: { ...NO_FILTER, families: ["llm"] } }), keys({ filter: { ...NO_FILTER, errorsOnly: true } }),
			keys({ range: w(T + 60_000, T + 61_500) }), ledger({ filter: { ...NO_FILTER, text: "worker" } }).map((r) => r.key),
		]).toEqual([["t:s:c2-bash"], ["t:s:c2-read"], ["l:s:2", "l:s:4", "l:s:7"], ["t:s:c2-bash"], ["l:s:7"], ["turn:s:1", "t:s:c7-Agent"]]);
	});

	it("expands a subagent into its child's records, lazily, with a depth limit", () => {
		const key = "t:s:c7-Agent";
		const expanded = new Set([key]);
		expect(ledger({ expanded }).at(-1)).toMatchObject({ type: "status", status: "loading", sessionId: "child", depth: 1 });
		const child = trace([llm(1, T + 63_000, T + 64_000), tool(1, "read", T + 64_000, T + 64_100)], [], { sessionId: "child", startedAt: T + 62_000 });
		const nested = ledger({ expanded, childTrace: () => ({ status: "success", data: child }) }).filter((r) => r.type === "record" && r.depth === 1);
		expect([nested.map((r) => r.key), nested.every((r) => r.type === "record" && r.sessionId === "child")]).toEqual([[`${key}>l:child:1`, `${key}>t:child:c1-read`], true]);
		expect(ledger({ expanded, ancestors: ["s", "child"] }).at(-1)).toMatchObject({ type: "status", status: "deep" });
		expect(ledger({ expanded, childTrace: () => ({ status: "error", error: new Error("x") }) }).at(-1)).toMatchObject({ type: "status", status: "error" });
	});

	it("lists a workflow's children as their own expandable rows", () => {
		const children = ["w1", "w2"].map((id, i) => traceChild(id, { parentToolCallId: "wf", agentType: "reviewer", description: `Review ${i}`, startedAt: T + i, lastAt: T + 10 + i, entryCount: 4 }));
		const t = trace([llm(2, T + 1000, T + 2000), { ...tool(2, "SubagentWorkflow", T + 2000, T + 9000), callId: "wf" }], [turns[0]], { children });
		expect(ledger({ trace: t, expanded: new Set(["t:s:wf", "t:s:wf>w2"]) }).slice(3).map((r) => `${r.type}:${r.key}`)).toEqual(["child:t:s:wf>w1", "child:t:s:wf>w2", "status:t:s:wf>w2>status"]);
	});

	it("finds the row for a deep-linked seq", () => {
		const rows = ledger();
		const withResult = ledger({ trace: trace([records[0], { ...(records[1] as TraceToolRecord), resultSeq: 3 }], [turns[0]]) });
		expect([rows[rowForSeq(rows, 2)]?.key, withResult[rowForSeq(withResult, 3)]?.key, rows[rowForSeq(rows, 6)]?.key, rows[rowForSeq(rows, 5)]?.key]).toEqual(["l:s:2", "t:s:c2-bash", "turn:s:1", "l:s:4"]);
	});
});

describe("trace normalization", () => {
	it("fills what the server omits: tool names, turn starts, and session bounds", () => {
		const raw = {
			sessionId: "s",
			turns: [{ ...traceTurn(0, 1, 3, T, 5000), at: undefined }, { ...traceTurn(1, 4, 6, T, 1000), at: undefined }],
			records: [llm(2, T + 1000, T + 2000), { ...tool(2, "bash", T + 2000, T + 4000), name: undefined }],
		} as unknown as SessionTrace;
		const normalized = normalizeTrace(raw);
		const rec = normalized.records[1] as TraceToolRecord;
		expect([normalized.turns.map((t) => t.at), rec.name, toolName(rec), recordName(rec), recordBadge(rec)]).toEqual([[T + 1000, T + 6000], undefined, "tool", "tool", "TOOL"]);
		expect(normalized).toMatchObject({ startedAt: T + 1000, lastAt: T + 7000, children: [] });
		expect(normalizeTrace(normalized)).toEqual(normalized);
	});
});

describe("missing times", () => {
	it("places a just-spawned child, which has no times yet, on its Agent call, and skips one without a call", () => {
		const value = trace(
			[llm(2, T, T + 2000), tool(2, "Agent", T + 2000, T + 9000, { callId: "call_agent" }), { ...tool(4, "Agent", T + 9500, T + 9500, { callId: "call_running" }), end: undefined, durationMs: undefined }],
			[traceTurn(0, 1, 5, T, 9000)],
			{ children: [traceChild("done", { parentToolCallId: "call_agent", startedAt: T + 2500, lastAt: T + 8000, entryCount: 4 }), traceChild("new", { parentToolCallId: "call_running" }), traceChild("orphan")] },
		);
		expect(value.children.map((c) => childSpan(value, c))).toEqual([w(T + 2500, T + 8000), w(T + 9500, T + 9500), { start: undefined, end: undefined }]);
		const items = layoutOverview(value, scaleOf(value), overviewLanes());
		expect(items.filter((i) => i.lane === "agents").map((i) => i.childId)).toEqual(["done", "new"]);
		expect(items.every((i) => [i.x0, i.x1, i.y0, i.y1].every(Number.isFinite))).toBe(true);
	});

	it("draws no turn without a start and keeps a session without any time drawable", () => {
		const normalized = normalizeTrace({ sessionId: "s", turns: [{ ...traceTurn(0, 1, 2, T, 0), at: undefined }], records: [{ ...tool(1, "bash", T, T), start: undefined, end: undefined, durationMs: undefined }], children: [traceChild("c")] });
		expect([normalized.startedAt, normalized.lastAt, normalized.turns[0].at, layoutOverview(normalized, scaleOf(normalized, 800), overviewLanes())]).toEqual([undefined, undefined, undefined, []]);
		const rows = buildLedger({ trace: normalized, turnOverrides: new Map(), expanded: new Set(), childTrace: () => undefined });
		expect([rows.map((r) => r.type), rows[0].type === "turn" && rows[0].window]).toEqual([["turn", "record"], undefined]);
	});

	it("maps an unknown time to the axis start instead of throwing", () => {
		const scale = makeScale(foldGaps([w(T, T + 1000), w(T + 10 * GAP_MS, T + 10 * GAP_MS + 1000)]), 600);
		for (const bad of [Number.NaN, undefined as unknown as number, Number.POSITIVE_INFINITY]) expect([scale.x(bad), scale.position(bad), scale.timeAt(bad)]).toEqual([0, 0, T]);
	});

	it("sorts children without a start last, and gives a call's unlisted child no invented times", () => {
		const value = trace([tool(2, "Agent", T, T + 100, { callId: "call", childSessionId: "unlisted" })], [traceTurn(0, 1, 3, T, 100)], {
			children: [traceChild("late", { parentToolCallId: "call" }), traceChild("early", { parentToolCallId: "call", startedAt: T + 10, lastAt: T + 50, entryCount: 2 })],
		});
		const rows = buildLedger({ trace: value, turnOverrides: new Map(), expanded: new Set(["t:s:call"]), childTrace: () => undefined });
		expect(rows.flatMap((r) => (r.type === "child" ? [[r.child.sessionId, r.child.startedAt]] : []))).toEqual([["early", T + 10], ["unlisted", undefined], ["late", undefined]]);
	});

	it("normalizes and lays out 200,000 records without spreading them into arguments", () => {
		const normalized = normalizeTrace({ sessionId: "big", turns: [], records: Array.from({ length: 200_000 }, (_, i) => llm(i, T + i * 10, T + i * 10 + 5)), children: [] });
		expect([normalized.startedAt, normalized.lastAt]).toEqual([T, T + 199_999 * 10 + 5]);
		expect(() => layoutOverview(normalized, scaleOf(normalized, 1200), overviewLanes())).not.toThrow();
	});
});

describe("the fake server's trace", () => {
	it("derives records, summaries, timings, and children from entries", () => {
		const entries = [
			entry(0, header("s1")), entry(1, userMessage("Go")),
			entry(2, assistantMessage([
				{ type: "thinking", thinking: "hm" }, toolCall("a", "bash", { command: "npm test\nnpm run build" }), toolCall("b", "read", { path: "src/a.ts", offset: 10, limit: 5 }),
				toolCall("c", "grep", { pattern: "foo", path: "src" }), toolCall("d", "Agent", { subagent_type: "worker", description: "Fix", prompt: "…" }), toolCall("e", "mcp__gh__issue", { title: "Bug\u0007 here", n: 1 }),
			], 2000, { durationMs: 1500 })),
			entry(3, toolResultMessage("a", "bash", "boom", { isError: true, at: 5000 })), entry(4, toolResultMessage("b", "read", "x", { at: 2100 })),
		];
		const detail = summary("s1", { children: [{ ...summary("kid", { parentSessionId: "s1", link: { kind: "subagent", agentType: "worker" } }), parentToolCallId: "d" }] });
		const t = traceOf({ detail, entries, turns: [turn(0, 1, 4)] });
		const [model, ...tools] = t.records;
		expect(model).toMatchObject({ kind: "llm", seq: 2, turn: 0, thinking: true, toolCalls: 5, input: 1200, cacheRead: 8000 });
		expect(model.kind === "llm" && model.end! - model.start!).toBe(1500);
		expect(tools.map((r) => r.kind === "tool" && r.summary)).toEqual(["npm test", "src/a.ts:10-14", "foo in src", "worker: Fix", "Bug  here"]);
		expect(tools[0]).toMatchObject({ resultSeq: 3, isError: true, outputSize: 4 });
		expect(tools[2]).not.toHaveProperty("end");
		expect(tools[3]).toMatchObject({ childSessionId: "kid" });
		expect(t.children).toMatchObject([{ sessionId: "kid", parentToolCallId: "d", agentType: "worker", kind: "subagent" }]);
	});
});

describe("superagent tickets in the trace", () => {
	const main = traceOf(ticketFamily()[0]);

	it("packs concurrent children into separate rows, caps them, and keeps a lone child on one row", () => {
		const packing = packChildren(main);
		expect([packing.rows, packing.overflow, [...packing.rowOf.values()].sort()]).toEqual([3, 0, [0, 1, 2]]);
		const items = layoutOverview(main, scaleOf(main, 1200), overviewLanes(false, packing.rows)).filter((i) => i.lane === "agents");
		expect([new Set(items.map((i) => i.y0)).size, items.map((i) => i.childId).sort(), items.find((i) => i.childId === "tk2")!.end]).toEqual([3, ["tk1", "tk2", "tk3"], Date.parse(iso(420_000))]);
		const kid = (id: string, start: number, end: number) => traceChild(id, { startedAt: T + start, lastAt: T + end, entryCount: 1, title: id });
		expect(packChildren({ records: [], children: [0, 1, 2, 3, 4, 5].map((i) => kid(`k${i}`, i, 100)) })).toMatchObject({ rows: MAX_AGENT_ROWS, overflow: 2 });
		expect(packChildren({ records: [], children: [kid("a", 0, 10), kid("b", 10, 20)] }).rows).toBe(1);
		expect(overviewLanes(false, 1)).toEqual(overviewLanes());
		expect(overviewLanes(false, 1).at(-1)).toMatchObject({ y0: 68, y1: 84 });
	});

	it("treats ticket_create as an agent-spawning tool and nests its child, which ran past the call", () => {
		const call = main.records.find((r): r is TraceToolRecord => r.kind === "tool" && r.callId === "tc2")!;
		const kid = main.children.find((c) => c.sessionId === "tk2")!;
		expect([toolFamily("ticket_create"), recordBadge(call), call.childSessionId, toolFamily("ticket_status"), kid.ticket, childRanPast(call, kid), backgroundLabel(childRanPast(call, kid)!)]).toEqual([
			"agent", "TICKET", "tk2", "other", { id: 2, branch: "pi/2-add-retries", title: "Add retries" }, 420_000 - CALLS_RETURN, "background · ran 6m 57s after the call returned",
		]);
		const key = recordKey(MAIN, call);
		const rows = buildLedger({ trace: main, turnOverrides: new Map(), expanded: new Set([key]), childTrace: () => ({ status: "pending" }) });
		const idx = rows.findIndex((r) => r.key === key);
		expect(rows.slice(idx, idx + 2)).toMatchObject([{ type: "record", children: [{ sessionId: "tk2" }], expanded: true }, { type: "status", status: "loading", sessionId: "tk2", depth: 1 }]);
	});

	it("labels report turns by ticket and kind, a batch as one, and leaves relay turns alone", () => {
		const [, single, batch, , relay] = main.turns;
		expect([
			turnStart(single), turnStart(batch).label, turnReports(batch).map((r) => `${r.ticketId}:${r.kind}:${reportTone(r.kind)}`),
			turnStart(relay), turnStart({ index: 0, customType: "herder:prompt" }).label, reportTone("merge-refused"),
			turnReports({ customType: "superagent-report", userText: BATCH_REPORT }).length,
		]).toEqual([
			{ glyph: "branch", label: "Ticket #1 ready" }, "2 ticket reports", ["2:question:attention", "3:merged:settled"],
			{ glyph: "relay", label: "Relay message" }, "Extension message", "failure", 2,
		]);
	});

	it("validates ticket data defensively", () => {
		expect(linkTicket({ kind: "subagent", superagent: { ticketId: 4, branch: "pi/4", title: " T\n " } })).toEqual({ id: 4, branch: "pi/4", title: "T" });
		for (const superagent of [{ ticketId: "4" }, { ticketId: 0 }, { ticketId: 1.5 }, [4], null, "x", { ticketId: 2e9 }]) expect(linkTicket({ kind: "subagent", superagent })).toBeUndefined();
		expect([
			linkTicket({ kind: "subagent", superagent: { ticketId: 5, branch: "b".repeat(300), title: 7 } }),
			linkTicket({ kind: "subagent", superagent: { ticketId: 5, title: "t".repeat(300) } })?.title?.length,
			traceTicket({ ticket: { id: -1 } as never }),
			reportsFromDetails({ batch: [{ ticketId: 2, kind: "ready", title: "A" }, { ticketId: "x", kind: "ready" }, { ticketId: 3, kind: "BAD" }] }),
			reportsFromDetails({ nothing: true }),
		]).toEqual([{ id: 5 }, 200, undefined, [{ ticketId: 2, kind: "ready", title: "A" }], undefined]);
	});
});
