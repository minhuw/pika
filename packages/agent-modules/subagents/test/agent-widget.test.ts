import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalAgentView } from "../src/external-agents.js";
import type { AgentInvocation, AgentRecord, WidgetMode } from "../src/types.js";
import { type AgentActivity, AgentWidget, fgPreservingNestedStyles, formatCost, formatSessionTokens } from "../src/ui/agent-widget.js";
import { makeAgentRecord } from "./helpers/suite-a-fixtures.js";

const plainTheme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
const DEFAULT_INVOCATION: AgentInvocation = { modelName: "sonnet 4.6", modelId: "anthropic/claude-sonnet-4-6", thinking: "high" };
const BG = { isBackground: true } as const;

const makeActivity = (overrides: Record<string, unknown> = {}): AgentActivity =>
	({ activeTools: new Map(), toolUses: 0, responseText: "", turnCount: 1, ...overrides }) as AgentActivity;

function makeRecord(id: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
	const status = overrides.status ?? "running";
	return makeAgentRecord(id, {
		description: `${id} description`,
		status,
		startedAt: Date.now(),
		completedAt: status === "running" || status === "queued" ? undefined : Date.now(),
		...overrides,
	});
}

const makeExternal = (id: string, status: ExternalAgentView["agent"]["status"]): ExternalAgentView => ({
	agent: {
		id,
		source: "herder",
		group: "Herder run-1",
		name: id,
		role: "worker",
		description: `${id} external`,
		status,
		startedAt: Date.now(),
		completedAt: status === "running" ? undefined : Date.now(),
	},
	activity: makeActivity(),
	usage: { input: 0, output: 0, cacheWrite: 0 },
	compactions: 0,
});

type MountOpts = {
	activity?: Map<string, AgentActivity>;
	mode?: () => WidgetMode;
	showCost?: () => boolean;
	showModel?: () => boolean;
	external?: () => readonly ExternalAgentView[];
	columns?: number;
};

function mountWidget(agents: () => any[], opts: MountOpts = {}) {
	const widget = new AgentWidget(
		{ listAgents: agents } as any,
		opts.activity ?? new Map(),
		opts.mode,
		opts.showCost,
		opts.showModel,
		opts.external,
	);
	const [requestRender, setStatus] = [vi.fn(), vi.fn()];
	let comp: { render(): string[]; invalidate(): void } | undefined;
	const setWidget = vi.fn((_k: string, c: any) => {
		comp = c ? c({ terminal: { columns: opts.columns ?? 200 }, requestRender }, plainTheme) : undefined;
	});
	widget.setUICtx({ setStatus, setWidget });
	return { widget, requestRender, setStatus, setWidget, lines: () => comp?.render() ?? [], render: () => comp?.render().join("\n") ?? "" };
}

function renderOnce(agents: any[], opts: MountOpts & { markFinishedIds?: string[] } = {}): string[] {
	const { widget, lines } = mountWidget(() => agents, opts);
	try {
		for (const id of opts.markFinishedIds ?? []) widget.markFinished(id);
		widget.update();
		return lines();
	} finally {
		widget.dispose();
	}
}

describe("formatSessionTokens", () => {
	const theme = { fg: (c: string, s: string) => `<${c}>${s}</${c}>`, bold: (s: string) => s };
	const ansiTheme = {
		fg: (c: string, s: string) =>
			`\u001b[${({ dim: "2", warning: "33", accent: "35" } as Record<string, string>)[c] ?? "31"}m${s}\u001b[39m`,
		bold: (s: string) => s,
	};

	it("applies threshold colors (<70 dim, 70–85 warning, ≥85 error), annotates compactions, and preserves outer ANSI style", () => {
		for (const [pct, comp, expected] of [
			[null, undefined, " 1.2k"],
			[50, undefined, " 1.2k (<dim>50%</dim>)"],
			[70, undefined, " 1.2k (<warning>70%</warning>)"],
			[84, undefined, " 1.2k (<warning>84%</warning>)"],
			[85, undefined, " 1.2k (<error>85%</error>)"],
			[99, undefined, " 1.2k (<error>99%</error>)"],
			[null, 1, " 1.2k (<dim>⇊1</dim>)"],
			[null, 3, " 1.2k (<dim>⇊3</dim>)"],
			[45, 2, " 1.2k (<dim>45%</dim> · <dim>⇊2</dim>)"],
			[88, 4, " 1.2k (<error>88%</error> · <dim>⇊4</dim>)"],
			[45, 0, " 1.2k (<dim>45%</dim>)"],
		] as const) {
			expect(formatSessionTokens(1234, pct, theme, comp)).toBe(expected);
		}
		expect(fgPreservingNestedStyles(ansiTheme, "accent", formatSessionTokens(1234, 70, ansiTheme))).toBe(
			"\u001b[35m 1.2k (\u001b[33m70%\u001b[39m\u001b[35m)\u001b[39m",
		);
	});
});

describe("AgentWidget", () => {
	const renderAgent = (id: string, overrides: Partial<AgentRecord> = {}, mode?: () => WidgetMode, showModel = false) => {
		const rec = makeRecord(id, { invocation: DEFAULT_INVOCATION, ...overrides });
		return renderOnce([rec], {
			activity: new Map([[rec.id, makeActivity()]]),
			mode,
			showCost: () => false,
			showModel: () => showModel,
			columns: 120,
		}).join("\n");
	};

	it("shows foreground agents in 'all' mode (and by default)", () => {
		expect(renderAgent("foreground", { isBackground: false })).toContain("foreground description");
		expect(renderAgent("foreground", { isBackground: false }, () => "all")).toContain("foreground description");
	});

	it.each<[string, string, Partial<AgentRecord>]>([
		["nested children", "nested", { ...BG, parentAgentId: "parent" }],
		["a workflow's agents", "child", { ...BG, workflowId: "wf_abc" }],
	])("hides %s in every coordinator widget mode", (_label, id, overrides) => {
		expect(renderAgent(id, overrides, () => "all")).toBe("");
		expect(renderAgent(id, overrides, () => "background")).toBe("");
	});

	it.each<[string, string, Partial<AgentRecord>, WidgetMode]>([
		["excludes foreground agents in 'background' mode", "foreground", { isBackground: false }, "background"],
		["renders nothing in 'off' mode", "background", BG, "off"],
	])("%s", (_title, id, overrides, mode) => {
		expect(renderAgent(id, overrides, () => mode)).toBe("");
	});

	const downgraded: AgentInvocation = { modelName: "haiku 4.5", thinking: "high", requestedThinking: "max" };
	it.each<[string, string, Partial<AgentRecord>, boolean, string[], string[]]>([
		["renders background agents in 'background' mode", "background", BG, false, ["Agents", "background description"], []],
		["keeps unflagged agents in 'background' mode", "unflagged", {}, false, ["unflagged description"], []],
		["names model and thinking under showModel", "bg", BG, true, ["sonnet 4.6 · high"], ["thinking:"]],
		["renders row without model when showModel is off", "bg", BG, false, ["bg description"], ["sonnet 4.6", "thinking:"]],
		["carries short label, never canonical id", "bg", BG, true, [], ["anthropic/claude-sonnet-4-6"]],
		["discloses an unhonored thinking level", "bg", { ...BG, invocation: downgraded }, true, ["haiku 4.5 · high (asked max)"], []],
	])("%s", (_title, id, overrides, showModel, present, absent) => {
		const out = renderAgent(id, overrides, () => "background", showModel);
		for (const s of present) expect(out).toContain(s);
		for (const s of absent) expect(out).not.toContain(s);
	});

	it("keeps queued agents on one summary line and finished agents visible", () => {
		const records = [
			...[1, 2, 3].map((i) => makeRecord(`run${i}`, { ...BG, status: "running", invocation: DEFAULT_INVOCATION })),
			...[1, 2, 3, 4, 5, 6, 7].map((i) => makeRecord(`q${i}`, { ...BG, status: "queued", invocation: DEFAULT_INVOCATION })),
			...[1, 2, 3].map((i) => makeRecord(`fin${i}`, { ...BG, status: "completed", invocation: DEFAULT_INVOCATION })),
		];
		const lines = renderOnce(records, {
			mode: () => "background",
			showCost: () => false,
			showModel: () => true,
			markFinishedIds: records.filter((r) => r.status === "completed").map((r) => r.id),
		}).join("\n");

		expect(lines).toContain("7 queued");
		expect(lines).not.toContain("q1 description");
		for (const i of [1, 2, 3]) expect(lines).toContain(`fin${i} description`);
		expect(lines).not.toContain("more (");
	});
});

describe("formatCost", () => {
	it("formats precision, round cents, zero/invalid, sub-millicent, and estimate tilde", () => {
		expect([formatCost(0.0042), formatCost(0.0123), formatCost(1.239)]).toEqual(["~$0.0042", "~$0.0123", "~$1.24"]);
		expect([formatCost(0.05), formatCost(0.4), formatCost(12)]).toEqual(["~$0.05", "~$0.40", "~$12.00"]);
		expect([formatCost(0), formatCost(Number.NaN), formatCost(-1), formatCost(0.00002)]).toEqual(["", "", "", "<$0.0001"]);
		expect(formatCost(0.5).startsWith("~")).toBe(true);
	});
});

describe("AgentWidget cost display", () => {
	const priced = (id: string, description: string, status: AgentRecord["status"], cost: number, toolUses = 1) =>
		makeRecord(id, {
			description,
			status,
			toolUses,
			startedAt: status === "completed" ? Date.now() - 1000 : Date.now(),
			lifetimeUsage: { input: 1000, output: 200, cacheWrite: 0, cost },
		});

	const activityKind = (kind: "stale" | "plain" | "none") =>
		kind === "none"
			? undefined
			: new Map([
					["a1", makeActivity(kind === "stale" ? { toolUses: 1, lifetimeUsage: { input: 9, output: 9, cacheWrite: 0, cost: 0.9 } } : {})],
				]);

	it.each<
		[string, [string, string, AgentRecord["status"], number, number?], "stale" | "plain" | "none", boolean | undefined, string[], string[]]
	>([
		["shows cost beside tokens when enabled", ["a1", "spending agent", "running", 0.0042], "stale", true, [" 1.2k", "~$0.0042"], []],
		["shows no cost when disabled", ["a1", "spending agent", "running", 0.0042], "stale", false, [" 1.2k"], ["$"]],
		["shows no cost for unpriced model", ["a1", "spending agent", "running", 0], "stale", true, [" 1.2k"], ["$"]],
		["keeps cost visible after finishing", ["a1", "done agent", "completed", 0.0042, 2], "none", true, ["done agent", "~$0.0042"], []],
		["shows stats for untracked live agent", ["sched", "scheduled agent", "running", 0.0042], "none", true, [" 1.2k", "~$0.0042"], []],
		["defaults to hiding cost", ["a1", "d", "running", 0.5, 0], "plain", undefined, [], ["$"]],
	])("%s", (_title, recArgs, act, showCost, present, absent) => {
		const out = renderOnce([priced(...recArgs)], {
			activity: activityKind(act),
			mode: () => "all",
			showCost: showCost === undefined ? undefined : () => showCost,
		}).join("\n");
		for (const s of present) expect(out).toContain(s);
		for (const s of absent) expect(out).not.toContain(s);
	});
});

describe("AgentWidget overflow accounting", () => {
	function renderFleet(counts: { running: number; queued: number; finished: number }): string[] {
		const agents = [
			...Array.from({ length: counts.running }, (_, i) => makeRecord(`run${i}`, { ...BG, status: "running" })),
			...Array.from({ length: counts.queued }, (_, i) => makeRecord(`q${i}`, { ...BG, status: "queued" })),
			...Array.from({ length: counts.finished }, (_, i) => makeRecord(`fin${i}`, { ...BG, status: "completed" })),
		];
		return renderOnce(agents, { activity: new Map(agents.map((a) => [a.id, makeActivity()])), mode: () => "all" });
	}

	const footer = (lines: string[]) => lines.find((l) => l.includes("more ("));
	const SHAPES: Array<{ running: number; queued: number; finished: number }> = [];
	for (let running = 0; running <= 8; running++)
		for (let queued = 0; queued <= 8; queued++)
			for (let finished = 0; finished <= 8; finished++) SHAPES.push({ running, queued, finished });

	it("never exceeds the line cap, for any fleet shape", () => {
		for (const counts of SHAPES) expect(renderFleet(counts).length, JSON.stringify(counts)).toBeLessThanOrEqual(12);
	});

	it("never prints a footer that miscounts what it hid, for any fleet shape", () => {
		for (const counts of SHAPES) {
			const f = footer(renderFleet(counts));
			if (!f) continue;
			const total = Number(/\+(\d+) more/.exec(f)?.[1]);
			const where = `${JSON.stringify(counts)} → ${f}`;
			expect(total, where).toBeGreaterThan(0);
			expect(total, where).toBeLessThanOrEqual(counts.running + counts.finished);
		}
	});

	it.each<[string, { running: number; queued: number; finished: number }, string, boolean]>([
		["keeps queued summary visible when running agents fill widget", { running: 5, queued: 3, finished: 1 }, "3 queued", true],
		["gives queued summary priority over finished lines", { running: 4, queued: 2, finished: 3 }, "2 queued", true],
		["renders everything with no footer when fleet fits", { running: 2, queued: 1, finished: 1 }, "1 queued", false],
	])("%s", (_title, counts, expected, expectFooter) => {
		const lines = renderFleet(counts);
		expect(lines.join("\n")).toContain(expected);
		if (!expectFooter) expect(footer(lines)).toBeUndefined();
	});

	it("counts everything it hid — the footer total matches what is missing", () => {
		const counts = { running: 5, queued: 3, finished: 1 };
		const lines = renderFleet(counts);
		const body = lines.join("\n");
		const missingRunning = [...Array(counts.running).keys()].filter((i) => !body.includes(`run${i} description`)).length;
		const missingFinished = [...Array(counts.finished).keys()].filter((i) => !body.includes(`fin${i} description`)).length;
		expect(Number(/\+(\d+) more/.exec(footer(lines) ?? "")?.[1] ?? -1)).toBe(missingRunning + missingFinished);
	});

	it("shows the completion line again after a finished agent is resumed", () => {
		const agent = makeRecord("resumed", { ...BG, status: "completed" });
		const { widget, render } = mountWidget(() => [agent], { activity: new Map([[agent.id, makeActivity()]]), mode: () => "all" });
		const redraw = () => (widget.update(), render());

		widget.markFinished(agent.id);
		widget.onTurnStart();
		widget.onTurnStart();
		expect(redraw()).not.toContain("resumed description");

		agent.status = "running";
		widget.markRunning(agent.id);
		expect(redraw()).toContain("resumed description");

		agent.status = "completed";
		widget.markFinished(agent.id);
		expect(redraw()).toContain("resumed description");
		widget.dispose();
	});
});

describe("AgentWidget timer lifecycle", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	const mountTimed = (agents: () => any[], external: () => readonly ExternalAgentView[] = () => []) =>
		mountWidget(agents, { mode: () => "all", showCost: () => false, showModel: () => false, external });

	it.each(["internal", "external"] as const)(
		"ticks every 80ms while an active %s agent runs, stops once settled, and resumes on new work",
		(kind) => {
			const internals: AgentRecord[] = kind === "internal" ? [makeRecord("a1", BG)] : [];
			const externals: ExternalAgentView[] = kind === "external" ? [makeExternal("ext-1", "running")] : [];
			const label = kind === "internal" ? "a1 description" : "ext-1";
			const { widget, requestRender, setStatus, render } = mountTimed(
				() => internals,
				() => externals,
			);

			widget.ensureTimer();
			widget.update();
			expect(vi.getTimerCount()).toBe(1);
			expect(render()).toContain(label);

			vi.advanceTimersByTime(240);
			expect(requestRender).toHaveBeenCalledTimes(3);

			if (kind === "internal") {
				Object.assign(internals[0], { status: "completed", completedAt: Date.now() });
				widget.markFinished(internals[0].id);
			} else {
				Object.assign(externals[0].agent, { status: "completed", completedAt: Date.now() });
			}
			requestRender.mockClear();

			widget.update();
			expect(requestRender).toHaveBeenCalledTimes(1);
			if (kind === "internal") expect(setStatus).toHaveBeenLastCalledWith("subagents", undefined);
			expect(render()).toContain("✓");
			expect(render()).toContain(label);
			expect(vi.getTimerCount()).toBe(0);

			vi.advanceTimersByTime(800);
			expect(requestRender).toHaveBeenCalledTimes(1);

			if (kind === "internal") internals.push(makeRecord("a2", BG));
			else externals.push(makeExternal("ext-2", "running"));
			requestRender.mockClear();
			widget.update();
			expect(vi.getTimerCount()).toBe(1);
			if (kind === "internal") expect(requestRender).toHaveBeenCalledTimes(1);

			vi.advanceTimersByTime(160);
			expect(requestRender).toHaveBeenCalledTimes(3);
			widget.dispose();
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it("keeps the 80ms timer running while an internal agent is queued and stops on the tick that observes settlement", () => {
		const q1 = makeRecord("q1", { ...BG, status: "queued" });
		const { widget, requestRender, render } = mountTimed(() => [q1]);

		widget.update();
		expect(vi.getTimerCount()).toBe(1);
		expect(render()).toContain("1 queued");

		vi.advanceTimersByTime(160);
		expect(requestRender).toHaveBeenCalledTimes(2);

		Object.assign(q1, { status: "aborted", completedAt: Date.now() });
		widget.markFinished(q1.id);
		requestRender.mockClear();

		vi.advanceTimersByTime(80);
		expect(requestRender).toHaveBeenCalledTimes(1);
		expect(render()).toContain("aborted");
		expect(vi.getTimerCount()).toBe(0);

		vi.advanceTimersByTime(800);
		expect(requestRender).toHaveBeenCalledTimes(1);
		widget.dispose();
	});

	it("keeps ticking until both internal and external agents settle, and does not start when idle", () => {
		const internal = makeRecord("int-1", BG);
		const external = makeExternal("ext-1", "running");
		const { widget, requestRender } = mountTimed(
			() => [internal],
			() => [external],
		);

		widget.update();
		expect(vi.getTimerCount()).toBe(1);

		Object.assign(internal, { status: "completed", completedAt: Date.now() });
		widget.markFinished(internal.id);
		widget.update();
		expect(vi.getTimerCount()).toBe(1);

		requestRender.mockClear();
		vi.advanceTimersByTime(160);
		expect(requestRender).toHaveBeenCalledTimes(2);

		Object.assign(external.agent, { status: "failed", completedAt: Date.now() });
		requestRender.mockClear();
		widget.update();
		expect(requestRender).toHaveBeenCalledTimes(1);
		expect(vi.getTimerCount()).toBe(0);

		widget.ensureTimer();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(800);
		expect(requestRender).toHaveBeenCalledTimes(1);
		widget.dispose();
	});

	it("clears an active timer cleanly on dispose", () => {
		const { widget, requestRender } = mountTimed(() => [makeRecord("a1", BG)]);
		widget.update();
		expect(vi.getTimerCount()).toBe(1);
		widget.dispose();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(800);
		expect(requestRender).not.toHaveBeenCalled();
	});
});
