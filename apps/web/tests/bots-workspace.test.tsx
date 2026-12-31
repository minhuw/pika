/** The shell of the Bots workspace: what a Bot shows, which numbers it says, and where its links lead. */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type BotConversationSummary, type CloudBotAutomation, type CloudBotRecord, PikaApi } from "../src/lib/api";
import type { CloudConversationSummary } from "../src/lib/cloud";
import type { AgentInfo, AttentionItem } from "../src/nodes/contract";
import { loadLayout } from "../src/nodes/layout";
import { BotsCanvas, type BotsCanvasProps, BotsSidebar, type BotsSidebarProps } from "../src/nodes/workspace/BotsView";
import type { BotAttentionFeed } from "../src/nodes/workspace/bots/botActivity";
import { mergeBotConversations, useBotsWorkspace } from "../src/pages/workspace/useBotsWorkspace";
import { nodeCrypto } from "./support/fakeNode";
import { renderWithApi } from "./support/render";
import { createDeferred, jsonResponse, makeAgent, makeNodeView } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
	if (typeof ResizeObserver === "undefined") {
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
	}
});
beforeEach(() => localStorage.clear());
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const see = (selector: string) =>
	waitFor(
		() => {
			const found = q(selector);
			if (!found) throw new Error(`${selector} missing`);
			return found;
		},
		{ timeout: 5_000 },
	);

const T = 1_796_000_000_000;

const bot = (id: string, over: Partial<CloudBotRecord> = {}): CloudBotRecord => ({
	id,
	slug: id,
	name: `Bot ${id}`,
	description: "",
	soulMd: "",
	enabled: true,
	paused: false,
	projectIds: [],
	openNeedsCount: 0,
	createdAt: T,
	updatedAt: T,
	...over,
});

const chat = (id: string, botId: string, over: Partial<CloudConversationSummary> = {}): CloudConversationSummary => ({
	id,
	sessionId: `s-${id}`,
	name: `Chat ${id}`,
	lifecycleState: "active",
	dataAccessMode: "unrestricted",
	tools: { memory: true, web: false, mcp: false },
	pinned: false,
	archived: false,
	status: "idle",
	archiveState: "ok",
	ownerKind: "bot_persistent",
	trustClass: "owner_trusted",
	botId,
	createdAt: T,
	updatedAt: T,
	...over,
});

const need = (id: string, botId: string, over: Partial<AttentionItem> = {}): AttentionItem =>
	({
		id,
		itemId: id,
		botId,
		kind: "bot_need",
		source: "bot",
		state: "open",
		priority: "normal",
		attentionSeq: 1,
		projRev: 1,
		title: `Need ${id}`,
		createdAt: T,
		updatedAt: T,
		...over,
	}) as AttentionItem;

const feed = (items: AttentionItem[], over: Partial<BotAttentionFeed> = {}): BotAttentionFeed => ({
	items,
	loading: false,
	error: null,
	unsupported: false,
	refresh: vi.fn(),
	...over,
});

const controlled = (id: string, botId: string, over: Partial<AgentInfo> = {}, conversationId?: string): AgentInfo =>
	makeAgent(id, {
		runState: "running",
		controller: {
			actor: `actor:bot:${botId}`,
			actorKind: "bot",
			botId,
			controllerGeneration: 1,
			...(conversationId ? { conversationId } : {}),
		} as AgentInfo["controller"],
		...over,
	});

describe("the selection of a Bot", () => {
	const snapshot = { status: "open" as const, nodes: [] };
	const automation: CloudBotAutomation = {
		id: "auto_1",
		botId: "b1",
		name: "Sweep",
		prompt: "Sweep the board",
		triggerKind: "cron",
		scheduleSpec: "0 9 * * *",
		enabled: true,
		createdAt: T,
		updatedAt: T,
	};
	const lookAround: CloudBotAutomation = { ...automation, id: "auto_look", name: "Look around", triggerKind: "look_around" };
	const homeChat = (id: string, botId: string, over: Partial<CloudConversationSummary> = {}) =>
		chat(id, botId, { logicalKey: `direct:${botId}`, ...over });

	function server(over: { detail?: (id: string) => Response | Promise<Response> | undefined; bots?: CloudBotRecord[] } = {}) {
		const posts: { url: string; body: Record<string, unknown> }[] = [];
		const bots = over.bots ?? [bot("b1"), bot("b2")];
		const conversations: Record<string, CloudConversationSummary[]> = {
			b1: [chat("old", "b1", { updatedAt: T + 10 }), homeChat("home", "b1")],
			b2: [homeChat("two", "b2")],
		};
		const api = new PikaApi("", async (input, init) => {
			const url = String(input);
			if (init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as Record<string, unknown>;
				posts.push({ url, body });
				if (url.endsWith("/api/v1/bots")) {
					const made = bot("b3", { name: String(body.name) });
					bots.push(made);
					return jsonResponse({ bot: made });
				}
				if (url.endsWith("/cloud/conversations"))
					return jsonResponse(chat("started", String(body.botId), { name: String(body.name ?? "") }));
				return jsonResponse({ ok: true, status: "running" });
			}
			if (url.endsWith("/api/v1/bots")) return jsonResponse({ bots });
			const id = /\/api\/v1\/bots\/([^/?]+)$/.exec(url)?.[1];
			const found = bots.find((item) => item.id === id);
			if (!id || !found) return jsonResponse({ error: "not_found" }, 404);
			return (
				(await over.detail?.(id)) ??
				jsonResponse({
					bot: found,
					automations: [automation, lookAround],
					webhooks: [],
					runs: [],
					needs: [],
					conversations: conversations[id] ?? [],
				})
			);
		});
		return { api, posts, conversations };
	}

	const open = async (over?: Parameters<typeof server>[0]) => {
		const back = server(over);
		const hook = renderHook(() => useBotsWorkspace({ api: back.api, client: null, snapshot, domain: "bots" }));
		await waitFor(() => expect(hook.result.current.detail?.bot.id).toBe("b1"));
		return { ...back, ...hook };
	};

	it("lands on the home chat first, by a link and after a new Bot", async () => {
		const { result } = await open();
		expect(result.current).toMatchObject({
			selectedBotId: "b1",
			selectedConversationId: "home",
			draftIntent: "home",
			settingsTarget: null,
		});

		act(() => result.current.selectConversation("b2", "elsewhere"));
		act(() => result.current.openBot("b2"));
		await waitFor(() => expect(result.current).toMatchObject({ selectedBotId: "b2", selectedConversationId: "two" }));

		await act(() => result.current.handleCreateBot({ name: "Third" }));
		expect(result.current).toMatchObject({ selectedBotId: "b3", draftIntent: "home", settingsTarget: null });
		expect(result.current.selectedConversationId).toBeUndefined();
		// The order of the server: the newest last.
		expect(result.current.bots.map((item) => item.id)).toEqual(["b1", "b2", "b3"]);
	});

	it("keeps an explicit choice when the detail answers late", async () => {
		const late = createDeferred<Response>();
		let asked = 0;
		const { result } = await open({
			detail: (id) => (id === "b1" && ++asked === 2 ? late.promise : undefined),
		});
		act(() => void result.current.refreshBotDetail("b1"));
		act(() => result.current.selectConversation("b1", "old"));
		await act(async () => {
			late.resolve(
				jsonResponse({
					bot: bot("b1"),
					automations: [],
					webhooks: [],
					needs: [],
					conversations: [chat("newest", "b1", { updatedAt: T + 99 })],
				}),
			);
			await late.promise;
		});
		await waitFor(() => expect(result.current.botConversations.map((conv) => conv.id)).toEqual(["newest"]));
		expect(result.current.selectedConversationId).toBe("old");

		act(() => result.current.selectConversation("b1", undefined));
		await act(() => result.current.refreshBotDetail("b1"));
		expect(result.current).toMatchObject({ draftIntent: "new", selectedConversationId: undefined });
	});

	it("makes no chat, retry or run Home, and shows the true one as soon as it exists", async () => {
		const { result, conversations } = await open();
		const others = [
			chat("new-chat", "b1", { updatedAt: T + 50 }),
			chat("run", "b1", { name: "Sweep", updatedAt: T + 60 }),
			chat("scheduled", "b1", { logicalKey: "auto:auto_1", updatedAt: T + 70 }),
		];
		conversations.b1 = others;
		await act(() => result.current.refreshBotDetail("b1"));
		expect(result.current).toMatchObject({ draftIntent: "home", selectedConversationId: undefined });
		expect(result.current.homeConversationIds.has("b1")).toBe(false);
		expect(result.current.botConversations).toHaveLength(3);

		conversations.b1 = [...others, homeChat("home", "b1")];
		await act(() => result.current.refreshBotDetail("b1"));
		expect(result.current.selectedConversationId).toBe("home");
		expect(result.current.homeConversationIds.get("b1")).toBe("home");
	});

	it("leaves a run that has just started when Chat is pressed", async () => {
		const { result } = await open();
		await act(() => result.current.handleRunAutomation("b1", "auto_1"));
		expect(result.current.homeConversationIds.get("b1")).toBe("home");
		act(() => result.current.openHomeChat("b1"));
		expect(result.current.selectedConversationId).toBe("home");
	});

	it("refuses to run a look_around, an unknown or a promptless automation, without any request", async () => {
		const { result, posts } = await open({
			detail: (id) =>
				jsonResponse({
					bot: bot(id),
					automations: [lookAround, { ...automation, id: "auto_empty", prompt: " " }],
					webhooks: [],
					needs: [],
					conversations: [],
				}),
		});
		await expect(result.current.handleRunAutomation("b1", "auto_look")).rejects.toThrow("read-only");
		await expect(result.current.handleTriggerRun("b1", { automationId: "auto_look" })).rejects.toThrow("read-only");
		await expect(result.current.handleTriggerRun("b1", { automationId: "gone" })).rejects.toThrow("no longer exists");
		await expect(result.current.handleTriggerRun("b1", {})).rejects.toThrow("no longer exists");
		await expect(result.current.handleRunAutomation("b1", "auto_empty")).rejects.toThrow("no prompt");
		expect(posts).toEqual([]);
	});

	it("remembers the conversation of each Bot", async () => {
		const { result } = await open();
		act(() => result.current.selectConversation("b1", "old"));
		act(() => result.current.setSelectedBotId("b2"));
		await waitFor(() => expect(result.current.selectedConversationId).toBe("two"));
		act(() => result.current.setSelectedBotId("b1"));
		expect(result.current.selectedConversationId).toBe("old");
	});

	it("runs a schedule in a conversation without the home key, and does not pull back who left meanwhile", async () => {
		const { result, posts } = await open();
		await act(() => result.current.handleRunAutomation("b1", "auto_1"));
		expect(posts[0]!.body).toMatchObject({ ownerKind: "bot_persistent", botId: "b1", name: "Sweep" });
		expect(posts[0]!.body).not.toHaveProperty("logicalKey");
		expect(posts[1]!.body).toMatchObject({ message: "Sweep the board" });
		expect(result.current.selectedConversationId).toBe("started");

		await act(async () => {
			const running = result.current.handleRunAutomation("b1", "auto_1");
			result.current.selectConversation("b1", "old");
			await running;
		});
		expect(result.current.selectedConversationId).toBe("old");
		await expect(result.current.handleRunAutomation("b1", "gone")).rejects.toThrow("no longer exists");
	});

	it("lets the newer copy of a conversation count", () => {
		const merged = mergeBotConversations(
			[chat("a", "b1", { status: "running", updatedAt: 5 }), chat("b", "b1", { status: "idle", updatedAt: 9 }), chat("done", "b1")],
			[chat("a", "b1", { status: "idle", updatedAt: 5 }), chat("b", "b1", { status: "running", updatedAt: 8 }), chat("new", "b1")],
		);
		expect(merged.map((conv) => [conv.id, conv.status])).toEqual([
			["a", "idle"],
			["b", "idle"],
			["done", "idle"],
			["new", "idle"],
		]);
	});
});

describe("what waits for the owner", () => {
	it("counts from the live feed, and from the server while the feed is loading or failed", async () => {
		// Six wait. The detail has two of them, because its 100 rows are of any state.
		const counted = bot("b1", { openNeedsCount: 6 });
		const rows = [need("n1", "b1"), need("n2", "b1")];
		const api = new PikaApi("", async (input) =>
			String(input).endsWith("/bots")
				? jsonResponse({ bots: [counted] })
				: jsonResponse({ bot: counted, automations: [], webhooks: [], conversations: [], needs: rows }),
		);
		const resolve = vi.fn(async () => ({ ok: true, item: { ...rows[0]!, state: "resolved" }, attentionSeq: 2 }));
		const live = (over: Partial<BotAttentionFeed>) => ({ ...feed([], over), resolve }) as never;
		const { result, rerender } = renderHook(
			({ attention }) => useBotsWorkspace({ api, client: null, snapshot: { status: "open", nodes: [] }, domain: "bots", attention }),
			{ initialProps: { attention: live({ loading: true }) } },
		);
		await waitFor(() => expect(result.current.detail?.needs).toHaveLength(2));
		expect(result.current.totalBotNeeds).toBe(6);
		rerender({ attention: live({ error: "offline" }) });
		expect(result.current.totalBotNeeds).toBe(6);
		rerender({ attention: live({ unsupported: true }) });
		expect(result.current.totalBotNeeds).toBe(6);

		await act(() => result.current.handleResolveNeed("b1", "n1", "resolve", " done "));
		expect(resolve).toHaveBeenCalledWith("n1", { action: "resolve", resolution: "done" });
		expect(result.current.totalBotNeeds).toBe(5);

		rerender({
			attention: live({ items: [need("n2", "b1"), need("n3", "b1"), need("x", "b2"), need("n4", "b1", { state: "resolved" })] }),
		});
		expect(result.current.totalBotNeeds).toBe(2);
	});

	it("keeps the oldest of 101 in view through the live feed, though the detail has only the newest 100", () => {
		const items = Array.from({ length: 101 }, (_, i) => need(`n${i}`, "b1", { title: `Need ${i}`, createdAt: T + i }));
		const shown = bot("b1", { openNeedsCount: 101 });
		// The server's detail has 100 rows, the newest first; the one that waits longest is not among them.
		const newest = [...items].reverse().slice(0, 100) as never;
		const detail = { bot: shown, automations: [], webhooks: [], runs: [], needs: newest, conversations: [] };
		canvas({ bots: [shown], detail, attention: feed([...items].reverse()) });
		const rows = [...document.querySelectorAll<HTMLElement>("[data-bot-need-row]")];
		expect(rows).toHaveLength(101);
		expect(rows[0]!.dataset.botNeedRow).toBe("n0");
		expect(rows[0]!.textContent).toContain("Need 0");
		expect(screen.getByRole("img", { name: "101 waiting for you" })).toBeTruthy();
	});

	it("says the same number in the sidebar and on the closed Bot Home", () => {
		const attention = feed([need("n1", "b1"), need("n2", "b1")]);
		render(<Sidebar bots={[bot("b1", { openNeedsCount: 9 })]} attention={attention} />);
		expect(q("[data-bot-needs-badge='b1']")!.textContent).toBe("2");
		cleanup();
		canvas({ attention, bots: [bot("b1", { openNeedsCount: 9 })], botHomeOpen: false });
		expect(screen.getByRole("button", { name: "Bot Home, 2 need you" })).toBeTruthy();
		expect(q("[data-bot-home-waiting]")).not.toBeNull();
	});
});

function Sidebar(props: Partial<BotsSidebarProps>) {
	return <BotsSidebar bots={[bot("b1")]} selectedBotId="b1" onSelectBot={() => {}} onCreateBot={async () => {}} {...props} />;
}

describe("the sidebar", () => {
	const running = (id: string, name: string) => chat(id, "b1", { name, status: "running" });

	it("shows the work under the open Bot, four at most, and leads to it", () => {
		const onOpenAgent = vi.fn();
		const onSelectConversation = vi.fn();
		const onOpenSwitcher = vi.fn();
		const node = makeNodeView("n1", [controlled("ag", "b1", { name: "Widen the window" }), controlled("idle", "b1", { runState: "idle" })]);
		render(
			<Sidebar
				bots={[bot("b1"), bot("b2", { paused: true }), bot("b3", { enabled: false })]}
				nodes={[node]}
				conversations={[
					chat("home", "b1", { logicalKey: "direct:b1", updatedAt: T + 1 }),
					...["one", "two", "three", "four"].map((name) => running(name, name)),
					chat("before", "b1", { logicalKey: "auto:x" }),
					chat("old", "b2"),
				]}
				selectedConversationId="home"
				onOpenAgent={onOpenAgent}
				onSelectConversation={onSelectConversation}
				onOpenSwitcher={onOpenSwitcher}
			/>,
		);
		const first = q("[data-bot-row='b1']")!;
		expect(first.querySelector("[data-bot-line]")!.textContent).toBe("5 working");
		expect(first.textContent).not.toContain("@b1");
		expect(first.getAttribute("aria-current")).toBeNull();
		expect(q("[data-bot-row='b2'] [data-bot-line]")!.textContent).toBe("Paused");
		expect(q("[data-bot-row='b3'] [data-bot-line]")!.textContent).toBe("Disabled");
		expect(q("[data-bot-children='b2']")).toBeNull();

		const children = within(q("[data-bot-children='b1']")!);
		const names = () => children.getAllByRole("button").map((row) => row.querySelector(".truncate")!.textContent);
		expect(names()).toEqual(["Chat", "Widen the window", "one", "two", "three", "1 more", "1 earlier"]);
		expect(q("[data-bot-child='chat']")!.getAttribute("aria-current")).toBe("true");

		fireEvent.click(q("[data-bot-child-agent='ag']")!);
		expect(onOpenAgent).toHaveBeenCalledWith("n1", "ag");
		fireEvent.click(q("[data-bot-child-conversation='one']")!);
		expect(onSelectConversation).toHaveBeenCalledWith("b1", "one");
		fireEvent.click(q("[data-bot-child='more']")!);
		expect(names()).toContain("four");
		fireEvent.click(q("[data-bot-child='earlier']")!);
		expect(onOpenSwitcher).toHaveBeenCalledWith("b1");
	});

	it("walks and folds with the arrow keys", () => {
		const onExpandedBotsChange = vi.fn();
		render(<Sidebar bots={[bot("b1"), bot("b2")]} expandedBots={[]} onExpandedBotsChange={onExpandedBotsChange} />);
		const [one, two] = [q("[data-bot-row='b1']")!, q("[data-bot-row='b2']")!];
		one.focus();
		fireEvent.keyDown(one, { key: "ArrowDown" });
		expect(document.activeElement).toBe(q("[data-bot-child='chat']"));
		fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
		expect(document.activeElement).toBe(one);
		fireEvent.keyDown(one, { key: "ArrowLeft" });
		expect(one.getAttribute("aria-expanded")).toBe("false");
		// Folded, the Bot itself is the place that is open.
		expect(one.getAttribute("aria-current")).toBe("true");
		fireEvent.keyDown(one, { key: "ArrowDown" });
		expect(document.activeElement).toBe(two);
		fireEvent.keyDown(two, { key: "ArrowRight" });
		expect(onExpandedBotsChange).toHaveBeenCalledWith(["b2"]);
	});
});

function canvas(over: Partial<BotsCanvasProps> = {}) {
	const shown = over.bots?.[0] ?? bot("b1");
	const props: BotsCanvasProps = {
		bots: [shown],
		detail: { bot: shown, automations: [], webhooks: [], runs: [], needs: [], conversations: [] },
		deliveriesByWebhook: new Map(),
		onCreateBot: vi.fn(async () => {}),
		onUpdateBot: vi.fn(async () => {}),
		onDeleteBot: vi.fn(async () => {}),
		onCreateAutomation: vi.fn(async () => {}),
		onUpdateAutomation: vi.fn(async () => {}),
		onDeleteAutomation: vi.fn(async () => {}),
		onCreateWebhook: vi.fn(),
		onUpdateWebhook: vi.fn(async () => {}),
		onDeleteWebhook: vi.fn(async () => {}),
		onRotateWebhook: vi.fn(),
		onLoadDeliveries: vi.fn(async () => []),
		onResolveNeed: vi.fn(async () => {}),
		onSelectConversation: vi.fn(),
		...over,
	};
	renderWithApi(<BotsCanvas {...props} />, async () => jsonResponse({}));
	return props;
}

describe("the canvas", () => {
	const width = (value: number) => vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(value);

	it("docks Bot Home from 1032 px, and below opens it in a sheet that is no choice for the dock", async () => {
		width(1032);
		const onBotHomeOpenChange = vi.fn();
		canvas({ botHomeOpen: true, onBotHomeOpenChange });
		const toggle = () => q("[data-bot-home-toggle]")!;
		expect(q("[data-bot-home-dock] [data-bot-home]")).not.toBeNull();
		expect(toggle().getAttribute("aria-expanded")).toBe("true");
		fireEvent.click(toggle());
		expect(onBotHomeOpenChange).toHaveBeenCalledWith(false);

		cleanup();
		width(1031);
		onBotHomeOpenChange.mockClear();
		canvas({ botHomeOpen: true, onBotHomeOpenChange });
		expect(q("[data-bot-home]")).toBeNull();
		expect(toggle().getAttribute("aria-expanded")).toBe("false");
		fireEvent.click(toggle());
		expect(await see("[data-bot-home-sheet] [data-bot-home]")).not.toBeNull();
		expect(toggle().getAttribute("aria-expanded")).toBe("true");
		fireEvent.keyDown(q("[data-bot-home-sheet]")!, { key: "Escape" });
		await waitFor(() => expect(toggle().getAttribute("aria-expanded")).toBe("false"));
		expect(onBotHomeOpenChange).not.toHaveBeenCalled();
	});

	it("says Working only for this chat and its agents, and Paused with the way back", async () => {
		const state = () => q("[data-bot-state-label]")?.dataset.botStateLabel;
		const conversations = [chat("a", "b1"), chat("b", "b1", { status: "running" })];
		const agent = (conversationId: string) => makeNodeView("n1", [controlled("ag", "b1", {}, conversationId)]);
		canvas({ conversations, selectedConversationId: "a", nodes: [agent("b")] });
		expect(state()).toBeUndefined();
		expect(q("[data-bots-top-strip]")!.textContent).not.toContain("Active");
		cleanup();
		canvas({ conversations, selectedConversationId: "b" });
		expect(state()).toBe("working");
		cleanup();
		canvas({ conversations, selectedConversationId: "a", nodes: [agent("a")] });
		expect(state()).toBe("working");
		cleanup();

		const onResumeBot = vi.fn(async () => {
			throw new Error("not now");
		});
		canvas({ bots: [bot("b1", { paused: true })], onResumeBot });
		expect(state()).toBe("paused");
		fireEvent.click(q("[data-bot-resume]")!);
		await waitFor(() => expect(q("[data-bots-error]")!.textContent).toContain("not now"));
		cleanup();
		const onSettingsTargetChange = vi.fn();
		canvas({ bots: [bot("b1", { enabled: false })], settingsTarget: null, onSettingsTargetChange });
		expect(state()).toBe("disabled");
		fireEvent.click(q("[data-bot-enable]")!);
		expect(onSettingsTargetChange).toHaveBeenCalledWith({ panel: "identity" });
	});

	it("finds a conversation in the switcher and starts a new chat", async () => {
		const conversations: BotConversationSummary[] = [
			chat("a", "b1", { name: "Main is red" }),
			chat("s", "b1", { name: "Morning sweep", logicalKey: "auto:x", projectId: "p1" }),
			chat("w", "b1", { name: "Push", logicalKey: "hook:1", lifecycleState: "released" as never }),
			chat("r", "b1", { logicalKey: "room:dev:owner_trusted", name: null }),
		];
		const props = canvas({ conversations, selectedConversationId: "a", projects: [{ id: "p1", key: "pika", name: "Pika" } as never] });
		const trigger = q("[data-bot-switcher]")!;
		expect(trigger.textContent).toBe("Main is red");
		fireEvent.click(trigger);
		await see("[data-bot-switcher-list]");
		expect([...document.querySelectorAll<HTMLElement>("[data-bot-switcher-group]")].map((group) => group.dataset.botSwitcherGroup)).toEqual(
			["direct", "automations", "rooms"],
		);
		expect(q("[data-bot-switcher-item='s']")!.textContent).toContain("Pika");
		expect(q("[data-bot-switcher-item='w']")!.textContent).toContain("Released");

		fireEvent.input(q("[data-bot-switcher-search]")!, { target: { value: "sweep" }, inputType: "insertText" });
		await waitFor(() => expect(q("[data-bot-switcher-item='a']")).toBeNull());
		fireEvent.click(q("[data-bot-switcher-item='s']")!);
		expect(props.onSelectConversation).toHaveBeenLastCalledWith("b1", "s");
		await waitFor(() => expect(q("[data-bot-switcher-list]")).toBeNull());

		fireEvent.click(q("[data-bot-new-chat]")!);
		expect(props.onSelectConversation).toHaveBeenLastCalledWith("b1", undefined);
	});
});

describe("in the workspace", () => {
	const mount = (path = "/workspace/n1/agent:mine", owners: string[] = []) => {
		const conversations = [chat("home", "b1"), chat("run", "b1", { status: "running", name: "Release sweep", logicalKey: "auto:x" })];
		const human = chat("mine", "", { botId: null, ownerKind: "human", name: "My chat" } as never);
		return mountWorkspacePage({
			agents: [makeAgent("mine"), controlled("ag", "b1", { name: "Widen the window", runState: "running" })],
			capabilities: ["agent"],
			initialPath: path,
			moreRoutes: ["/workspace/cloud/:conversationId?", "/workspace/documents/:documentId?"],
			fetchOverride: (url) => {
				if (url.includes("/api/health"))
					return jsonResponse({
						ok: true,
						version: "0.4.0",
						basePath: "/",
						features: ["nodes", "documents", "cloud_bots", "cloud_conversations"],
					});
				if (url.includes("/api/v1/attention")) return jsonResponse({ attentionSeq: 1, items: [need("n1", "b1", { convId: "run" })] });
				if (url.includes("/messages")) return jsonResponse({ items: [], hasMoreBefore: false });
				if (url.includes("/api/v1/cloud/conversations")) {
					const found = [...conversations, human].find((conv) => url.endsWith(`/conversations/${conv.id}`));
					if (found) return jsonResponse(found);
					const query = new URL(url, "http://x").searchParams;
					if (query.get("owner")) owners.push(`${query.get("owner")}:${query.get("archived")}`);
					// An older server knows no owner: it sends the chats of the owner as well.
					return jsonResponse({ items: query.get("archived") === "true" ? [] : [human, ...conversations], nextCursor: null });
				}
				const one = bot("b1", { name: "Pika Dev", openNeedsCount: 1 });
				if (url.endsWith("/api/v1/bots")) return jsonResponse({ bots: [one, bot("b2")] });
				if (url.endsWith("/api/v1/bots/b1")) return jsonResponse({ bot: one, automations: [], webhooks: [], needs: [], conversations });
				if (url.endsWith("/api/v1/bots/b2"))
					return jsonResponse({ bot: bot("b2"), automations: [], webhooks: [], needs: [], conversations: [] });
				return undefined;
			},
		});
	};
	const line = () => q("[data-bot-row='b1'] [data-bot-line]")!.textContent;

	it("keeps what works when Conversations shows the archived ones, and restores the conversation", async () => {
		const owners: string[] = [];
		await mount(undefined, owners);
		fireEvent.click(await see("[data-rail-domain='bots']"));
		await see("[data-bot-row='b1']");
		await waitFor(() => expect(line()).toBe("2 working"), { timeout: 5_000 });
		expect(owners).toContain("bot:false");
		fireEvent.click(await see("[data-bot-child-conversation='run']"));
		await waitFor(() => expect(q("[data-bot-switcher]")!.textContent).toBe("Release sweep"));

		fireEvent.click(q("[data-rail-domain='conversations']")!);
		fireEvent.click(await see("[data-cloud-archived-toggle]"));
		await waitFor(() => expect(q("[data-cloud-archived-toggle]")!.getAttribute("aria-pressed")).toBe("true"));
		fireEvent.click(q("[data-rail-domain='bots']")!);
		await see("[data-bot-row='b1']");
		expect(line()).toBe("2 working");
		expect(q("[data-bot-switcher]")!.textContent).toBe("Release sweep");
	});

	it("opens an agent of the Bot in Agents, and leaves the mode of the terminals for the one of the agents", async () => {
		localStorage.setItem("pika.nodes.layout", JSON.stringify({ domain: "agents", majorMode: "code" }));
		await mount("/workspace?bot=b1");
		await see("[data-bots-canvas][data-bot-id='b1']");
		// A link lands on the chat.
		await waitFor(() => expect(q("[data-bot-child='chat']")!.getAttribute("aria-current")).toBe("true"));
		expect(q("[data-bot-home-dock]")).not.toBeNull();
		expect(loadLayout().majorMode).toBe("code");

		fireEvent.click(await see("[data-bot-child-agent='ag']"));
		await see("[data-agent-thread='ag']");
		expect(q("[data-testid='loc']")!.textContent).toBe("/workspace/n1/agent:ag");
		expect(q("[data-bots-canvas]")).toBeNull();
		expect(loadLayout()).toMatchObject({ domain: "agents", majorMode: "agent" });
	});
});
