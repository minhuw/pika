import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionLink, SessionTree } from "../src/lib/types";
import { iso, summary } from "./support/fixtures";
import { firstRender, mockLayout, renderApp, scrollMain } from "./support/render";
import { createFakeServer, type FakeSession } from "./support/server";
import { ticketFamily } from "./support/tickets";
import { jsonResponse } from "./support/workspace";

const session = (id: string, extra: Parameters<typeof summary>[1] = {}): FakeSession => ({ detail: summary(id, extra), turns: [], entries: [] });
const child = (id: string, parent: string, link: Partial<SessionLink>, extra: Parameters<typeof summary>[1] = {}): FakeSession =>
	session(id, { parentSessionId: parent, link: { kind: "subagent", parentSessionId: parent, ...link }, ...extra });
const family = (id: string) => waitFor(() => { const n = document.querySelector<HTMLElement>(`[data-family="${id}"]`); if (!n) throw new Error(`no family ${id}`); return n; }, firstRender);
const familyRows = (root: ParentNode = document): [string, string][] => [...root.querySelectorAll<HTMLElement>("[data-family-node]")].map((r) => [r.dataset.familyNode ?? "", r.dataset.depth ?? ""]);
const familyIds = (root: ParentNode = document) => familyRows(root).map(([id]) => id);
const familyRow = (id: string): HTMLElement => document.querySelector<HTMLElement>(`[data-family-node="${id}"]`)!;
const hasTexts = (root: HTMLElement, ...texts: string[]) => texts.forEach((t) => expect(within(root).getByText(t)).toBeTruthy());
const btn = (name: string | RegExp) => screen.getByRole("button", { name });
const renderList = (list: FakeSession[], path = "/", opts: Parameters<typeof createFakeServer>[0] = {}) => {
	const server = createFakeServer({ sessions: list, ...opts });
	renderApp(path, server.fetch);
	return server;
};
const largeFamily = (rootId: string, extra: Parameters<typeof summary>[1] = {}): FakeSession[] => [
	session(rootId, { title: "Triage", childCount: 3, ...extra }),
	...[0, 1, 2].map((w) => child(`w${w}`, rootId, { agentType: "worker", description: `Batch ${w}` }, { childCount: 5, startedAt: iso(w * 60_000) })),
	...[0, 1, 2].flatMap((w) => [0, 1, 2, 3, 4].map((r) => child(`w${w}r${r}`, `w${w}`, { agentType: "recon", description: `Reproduce ${w}.${r}` }, { startedAt: iso(w * 60_000 + r * 1000 + 1) }))),
];

const sessions = [
	session("a", { title: "Refactor auth", device: "mini", project: "api", childCount: 2, models: ["claude-sonnet-4-5", "gpt-5"] }),
	session("b", { title: "Write the docs", device: "laptop", project: "docs", cost: 0.004 }),
	session("c", { title: "Recon subagent", device: "mini", project: "api", parentSessionId: "a", link: { kind: "subagent" } }),
];
const [STUDIO_ID, OTHER_ID] = ["4f1c2b9e-0d7a-4c3e-9b8f-2a6d5e1c0b7a", "0a9b8c7d-1111-4222-8333-444455556666"];

let restore: () => void;
beforeEach(() => { restore = mockLayout({ viewport: 2000, rowHeight: 72 }); });
afterEach(() => { restore(); vi.useRealTimers(); });

describe("session list", () => {
	it("lists root sessions with their summary", async () => {
		const server = renderList(sessions);
		const row = (await screen.findByText("Refactor auth")).closest("a")!;
		hasTexts(row, "mini", "api", "10m", "96.4k tokens", "$0.31", "gpt-5", "86% cached");
		const project = within(row).getByText("api").closest("[data-project-label]")!;
		expect(row.getAttribute("href")).toBe("/s/a");
		expect([project.getAttribute("data-project-label"), project.querySelector("svg") !== null]).toEqual(["api", true]);
		expect([...row.querySelectorAll("[data-model-mark]")].map((m) => m.getAttribute("data-model-mark"))).toEqual(["claude", "openai"]);
		expect(within(row).getByTitle("Child sessions").textContent).toBe("2 subagents");
		expect(within(row).getByText("96.4k tokens").parentElement!.getAttribute("title")).toBe("80,000 cache read · 1,000 cache write · 12,000 input · 3,400 output");
		expect(screen.getByText("Write the docs")).toBeTruthy();
		expect(screen.queryByText("Recon subagent")).toBeNull();
		expect(server.calls).toContain("/api/v1/sessions?root=true&limit=50");
	});
	it("nests each session's subagents and steps under it as a tree when asked", async () => {
		const server = renderList([
			session("a", { title: "Refactor auth", childCount: 2 }),
			child("c", "a", { agentType: "recon", description: "Map the auth code" }, { childCount: 1, startedAt: iso(10_000) }),
			child("g", "c", { agentType: "expert", description: "Judge the token format" }, { startedAt: iso(20_000), device: "laptop" }),
			child("h", "a", { kind: "herder-step", herder: { runId: "r1", stepKey: "k", stepId: "k", task: "T1", role: "implementer", attempt: 1, launch: 1 } }, { startedAt: iso(30_000) }),
			session("b", { title: "Write the docs" }),
		]);
		await screen.findByText("Refactor auth");
		expect(document.querySelector("[data-family]")).toBeNull();
		fireEvent.click(screen.getByLabelText("Show subagents and steps"));
		const tree = await family("a");
		expect(familyRows(tree)).toEqual([["c", "1"], ["g", "2"], ["h", "1"]]);
		const recon = familyRow("c");
		hasTexts(recon, "recon", "Map the auth code", "10m", "96.4k tokens", "$0.31", "claude-sonnet-4-5", "Σ $0.62 · 2 sessions");
		expect([recon.querySelector("a")!.getAttribute("href"), within(recon).queryByText("mini"), within(recon).queryByText("pika"), within(recon).getByTitle("Child sessions").textContent]).toEqual(["/s/c", null, null, "1 subagent"]);
		hasTexts(screen.getByText("Refactor auth").closest("a")!, "Σ $1.24 · 4 sessions", "main");
		hasTexts(familyRow("g"), "laptop", "expert");
		hasTexts(familyRow("h"), "implementer step", "Session h");
		expect([within(familyRow("g")).queryByText(/^Σ/), within(familyRow("h")).getByTitle("Herder task").textContent]).toEqual([null, "T1"]);
		const shape = (id: string) => [...familyRow(id).querySelectorAll<HTMLElement>("[data-tree-level]")].map((l) => l.dataset.treeLevel);
		expect([shape("c"), shape("g"), shape("h")]).toEqual([["tee"], ["trunk", "end"], ["end"]]);
		expect([!!familyRow("c").querySelector("[data-tree-stub]"), familyRow("h").querySelector("[data-tree-stub]"), !!tree.previousElementSibling!.querySelector("[data-tree-stub]")]).toEqual([true, null, true]);
		fireEvent.click(btn("Collapse Refactor auth"));
		expect(document.querySelector('[data-family="a"]')).toBeNull();
		fireEvent.click(btn("Expand Refactor auth"));
		expect(familyRows(await family("a"))).toHaveLength(3);
		expect(document.querySelector('[data-session-row="c"]')).toBeNull();
		expect(screen.getByText("Write the docs").closest("[data-family-divider]")).toBeTruthy();
		expect(screen.getByText("Refactor auth").closest("[data-family-divider]")).toBeNull();
		expect(document.querySelector('[data-family="b"]')).toBeNull();
		expect(server.calls).toContain("/api/v1/sessions/a/tree");
		expect(server.calls).not.toContain("/api/v1/sessions?limit=50");
		expect(server.calls.some((c) => c.includes("sessions/b/tree"))).toBe(false);
	});
	it("lists a subagent whose parent is not recorded at the top, tagged, with its own family", async () => {
		renderList([
			session("m1", { title: "Refactor auth", lastAt: iso(900_000) }),
			child("lost", "never-uploaded", { agentType: "worker", description: "Port the parser" }, { title: "Port the CSV parser to SIMD", childCount: 1 }),
			child("lost-r", "lost", { agentType: "recon", description: "Find the hot loops" }),
		]);
		await screen.findByText("Port the parser");
		const card = () => screen.getByText("Port the parser").closest<HTMLElement>("[data-session-row]")!;
		expect([card().dataset.sessionRow, card().getAttribute("title")]).toEqual(["lost", "Port the CSV parser to SIMD"]);
		hasTexts(card(), "worker", "parent not recorded");
		const main = screen.getByText("Refactor auth").closest<HTMLElement>("[data-session-row]")!;
		expect([within(main).queryByText("main"), main.querySelector("[data-parent-missing]"), document.querySelector('[data-session-row="lost-r"]')]).toEqual([null, null, null]);
		fireEvent.click(screen.getByLabelText("Show subagents and steps"));
		expect(familyRows(await family("lost"))).toEqual([["lost-r", "1"]]);
		hasTexts(screen.getByText("Refactor auth").closest("a")!, "main");
		hasTexts(card(), "worker", "parent not recorded");
		hasTexts(familyRow("lost-r"), "recon");
	});
	it("opens a large family one level deep, and the rest on demand", async () => {
		renderList(largeFamily("big"), "/?children=1");
		const tree = await family("big");
		expect(familyRows(tree)).toEqual([["w0", "1"], ["w1", "1"], ["w2", "1"]]);
		expect([within(familyRow("w1")).getByTitle("Child sessions").textContent, btn("Expand Batch 1").getAttribute("aria-expanded")]).toEqual(["5 subagents", "false"]);
		fireEvent.click(btn("Expand Batch 1"));
		expect(familyIds(tree)).toEqual(["w0", "w1", "w1r0", "w1r1", "w1r2", "w1r3", "w1r4", "w2"]);
		expect(btn("Collapse Batch 1").getAttribute("aria-expanded")).toBe("true");
		fireEvent.click(btn("Collapse Batch 1"));
		expect(familyRows(tree)).toHaveLength(3);
	});
	it("lists a long family's first rows, then the rest when asked", async () => {
		const kids = Array.from({ length: 15 }, (_, i) => child(`k${String(i).padStart(2, "0")}`, "long", { agentType: "reviewer", description: `Audit module ${i}` }, { startedAt: iso(i * 1000) }));
		renderList([session("long", { title: "Audit", childCount: 15 }), ...kids], "/?children=1");
		const tree = await family("long");
		expect([familyRows(tree).length, within(tree).getByRole("link", { name: "Open the agent tree" }).getAttribute("href")]).toEqual([12, "/s/long?view=agents"]);
		fireEvent.click(within(tree).getByRole("button", { name: "Show 3 more" }));
		expect([familyRows(tree).length, tree.querySelector("[data-family-more]")]).toEqual([15, null]);
	});
	it("says so when the server cannot list a family", async () => {
		renderList(sessions, "/?children=1", { tree: false });
		await screen.findByText("Refactor auth");
		expect((await screen.findByText(/does not list subagents by family yet/)).closest("[data-family-missing]")).toBeTruthy();
		expect(document.querySelector("[data-family-node]")).toBeNull();
	});
	it("offers to try again when a family fails to load", async () => {
		const server = createFakeServer({ sessions });
		let failures = 1;
		renderApp("/?children=1", async (input, init) => (String(input).endsWith("/tree") && failures-- > 0 ? jsonResponse({ error: "internal" }, 500) : server.fetch(input, init)));
		expect(await screen.findByText("The subagents could not be loaded.")).toBeTruthy();
		fireEvent.click(btn("Try again"));
		expect(familyRows(await family("a"))).toEqual([["c", "1"]]);
	});
	it("keeps a family's opened rows and full listing after it scrolls away and back", async () => {
		const older = Array.from({ length: 60 }, (_, i) => session(`old${i}`, { title: `Older session ${i}`, lastAt: iso(300_000) }));
		renderList([...largeFamily("top", { lastAt: iso(900_000) }), ...older], "/?children=1");
		await family("top");
		fireEvent.click(btn("Expand Batch 1"));
		expect(familyRows()).toHaveLength(8);
		scrollMain(60 * 72);
		await waitFor(() => expect(document.querySelector('[data-family="top"]')).toBeNull());
		scrollMain(0);
		expect(familyIds(await family("top"))).toEqual(["w0", "w1", "w1r0", "w1r1", "w1r2", "w1r3", "w1r4", "w2"]);
	});
	it("keeps a live family open as it grows past the size that opens fully", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const growing: FakeSession[] = [
			session("grow", { title: "Growing", childCount: 8 }),
			child("w", "grow", { agentType: "worker", description: "Lead worker" }, { childCount: 3, startedAt: iso(1000), lastAt: new Date(Date.now() - 30_000).toISOString() }),
			...[0, 1, 2].map((i) => child(`wr${i}`, "w", { agentType: "recon", description: `Look ${i}` }, { startedAt: iso(2000 + i) })),
			...Array.from({ length: 7 }, (_, i) => child(`k${i}`, "grow", { agentType: "reviewer", description: `Check ${i}` }, { startedAt: iso(10_000 + i) })),
		];
		renderList(growing, "/?children=1");
		await family("grow");
		expect(familyIds()).toContain("wr0");
		growing.push(child("k7", "grow", { agentType: "reviewer", description: "Check 7" }, { startedAt: iso(20_000) }));
		await act(() => vi.advanceTimersByTimeAsync(31_000));
		await waitFor(() => expect(familyIds()).toContain("k7"));
		expect(familyIds()).toContain("wr0");
	});
	it("nests published subagents in the public list", async () => {
		const source = createFakeServer({ sessions });
		renderApp("/public?children=1", async (input, init) => {
			const url = String(input);
			if (url === "/api/health") return source.fetch(input, init);
			if (!url.startsWith("/api/public/v1/")) return jsonResponse({ error: "unauthorized" }, 401);
			const res = await source.fetch(url.replace("/api/public/v1/", "/api/v1/"), init);
			if (!url.endsWith("/tree")) return res;
			const body = (await res.json()) as SessionTree;
			return jsonResponse({ ...body, nodes: body.nodes.map(({ link: _l, herderRunId: _r, ...node }) => node) });
		});
		expect(familyRows(await family("a"))).toEqual([["c", "1"]]);
		hasTexts(familyRow("c"), "subagent", "Recon subagent");
		expect(familyRow("c").querySelector("a")!.getAttribute("href")).toBe("/public/s/c");
	});
	it("filters by a facet chosen from a filter chip", async () => {
		const server = renderList(sessions);
		await screen.findByText("Refactor auth");
		fireEvent.click(btn(/Device/));
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "laptop" }));
		expect(await screen.findByText("Write the docs")).toBeTruthy();
		expect(screen.queryByText("Refactor auth")).toBeNull();
		expect(server.calls).toContain("/api/v1/sessions?device=laptop&root=true&limit=50");
		expect(btn(/Device: laptop/)).toBeTruthy();
	});
	it("shows device names, and ids for sessions from servers that send no name", async () => {
		renderList([session("a", { title: "Named", device: STUDIO_ID, deviceName: "Studio Mac" }), session("b", { title: "Unnamed", device: "mini", deviceName: undefined })]);
		const named = (await screen.findByText("Named")).closest("a")!;
		expect(within(named).getByText("Studio Mac").dataset.deviceLabel).toBe(STUDIO_ID);
		expect(within(named).queryByText(STUDIO_ID)).toBeNull();
		expect(within(screen.getByText("Unnamed").closest("a")!).getByText("mini")).toBeTruthy();
	});
	it("labels device filters by name, filters by id, and tells devices with the same name apart", async () => {
		const server = renderList([
			session("a", { title: "On the first MacBook", device: STUDIO_ID, deviceName: "MacBook" }),
			session("b", { title: "On the second MacBook", device: OTHER_ID, deviceName: "MacBook" }),
			session("c", { title: "On the mini", device: "mini", deviceName: "mini" }),
		]);
		await screen.findByText("On the mini");
		fireEvent.click(btn(/^Device/));
		const [studioLabel, otherLabel] = [`MacBook (${STUDIO_ID.slice(0, 8)})`, `MacBook (${OTHER_ID.slice(0, 8)})`];
		expect((await screen.findAllByRole("menuitemradio")).map((o) => o.textContent)).toEqual(["✓Any device", otherLabel, studioLabel, "mini"]);
		fireEvent.click(screen.getByRole("menuitemradio", { name: studioLabel }));
		expect(await screen.findByRole("button", { name: `Device: ${studioLabel}` })).toBeTruthy();
		await waitFor(() => expect(screen.queryByText("On the mini")).toBeNull());
		expect(screen.getByText("On the first MacBook")).toBeTruthy();
		expect(screen.queryByText("On the second MacBook")).toBeNull();
		expect(server.calls).toContain(`/api/v1/sessions?device=${STUDIO_ID}&root=true&limit=50`);
		const browse = screen.getByRole("navigation", { name: "Browse" });
		expect([within(browse).getByRole("link", { name: otherLabel }).getAttribute("href"), within(browse).getByRole("link", { name: "mini" }).getAttribute("href")]).toEqual([`/?device=${OTHER_ID}`, "/?device=mini"]);
	});
	it("filters an older link's routed model by its bare name", async () => {
		const server = renderList(sessions, `/?model=${encodeURIComponent("codex/gpt-5@400k")}`);
		expect(await screen.findByText("Refactor auth")).toBeTruthy();
		expect(server.calls).toContain("/api/v1/sessions?model=gpt-5&root=true&limit=50");
		fireEvent.click(btn("Model: gpt-5"));
		expect((await screen.findByRole("menuitemradio", { name: /gpt-5$/ })).getAttribute("aria-checked")).toBe("true");
	});
	it("shows a device filter's id until the facets name it", async () => {
		renderList(sessions, "/?device=gone-device");
		expect(await screen.findByRole("button", { name: "Device: gone-device" })).toBeTruthy();
	});
	it("sends a date range as ISO bounds", async () => {
		const server = renderList(sessions, "/?from=2026-10-01&to=2026-10-02");
		await screen.findByText("Refactor auth");
		const params = new URL(server.calls.find((c) => c.startsWith("/api/v1/sessions?"))!, "http://x").searchParams;
		expect([new Date(params.get("from")!).getTime(), new Date(params.get("to")!).getTime()]).toEqual([new Date("2026-10-01T00:00:00").getTime(), new Date("2026-10-02T23:59:59.999").getTime()]);
	});
	it.each([
		["shows a first-run empty state that says how to add a machine", "/", [], "No sessions yet", true],
		["keeps a filtered empty state plain", "/?device=nowhere", sessions, "Nothing matches these filters.", false],
	])("%s", async (_name, path, list, heading, firstRun) => {
		renderList(list, path);
		const empty = (await screen.findByText(heading)).closest<HTMLElement>("[data-state=empty]")!;
		if (firstRun) {
			expect(empty.textContent).toContain("Run /pika login in pi on each machine. Sessions appear here as they run.");
			expect(empty.querySelector("code")?.textContent).toBe("/pika login");
			expect(empty.querySelector("svg[data-pika-logo]")).not.toBeNull();
		} else {
			expect(within(empty).getByText("No sessions")).toBeTruthy();
			expect(empty.querySelector("svg")).toBeNull();
		}
	});
	it("loads further pages as the list scrolls", async () => {
		const server = renderList(Array.from({ length: 120 }, (_, i) => session(`s${i}`, { title: `Session number ${i}` })));
		await screen.findByText("Session number 0");
		scrollMain(48 * 72);
		await waitFor(() => expect(server.calls).toContain("/api/v1/sessions?root=true&cursor=50&limit=50"));
		expect(document.querySelectorAll("[data-session-row]").length).toBeLessThan(100);
	});
});

describe("superagent tickets in the session list", () => {
	it("badges the nested cards of ticket children with #N", async () => {
		renderList(ticketFamily(), "/?children=1");
		const tree = await family("main");
		await waitFor(() => expect(familyIds(tree)).toEqual(expect.arrayContaining(["tk1", "tk2", "tk3"])), firstRender);
		for (const id of [1, 2, 3]) {
			const badge = familyRow(`tk${id}`).querySelector<HTMLElement>("[data-ticket-badge]")!;
			expect(badge.textContent).toBe(`#${id}`);
			expect(badge.getAttribute("title")).toContain(`pi/${id}-`);
		}
		expect(within(familyRow("tk3")).getByText("Bump deps")).toBeTruthy();
	});
});
