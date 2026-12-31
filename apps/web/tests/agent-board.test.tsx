import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentAttachEntry, AgentCommand, AgentInfo, OrchestrationStateSnapshot } from "../src/nodes/contract";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { nodeCrypto } from "./support/fakeNode";
import { installMatchMedia } from "./support/media";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";
import { makeAgent as baseAgent, makeThread as baseThread, DEFAULT_HOME } from "./support/workspace";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => localStorage.clear());
afterEach(() => {
	cleanup();
	localStorage.clear();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const noop = () => {};
const asyncNoop = async () => {};
const ago = () => new Date(Date.now() - 60_000).toISOString();

function snapshot(overrides: Partial<OrchestrationStateSnapshot> = {}): OrchestrationStateSnapshot {
	return {
		version: 1,
		sessionId: "sess-board-1",
		updatedAt: 1_765_200_000_000,
		swarmActive: false,
		board: {
			version: 1,
			sessionId: "sess-board-1",
			updatedAt: 1_765_200_000_000,
			cards: [
				{ id: "c1", title: "Draft contract", status: "done", updatedAt: 100 },
				{ id: "c2", title: "Write parser", status: "done", updatedAt: 200 },
				{ id: "c3", title: "Ship tests", status: "done", updatedAt: 300 },
				{ id: "c4", title: "Broken attempt", status: "failed", updatedAt: 400 },
				{ id: "c5", title: "Old idea", status: "dropped", updatedAt: 500 },
				{ id: "c6", title: "Queue docs", status: "todo", updatedAt: 600 },
				{ id: "c7", title: "Polish board", status: "doing", updatedAt: 700 },
			],
		},
		workers: [],
		herderRuns: [],
		councils: [],
		...overrides,
	};
}

function soloAgent(overrides: Partial<AgentInfo> = {}) {
	return baseAgent({ agentId: "ag-board", sessionId: "sess-board-1", rootSessionId: "sess-board-1", name: "Solo Agent", ...overrides });
}

function swarmSnapshot(): OrchestrationStateSnapshot {
	return snapshot({
		swarmActive: true,
		board: {
			version: 1,
			sessionId: "sess-board-1",
			updatedAt: 1_765_200_000_000,
			cards: [
				{
					id: "c1",
					title: "Blocked work",
					status: "blocked",
					agent: "worker-1",
					workerId: "w-1",
					note: "Waiting on schema",
					updatedAt: 100,
				},
				{ id: "c2", title: "Done work", status: "done", agent: "worker-2", workerId: "w-2", updatedAt: 200 },
			],
		},
		workers: [
			{
				id: "w-1",
				kind: "swarm",
				role: "worker-1",
				description: "Blocked work",
				status: "blocked",
				cardId: "c1",
				output: "Need schema decision",
			},
			{
				id: "w-2",
				kind: "swarm",
				role: "worker-2",
				description: "Done work",
				status: "done",
				cardId: "c2",
				output: "Finished",
			},
		],
	});
}

function renderThread(opts: {
	agent?: AgentInfo;
	threadOverrides?: Parameters<typeof baseThread>[0];
	commands?: AgentCommand[];
	connected?: boolean;
	onAttach?: (id: string) => void;
	onDetach?: (id: string) => void;
}) {
	const agent = opts.agent ?? soloAgent();
	const commands = opts.commands ?? [];
	const connected = opts.connected ?? true;
	const onAttach = opts.onAttach ?? noop;
	const onDetach = opts.onDetach ?? noop;
	const build = (threadOverrides: Parameters<typeof baseThread>[0] = opts.threadOverrides) => {
		const thread = baseThread({ agentId: agent.agentId, sessionId: agent.sessionId, ...threadOverrides });
		return (
			<AgentThreadView
				node="mac"
				nodeName="mac"
				home={DEFAULT_HOME}
				agent={agent}
				thread={thread}
				connected={connected}
				onAttach={onAttach}
				onDetach={onDetach}
				onCommand={async (_id, command) => {
					commands.push(command);
				}}
				onRespond={asyncNoop}
				onStop={asyncNoop}
			/>
		);
	};
	const view = render(build());
	return { view, agent, commands, rerender: (threadOverrides: Parameters<typeof baseThread>[0]) => view.rerender(build(threadOverrides)) };
}

describe("per-agent board view", () => {
	it("shows a solo Agent's Board done/total chip and renders all four columns with failed/dropped in Done", async () => {
		const { view } = renderThread({ threadOverrides: { orchestrationState: snapshot() } });
		const chip = await waitFor(() => {
			const el = q<HTMLButtonElement>("[data-board-chip]", view.container);
			if (!el) throw new Error("Board chip not rendered");
			return el;
		});
		expect(chip.textContent).toContain("Board 3/7");
		expect(chip.dataset.boardDone).toBe("3");
		expect(chip.dataset.boardTotal).toBe("7");

		fireEvent.click(chip);
		const board = await waitFor(() => {
			const el = q("[data-agent-board]", view.container);
			if (!el) throw new Error("Board view not rendered");
			return el;
		});
		const ids = (column: string) =>
			Array.from(board.querySelectorAll<HTMLElement>(`[data-board-column="${column}"] [data-board-card]`)).map(
				(el) => el.dataset.boardCard,
			);
		expect(ids("todo")).toEqual(["c6"]);
		expect(ids("doing")).toEqual(["c7"]);
		expect(ids("blocked")).toEqual([]);
		expect(ids("done")).toEqual(expect.arrayContaining(["c1", "c2", "c3", "c4", "c5"]));
		expect(q('[data-board-card="c4"]', board)?.textContent).toContain("Failed");
		expect(q('[data-board-card="c5"]', board)?.textContent).toContain("Dropped");
		expect(q('[data-board-card="c1"]', board)?.textContent).toContain("c1");
	});

	it("shows the Goal banner with objective, state, budget, and usage at the top of the Board", async () => {
		const goalEntry = {
			type: "custom",
			id: "goal-1",
			customType: "goal-state",
			data: {
				version: 1,
				objective: "Finish the per-agent Kanban",
				state: "active",
				budget: 100_000,
				usage: 12_345,
				reason: "Waiting on review",
			},
		} as unknown as AgentAttachEntry;
		const { view } = renderThread({
			threadOverrides: { orchestrationState: snapshot(), entries: [goalEntry] },
		});
		fireEvent.click(q<HTMLButtonElement>("[data-board-chip]", view.container)!);
		const goal = await waitFor(() => {
			const el = q("[data-agent-goal]", view.container);
			if (!el) throw new Error("Goal banner not rendered");
			return el;
		});
		expect(goal.getAttribute("data-goal-state")).toBe("active");
		expect(goal.textContent).toContain("Finish the per-agent Kanban");
		expect(goal.textContent).toContain("active");
		expect(goal.textContent).toContain("12345 / 100000 tokens");
		expect(goal.textContent).toContain("Waiting on review");
	});

	it("opens and closes the Board from the composer chip while preserving the draft and transcript scroll position", async () => {
		const { view } = renderThread({ threadOverrides: { orchestrationState: snapshot() } });
		const textarea = await waitFor(() => {
			const el = q<HTMLTextAreaElement>("[data-composer-textarea]", view.container);
			if (!el) throw new Error("Composer not rendered");
			return el;
		});
		fireEvent.change(textarea, { target: { value: "Keep this draft intact" } });
		const stream = q<HTMLElement>("[data-agent-stream]", view.container)!;
		stream.scrollTop = 180;

		fireEvent.click(q<HTMLButtonElement>("[data-board-chip]", view.container)!);
		const board = await waitFor(() => q("[data-agent-board]", view.container));
		expect(board).toBeTruthy();
		expect(q("[data-board-breadcrumb]")?.textContent).toContain("Solo Agent");
		expect(q("[data-board-breadcrumb]")?.textContent).toContain("Board");
		// The transcript stays mounted (attachment owner stays alive) but is hidden and inert behind the Board.
		const surface = q("[data-agent-transcript-surface]", view.container)!;
		expect(surface.className).toContain("invisible");
		expect(surface.getAttribute("aria-hidden")).toBe("true");
		expect(stream.isConnected).toBe(true);
		expect(stream.scrollTop).toBe(180);

		fireEvent.click(q("[data-board-back]", view.container)!);
		await waitFor(() => expect(q("[data-agent-board]", view.container)).toBeNull());
		const restored = await waitFor(() => {
			const el = q<HTMLElement>("[data-agent-stream]", view.container);
			if (!el) throw new Error("Transcript not restored");
			return el;
		});
		expect(restored).toBe(stream);
		expect(q("[data-agent-transcript-surface]", view.container)?.className).not.toContain("invisible");
		expect(q<HTMLTextAreaElement>("[data-composer-textarea]", view.container)?.value).toBe("Keep this draft intact");
		expect(restored.scrollTop).toBe(180);

		// Escape also returns to the transcript.
		fireEvent.click(q<HTMLButtonElement>("[data-board-chip]", view.container)!);
		await waitFor(() => expect(q("[data-agent-board]", view.container)).toBeTruthy());
		fireEvent.keyDown(window, { key: "Escape" });
		await waitFor(() => expect(q("[data-agent-board]", view.container)).toBeNull());
	});

	it("jumps from a worker chip to the worker detail and invokes Clear done for settled cards", async () => {
		const commands: AgentCommand[] = [];
		const { view } = renderThread({
			agent: soloAgent({ sessionModes: ["swarm"] }),
			threadOverrides: { orchestrationState: swarmSnapshot() },
			commands,
		});
		const chip = await waitFor(() => q<HTMLButtonElement>("[data-board-chip]", view.container));
		expect(chip?.textContent).toContain("Board 1/2");
		fireEvent.click(chip!);
		const board = await waitFor(() => q("[data-agent-board]", view.container));
		expect(q('[data-board-card="c1"] [data-board-card-note]', board!)?.textContent).toBe("Waiting on schema");

		fireEvent.click(q<HTMLButtonElement>('[data-board-card="c1"] [data-board-worker-chip]', board!)!);
		const descendant = await waitFor(() => {
			const el = q("[data-descendant-inspector]", view.container);
			if (!el) throw new Error("Worker detail not rendered");
			return el;
		});
		expect(descendant.getAttribute("data-descendant-kind")).toBe("worker");
		expect(descendant.textContent).toContain("Blocked work");

		fireEvent.click(q<HTMLButtonElement>("[data-board-clear]", view.container)!);
		await waitFor(() => expect(commands).toContainEqual({ type: "orchestration", action: "board_clear" }));
	});

	it("Escape closes the Board from inside it, from the focused Board chip, and from the empty composer while running, without aborting the agent", async () => {
		const commands: AgentCommand[] = [];
		const { view } = renderThread({
			agent: soloAgent({ runState: "running" }),
			threadOverrides: { runState: "running", orchestrationState: snapshot() },
			commands,
		});
		const chip = await waitFor(() => {
			const el = q<HTMLButtonElement>("[data-board-chip]", view.container);
			if (!el) throw new Error("Board chip not rendered");
			return el;
		});

		// 1. From inside the Board (focus moves into AgentBoardView on open).
		chip.focus();
		expect(document.activeElement).toBe(chip);
		fireEvent.click(chip);
		const board = await waitFor(() => {
			const el = q("[data-agent-board]", view.container);
			if (!el) throw new Error("Board not rendered");
			return el;
		});
		expect(board.contains(document.activeElement)).toBe(true);
		fireEvent.keyDown(document.activeElement!, { key: "Escape" });
		await waitFor(() => expect(q("[data-agent-board]", view.container)).toBeNull());
		expect(document.activeElement).toBe(chip);
		expect(commands.some((command) => command.type === "abort")).toBe(false);

		// 2. From the focused Board chip while the Board is open.
		chip.focus();
		fireEvent.click(chip);
		await waitFor(() => expect(q("[data-agent-board]", view.container)).toBeTruthy());
		chip.focus();
		expect(document.activeElement).toBe(chip);
		fireEvent.keyDown(chip, { key: "Escape" });
		await waitFor(() => expect(q("[data-agent-board]", view.container)).toBeNull());
		expect(document.activeElement).toBe(chip);
		expect(commands.some((command) => command.type === "abort")).toBe(false);

		// 3. From the empty composer while the agent runs and the Board is open.
		chip.focus();
		fireEvent.click(chip);
		await waitFor(() => expect(q("[data-agent-board]", view.container)).toBeTruthy());
		const textarea = q<HTMLTextAreaElement>("[data-composer-textarea]", view.container)!;
		expect(textarea.value).toBe("");
		textarea.focus();
		expect(document.activeElement).toBe(textarea);
		fireEvent.keyDown(textarea, { key: "Escape" });
		await waitFor(() => expect(q("[data-agent-board]", view.container)).toBeNull());
		expect(document.activeElement).toBe(chip);
		expect(commands.some((command) => command.type === "abort")).toBe(false);
	});

	it("keeps the attachment mounted while viewing the Board, receives live card and goal updates, and preserves scroll across repeat clicks", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const onAttach = vi.fn();
		const onDetach = vi.fn();
		const goalEntry = (usage: number): AgentAttachEntry =>
			({
				type: "custom",
				id: `goal-${usage}`,
				customType: "goal-state",
				data: { version: 1, objective: "Keep shipping", state: "active", budget: 100_000, usage, reason: "" },
			}) as unknown as AgentAttachEntry;
		const { view, rerender } = renderThread({
			threadOverrides: { orchestrationState: snapshot(), entries: [goalEntry(100)] },
			onAttach,
			onDetach,
		});
		await waitFor(() => expect(onAttach).toHaveBeenCalledTimes(1));
		const chip = q<HTMLButtonElement>("[data-board-chip]", view.container)!;
		const stream = q<HTMLElement>("[data-agent-stream]", view.container)!;
		stream.scrollTop = 180;

		fireEvent.click(chip);
		await waitFor(() => expect(q("[data-agent-board]", view.container)).toBeTruthy());
		expect(onDetach).not.toHaveBeenCalled();
		expect(q("[data-agent-goal]", view.container)?.textContent).toContain("100 / 100000 tokens");

		// Staying on the Board past the 15s detach grace period keeps the attachment alive.
		await act(async () => {
			await vi.advanceTimersByTimeAsync(20_000);
		});
		expect(onDetach).not.toHaveBeenCalled();
		expect(q("[data-agent-stream]", view.container)).toBe(stream);

		// Live board card and goal updates keep streaming into the open Board.
		const base = snapshot();
		const updated = snapshot({
			board: {
				...base.board,
				cards: [...base.board.cards, { id: "c8", title: "Live card", status: "doing", updatedAt: 800 }],
			},
		});
		rerender({ orchestrationState: updated, entries: [goalEntry(250)] });
		await waitFor(() => expect(q('[data-board-card="c8"]', view.container)).toBeTruthy());
		expect(q("[data-agent-goal]", view.container)?.textContent).toContain("250 / 100000 tokens");

		// Repeat-clicking Board while open never overwrites the saved scroll snapshot with 0.
		stream.scrollTop = 0;
		fireEvent.click(chip);
		fireEvent.click(chip);
		fireEvent.click(q("[data-board-back]", view.container)!);
		await waitFor(() => expect(q("[data-agent-board]", view.container)).toBeNull());
		expect(stream.scrollTop).toBe(180);
	});

	it("disables Clear done when the Agent is Bot-controlled", async () => {
		const commands: AgentCommand[] = [];
		const botAgent = soloAgent({
			controller: { actor: "actor:bot:bot-1", actorKind: "bot", botId: "bot-1", controllerGeneration: 2, execFloor: "full" },
		});
		const { view } = renderThread({
			agent: botAgent,
			threadOverrides: { orchestrationState: swarmSnapshot() },
			commands,
		});
		fireEvent.click(q<HTMLButtonElement>("[data-board-chip]", view.container)!);
		const clear = await waitFor(() => {
			const el = q<HTMLButtonElement>("[data-board-clear]", view.container);
			if (!el) throw new Error("Clear done not rendered");
			return el;
		});
		expect(clear.disabled).toBe(true);
		fireEvent.click(clear);
		await Promise.resolve();
		expect(commands.some((command) => command.type === "orchestration" && command.action === "board_clear")).toBe(false);
	});

	it("collapses to one grouped vertical list on narrow panes", async () => {
		const restore = installMatchMedia((query) => query.includes("max-width: 639px"));
		try {
			const { view } = renderThread({ threadOverrides: { orchestrationState: snapshot() } });
			fireEvent.click(q<HTMLButtonElement>("[data-board-chip]", view.container)!);
			const board = await waitFor(() => q("[data-agent-board]", view.container));
			expect(board?.getAttribute("data-board-layout")).toBe("list");
			const columns = q("[data-board-columns]", board!);
			expect(columns?.className).toContain("flex-col");
			expect(columns?.className).not.toContain("grid-cols-4");
			expect(Array.from(board!.querySelectorAll<HTMLElement>("[data-board-column]")).map((el) => el.dataset.boardColumn)).toEqual([
				"todo",
				"doing",
				"blocked",
				"done",
			]);
		} finally {
			restore();
		}
	});

	it("removes the redundant Board tab and view from Chatrooms while keeping room messages", async () => {
		const server = createFakeServer({
			relayRooms: [
				{
					room: { name: "ops", createdAt: ago(), updatedAt: ago(), messageCount: 1, members: [] },
					messages: [
						{
							id: "m1",
							seq: 1,
							room: "ops",
							from: { kind: "web" },
							text: "Room message stays visible",
							mentions: [],
							notified: [],
							urgent: false,
							hops: 1,
							at: ago(),
						},
					],
				},
			],
		});
		renderApp("/chatrooms/ops", server.fetch);
		const header = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-imessage-header]");
			expect(el?.querySelector("[data-imessage-active-title]")?.textContent).toBe("#ops");
			return el!;
		}, firstRender);
		expect(within(header).queryByRole("group", { name: "Room view" })).toBeNull();
		expect(within(header).queryByRole("button", { name: "Board" })).toBeNull();
		expect(document.querySelector("[data-room-board]")).toBeNull();
		expect(await waitFor(() => document.querySelector("[data-imessage-bubble]")?.textContent)).toContain("Room message stays visible");
		expect(server.calls.includes("/api/v1/relay/rooms/ops/boards")).toBe(false);
	});
});
