import { describe, expect, it } from "vitest";
import type { SessionTrace, TraceChild, TraceRecord } from "../src/lib/types";
import { type Breakdown, betweenCalls, buildBreakdown } from "../src/trace/breakdown";

const T = 1_000_000;
const zeroTok = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const llm = (seq: number, start: number, end: number, model = "claude-opus-5-5"): TraceRecord => ({
	kind: "llm",
	seq,
	turn: 0,
	start: T + start,
	end: T + end,
	model,
	...zeroTok,
	cost: 0,
});
const tool = (
	seq: number,
	name: string,
	start: number,
	end: number | undefined,
	extra: Partial<Extract<TraceRecord, { kind: "tool" }>> = {},
): TraceRecord => ({
	kind: "tool",
	seq,
	turn: 0,
	callId: `c${seq}`,
	name,
	start: T + start,
	...(end === undefined ? {} : { end: T + end }),
	isError: false,
	...extra,
});
const child = (sessionId: string, parentToolCallId: string | undefined, extra: Partial<TraceChild> = {}): TraceChild => ({
	sessionId,
	...(parentToolCallId ? { parentToolCallId } : {}),
	kind: "subagent",
	entryCount: 4,
	tokens: zeroTok,
	cost: 0,
	title: sessionId,
	...extra,
});
const session = (sessionId: string, records: TraceRecord[], at: number, duration: number, children: TraceChild[] = []): SessionTrace => ({
	sessionId,
	startedAt: T + at,
	lastAt: T + at + duration,
	records,
	children,
	turns: [
		{
			index: 0,
			startSeq: 1,
			endSeq: 99,
			at: T + at,
			durationMs: duration,
			userText: "",
			modelCalls: 0,
			toolCalls: 0,
			toolErrors: 0,
			cost: 0,
			tokens: zeroTok,
		},
	],
});
const shape = (b: Breakdown) =>
	Object.fromEntries(b.families.map((f) => [f.family, [f.ms, ...f.items.map((i) => `${i.name}:${i.count}:${i.ms}`)]]));
const bd = (
	trace: SessionTrace,
	mode: "one" | "split",
	traces?: [string, SessionTrace][],
	extra: Partial<Parameters<typeof buildBreakdown>[0]> = {},
) => buildBreakdown({ trace, mode, ...(traces ? { traces: new Map(traces) } : {}), ...extra });

const worker = child("c1", "c3", { agentType: "worker", startedAt: T + 5000, lastAt: T + 15_000 });
const root = session(
	"root",
	[llm(1, 0, 2000), tool(2, "bash", 2000, 5000), tool(3, "Agent", 5000, 15_000), llm(4, 15_000, 16_000, "gpt-6-astra")],
	0,
	17_000,
	[worker],
);
const workerTrace = session("c1", [llm(1, 5100, 8000, "deepseek-flash"), tool(2, "read", 8000, 9000)], 5000, 10_000);

describe("time breakdown", () => {
	it("counts a subagent as one Subagent stop by its type, for as long as its call ran", () => {
		const b = bd(root, "one", [["c1", workerTrace]]);
		expect([shape(b), b.between, b.ms, b.count, b.sessions]).toEqual([
			{ llm: [3000, "claude-opus-5-5:1:2000", "gpt-6-astra:1:1000"], shell: [3000, "bash:1:3000"], agent: [10_000, "worker:1:10000"] },
			1000,
			17_000,
			4,
			1,
		]);
	});
	it("splits a subagent into its own calls' kinds, with the time between them", () => {
		const b = bd(root, "split", [["c1", workerTrace]]);
		expect([shape(b), b.between, b.ms, b.sessions]).toEqual([
			{
				llm: [5900, "deepseek-flash:1:2900", "claude-opus-5-5:1:2000", "gpt-6-astra:1:1000"],
				shell: [3000, "bash:1:3000"],
				read: [1000, "read:1:1000"],
			},
			7100,
			17_000,
			2,
		]);
	});
	it("keeps a subagent whose trace has not loaded as one Subagent stop", () => {
		const b = bd(root, "split", []);
		expect([shape(b).agent, b.sessions]).toEqual([[10_000, "worker:1:10000"], 1]);
	});
	it("splits a workflow only once every agent it ran has loaded, and names it by its tool until then", () => {
		const parent = session("p", [tool(1, "SubagentWorkflow", 0, 4000)], 0, 4000, [
			child("w1", "c1", { agentType: "reviewer" }),
			child("w2", "c1", { agentType: "reviewer" }),
		]);
		const [w1, w2] = [session("w1", [llm(1, 100, 1100)], 100, 1000), session("w2", [llm(1, 200, 3200)], 200, 3000)];
		const both = bd(parent, "split", [
			["w1", w1],
			["w2", w2],
		]);
		expect([shape(bd(parent, "split", [["w1", w1]])), shape(both), both.sessions]).toEqual([
			{ agent: [4000, "SubagentWorkflow:1:4000"] },
			{ llm: [4000, "claude-opus-5-5:2:4000"] },
			3,
		]);
	});
	it("goes all the way down, and counts each session once", () => {
		const middle = session("c1", [llm(1, 5100, 6000), tool(2, "Agent", 6000, 9000)], 5000, 10_000, [
			child("n1", "c2", { agentType: "recon" }),
		]);
		const leaf = session("n1", [tool(1, "grep", 6100, 8100)], 6000, 3000);
		const cyclic = session("n1", [tool(1, "Agent", 6100, 8100)], 6000, 3000, [child("root", "c1")]);
		const b = bd(root, "split", [
			["c1", middle],
			["n1", leaf],
		]);
		expect([
			shape(b).read,
			shape(b).agent,
			b.sessions,
			bd(root, "split", [
				["c1", middle],
				["n1", cyclic],
				["root", root],
			]).sessions,
		]).toEqual([[2000, "grep:1:2000"], undefined, 3, 3]);
	});
	it("counts subagents no call ran, such as Herder steps, for as long as they ran", () => {
		const orch = session("o", [llm(1, 0, 500)], 0, 8000, [
			child("s1", undefined, { kind: "herder-step", agentType: "implementer", startedAt: T + 1000, lastAt: T + 6000 }),
		]);
		expect([
			shape(bd(orch, "one")).agent,
			shape(bd(orch, "split", [["s1", session("s1", [tool(1, "edit", 1000, 3000)], 1000, 5000)]])),
		]).toEqual([[5000, "Herder step:1:5000"], { llm: [500, "claude-opus-5-5:1:500"], write: [2000, "edit:1:2000"] }]);
	});
	it("names MCP tools by server, and counts running tools up to now and untimed model calls as time between calls", () => {
		const live = session(
			"l",
			[tool(1, "mcp__github__create_issue", 0, 1000), llm(2, 1000, 1000), tool(3, "bash", 2000, undefined)],
			0,
			3000,
		);
		const b = bd(live, "one", undefined, { now: T + 5000 });
		expect([
			b.families.find((f) => f.family === "other")?.items[0].label,
			shape(b).shell,
			shape(b).llm,
			b.untimed,
			shape(bd(live, "one")).shell,
		]).toEqual(["github · create_issue", [3000, "bash:1:3000"], [0, "claude-opus-5-5:1:0"], 1, [1000, "bash:1:1000"]]);
	});
	it("counts only what ran in a selected range, and the part of a call that crosses its edge", () => {
		const window = { start: T + 4000, end: T + 10_000 };
		const grouped = bd(root, "one", [["c1", workerTrace]], { window });
		const split = bd(root, "split", [["c1", workerTrace]], { window });
		expect([shape(grouped), grouped.between, grouped.count, grouped.ms]).toEqual([
			{ shell: [1000, "bash:1:1000"], agent: [5000, "worker:1:5000"] },
			0,
			2,
			6000,
		]);
		expect([shape(split), split.between, split.ms, split.sessions]).toEqual([
			{ llm: [2900, "deepseek-flash:1:2900"], shell: [1000, "bash:1:1000"], read: [1000, "read:1:1000"] },
			1100,
			6000,
			2,
		]);
	});
	it("opens no subagent that ran outside the range, and counts nothing in a range without calls", () => {
		const early = bd(root, "split", [["c1", workerTrace]], { window: { start: T, end: T + 1000 } });
		const after = bd(root, "one", undefined, { window: { start: T + 20_000, end: T + 30_000 } });
		const orch = session("o", [], 0, 8000, [child("s1", undefined, { kind: "herder-step", startedAt: T + 1000, lastAt: T + 6000 })]);
		expect([
			shape(early),
			early.sessions,
			after.families,
			after.count,
			after.between,
			after.ms,
			shape(bd(orch, "one", undefined, { window: { start: T + 5000, end: T + 8000 } })).agent,
		]).toEqual([{ llm: [1000, "claude-opus-5-5:1:1000"] }, 1, [], 0, 0, 0, [1000, "Herder step:1:1000"]]);
	});
	it("counts time between calls once when calls overlap, and only inside turns", () => {
		const parallel = session("p", [tool(1, "read", 0, 1000), tool(2, "read", 500, 1500)], 0, 2000);
		const b = bd(parallel, "one");
		expect([betweenCalls(parallel), shape(b).read, b.ms, betweenCalls({ ...parallel, lastAt: T + 60_000 })]).toEqual([
			500,
			[2000, "read:2:2000"],
			2500,
			500,
		]);
	});
});
