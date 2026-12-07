import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChildSession, SessionDetail, SessionLink, SessionTree } from "../src/lib/types";
import { LIVE_WINDOW_MS, TRACE_REFRESH_MS } from "../src/session/live";
import { entry, header, iso, summary, turn, userMessage } from "./support/fixtures";
import { firstRender, mockLayout, renderApp } from "./support/render";
import { createFakeServer, treeOf, type FakeSession } from "./support/server";
import { ticketFamily } from "./support/tickets";
import { jsonResponse } from "./support/workspace";

const fake = (detail: SessionDetail): FakeSession => ({ detail, entries: [entry(0, header(detail.id)), entry(1, userMessage(`Prompt for ${detail.id}`))], turns: [turn(0, 1, 1)] });
const listed = ({ children: _children, ...detail }: SessionDetail): ChildSession => detail;
const child = (id: string, parent: string, link: Partial<SessionLink>, extra: Partial<SessionDetail> = {}) =>
	summary(id, { parentSessionId: parent, link: { kind: "subagent", parentSessionId: parent, ...link }, ...extra });

// r ─┬─ a (worker) ── a1 (recon)
//    └─ h (implementer step)
function family(): FakeSession[] {
	const a1 = child("a1", "a", { agentType: "recon", description: "Look around" }, { cost: 0.25, startedAt: iso(120_000), lastAt: iso(300_000), durationMs: 180_000 });
	const a = child("a", "r", { agentType: "worker", description: "Fix tests" }, { cost: 0.5, startedAt: iso(60_000), lastAt: iso(400_000), durationMs: 340_000, childCount: 1, children: [listed(a1)] });
	const h = child("h", "r", { kind: "herder-step", herder: { runId: "run1", stepKey: "k", stepId: "s", task: "T1", role: "implementer", attempt: 1, launch: 1 } }, { cost: 0.1, startedAt: iso(450_000), lastAt: iso(500_000), durationMs: 50_000 });
	return [summary("r", { title: "Ship the feature", cost: 1, childCount: 2, children: [listed(a), listed(h)] }), a, a1, h, summary("solo", { title: "Alone" })].map(fake);
}

const waitEl = (sel: string, opts = firstRender) => waitFor(() => { const el = document.querySelector<HTMLElement>(sel); expect(el).not.toBeNull(); return el!; }, opts);
const open = (path = "/s/a1?view=agents", opts: Parameters<typeof createFakeServer>[0] = { sessions: family() }) => renderApp(path, createFakeServer(opts).fetch);
const rows = (): [string, string][] => [...document.querySelectorAll<HTMLElement>("[data-tree-node]")].map((r) => [r.dataset.treeNode ?? "", r.dataset.depth ?? ""]);
const rowIds = () => rows().map(([id]) => id);
const rowOf = (id: string) => { const r = document.querySelector<HTMLElement>(`[data-tree-node="${id}"]`); if (!r) throw new Error(`no row ${id}`); return r; };
const openReady = async (readyId = "a1") => { open(); await waitFor(() => rowOf(readyId), firstRender); };
const viewOptions = () => within(screen.getByRole("radiogroup", { name: "View" })).getAllByRole("radio").map((o) => o.textContent ?? "");

let restore: () => void;
beforeEach(() => { restore = mockLayout({ viewport: 20_000, rowHeight: 80 }); });
afterEach(() => { restore(); vi.useRealTimers(); });

describe("the agent tree", () => {
	it("offers the Agents view only for a session with a family", async () => {
		const first = open("/s/solo");
		await screen.findByRole("heading", { name: "Alone" }, firstRender);
		expect([viewOptions(), document.querySelector("[data-open-agent-tree]")]).toEqual([["Trajectory", "Transcript"], null]);
		first.unmount();
		open("/s/a1");
		await screen.findByRole("heading", { name: "Session a1" }, firstRender);
		expect(viewOptions()).toEqual(["Trajectory", "Transcript", "Agents"]);
	});

	it("shows a grandchild's whole family from the root, with the current session marked", async () => {
		open();
		await waitEl("[data-agent-tree]");
		await waitFor(() => expect(rows()).toEqual([["r", "0"], ["a", "1"], ["a1", "2"], ["h", "1"]]), firstRender);
		const current = rowOf("a1");
		expect([
			document.querySelector("[data-session-page='agents']") !== null, screen.getByRole("radio", { name: "Agents" }).getAttribute("aria-checked"),
			document.querySelectorAll("[data-current]").length, current.hasAttribute("data-current"), current.getAttribute("aria-current"),
			current.getAttribute("aria-level"), current.querySelector("[data-this-session]")?.textContent,
		]).toEqual([true, "true", 1, true, "page", "3", "this session"]);
		for (const [id, texts] of [["r", ["main", "Ship the feature"]], ["a", ["worker", "Fix tests"]], ["h", ["implementer step", "Session h"]]] as const) {
			for (const t of texts) expect(within(rowOf(id)).getByText(t)).toBeTruthy();
		}
		expect(screen.getByRole("tree", { name: "Agent tree" })).toBeTruthy();
	});

	it("links each other row to its agents view and its trajectory", async () => {
		await openReady("a");
		expect([
			within(rowOf("a")).getByRole("link", { name: "Fix tests" }).getAttribute("href"),
			within(rowOf("a")).getByRole("link", { name: "Open the trajectory" }).getAttribute("href"),
			within(rowOf("a1")).queryByRole("link", { name: "Look around" }),
		]).toEqual(["/s/a?view=agents", "/s/a?view=trajectory", null]);
		fireEvent.click(within(rowOf("r")).getByRole("link", { name: "Ship the feature" }));
		await screen.findByRole("heading", { name: "Ship the feature" }, firstRender);
		await waitFor(() => expect(rowOf("r").hasAttribute("data-current")).toBe(true));
		expect(rowOf("a1").hasAttribute("data-current")).toBe(false);
	});

	it("totals the family and each subtree", async () => {
		await openReady("h");
		expect([
			document.querySelector("[data-tree-summary]")?.textContent,
			["r", "a", "a1", "h"].map((id) => rowOf(id).querySelector("[data-tree-subtree]")?.textContent),
			rowOf("a").querySelector("[data-tree-bar]")?.getAttribute("title"),
		]).toEqual(["4 sessions · 3 levels · $1.85 · 386k tokens across the tree", ["$1.85", "$0.75", "", ""], expect.stringMatching(/ – .* · 5m 40s$/)]);
		expect(within(rowOf("a")).getByText("$0.50")).toBeTruthy();
	});

	it("collapses and expands with the caret, showing how many sessions a closed row hides", async () => {
		await openReady();
		expect([rowOf("a").getAttribute("aria-expanded"), rowOf("a1").hasAttribute("aria-expanded"), rowOf("a").querySelector("[data-tree-hidden]")]).toEqual(["true", false, null]);
		const toggle = (id: string) => fireEvent.click(rowOf(id).querySelector("[data-tree-toggle]")!);
		toggle("a");
		expect([rowIds(), rowOf("a").getAttribute("aria-expanded"), rowOf("a").querySelector("[data-tree-hidden]")?.textContent]).toEqual([["r", "a", "h"], "false", "+1"]);
		toggle("r");
		expect([rowIds(), rowOf("r").querySelector("[data-tree-hidden]")?.textContent]).toEqual([["r"], "+3"]);
		toggle("r");
		toggle("a");
		expect(rowIds()).toEqual(["r", "a", "a1", "h"]);
	});

	it("expands and collapses everything at once, and keeps the choice across views", async () => {
		await openReady();
		fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
		expect(rowIds()).toEqual(["r"]);
		fireEvent.click(screen.getByRole("radio", { name: "Transcript" }));
		await waitEl("[data-session-page='transcript']", undefined);
		fireEvent.click(screen.getByRole("radio", { name: "Agents" }));
		await waitFor(() => rowOf("r"));
		expect(rowIds()).toEqual(["r"]);
		fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
		expect(rowIds()).toEqual(["r", "a", "a1", "h"]);
	});

	it("moves, folds, and opens rows from the keyboard", async () => {
		await openReady();
		expect([rowOf("a1").tabIndex, rowOf("a").tabIndex]).toEqual([0, -1]);
		const key = (id: string, name: string) => fireEvent.keyDown(rowOf(id), { key: name });
		act(() => rowOf("a1").focus());
		key("a1", "ArrowLeft");
		expect(document.activeElement).toBe(rowOf("a"));
		key("a", "ArrowLeft");
		expect(rowIds()).toEqual(["r", "a", "h"]);
		key("a", "ArrowRight");
		expect(rowIds()).toEqual(["r", "a", "a1", "h"]);
		for (const [from, k, focus] of [["a", "ArrowRight", "a1"], ["a1", "ArrowDown", "h"], ["h", "ArrowDown", "h"], ["h", "Home", "r"], ["r", "End", "h"], ["h", "ArrowUp", "a1"]] as const) {
			key(from, k);
			expect(document.activeElement).toBe(rowOf(focus));
			if (focus === "r") expect(rowOf("r").tabIndex).toBe(0);
		}
		key("a1", "Home");
		key("r", "Enter");
		await screen.findByRole("heading", { name: "Ship the feature" }, firstRender);
		await waitFor(() => expect(rowOf("r").hasAttribute("data-current")).toBe(true));
	});

	it("drops a session's live mark once it goes idle, though its tree is unchanged", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const sessions = family();
		Object.assign(sessions.find((s) => s.detail.id === "a")!.detail, { startedAt: new Date(Date.now() - 200_000).toISOString(), lastAt: new Date(Date.now() - LIVE_WINDOW_MS + 15_000).toISOString() });
		open("/s/r?view=agents", { sessions });
		await waitEl("[data-agent-tree]");
		expect(rowOf("a").querySelector("[data-live]")).not.toBeNull();
		await act(() => vi.advanceTimersByTimeAsync(TRACE_REFRESH_MS * 2 + 1_000));
		await waitFor(() => expect(rowOf("a").querySelector("[data-live]")).toBeNull(), firstRender);
	});

	it("opens the Agents view from the Subagents tile", async () => {
		open("/s/r");
		await screen.findByRole("heading", { name: "Ship the feature" }, firstRender);
		await waitEl("[data-session-page='trajectory']", undefined);
		const button = await waitEl("[data-kpi='subagents'] [data-open-agent-tree]", undefined);
		expect([button.textContent, button.getAttribute("title"), document.querySelector("[data-kpi='subagents'] [data-subagents]") !== null]).toEqual(["2", "Show the agent tree", true]);
		fireEvent.click(button);
		await waitEl("[data-session-page='agents']", undefined);
		expect(screen.getByRole("radio", { name: "Agents" }).getAttribute("aria-checked")).toBe("true");
		await waitFor(() => expect(rowOf("r").hasAttribute("data-current")).toBe(true));
	});

	it.each([
		["says when the server left part of the family out", (s: FakeSession[]) => ({ sessions: s, trees: { a1: { ...treeOf(s, "a1"), truncated: true } } }), "[data-tree-truncated]", /Only the first 2,000 sessions/, true],
		["explains a server without session trees", (s: FakeSession[]) => ({ sessions: s, tree: false }), "[data-tree-missing]", /This server does not serve session trees yet/, false],
	])("%s", async (_label, makeOpts, sel, text, checkRows) => {
		open("/s/a1?view=agents", makeOpts(family()));
		expect((await waitEl(sel)).textContent).toMatch(text);
		if (checkRows) expect(rows()).toHaveLength(4);
		else expect(screen.getByRole("heading", { name: "Session a1" })).toBeTruthy();
	});

	it("shows the trajectory for a session without a family", async () => {
		open("/s/solo?view=agents");
		await screen.findByRole("heading", { name: "Alone" }, firstRender);
		await waitEl("[data-session-page='trajectory']", undefined);
		expect([document.querySelector("[data-agent-tree]"), screen.getByRole("radio", { name: "Trajectory" }).getAttribute("aria-checked")]).toEqual([null, "true"]);
	});

	it("renders the public tree with titles for labels and public links", async () => {
		const source = createFakeServer({ sessions: family() });
		const calls: string[] = [];
		renderApp("/public/s/a1?view=agents", async (input, init) => {
			const url = String(input);
			calls.push(url);
			if (url === "/api/health") return source.fetch(input, init);
			if (!url.startsWith("/api/public/v1/")) return jsonResponse({ error: "unauthorized" }, 401);
			const response = await source.fetch(url.replace("/api/public/v1/", "/api/v1/"), init);
			if (!url.endsWith("/tree")) return response;
			const body = (await response.json()) as SessionTree;
			return jsonResponse({ ...body, nodes: body.nodes.map(({ link: _link, herderRunId: _run, parentSessionId: _parent, ...node }) => node) });
		});
		await waitFor(() => expect(rows()).toEqual([["r", "0"], ["a", "1"], ["a1", "2"], ["h", "1"]]), firstRender);
		expect([within(rowOf("r")).getByText("main"), within(rowOf("a")).getByText("subagent")]).toBeTruthy();
		expect(within(rowOf("a")).getByRole("link", { name: "Session a" }).getAttribute("href")).toBe("/public/s/a?view=agents");
		expect([calls.includes("/api/public/v1/sessions/a1/tree"), calls.some((c) => c.startsWith("/api/v1/"))]).toEqual([true, false]);
	});
});

describe("superagent tickets in the agent tree", () => {
	it("lists three tickets and a ticket's grandchildren, each ticket with its #N badge and branch", async () => {
		open("/s/main?view=agents", { sessions: ticketFamily() });
		await waitEl("[data-agent-tree]");
		await waitFor(() => expect(rows()).toEqual([["main", "0"], ["tk1", "1"], ["g1", "2"], ["g2", "2"], ["tk2", "1"], ["tk3", "1"]]), firstRender);
		const badge = rowOf("tk2").querySelector<HTMLElement>("[data-ticket-badge]")!;
		expect([badge.textContent, badge.getAttribute("title"), rowOf("g1").querySelector("[data-ticket-badge]"), rowOf("main").querySelector("[data-ticket-badge]")]).toEqual(["#2", "Ticket #2 · pi/2-add-retries", null, null]);
		expect(within(rowOf("tk2")).getByRole("link", { name: "Add retries" })).toBeTruthy();
	});
});
