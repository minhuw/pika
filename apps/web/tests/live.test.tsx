import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChildSession, Entry } from "../src/lib/types";
import { applySessionUpdates, isLive, LIVE_POLL_MS, TRACE_REFRESH_MS } from "../src/session/live";
import { assistantMessage, entry, header, summary, toolCall, turn, userMessage } from "./support/fixtures";
import { firstRender, mockLayout, renderApp } from "./support/render";
import { createFakeServer, type FakeSession } from "./support/server";
import { entryCalls } from "./support/trajectory";

function liveSession(lastAt: string): FakeSession {
	const entries = [
		entry(0, header("live")), entry(1, userMessage("First prompt")), entry(2, assistantMessage([{ type: "text", text: "First answer" }])),
		entry(3, userMessage("Second prompt")), entry(4, assistantMessage([{ type: "text", text: "Working on it" }])),
	];
	return {
		detail: summary("live", { title: "Live session", lastAt, entryCount: 5 }), entries,
		turns: [
			turn(0, 1, 2, { userText: "First prompt", finalText: "First answer", modelCalls: 1, toolCalls: 0 }),
			turn(1, 3, 4, { userText: "Second prompt", finalText: "Working on it", modelCalls: 1, toolCalls: 0 }),
		],
	};
}

function grow(fixture: FakeSession) {
	fixture.entries.push(entry(5, assistantMessage([{ type: "text", text: "Finished the second prompt" }], 9000)));
	fixture.turns[1] = { ...fixture.turns[1], endSeq: 5, modelCalls: 2, finalText: "Finished the second prompt" };
	fixture.detail = { ...fixture.detail, entryCount: 6, lastAt: new Date().toISOString() };
}

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const callsWith = (calls: string[], part: string) => calls.filter((c) => c.includes(part));
const waitWorking = () => screen.findByText("Working on it", { selector: "[data-final-answer] p" }, firstRender);
const findEntryP = (text: string) => screen.findByText(text, { selector: "[data-entry-seq] p" });
const waitUpdate = (calls: string[], since: number, id = "live") => waitFor(() => expect(calls).toContain(`/api/v1/sessions/${id}/updates?since=${since}`));
function openLive({ ageMs = 10_000, updates = true } = {}) {
	const fixture = liveSession(new Date(Date.now() - ageMs).toISOString());
	const server = createFakeServer({ sessions: [fixture], updates });
	renderApp("/s/live?view=transcript", server.fetch);
	return { fixture, server };
}
async function expandBothTurns() {
	for (const strip of await screen.findAllByRole("button", { name: /1 model call/ }, firstRender)) fireEvent.click(strip);
	await findEntryP("Working on it");
}

let restore: () => void;
beforeEach(() => { restore = mockLayout({ viewport: 20_000, rowHeight: 80 }); vi.useFakeTimers({ shouldAdvanceTime: true }); });
afterEach(() => { vi.useRealTimers(); restore(); });

describe("live updates", () => {
	it("polls updates and refreshes only the affected turn", async () => {
		const { fixture, server } = openLive();
		expect(await screen.findByText("live", {}, firstRender)).toBeTruthy();
		await expandBothTurns();
		expect(entryCalls(server.calls)).toEqual(["/api/v1/sessions/live/entries?from=1&to=2&limit=200", "/api/v1/sessions/live/entries?from=3&to=4&limit=200"]);
		grow(fixture);
		await tick(LIVE_POLL_MS);
		await waitUpdate(server.calls, 4);
		expect(await findEntryP("Finished the second prompt")).toBeTruthy();
		expect(screen.getByText("Finished the second prompt", { selector: "[data-final-answer] p" })).toBeTruthy();
		expect(entryCalls(server.calls)).toEqual([
			"/api/v1/sessions/live/entries?from=1&to=2&limit=200", "/api/v1/sessions/live/entries?from=3&to=4&limit=200", "/api/v1/sessions/live/entries?from=3&to=5&limit=200",
		]);
		expect(callsWith(server.calls, "/turns")).toHaveLength(1);
		await tick(LIVE_POLL_MS);
		await waitUpdate(server.calls, 5);
	});
	it("shows a refetched turn even when it lands in the same millisecond as the page it replaces", async () => {
		const { fixture, server } = openLive();
		await expandBothTurns();
		grow(fixture);
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + LIVE_POLL_MS);
		await tick(LIVE_POLL_MS);
		await waitFor(() => expect(entryCalls(server.calls)).toContain("/api/v1/sessions/live/entries?from=3&to=5&limit=200"));
		expect(await findEntryP("Finished the second prompt")).toBeTruthy();
	});
	it("stops polling when the server has no updates route", async () => {
		const { fixture, server } = openLive({ updates: false });
		await waitWorking();
		grow(fixture);
		await tick(LIVE_POLL_MS * 3);
		expect(callsWith(server.calls, "/updates")).toEqual(["/api/v1/sessions/live/updates?since=4"]);
		expect([callsWith(server.calls, "/turns").length, server.calls.filter((c) => c === "/api/v1/sessions/live").length, callsWith(server.calls, "/trace").length]).toEqual([1, 1, 1]);
	});
	it("refetches the turns list when the update is truncated", async () => {
		const { fixture, server } = openLive();
		await waitWorking();
		expect(server.calls).toContain("/api/v1/sessions/live/turns?limit=100");
		for (let i = 2; i < 62; i++) {
			const seq = 1 + i * 2;
			fixture.entries.push(entry(seq, userMessage(`Prompt ${i}`)), entry(seq + 1, assistantMessage([{ type: "text", text: `Answer ${i}` }])));
			fixture.turns.push(turn(i, seq, seq + 1, { userText: `Prompt ${i}`, finalText: `Answer ${i}`, modelCalls: 1, toolCalls: 0 }));
		}
		fixture.detail = { ...fixture.detail, entryCount: fixture.entries.length, lastAt: new Date().toISOString() };
		await tick(LIVE_POLL_MS);
		await waitFor(() => expect(callsWith(server.calls, "/turns")).toHaveLength(2));
		await waitFor(() => expect([...document.querySelectorAll("[data-turn]")].map((n) => Number(n.getAttribute("data-turn")))).toEqual(Array.from({ length: 62 }, (_, i) => i)));
		await tick(LIVE_POLL_MS);
		await waitUpdate(server.calls, fixture.entries.length - 1);
	});
	it("refetches the session detail when its child count changes", async () => {
		const { fixture, server } = openLive();
		await waitWorking();
		expect(document.querySelector("[data-subagents]")).toBeNull();
		grow(fixture);
		fixture.detail = { ...fixture.detail, childCount: 1, children: [summary("child", { title: "Scout the repo", parentSessionId: "live", lastAt: new Date().toISOString() })] };
		await tick(LIVE_POLL_MS);
		await waitFor(() => expect(server.calls.filter((c) => c === "/api/v1/sessions/live")).toHaveLength(2));
		await waitFor(() => expect(document.querySelector("[data-subagents] a")?.getAttribute("href")).toBe("/s/child"));
	});
	it("does not poll sessions idle for more than two minutes", async () => {
		const { server } = openLive({ ageMs: 5 * 60_000 });
		await waitWorking();
		await tick(LIVE_POLL_MS * 2);
		expect(callsWith(server.calls, "/updates")).toHaveLength(0);
		expect(screen.queryByText("live")).toBeNull();
		expect([isLive(new Date(Date.now() - 119_000).toISOString()), isLive(new Date(Date.now() - 121_000).toISOString())]).toEqual([true, false]);
	});
});

describe("live traces", () => {
	it("invalidates only the updated session's own trace", () => {
		const queryClient = new QueryClient();
		for (const id of ["a", "b", "a-child"]) queryClient.setQueryData(["trace", id], { sessionId: id, turns: [], records: [], children: [] });
		applySessionUpdates(queryClient, "a", { lastSeq: 5 });
		expect(["a", "b", "a-child"].map((id) => queryClient.getQueryState(["trace", id])?.isInvalidated)).toEqual([true, false, false]);
	});
	it("refetches the session's trace at most every 10 s, and an expanded subagent's only when it changed", async () => {
		const now = Date.now();
		const at = (ms: number) => new Date(now - 60_000 + ms).toISOString();
		const kid = (id: string, callId: string): ChildSession => ({
			...summary(id, { parentSessionId: "p", entryCount: 3, startedAt: at(2000), lastAt: at(5000), title: `Child ${id}` }),
			parentToolCallId: callId, link: { kind: "subagent", parentSessionId: "p", parentToolCallId: callId, agentType: "worker", description: `Do ${id}` },
		});
		const entries: Entry[] = [
			entry(0, header("p")), entry(1, userMessage("Split it", now - 60_000)),
			entry(2, assistantMessage([toolCall("call_1", "Agent", { subagent_type: "worker", description: "Do c1" }), toolCall("call_2", "Agent", { subagent_type: "worker", description: "Do c2" })], now - 59_000)),
		];
		const parent: FakeSession = {
			detail: summary("p", { title: "Delegating", entryCount: 3, lastAt: at(5000), childCount: 2, children: [kid("c1", "call_1"), kid("c2", "call_2")] }),
			entries, turns: [turn(0, 1, 2, { userText: "Split it", at: at(0), durationMs: 1000, modelCalls: 1, toolCalls: 2 })],
		};
		const child = (id: string): FakeSession => ({
			detail: summary(id, { entryCount: 3, parentSessionId: "p" }),
			entries: [entry(0, header(id)), entry(1, userMessage(`Do ${id}`, now - 58_000)), entry(2, assistantMessage([{ type: "text", text: `${id} working` }], now - 57_000))],
			turns: [turn(0, 1, 2, { userText: `Do ${id}`, at: at(2000), durationMs: 1000 })],
		});
		const server = createFakeServer({ sessions: [parent, child("c1"), child("c2")] });
		const traces = (id: string) => server.calls.filter((c) => c === `/api/v1/sessions/${id}/trace`).length;
		renderApp("/s/p", server.fetch);
		await waitFor(() => expect(document.querySelectorAll("[data-ledger-row][data-kind='agent']")).toHaveLength(2), firstRender);
		for (const agent of document.querySelectorAll<HTMLElement>("[data-ledger-row][data-kind='agent']")) fireEvent.click(within(agent).getByRole("button", { name: "Expand subagent" }));
		await waitFor(() => expect([traces("c1"), traces("c2")]).toEqual([1, 1]));
		const nudge = (seq: number) => {
			parent.entries.push(entry(seq, userMessage(`Nudge ${seq}`)));
			parent.turns.push(turn(parent.turns.length, seq, seq, { userText: `Nudge ${seq}` }));
			parent.detail = { ...parent.detail, entryCount: parent.entries.length, lastAt: new Date().toISOString() };
		};
		nudge(3);
		parent.detail = { ...parent.detail, children: [{ ...parent.detail.children[0], entryCount: 5, lastAt: new Date().toISOString() }, parent.detail.children[1]] };
		await tick(LIVE_POLL_MS);
		await waitUpdate(server.calls, 2, "p");
		expect(traces("p")).toBe(1);
		for (let waited = 0; traces("p") < 2 && waited <= TRACE_REFRESH_MS; waited += 500) await tick(500);
		await waitFor(() => expect([traces("p"), traces("c1"), traces("c2")]).toEqual([2, 2, 1]));
		const refreshed = Date.now();
		nudge(4);
		await tick(LIVE_POLL_MS * 2);
		await waitUpdate(server.calls, 3, "p");
		nudge(5);
		await tick(LIVE_POLL_MS);
		expect(Date.now() - refreshed).toBeLessThan(TRACE_REFRESH_MS);
		expect(traces("p")).toBe(2);
		await tick(TRACE_REFRESH_MS);
		await waitFor(() => expect([traces("p"), traces("c1"), traces("c2")]).toEqual([3, 2, 1]));
	});
	it("refetches only the session's trace in the transcript view", async () => {
		const { fixture, server } = openLive();
		await waitWorking();
		grow(fixture);
		await tick(LIVE_POLL_MS + TRACE_REFRESH_MS);
		await waitFor(() => expect(callsWith(server.calls, "/trace")).toEqual(["/api/v1/sessions/live/trace", "/api/v1/sessions/live/trace"]));
	});
});
