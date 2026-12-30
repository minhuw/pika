import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PublishingSettings } from "../src/lib/api";
import type { SessionDetail } from "../src/lib/types";
import { summary } from "./support/fixtures";
import { firstRender, mockLayout, renderApp } from "./support/render";
import { createFakeServer, type FakeSession } from "./support/server";
import { session } from "./support/trajectory";
import { createDeferred, jsonResponse } from "./support/workspace";

const emptySession = (id: string, extra: Partial<SessionDetail>): FakeSession => ({ detail: summary(id, extra), entries: [], turns: [] });
const waitEl = (sel: string, opts?: Parameters<typeof waitFor>[1]) =>
	waitFor(() => {
		const el = document.querySelector<HTMLElement>(sel);
		expect(el).toBeTruthy();
		return el!;
	}, opts);
const mutPairs = (s: ReturnType<typeof createFakeServer>) => s.mutations.map((m) => [m.method, m.path]);
const qDialog = () => screen.queryByRole("dialog");
const findFixH1 = (opts?: Parameters<typeof screen.findByRole>[2]) =>
	screen.findByRole("heading", { name: "Fix the flaky test", level: 1 }, opts);
const openSessionActions = async () => fireEvent.click(await screen.findByRole("button", { name: "Session actions" }, firstRender));
async function openDeleteSessionDialog() {
	await openSessionActions();
	fireEvent.click(await screen.findByRole("menuitem", { name: "Delete…" }));
	return screen.findByRole("dialog");
}
const onSessionList = async (s: ReturnType<typeof createFakeServer>) => {
	await waitFor(() => expect(document.querySelector("[data-session-header]")).toBeNull());
	await waitFor(() => expect(s.calls.some((c) => c.startsWith("/api/v1/sessions?"))).toBe(true));
};
function family(hideIdx?: number, hiddenBy?: string): FakeSession[] {
	const root = session();
	root.detail = {
		...root.detail,
		childCount: 1,
		children: [{ ...summary("c1", { parentSessionId: "t1", title: "Child" }), parentToolCallId: "c_bash" }],
	};
	const list = [
		root,
		emptySession("c1", { parentSessionId: "t1", title: "Child", childCount: 1 }),
		emptySession("g1", { parentSessionId: "c1", title: "Grandchild" }),
	];
	if (hideIdx !== undefined) list[hideIdx]!.detail = { ...list[hideIdx]!.detail, hidden: true, hiddenBy };
	return list;
}
function holdingDeletes(fetchImpl: typeof fetch) {
	const held = createDeferred();
	const fetchFn: typeof fetch = async (input, init) => {
		if (init?.method === "DELETE") await held.promise;
		return fetchImpl(input, init);
	};
	return { fetch: fetchFn, release: () => held.resolve() };
}
async function assertLockedWhileDeleting(dialog: HTMLElement, backdrop: Element, release: () => void, confirmBtn?: string) {
	const cancel = within(dialog).getByRole("button", { name: "Cancel" }) as HTMLButtonElement;
	await waitFor(() => expect(cancel.disabled).toBe(true));
	if (confirmBtn) expect((within(dialog).getByRole("button", { name: confirmBtn }) as HTMLButtonElement).disabled).toBe(true);
	fireEvent.click(cancel);
	fireEvent.keyDown(dialog, { key: "Escape" });
	fireEvent.click(backdrop);
	expect(screen.getByRole("dialog")).toBe(dialog);
	release();
}

let restore: () => void;
beforeEach(() => {
	restore = mockLayout({ viewport: 20_000, rowHeight: 80 });
});
afterEach(() => restore());

describe("hiding a session from the public", () => {
	it("hides and shows a session from its header, with a badge while hidden", async () => {
		const server = createFakeServer({ sessions: family() });
		renderApp("/s/t1", server.fetch);
		const header = await waitEl("[data-session-header]", firstRender);
		expect(header.querySelector("[data-hidden-badge]")).toBeNull();
		const toggleMenu = async (label: RegExp) => {
			fireEvent.click(within(header).getByRole("button", { name: "Session actions" }));
			fireEvent.click(await screen.findByRole("menuitem", { name: label }));
		};
		await toggleMenu(/Hide from public/);
		await waitFor(() => expect(header.querySelector("[data-hidden-badge]")?.textContent).toBe("Hidden from public"));
		await toggleMenu(/Show in public/);
		await waitFor(() => expect(header.querySelector("[data-hidden-badge]")).toBeNull());
		expect(server.mutations.map((m) => [m.method, m.path, m.body, m.json])).toEqual([
			["PATCH", "/api/v1/sessions/t1", { hidden: true }, true],
			["PATCH", "/api/v1/sessions/t1", { hidden: false }, true],
		]);
	});
	it("says a session hidden with its parent is hidden there, and offers no toggle", async () => {
		renderApp("/s/g1", createFakeServer({ sessions: family(2, "c1") }).fetch);
		const badge = await screen.findByText("Hidden from public", {}, firstRender);
		await openSessionActions();
		expect([
			badge.closest("[data-hidden-badge]")?.getAttribute("title"),
			screen.getByRole("link", { name: "the session that started it" }).getAttribute("href"),
			screen.queryByRole("menuitem", { name: /Hide from public|Show in public/ }),
		]).toEqual([expect.stringMatching(/with the session that started it/), "/s/c1", null]);
	});
	it("marks hidden sessions in the session list", async () => {
		renderApp("/", createFakeServer({ sessions: family(0, "t1") }).fetch);
		const row = await waitEl('[data-session-row="t1"]', firstRender);
		expect([row.querySelector("[data-hidden-badge]")?.textContent, document.querySelectorAll("[data-hidden-badge]").length]).toEqual([
			"Hidden from public",
			1,
		]);
	});
});

describe("deleting a session", () => {
	it("confirms with the number of sessions it deletes, then goes to its parent", async () => {
		const server = createFakeServer({ sessions: family() });
		renderApp("/s/c1", server.fetch);
		const dialog = await openDeleteSessionDialog();
		await waitFor(() => expect(dialog.textContent).toMatch(/This deletes 2 sessions: this one and the 1 session it started/));
		expect(dialog.textContent).toMatch(/It cannot be undone/);
		await waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));
		fireEvent.click(within(dialog).getByRole("button", { name: "Delete 2 sessions" }));
		expect([Boolean(await findFixH1()), mutPairs(server), qDialog()]).toEqual([true, [["DELETE", "/api/v1/sessions/c1"]], null]);
	});
	it("cancels without deleting, and a root session goes to the session list", async () => {
		const server = createFakeServer({ sessions: family() });
		renderApp("/s/t1", server.fetch);
		fireEvent.click(within(await openDeleteSessionDialog()).getByRole("button", { name: "Cancel" }));
		expect([qDialog(), server.mutations]).toEqual([null, []]);
		fireEvent.click(await within(await openDeleteSessionDialog()).findByRole("button", { name: "Delete 3 sessions" }));
		await onSessionList(server);
		expect(mutPairs(server)).toEqual([["DELETE", "/api/v1/sessions/t1"]]);
	});
});

describe("after deleting a session", () => {
	it.each([
		[
			"its parent was never recorded",
			"o1",
			"Delete 1 session",
			[emptySession("o1", { parentSessionId: "never-uploaded", title: "Orphan" })],
			(s: ReturnType<typeof createFakeServer>) =>
				expect([mutPairs(s), s.calls.includes("/api/v1/sessions/never-uploaded")]).toEqual([[["DELETE", "/api/v1/sessions/o1"]], true]),
		],
		[
			"its parent went with it in a link cycle",
			"a1",
			"Delete 2 sessions",
			[
				emptySession("a1", { parentSessionId: "b1", title: "Cycle A", childCount: 1 }),
				emptySession("b1", { parentSessionId: "a1", title: "Cycle B", childCount: 1 }),
			],
			() => expect(screen.queryByRole("heading", { name: "Cycle B", level: 1 })).toBeNull(),
		],
	])("goes to the session list when %s", async (_label, id, confirmLabel, extra, check) => {
		const server = createFakeServer({ sessions: [...family(), ...extra] });
		renderApp(`/s/${id}`, server.fetch);
		fireEvent.click(await within(await openDeleteSessionDialog()).findByRole("button", { name: confirmLabel }));
		await onSessionList(server);
		check(server);
	});
	it("keeps the dialog open, Cancel disabled, while the deletion runs", async () => {
		const holding = holdingDeletes(createFakeServer({ sessions: family() }).fetch);
		renderApp("/s/c1", holding.fetch);
		const dialog = await openDeleteSessionDialog();
		fireEvent.click(await within(dialog).findByRole("button", { name: "Delete 2 sessions" }));
		await assertLockedWhileDeleting(dialog, document.querySelector('[data-slot="dialog-overlay"]')!, holding.release, "Delete 2 sessions");
		expect([Boolean(await findFixH1()), qDialog()]).toEqual([true, null]);
	});
	it("still cancels on the backdrop while it only counts", async () => {
		const server = createFakeServer({ sessions: family() });
		renderApp("/s/c1", server.fetch);
		await openDeleteSessionDialog();
		fireEvent.click(document.querySelector('[data-slot="dialog-overlay"]')!);
		expect([qDialog(), server.mutations]).toEqual([null, []]);
	});
});

describe("public pages", () => {
	it("offer no hiding or deletion, even for a session marked hidden", async () => {
		const source = createFakeServer({ sessions: family(0, "t1") });
		renderApp("/public/s/t1", (input, init) => source.fetch(String(input).replace(/^\/api\/public\//, "/api/v1/"), init));
		expect([
			Boolean(await findFixH1(firstRender)),
			screen.queryByRole("button", { name: "Session actions" }),
			screen.queryByRole("button", { name: /Hide from public|Show in public|Delete/ }),
			document.querySelector("[data-hidden-badge]"),
			screen.queryByText("Hidden from public"),
		]).toEqual([true, null, null, null, null]);
	});
});

describe("deleting a project", () => {
	function settingsServer() {
		const widgetsKey = "repo:https://github.com/org/my-widgets";
		const pikaKey = "repo:https://github.com/org/pika";
		const source = createFakeServer({
			sessions: [
				...family().map((s) => ({ ...s, detail: { ...s.detail, projectKey: pikaKey } })),
				{ ...session(), detail: summary("p2", { project: "my widgets", projectKey: widgetsKey }) },
			],
		});
		let settings: PublishingSettings = {
			projects: [
				{ project: "my widgets", projectKey: widgetsKey, sessionCount: 1, hiddenCount: 0, published: true },
				{ project: "pika", projectKey: pikaKey, sessionCount: 3, hiddenCount: 2, published: false },
			],
		};
		const fetchFn: typeof fetch = async (input, init) => {
			if (String(input) === "/api/v1/settings/publishing") return jsonResponse(settings);
			const res = await source.fetch(input, init);
			if (init?.method === "DELETE" && res.ok) settings = { projects: settings.projects.filter((p) => p.project !== "my widgets") };
			return res;
		};
		return { fetch: fetchFn, source, widgetsKey };
	}
	const openProjectDialog = async (name: string, fetchImpl: typeof fetch) => {
		renderApp("/settings/publishing", fetchImpl);
		fireEvent.click(await screen.findByRole("button", { name: `Delete project ${name}` }, firstRender));
		return screen.findByRole("dialog");
	};
	it("asks for the project's name and states what goes", async () => {
		const server = settingsServer();
		const dialog = await openProjectDialog("my widgets", server.fetch);
		expect([
			document.querySelector('[data-publishing-project="pika"] [data-hidden-count]')?.textContent,
			dialog.getAttribute("data-dialog"),
		]).toEqual(["2 hidden", "delete-project"]);
		await waitFor(() =>
			expect(dialog.textContent).toMatch(
				/This deletes 1 session, .* and 0 Herder runs, and makes the project private\. It cannot be undone\./,
			),
		);
		const confirm = within(dialog).getByRole("button", { name: "Delete project" }) as HTMLButtonElement;
		const input = within(dialog).getByLabelText(/to confirm/);
		expect(confirm.disabled).toBe(true);
		await waitFor(() => expect(document.activeElement).toBe(input));
		fireEvent.change(input, { target: { value: "my widget" } });
		expect(confirm.disabled).toBe(true);
		fireEvent.change(input, { target: { value: "my widgets" } });
		expect(confirm.disabled).toBe(false);
		fireEvent.click(confirm);
		expect([
			Boolean(await screen.findByText("Deleted my widgets: 1 session and 0 Herder runs.")),
			qDialog(),
			mutPairs(server.source),
		]).toEqual([true, null, [["DELETE", "/api/v1/projects"]]]);
		expect(server.source.calls).toContain(`/api/v1/projects?projectKey=${encodeURIComponent(server.widgetsKey)}`);
		await waitFor(() => expect(document.querySelector('[data-publishing-project="my widgets"]')).toBeNull());
	});
	it("ignores Cancel, Escape, and the backdrop while the deletion runs", async () => {
		const holding = holdingDeletes(settingsServer().fetch);
		const dialog = await openProjectDialog("my widgets", holding.fetch);
		await waitFor(() => expect(dialog.textContent).toMatch(/This deletes 1 session/));
		fireEvent.change(within(dialog).getByLabelText(/to confirm/), { target: { value: "my widgets" } });
		fireEvent.click(within(dialog).getByRole("button", { name: "Delete project" }));
		await assertLockedWhileDeleting(dialog, dialog.parentElement!, holding.release);
		expect([Boolean(await screen.findByText("Deleted my widgets: 1 session and 0 Herder runs.")), qDialog()]).toEqual([true, null]);
	});
	it("closes on Escape without deleting", async () => {
		const server = settingsServer();
		const dialog = await openProjectDialog("pika", server.fetch);
		fireEvent.keyDown(dialog, { key: "Escape" });
		expect([qDialog(), server.source.mutations]).toEqual([null, []]);
	});
});
