import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiContext, PikaApi } from "../src/lib/api";
import { type BotRecord, type BotRunRecord, botRunSummary } from "../src/nodes/contract";
import { BotOverviewTab } from "../src/nodes/workspace/bots/BotOverviewTab";
import { loadRecordedSessions } from "../src/nodes/workspace/bots/recordedSessions";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";
import { session } from "./support/trajectory";
import { jsonResponse } from "./support/workspace";

const HOUR = 3_600_000;
const old = Date.now() - 5 * HOUR;
const run = (id: string, over: Partial<BotRunRecord> = {}): BotRunRecord => ({
	id,
	botId: "b1",
	hostNodeId: "n1",
	triggerKind: "cron",
	permissionMode: "propose-only",
	status: "succeeded",
	summary: "fine",
	sessionId: `sess_${id}`,
	startedAt: old,
	finishedAt: old + 1_000,
	...over,
});
const bot: BotRecord = {
	id: "b1",
	slug: "b",
	name: "B",
	hostNodeId: "n1",
	hostGeneration: 1,
	permissionMode: "propose-only",
	enabled: true,
	revision: 1,
	createdAt: 1,
	updatedAt: 1,
};

/** The server's list of sessions, in pages. */
function sessionsServer(ids: string[], pageSize = 1_000) {
	const state = { ids, calls: [] as URL[] };
	const fetchFn = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input), "https://pika.example");
		state.calls.push(url);
		const start = Number(url.searchParams.get("cursor") ?? 0);
		const items = state.ids.slice(start, start + pageSize).map((id) => ({ id }));
		return jsonResponse({ items, ...(start + pageSize < state.ids.length ? { nextCursor: String(start + pageSize) } : {}) });
	}) as typeof fetch;
	return { state, api: new PikaApi("/u/7", fetchFn) };
}
const show = (api: PikaApi, runs: BotRunRecord[]) =>
	render(
		<ApiContext.Provider value={api}>
			<MemoryRouter basename="/u/7" initialEntries={["/u/7/workspace"]}>
				<BotOverviewTab bot={bot} nodes={[]} runs={runs} needs={[]} hostCanRpc onResolveNeed={async () => {}} />
			</MemoryRouter>
		</ApiContext.Provider>,
	);
const row = (id: string) => document.querySelector(`[data-bot-run-row='${id}']`)!;
const links = (id: string) => [...row(id).querySelectorAll("a")].map((a) => `${a.textContent} ${a.getAttribute("href")}`);

beforeEach(() => vi.useRealTimers());
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe("Open session in the bot's overview", () => {
	it("leads to the session under the tenant's address, and is missing where the server has none", async () => {
		const { state, api } = sessionsServer(["other", "sess_a", "sess_cut"]);
		show(api, [run("a"), run("deleted"), run("none", { sessionId: null }), run("cut", { summary: botRunSummary("word ".repeat(9_000)) })]);
		await waitFor(() => expect(links("a")).toEqual(["Open session /u/7/s/sess_a"]));
		expect([links("deleted"), links("none")]).toEqual([[], []]);
		expect(row("cut").textContent).toContain("Cut here, the answer is longer. Open session");
		expect(links("cut")).toEqual(["Open session /u/7/s/sess_cut", "Open session /u/7/s/sess_cut"]);
		expect(row("a").textContent).not.toContain("Cut here");
		// One request for all rows, for the time of the runs and their machine.
		expect(state.calls).toHaveLength(1);
		expect(Object.fromEntries(state.calls[0]!.searchParams)).toEqual({ from: new Date(old).toISOString(), device: "n1", limit: "200" });
	});

	it("says that an answer is cut also without a session, and for the summary of an older node", async () => {
		const { state, api } = sessionsServer([]);
		show(api, [run("cut", { summary: "x".repeat(16 * 1024) })]);
		await waitFor(() => expect(state.calls).toHaveLength(1));
		expect(row("cut").querySelector("[data-bot-run-cut]")!.textContent!.trim()).toBe("Cut here, the answer is longer.");
		expect(links("cut")).toEqual([]);
	});

	it("shows the link once a new run's session arrives, takes it away when it was deleted, and does not ask for ever", async () => {
		vi.useFakeTimers();
		const now = Date.now();
		const { state, api } = sessionsServer([]);
		show(api, [run("new", { startedAt: now - 1_000, finishedAt: now })]);
		await act(() => vi.advanceTimersByTimeAsync(100));
		expect(links("new")).toEqual([]);
		state.ids = ["sess_new"];
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		expect(links("new")).toHaveLength(1);
		const calls = state.calls.length;
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(state.calls).toHaveLength(calls);
		state.ids = [];
		await act(async () => {
			window.dispatchEvent(new Event("focus"));
			await vi.advanceTimersByTimeAsync(100);
		});
		expect(links("new")).toEqual([]);
		await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
		expect(state.calls.length - calls).toBeLessThanOrEqual(26);
	});

	it("reads on only as far as it must, and stops at five pages", async () => {
		const many = Array.from({ length: 50 }, (_, i) => `s${i}`);
		const near = sessionsServer(["x", "sess_a", ...many], 1);
		expect([...(await loadRecordedSessions(near.api, [run("a")]))]).toEqual(["sess_a"]);
		expect(near.state.calls).toHaveLength(2);
		const far = sessionsServer([...many, "sess_a"], 1);
		expect((await loadRecordedSessions(far.api, [run("a")])).size).toBe(0);
		expect(far.state.calls).toHaveLength(5);
		const idle = sessionsServer(["sess_a"]);
		await loadRecordedSessions(idle.api, [run("a", { sessionId: undefined })]);
		expect(idle.state.calls).toHaveLength(0);
	});
});

describe("a guest who follows the link from a room", () => {
	it("is asked to sign in for a private session, and sees nothing of it", async () => {
		// The owner's server has the session; the public one answers 404 for it, as for one that is missing.
		const owner = createFakeServer({ sessions: [session()], password: "hunter2", authenticated: false });
		const gallery = createFakeServer({ sessions: [] });
		const answers: string[] = [];
		const fetchFn: typeof fetch = async (input, init) => {
			const url = String(input);
			const response = await (url.startsWith("/api/public/")
				? gallery.fetch(url.replace("/api/public/", "/api/v1/"), init)
				: owner.fetch(url, init));
			if (url.includes("sessions/t1")) answers.push(`${url.split("?")[0]} ${response.status}`);
			return response;
		};
		renderApp("/s/t1", fetchFn);
		expect(await screen.findByRole("heading", { name: "Sign in to pika" }, firstRender)).toBeTruthy();
		expect(screen.queryByText(/Fix the flaky test/)).toBeNull();
		expect(answers).toEqual(["/api/public/sessions/t1 404"]);
	});
});
