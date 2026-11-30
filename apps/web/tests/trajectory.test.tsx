import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChildSession, Entry, RawEntry, SessionLink, Turn } from "../src/lib/types";
import { VIEW_STORAGE_KEY } from "../src/pages/SessionView";
import { LIVE_POLL_MS, TRACE_REFRESH_MS } from "../src/session/live";
import { foldGaps, layoutOverview, makeScale, overviewLanes, traceIntervals } from "../src/trace/axis";
import { formatPhase } from "../src/trace/format";
import { LADDER_OPEN_KEY } from "../src/trace/Ladder";
import { assistantMessage, entry, header, iso, summary, toolCall, toolResultMessage, turn, userMessage } from "./support/fixtures";
import { installMatchMedia } from "./support/media";
import { firstRender, largeSessionTest, mockLayout, renderApp } from "./support/render";
import { anthropicPayload, modelRequest } from "./support/requests";
import { createFakeServer, traceOf, type FakeSession } from "./support/server";
import { entryCalls, inspector, key, row, rows, selected, session, slideOver } from "./support/trajectory";
import { ticketFamily } from "./support/tickets";

function child(id: string, parent: string, toolCallId: string, link: Partial<SessionLink>, at: number): ChildSession {
	return {
		...summary(id, { parentSessionId: parent, startedAt: iso(at), lastAt: iso(at + 5000), title: `Child ${id}` }),
		parentToolCallId: toolCallId,
		link: { kind: "subagent", parentSessionId: parent, parentToolCallId: toolCallId, ...link },
	};
}

function simple(id: string, prompt: string, calls: ReturnType<typeof toolCall>[], children: ChildSession[] = []): FakeSession {
	const entries: Entry[] = [entry(0, header(id)), entry(1, userMessage(prompt))];
	let seq = 2;
	for (const call of calls) {
		entries.push(entry(seq++, assistantMessage([call], 1000 + seq * 100)));
		entries.push(entry(seq++, toolResultMessage(call.id, call.name, `${call.name} finished`, { at: 1050 + seq * 100 })));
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
	const parent = simple(
		"p1",
		"Ship it",
		[toolCall("call_agent", "Agent", { subagent_type: "worker", description: "Fix tests" }), toolCall("call_wf", "SubagentWorkflow", { name: "review-fanout" })],
		[worker, reviewA, reviewB],
	);
	const c1 = simple("c1", "Child prompt", [toolCall("call_nested", "Agent", { subagent_type: "recon", description: "Look around" })], [nested]);
	return [parent, c1, simple("c1n", "Nested prompt", [toolCall("n_read", "read", { path: "README.md" })]), simple("w1", "Review A", []), simple("w2", "Review B", [])];
}

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
});
afterEach(() => restore());

describe("trajectory ledger", () => {
	it("shows one row per record under sticky turn headers, with badges by family and summaries", async () => {
		const server = createFakeServer({ sessions: [session()] });
		renderApp("/s/t1", server.fetch);
		await waitFor(() => expect(rows().length).toBe(9), firstRender);
		expect(document.querySelector("[data-trajectory]")).not.toBeNull();
		expect(server.calls).toContain("/api/v1/sessions/t1/trace");
		// The ledger needs no entries.
		expect(entryCalls(server.calls)).toEqual([]);
		expect(rows().map((node) => `${node.dataset.turnIndex}:${node.dataset.seq}:${node.dataset.kind}:${node.querySelector("[data-badge]")?.textContent}`)).toEqual([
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
		const head = document.querySelector<HTMLElement>("[data-turn='0'][data-turn-head]")!;
		expect(head.textContent).toContain("Turn 1");
		// Markdown marks are dropped in the one-line prompt.
		expect(head.textContent).toContain("Fix the flaky test");
		expect(head.textContent).toContain("1 err");
		const bash = row("[data-kind='shell']");
		expect(bash.dataset.error).toBe("true");
		expect(bash.textContent).toContain("$ npm test");
		expect(bash.textContent).not.toContain("--watch");
		// The exit code is known only once the result is loaded.
		expect(within(bash).getByText("failed")).toBeTruthy();
		expect(row("[data-seq='2'][data-kind='llm']").textContent).toContain("→ bash");
		expect(row("[data-seq='4'][data-kind='llm']").textContent).toContain("read · grep");
		expect(row("[data-kind='read']").textContent).toContain("src/api.ts");
		expect(row("[data-seq='9']").textContent).toContain("Fixed the retry count.");
		// Durations come from the trace: 1.5 s for the first call, 2.5 s for the failing command after it.
		expect(row("[data-seq='2'][data-kind='llm']").textContent).toContain("1.5s");
		expect(bash.textContent).toContain("2.5s");
		const listbox = screen.getByRole("listbox", { name: "Session records" });
		expect(within(listbox).getAllByRole("option").every((option) => option.getAttribute("aria-selected") === "false")).toBe(true);
	});

	it("keeps the shortcuts and colors in the toolbar's help, and the inspector hidden until something is inspected", async () => {
		renderApp("/s/t1", createFakeServer({ sessions: [session()] }).fetch);
		const shell = await waitFor(() => row("[data-kind='shell']"), firstRender);
		const pane = slideOver()!;
		expect(pane.dataset.inspectorPane).toBe("hidden");
		expect(pane.className).toContain("min-[1200px]:hidden");
		expect(pane.textContent).not.toContain("fold a turn");
		expect(document.querySelector("[data-trajectory]")?.textContent).not.toContain("Drag to filter");

		const help = document.querySelector<HTMLElement>("[data-ledger-help]")!;
		const tip = within(help).getByRole("tooltip");
		const button = within(help).getByRole("button", { name: "Keyboard shortcuts and colors" });
		expect(button.getAttribute("aria-describedby")).toBe(tip.id);
		for (const text of ["filter the timeline by time", "fold a turn", "Model call", "Error"]) expect(tip.textContent).toContain(text);

		fireEvent.click(shell);
		expect(pane.dataset.inspectorPane).toBe("shown");
		expect(pane.className).not.toContain("min-[1200px]:hidden");

		// `?` opens the help; Esc there closes it and keeps the selection.
		fireEvent.keyDown(document.body, { key: "?" });
		expect(document.activeElement).toBe(button);
		fireEvent.keyDown(button, { key: "Escape" });
		expect(document.activeElement).not.toBe(button);
		expect(selected()).toBe(row("[data-kind='shell']"));
		expect(pane.dataset.inspectorPane).toBe("shown");
	});

	it("names a model call by its bare model and leaves the provider out of its input", async () => {
		const call = toolCall("c_ls", "ls", { path: "." });
		const routed = { model: "codex/gpt-6.1-sol@1m", provider: "magpie-internal", api: "openai-responses" };
		const entries: Entry[] = [
			entry(0, header("m1")),
			entry(1, userMessage("List")),
			entry(2, assistantMessage([call], 1200, routed)),
			entry(3, toolResultMessage(call.id, call.name, "ok", { at: 1300 })),
		];
		const server = createFakeServer({ sessions: [{ detail: summary("m1", { title: "List" }), entries, turns: [turn(0, 1, 3, { userText: "List", modelCalls: 1, toolCalls: 1 })] }] });
		renderApp("/s/m1", server.fetch);
		fireEvent.click(await waitFor(() => row("[data-seq='2'][data-kind='llm']"), firstRender));
		await waitFor(() => expect(inspector().textContent).toContain("gpt-6.1-sol"));
		fireEvent.click(within(inspector()).getByRole("tab", { name: "Input" }));
		const input = await waitFor(() => inspector().querySelector("[data-json-tree]")!);
		expect(input.textContent).toContain("gpt-6.1-sol");
		expect(input.textContent).toContain("openai-responses");
		expect(input.textContent).not.toContain("codex/");
		expect(input.textContent).not.toContain("@1m");
		expect(input.textContent).not.toContain("provider");
		expect(input.textContent).not.toContain("magpie-internal");
		// The raw entry stays as pi wrote it.
		fireEvent.click(within(inspector()).getByRole("tab", { name: "Raw" }));
		expect(inspector().textContent).toContain('"model": "codex/gpt-6.1-sol@1m"');
	});

	it("inspects a record, loading only its entries, with Rendered, Input, Output, and Raw tabs", async () => {
		const server = createFakeServer({ sessions: [session()] });
		renderApp("/s/t1", server.fetch);
		expect(document.querySelector("[data-inspector-empty]")).toBeNull();
		fireEvent.click(await waitFor(() => row("[data-kind='shell']"), firstRender));
		expect(selected()).toBe(row("[data-kind='shell']"));
		await waitFor(() => expect(inspector().querySelector("[data-tool='bash']")).not.toBeNull());
		expect(inspector().dataset.tab).toBe("rendered");
		expect(entryCalls(server.calls)).toEqual(["/api/v1/sessions/t1/entries?from=2&to=2&limit=1", "/api/v1/sessions/t1/entries?from=3&to=3&limit=1"]);
		expect(within(inspector()).getByRole("alert").textContent).toContain("Exited with code 1");

		fireEvent.click(within(inspector()).getByRole("tab", { name: "Input" }));
		expect(inspector().dataset.tab).toBe("input");
		expect(inspector().querySelector("[data-json-tree]")?.textContent).toContain("command");
		fireEvent.click(within(inspector()).getByRole("tab", { name: "Output" }));
		expect(inspector().textContent).toContain("1 failed");
		fireEvent.click(within(inspector()).getByRole("tab", { name: "Raw" }));
		expect(inspector().textContent).toContain('"toolCallId": "c_bash"');
		expect(localStorage.getItem("pika-inspector-tab")).toBe("raw");

		// Selecting the edit reuses the cache for nothing it does not need and shows its diff.
		fireEvent.click(row("[data-kind='write']"));
		fireEvent.click(within(inspector()).getByRole("tab", { name: "Rendered" }));
		await waitFor(() => expect(inspector().querySelector("[data-diff]")).not.toBeNull());
		expect(inspector().querySelector("[data-diffstat]")?.getAttribute("data-diffstat")).toBe("+2 -1");
		// Once loaded, the ledger row shows the diffstat too.
		await waitFor(() => expect(row("[data-kind='write'] [data-diffstat]")).toBeTruthy());
		expect(entryCalls(server.calls)).toHaveLength(4);
	});

	it("shows what the model saw in the Context tab, with the drawer's attributes", async () => {
		const server = createFakeServer({ sessions: [session()], requests: [modelRequest("r1", anthropicPayload)] });
		renderApp("/s/t1", server.fetch);
		fireEvent.click(await waitFor(() => row("[data-seq='2'][data-kind='llm']"), firstRender));
		await waitFor(() => expect(within(inspector()).getByRole("button", { name: /Thinking/ })).toBeTruthy());
		expect(inspector().textContent).toContain("npm test");
		expect(inspector().querySelector("[data-usage]")?.textContent).toContain("8,000");
		fireEvent.click(within(inspector()).getByRole("tab", { name: "Context" }));
		const panel = await waitFor(() => {
			const node = inspector().querySelector<HTMLElement>("[data-context-panel='r1']");
			if (!node?.querySelector("[data-context-message]")) throw new Error("no context yet");
			return node;
		});
		expect(server.calls).toContain("/api/v1/requests/r1");
		expect(panel.querySelector("[data-system-sections]")).not.toBeNull();
		fireEvent.click(within(panel).getByRole("button", { name: "1 tool declaration" }));
		fireEvent.click(within(panel).getByRole("button", { name: "Show the reconstructed request" }));
		expect(panel.querySelector("[data-tool-decl='read']")).not.toBeNull();
		expect(panel.querySelector("[data-raw-json]")).not.toBeNull();
		expect(within(panel).getByText("Anthropic messages")).toBeTruthy();
		// A model call without a captured request says so.
		fireEvent.click(row("[data-seq='9']"));
		await waitFor(() => expect(inspector().textContent).toContain("No request or context snapshot was captured"));
	});

	it("reconstructs inline pi-extensions.context-snapshot in the Context tab even when requestId is absent or isError is set", async () => {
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
		const server = createFakeServer({
			sessions: [
				{
					detail: summary("t-inline", { entryCount: entries.length }),
					entries,
					turns: [turn(0, 2, 3, { userText: "Inspect inline context", modelCalls: 1, toolCalls: 0 })],
				},
			],
		});
		renderApp("/s/t-inline", server.fetch);
		fireEvent.click(await waitFor(() => row("[data-seq='3'][data-kind='llm']"), firstRender));
		fireEvent.click(within(inspector()).getByRole("tab", { name: "Context" }));
		const panel = await waitFor(() => {
			const node = inspector().querySelector<HTMLElement>("[data-context-panel='3']");
			if (!node?.querySelector("[data-context-message]")) throw new Error("no inline context yet");
			return node;
		});
		expect(panel.textContent).toContain("System from inline snapshot");
		expect(panel.textContent).toContain("Inspect inline context");
		expect(server.calls.some((call) => call.startsWith("/api/v1/requests/"))).toBe(false);
	});

	it("shows a timed model call's provider row, key, tooltip, and ladder, and nothing new without timing", async () => {
		const fixture = session();
		const trace = traceOf(fixture);
		const call = trace.records.find((record) => record.kind === "llm" && record.seq === 2)!;
		if (call.kind !== "llm" || call.start === undefined || call.end === undefined) throw new Error("no timed call");
		expect(call.end - call.start).toBeGreaterThanOrEqual(1000);
		Object.assign(call, { sentAt: call.start + 20, responseAt: call.start + 330, firstTokenAt: call.start + 900, firstToken: "thinking" });
		renderApp("/s/t1", createFakeServer({ sessions: [fixture], traces: { t1: trace } }).fetch);
		const overview = await waitFor(() => {
			const node = document.querySelector<HTMLElement>("[data-overview]");
			if (!node) throw new Error("no overview");
			return node;
		}, firstRender);
		const labels = [...overview.querySelectorAll("[data-overview-rows] span")].map((node) => node.textContent);
		expect(labels).toEqual(["Turns", "Provider", "Model calls", "Tools", "Subagents"]);
		expect(document.querySelector("[data-phase-key]")?.textContent).toBe("WaitingStreaming");

		// Hovering the call's provider bar shows the model call, with its time to first token.
		const items = layoutOverview(trace, makeScale(foldGaps(traceIntervals(trace)), 800), overviewLanes(true));
		const bar = items.find((item) => item.lane === "provider")!;
		const plot = overview.querySelector<HTMLElement>("[data-overview-plot]")!;
		fireEvent.pointerMove(plot, { clientX: (bar.x0 + bar.x1) / 2, clientY: (bar.y0 + bar.y1) / 2 });
		const tooltip = within(overview).getByRole("tooltip");
		expect(tooltip.textContent).toContain("LLM");
		expect(tooltip.querySelector("[data-tooltip-ttft]")?.textContent).toBe(`TTFT 880 ms · streamed ${formatPhase(call.end - call.start - 900)} · first token: thinking`);

		fireEvent.click(row("[data-seq='2'][data-kind='llm']"));
		const ladder = await waitFor(() => {
			const node = inspector().querySelector<HTMLElement>("[data-ladder]");
			if (!node) throw new Error("no ladder");
			return node;
		});
		// Folded by default, keeping its summary figures on one line until opened.
		const toggle = within(ladder).getByRole("button", { name: /Timing/ });
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(ladder.dataset.open).toBe("false");
		expect(within(ladder).queryByRole("img")).toBeNull();
		expect(ladder.querySelector("[data-ladder-summary]")?.textContent).toContain("TTFT 880 ms · streamed");

		fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(ladder.dataset.open).toBe("true");
		expect(ladder.querySelector("[data-ladder-ttft]")?.textContent).toBe("880 ms");
		expect([...ladder.querySelectorAll("[data-ladder-arrow]")].map((node) => node.getAttribute("data-ladder-arrow"))).toEqual(["request", "headers", "first token", "done"]);
		expect(ladder.textContent).toContain("+310 ms");
		expect(ladder.textContent).toContain("+880 ms");
		expect(within(ladder).getByRole("img").getAttribute("aria-label")).toContain("first token after 880 ms");
		expect(localStorage.getItem(LADDER_OPEN_KEY)).toBe("open");

		// A call without timing shows nothing new.
		fireEvent.click(row("[data-seq='9']"));
		await waitFor(() => expect(inspector().textContent).toContain("Fixed the retry count."));
		expect(inspector().querySelector("[data-ladder]")).toBeNull();

		// Back on the timed call, the ladder remembers it was opened, and folds again on click.
		fireEvent.click(row("[data-seq='2'][data-kind='llm']"));
		const reopened = await waitFor(() => {
			const node = inspector().querySelector<HTMLElement>("[data-ladder]");
			if (!node) throw new Error("no ladder");
			return node;
		});
		expect(reopened.dataset.open).toBe("true");
		expect(reopened.querySelector("[data-ladder-ttft]")?.textContent).toBe("880 ms");
		fireEvent.click(within(reopened).getByRole("button", { name: /Timing/ }));
		expect(reopened.dataset.open).toBe("false");
		expect(within(reopened).queryByRole("img")).toBeNull();
		expect(localStorage.getItem(LADDER_OPEN_KEY)).toBe("closed");
	});

	it("keeps the timeline as it was for a session without timing", async () => {
		renderApp("/s/t1", createFakeServer({ sessions: [session()] }).fetch);
		const overview = await waitFor(() => {
			const node = document.querySelector<HTMLElement>("[data-overview]");
			if (!node) throw new Error("no overview");
			return node;
		}, firstRender);
		const labels = [...overview.querySelectorAll("[data-overview-rows] span")].map((node) => node.textContent);
		expect(labels).toEqual(["Turns", "Model calls", "Tools", "Subagents"]);
		expect(document.querySelector("[data-phase-key]")).toBeNull();
		fireEvent.click(row("[data-seq='2'][data-kind='llm']"));
		await waitFor(() => expect(inspector().querySelector("[data-usage]")).not.toBeNull());
		expect(inspector().querySelector("[data-ladder]")).toBeNull();
	});

	it("moves with j, k, and arrows, folds turns with ← and →, jumps with [ and ], and filters with /", async () => {
		const server = createFakeServer({ sessions: [session()] });
		renderApp("/s/t1", server.fetch);
		await waitFor(() => expect(rows().length).toBe(9), firstRender);
		key("j");
		await waitFor(() => expect(selected()?.dataset.seq).toBe("2"));
		key("ArrowDown");
		await waitFor(() => expect(selected()?.dataset.kind).toBe("shell"));
		key("k");
		await waitFor(() => expect(selected()?.dataset.kind).toBe("llm"));
		// ← folds the turn and selects its header; → unfolds it.
		key("ArrowLeft");
		await waitFor(() => expect(rows().map((node) => node.dataset.turnIndex)).toEqual(["1"]));
		expect(document.querySelector("[data-turn='0'] button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("false");
		key("ArrowRight");
		await waitFor(() => expect(rows()).toHaveLength(9));
		key("]");
		await waitFor(() => expect(inspector().textContent).toContain("Prompt 2"));
		key("[");
		await waitFor(() => expect(inspector().textContent).toContain("Prompt 1"));
		key("Enter");
		await waitFor(() => expect(rows().map((node) => node.dataset.turnIndex)).toEqual(["1"]));
		// `/` focuses the ledger's filter instead of opening search.
		key("/");
		const input = screen.getByRole("searchbox", { name: "Filter records" });
		expect(document.activeElement).toBe(input);
		expect(screen.getByRole("heading", { name: "Fix the flaky test", level: 1 })).toBeTruthy();
		fireEvent.change(input, { target: { value: "grep" } });
		await waitFor(() => expect(rows().map((node) => node.dataset.kind)).toEqual(["read"]));
		// Esc clears the filter; the turn folded with Enter stays folded.
		fireEvent.keyDown(input, { key: "Escape" });
		await waitFor(() => expect(rows().map((node) => node.dataset.turnIndex)).toEqual(["1"]));
	});

	it("filters by text, family, and errors, and counts what it shows", async () => {
		renderApp("/s/t1", createFakeServer({ sessions: [session()] }).fetch);
		await waitFor(() => expect(rows().length).toBe(9), firstRender);
		const count = () => document.querySelector("[data-ledger-count]")?.textContent;
		expect(count()).toBe("9 records");
		fireEvent.change(screen.getByRole("searchbox", { name: "Filter records" }), { target: { value: "api.ts" } });
		await waitFor(() => expect(rows().map((node) => node.dataset.kind)).toEqual(["read", "write"]));
		expect(count()).toBe("2 of 9");
		fireEvent.change(screen.getByRole("searchbox", { name: "Filter records" }), { target: { value: "" } });
		// Kinds are picked in a menu, each with its full name and count; it stays open while they are toggled.
		fireEvent.click(screen.getByRole("button", { name: "Kinds" }));
		const llm = screen.getByRole("menuitemcheckbox", { name: /Model call/ });
		expect(llm.textContent).toContain("5");
		fireEvent.click(llm);
		await waitFor(() => expect(rows().every((node) => node.dataset.kind === "llm")).toBe(true));
		expect(rows()).toHaveLength(5);
		expect(llm.getAttribute("aria-checked")).toBe("true");
		expect(screen.getByRole("button", { name: "Kinds: Model call" })).toBeTruthy();
		// Esc in the menu closes it and keeps the filter.
		fireEvent.keyDown(llm, { key: "Escape" });
		await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
		expect(rows()).toHaveLength(5);
		fireEvent.click(screen.getByRole("button", { name: "Kinds: Model call" }));
		fireEvent.click(document.querySelector<HTMLElement>("[data-family-filter='llm']")!);
		fireEvent.click(document.querySelector<HTMLElement>("[data-errors-filter]")!);
		await waitFor(() => expect(rows().map((node) => node.dataset.kind)).toEqual(["shell"]));
		// The turn without a match is hidden.
		expect(document.querySelector("[data-turn='1']")).toBeNull();
		key("Escape");
		await waitFor(() => expect(rows()).toHaveLength(9));
	});

	it("starts with all turns expanded up to 40, else the last three, and collapses or expands them all", async () => {
		const entries: Entry[] = [entry(0, header("many"))];
		const turns: Turn[] = [];
		for (let i = 0; i < 45; i++) {
			const seq = 1 + i * 2;
			entries.push(entry(seq, userMessage(`Question ${i}`, i * 10_000)), entry(seq + 1, assistantMessage([{ type: "text", text: `Answer ${i}` }], i * 10_000 + 2000)));
			turns.push(turn(i, seq, seq + 1, { userText: `Question ${i}`, at: iso(i * 10_000), durationMs: 2000 }));
		}
		renderApp("/s/many", createFakeServer({ sessions: [{ detail: summary("many", { entryCount: entries.length }), entries, turns }] }).fetch);
		await waitFor(() => expect(rows().map((node) => node.dataset.turnIndex)).toEqual(["42", "43", "44"]), firstRender);
		const expanded = () => [...document.querySelectorAll("[data-turn-head] button[aria-expanded='true']")].length;
		expect(expanded()).toBe(3);
		fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
		await waitFor(() => expect(rows()).toHaveLength(0));
		fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
		await waitFor(() => expect(rows()).toHaveLength(45));
	});
});

describe("trajectory overview", () => {
	it("describes the session in text, selects a record on click, and brushes a time range", async () => {
		const fixture = session();
		renderApp("/s/t1", createFakeServer({ sessions: [fixture] }).fetch);
		const overview = await waitFor(() => {
			const node = document.querySelector<HTMLElement>("[data-overview]");
			if (!node) throw new Error("no overview");
			return node;
		}, firstRender);
		expect(overview.getAttribute("aria-label")).toBe("Session timeline: 2 turns, 5 model calls, 4 tool calls, 1m 10s active.");
		expect(overview.querySelectorAll("canvas")).toHaveLength(2);
		// The plot is 800 px wide in jsdom; place the edit call the way the overview does.
		const trace = traceOf(fixture);
		const items = layoutOverview(trace, makeScale(foldGaps(traceIntervals(trace)), 800), overviewLanes());
		const edit = items.find((item) => item.key === "t:t1:c_edit")!;
		const plot = overview.querySelector<HTMLElement>("[data-overview-plot]")!;
		const at = { clientX: (edit.x0 + edit.x1) / 2, clientY: (edit.y0 + edit.y1) / 2, button: 0 };
		fireEvent.pointerMove(plot, at);
		expect(within(overview).getByRole("tooltip").textContent).toContain("EDIT");
		fireEvent.pointerDown(plot, at);
		fireEvent.pointerUp(plot, at);
		await waitFor(() => expect(selected()?.dataset.kind).toBe("write"));
		// jsdom's viewport is narrow: the inspector slides over, and Esc closes it first.
		expect(slideOver()?.dataset.slideOver).toBe("open");
		key("Escape");
		await waitFor(() => expect(slideOver()?.dataset.slideOver).toBe("closed"));

		// Dragging filters the ledger to the range; Esc clears it.
		const llm = items.find((item) => item.key === "l:t1:11")!;
		fireEvent.pointerDown(plot, { clientX: llm.x0 - 4, clientY: 30, button: 0 });
		fireEvent.pointerMove(plot, { clientX: llm.x1 + 4, clientY: 30 });
		fireEvent.pointerUp(plot, { clientX: llm.x1 + 4, clientY: 30 });
		await waitFor(() => expect(rows().map((node) => node.dataset.seq)).toEqual(["11"]));
		expect(document.querySelector("[data-clear-range]")).not.toBeNull();
		expect(overview.querySelector("[data-range]")).not.toBeNull();
		key("Escape");
		await waitFor(() => expect(rows()).toHaveLength(9));
		expect(document.querySelector("[data-clear-range]")).toBeNull();
	});

	it("zooms with the buttons and ⌘/Ctrl + wheel, leaves a plain wheel to the page, and zooms to a dragged range", async () => {
		const fixture = session();
		renderApp("/s/t1", createFakeServer({ sessions: [fixture] }).fetch);
		const overview = await waitFor(() => {
			const node = document.querySelector<HTMLElement>("[data-overview]");
			if (!node) throw new Error("no overview");
			return node;
		}, firstRender);
		const plot = overview.querySelector<HTMLElement>("[data-overview-plot]")!;
		const button = (name: string) => within(overview).queryByRole("button", { name }) as HTMLButtonElement | null;
		const whole = button("Show the whole session")!;
		// The full view: nothing to zoom out of, no navigator, and no range to zoom to.
		expect(whole.disabled).toBe(true);
		expect(button("Zoom out")!.disabled).toBe(true);
		expect(button("Zoom to the selected range")).toBeNull();
		expect(overview.dataset.zoomed).toBeUndefined();
		expect(overview.querySelector("[data-overview-navigator]")).toBeNull();

		fireEvent.click(button("Zoom in")!);
		await waitFor(() => expect(overview.dataset.zoomed).toBe("true"));
		expect(overview.querySelector("[data-overview-navigator]")).not.toBeNull();
		expect(whole.disabled).toBe(false);
		fireEvent.click(whole);
		await waitFor(() => expect(overview.dataset.zoomed).toBeUndefined());
		expect(whole.disabled).toBe(true);
		expect(overview.querySelector("[data-overview-navigator]")).toBeNull();

		// A plain wheel scrolls the page; ⌘/Ctrl + wheel zooms and is the overview's alone.
		expect(fireEvent.wheel(plot, { deltaY: 120, clientX: 400 })).toBe(true);
		expect(overview.dataset.zoomed).toBeUndefined();
		expect(fireEvent.wheel(plot, { deltaY: -120, ctrlKey: true, clientX: 400 })).toBe(false);
		await waitFor(() => expect(overview.dataset.zoomed).toBe("true"));
		// Zoomed, Shift + wheel pans and a plain wheel still scrolls the page.
		expect(fireEvent.wheel(plot, { deltaY: 120, shiftKey: true, clientX: 400 })).toBe(false);
		expect(fireEvent.wheel(plot, { deltaY: 120, clientX: 400 })).toBe(true);
		fireEvent.click(whole);
		await waitFor(() => expect(overview.dataset.zoomed).toBeUndefined());

		// Dragging still filters the ledger, and offers to zoom to the range, which keeps the filter.
		const trace = traceOf(fixture);
		const llm = layoutOverview(trace, makeScale(foldGaps(traceIntervals(trace)), 800), overviewLanes()).find((item) => item.key === "l:t1:11")!;
		fireEvent.pointerDown(plot, { clientX: llm.x0 - 4, clientY: 30, button: 0 });
		fireEvent.pointerMove(plot, { clientX: llm.x1 + 4, clientY: 30 });
		fireEvent.pointerUp(plot, { clientX: llm.x1 + 4, clientY: 30 });
		await waitFor(() => expect(rows().map((node) => node.dataset.seq)).toEqual(["11"]));
		expect(overview.dataset.zoomed).toBeUndefined();
		const rangeWidth = () => parseFloat(overview.querySelector<HTMLElement>("[data-range]")!.style.width);
		const before = rangeWidth();
		fireEvent.click(button("Zoom to the selected range")!);
		await waitFor(() => expect(overview.dataset.zoomed).toBe("true"));
		expect(rows().map((node) => node.dataset.seq)).toEqual(["11"]);
		// The range is drawn larger, and at least a narrowest window's share of the plot.
		expect(rangeWidth()).toBeGreaterThan(before * 4);
		key("Escape");
		await waitFor(() => expect(rows()).toHaveLength(9));
		expect(button("Zoom to the selected range")).toBeNull();
		// The window stays where it was; only the filter is gone.
		expect(overview.dataset.zoomed).toBe("true");
	});

	it("replays: plays, pauses, changes speed, and stops with Esc", async () => {
		renderApp("/s/t1", createFakeServer({ sessions: [session()] }).fetch);
		const replay = await waitFor(() => {
			const node = document.querySelector<HTMLElement>("[data-replay]");
			if (!node) throw new Error("no replay");
			return node;
		}, firstRender);
		expect(replay.dataset.status).toBe("stopped");
		expect(within(replay).getByRole("button", { name: "10×" }).getAttribute("aria-pressed")).toBe("true");
		fireEvent.click(within(replay).getByRole("button", { name: "60×" }));
		expect(within(replay).getByRole("button", { name: "60×" }).getAttribute("aria-pressed")).toBe("true");
		fireEvent.click(within(replay).getByRole("button", { name: "Replay the session" }));
		await waitFor(() => expect(replay.dataset.status).toBe("playing"));
		expect(document.querySelector("[data-playhead]")).not.toBeNull();
		fireEvent.click(within(replay).getByRole("button", { name: "Pause replay" }));
		expect(replay.dataset.status).toBe("paused");
		key("Escape");
		await waitFor(() => expect(replay.dataset.status).toBe("stopped"));
		expect(document.querySelector("[data-playhead]")).toBeNull();
	});

	it("steps from record to record with reduced motion, previewing each in the inspector", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const restoreMedia = installMatchMedia((query) => query.includes("reduce"));
		try {
			const server = createFakeServer({ sessions: [session()] });
			renderApp("/s/t1", server.fetch);
			fireEvent.click(await screen.findByRole("button", { name: "Replay the session" }, firstRender));
			const current = () => document.querySelector<HTMLElement>("[data-replay-current]");
			await act(async () => {
				await vi.advanceTimersByTimeAsync(700);
			});
			await waitFor(() => expect(current()?.dataset.kind).toBe("llm"));
			// Replay highlights its record and previews it, but neither selects it nor slides the inspector over the ledger.
			expect(current()?.getAttribute("aria-selected")).toBe("false");
			expect(selected()).toBeNull();
			expect(inspector().querySelector("[data-inspector-preview]")).not.toBeNull();
			expect(slideOver()?.dataset.slideOver).toBe("closed");
			// The preview loads no entries.
			expect(entryCalls(server.calls)).toEqual([]);
			await act(async () => {
				await vi.advanceTimersByTimeAsync(700);
			});
			await waitFor(() => expect(current()?.dataset.kind).toBe("shell"));
			expect(document.querySelectorAll("[data-replay-current]")).toHaveLength(1);
		} finally {
			restoreMedia();
			vi.useRealTimers();
		}
	});
});

describe("session views", () => {
	it("switches between trajectory and transcript and remembers the choice", async () => {
		const server = createFakeServer({ sessions: [session()] });
		const first = renderApp("/s/t1", server.fetch);
		await waitFor(() => expect(document.querySelector("[data-trajectory]")).not.toBeNull(), firstRender);
		const views = screen.getByRole("radiogroup", { name: "View" });
		expect(within(views).getByRole("radio", { name: "Trajectory" }).getAttribute("aria-checked")).toBe("true");
		fireEvent.click(within(views).getByRole("radio", { name: "Transcript" }));
		await waitFor(() => expect(document.querySelector("[data-turn-list]")).not.toBeNull());
		expect(document.querySelector("[data-trajectory]")).toBeNull();
		// The transcript has the same timeline as the trajectory, loaded on demand.
		await waitFor(() => expect(document.querySelector("[data-transcript-overview] [data-overview]")).not.toBeNull());
		expect(localStorage.getItem(VIEW_STORAGE_KEY)).toBe("transcript");
		first.unmount();

		const second = renderApp("/s/t1", server.fetch);
		await waitFor(() => expect(document.querySelector("[data-turn-list]")).not.toBeNull(), firstRender);
		second.unmount();
		// The URL wins over the stored choice.
		renderApp("/s/t1?view=trajectory", server.fetch);
		await waitFor(() => expect(document.querySelector("[data-trajectory]")).not.toBeNull(), firstRender);
	});

	it("falls back to the transcript when the server has no trace route", async () => {
		renderApp("/s/t1", createFakeServer({ sessions: [session()], trace: false }).fetch);
		expect(await screen.findByText("Transcript only", {}, firstRender)).toBeTruthy();
		expect(await screen.findByText("Thanks", { selector: "[data-turn] p" })).toBeTruthy();
		expect(document.querySelector("[data-trajectory]")).toBeNull();
	});

	it("deep-links to a record: selects, highlights, and scrolls to it", async () => {
		renderApp("/s/t1?seq=5", createFakeServer({ sessions: [session()] }).fetch);
		// Seq 5 is the read call's result.
		await waitFor(() => expect(document.querySelector("[data-ledger-row][data-highlighted]")?.getAttribute("data-kind")).toBe("read"), firstRender);
		expect(selected()?.textContent).toContain("src/api.ts");
		expect(document.querySelectorAll("[data-highlighted]")).toHaveLength(1);
	});

	it("deep-links into a collapsed turn of a long session", async () => {
		const entries: Entry[] = [entry(0, header("many"))];
		const turns: Turn[] = [];
		for (let i = 0; i < 45; i++) {
			const seq = 1 + i * 2;
			entries.push(entry(seq, userMessage(`Question ${i}`, i * 10_000)), entry(seq + 1, assistantMessage([{ type: "text", text: `Answer ${i}` }], i * 10_000 + 2000)));
			turns.push(turn(i, seq, seq + 1, { userText: `Question ${i}`, at: iso(i * 10_000), durationMs: 2000 }));
		}
		renderApp("/s/many?seq=6", createFakeServer({ sessions: [{ detail: summary("many", { entryCount: entries.length }), entries, turns }] }).fetch);
		await waitFor(() => expect(document.querySelector("[data-ledger-row][data-highlighted]")?.getAttribute("data-seq")).toBe("6"), firstRender);
		expect(selected()?.textContent).toContain("Answer 2");
	});
});

describe("live trajectory", () => {
	beforeEach(() => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
	});
	afterEach(() => vi.useRealTimers());

	it("appends new records, shows running tools, and follows the trace", async () => {
		const now = Date.now();
		const at = (ms: number) => new Date(now - 60_000 + ms).toISOString();
		const raw = (seq: number, body: Record<string, unknown>, ms: number) => entry(seq, { ...body, timestamp: at(ms) } as never);
		const fixture: FakeSession = {
			detail: summary("live", { title: "Live session", lastAt: at(5000), entryCount: 3, startedAt: at(0) }),
			entries: [
				entry(0, header("live")),
				raw(1, { type: "message", id: "u", message: { role: "user", content: "Go", timestamp: now - 60_000 } }, 0),
				raw(
					2,
					{
						type: "message",
						id: "a",
						message: { role: "assistant", content: [toolCall("run", "bash", { command: "sleep 100" })], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, timestamp: now - 59_000 },
					},
					1000,
				),
			],
			turns: [turn(0, 1, 2, { userText: "Go", at: at(0), durationMs: 1000 })],
		};
		const server = createFakeServer({ sessions: [fixture] });
		renderApp("/s/live", server.fetch);
		const bash = await waitFor(() => row("[data-kind='shell']"), firstRender);
		expect(bash.dataset.running).toBe("true");
		expect(bash.textContent).toContain("running");

		fixture.entries.push(
			raw(3, { type: "message", id: "r", message: { role: "toolResult", toolCallId: "run", toolName: "bash", content: [{ type: "text", text: "ok" }], isError: false, timestamp: now - 2000 } }, 58_000),
			raw(4, { type: "message", id: "b", message: { role: "assistant", content: [{ type: "text", text: "All done" }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, timestamp: now - 1000 } }, 59_000),
		);
		fixture.turns[0] = { ...fixture.turns[0], endSeq: 4 };
		fixture.detail = { ...fixture.detail, entryCount: 5, lastAt: new Date().toISOString() };
		await act(async () => {
			await vi.advanceTimersByTimeAsync(LIVE_POLL_MS);
		});
		// The trace refetches at most every 10 s.
		expect(server.calls.filter((call) => call === "/api/v1/sessions/live/trace")).toHaveLength(1);
		const traceCalls = () => server.calls.filter((call) => call === "/api/v1/sessions/live/trace").length;
		for (let waited = 0; traceCalls() < 2 && waited <= TRACE_REFRESH_MS; waited += 500) {
			await act(async () => {
				await vi.advanceTimersByTimeAsync(500);
			});
		}
		await waitFor(() => expect(traceCalls()).toBe(2));
		const added = await waitFor(() => row("[data-seq='4']"));
		expect(added.textContent).toContain("All done");
		expect(added.classList).toContain("row-in");
		expect(row("[data-kind='shell']").dataset.running).toBeUndefined();
	});

	/** A live parent whose worker runs on; `grow` gives the worker a read and has the parent's trace show it changed. */
	function liveFamily() {
		const worker = child("c1", "p1", "call_agent", { agentType: "worker", description: "Fix tests" }, 1000);
		const parent = simple("p1", "Ship it", [toolCall("call_agent", "Agent", { subagent_type: "worker", description: "Fix tests" })], [worker]);
		parent.detail = { ...parent.detail, entryCount: parent.entries.length, lastAt: new Date().toISOString() };
		const c1 = simple("c1", "Child prompt", []);
		const grow = () => {
			Object.assign(c1, simple("c1", "Child prompt", [toolCall("c_read", "read", { path: "README.md" })]));
			const children = [{ ...worker, entryCount: c1.entries.length, lastAt: new Date(Date.now() - 1000).toISOString() }];
			const seq = parent.entries.length;
			parent.entries.push(entry(seq, assistantMessage([{ type: "text", text: "Still going" }], 9000)));
			parent.turns[0] = { ...parent.turns[0], endSeq: seq };
			parent.detail = { ...parent.detail, children, entryCount: parent.entries.length, lastAt: new Date().toISOString() };
		};
		return { sessions: [parent, c1], grow };
	}

	/** Polls until the parent's trace refetches, which refetches the changed worker's trace. */
	async function untilRefetched(calls: string[], path: string) {
		const count = () => calls.filter((call) => call === path).length;
		const before = count();
		for (let waited = 0; count() === before && waited <= LIVE_POLL_MS + TRACE_REFRESH_MS; waited += 500) {
			await act(async () => {
				await vi.advanceTimersByTimeAsync(500);
			});
		}
		await waitFor(() => expect(count()).toBe(before + 1));
	}

	it("shows an expanded subagent's refetched trace even when it lands in the same millisecond as the one it replaces", async () => {
		const family = liveFamily();
		const server = createFakeServer({ sessions: family.sessions });
		renderApp("/s/p1", server.fetch);
		const agent = await waitFor(() => row("[data-kind='agent'][data-seq='2']"), firstRender);
		// The worker's trace and its refetch get the same `dataUpdatedAt`, as on a fast machine or a busy fake clock.
		vi.spyOn(Date, "now").mockReturnValue(Date.now());
		fireEvent.click(within(agent).getByRole("button", { name: "Expand subagent" }));
		await waitFor(() => expect(document.querySelectorAll("[data-ledger-row][data-depth='1']").length).toBeGreaterThan(0));
		expect(document.querySelector("[data-ledger-row][data-depth='1'][data-kind='read']")).toBeNull();

		family.grow();
		await untilRefetched(server.calls, "/api/v1/sessions/c1/trace");
		await waitFor(() => expect(document.querySelector("[data-ledger-row][data-depth='1'][data-kind='read']")).not.toBeNull());
	});

	it("splits a subagent's refetched trace into the breakdown even when it lands in the same millisecond as the one it replaces", async () => {
		const family = liveFamily();
		const server = createFakeServer({ sessions: family.sessions });
		renderApp("/s/p1", server.fetch);
		const strip = await waitFor(() => {
			const node = document.querySelector<HTMLElement>("[data-breakdown]");
			if (!node) throw new Error("no breakdown");
			return node;
		}, firstRender);
		const kinds = () => [...strip.querySelectorAll<HTMLElement>("[data-breakdown-family]")].map((item) => item.dataset.breakdownFamily);
		vi.spyOn(Date, "now").mockReturnValue(Date.now());
		fireEvent.click(within(strip).getByRole("button", { name: /By model and tool/ }));
		fireEvent.click(within(strip).getByRole("button", { name: "Split" }));
		await waitFor(() => expect(strip.querySelector("[data-breakdown-total]")?.textContent).toContain("2 sessions"));
		expect(kinds()).not.toContain("read");

		family.grow();
		await untilRefetched(server.calls, "/api/v1/sessions/c1/trace");
		await waitFor(() => expect(kinds()).toContain("read"));
	});
});

describe("subagents in the ledger", () => {
	it("expands an Agent row into its child's records lazily, and nests again", async () => {
		const server = createFakeServer({ sessions: agents() });
		renderApp("/s/p1", server.fetch);
		const agent = await waitFor(() => row("[data-kind='agent'][data-seq='2']"), firstRender);
		expect(agent.textContent).toContain("worker");
		expect(agent.textContent).toContain("Fix tests");
		expect(server.calls.some((call) => call.startsWith("/api/v1/sessions/c1"))).toBe(false);
		fireEvent.click(within(agent).getByRole("button", { name: "Expand subagent" }));
		await waitFor(() => expect(document.querySelectorAll("[data-ledger-row][data-depth='1']").length).toBeGreaterThan(0));
		expect(server.calls).toContain("/api/v1/sessions/c1/trace");
		expect(server.calls.some((call) => call.startsWith("/api/v1/sessions/c1/entries"))).toBe(false);
		const nested = row("[data-depth='1'][data-kind='agent']");
		expect(nested.textContent).toContain("recon");
		expect(within(nested).getByRole("link", { name: /Open as page/ }).getAttribute("href")).toBe("/s/c1n");
		fireEvent.click(within(nested).getByRole("button", { name: "Expand subagent" }));
		await waitFor(() => expect(document.querySelector("[data-ledger-row][data-depth='2'][data-kind='read']")).not.toBeNull());
		expect(server.calls).toContain("/api/v1/sessions/c1n/trace");

		// Selecting a nested record inspects the child session's entries.
		fireEvent.click(row("[data-depth='2'][data-kind='read']"));
		await waitFor(() => expect(entryCalls(server.calls)).toContain("/api/v1/sessions/c1n/entries?from=2&to=2&limit=1"));
	});

	it("lists a workflow's children as rows, each expandable", async () => {
		const server = createFakeServer({ sessions: agents() });
		renderApp("/s/p1", server.fetch);
		const workflow = await waitFor(() => row("[data-kind='agent'][data-seq='4']"), firstRender);
		expect(workflow.textContent).toContain("review-fanout");
		expect(workflow.textContent).toContain("2 agents");
		fireEvent.click(within(workflow).getByRole("button", { name: "Expand subagent" }));
		await waitFor(() => expect(document.querySelectorAll("[data-ledger-row][data-record='child']")).toHaveLength(2));
		const children = [...document.querySelectorAll<HTMLElement>("[data-ledger-row][data-record='child']")];
		expect(children.map((node) => node.dataset.child)).toEqual(["w1", "w2"]);
		expect(server.calls.some((call) => call.includes("/w1/") || call.includes("/w2/"))).toBe(false);
		fireEvent.click(within(children[1]).getByRole("button", { name: "Expand subagent" }));
		await waitFor(() => expect(server.calls).toContain("/api/v1/sessions/w2/trace"));
		expect(server.calls).not.toContain("/api/v1/sessions/w1/trace");
	});
});

describe("time breakdown", () => {
	const breakdown = () =>
		waitFor(() => {
			const node = document.querySelector<HTMLElement>("[data-breakdown]");
			if (!node) throw new Error("no breakdown");
			return node;
		});
	const kinds = (node: HTMLElement) => [...node.querySelectorAll<HTMLElement>("[data-breakdown-family]")].map((item) => item.dataset.breakdownFamily);
	const traces = (calls: string[]) => calls.filter((call) => call.endsWith("/trace"));

	it("shows time by kind under the strip map, splits subagents into their own calls on request, and remembers both choices", async () => {
		const server = createFakeServer({ sessions: agents() });
		const { unmount } = renderApp("/s/p1", server.fetch);
		const strip = await breakdown();
		expect(screen.getByRole("region", { name: "Timeline" }).contains(strip)).toBe(true);
		expect(strip.dataset.mode).toBe("one");
		// Default-collapsed: the stacked bar and total show, while the second kind-chip row and detail table stay folded.
		const toggle = within(strip).getByRole("button", { name: /By model and tool/ });
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(kinds(strip)).toEqual([]);
		fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(kinds(strip)).toEqual(["llm", "agent", "between"]);
		// Grouped, the subagents' traces are not needed.
		expect(traces(server.calls)).toEqual(["/api/v1/sessions/p1/trace"]);

		const split = within(strip).getByRole("button", { name: "Split" });
		fireEvent.click(split);
		expect(split.getAttribute("aria-pressed")).toBe("true");
		// Level by level, down to the worker's own recon.
		await waitFor(() => expect(strip.querySelector("[data-breakdown-total]")?.textContent).toContain("5 sessions"), firstRender);
		expect(new Set(traces(server.calls))).toEqual(new Set(["p1", "c1", "w1", "w2", "c1n"].map((id) => `/api/v1/sessions/${id}/trace`)));
		expect(strip.dataset.mode).toBe("split");
		expect(kinds(strip)).toEqual(["llm", "read", "between"]);
		expect(strip.querySelector("[data-breakdown-loading]")).toBeNull();

		// The details name each kind's models and tools.
		const read = within(strip).getByRole("region", { name: "Read & search" });
		expect([...read.querySelectorAll<HTMLElement>("[data-breakdown-item]")].map((item) => item.dataset.breakdownItem)).toEqual(["read"]);
		unmount();

		renderApp("/s/p1", server.fetch);
		const again = await breakdown();
		expect(again.dataset.mode).toBe("split");
		expect(again.querySelector("[data-breakdown-kinds]")).not.toBeNull();
		expect(again.querySelector("[data-breakdown-details]")).not.toBeNull();
	});

	it("counts only the range dragged on the strip map, and clears it from its own chip", async () => {
		const fixture = session();
		renderApp("/s/t1", createFakeServer({ sessions: [fixture] }).fetch);
		const strip = await breakdown();
		fireEvent.click(within(strip).getByRole("button", { name: /By model and tool/ }));
		const total = () => strip.querySelector("[data-breakdown-total]")?.textContent;
		await waitFor(() => expect(rows()).toHaveLength(9), firstRender);
		const whole = total();
		expect(whole).toContain("9 calls");
		expect(strip.hasAttribute("data-range")).toBe(false);

		// Drag over the last model call alone, as the overview lays it out in jsdom's 800 px.
		const trace = traceOf(fixture);
		const items = layoutOverview(trace, makeScale(foldGaps(traceIntervals(trace)), 800), overviewLanes());
		const llm = items.find((item) => item.key === "l:t1:11")!;
		const plot = document.querySelector<HTMLElement>("[data-overview-plot]")!;
		fireEvent.pointerDown(plot, { clientX: llm.x0 - 4, clientY: 30, button: 0 });
		fireEvent.pointerMove(plot, { clientX: llm.x1 + 4, clientY: 30 });
		fireEvent.pointerUp(plot, { clientX: llm.x1 + 4, clientY: 30 });
		await waitFor(() => expect(rows().map((node) => node.dataset.seq)).toEqual(["11"]));
		expect(strip.hasAttribute("data-range")).toBe(true);
		expect(kinds(strip).filter((kind) => kind !== "between")).toEqual(["llm"]);
		expect(total()).toContain("1 call");
		// It names the range as the ledger's toolbar does.
		const label = document.querySelector("[data-clear-range] .tnum")?.textContent;
		expect(label).toMatch(/^\d.*–\d/);
		const chip = within(strip).getByRole("button", { name: /Clear range/ });
		expect(chip.textContent).toContain(label!);

		// Clearing it there clears it for the ledger and the strip map too.
		fireEvent.click(chip);
		await waitFor(() => expect(rows()).toHaveLength(9));
		expect(document.querySelector("[data-clear-range]")).toBeNull();
		expect(document.querySelector("[data-overview] [data-range]")).toBeNull();
		expect(strip.hasAttribute("data-range")).toBe(false);
		expect(total()).toBe(whole);
	});

	it("has no subagent switch for a session without subagents", async () => {
		renderApp("/s/t1", createFakeServer({ sessions: [session()] }).fetch);
		const strip = await breakdown();
		fireEvent.click(within(strip).getByRole("button", { name: /By model and tool/ }));
		expect(kinds(strip)).toEqual(expect.arrayContaining(["llm", "shell", "read", "write"]));
		expect(within(strip).queryByRole("group", { name: "Subagents" })).toBeNull();
	});

	it("resizes the ledger/inspector split and clears stale inspector content when filters match 0 rows", async () => {
		renderApp("/s/t1", createFakeServer({ sessions: [session()] }).fetch);
		await waitFor(() => expect(rows()).toHaveLength(9), firstRender);
		expect(screen.queryByRole("separator", { name: "Resize ledger and inspector" })).toBeNull();

		fireEvent.click(row("[data-seq='2'][data-kind='llm']"));
		await waitFor(() => expect(inspector().querySelector("[data-usage]")).not.toBeNull());
		const splitter = screen.getByRole("separator", { name: "Resize ledger and inspector" });
		expect(splitter.getAttribute("aria-valuenow")).toBe("56");
		fireEvent.keyDown(splitter, { key: "ArrowLeft" });
		expect(splitter.getAttribute("aria-valuenow")).toBe("54");
		fireEvent.keyDown(splitter, { key: "End" });
		expect(splitter.getAttribute("aria-valuenow")).toBe("72");
		fireEvent.keyDown(splitter, { key: "Home" });
		expect(splitter.getAttribute("aria-valuenow")).toBe("38");

		fireEvent.change(screen.getByRole("searchbox", { name: "Filter records" }), { target: { value: "zzzz-no-match" } });
		await waitFor(() => expect(rows()).toHaveLength(0));
		expect(inspector().querySelector("[data-usage]")).toBeNull();
		expect(inspector().querySelector("[data-inspector-empty='filtered']")?.textContent).toContain("No records match the current filter.");
	});
});

describe("trajectory virtualization", () => {
	it("keeps a 5,000-entry session under 300 entry nodes, expanded and scrolled", async () => {
		restore();
		restore = mockLayout({ viewport: 800, rowHeight: 100 });
		const entries: Entry[] = [entry(0, header("big")), entry(1, userMessage("Run the migration"))];
		let seq = 2;
		let call = 0;
		const turns: Turn[] = [];
		let start = 1;
		while (seq < 5000) {
			const id = `call_${call++}`;
			entries.push(entry(seq++, assistantMessage([toolCall(id, "bash", { command: `step ${id}` })], seq * 100)));
			entries.push(entry(seq++, toolResultMessage(id, "bash", `done ${id}`, { at: seq * 100 })));
			if (call % 100 === 0) {
				turns.push(turn(turns.length, start, seq - 1, { at: iso(start * 100), durationMs: (seq - start) * 100 }));
				if (seq < 5000) entries.push(entry(seq, userMessage(`Continue ${turns.length}`, seq * 100)));
				start = seq++;
			}
		}
		expect(entries.length).toBeGreaterThanOrEqual(5000);
		const server = createFakeServer({ sessions: [{ detail: summary("big", { entryCount: entries.length }), entries, turns }] });
		renderApp("/s/big", server.fetch);
		const count = () => document.querySelectorAll("[data-turn], [data-entry-seq]").length;
		await waitFor(() => expect(count()).toBeGreaterThan(0), firstRender);
		expect(count()).toBeLessThan(300);
		fireEvent.click(screen.getByRole("button", { name: /Collapse all|Expand all/ }));
		if (screen.queryByRole("button", { name: "Expand all" })) fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
		await waitFor(() => expect(document.querySelector("[data-ledger-count]")?.textContent).toBe("5k records"));
		const pane = document.querySelector<HTMLElement>("[data-ledger] [data-scroll-pane]")!;
		for (const fraction of [0.25, 0.5, 0.99]) {
			await act(async () => {
				pane.scrollTop = (pane.scrollHeight - pane.clientHeight) * fraction;
				pane.dispatchEvent(new Event("scroll"));
			});
			await waitFor(() => expect(rows().length).toBeGreaterThan(0));
			expect(count()).toBeLessThan(300);
		}
		expect(Math.max(...rows().map((node) => Number(node.dataset.seq)))).toBeGreaterThan(4000);
		// Nothing but the trace was fetched.
		expect(entryCalls(server.calls)).toEqual([]);
	}, largeSessionTest);
});

describe("superagent tickets in the trajectory", () => {
	it("nests each ticket under its ticket_create call, notes that it ran past the call, and labels report turns", async () => {
		renderApp("/s/main", createFakeServer({ sessions: ticketFamily() }).fetch);
		await waitFor(() => expect(document.querySelectorAll("[data-ledger-row][data-kind='agent']")).toHaveLength(3), { timeout: 4000 });
		const calls = [...document.querySelectorAll<HTMLElement>("[data-ledger-row][data-kind='agent']")];
		expect(calls.map((node) => node.querySelector("[data-badge]")?.textContent)).toEqual(["TICKET", "TICKET", "TICKET"]);
		expect(calls.map((node) => node.querySelector("[data-ticket-badge]")?.textContent)).toEqual(["#1", "#2", "#3"]);
		expect(calls[1].querySelector("[data-ticket-badge]")?.getAttribute("title")).toBe("Ticket #2 · pi/2-add-retries");
		// Calls returned at 3 s; ticket 1 last worked at 243 s.
		expect(calls[0].querySelector("[data-ran-past]")?.textContent).toBe("background · ran 4m after the call returned");
		expect(calls[1].querySelector("[data-ran-past]")?.textContent).toBe("background · ran 6m 57s after the call returned");

		// Expanding a ticket nests its records, including its own Agent calls, under the call.
		fireEvent.click(within(calls[0]).getByRole("button", { name: "Expand subagent" }));
		await waitFor(() => expect(document.querySelectorAll("[data-ledger-row][data-depth='1']").length).toBeGreaterThan(0));
		const nested = [...document.querySelectorAll<HTMLElement>("[data-ledger-row][data-depth='1']")];
		expect(nested.filter((node) => node.dataset.kind === "agent").map((node) => node.querySelector("[data-badge]")?.textContent)).toEqual(["AGENT", "AGENT"]);
		// The nested records keep the ticket's own times: its last one is minutes after the call's end.
		expect(nested.at(-1)?.dataset.seq).toBe("6");

		// Report turns name the ticket, its kind, and its title; a batch is one header listing each report.
		const head = (index: number) => document.querySelector<HTMLElement>(`[data-turn='${index}'][data-turn-head]`)!;
		expect(head(1).querySelector("[data-turn-reports]")?.textContent).toBe("#1 readyFix the parser");
		expect([...head(1).querySelectorAll("[data-report-tag]")].map((node) => (node as HTMLElement).dataset.reportTone)).toEqual(["attention"]);
		const batch = head(2).querySelector<HTMLElement>("[data-turn-reports]")!;
		expect(batch.dataset.turnReports).toBe("2");
		expect(batch.textContent).toContain("2 ticket reports");
		expect([...batch.querySelectorAll<HTMLElement>("[data-report-tag]")].map((node) => `${node.textContent}:${node.dataset.reportTone}`)).toEqual([
			"#2 question:attention",
			"#3 merged:settled",
		]);
		// Relay turns are unchanged.
		expect(head(4).querySelector("[data-turn-reports]")).toBeNull();
		expect(head(4).querySelector("[data-turn-start]")?.getAttribute("title")).toBe("relay-message");
	});

	it("gives concurrent tickets their own overview rows, the subagents label on the first", async () => {
		renderApp("/s/main", createFakeServer({ sessions: ticketFamily() }).fetch);
		const overview = await waitFor(() => {
			const node = document.querySelector<HTMLElement>("[data-overview]");
			if (!node) throw new Error("no overview");
			return node;
		}, firstRender);
		const gutter = overview.querySelector<HTMLElement>("[data-overview-rows]")!;
		expect([...gutter.querySelectorAll("span")].map((node) => node.textContent)).toEqual(["Turns", "Model calls", "Tools", "Subagents"]);
		// Three rows of 16 px with 2 px between, instead of one band: 68 + 52 + 5.
		expect(gutter.style.height).toBe("125px");
	});
});
