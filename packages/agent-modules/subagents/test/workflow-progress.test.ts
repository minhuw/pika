import { describe, expect, it } from "vitest";
import type { WorkflowMeta } from "../src/workflow/meta.js";
import {
	buildPhaseGroups,
	collapse,
	displayState,
	elapsedMs,
	footerPhaseLabel,
	formatDuration,
	gerund,
	header,
	isLive,
	sizeWarning,
	stats,
	type WorkflowAgentEntry,
	type WorkflowEntry,
} from "../src/workflow/progress.js";

const agentEntry = (partial: Partial<WorkflowAgentEntry> & { index: number }): WorkflowAgentEntry => ({
	type: "workflow_agent",
	label: `agent-${partial.index}`,
	phaseIndex: 0,
	state: "start",
	...partial,
});

const unphasedEntry = (index: number, partial: Partial<WorkflowAgentEntry> = {}): WorkflowAgentEntry => ({
	...agentEntry({ index, ...partial }),
	phaseIndex: undefined,
	phaseTitle: undefined,
});

describe("collapse", () => {
	it("keeps last entry per index, sorts by index, accumulates logs and indexes phase titles", () => {
		const { agents } = collapse([
			agentEntry({ index: 0, state: "start", label: "first" }),
			agentEntry({ index: 0, state: "done", label: "first", resultPreview: "ok" }),
		]);
		expect(agents).toHaveLength(1);
		expect(agents[0]).toMatchObject({ state: "done", resultPreview: "ok" });

		expect(collapse([agentEntry({ index: 2 }), agentEntry({ index: 0 }), agentEntry({ index: 1 })]).agents.map((a) => a.index)).toEqual([
			0, 1, 2,
		]);

		const { logs, phaseTitles } = collapse([
			{ type: "workflow_log", message: "first" },
			{ type: "workflow_phase", index: 0, title: "Scan" },
			{ type: "workflow_log", message: "second" },
			{ type: "workflow_phase", index: 1, title: "Verify" },
		]);
		expect(logs).toEqual(["first", "second"]);
		expect([phaseTitles.get(0), phaseTitles.get(1)]).toEqual(["Scan", "Verify"]);
	});
});

describe("displayState & isLive", () => {
	it.each<[string, Partial<WorkflowAgentEntry>, boolean, string]>([
		["done wins outright", { state: "done" }, true, "done"],
		["done even after run stops", { state: "done" }, false, "done"],
		["error + skipped", { state: "error", skipped: true }, true, "skipped"],
		["skipped beats blocked", { state: "error", skipped: true, blocked: true }, true, "skipped"],
		["error + blocked", { state: "error", blocked: true }, true, "blocked"],
		["bare error", { state: "error" }, true, "failed"],
		["live but run stopped", { state: "progress" }, false, "interrupted"],
		["queued with no start", { state: "start", queuedAt: 5 }, true, "queued"],
		["queued then started", { state: "start", queuedAt: 5, startedAt: 6 }, true, "running"],
		["no queuedAt at all", { state: "progress" }, true, "running"],
	])("%s", (_name, partial, active, expected) => {
		expect(displayState(agentEntry({ index: 0, ...partial }), active)).toBe(expected);
	});

	it.each([
		["start", true],
		["progress", true],
		["done", false],
		["error", false],
	] as const)("isLive(%s) === %s", (state, expected) => {
		expect(isLive(agentEntry({ index: 0, state }))).toBe(expected);
	});
});

describe("buildPhaseGroups", () => {
	it("titles, orders, and collapses phased and unphased entries", () => {
		expect(
			buildPhaseGroups([{ type: "workflow_phase", index: 0, title: "Scan" }, agentEntry({ index: 0, phaseIndex: 0 })]).map((g) => g.title),
		).toEqual(["Scan"]);
		expect(buildPhaseGroups([agentEntry({ index: 0, phaseIndex: 3 })])[0].title).toBe("Phase 3");

		const unphased = buildPhaseGroups([unphasedEntry(0), unphasedEntry(1)]);
		expect(unphased).toHaveLength(1);
		expect(unphased[0]).toMatchObject({ title: "Agents", totalCount: 2 });

		const unphasedWithMeta = buildPhaseGroups([unphasedEntry(0)], [{ title: "Scan" }]);
		expect(unphasedWithMeta.map((g) => g.title)).toEqual(["Scan", "Agents"]);
		expect(unphasedWithMeta[1].totalCount).toBe(1);

		const ordered = buildPhaseGroups([
			{ type: "workflow_phase", index: 1, title: "Verify" },
			{ type: "workflow_phase", index: 0, title: "Scan" },
			agentEntry({ index: 0, phaseIndex: 1 }),
			agentEntry({ index: 1, phaseIndex: 0 }),
		]);
		expect(ordered.map((g) => g.title)).toEqual(["Scan", "Verify"]);
	});

	it("merges declared meta.phases by prefix/case/whitespace without double-consuming and appends undeclared", () => {
		const unseen = buildPhaseGroups(
			[{ type: "workflow_phase", index: 0, title: "Scan" }, agentEntry({ index: 0 })],
			[{ title: "Scan" }, { title: "Verify" }],
		);
		expect(unseen.map((g) => [g.title, g.status])).toEqual([
			["Scan", "running"],
			["Verify", "not-started"],
		]);

		for (const [observed, declared] of [
			["Review changed files", "Review"],
			["Review", "Review changed files"],
			["  scan  ", "Scan"],
		]) {
			const g = buildPhaseGroups([{ type: "workflow_phase", index: 0, title: observed }, agentEntry({ index: 0 })], [{ title: declared }]);
			expect(g).toHaveLength(1);
			expect(g[0].totalCount).toBe(1);
		}

		const noDouble = buildPhaseGroups(
			[{ type: "workflow_phase", index: 0, title: "Scan" }, agentEntry({ index: 0 })],
			[{ title: "Scan" }, { title: "Sc" }],
		);
		expect(noDouble.map((g) => [g.status, g.totalCount])).toEqual([
			["running", 1],
			["not-started", 0],
		]);

		const extra = buildPhaseGroups(
			[
				{ type: "workflow_phase", index: 0, title: "Scan" },
				{ type: "workflow_phase", index: 1, title: "Improvise" },
				agentEntry({ index: 0, phaseIndex: 0 }),
				agentEntry({ index: 1, phaseIndex: 1 }),
			],
			[{ title: "Scan" }],
		);
		expect(extra.map((g) => g.title)).toEqual(["Scan", "Improvise"]);
	});

	it("summarizes status, doneCount, tokens, and wall-clock duration", () => {
		expect(buildPhaseGroups([agentEntry({ index: 0, state: "done" }), agentEntry({ index: 1, state: "done" })])[0]).toMatchObject({
			status: "done",
			doneCount: 2,
		});
		expect(buildPhaseGroups([agentEntry({ index: 0, state: "done" }), agentEntry({ index: 1, state: "error" })])[0].status).toBe("failed");
		expect(buildPhaseGroups([agentEntry({ index: 0, state: "done" }), agentEntry({ index: 1, state: "progress" })])[0].status).toBe(
			"running",
		);
		expect(buildPhaseGroups([agentEntry({ index: 0, tokens: 100 }), agentEntry({ index: 1, tokens: 250 })])[0].tokens).toBe(350);
		expect(
			buildPhaseGroups([
				agentEntry({ index: 0, startedAt: 1000, lastProgressAt: 3000 }),
				agentEntry({ index: 1, startedAt: 1500, lastProgressAt: 4000 }),
			])[0].durationMs,
		).toBe(3000);
		expect(buildPhaseGroups([agentEntry({ index: 0, queuedAt: 5 })])[0].durationMs).toBe(0);
	});
});

describe("stats", () => {
	it("computes started, running, total, complete across lifecycles and non-agent entries", () => {
		expect(stats([agentEntry({ index: 0, state: "done" }), agentEntry({ index: 1, state: "error" })])).toMatchObject({
			done: 1,
			failedCount: 1,
			started: 2,
			running: false,
		});
		expect(stats([agentEntry({ index: 0, state: "start", queuedAt: 5 })])).toMatchObject({ started: 0, running: true });
		expect(stats([agentEntry({ index: 0, state: "progress" })]).started).toBe(1);
		expect(stats([agentEntry({ index: 0, state: "done" })], 7)).toMatchObject({ total: 7, complete: false });
		expect(stats([agentEntry({ index: 0, state: "done" }), agentEntry({ index: 1, state: "error" })], 2).complete).toBe(true);
		expect(stats([agentEntry({ index: 0, state: "done" }), agentEntry({ index: 1, state: "progress" })]).complete).toBe(false);
		expect(stats([]).complete).toBe(false);
		expect(
			stats([
				{ type: "workflow_log", message: "hi" },
				{ type: "workflow_phase", index: 0, title: "Scan" },
			]),
		).toMatchObject({
			done: 0,
			total: 0,
			started: 0,
		});

		const lifecycle = (index: number, settled: "done" | "error"): WorkflowEntry[] => [
			agentEntry({ index, queuedAt: 1 }),
			agentEntry({ index, queuedAt: 1, startedAt: 2 }),
			agentEntry({ index, queuedAt: 1, startedAt: 2, state: "progress", lastProgressAt: 3 }),
			agentEntry({ index, queuedAt: 1, startedAt: 2, state: settled }),
		];
		expect(stats([...lifecycle(0, "done"), ...lifecycle(1, "error")], 2)).toEqual({
			done: 1,
			failedCount: 1,
			started: 2,
			running: false,
			total: 2,
			complete: true,
		});
	});
});

describe("elapsedMs & formatDuration", () => {
	it.each([
		[{ startTime: 1000 }, 4000, 3000],
		[{ startTime: 1000, endTime: 2500 }, 9999, 1500],
		[{ startTime: 1000, totalPausedMs: 500 }, 4000, 2500],
		[{ startTime: 1000, totalPausedMs: 99_999 }, 2000, 0],
	])("elapsedMs(%j, %i) === %i", (task, now, expected) => {
		expect(elapsedMs(task, now)).toBe(expected);
	});

	it.each([
		[0, "0ms"],
		[340, "340ms"],
		[9000, "9s"],
		[72_000, "1m12s"],
		[3_600_000, "60m00s"],
	])("formatDuration(%i) === %s", (ms, expected) => {
		expect(formatDuration(ms)).toBe(expected);
	});
});

describe("header", () => {
	const meta: WorkflowMeta = { name: "review-changes", description: "review the diff" };
	const task = { status: "running" as const, startTime: 1000 };

	it("renders counts, pluralization, workflowName override, and status suffixes", () => {
		const multi = header(
			task,
			meta,
			buildPhaseGroups([agentEntry({ index: 0, state: "done" }), agentEntry({ index: 1, state: "progress" })]),
			7,
			73_000,
		);
		expect(multi).toMatchObject({ stats: "1/7 agents · 1m12s", name: "review-changes", subtext: "review the diff" });

		const one = buildPhaseGroups([agentEntry({ index: 0, state: "done" })]);
		expect(header(task, meta, one, 1, 2000).stats).toBe("1/1 agent · 1s");
		expect(header({ ...task, workflowName: "pinned" }, meta, buildPhaseGroups([]), 0, 1000).name).toBe("pinned");

		for (const [status, suffix] of [
			["completed", " · done"],
			["killed", " · stopped"],
			["paused", " · paused"],
			["failed", " · failed"],
		] as const) {
			expect(header({ ...task, status }, meta, one, 1, 2000).stats.endsWith(suffix)).toBe(true);
		}
	});
});

describe("sizeWarning", () => {
	it.each([
		[{ scheduledAgents: 5, startedAgents: 5, totalTokens: 10_000 }, undefined],
		[{ scheduledAgents: 25, startedAgents: 25, totalTokens: 10 }, undefined],
		[{ scheduledAgents: 26, startedAgents: 1, totalTokens: 10 }, { axis: "agents" }],
		[
			{ scheduledAgents: 20, startedAgents: 10, totalTokens: 1_000_000 },
			{ axis: "tokens", projectedTokens: 2_000_000 },
		],
		[
			{ scheduledAgents: 22, startedAgents: 0, totalTokens: 0 },
			{ axis: "tokens", projectedTokens: 1_540_000 },
		],
		[{ scheduledAgents: 100, startedAgents: 0, totalTokens: 0 }, { axis: "both" }],
		[
			{ scheduledAgents: 3, startedAgents: 3, totalTokens: 1, agentCap: 2 },
			{ axis: "agents", agentCap: 2 },
		],
		[{ scheduledAgents: 1, startedAgents: 10, totalTokens: 2_000_000 }, { projectedTokens: 2_000_000 }],
	])("sizeWarning(%j)", (input, expected) => {
		const res = sizeWarning(input);
		if (expected === undefined) expect(res).toBeUndefined();
		else expect(res).toMatchObject(expected);
	});
});

describe("gerund & footerPhaseLabel", () => {
	it.each([
		["Scan", "Scanning"],
		["Review", "Reviewing"],
		["commit", "committing"],
		["Commit", "Committing"],
		["submit", "submitting"],
		["format", "formatting"],
		["Verify", "Verifying"],
		["run", "running"],
		["tie", "tying"],
		["saw", "sawing"],
		["fix", "fixing"],
		["setup", "setup"],
		["cleanup", "cleanup"],
		["Running", "Running"],
		["QA", "QA"],
		["a-very-long-phase-title", "a-very-long-phase-title"],
		["Phase 1", "Phase 1"],
	])("gerund(%s) === %s", (input, expected) => {
		expect(gerund(input)).toBe(expected);
	});

	it.each([
		[{ titles: ["Scan"], positionStart: 1, totalPhases: 3 }, "Scanning (1/3)"],
		[{ titles: ["Scan", "Verify"], positionStart: 1, totalPhases: 3 }, "Scanning & Verifying"],
		[{ titles: ["Comprehensive review"], positionStart: 1, totalPhases: 2 }, "Comprehensive r… (1/2)"],
		[{ titles: ["Sixteen chars!!!"], positionStart: 1, totalPhases: 2 }, "Sixteen chars!!! (1/2)"],
		[{ titles: [], positionStart: 0, totalPhases: 0 }, ""],
	])("footerPhaseLabel(%j) === %s", (input, expected) => {
		expect(footerPhaseLabel(input)).toBe(expected);
	});
});
