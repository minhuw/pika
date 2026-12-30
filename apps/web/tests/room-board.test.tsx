import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RELAY_POLL_MS } from "../src/lib/relay";
import type { RelayRoomMember, SwarmBoard, SwarmCard } from "../src/lib/types";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";

afterEach(() => vi.useRealTimers());

const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel)!;
const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const member = (sessionId: string, name: string): RelayRoomMember => ({
	sessionId,
	device: "studio",
	deviceName: "Studio Mac",
	name,
	project: "pika",
	state: "offline",
	online: false,
	joinedAt: ago(60),
});
const card = (id: string, status: SwarmCard["status"], extra: Partial<SwarmCard> = {}): SwarmCard => ({
	id,
	title: `Task ${id}`,
	status,
	createdBy: "coordinator",
	updatedBy: "coordinator",
	createdAt: ago(30),
	updatedAt: ago(5),
	...extra,
});
const board = (sessionId: string, name: string, cards: SwarmCard[]): SwarmBoard => ({
	sessionId,
	device: "studio",
	deviceName: "Studio Mac",
	name,
	project: "pika",
	updatedAt: ago(2),
	receivedAt: ago(2),
	cards,
});
const server = (boards: SwarmBoard[]) =>
	createFakeServer({
		relayRooms: [
			{
				room: {
					name: "swarm",
					createdAt: ago(60),
					updatedAt: ago(60),
					messageCount: 0,
					members: [member("coord-1", "Coordinator"), member("coord-2", "Second"), member("plain", "Plain")],
				},
				messages: [],
			},
		],
		swarmBoards: boards,
	});
const column = (root: HTMLElement, key: string) => $(`[data-board-column="${key}"]`, root);
const titles = (root: HTMLElement) => [...root.querySelectorAll("[data-board-card] p:first-child")].map((n) => n.textContent);
const expectContains = (text: string | null | undefined, parts: string[]) => {
	for (const p of parts) expect(text).toContain(p);
};

async function openBoard(fetch: typeof globalThis.fetch): Promise<HTMLElement> {
	renderApp("/chatrooms/swarm", fetch);
	const header = await waitFor(() => {
		const node = document.querySelector<HTMLElement>("[data-imessage-header]");
		expect(node?.querySelector("[data-imessage-active-title]")?.textContent).toBe("#swarm");
		return node!;
	}, firstRender);
	const boardBtn = within(within(header).getByRole("group", { name: "Room view" })).getByRole("button", { name: "Board" });
	fireEvent.click(boardBtn);
	expect(boardBtn.getAttribute("aria-pressed")).toBe("true");
	return waitFor(() => $("[data-room-board]"));
}

describe("room board", () => {
	it("shows one board per coordinator with cards in todo, doing, blocked, and done columns", async () => {
		const fake = server([
			board("coord-1", "Coordinator", [
				card("a", "todo"),
				card("b", "doing", { agent: "worker", workerId: "agent-7", note: "Halfway through the parser" }),
				card("c", "blocked", { note: "Needs the API key" }),
				card("d", "done"),
				card("e", "failed"),
				card("f", "dropped"),
			]),
			board("coord-2", "Second", [card("g", "todo")]),
		]);
		const root = await openBoard(fake.fetch);
		await waitFor(() => expect(root.querySelectorAll("[data-board]").length).toBe(2));
		expect([
			fake.calls.includes("/api/v1/relay/rooms/swarm/boards"),
			document.querySelector("[data-imessage-stream]"),
			document.querySelector("[data-imessage-input]"),
		]).toEqual([true, null, null]);

		const first = $('[data-board="coord-1"]', root);
		expect(within(first).getByRole("heading", { name: "Coordinator" })).toBeTruthy();
		expectContains(first.textContent, ["pika · Studio Mac", "Updated 2 minutes ago"]);
		expect(["todo", "doing", "blocked", "done"].map((k) => titles(column(first, k)))).toEqual([
			["Task a"],
			["Task b"],
			["Task c"],
			["Task d", "Task e", "Task f"],
		]);
		expect(column(first, "done").textContent).toMatch(/^Done3/);
		expectContains($('[data-board-card="b"]', first).textContent, ["Halfway through the parser", "worker", "5 minutes ago"]);
		expect([
			$('[data-board-card="e"]', first).textContent?.includes("Failed"),
			$('[data-board-card="f"]', first).textContent?.includes("Dropped"),
			/Failed|Dropped/.test($('[data-board-card="d"]', first).textContent ?? ""),
		]).toEqual([true, true, false]);
		expect(column($('[data-board="coord-2"]', root), "doing").textContent).toContain("None");
	});

	it("polls the boards like the room history", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const fake = server([board("coord-1", "Coordinator", [card("a", "todo")])]);
		const root = await openBoard(fake.fetch);
		await waitFor(() => expect(titles(column(root, "todo"))).toEqual(["Task a"]));
		fake.state.swarmBoards[0] = board("coord-1", "Coordinator", [card("a", "doing")]);
		await act(() => vi.advanceTimersByTimeAsync(RELAY_POLL_MS));
		await waitFor(() => expect(titles(column(root, "doing"))).toEqual(["Task a"]));
		expect(titles(column(root, "todo"))).toEqual([]);
	});

	it("says in one line when no member has a board, and returns to messages", async () => {
		const root = await openBoard(server([]).fetch);
		expect(await within(root).findByText("No member of this room has a swarm board.")).toBeTruthy();
		fireEvent.click(within($("[data-imessage-header]")).getByRole("button", { name: "Messages" }));
		await waitFor(() => expect(document.querySelector("[data-room-board]")).toBeNull());
		expect([
			Boolean(document.querySelector("[data-imessage-input]")),
			screen.queryByText("No member of this room has a swarm board."),
		]).toEqual([true, null]);
	});
});
