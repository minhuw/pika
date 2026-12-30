import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChildSession, Entry, RawEntry, SessionLink, SessionTrace, Turn } from "../src/lib/types";
import { VIEW_STORAGE_KEY } from "../src/pages/SessionView";
import { LIVE_POLL_MS, TRACE_REFRESH_MS } from "../src/session/live";
import { foldGaps, layoutOverview, makeScale, overviewLanes, traceIntervals } from "../src/trace/axis";
import { formatPhase } from "../src/trace/format";
import { LADDER_OPEN_KEY } from "../src/trace/Ladder";
import { Overview } from "../src/trace/Overview";
import { assistantMessage, entry, header, iso, summary, toolCall, toolResultMessage, turn, userMessage } from "./support/fixtures";
import { installMatchMedia } from "./support/media";
import { firstRender, largeSessionTest, mockLayout, renderApp } from "./support/render";
import { createFakeServer, type FakeSession, traceOf } from "./support/server";
import { entryCalls, inspector, key, manyTurns, row, rows, selected, session, slideOver } from "./support/trajectory";

const q = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const qAll = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)];
const rowData = (k: keyof DOMStringMap) => rows().map((n) => n.dataset[k]);
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = (el: Element) => fireEvent.click(el);
const clickBtn = (name: string | RegExp, root?: HTMLElement) => click((root ? within(root) : screen).getByRole("button", { name }));
const clickTab = (name: string) => click(within(inspector()).getByRole("tab", { name }));
const setFilter = (value: string) => fireEvent.change(screen.getByRole("searchbox", { name: "Filter records" }), { target: { value } });
const expectText = (text: string | null | undefined, has: string[], lacks: string[] = []) => {
	for (const s of has) expect(text).toContain(s);
	for (const s of lacks) expect(text).not.toContain(s);
};
const waitEl = (sel: string, opts = firstRender, root: ParentNode = document) =>
	waitFor(() => {
		const el = q(sel, root);
		expect(el).not.toBeNull();
		return el!;
	}, opts);
const waitContext = (id: string) =>
	waitFor(() => {
		const n = q(`[data-context-panel='${id}']`, inspector());
		expect(n?.querySelector("[data-context-message]")).toBeTruthy();
		return n!;
	});
const open = (path: string, opts: Parameters<typeof createFakeServer>[0] = { sessions: [session()] }) => {
	const server = createFakeServer(opts);
	return { server, ...renderApp(path, server.fetch) };
};
const openT1 = async (opts: Parameters<typeof createFakeServer>[0] = { sessions: [session()] }) => {
	const res = open("/s/t1", opts);
	await waitFor(() => expect(rows()).toHaveLength(9), firstRender);
	return res;
};
const overviewItems = (trace: SessionTrace, provider = false) =>
	layoutOverview(trace, makeScale(foldGaps(traceIntervals(trace)), 800), overviewLanes(provider));
const dragRange = (plot: HTMLElement, item: { x0: number; x1: number }) => {
	fireEvent.pointerDown(plot, { clientX: item.x0 - 4, clientY: 30, button: 0 });
	fireEvent.pointerMove(plot, { clientX: item.x1 + 4, clientY: 30 });
	fireEvent.pointerUp(plot, { clientX: item.x1 + 4, clientY: 30 });
};
const child = (id: string, parent: string, toolCallId: string, link: Partial<SessionLink>, at: number): ChildSession => ({
	...summary(id, { parentSessionId: parent, startedAt: iso(at), lastAt: iso(at + 5000), title: `Child ${id}` }),
	parentToolCallId: toolCallId,
	link: { kind: "subagent", parentSessionId: parent, parentToolCallId: toolCallId, ...link },
});
function simple(id: string, prompt: string, calls: ReturnType<typeof toolCall>[], children: ChildSession[] = []): FakeSession {
	const entries: Entry[] = [entry(0, header(id)), entry(1, userMessage(prompt))];
	let seq = 2;
	for (const call of calls) {
		entries.push(
			entry(seq++, assistantMessage([call], 1000 + seq * 100)),
			entry(seq++, toolResultMessage(call.id, call.name, `${call.name} finished`, { at: 1050 + seq * 100 })),
		);
	}
	entries.push(entry(seq, assistantMessage([{ type: "text", text: `${id} done` }], 1000 + seq * 100)));
	return {
		detail: summary(id, { childCount: children.length, children, title: prompt }),
		entries,
		turns: [turn(0, 1, seq, { userText: prompt, modelCalls: calls.length + 1, toolCalls: calls.length })],
	};
}
function agents(): FakeSession[] {
	const worker = child("c1", "p1", "call_agent", { agentType: "worker", description: "Fix tests" }, 1000);
	const nested = child("c1n", "c1", "call_nested", { agentType: "recon", description: "Look around" }, 2000);
	const reviewA = child("w1", "p1", "call_wf", { agentType: "reviewer", description: "Review A", workflowId: "wf" }, 3000);
	const reviewB = child("w2", "p1", "call_wf", { agentType: "reviewer", description: "Review B", workflowId: "wf" }, 4000);
	return [
		simple(
			"p1",
			"Ship it",
			[
				toolCall("call_agent", "Agent", { subagent_type: "worker", description: "Fix tests" }),
				toolCall("call_wf", "SubagentWorkflow", { name: "review-fanout" }),
			],
			[worker, reviewA, reviewB],
		),
		simple("c1", "Child prompt", [toolCall("call_nested", "Agent", { subagent_type: "recon", description: "Look around" })], [nested]),
		simple("c1n", "Nested prompt", [toolCall("n_read", "read", { path: "README.md" })]),
		simple("w1", "Review A", []),
		simple("w2", "Review B", []),
	];
}

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
});
afterEach(() => restore());

describe("trajectory ledger", () => {
	it("shows one row per record under sticky turn headers, with badges by family and summaries", async () => {
		const { server } = await openT1();
		expect([q("[data-trajectory]") !== null, server.calls.includes("/api/v1/sessions/t1/trace"), entryCalls(server.calls)]).toEqual([
			true,
			true,
			[],
		]);
		expect(rows().map((n) => `${n.dataset.turnIndex}:${n.dataset.seq}:${n.dataset.kind}:${q("[data-badge]", n)?.textContent}`)).toEqual([
			"0:2:llm:LLM",
			"0:2:shell:BASH",
			"0:4:llm:LLM",
			"0:4:read:READ",
			"0:4:read:GREP",
			"0:7:llm:LLM",
			"0:7:write:EDIT",
			"0:9:llm:LLM",
			"1:11:llm:LLM",
		]);
		expectText(q("[data-turn='0'][data-turn-head]")!.textContent, ["Turn 1", "Fix the flaky test", "1 err"]);
		const bash = row("[data-kind='shell']");
		expect(bash.dataset.error).toBe("true");
		expectText(bash.textContent, ["$ npm test", "2.5s"], ["--watch"]);
		expect(within(bash).getByText("failed")).toBeTruthy();
		for (const [sel, has] of [
			["[data-seq='2'][data-kind='llm']", ["→ bash", "1.5s"]],
			["[data-seq='4'][data-kind='llm']", ["read · grep"]],
			["[data-kind='read']", ["src/api.ts"]],
			["[data-seq='9']", ["Fixed the retry count."]],
		] as const)
			expectText(row(sel).textContent, [...has]);
		expect(
			within(screen.getByRole("listbox", { name: "Session records" }))
				.getAllByRole("option")
				.every((o) => o.getAttribute("aria-selected") === "false"),
		).toBe(true);
	});

	it("keeps the shortcuts and colors in the toolbar's help, and the inspector hidden until something is inspected", async () => {
		open("/s/t1");
		const shell = await waitFor(() => row("[data-kind='shell']"), firstRender);
		const pane = slideOver()!;
		expect([pane.dataset.inspectorPane, pane.className.includes("min-[1200px]:hidden")]).toEqual(["hidden", true]);
		expectText(pane.textContent, [], ["fold a turn"]);
		expectText(q("[data-trajectory]")?.textContent, [], ["Drag to filter"]);
		const help = q("[data-ledger-help]")!;
		const button = within(help).getByRole("button", { name: "Keyboard shortcuts and colors" });
		expect(q("#ledger-help")).toBeNull();
		click(shell);
		expect([pane.dataset.inspectorPane, pane.className.includes("min-[1200px]:hidden")]).toEqual(["shown", false]);
		fireEvent.keyDown(document.body, { key: "?" });
		expect(document.activeElement).toBe(button);
		const tip = await waitFor(() => {
			const el = q("#ledger-help");
			if (!el) throw new Error("Missing #ledger-help");
			return el;
		});
		expect(tip.getAttribute("role")).toBe("tooltip");
		expect(button.getAttribute("aria-describedby")).toBe(tip.id);
		expectText(tip.textContent, ["filter the timeline by time", "fold a turn", "Model call", "Error"]);
		fireEvent.keyDown(button, { key: "Escape" });
		expect([document.activeElement !== button, selected(), pane.dataset.inspectorPane]).toEqual([
			true,
			row("[data-kind='shell']"),
			"shown",
		]);
		await waitFor(() => expect(q("#ledger-help")).toBeNull());
	});

	it("names a model call by its bare model and leaves the provider out of its input", async () => {
		const call = toolCall("c_ls", "ls", { path: "." });
		const entries = [
			entry(0, header("m1")),
			entry(1, userMessage("List")),
			entry(2, assistantMessage([call], 1200, { model: "codex/gpt-6.1-sol@1m", provider: "magpie-internal", api: "openai-responses" })),
			entry(3, toolResultMessage(call.id, call.name, "ok", { at: 1300 })),
		];
		open("/s/m1", {
			sessions: [
				{ detail: summary("m1", { title: "List" }), entries, turns: [turn(0, 1, 3, { userText: "List", modelCalls: 1, toolCalls: 1 })] },
			],
		});
		click(await waitFor(() => row("[data-seq='2'][data-kind='llm']"), firstRender));
		await waitFor(() => expect(inspector().textContent).toContain("gpt-6.1-sol"));
		clickTab("Input");
		expectText(
			(await waitEl("[data-json-tree]", undefined, inspector())).textContent,
			["gpt-6.1-sol", "openai-responses"],
			["codex/", "@1m", "provider", "magpie-internal"],
		);
		clickTab("Raw");
		expect(inspector().textContent).toContain('"model": "codex/gpt-6.1-sol@1m"');
	});

	it("inspects a record, loading only its entries, with Rendered, Input, Output, and Raw tabs", async () => {
		const { server } = open("/s/t1");
		expect(q("[data-inspector-empty]")).toBeNull();
		click(await waitFor(() => row("[data-kind='shell']"), firstRender));
		expect(selected()).toBe(row("[data-kind='shell']"));
		await waitEl("[data-tool='bash']", undefined, inspector());
		expect([inspector().dataset.tab, entryCalls(server.calls), within(inspector()).getByRole("alert").textContent]).toEqual([
			"rendered",
			["/api/v1/sessions/t1/entries?from=2&to=2&limit=1", "/api/v1/sessions/t1/entries?from=3&to=3&limit=1"],
			expect.stringContaining("Exited with code 1"),
		]);
		clickTab("Input");
		expect([inspector().dataset.tab, q("[data-json-tree]", inspector())?.textContent]).toEqual([
			"input",
			expect.stringContaining("command"),
		]);
		clickTab("Output");
		expect(inspector().textContent).toContain("1 failed");
		clickTab("Raw");
		expect([inspector().textContent, localStorage.getItem("pika-inspector-tab")]).toEqual([
			expect.stringContaining('"toolCallId": "c_bash"'),
			"raw",
		]);
		click(row("[data-kind='write']"));
		clickTab("Rendered");
		await waitEl("[data-diff]", undefined, inspector());
		expect(q("[data-diffstat]", inspector())?.getAttribute("data-diffstat")).toBe("+2 -1");
		await waitFor(() => expect(row("[data-kind='write'] [data-diffstat]")).toBeTruthy());
		expect(entryCalls(server.calls)).toHaveLength(4);
	});

	it("reconstructs inline pi-extensions.context-snapshot in the Context tab and reports missing snapshot when absent", async () => {
		const entries: Entry[] = [
			entry(0, header("t-inline")),
			entry(1, {
				type: "custom",
				id: "snap-1",
				parentId: null,
				timestamp: "2026-10-20T09:00:00.500Z",
				customType: "pi-extensions.context-snapshot",
				data: {
					hash: "h-inline",
					sections: { preamble: "System from inline snapshot" },
					tools: [{ name: "read", description: "Read file", parameters: { type: "object" } }],
				},
			} as unknown as RawEntry),
			entry(2, { ...userMessage("Inspect inline context", 1000), id: "u-1", parentId: "snap-1" } as unknown as RawEntry),
			entry(3, {
				...assistantMessage([{ type: "text", text: "Upstream error reply" }], 2000),
				id: "a-1",
				parentId: "u-1",
				isError: true,
				errorMessage: "rate_limit",
			} as unknown as RawEntry),
		];
		const { server } = open("/s/t-inline", {
			sessions: [
				{
					detail: summary("t-inline", { entryCount: entries.length }),
					entries,
					turns: [turn(0, 2, 3, { userText: "Inspect inline context", modelCalls: 1, toolCalls: 0 })],
				},
			],
		});
		click(await waitFor(() => row("[data-seq='3'][data-kind='llm']"), firstRender));
		clickTab("Context");
		const panel = await waitContext("3");
		expectText(panel.textContent, ["System from inline snapshot", "Inspect inline context"]);
		clickBtn("1 tool declaration", panel);
		clickBtn("Show the reconstructed request", panel);
		expect([q("[data-tool-decl='read']", panel) !== null, q("[data-raw-json]", panel) !== null]).toEqual([true, true]);
		expect(server.calls.some((c) => c.startsWith("/api/v1/requests/"))).toBe(false);
	});

	it("shows a timed model call's provider row, key, tooltip, and ladder, and nothing new without timing", async () => {
		const fixture = session();
		const trace = traceOf(fixture);
		const call = trace.records.find((r) => r.kind === "llm" && r.seq === 2)!;
		if (call.kind !== "llm" || call.start === undefined || call.end === undefined) throw new Error("no timed call");
		expect(call.end - call.start).toBeGreaterThanOrEqual(1000);
		Object.assign(call, { sentAt: call.start + 20, responseAt: call.start + 330, firstTokenAt: call.start + 900, firstToken: "thinking" });
		open("/s/t1", { sessions: [fixture], traces: { t1: trace } });
		const overview = await waitEl("[data-overview]");
		expect([qAll("[data-overview-rows] span", overview).map((n) => n.textContent), q("[data-phase-key]")?.textContent]).toEqual([
			["Turns", "Provider", "Model calls", "Tools", "Subagents"],
			"WaitingStreaming",
		]);

		const bar = overviewItems(trace, true).find((i) => i.lane === "provider")!;
		fireEvent.pointerMove(q("[data-overview-plot]", overview)!, { clientX: (bar.x0 + bar.x1) / 2, clientY: (bar.y0 + bar.y1) / 2 });
		const tooltip = within(overview).getByRole("tooltip");
		expect([tooltip.textContent, q("[data-tooltip-ttft]", tooltip)?.textContent]).toEqual([
			expect.stringContaining("LLM"),
			`TTFT 880 ms · streamed ${formatPhase(call.end - call.start - 900)} · first token: thinking`,
		]);

		click(row("[data-seq='2'][data-kind='llm']"));
		const ladder = await waitEl("[data-ladder]", undefined, inspector());
		const toggle = within(ladder).getByRole("button", { name: /Timing/ });
		expect([
			toggle.getAttribute("aria-expanded"),
			ladder.dataset.open,
			within(ladder).queryByRole("img"),
			q("[data-ladder-summary]", ladder)?.textContent,
		]).toEqual(["false", "false", null, expect.stringContaining("TTFT 880 ms · streamed")]);
		click(toggle);
		expect([
			toggle.getAttribute("aria-expanded"),
			ladder.dataset.open,
			q("[data-ladder-ttft]", ladder)?.textContent,
			qAll("[data-ladder-arrow]", ladder).map((n) => n.getAttribute("data-ladder-arrow")),
			within(ladder).getByRole("img").getAttribute("aria-label"),
			localStorage.getItem(LADDER_OPEN_KEY),
		]).toEqual([
			"true",
			"true",
			"880 ms",
			["request", "headers", "first token", "done"],
			expect.stringContaining("first token after 880 ms"),
			"open",
		]);
		expectText(ladder.textContent, ["+310 ms", "+880 ms"]);

		click(row("[data-seq='9']"));
		await waitFor(() => expect(inspector().textContent).toContain("Fixed the retry count."));
		expect(q("[data-ladder]", inspector())).toBeNull();
		click(row("[data-seq='2'][data-kind='llm']"));
		const reopened = await waitEl("[data-ladder]", undefined, inspector());
		expect([reopened.dataset.open, q("[data-ladder-ttft]", reopened)?.textContent]).toEqual(["true", "880 ms"]);
		clickBtn(/Timing/, reopened);
		expect([reopened.dataset.open, within(reopened).queryByRole("img"), localStorage.getItem(LADDER_OPEN_KEY)]).toEqual([
			"false",
			null,
			"closed",
		]);
	});

	it("keeps the timeline as it was for a session without timing", async () => {
		open("/s/t1");
		const overview = await waitEl("[data-overview]");
		expect([qAll("[data-overview-rows] span", overview).map((n) => n.textContent), q("[data-phase-key]")]).toEqual([
			["Turns", "Model calls", "Tools", "Subagents"],
			null,
		]);
		click(row("[data-seq='2'][data-kind='llm']"));
		await waitEl("[data-usage]", undefined, inspector());
		expect(q("[data-ladder]", inspector())).toBeNull();
	});

	it("moves with j, k, and arrows, folds turns with ← and →, jumps with [ and ], and filters with /", async () => {
		await openT1();
		const steps: [string, () => void][] = [
			["j", () => expect(selected()?.dataset.seq).toBe("2")],
			["ArrowDown", () => expect(selected()?.dataset.kind).toBe("shell")],
			["k", () => expect(selected()?.dataset.kind).toBe("llm")],
			[
				"ArrowLeft",
				() =>
					expect([rowData("turnIndex"), q("[data-turn='0'] button[aria-expanded]")?.getAttribute("aria-expanded")]).toEqual([
						["1"],
						"false",
					]),
			],
			["ArrowRight", () => expect(rows()).toHaveLength(9)],
			["]", () => expect(inspector().textContent).toContain("Prompt 2")],
			["[", () => expect(inspector().textContent).toContain("Prompt 1")],
			["Enter", () => expect(rowData("turnIndex")).toEqual(["1"])],
		];
		for (const [k, check] of steps) {
			key(k);
			await waitFor(check);
		}
		key("/");
		const input = screen.getByRole("searchbox", { name: "Filter records" });
		expect(document.activeElement).toBe(input);
		expect(screen.getByRole("heading", { name: "Fix the flaky test", level: 1 })).toBeTruthy();
		fireEvent.change(input, { target: { value: "grep" } });
		await waitFor(() => expect(rowData("kind")).toEqual(["read"]));
		fireEvent.keyDown(input, { key: "Escape" });
		await waitFor(() => expect(rowData("turnIndex")).toEqual(["1"]));
	});

	it("filters by text, family, and errors, and counts what it shows", async () => {
		await openT1();
		const count = () => q("[data-ledger-count]")?.textContent;
		expect(count()).toBe("9 records");
		setFilter("api.ts");
		await waitFor(() => expect(rowData("kind")).toEqual(["read", "write"]));
		expect(count()).toBe("2 of 9");
		setFilter("");
		clickBtn("Kinds");
		const llm = screen.getByRole("menuitemcheckbox", { name: /Model call/ });
		expect(llm.textContent).toContain("5");
		click(llm);
		await waitFor(() => expect(rows().every((n) => n.dataset.kind === "llm")).toBe(true));
		expect([rows().length, llm.getAttribute("aria-checked")]).toEqual([5, "true"]);
		expect(screen.getByRole("button", { name: "Kinds: Model call" })).toBeTruthy();
		fireEvent.keyDown(llm, { key: "Escape" });
		await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
		expect(rows()).toHaveLength(5);
		clickBtn("Kinds: Model call");
		click(q("[data-family-filter='llm']")!);
		click(q("[data-errors-filter]")!);
		await waitFor(() => expect(rowData("kind")).toEqual(["shell"]));
		expect(q("[data-turn='1']")).toBeNull();
		key("Escape");
		await waitFor(() => expect(rows()).toHaveLength(9));
	});

	it("starts with all turns expanded up to 40, else the last three, and collapses or expands them all", async () => {
		open("/s/many", { sessions: [manyTurns("many")] });
		await waitFor(() => expect(rowData("turnIndex")).toEqual(["42", "43", "44"]), firstRender);
		expect(qAll("[data-turn-head] button[aria-expanded='true']")).toHaveLength(3);
		clickBtn("Collapse all");
		await waitFor(() => expect(rows()).toHaveLength(0));
		clickBtn("Expand all");
		await waitFor(() => expect(rows()).toHaveLength(45));
	});
});

describe("trajectory overview", () => {
	it("describes the session in text, selects a record on click, and brushes a time range", async () => {
		const fixture = session();
		open("/s/t1", { sessions: [fixture] });
		const overview = await waitEl("[data-overview]");
		expect([overview.getAttribute("aria-label"), overview.querySelectorAll("canvas").length]).toEqual([
			"Session timeline: 2 turns, 5 model calls, 4 tool calls, 1m 10s active.",
			2,
		]);
		const items = overviewItems(traceOf(fixture));
		const edit = items.find((i) => i.key === "t:t1:c_edit")!;
		const plot = q("[data-overview-plot]", overview)!;
		const at = { clientX: (edit.x0 + edit.x1) / 2, clientY: (edit.y0 + edit.y1) / 2, button: 0 };
		fireEvent.pointerMove(plot, at);
		expect(within(overview).getByRole("tooltip").textContent).toContain("EDIT");
		fireEvent.pointerDown(plot, at);
		fireEvent.pointerUp(plot, at);
		await waitFor(() => expect(selected()?.dataset.kind).toBe("write"));
		expect(slideOver()?.dataset.slideOver).toBe("open");
		key("Escape");
		await waitFor(() => expect(slideOver()?.dataset.slideOver).toBe("closed"));
		dragRange(plot, items.find((i) => i.key === "l:t1:11")!);
		await waitFor(() => expect(rowData("seq")).toEqual(["11"]));
		expect([q("[data-clear-range]"), q("[data-range]", overview)]).not.toContain(null);
		key("Escape");
		await waitFor(() => expect(rows()).toHaveLength(9));
		expect(q("[data-clear-range]")).toBeNull();
	});

	it("zooms with the buttons and ⌘/Ctrl + wheel, leaves a plain wheel to the page, and zooms to a dragged range", async () => {
		const fixture = session();
		open("/s/t1", { sessions: [fixture] });
		const overview = await waitEl("[data-overview]");
		const plot = q("[data-overview-plot]", overview)!;
		const btn = (name: string) => within(overview).queryByRole("button", { name }) as HTMLButtonElement | null;
		const waitZoom = (val: string | undefined) => waitFor(() => expect(overview.dataset.zoomed).toBe(val));
		const whole = btn("Show the whole session")!;
		expect([
			whole.disabled,
			btn("Zoom out")!.disabled,
			btn("Zoom to the selected range"),
			overview.dataset.zoomed,
			q("[data-overview-navigator]", overview),
		]).toEqual([true, true, null, undefined, null]);

		click(btn("Zoom in")!);
		await waitZoom("true");
		expect([q("[data-overview-navigator]", overview) !== null, whole.disabled]).toEqual([true, false]);
		click(whole);
		await waitZoom(undefined);
		expect([whole.disabled, q("[data-overview-navigator]", overview)]).toEqual([true, null]);

		expect([
			fireEvent.wheel(plot, { deltaY: 120, clientX: 400 }),
			overview.dataset.zoomed,
			fireEvent.wheel(plot, { deltaY: -120, ctrlKey: true, clientX: 400 }),
		]).toEqual([true, undefined, false]);
		await waitZoom("true");
		expect([
			fireEvent.wheel(plot, { deltaY: 120, shiftKey: true, clientX: 400 }),
			fireEvent.wheel(plot, { deltaY: 120, clientX: 400 }),
		]).toEqual([false, true]);
		click(whole);
		await waitZoom(undefined);

		dragRange(plot, overviewItems(traceOf(fixture)).find((i) => i.key === "l:t1:11")!);
		await waitFor(() => expect(rowData("seq")).toEqual(["11"]));
		expect(overview.dataset.zoomed).toBeUndefined();
		const rangeWidth = () => parseFloat(q("[data-range]", overview)!.style.width);
		const before = rangeWidth();
		click(btn("Zoom to the selected range")!);
		await waitZoom("true");
		expect([rowData("seq"), rangeWidth() > before * 4]).toEqual([["11"], true]);
		key("Escape");
		await waitFor(() => expect(rows()).toHaveLength(9));
		expect([btn("Zoom to the selected range"), overview.dataset.zoomed]).toEqual([null, "true"]);
	});

	it("cancels a queued wheel-pan rAF on explicit setWindow() and session switch so stale frames never overwrite zoom", async () => {
		const fixture = session();
		open("/s/t1", { sessions: [fixture] });
		const overview = await waitEl("[data-overview]");
		const plot = q("[data-overview-plot]", overview)!;
		const btn = (name: string) => within(overview).getByRole("button", { name }) as HTMLButtonElement;

		const queued = new Map<number, FrameRequestCallback>();
		let nextRafId = 1;
		const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
			const id = nextRafId++;
			queued.set(id, cb);
			return id;
		});
		const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
			queued.delete(id);
		});
		const flushRaf = () => {
			const callbacks = [...queued.values()];
			queued.clear();
			act(() => {
				for (const cb of callbacks) cb(performance.now());
			});
		};

		try {
			// Zoom in, then queue a wheel-pan rAF without flushing it yet.
			click(btn("Zoom in"));
			expect(overview.dataset.zoomed).toBe("true");
			fireEvent.wheel(plot, { deltaY: 120, shiftKey: true, clientX: 400 });
			const panRafId = nextRafId - 1;
			expect(queued.has(panRafId)).toBe(true);

			// "Show the whole session" calls setWindow(undefined) and must cancel the queued wheel-pan rAF.
			click(btn("Show the whole session"));
			expect(overview.dataset.zoomed).toBeUndefined();
			expect(cancelSpy).toHaveBeenCalledWith(panRafId);
			expect(queued.has(panRafId)).toBe(false);

			// Dragging a range near the session's end and zooming to it must not be overwritten when frames flush.
			dragRange(plot, overviewItems(traceOf(fixture)).find((i) => i.key === "l:t1:11")!);
			await waitFor(() => expect(rowData("seq")).toEqual(["11"]));
			const before = parseFloat(q("[data-range]", overview)!.style.width);
			click(btn("Zoom to the selected range"));
			expect(overview.dataset.zoomed).toBe("true");

			flushRaf();
			const rangeEl = q("[data-range]", overview);
			expect(rangeEl).not.toBeNull();
			expect(parseFloat(rangeEl!.style.width)).toBeGreaterThan(before * 4);

			// Switching trace.sessionId must also cancel any queued wheel-pan rAF so it never zooms the next session.
			const traceA = traceOf(fixture);
			const traceB: SessionTrace = { ...traceA, sessionId: "t2" };
			const standalone = render(<Overview trace={traceA} />);
			const standaloneOverview = q("[data-overview]", standalone.container)!;
			const standalonePlot = q("[data-overview-plot]", standalone.container)!;
			click(within(standaloneOverview).getByRole("button", { name: "Zoom in" }));
			expect(standaloneOverview.dataset.zoomed).toBe("true");
			fireEvent.wheel(standalonePlot, { deltaY: 120, shiftKey: true, clientX: 400 });
			const switchRafId = nextRafId - 1;
			expect(queued.has(switchRafId)).toBe(true);

			standalone.rerender(<Overview trace={traceB} />);
			expect(cancelSpy).toHaveBeenCalledWith(switchRafId);
			expect(queued.has(switchRafId)).toBe(false);
			flushRaf();
			expect(standaloneOverview.dataset.zoomed).toBeUndefined();
			standalone.unmount();
		} finally {
			rafSpy.mockRestore();
			cancelSpy.mockRestore();
		}
	});

	it("replays: plays, pauses, changes speed, and stops with Esc", async () => {
		open("/s/t1");
		const replay = await waitEl("[data-replay]");
		expect([replay.dataset.status, within(replay).getByRole("button", { name: "10×" }).getAttribute("aria-pressed")]).toEqual([
			"stopped",
			"true",
		]);
		clickBtn("60×", replay);
		expect(within(replay).getByRole("button", { name: "60×" }).getAttribute("aria-pressed")).toBe("true");
		clickBtn("Replay the session", replay);
		await waitFor(() => expect(replay.dataset.status).toBe("playing"));
		expect(q("[data-playhead]")).not.toBeNull();
		clickBtn("Pause replay", replay);
		expect(replay.dataset.status).toBe("paused");
		key("Escape");
		await waitFor(() => expect(replay.dataset.status).toBe("stopped"));
		expect(q("[data-playhead]")).toBeNull();
	});

	it("steps from record to record with reduced motion, previewing each in the inspector", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const restoreMedia = installMatchMedia((query) => query.includes("reduce"));
		try {
			const { server } = open("/s/t1");
			click(await screen.findByRole("button", { name: "Replay the session" }, firstRender));
			const current = () => q("[data-replay-current]");
			await advance(700);
			await waitFor(() => expect(current()?.dataset.kind).toBe("llm"));
			expect([
				current()?.getAttribute("aria-selected"),
				selected(),
				q("[data-inspector-preview]", inspector()) !== null,
				slideOver()?.dataset.slideOver,
				entryCalls(server.calls),
			]).toEqual(["false", null, true, "closed", []]);
			await advance(700);
			await waitFor(() => expect(current()?.dataset.kind).toBe("shell"));
			expect(qAll("[data-replay-current]")).toHaveLength(1);
		} finally {
			restoreMedia();
			vi.useRealTimers();
		}
	});
});

describe("session views", () => {
	it("switches between trajectory and transcript and remembers the choice", async () => {
		const { server, unmount } = open("/s/t1");
		await waitEl("[data-trajectory]");
		const views = screen.getByRole("radiogroup", { name: "View" });
		expect(within(views).getByRole("radio", { name: "Trajectory" }).getAttribute("aria-checked")).toBe("true");
		click(within(views).getByRole("radio", { name: "Transcript" }));
		await waitEl("[data-turn-list]", undefined);
		expect(q("[data-trajectory]")).toBeNull();
		await waitEl("[data-transcript-overview] [data-overview]", undefined);
		expect(localStorage.getItem(VIEW_STORAGE_KEY)).toBe("transcript");
		unmount();
		const second = renderApp("/s/t1", server.fetch);
		await waitEl("[data-turn-list]");
		second.unmount();
		renderApp("/s/t1?view=trajectory", server.fetch);
		await waitEl("[data-trajectory]");
	});

	it.each([
		["deep-links to a record: selects, highlights, and scrolls to it", "/s/t1?seq=5", session(), "kind", "read", "src/api.ts", true],
		["deep-links into a collapsed turn of a long session", "/s/many?seq=6", manyTurns("many"), "seq", "6", "Answer 2", false],
	] as const)("%s", async (_name, path, s, attr, val, text, checkSingle) => {
		open(path, { sessions: [s] });
		await waitFor(() => expect(q("[data-ledger-row][data-highlighted]")?.dataset[attr]).toBe(val), firstRender);
		expect(selected()?.textContent).toContain(text);
		if (checkSingle) expect(qAll("[data-highlighted]")).toHaveLength(1);
	});
});

describe("live trajectory", () => {
	beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
	afterEach(() => vi.useRealTimers());

	async function untilRefetched(calls: string[], path: string) {
		const count = () => calls.filter((c) => c === path).length;
		const before = count();
		for (let waited = 0; count() === before && waited <= LIVE_POLL_MS + TRACE_REFRESH_MS; waited += 500) await advance(500);
		await waitFor(() => expect(count()).toBe(before + 1));
	}

	it("appends new records, shows running tools, and follows the trace", async () => {
		const now = Date.now();
		const at = (ms: number) => new Date(now - 60_000 + ms).toISOString();
		const raw = (seq: number, id: string, message: Record<string, unknown>, ms: number) =>
			entry(seq, { type: "message", id, message, timestamp: at(ms) } as never);
		const u = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
		const fixture: FakeSession = {
			detail: summary("live", { title: "Live session", lastAt: at(5000), entryCount: 3, startedAt: at(0) }),
			entries: [
				entry(0, header("live")),
				raw(1, "u", { role: "user", content: "Go", timestamp: now - 60_000 }, 0),
				raw(
					2,
					"a",
					{ role: "assistant", content: [toolCall("run", "bash", { command: "sleep 100" })], usage: u, timestamp: now - 59_000 },
					1000,
				),
			],
			turns: [turn(0, 1, 2, { userText: "Go", at: at(0), durationMs: 1000 })],
		};
		const { server } = open("/s/live", { sessions: [fixture] });
		const bash = await waitFor(() => row("[data-kind='shell']"), firstRender);
		expect([bash.dataset.running, bash.textContent]).toEqual(["true", expect.stringContaining("running")]);

		fixture.entries.push(
			raw(
				3,
				"r",
				{
					role: "toolResult",
					toolCallId: "run",
					toolName: "bash",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: now - 2000,
				},
				58_000,
			),
			raw(4, "b", { role: "assistant", content: [{ type: "text", text: "All done" }], usage: u, timestamp: now - 1000 }, 59_000),
		);
		fixture.turns[0] = { ...fixture.turns[0], endSeq: 4 };
		fixture.detail = { ...fixture.detail, entryCount: 5, lastAt: new Date().toISOString() };
		await advance(LIVE_POLL_MS);
		expect(server.calls.filter((c) => c === "/api/v1/sessions/live/trace")).toHaveLength(1);
		await untilRefetched(server.calls, "/api/v1/sessions/live/trace");
		const added = await waitFor(() => row("[data-seq='4']"));
		expect([added.textContent, added.classList.contains("row-in"), row("[data-kind='shell']").dataset.running]).toEqual([
			expect.stringContaining("All done"),
			true,
			undefined,
		]);
	});

	function liveFamily() {
		const worker = child("c1", "p1", "call_agent", { agentType: "worker", description: "Fix tests" }, 1000);
		const parent = simple(
			"p1",
			"Ship it",
			[toolCall("call_agent", "Agent", { subagent_type: "worker", description: "Fix tests" })],
			[worker],
		);
		parent.detail = { ...parent.detail, entryCount: parent.entries.length, lastAt: new Date().toISOString() };
		const c1 = simple("c1", "Child prompt", []);
		const grow = () => {
			Object.assign(c1, simple("c1", "Child prompt", [toolCall("c_read", "read", { path: "README.md" })]));
			const seq = parent.entries.length;
			parent.entries.push(entry(seq, assistantMessage([{ type: "text", text: "Still going" }], 9000)));
			parent.turns[0] = { ...parent.turns[0], endSeq: seq };
			parent.detail = {
				...parent.detail,
				children: [{ ...worker, entryCount: c1.entries.length, lastAt: new Date(Date.now() - 1000).toISOString() }],
				entryCount: parent.entries.length,
				lastAt: new Date().toISOString(),
			};
		};
		return { sessions: [parent, c1], grow };
	}

	it("shows an expanded subagent's refetched trace even when it lands in the same millisecond as the one it replaces", async () => {
		const family = liveFamily();
		const { server } = open("/s/p1", { sessions: family.sessions });
		const agent = await waitFor(() => row("[data-kind='agent'][data-seq='2']"), firstRender);
		vi.spyOn(Date, "now").mockReturnValue(Date.now());
		clickBtn("Expand subagent", agent);
		await waitFor(() => expect(qAll("[data-ledger-row][data-depth='1']").length).toBeGreaterThan(0));
		expect(q("[data-ledger-row][data-depth='1'][data-kind='read']")).toBeNull();
		family.grow();
		await untilRefetched(server.calls, "/api/v1/sessions/c1/trace");
		await waitEl("[data-ledger-row][data-depth='1'][data-kind='read']", undefined);
	});

	it("splits a subagent's refetched trace into the breakdown even when it lands in the same millisecond as the one it replaces", async () => {
		const family = liveFamily();
		const { server } = open("/s/p1", { sessions: family.sessions });
		const strip = await waitEl("[data-breakdown]");
		const kinds = () => qAll("[data-breakdown-family]", strip).map((i) => i.dataset.breakdownFamily);
		vi.spyOn(Date, "now").mockReturnValue(Date.now());
		clickBtn(/By model and tool/, strip);
		clickBtn("Split", strip);
		await waitFor(() => expect(q("[data-breakdown-total]", strip)?.textContent).toContain("2 sessions"));
		expect(kinds()).not.toContain("read");
		family.grow();
		await untilRefetched(server.calls, "/api/v1/sessions/c1/trace");
		await waitFor(() => expect(kinds()).toContain("read"));
	});
});

describe("subagents in the ledger", () => {
	it("expands an Agent row into its child's records lazily, and nests again", async () => {
		const { server } = open("/s/p1", { sessions: agents() });
		const agent = await waitFor(() => row("[data-kind='agent'][data-seq='2']"), firstRender);
		expectText(agent.textContent, ["worker", "Fix tests"]);
		expect(server.calls.some((c) => c.startsWith("/api/v1/sessions/c1"))).toBe(false);
		clickBtn("Expand subagent", agent);
		await waitFor(() => expect(qAll("[data-ledger-row][data-depth='1']").length).toBeGreaterThan(0));
		expect([
			server.calls.includes("/api/v1/sessions/c1/trace"),
			server.calls.some((c) => c.startsWith("/api/v1/sessions/c1/entries")),
		]).toEqual([true, false]);
		const nested = row("[data-depth='1'][data-kind='agent']");
		expect([
			nested.textContent,
			within(nested)
				.getByRole("link", { name: /Open as page/ })
				.getAttribute("href"),
		]).toEqual([expect.stringContaining("recon"), "/s/c1n"]);
		clickBtn("Expand subagent", nested);
		await waitEl("[data-ledger-row][data-depth='2'][data-kind='read']", undefined);
		expect(server.calls).toContain("/api/v1/sessions/c1n/trace");
		click(row("[data-depth='2'][data-kind='read']"));
		await waitFor(() => expect(entryCalls(server.calls)).toContain("/api/v1/sessions/c1n/entries?from=2&to=2&limit=1"));
	});

	it("lists a workflow's children as rows, each expandable", async () => {
		const { server } = open("/s/p1", { sessions: agents() });
		const workflow = await waitFor(() => row("[data-kind='agent'][data-seq='4']"), firstRender);
		expectText(workflow.textContent, ["review-fanout", "2 agents"]);
		clickBtn("Expand subagent", workflow);
		await waitFor(() => expect(qAll("[data-ledger-row][data-record='child']")).toHaveLength(2));
		const children = qAll("[data-ledger-row][data-record='child']");
		expect([children.map((n) => n.dataset.child), server.calls.some((c) => c.includes("/w1/") || c.includes("/w2/"))]).toEqual([
			["w1", "w2"],
			false,
		]);
		clickBtn("Expand subagent", children[1]);
		await waitFor(() => expect(server.calls).toContain("/api/v1/sessions/w2/trace"));
		expect(server.calls).not.toContain("/api/v1/sessions/w1/trace");
	});
});

describe("time breakdown", () => {
	const kinds = (node: HTMLElement) => qAll("[data-breakdown-family]", node).map((i) => i.dataset.breakdownFamily);
	const traces = (calls: string[]) => calls.filter((c) => c.endsWith("/trace"));

	it("shows time by kind under the strip map, splits subagents into their own calls on request, and remembers both choices", async () => {
		const { server, unmount } = open("/s/p1", { sessions: agents() });
		const strip = await waitEl("[data-breakdown]");
		const toggle = within(strip).getByRole("button", { name: /By model and tool/ });
		expect([
			screen.getByRole("region", { name: "Timeline" }).contains(strip),
			strip.dataset.mode,
			toggle.getAttribute("aria-expanded"),
			kinds(strip),
		]).toEqual([true, "one", "false", []]);
		click(toggle);
		expect([toggle.getAttribute("aria-expanded"), kinds(strip), traces(server.calls)]).toEqual([
			"true",
			["llm", "agent", "between"],
			["/api/v1/sessions/p1/trace"],
		]);
		const split = within(strip).getByRole("button", { name: "Split" });
		click(split);
		expect(split.getAttribute("aria-pressed")).toBe("true");
		await waitFor(() => expect(q("[data-breakdown-total]", strip)?.textContent).toContain("5 sessions"), firstRender);
		expect(new Set(traces(server.calls))).toEqual(new Set(["p1", "c1", "w1", "w2", "c1n"].map((id) => `/api/v1/sessions/${id}/trace`)));
		expect([
			strip.dataset.mode,
			kinds(strip),
			q("[data-breakdown-loading]", strip),
			qAll("[data-breakdown-item]", within(strip).getByRole("region", { name: "Read & search" })).map((i) => i.dataset.breakdownItem),
		]).toEqual(["split", ["llm", "read", "between"], null, ["read"]]);
		unmount();
		renderApp("/s/p1", server.fetch);
		const again = await waitEl("[data-breakdown]");
		expect([again.dataset.mode, q("[data-breakdown-kinds]", again) !== null, q("[data-breakdown-details]", again) !== null]).toEqual([
			"split",
			true,
			true,
		]);
	});

	it("counts only the range dragged on the strip map, and clears it from its own chip", async () => {
		const fixture = session();
		open("/s/t1", { sessions: [fixture] });
		const strip = await waitEl("[data-breakdown]");
		clickBtn(/By model and tool/, strip);
		const total = () => q("[data-breakdown-total]", strip)?.textContent;
		await waitFor(() => expect(rows()).toHaveLength(9), firstRender);
		const whole = total();
		expect([whole, strip.hasAttribute("data-range")]).toEqual([expect.stringContaining("9 calls"), false]);

		dragRange(q("[data-overview-plot]")!, overviewItems(traceOf(fixture)).find((i) => i.key === "l:t1:11")!);
		await waitFor(() => expect(rowData("seq")).toEqual(["11"]));
		expect([strip.hasAttribute("data-range"), kinds(strip).filter((k) => k !== "between"), total()]).toEqual([
			true,
			["llm"],
			expect.stringContaining("1 call"),
		]);
		const label = q("[data-clear-range] .tnum")?.textContent;
		expect(label).toMatch(/^\d.*–\d/);
		const chip = within(strip).getByRole("button", { name: /Clear range/ });
		expect(chip.textContent).toContain(label!);
		click(chip);
		await waitFor(() => expect(rows()).toHaveLength(9));
		expect([q("[data-clear-range]"), q("[data-overview] [data-range]"), strip.hasAttribute("data-range"), total()]).toEqual([
			null,
			null,
			false,
			whole,
		]);
	});

	it("has no subagent switch for a session without subagents", async () => {
		open("/s/t1");
		const strip = await waitEl("[data-breakdown]");
		clickBtn(/By model and tool/, strip);
		expect(kinds(strip)).toEqual(expect.arrayContaining(["llm", "shell", "read", "write"]));
		expect(within(strip).queryByRole("group", { name: "Subagents" })).toBeNull();
	});

	it("resizes the ledger/inspector split and clears stale inspector content when filters match 0 rows", async () => {
		await openT1();
		expect(screen.queryByRole("separator", { name: "Resize ledger and inspector" })).toBeNull();
		click(row("[data-seq='2'][data-kind='llm']"));
		await waitEl("[data-usage]", undefined, inspector());
		const splitter = screen.getByRole("separator", { name: "Resize ledger and inspector" });
		expect(splitter.getAttribute("aria-valuenow")).toBe("56");
		for (const [k, val] of [
			["ArrowLeft", "54"],
			["End", "72"],
			["Home", "38"],
		] as const) {
			fireEvent.keyDown(splitter, { key: k });
			expect(splitter.getAttribute("aria-valuenow")).toBe(val);
		}
		setFilter("zzzz-no-match");
		await waitFor(() => expect(rows()).toHaveLength(0));
		expect([q("[data-usage]", inspector()), q("[data-inspector-empty='filtered']", inspector())?.textContent]).toEqual([
			null,
			expect.stringContaining("No records match the current filter."),
		]);
	});
});

describe("trajectory virtualization", () => {
	it(
		"keeps a 5,000-entry session under 300 entry nodes, expanded and scrolled",
		async () => {
			restore();
			restore = mockLayout({ viewport: 800, rowHeight: 100 });
			const entries: Entry[] = [entry(0, header("big")), entry(1, userMessage("Run the migration"))];
			const turns: Turn[] = [];
			for (let seq = 2, call = 0, start = 1; seq < 5000; ) {
				const id = `call_${call++}`;
				entries.push(
					entry(seq++, assistantMessage([toolCall(id, "bash", { command: `step ${id}` })], seq * 100)),
					entry(seq++, toolResultMessage(id, "bash", `done ${id}`, { at: seq * 100 })),
				);
				if (call % 100 === 0) {
					turns.push(turn(turns.length, start, seq - 1, { at: iso(start * 100), durationMs: (seq - start) * 100 }));
					if (seq < 5000) entries.push(entry(seq, userMessage(`Continue ${turns.length}`, seq * 100)));
					start = seq++;
				}
			}
			expect(entries.length).toBeGreaterThanOrEqual(5000);
			const { server } = open("/s/big", { sessions: [{ detail: summary("big", { entryCount: entries.length }), entries, turns }] });
			const count = () => document.querySelectorAll("[data-turn], [data-entry-seq]").length;
			await waitFor(() => expect(count()).toBeGreaterThan(0), firstRender);
			expect(count()).toBeLessThan(300);
			clickBtn(/Collapse all|Expand all/);
			if (screen.queryByRole("button", { name: "Expand all" })) clickBtn("Expand all");
			await waitFor(() => expect(q("[data-ledger-count]")?.textContent).toBe("5k records"));
			const pane = q("[data-ledger] [data-scroll-pane]")!;
			for (const fraction of [0.25, 0.5, 0.99]) {
				await act(async () => {
					pane.scrollTop = (pane.scrollHeight - pane.clientHeight) * fraction;
					pane.dispatchEvent(new Event("scroll"));
				});
				await waitFor(() => expect(rows().length).toBeGreaterThan(0));
				expect(count()).toBeLessThan(300);
			}
			expect([Math.max(...rowData("seq").map(Number)) > 4000, entryCalls(server.calls)]).toEqual([true, []]);
		},
		largeSessionTest,
	);
});
