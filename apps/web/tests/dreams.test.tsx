import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { formatDateTime, formatRelative } from "../src/lib/format";
import type { MemoryBatch, MemoryNote, MemoryRevision, MemoryScope } from "../src/lib/types";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer, type FakeMemory } from "./support/server";

const USER: MemoryScope = { key: "user", kind: "user", label: "user" };
const PIKA: MemoryScope = { key: "repo:https://github.com/acme/pika", kind: "project", label: "pika" };
const QUIET: MemoryScope = { key: "local:quiet@00000000-0000-4000-8000-000000000001", kind: "project", label: "quiet" };
const DEVICE = "00000000-0000-4000-8000-000000000001";
const scopeApiQs = (s: MemoryScope) => String(new URLSearchParams({ scopeKey: s.key }));
const scopeQs = (s: MemoryScope) => String(new URLSearchParams({ scope: s.key }));
const PIKA_PATH = `/memory?${scopeQs(PIKA)}`;

const at = (m: number) => new Date(Date.parse("2026-11-01T09:00:00.000Z") + m * 60_000).toISOString();
const note = (id: string, fields: Partial<MemoryNote> = {}): MemoryNote => ({
	id,
	scope: PIKA,
	category: "project",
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
	deviceId: DEVICE,
	sessionId: null,
	reason: null,
	...fields,
});
const batch = (id: string, fields: Partial<MemoryBatch> = {}): MemoryBatch => ({
	id,
	leaseId: `lease-${id}`,
	scope: PIKA,
	mode: "auto",
	at: at(0),
	deviceId: DEVICE,
	sessionId: null,
	dreamSessionId: null,
	summary: null,
	sessions: [],
	changes: [],
	revertedAt: null,
	...fields,
});
const memory = (): FakeMemory => {
	const dream = [
		{ sessionId: "sess-a", seq: 4 },
		{ sessionId: "sess-b", seq: 12 },
	];
	return {
		scopes: [
			{ ...USER, noteCount: 0, updatedAt: null },
			{ ...PIKA, noteCount: 3, updatedAt: at(150) },
			{ ...QUIET, noteCount: 0, updatedAt: null },
		],
		notes: [
			note("dddddddddd01", {
				title: "Tests run offline",
				provenance: "dream",
				sources: dream,
				revision: 2,
				updatedAt: at(120),
				sessionId: "dream-1",
			}),
			note("dddddddddd02", {
				title: "Fake server first",
				provenance: "dream",
				sources: [{ sessionId: "sess-a", seq: 7 }],
				createdAt: at(120),
				updatedAt: at(120),
			}),
			note("dddddddddd03", { title: "Old build note", revision: 2, deletedAt: at(120) }),
			note("dddddddddd04", { title: "Release steps", revision: 3, updatedAt: at(150) }),
		],
		revisions: {
			dddddddddd01: [
				revision({ revision: 1, action: "save", title: "Tests are offline" }),
				revision({
					revision: 2,
					action: "save",
					title: "Tests run offline",
					provenance: "dream",
					sources: dream,
					batchId: "b-new",
					at: at(120),
				}),
			],
			dddddddddd02: [
				revision({ revision: 1, action: "save", title: "Fake server first", provenance: "dream", batchId: "b-new", at: at(120) }),
			],
			dddddddddd03: [
				revision({ revision: 1, action: "save", title: "Old build note" }),
				revision({ revision: 2, action: "forget", title: "Old build note", provenance: "dream", batchId: "b-new", at: at(120) }),
			],
			dddddddddd04: [
				revision({ revision: 1, action: "save", title: "Release steps" }),
				revision({ revision: 2, action: "save", title: "Release steps", provenance: "dream", batchId: "b-conflict", at: at(60) }),
				revision({ revision: 3, action: "save", title: "Release steps", at: at(150) }),
			],
		},
		batches: [
			batch("b-old", {
				at: at(30),
				summary: "An early dream",
				changes: [{ noteId: "dddddddddd05", revision: 1, action: "save", title: "Scratch note", created: true }],
				revertedAt: at(40),
			}),
			batch("b-new", {
				at: at(120),
				dreamSessionId: "dream-1",
				summary: "Merged the test notes.\n<b>not bold</b>",
				sessions: ["sess-a", "sess-b"],
				changes: [
					{ noteId: "dddddddddd01", revision: 2, action: "save", title: "Tests run offline", created: false },
					{ noteId: "dddddddddd02", revision: 1, action: "save", title: "Fake server first", created: true },
					{ noteId: "dddddddddd03", revision: 2, action: "forget", title: "Old build note", created: false },
				],
			}),
			batch("b-conflict", {
				at: at(60),
				mode: "manual",
				sessions: ["sess-c"],
				changes: [{ noteId: "dddddddddd04", revision: 2, action: "save", title: "Release steps", created: false }],
			}),
		],
	};
};

const dreams = () => screen.findByRole("region", { name: "Dreams" }, firstRender);
const undoButton = (item: HTMLElement) => within(item).queryByRole("button", { name: /^Undo the dream of/ });
const prov = (el: Element) => el.querySelector("[data-provenance]")?.getAttribute("data-provenance");
const articleOf = (name: string, root?: HTMLElement) =>
	(root ? within(root) : screen).getByRole("heading", { name }).closest<HTMLElement>("article")!;
const openDreams = (path = PIKA_PATH) => {
	const server = createFakeServer({ memory: memory() });
	renderApp(path, server.fetch);
	return server;
};
async function row(id: string) {
	const region = await dreams();
	return waitFor(() => {
		const found = region.querySelector<HTMLElement>(`[data-memory-batch="${id}"]`);
		expect(found).toBeTruthy();
		return found!;
	});
}
const expectReverted = (id: string, expected: "true" | "false") =>
	waitFor(async () => {
		const item = await row(id);
		expect(item.getAttribute("data-reverted")).toBe(expected);
		return item;
	});
async function openRevisions(article: HTMLElement, expected: number) {
	fireEvent.click(within(article).getByRole("button", { name: "History" }));
	const list = await within(article).findByRole("list", { name: "Revisions" });
	return waitFor(() => {
		const found = list.querySelectorAll<HTMLElement>(":scope > li");
		expect(found).toHaveLength(expected);
		return [...found];
	});
}
async function triggerUndo(item: HTMLElement, choice: "Undo" | "Cancel" = "Undo") {
	fireEvent.click(undoButton(item)!);
	const dialog = await screen.findByRole("dialog", { name: "Undo this dream?" });
	fireEvent.click(within(dialog).getByRole("button", { name: choice }));
	return dialog;
}

describe("Memory page dreams", () => {
	it("lists the scope's batches newest first, with time, mode, dream session, summary, sessions, and changes", async () => {
		const server = openDreams();
		const region = await dreams();
		const rows = await waitFor(() => {
			const found = [...region.querySelectorAll<HTMLElement>("[data-memory-batch]")];
			expect(found.length).toBeGreaterThan(0);
			return found;
		});
		expect([
			rows.map((i) => i.getAttribute("data-memory-batch")),
			server.calls.includes(`/api/v1/memory/batches?${scopeApiQs(PIKA)}`),
		]).toEqual([["b-new", "b-conflict", "b-old"], true]);

		const [newest, manual] = rows;
		expect([
			Boolean(within(newest).getByText("auto")),
			within(newest).getByTitle(formatDateTime(at(120))).textContent,
			within(newest).getByRole("link", { name: "Dream session →" }).getAttribute("href"),
			within(newest).getByText(/Merged the test notes\./).textContent,
			newest.querySelector("b"),
			Boolean(within(newest).getByText("Consolidated 2 sessions")),
		]).toEqual([true, formatRelative(at(120)), "/s/dream-1", "Merged the test notes.\n<b>not bold</b>", null, true]);
		expect(
			within(within(newest).getByRole("list", { name: "Consolidated sessions" }))
				.getAllByRole("link")
				.map((l) => l.getAttribute("href")),
		).toEqual(["/s/sess-a", "/s/sess-b"]);
		const changes = within(within(newest).getByRole("list", { name: "Changes" })).getAllByRole("listitem");
		expect(changes.map((c) => [c.getAttribute("data-change"), c.getAttribute("data-action")])).toEqual([
			["dddddddddd01", "updated"],
			["dddddddddd02", "created"],
			["dddddddddd03", "forgotten"],
		]);
		expect([
			Boolean(within(changes[1]).getByText("Fake server first")),
			Boolean(within(changes[2]).getByText("forgotten")),
			Boolean(undoButton(newest)),
		]).toEqual([true, true, true]);
		expect([
			Boolean(within(manual).getByText("manual")),
			within(manual).queryByRole("link", { name: "Dream session →" }),
			Boolean(within(manual).getByText("No summary")),
			server.mutations,
		]).toEqual([true, null, true, []]);
	});

	it("shows each note's provenance and its sources, linked to their entries", async () => {
		openDreams();
		const dreamt = (await screen.findByRole("heading", { name: "Tests run offline" }, firstRender)).closest<HTMLElement>("article")!;
		expect([prov(dreamt), Boolean(within(dreamt).getByText("dream"))]).toEqual(["dream", true]);
		expect(
			within(within(dreamt).getByRole("list", { name: "Sources" }))
				.getAllByRole("link")
				.map((l) => [l.textContent, l.getAttribute("href")]),
		).toEqual([
			["sess-a #4", "/s/sess-a?seq=4"],
			["sess-b #12", "/s/sess-b?seq=12"],
		]);
		const agent = articleOf("Release steps");
		expect([prov(agent), within(agent).queryByRole("list", { name: "Sources" })]).toEqual(["agent", null]);
		const [r1, r2] = await openRevisions(dreamt, 2);
		expect([prov(r1), within(r1).queryByText(/^Batch/), prov(r2), within(r2).getByText(/^Batch/).textContent]).toEqual([
			"agent",
			null,
			"dream",
			"Batch b-new",
		]);
		expect(
			within(within(r2).getByRole("list", { name: "Sources" }))
				.getAllByRole("link")[1]
				.getAttribute("href"),
		).toBe("/s/sess-b?seq=12");
	});

	it("asks before undoing: cancel does nothing, confirm reverts the batch and refetches the notes", async () => {
		const server = openDreams();
		const newest = await row("b-new");
		fireEvent.click(undoButton(newest)!);
		const dialog = await screen.findByRole("dialog", { name: "Undo this dream?" });
		expect(within(dialog).getByText(/restores the 3 notes/)).toBeTruthy();
		fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect([server.mutations, newest.getAttribute("data-reverted")]).toEqual([[], "false"]);

		await triggerUndo(newest);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(server.mutations).toEqual([{ method: "POST", path: "/api/v1/memory/batches/b-new/revert", body: {}, json: true }]);

		const reverted = await expectReverted("b-new", "true");
		expect([Boolean(within(reverted).getByText(/^Reverted/)), undoButton(reverted), within(reverted).queryByRole("alert")]).toEqual([
			true,
			null,
			null,
		]);

		const region = await screen.findByRole("region", { name: "pika" });
		await within(region).findByRole("heading", { name: "Old build note" });
		expect(within(region).queryByRole("heading", { name: "Fake server first" })).toBeNull();
		const restored = articleOf("Tests are offline", region);
		expect(prov(restored)).toBe("owner");
		const last = (await openRevisions(restored, 3))[2];
		expect([
			last.getAttribute("data-action"),
			prov(last),
			Boolean(within(last).getByText("revert")),
			within(last).getByText(/^Batch/).textContent,
		]).toEqual(["revert", "owner", true, "Batch b-new"]);
	});

	it("shows a revert conflict as an error naming the notes, and leaves the batch unreverted", async () => {
		const server = openDreams();
		const conflict = await row("b-conflict");
		await triggerUndo(conflict);
		const alert = await within(conflict).findByRole("alert");
		expect([alert.textContent?.includes("“Release steps” (dddddddddd04)"), alert.textContent?.includes("Nothing was restored.")]).toEqual([
			true,
			true,
		]);
		expect(server.mutations.map((item) => item.path)).toEqual(["/api/v1/memory/batches/b-conflict/revert"]);
		expect(undoButton(await expectReverted("b-conflict", "false"))).toBeTruthy();
		expect(within(articleOf("Release steps")).getByText("Revision 3")).toBeTruthy();
	});

	it("refetches without an error when the batch was already reverted elsewhere", async () => {
		const server = openDreams();
		const newest = await row("b-new");
		await server.fetch("/api/v1/memory/batches/b-new/revert", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
		await triggerUndo(newest);
		expect(within(await expectReverted("b-new", "true")).queryByRole("alert")).toBeNull();
	});

	it("offers no Undo on reverted batches", async () => {
		openDreams();
		const old = await row("b-old");
		const reverted = within(old).getByText(/^Reverted/);
		expect([
			old.getAttribute("data-reverted"),
			undoButton(old),
			reverted.textContent,
			Boolean(within(reverted).getByTitle(formatDateTime(at(40)))),
		]).toEqual(["true", null, `Reverted ${formatRelative(at(40))}`, true]);
	});

	it("says when a scope has no dreams", async () => {
		const server = openDreams(`/memory?${scopeQs(QUIET)}`);
		const region = await dreams();
		expect([
			Boolean((await within(region).findByText("No dreams")).closest("[data-state=empty]")),
			within(region).queryByRole("button"),
			server.calls.includes(`/api/v1/memory/batches?${scopeApiQs(QUIET)}`),
		]).toEqual([true, null, true]);
	});
});
