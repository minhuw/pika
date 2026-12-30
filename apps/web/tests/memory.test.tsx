import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { formatDateTime, formatRelative } from "../src/lib/format";
import type { MemoryBatch, MemoryNote, MemoryRevision, MemoryScope, MemoryScopeSummary } from "../src/lib/types";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer, type FakeMemory } from "./support/server";

const USER: MemoryScope = { key: "user", kind: "user", label: "user" };
const PIKA: MemoryScope = { key: "repo:https://github.com/acme/pika", kind: "project", label: "pika" };
const OPS: MemoryScope = { key: "room:ops", kind: "room", label: "ops" };
const EMPTY: MemoryScope = { key: "local:scratch@00000000-0000-4000-8000-000000000001", kind: "project", label: "scratch" };
const DEVICE = "00000000-0000-4000-8000-000000000001";

const at = (m: number) => new Date(Date.parse("2026-11-01T09:00:00.000Z") + m * 60_000).toISOString();
const scopePath = (s: MemoryScope) => `/memory?${new URLSearchParams({ scope: s.key })}`;
const summary = (
	scope: MemoryScope,
	noteCount: number,
	updatedAt: string | null,
	extra: Partial<MemoryScopeSummary> = {},
): MemoryScopeSummary => ({ ...scope, noteCount, updatedAt, ...extra });
const bScope = (
	s: MemoryScope,
	pinned: number,
	archival: number,
	indexBytes: number,
	indexLines: number,
	mins: number,
	limitBytes: number | false = 8192,
) =>
	summary(s, pinned + archival, at(mins), {
		pinnedCount: pinned,
		archivalCount: archival,
		indexBytes,
		indexLines,
		...(limitBytes === false ? {} : { limitBytes, limitLines: 200 }),
	});
const note = (id: string, scope: MemoryScope, fields: Partial<MemoryNote> = {}): MemoryNote => ({
	id,
	scope,
	category: "feedback",
	title: `Note ${id}`,
	hook: `Hook ${id}`,
	body: "",
	provenance: "agent",
	sources: [],
	revision: 1,
	createdAt: at(0),
	updatedAt: at(0),
	deletedAt: null,
	deviceId: DEVICE,
	sessionId: null,
	...fields,
});
const revision = (fields: Partial<MemoryRevision> & Pick<MemoryRevision, "revision" | "action">): MemoryRevision => ({
	provenance: "agent",
	sources: [],
	batchId: null,
	category: "project",
	title: "Title",
	hook: "Hook",
	body: "",
	at: at(fields.revision),
	deviceId: null,
	sessionId: null,
	reason: null,
	...fields,
});
const expectTexts = (el: HTMLElement, texts: string[]) => {
	for (const t of texts) expect(within(el).getByText(t)).toBeTruthy();
};
const articleOf = async (heading: string, root?: HTMLElement, opts?: Parameters<typeof screen.findByRole>[2]) =>
	(await (root ? within(root) : screen).findByRole("heading", { name: heading }, opts)).closest<HTMLElement>("article")!;
const memory = (): FakeMemory => ({
	scopes: [summary(USER, 1, at(30)), summary(PIKA, 2, at(60)), summary(EMPTY, 0, at(90))],
	notes: [
		note("aaaaaaaaaaa1", USER, { title: "Prefers short answers", hook: "Keep replies to a paragraph", body: "Unless asked for detail." }),
		note("bbbbbbbbbbb1", PIKA, {
			category: "project",
			title: "Tests run offline",
			hook: "Never hit live providers in tests",
			body: "Use the fake server.\n  Indented line <b>not bold</b>",
			revision: 3,
			updatedAt: at(60),
			sessionId: "sess-42",
		}),
		note("bbbbbbbbbbb2", PIKA, { category: "reference", title: "Spec lives in docs", hook: "services/pika/docs/SPEC.md" }),
		note("ccccccccccc1", PIKA, { title: "Old forgotten note", hook: "Gone", revision: 2, deletedAt: at(20) }),
	],
	revisions: {
		bbbbbbbbbbb1: [
			revision({ revision: 1, action: "save", title: "Tests are offline", hook: "First hook", body: "First body" }),
			revision({
				revision: 2,
				action: "forget",
				title: "Tests are offline",
				hook: "First hook",
				body: "First body",
				reason: "Superseded by a clearer note",
			}),
			revision({
				revision: 3,
				action: "save",
				title: "Tests run offline",
				hook: "Never hit live providers in tests",
				body: "Use the fake server.",
				sessionId: "sess-42",
			}),
		],
	},
});
const mountMemory = (path = "/memory", mem: FakeMemory = memory(), extra?: Partial<Parameters<typeof createFakeServer>[0]>) => {
	const server = createFakeServer({ memory: mem, ...extra });
	renderApp(path, server.fetch);
	return server;
};
async function page(): Promise<HTMLElement> {
	await screen.findByRole("heading", { name: "Memory", level: 1 }, firstRender);
	return document.querySelector<HTMLElement>("[data-memory-page]")!;
}
async function findScopeRows(expected: number): Promise<HTMLElement[]> {
	const scopes = await screen.findByRole("navigation", { name: "Memory scopes" }, firstRender);
	return waitFor(() => {
		const found = [...scopes.querySelectorAll<HTMLElement>("[data-memory-scope]")];
		expect(found).toHaveLength(expected);
		return found;
	});
}
async function openRevisions(article: HTMLElement, expected: number): Promise<HTMLElement[]> {
	fireEvent.click(within(article).getByRole("button", { name: "History" }));
	const list = await within(article).findByRole("list", { name: "Revisions" });
	return waitFor(() => {
		const found = within(list).getAllByRole("listitem");
		expect(found).toHaveLength(expected);
		return found;
	});
}
function expectBudget(root: HTMLElement, sel: string, state: string, text: string, title?: string) {
	const el = root.querySelector<HTMLElement>(sel)!;
	expect(el.getAttribute("data-budget-state")).toBe(state);
	expect(within(el).getByText(text)).toBeTruthy();
	if (title) expect(el.getAttribute("title")).toBe(title);
	return el;
}

describe("Memory page", () => {
	it("is linked from the owner's band", async () => {
		mountMemory("/");
		const nav = await screen.findByRole("navigation", { name: "Main" }, firstRender);
		fireEvent.click(within(nav).getByRole("button", { name: "More" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: "Memory" }));
		expect(await screen.findByRole("heading", { name: "Memory", level: 1 }, firstRender)).toBeTruthy();
		const more = within(nav).getByRole("button", { name: "More" });
		expect(more.getAttribute("aria-current")).toBe("true");
		fireEvent.click(more);
		expect((await screen.findByRole("menuitem", { name: "Memory" })).getAttribute("aria-current")).toBe("page");
	});

	it("lists scopes, user first, with their kinds, note counts, and update times", async () => {
		mountMemory();
		const rows = await findScopeRows(3);
		expect(rows.map((r) => r.getAttribute("data-memory-scope"))).toEqual([USER.key, PIKA.key, EMPTY.key]);
		expect([within(rows[0]).getAllByText("user").length, rows[0].getAttribute("aria-current")]).toEqual([2, "true"]);
		expect(within(rows[0]).getByText("1 note")).toBeTruthy();
		expectTexts(rows[1], ["pika", "project", "2 notes"]);
		expect([within(rows[1]).getByTitle(formatDateTime(at(60))).textContent, Boolean(within(rows[2]).getByText("0 notes"))]).toEqual([
			formatRelative(at(60)),
			true,
		]);
		expect(
			within(await screen.findByRole("region", { name: "user" })).getByRole("heading", { name: "Prefers short answers" }),
		).toBeTruthy();
	});

	it("shows the selected scope's live notes, addressable by the URL", async () => {
		const server = mountMemory();
		const link = (
			await within(await screen.findByRole("navigation", { name: "Memory scopes" }, firstRender)).findByText("pika")
		).closest<HTMLAnchorElement>("a")!;
		expect(link.getAttribute("href")).toBe(scopePath(PIKA));
		fireEvent.click(link);

		const region = await screen.findByRole("region", { name: "pika" });
		const article = await articleOf("Tests run offline", region);
		expectTexts(article, ["project", "Never hit live providers in tests", "Revision 3"]);
		expect([
			within(article).getByText(/^Updated/).textContent,
			Boolean(within(article).getByTitle(formatDateTime(at(60)))),
			within(article).getByRole("link", { name: "Session →" }).getAttribute("href"),
		]).toEqual([`Updated ${formatRelative(at(60))}`, true, "/s/sess-42"]);
		const body = within(article).getByText(/Use the fake server\./);
		expect([body.textContent, body.className.includes("whitespace-pre-wrap"), article.querySelector("b")]).toEqual([
			"Use the fake server.\n  Indented line <b>not bold</b>",
			true,
			null,
		]);
		expectTexts(await articleOf("Spec lives in docs", region), ["reference", "No body"]);
		expect([
			within(region).queryByText("Old forgotten note"),
			server.calls.includes(`/api/v1/memory/notes?${new URLSearchParams({ scopeKey: PIKA.key })}`),
		]).toEqual([null, true]);
	});

	it("opens a note's revision history, oldest first, including forgets", async () => {
		const server = mountMemory(scopePath(PIKA));
		const article = await articleOf("Tests run offline", undefined, firstRender);
		expect(server.calls.some((call) => call.includes("/revisions"))).toBe(false);
		const items = await openRevisions(article, 3);
		expect(items.map((item) => [item.getAttribute("data-revision"), item.getAttribute("data-action")])).toEqual([
			["1", "save"],
			["2", "forget"],
			["3", "save"],
		]);
		expectTexts(items[0], ["Revision 1", "Tests are offline", "First hook", "First body"]);
		expectTexts(items[1], ["forget", "Reason: Superseded by a clearer note"]);
		expect([
			Boolean(within(items[2]).getByText("Use the fake server.")),
			within(items[2]).getByRole("link", { name: "Session →" }).getAttribute("href"),
			server.calls.includes("/api/v1/memory/notes/bbbbbbbbbbb1/revisions"),
		]).toEqual([true, "/s/sess-42", true]);
	});

	it("says when there are no scopes", async () => {
		renderApp("/memory", createFakeServer({}).fetch);
		const region = await page();
		expect([
			Boolean((await within(region).findByText("No memory yet")).closest("[data-state=empty]")),
			within(region).queryByRole("navigation", { name: "Memory scopes" }),
		]).toEqual([true, null]);
	});

	it("says when a scope has no notes, and when a scope is unknown", async () => {
		const server = createFakeServer({ memory: memory() });
		const first = renderApp(scopePath(EMPTY), server.fetch);
		expect(
			(await within(await screen.findByRole("region", { name: "scratch" }, firstRender)).findByText("No notes")).closest(
				"[data-state=empty]",
			),
		).toBeTruthy();
		first.unmount();
		renderApp("/memory?scope=repo:https://example.com/gone", server.fetch);
		expect(await screen.findByText("No such scope", {}, firstRender)).toBeTruthy();
	});

	it("offers no control to create, edit, save, forget, or delete notes", async () => {
		const server = mountMemory(scopePath(PIKA));
		const region = await page();
		await openRevisions(await articleOf("Tests run offline"), 3);
		expect([
			region.querySelectorAll("input, textarea, select, form, [contenteditable]").length,
			within(region)
				.getAllByRole("button")
				.map((b) => b.textContent?.replace(/[▸▾]/g, "").trim()),
			server.mutations,
		]).toEqual([0, ["History", "History"], []]);
		for (const name of [/create/i, /new/i, /add/i, /edit/i, /save/i, /forget/i, /delete/i, /remove/i])
			expect(within(region).queryByRole("button", { name })).toBeNull();
	});

	it("is not part of the public view", async () => {
		const server = createFakeServer({ memory: memory() });
		const visitor = renderApp("/public", server.fetch);
		expect([
			within(await screen.findByRole("navigation", { name: "Public" }, firstRender)).queryByRole("link", { name: "Memory" }),
			screen.queryByRole("link", { name: "Memory" }),
		]).toEqual([null, null]);
		visitor.unmount();
		renderApp("/public/memory", server.fetch);
		expect([
			Boolean(await screen.findByRole("heading", { name: "This page doesn’t exist", level: 1 })),
			server.calls.some((call) => call.includes("memory")),
		]).toEqual([true, false]);
	});

	it("needs the owner's sign-in", async () => {
		const server = mountMemory("/memory", memory(), { password: "hunter2" });
		expect([
			Boolean(await screen.findByLabelText(/password/i, {}, firstRender)),
			server.calls.some((call) => call.includes("/memory")),
		]).toEqual([true, false]);
	});

	it("renders per-scope pinned budgets and tier counts, degrading cleanly when absent", async () => {
		const OVER: MemoryScope = { key: "repo:https://github.com/acme/over", kind: "project", label: "over" };
		mountMemory("/memory", {
			scopes: [
				bScope(USER, 12, 5, 2120, 95, 30, 4096),
				bScope(PIKA, 3, 0, 6800, 170, 60, false),
				bScope(OVER, 4, 0, 9000, 210, 70),
				summary(EMPTY, 1, at(90)),
			],
			notes: [
				note("u1", USER, { title: "User pinned", tier: "pinned" }),
				note("p1", PIKA, { title: "Pika pinned" }),
				note("o1", OVER, { title: "Over pinned" }),
				note("e1", EMPTY, { title: "Legacy note" }),
			],
			revisions: {},
		});
		const rows = await findScopeRows(4);
		expect([
			Boolean(within(rows[0]).getByText("12 pinned · 5 archival")),
			Boolean(within(rows[1]).getByText("3 notes")),
			Boolean(within(rows[3]).getByText("1 note")),
			rows[3].querySelector("[data-scope-budget]"),
		]).toEqual([true, true, true, null]);
		// Bytes without the server's limit are left out, as it differs by kind; >=80% of the lines -> warn state.
		for (const [i, state, text] of [
			[0, "ok", "2,120 / 4,096 B"],
			[1, "warn", "170 / 200 lines"],
			[2, "over", "9,000 / 8,192 B"],
		] as const)
			expectBudget(rows[i], "[data-scope-budget]", state, text);
		expectBudget(
			await screen.findByRole("region", { name: "user" }),
			"[data-scope-budget-header]",
			"ok",
			"2,120 / 4,096 B · 95 / 200 lines",
		);

		fireEvent.click(rows[1]);
		const pikaRegion = await screen.findByRole("region", { name: "pika" });
		const pikaHeaderBudget = expectBudget(pikaRegion, "[data-scope-budget-header]", "warn", "170 / 200 lines");
		expect(pikaHeaderBudget.textContent).toBe("170 / 200 lines");
		expect(pikaRegion.querySelector("[data-tier-filter]")).toBeNull();

		fireEvent.click(rows[3]);
		const emptyRegion = await screen.findByRole("region", { name: "scratch" });
		expect([emptyRegion.querySelector("[data-scope-budget-header]"), emptyRegion.querySelector("[data-tier-filter]")]).toEqual([
			null,
			null,
		]);
	});

	it("shows a room as #name with its own limits and no dreams", async () => {
		const server = mountMemory("/memory", {
			scopes: [summary(PIKA, 0, at(60)), bScope(OPS, 1, 0, 3500, 40, 30, 4096)],
			notes: [note("r1", OPS, { title: "Who owns what" })],
			revisions: {},
		});
		await screen.findByRole("region", { name: "Dreams" }, firstRender);
		const row = document.querySelector<HTMLElement>(`[data-memory-scope="${OPS.key}"]`)!;
		expectTexts(row, ["#ops", "room"]);
		expectBudget(row, "[data-scope-budget]", "warn", "3,500 / 4,096 B");

		fireEvent.click(row);
		const region = await screen.findByRole("region", { name: "#ops" });
		expect(await within(region).findByRole("heading", { name: "Who owns what" })).toBeTruthy();
		expect(screen.queryByRole("region", { name: "Dreams" })).toBeNull();
		expect(server.calls.some((call) => call.includes("/memory/batches") && call.includes("room"))).toBe(false);
	});

	it("badges archival notes and revisions, and filters notes by tier", async () => {
		mountMemory(scopePath(PIKA), {
			scopes: [bScope(PIKA, 2, 1, 1200, 24, 60)],
			notes: [
				note("pinned000001", PIKA, { title: "Explicit pinned note", tier: "pinned" }),
				note("pinned000002", PIKA, { title: "Default pinned note" }),
				note("archival0001", PIKA, { title: "Long-tail archival note", tier: "archival", revision: 2 }),
			],
			revisions: {
				archival0001: [
					revision({ revision: 1, action: "save", title: "Long-tail archival note", tier: "pinned" }),
					revision({ revision: 2, action: "save", title: "Long-tail archival note", tier: "archival" }),
				],
			},
		});
		const region = await screen.findByRole("region", { name: "pika" }, firstRender);
		const expectTier = (el: HTMLElement, tier: "pinned" | "archival") => {
			expect([el.getAttribute("data-tier"), Boolean(within(el).queryByText("archival"))]).toEqual([tier, tier === "archival"]);
		};
		expectTier(await articleOf("Explicit pinned note", region), "pinned");
		expectTier(await articleOf("Default pinned note", region), "pinned");
		const archival = await articleOf("Long-tail archival note", region);
		expectTier(archival, "archival");
		expect(archival.querySelector("[class*='yellow']")).toBeNull();
		const [r1, r2] = await openRevisions(archival, 2);
		expectTier(r1, "pinned");
		expectTier(r2, "archival");

		const filter = within(region).getByRole("group", { name: "Note tier" });
		expect(within(filter).getByRole("button", { name: "All" }).getAttribute("aria-pressed")).toBe("true");
		for (const [label, shown, hidden] of [
			["Pinned", ["Explicit pinned note", "Default pinned note"], ["Long-tail archival note"]],
			["Archival", ["Long-tail archival note"], ["Explicit pinned note", "Default pinned note"]],
			["All", ["Explicit pinned note", "Default pinned note", "Long-tail archival note"], []],
		] as const) {
			const button = within(filter).getByRole("button", { name: label });
			fireEvent.click(button);
			expect(button.getAttribute("aria-pressed")).toBe("true");
			for (const h of shown) expect(within(region).getByRole("heading", { name: h })).toBeTruthy();
			for (const h of hidden) expect(within(region).queryByRole("heading", { name: h })).toBeNull();
		}
	});

	it("falls back to showing pinned notes when undoing a dream removes the last archival note while filtered to Archival", async () => {
		const scopeSummary = bScope(PIKA, 1, 1, 900, 18, 60);
		const batch: MemoryBatch = {
			id: "b-archival",
			leaseId: "lease-1",
			scope: PIKA,
			mode: "auto",
			at: at(60),
			deviceId: DEVICE,
			sessionId: null,
			dreamSessionId: null,
			summary: "Archived one long-tail note.",
			sessions: ["sess-1"],
			revertedAt: null,
			changes: [{ noteId: "archival0001", revision: 1, action: "save", created: true, title: "Dreamt archival note" }],
		};
		const server = createFakeServer({
			memory: {
				scopes: [scopeSummary],
				notes: [
					note("pinned000001", PIKA, { title: "Existing pinned note", tier: "pinned" }),
					note("archival0001", PIKA, { title: "Dreamt archival note", tier: "archival", provenance: "dream", revision: 1 }),
				],
				revisions: {
					archival0001: [
						revision({
							revision: 1,
							action: "save",
							provenance: "dream",
							batchId: "b-archival",
							title: "Dreamt archival note",
							tier: "archival",
						}),
					],
				},
				batches: [batch],
			},
		});
		const fetchWithScopeCounts: typeof fetch = async (input, init) => {
			const response = await server.fetch(input, init);
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/memory/batches/b-archival/revert") && response.ok)
				Object.assign(scopeSummary, { noteCount: 1, pinnedCount: 1, archivalCount: 0 });
			return response;
		};

		renderApp(scopePath(PIKA), fetchWithScopeCounts);
		const region = await screen.findByRole("region", { name: "pika" }, firstRender);
		await within(region).findByRole("heading", { name: "Dreamt archival note" });
		fireEvent.click(within(within(region).getByRole("group", { name: "Note tier" })).getByRole("button", { name: "Archival" }));
		expect([
			within(region).queryByRole("heading", { name: "Existing pinned note" }),
			Boolean(within(region).getByRole("heading", { name: "Dreamt archival note" })),
		]).toEqual([null, true]);

		const batchRow = await waitFor(() => {
			const el = document.querySelector<HTMLElement>('[data-memory-batch="b-archival"]');
			expect(el).toBeTruthy();
			return el!;
		});
		fireEvent.click(within(batchRow).getByRole("button", { name: /^Undo/ }));
		fireEvent.click(within(await screen.findByRole("dialog", { name: "Undo this dream?" })).getByRole("button", { name: "Undo" }));

		await waitFor(() =>
			expect([
				within(region).queryByRole("group", { name: "Note tier" }),
				Boolean(within(region).queryByRole("heading", { name: "Existing pinned note" })),
			]).toEqual([null, true]),
		);
		expect([
			within(region).queryByRole("heading", { name: "Dreamt archival note" }),
			within(region).queryByText("No archival notes"),
		]).toEqual([null, null]);
	});

	it("shows the line budget readout in ScopeRow when line pressure exceeds byte pressure", async () => {
		const LINE_BOUND: MemoryScope = { key: "repo:https://github.com/acme/lines", kind: "project", label: "lines" };
		mountMemory("/memory", {
			scopes: [bScope(LINE_BOUND, 5, 0, 2400, 170, 30), bScope(PIKA, 3, 0, 6800, 50, 60)],
			notes: [note("l1", LINE_BOUND, { title: "Line bound note" }), note("p1", PIKA, { title: "Byte bound note" })],
			revisions: {},
		});
		const rows = await findScopeRows(2);
		const lineBound = expectBudget(
			rows[0],
			"[data-scope-budget]",
			"warn",
			"170 / 200 lines",
			"Pinned index: 2,400 / 8,192 B · 170 / 200 lines",
		);
		expect(within(lineBound).queryByText("2,400 / 8,192 B")).toBeNull();
		expectBudget(rows[1], "[data-scope-budget]", "warn", "6,800 / 8,192 B", "Pinned index: 6,800 / 8,192 B · 50 / 200 lines");
	});
});
