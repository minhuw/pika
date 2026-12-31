// @vitest-environment jsdom
/** The read positions of finished turns beside the notice of a restart: alerts, rows, and the talk with the server. */
import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentRead, ApiError, type PikaApi } from "../src/lib/api";
import { AgentReads, useAgentReads } from "../src/nodes/agentReads";
import { type PaneAlert, PaneAlerts } from "../src/nodes/alerts";
import { ActivityRail } from "../src/nodes/chrome/ActivityRail";
import type { NodesSnapshot } from "../src/nodes/client";
import type { AgentInfo, BotRecord } from "../src/nodes/contract";
import { BotsSidebar } from "../src/nodes/workspace/BotsView";
import { agentInboxKey, agentRawSection } from "../src/nodes/workspace/inbox";
import { usePaneAlerts } from "../src/pages/workspace/useNodeWorkspaceHooks";
import { gitCheckout, rail } from "./support/checkouts";
import { DEFAULT_REPO, makeAgent, makeNodeView } from "./support/workspace";
import { RailHarness } from "./support/workspaceMount";

const REASON = "The model provider refused the request: the key is not valid.";
const REPO = gitCheckout("a", DEFAULT_REPO);
const agent = (over: Partial<AgentInfo> = {}, id = "a1") =>
	makeAgent(id, { name: id, runState: "idle", completedTurn: 0, checkoutId: REPO.id, worktreePath: DEFAULT_REPO, createdAt: 1, ...over });
const cut = (over: Partial<AgentInfo> = {}, id = "a1") =>
	agent(
		{ runState: "interrupted", interruptedByRestart: { at: 100, doing: "Running bash", restart: { id: "r1", agents: 1 } }, ...over },
		id,
	);
const view = (...agents: AgentInfo[]) => makeNodeView("n1", agents, { name: "studio" });
const snapshot = (...agents: AgentInfo[]) => ({ status: "open", nodes: [view(...agents)] }) as unknown as NodesSnapshot;
const key = agentInboxKey("n1", "a1");

/** A server that keeps the furthest position, and refuses what `refuse` says. */
const makeServer = () => {
	const through = new Map<string, number>();
	const server = {
		through,
		refuse: (_batch: { uid: string; reads: AgentRead[] }): Error | undefined => undefined,
		sync: vi.fn(async (batch: { uid: string; after: number; reads: AgentRead[] }) => {
			const refused = server.refuse(batch);
			if (refused) throw refused;
			for (const read of batch.reads) through.set(read.agent, Math.max(through.get(read.agent) ?? 0, read.through));
			return { items: [...through].map(([id, value], i) => ({ node: "n1", agent: id, through: value, revision: i + 1 })), more: false };
		}),
		api: undefined as unknown as PikaApi,
	};
	server.api = { origin: "", base: "/", syncAgentReads: server.sync } as unknown as PikaApi;
	return server;
};
const refusal = (status: number) => new ApiError(status, `HTTP ${status}`);
const flush = async (ms = 0) =>
	act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});

beforeEach(() => {
	localStorage.clear();
	vi.useFakeTimers();
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

/** A window behind others: its reads and its alerts. */
const openWindow = (
	server: ReturnType<typeof makeServer>,
	first: NodesSnapshot,
	features = ["agent_reads"],
	bots: Parameters<typeof useAgentReads>[3] = [],
) => {
	const shown: { title: string; body?: string; closed: boolean }[] = [];
	class FakeNotification {
		static permission = "granted";
		closed = false;
		body?: string;
		constructor(
			readonly title: string,
			options?: NotificationOptions,
		) {
			this.body = options?.body;
			shown.push(this);
		}
		close() {
			this.closed = true;
		}
	}
	vi.stubGlobal("Notification", FakeNotification);
	const hook = renderHook(
		(snap) => {
			const reads = useAgentReads(snap, server.api, { uid: "alice", features }, bots);
			usePaneAlerts(snap, () => {}, 0, reads.store, reads.unread);
			return reads;
		},
		{ initialProps: first },
	);
	return { ...hook, says: () => shown.map((n) => n.body) };
};

describe("the alert of a finished turn", () => {
	it("comes although the turn ended before the server told how far the owner has read", async () => {
		const server = makeServer();
		let answer!: () => void;
		server.sync.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					answer = () => resolve({ items: [], more: false });
				}),
		);
		const page = openWindow(server, snapshot(agent({ runState: "running" })));
		page.rerender(snapshot(agent({ completedTurn: 1 })));
		expect(page.says()).toEqual([]);
		await act(async () => answer());
		await flush();
		expect(page.says()).toEqual(["Finished on studio"]);
		page.rerender(snapshot(agent({ completedTurn: 1 })));
		expect(page.says()).toHaveLength(1);
	});

	it("comes when the next turn began at once, after that one", async () => {
		const page = openWindow(makeServer(), snapshot(agent({ runState: "running" })));
		await flush();
		page.rerender(snapshot(agent({ runState: "running", completedTurn: 1 })));
		expect(page.says()).toEqual([]);
		// The owner aborts that one, so the count stays.
		page.rerender(snapshot(agent({ completedTurn: 1 })));
		expect(page.says()).toEqual(["Finished on studio"]);
	});

	it("says that it failed, never that it finished, and with the reason when there is one", async () => {
		const page = openWindow(makeServer(), snapshot(agent({ runState: "running" }), agent({ runState: "running" }, "a2")));
		await flush();
		page.rerender(
			snapshot(
				agent({ completedTurn: 1, failedTurn: { turn: 1, reason: REASON } }),
				agent({ completedTurn: 1, failedTurn: { turn: 1 } }, "a2"),
			),
		);
		expect(page.says()).toEqual([`Failed on studio. ${REASON}`, "Failed on studio"]);
	});

	it("comes once for an agent that another one woke, although its interruption is back; the interruption is not told again", async () => {
		const page = openWindow(makeServer(), snapshot(cut()));
		await flush();
		expect(page.says()).toEqual(["Interrupted by a restart on studio: Running bash"]);
		page.rerender(snapshot(agent({ runState: "running" })));
		page.rerender(snapshot(cut({ completedTurn: 1 })));
		expect(page.says().slice(1)).toEqual(["Finished on studio"]);
		page.rerender(snapshot(cut({ completedTurn: 1 })));
		expect(page.says()).toHaveLength(2);
	});
});

describe("one alert for one event", () => {
	const request = { id: "q1", method: "input" as const, title: "Which one?", createdAt: 5 };
	const group = [1, 2, 3, 4].map((n) => cut({ interruptedByRestart: { at: 100 + n, restart: { id: "g1", agents: 4 } } }, `g${n}`));
	const cases: [string, AgentInfo[], AgentInfo[], string][] = [
		["done", [agent({ runState: "running" })], [agent({ completedTurn: 1 })], "Finished on studio"],
		["failed", [agent({ runState: "running" })], [agent({ completedTurn: 1, failedTurn: { turn: 1 } })], "Failed on studio"],
		["waiting", [agent({ runState: "running" })], [agent({ runState: "waiting_input", pendingRequests: [request] })], "Which one?"],
		["interrupted", [agent({ runState: "running" })], [cut()], "Interrupted by a restart on studio: Running bash"],
		["group", [agent({ runState: "running" }, "g1")], group, "4 agents were interrupted by a restart on studio"],
	];
	const told = (alerts: readonly PaneAlert[]) => alerts.map((alert) => alert.body);
	it.each(cases)("%s: over two windows and a reload", (_name, before, after, body) => {
		const unread = new Map([[key, "finished" as const]]);
		const windows = [new PaneAlerts(), new PaneAlerts()];
		const away = { shown: new Set<string>() };
		for (const page of windows) page.update([view(...before)], away, unread);
		expect(windows.flatMap((page) => told(page.update([view(...after)], away, unread)))).toEqual([body]);
		windows.push(new PaneAlerts());
		for (const page of windows) for (let i = 0; i < 2; i++) expect(page.update([view(...after)], away, unread)).toEqual([]);
	});
});

describe("the row", () => {
	const mount = (agents: AgentInfo[], unread: [string, "finished" | "failed"][]) =>
		render(
			<RailHarness
				nodes={[view(...agents)]}
				railNodeOf={() => rail("n1", [REPO])}
				unreadKeys={new Map(unread.map(([id, how]) => [agentInboxKey("n1", id), how]))}
			/>,
		);
	const row = (id: string) => document.querySelector<HTMLElement>(`[data-agent-row='${id}'], [data-agent-row='agent:${id}']`)!;
	const mark = (id: string) => row(id).querySelector("[data-pane-mark]")?.getAttribute("data-pane-mark") ?? "none";
	const bold = (id: string) => row(id).querySelector("[data-agent-label]")!.className.includes("font-medium");

	it("of an interrupted agent with an unread turn stays in Needs you with the red sign, bold, and says both", () => {
		mount([cut(), cut({}, "a2")], [["a1", "finished"]]);
		const bell = document.querySelector<HTMLButtonElement>("[data-rail-needs-filter]")!;
		if (bell.getAttribute("aria-pressed") === "false") fireEvent.click(bell);
		const pinned = document.querySelector<HTMLElement>("[data-pinned-needs-you]")!;
		expect(pinned.querySelectorAll("[data-pinned-needs-row]")).toHaveLength(2);
		expect([mark("a1"), bold("a1"), mark("a2"), bold("a2")]).toEqual(["error", true, "error", false]);
		expect(row("a1").dataset.tip).toContain("Interrupted by a restart · Running bash\nFinished a turn you have not read\n");
		expect(pinned.querySelector<HTMLElement>("[data-pinned-needs-row]")!.dataset.tip).toContain("Finished a turn you have not read");
		expect(row("a2").dataset.tip).not.toContain("Finished");
	});

	it("of a failed turn stands in Failed while it is unread, also after a later good turn", () => {
		const failed = { failedTurn: { turn: 1, reason: REASON } };
		mount(
			[agent({ completedTurn: 2, ...failed }), agent({ completedTurn: 1 }, "a2"), agent({ completedTurn: 1, ...failed }, "a3")],
			[
				["a1", "failed"],
				["a2", "finished"],
			],
		);
		expect(["a1", "a2", "a3"].map(mark)).toEqual(["error", "done", "none"]);
		expect(row("a1").dataset.tip).toContain(`A turn failed. ${REASON}`);
		expect([bold("a1"), bold("a2"), bold("a3")]).toEqual([true, true, false]);
	});

	it("goes to Done with Dismiss, and is quiet once read", () => {
		expect(agentRawSection(cut({ completedTurn: 1 }), "finished")).toBe("needs");
		expect(agentRawSection(agent({ runState: "hibernated", completedTurn: 1 }), "finished")).toBe("done");
		expect(agentRawSection(agent({ runState: "hibernated", completedTurn: 1 }))).toBe("quiet");
	});
});

describe("which turns are unread", () => {
	it("tells finished from failed, keeps an interrupted agent's turn, and never a cut-off turn", async () => {
		const server = makeServer();
		const page = openWindow(server, snapshot(cut()));
		await flush();
		expect(page.result.current.unread.size).toBe(0);
		page.rerender(snapshot(cut({ completedTurn: 1 })));
		expect(page.result.current.unread.get(key)).toBe("finished");
		page.rerender(snapshot(agent({ runState: "hibernated", completedTurn: 1 })));
		expect(page.result.current.unread.get(key)).toBe("finished");
		page.rerender(snapshot(agent({ completedTurn: 2, failedTurn: { turn: 2 } })));
		expect(page.result.current.unread.get(key)).toBe("failed");
		page.rerender(snapshot(agent({ completedTurn: 3, failedTurn: { turn: 2 } })));
		expect(page.result.current.unread.get(key)).toBe("failed");
		act(() => page.result.current.store.mark("n1", "a1", 2));
		expect(page.result.current.unread.get(key)).toBe("finished");
		act(() => page.result.current.store.mark("n1", "a1", 3));
		expect(page.result.current.unread.size).toBe(0);
	});
});

describe("a bot whose chats have unread turns", () => {
	const bot = (id: string, over: Partial<BotRecord> = {}) =>
		({
			id,
			slug: id,
			name: `Bot ${id}`,
			description: "",
			hostNodeId: "n1",
			hostGeneration: 1,
			soulMd: "",
			memoryMd: "",
			hasUndo: false,
			permissionMode: "read-only",
			defaultModel: null,
			enabled: true,
			openNeedsCount: 0,
			createdAt: 1,
			updatedAt: 1,
			...over,
		}) as unknown as BotRecord;
	const sidebar = (bots: BotRecord[], chats: ComponentProps<typeof BotsSidebar>["unreadChats"]) =>
		render(<BotsSidebar bots={bots} nodes={[view()]} unreadChats={chats} onSelectBot={() => {}} onCreateBot={async () => {}} />);
	const mark = (id: string) => {
		const el = document.querySelector<HTMLElement>(`[data-bot-row='${id}'] [data-bot-unread]`);
		return el && [el.textContent, el.querySelector("[data-bot-unread-dot]")!.className.match(/bg-(\w+)/)![1]];
	};
	const bots = (props: Partial<ComponentProps<typeof ActivityRail>>) => {
		cleanup();
		render(<ActivityRail domain="agents" onSelectDomain={() => {}} socket="open" online={1} nodes={1} {...props} />);
		const row = document.querySelector<HTMLElement>("[data-rail-domain='bots']")!;
		const dot = row.querySelector("[data-rail-dot='bots']");
		return [row.getAttribute("aria-label"), row.dataset.tip, dot?.parentElement?.textContent, dot?.className.match(/bg-(\w+)/)?.[1]];
	};

	it("says in its row that it failed or is unread, beside what needs the owner", () => {
		sidebar(
			[bot("x", { openNeedsCount: 3 }), bot("y"), bot("q")],
			new Map([
				["x", "failed"],
				["y", "finished"],
			]),
		);
		expect(mark("x")).toEqual(["1 failed", "red"]);
		expect(document.querySelector("[data-bot-needs-badge='x']")!.textContent).toBe("3");
		expect(mark("y")).toEqual(["1 unread", "green"]);
		expect(mark("q")).toBeNull();
	});

	it("is told beside Bots in the sidebar: amber first, then red with the word, then green", () => {
		expect(bots({ botUnread: 2 })).toEqual(["Bots (2 unread)", "2 unread", "2", "green"]);
		expect(bots({ botUnread: 2, botFailed: 1 })).toEqual(["Bots (1 failed, 2 unread)", "1 failed, 2 unread", "1 failed", "red"]);
		expect(bots({ botNeeds: 1, botFailed: 1, botUnread: 2 })).toEqual([
			"Bots (1 needs you, 1 failed, 2 unread)",
			"1 needs you, 1 failed, 2 unread",
			"4",
			"yellow",
		]);
		expect(bots({ botNeeds: 1 })).toEqual(["Bots (1 needs you)", "1 needs you", "1", "yellow"]);
		expect(bots({})).toEqual(["Bots", undefined, undefined, undefined]);
	});
});

describe("the talk with the server", () => {
	const pendingKeys = () => Object.keys(localStorage).filter((name) => name.includes("pending:"));
	const start = (server: ReturnType<typeof makeServer>, ...agents: AgentInfo[]) => {
		const store = new AgentReads(server.api, "alice", true);
		store.observe(snapshot(...agents));
		const stop = store.start();
		return { store, stop };
	};

	it("drops the one entry that is refused and brings the rest over", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const server = makeServer();
		server.refuse = ({ reads }) => (reads.some((read) => read.agent === "odd") ? refusal(400) : undefined);
		const { store, stop } = start(server);
		await flush();
		server.sync.mockClear();
		server.sync.mockRejectedValueOnce(new Error("offline"));
		for (const id of ["one", "odd", "two"]) store.mark("n1", id, 3);
		await flush();
		window.dispatchEvent(new Event("online"));
		await flush();
		expect([...server.through]).toEqual([
			["one", 3],
			["two", 3],
		]);
		expect(pendingKeys()).toEqual([]);
		expect(warn).toHaveBeenCalledTimes(1);
		const alone = server.sync.mock.calls.filter(([batch]) => batch.reads.length === 1 && batch.reads[0]!.agent === "odd");
		expect(alone).toHaveLength(1);
		server.sync.mockClear();
		await flush(120_000);
		expect(server.sync).not.toHaveBeenCalled();
		stop();
	});

	it.each([0, 401, 403, 429, 500, 503])("keeps every entry after %i and brings it later, without a hurry", async (status) => {
		const server = makeServer();
		server.refuse = () => (status ? refusal(status) : new TypeError("Failed to fetch"));
		const { store, stop } = start(server);
		store.mark("n1", "a1", 3);
		await flush(60_000);
		expect(pendingKeys()).toHaveLength(1);
		expect(server.sync.mock.calls.length).toBeLessThanOrEqual(4);
		server.refuse = () => undefined;
		await flush(30_000);
		expect(server.through.get("a1")).toBe(3);
		expect(pendingKeys()).toEqual([]);
		stop();
	});

	it("keeps every entry when the refusal is not about them, as after a change of the account", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const server = makeServer();
		server.refuse = () => refusal(400);
		const { store, stop } = start(server);
		store.mark("n1", "a1", 3);
		await flush(60_000);
		expect(pendingKeys()).toHaveLength(1);
		expect(warn).not.toHaveBeenCalled();
		stop();
	});

	it("never sends an entry that the server must refuse, not even one from the storage", async () => {
		const server = makeServer();
		const prefix = `pika.agent-read.v1:${JSON.stringify(["", "/", "alice"])}:pending:`;
		for (const read of [
			{ node: "n 1", agent: "a", through: 1 },
			{ node: "n1", agent: "x".repeat(129), through: 1 },
			{ node: "n1", agent: "a", through: 0.5 },
		])
			localStorage.setItem(prefix + JSON.stringify(read), "1");
		const { store, stop } = start(server);
		store.mark("n1", "with space", 2);
		store.mark("n1", "good", 2);
		await flush();
		expect(server.sync.mock.calls.flatMap(([batch]) => batch.reads.map((read) => read.agent))).toEqual(["good"]);
		expect(pendingKeys()).toEqual([]);
		stop();
	});

	it("asks every 30 s only while it is visible and something is unread, and at once on focus or when it is shown", async () => {
		const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
		const server = makeServer();
		const { store, stop } = start(server, agent({ completedTurn: 1 }));
		await flush();
		const asked = () => server.sync.mock.calls.length;
		expect(asked()).toBe(1);
		await flush(29_000);
		expect(asked()).toBe(1);
		await flush(1_500);
		expect(asked()).toBe(2);
		visibility.mockReturnValue("hidden");
		document.dispatchEvent(new Event("visibilitychange"));
		await flush(120_000);
		expect(asked()).toBe(2);
		visibility.mockReturnValue("visible");
		document.dispatchEvent(new Event("visibilitychange"));
		await flush();
		expect(asked()).toBe(3);
		window.dispatchEvent(new Event("focus"));
		await flush();
		expect(asked()).toBe(4);
		store.mark("n1", "a1", 1);
		await flush();
		expect(asked()).toBe(5);
		await flush(120_000);
		expect(asked()).toBe(5);
		stop();
	});

	it("moves another window of this browser at once and only forward, whatever the order", async () => {
		const server = makeServer();
		server.refuse = () => new TypeError("Failed to fetch");
		const [a, b] = [start(server, agent({ completedTurn: 5 })), start(server, agent({ completedTurn: 5 }))];
		await flush();
		// jsdom sends no storage event inside one window: hand each write of `a` over as the browser would, the last first.
		const writes: [string, string][] = [];
		const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation((name, value) => void writes.push([name, value]));
		for (const turn of [3, 5]) a.store.mark("n1", "a1", turn);
		setItem.mockRestore();
		expect(b.store.getSnapshot().size).toBe(1);
		for (const [name, newValue] of writes.reverse()) window.dispatchEvent(new StorageEvent("storage", { key: name, newValue }));
		expect(b.store.getSnapshot().size).toBe(0);
		b.store.observe(snapshot(agent({ completedTurn: 5 })));
		expect(b.store.getSnapshot().size).toBe(0);
		a.stop();
		b.stop();
	});

	it("stops asking a server that has lost the route, and keeps the read here", async () => {
		const server = makeServer();
		server.refuse = () => refusal(404);
		const { store, stop } = start(server, agent({ completedTurn: 1 }, "a1"), agent({ completedTurn: 1 }, "a2"));
		await flush();
		store.mark("n1", "a1", 1);
		window.dispatchEvent(new Event("focus"));
		await flush(300_000);
		expect(server.sync).toHaveBeenCalledTimes(1);
		expect([...store.getSnapshot().keys()]).toEqual([agentInboxKey("n1", "a2")]);
		stop();
	});

	it("works with an older node and an older server: a transition is unread, nothing is asked", async () => {
		const server = makeServer();
		const old = (runState: AgentInfo["runState"]) => {
			const { completedTurn: _none, ...info } = agent({ runState });
			return info as AgentInfo;
		};
		const page = openWindow(server, snapshot(old("running")), []);
		page.rerender(snapshot(old("idle")));
		expect(page.result.current.unread.get(key)).toBe("finished");
		expect(page.says()).toEqual(["Finished on studio"]);
		page.rerender(snapshot(old("interrupted")));
		await flush(120_000);
		expect(page.says()).toHaveLength(1);
		expect(server.sync).not.toHaveBeenCalled();
	});
});
