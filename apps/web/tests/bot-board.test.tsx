// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { useRef } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BotItemDetail, type BotItemSummary, type CloudBotRecord, PikaApi } from "../src/lib/api";
import type { CloudApiClient } from "../src/lib/cloud";
import { BOT_BOARD_MIN_WIDTH, type BotDetailData, BotsCanvas } from "../src/nodes/workspace/BotsView";
import { BotBoard } from "../src/nodes/workspace/bots/BotBoard";
import type { BotActivity, ControlledAgent } from "../src/nodes/workspace/bots/botActivity";
import { useStickyScroll } from "../src/nodes/workspace/useStickyScroll";
import type { BotItemsFeed } from "../src/pages/workspace/useBotItems";
import { useBotsWorkspace } from "../src/pages/workspace/useBotsWorkspace";
import { makeAgent } from "./support/workspace";

const bot: CloudBotRecord = {
	id: "b1",
	slug: "pika-dev",
	name: "Pika Dev",
	preset: "proposer",
	paused: false,
	botEpoch: 1,
	projectIds: [],
	enabled: true,
	revision: 1,
	createdAt: 1,
	updatedAt: 1,
};

const idle: BotActivity = { conversations: [], agents: [], workingCount: 0, workingAgentCount: 0, face: "idle" };

function makeSummary(no: number, over: Partial<BotItemSummary> = {}): BotItemSummary {
	return {
		no,
		title: `Item ${no}`,
		status: "in_progress",
		links: [],
		createdAt: 1_000 * no,
		updatedAt: 1_000 * no,
		...over,
	};
}

function makeFeed(over: Partial<BotItemsFeed> = {}): BotItemsFeed {
	return {
		botId: bot.id,
		items: [],
		closed: [],
		closedCount: 0,
		loading: false,
		loaded: true,
		error: null,
		version: 1,
		refresh: vi.fn(async () => {}),
		...over,
	};
}

let resizeCallbacks: ResizeObserverCallback[] = [];
let observedWidth = 1280;

function installResizeObserver(initialWidth: number) {
	resizeCallbacks = [];
	observedWidth = initialWidth;
	vi.stubGlobal(
		"ResizeObserver",
		class {
			private cb: ResizeObserverCallback;
			constructor(cb: ResizeObserverCallback) {
				this.cb = cb;
				resizeCallbacks.push(cb);
			}
			observe(el: Element) {
				this.cb(
					[{ target: el, contentRect: { width: observedWidth } as DOMRectReadOnly } as unknown as ResizeObserverEntry],
					this as unknown as ResizeObserver,
				);
			}
			unobserve() {}
			disconnect() {}
		},
	);
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
		() => ({ width: observedWidth, height: 800, top: 0, left: 0, bottom: 800, right: observedWidth, x: 0, y: 0, toJSON: () => {} }) as DOMRect,
	);
}

function resizeCanvas(width: number) {
	observedWidth = width;
	const el = document.querySelector<HTMLElement>("[data-bots-canvas]")!;
	act(() => {
		for (const cb of resizeCallbacks) {
			cb([{ target: el, contentRect: { width } as DOMRectReadOnly } as unknown as ResizeObserverEntry], {} as ResizeObserver);
		}
	});
}

function makeDetail(target: CloudBotRecord = bot): BotDetailData {
	return {
		bot: {
			...target,
			hostGeneration: 1,
			permissionMode: "propose-only",
			revision: 1,
		},
		projectIds: [],
		automations: [],
		webhooks: [],
		conversations: [],
		runs: [],
		needs: [],
	};
}

function renderCanvas(
	items: BotItemsFeed,
	extra: Partial<Parameters<typeof BotsCanvas>[0]> = {},
) {
	const detail = makeDetail(bot);
	const baseProps: Parameters<typeof BotsCanvas>[0] = {
		bots: [detail.bot],
		detail,
		items,
		deliveriesByWebhook: new Map(),
		onCreateBot: vi.fn(async () => {}),
		onUpdateBot: vi.fn(async () => {}),
		onDeleteBot: vi.fn(async () => {}),
		onCreateAutomation: vi.fn(async () => {}),
		onUpdateAutomation: vi.fn(async () => {}),
		onDeleteAutomation: vi.fn(async () => {}),
		onCreateWebhook: vi.fn(async () => ({ webhook: {} as never, secret: "" })),
		onUpdateWebhook: vi.fn(async () => {}),
		onDeleteWebhook: vi.fn(async () => {}),
		onRotateWebhook: vi.fn(async () => ({ webhook: {} as never, secret: "" })),
		onLoadDeliveries: vi.fn(async () => []),
		onResolveNeed: vi.fn(async () => {}),
		...extra,
	};
	const view = render(
		<MemoryRouter>
			<BotsCanvas {...baseProps} />
		</MemoryRouter>,
	);
	return {
		...view,
		rerenderCanvas: (next: Partial<Parameters<typeof BotsCanvas>[0]>) =>
			view.rerender(
				<MemoryRouter>
					<BotsCanvas {...baseProps} {...next} />
				</MemoryRouter>,
			),
	};
}

beforeEach(() => {
	Element.prototype.scrollIntoView = () => {};
	installResizeObserver(1280);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("BotBoard", () => {
	it("puts every item in one column", () => {
		const linkedAgent: ControlledAgent = {
			key: "mac-studio\u0000ag-1",
			nodeId: "mac-studio",
			nodeName: "mac-studio",
			online: true,
			agent: makeAgent("ag-1", { name: "Widen replay window" }),
			botId: bot.id,
			working: true,
		};
		const closed22 = Array.from({ length: 22 }, (_, i) =>
			makeSummary(100 - i, { title: `Closed item ${100 - i}`, status: i % 2 === 0 ? "done" : "cancelled", closedAt: 100_000 - i }),
		);
		const items = makeFeed({
			items: [
				makeSummary(1, { title: "Plan doc audit", status: "planned" }),
				makeSummary(2, { title: "Fix replay window", status: "in_progress", links: ["agent:mac-studio/ag-1"] }),
				makeSummary(3, { title: "QA sign-off", status: "waiting", note: "Waiting on Windows trace" }),
			],
			closed: closed22,
			closedCount: 22,
		});
		const onOpenItem = vi.fn();
		const onNewItem = vi.fn();

		const { rerender } = render(
			<BotBoard
				botId={bot.id}
				botName={bot.name}
				items={items}
				activity={{ conversations: [], agents: [linkedAgent], workingCount: 1, workingAgentCount: 1, face: "delegating" }}
				onOpenItem={onOpenItem}
				onNewItem={onNewItem}
			/>,
		);

		const planned = document.querySelector<HTMLElement>("[data-bot-board-column='planned']")!;
		const progress = document.querySelector<HTMLElement>("[data-bot-board-column='in_progress']")!;
		const waiting = document.querySelector<HTMLElement>("[data-bot-board-column='waiting']")!;
		const closed = document.querySelector<HTMLElement>("[data-bot-board-column='closed']")!;

		expect(within(planned).getByText("Plan doc audit")).toBeTruthy();
		expect(within(progress).getByText("Fix replay window")).toBeTruthy();
		expect(within(progress).getByText("Widen replay window")).toBeTruthy();
		expect(within(waiting).getByText("QA sign-off")).toBeTruthy();
		expect(within(waiting).getByText("Waiting on Windows trace")).toBeTruthy();

		// Closed shows 20 cards and "2 more" -> expands to all 22.
		expect(closed.querySelectorAll("[data-bot-board-card]")).toHaveLength(20);
		fireEvent.click(within(closed).getByRole("button", { name: "2 more" }));
		expect(closed.querySelectorAll("[data-bot-board-card]")).toHaveLength(22);
		expect(within(closed).getByRole("button", { name: "Fewer" })).toBeTruthy();

		// Clicking a card opens its item.
		fireEvent.click(within(progress).getByText("Fix replay window"));
		expect(onOpenItem).toHaveBeenCalledWith(2);

		// Empty column shows None.
		rerender(
			<BotBoard
				botId={bot.id}
				botName={bot.name}
				items={makeFeed({ items: [makeSummary(1, { title: "Only planned", status: "planned" })] })}
				activity={idle}
				onOpenItem={onOpenItem}
				onNewItem={onNewItem}
			/>,
		);
		expect(within(document.querySelector<HTMLElement>("[data-bot-board-column='waiting']")!).getByText("None")).toBeTruthy();

		// Empty board shows EmptyState with No items and New item.
		rerender(
			<BotBoard
				botId={bot.id}
				botName={bot.name}
				items={makeFeed({ items: [], closed: [], closedCount: 0 })}
				activity={idle}
				onOpenItem={onOpenItem}
				onNewItem={onNewItem}
			/>,
		);
		expect(screen.getByText("No items")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "New item" }));
		expect(onNewItem).toHaveBeenCalledTimes(1);

		// Loading shows Skeletons; error keeps known items and offers Retry.
		rerender(
			<BotBoard
				botId={bot.id}
				botName={bot.name}
				items={makeFeed({ items: [], closed: [], closedCount: 0, loading: true, loaded: false })}
				activity={idle}
				onOpenItem={onOpenItem}
				onNewItem={onNewItem}
			/>,
		);
		expect(document.querySelector("[data-bot-board-loading]")).not.toBeNull();

		const refresh = vi.fn(async () => {});
		rerender(
			<BotBoard
				botId={bot.id}
				botName={bot.name}
				items={makeFeed({ items: [makeSummary(5, { title: "Known item", status: "planned" })], error: "HTTP 503", refresh })}
				activity={idle}
				onOpenItem={onOpenItem}
				onNewItem={onNewItem}
			/>,
		);
		expect(screen.getByText("Known item")).toBeTruthy();
		expect(screen.getByText("Could not load items")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	it("keeps the draft of the chat behind the Board", () => {
		const items = makeFeed({
			items: [makeSummary(14, { title: "Fix replay window", status: "in_progress" })],
		});
		renderCanvas(items);

		const composer = document.querySelector<HTMLTextAreaElement>("textarea[aria-label]")!;
		expect(composer).not.toBeNull();
		fireEvent.change(composer, { target: { value: "Draft message that must survive the Board" } });
		expect(composer.value).toBe("Draft message that must survive the Board");

		// Open the Board from the In progress header in Bot Home.
		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-home-open-board]")!);
		expect(document.querySelector("[data-bot-board='b1']")).not.toBeNull();
		// Chat wrapper stays mounted with `hidden`, while dock, Sheet, New chat and Bot Home toggle are omitted.
		expect(document.querySelector("[data-bot-chat-wrapper]")?.className).toContain("hidden");
		expect(document.querySelector("[data-bot-home-dock]")).toBeNull();
		expect(document.querySelector("[data-bot-home-sheet]")).toBeNull();
		expect(document.querySelector("[data-bot-new-chat]")).toBeNull();
		expect(document.querySelector("[data-bot-home-toggle]")).toBeNull();
		expect(document.querySelector("[data-bot-board-back]")?.textContent).toContain("Back to chat");
		expect(document.querySelector("[data-bot-board-new-item]")?.textContent).toContain("New item");

		// Return to chat: the exact typed draft is still intact.
		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-board-back]")!);
		expect(document.querySelector("[data-bot-board='b1']")).toBeNull();
		expect(document.querySelector("[data-bot-chat-wrapper]")?.className).not.toContain("hidden");
		expect(document.querySelector<HTMLTextAreaElement>("textarea[aria-label]")?.value).toBe(
			"Draft message that must survive the Board",
		);
	});

	it("is not offered below 720 px and gives way when the canvas shrinks", () => {
		// Start at 800 px (narrow Sheet, >= 720 px): Board is offered in the Sheet and closes the Sheet when opened.
		installResizeObserver(800);
		const items = makeFeed({
			items: [makeSummary(14, { title: "Fix replay window", status: "in_progress" })],
		});
		renderCanvas(items);

		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-home-toggle]")!);
		expect(document.querySelector("[data-bot-home-sheet]")).not.toBeNull();
		const openBoardBtn = document.querySelector<HTMLElement>("[data-bot-home-open-board]")!;
		expect(openBoardBtn).not.toBeNull();
		fireEvent.click(openBoardBtn);

		expect(document.querySelector("[data-bot-board='b1']")).not.toBeNull();
		expect(document.querySelector("[data-bot-home-sheet]")).toBeNull();

		// Shrink canvas below BOT_BOARD_MIN_WIDTH (720 px): Board gives way to the chat and is not offered.
		resizeCanvas(BOT_BOARD_MIN_WIDTH - 20);
		expect(document.querySelector("[data-bot-board='b1']")).toBeNull();
		expect(document.querySelector("[data-bot-chat-wrapper]")?.className).not.toContain("hidden");

		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-home-toggle]")!);
		expect(document.querySelector("[data-bot-home-sheet]")).not.toBeNull();
		expect(document.querySelector("[data-bot-home-open-board]")).toBeNull();
	});

	it("closes the Board on sidebar clicks: Chat, another chat, Bot row, and earlier switcher", async () => {
		const bot2: CloudBotRecord = { ...bot, id: "b2", slug: "ci-watcher", name: "CI Watcher" };
		const api = new PikaApi("", async (input) => {
			const url = String(input);
			if (url.endsWith("/api/v1/bots")) return Response.json({ bots: [bot, bot2] });
			if (url.includes("/items")) return Response.json({ items: [], closed: [], closedCount: 0 });
			if (url.endsWith("/api/v1/bots/b1")) {
				return Response.json({ bot, projectIds: [], slugs: [], automations: [], webhooks: [], conversations: [], runs: [], needs: [] });
			}
			if (url.endsWith("/api/v1/bots/b2")) {
				return Response.json({ bot: bot2, projectIds: [], slugs: [], automations: [], webhooks: [], conversations: [], runs: [], needs: [] });
			}
			return Response.json({});
		});

		const { result } = renderHook(() =>
			useBotsWorkspace({ api, client: null, snapshot: { status: "open", nodes: [] }, domain: "bots" }),
		);
		await waitFor(() => expect(result.current.selectedBotId).toBe("b1"));

		// Open Board, then click Chat (`openHomeChat`) -> Board closes.
		act(() => result.current.setBoardOpen(true));
		expect(result.current.boardOpen).toBe(true);
		act(() => result.current.openHomeChat("b1"));
		expect(result.current.boardOpen).toBe(false);

		// Open Board, then click another chat (`selectConversation`) -> Board closes.
		act(() => result.current.setBoardOpen(true));
		expect(result.current.boardOpen).toBe(true);
		act(() => result.current.selectConversation("b1", "cc_other"));
		expect(result.current.boardOpen).toBe(false);
		expect(result.current.selectedConversationId).toBe("cc_other");

		// Open Board, then click the Bot's own row (`setSelectedBotId("b1")`) -> Board closes.
		act(() => result.current.setBoardOpen(true));
		expect(result.current.boardOpen).toBe(true);
		act(() => result.current.setSelectedBotId("b1"));
		expect(result.current.boardOpen).toBe(false);

		// Open Board, then click "N earlier" (`openSwitcher`) -> Board closes and switcher opens.
		act(() => result.current.setBoardOpen(true));
		expect(result.current.boardOpen).toBe(true);
		act(() => result.current.openSwitcher("b1"));
		expect(result.current.boardOpen).toBe(false);
		expect(result.current.switcherOpen).toBe(true);

		// Open Board on b1, switch to b2, and switch back to b1 -> Board stays closed.
		act(() => result.current.setBoardOpen(true));
		expect(result.current.boardOpen).toBe(true);
		act(() => result.current.setSelectedBotId("b2"));
		expect(result.current.boardOpen).toBe(false);
		act(() => result.current.setSelectedBotId("b1"));
		expect(result.current.boardOpen).toBe(false);
	});

	it("keeps the reading place when the chat is hidden behind the Board", async () => {
		let scrollTop = 240;
		let scrollHeight = 2_000;
		let clientHeight = 600;
		let stickyResizeCb: ResizeObserverCallback | null = null;
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(cb: ResizeObserverCallback) {
					stickyResizeCb = cb;
				}
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);

		function StickyHarness() {
			const scrollRef = useRef<HTMLDivElement>(null);
			const contentRef = useRef<HTMLDivElement>(null);
			const sticky = useStickyScroll({ scrollRef, contentRef, threadKey: "bot:cc_read_place", enabled: true });
			return (
				<div
					ref={(node) => {
						scrollRef.current = node;
						if (node) {
							Object.defineProperty(node, "scrollTop", {
								configurable: true,
								get: () => scrollTop,
								set: (v: number) => {
									scrollTop = v;
								},
							});
							Object.defineProperty(node, "scrollHeight", { configurable: true, get: () => scrollHeight });
							Object.defineProperty(node, "clientHeight", { configurable: true, get: () => clientHeight });
						}
					}}
					data-scroller=""
					data-detached={String(sticky.isDetached)}
				>
					<div ref={contentRef} />
				</div>
			);
		}

		render(<StickyHarness />);
		const scroller = document.querySelector<HTMLElement>("[data-scroller]")!;
		// User scrolls upward into history -> detached at scrollTop 240.
		fireEvent.wheel(scroller, { deltaY: -120 });
		scrollTop = 240;
		fireEvent.scroll(scroller);
		expect(scroller.getAttribute("data-detached")).toBe("true");

		// Hiding behind the Board collapses clientHeight and scrollHeight to 0 -> must NOT repin!
		scrollHeight = 0;
		clientHeight = 0;
		scrollTop = 0;
		act(() => {
			stickyResizeCb?.([], {} as ResizeObserver);
		});
		fireEvent.scroll(scroller);
		expect(scroller.getAttribute("data-detached")).toBe("true");

		// Restoring dimensions and saved scrollTop keeps detached at 240.
		scrollHeight = 2_000;
		clientHeight = 600;
		scrollTop = 240;
		act(() => {
			stickyResizeCb?.([], {} as ResizeObserver);
		});
		expect(scroller.getAttribute("data-detached")).toBe("true");
		expect(scrollTop).toBe(240);

		// Verify BotsCanvas itself saves and restores `[data-bot-chat-transcript]` scrollTop across Board open/close.
		cleanup();
		installResizeObserver(1280);
		const cloudClient = {
			listModels: vi.fn(async () => ({ providers: [] })),
			getConversation: vi.fn(async () => ({
				id: "cc_1",
				botId: "b1",
				name: "Chat",
				lifecycleState: "active",
				status: "idle",
				ownerKind: "bot_persistent",
				logicalKey: "direct:b1",
				createdAt: 1,
				updatedAt: 1,
			})),
			listMessages: vi.fn(async () => ({
				items: [
					{ id: 1, type: "message", timestamp: 1, message: { role: "user", content: "Hello", timestamp: 1 } },
					{ id: 2, type: "message", timestamp: 2, message: { role: "assistant", content: "World", timestamp: 2 } },
				],
				hasMoreBefore: false,
			})),
		} as unknown as CloudApiClient;

		renderCanvas(makeFeed({ items: [makeSummary(14, { title: "Fix replay window" })] }), {
			cloudClient,
			conversations: [
				{
					id: "cc_1",
					botId: "b1",
					name: "Chat",
					lifecycleState: "active",
					status: "idle",
					ownerKind: "bot_persistent",
					logicalKey: "direct:b1",
					createdAt: 1,
					updatedAt: 1,
				} as never,
			],
			selectedConversationId: "cc_1",
		});

		const transcript = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-bot-chat-transcript]");
			expect(el).not.toBeNull();
			return el!;
		});
		let chatScrollTop = 260;
		let chatHidden = false;
		Object.defineProperty(transcript, "scrollTop", {
			configurable: true,
			get: () => chatScrollTop,
			set: (v: number) => {
				chatScrollTop = v;
			},
		});
		Object.defineProperty(transcript, "scrollHeight", { configurable: true, get: () => (chatHidden ? 0 : 2_400) });
		Object.defineProperty(transcript, "clientHeight", { configurable: true, get: () => (chatHidden ? 0 : 600) });

		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-home-open-board]")!);
		expect(document.querySelector("[data-bot-board='b1']")).not.toBeNull();
		// Simulate browser resetting scrollTop to 0 while hidden.
		chatHidden = true;
		chatScrollTop = 0;

		chatHidden = false;
		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-board-back]")!);
		expect(document.querySelector("[data-bot-board='b1']")).toBeNull();
		expect(chatScrollTop).toBe(260);
	});

	it("moves focus into the Board region, leaves on Escape, and keeps only one filled New item button when empty", () => {
		renderCanvas(makeFeed({ items: [], closed: [], closedCount: 0 }));

		const openBoardBtn = document.querySelector<HTMLElement>("[data-bot-home-open-board]")!;
		openBoardBtn.focus();
		fireEvent.click(openBoardBtn);

		const region = screen.getByRole("region", { name: "Board for Pika Dev" });
		expect(document.activeElement).toBe(region);

		// On an empty Board, only EmptyState's New item button is primary (filled); header's is secondary.
		const headerNew = document.querySelector<HTMLButtonElement>("[data-bot-board-new-item]")!;
		const emptyNew = document.querySelector<HTMLButtonElement>("[data-bot-board-empty-new]")!;
		expect(headerNew.className).not.toContain("bg-accent");
		expect(emptyNew.className).toContain("bg-accent");

		// Escape leaves the Board and returns focus to the button that opened it.
		fireEvent.keyDown(window, { key: "Escape" });
		expect(document.querySelector("[data-bot-board='b1']")).toBeNull();
		expect(document.activeElement).toBe(document.querySelector<HTMLElement>("[data-bot-home-open-board]"));
	});

	it("leaves the Board when switching to another Bot and does not reopen it when switching back", () => {
		const bot2: CloudBotRecord = { ...bot, id: "b2", slug: "ci-watcher", name: "CI Watcher" };
		const detail1 = makeDetail(bot);
		const detail2 = makeDetail(bot2);
		const { rerenderCanvas } = renderCanvas(makeFeed({ items: [makeSummary(14, { title: "Fix replay window" })] }), {
			bots: [detail1.bot, detail2.bot],
			detail: detail1,
		});

		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-home-open-board]")!);
		expect(document.querySelector("[data-bot-board='b1']")).not.toBeNull();

		rerenderCanvas({ bots: [detail1.bot, detail2.bot], detail: detail2, items: makeFeed({ botId: "b2" }) });
		expect(document.querySelector("[data-bot-board]")).toBeNull();

		rerenderCanvas({
			bots: [detail1.bot, detail2.bot],
			detail: detail1,
			items: makeFeed({ items: [makeSummary(14, { title: "Fix replay window" })] }),
		});
		expect(document.querySelector("[data-bot-board]")).toBeNull();
	});

	it("opens the item drawer over the Board, keeps the Board on drawer Escape, and returns focus to the card or button", async () => {
		const itemDetail: BotItemDetail = {
			...makeSummary(14, { title: "Fix replay window" }),
			body: "Details for item 14",
			notes: [],
		};
		const onLoadItem = vi.fn(async () => ({ item: itemDetail, questions: [] }));
		renderCanvas(makeFeed({ items: [makeSummary(14, { title: "Fix replay window" })] }), { onLoadItem });

		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-home-open-board]")!);
		const card = document.querySelector<HTMLElement>("[data-bot-board-card='14']")!;
		card.focus();
		fireEvent.click(card);

		await waitFor(() => expect(document.querySelector("[data-bot-item-drawer='14']")).not.toBeNull());
		expect(document.querySelector("[data-bot-board='b1']")).not.toBeNull();

		// Escape closes the drawer only; Board stays open and focus returns to card 14.
		fireEvent.keyDown(document.querySelector("[data-bot-item-drawer='14']")!, { key: "Escape" });
		await waitFor(() => expect(document.querySelector("[data-bot-item-drawer]")).toBeNull());
		expect(document.querySelector("[data-bot-board='b1']")).not.toBeNull();
		expect(document.activeElement).toBe(document.querySelector<HTMLElement>("[data-bot-board-card='14']"));

		// Opening the create drawer from header New item and closing returns focus to that button.
		const newBtn = document.querySelector<HTMLElement>("[data-bot-board-new-item]")!;
		newBtn.focus();
		fireEvent.click(newBtn);
		await waitFor(() => expect(document.querySelector("[data-bot-item-drawer='new']")).not.toBeNull());
		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-form-cancel]")!);
		await waitFor(() => expect(document.querySelector("[data-bot-item-drawer]")).toBeNull());
		expect(document.querySelector("[data-bot-board='b1']")).not.toBeNull();
		expect(document.activeElement).toBe(newBtn);

		// A further Escape with no drawer open now leaves the Board.
		fireEvent.keyDown(window, { key: "Escape" });
		expect(document.querySelector("[data-bot-board='b1']")).toBeNull();
	});

	it("gets the Board asking item dot from the real attention feed and clears it when the question closes", () => {
		const item15 = makeSummary(15, { title: "Release notes known issues", status: "in_progress" });
		const item14 = makeSummary(14, { title: "Fix replay window", status: "in_progress" });
		const openQuestion = {
			id: "ask_board_feed",
			itemId: "ask_board_feed",
			kind: "bot_question" as const,
			source: "conv" as const,
			state: "open" as const,
			priority: "high" as const,
			attentionSeq: 7,
			projRev: 1,
			botId: "b1",
			convId: "cc_1",
			title: "Ship in rc2?",
			item: { no: 15, title: item15.title },
			questions: [{ question: "Ship in rc2?", options: [{ label: "Yes" }, { label: "No" }] }],
			createdAt: 1_000,
			updatedAt: 1_000,
		};
		const closedQuestion = {
			...openQuestion,
			state: "resolved" as const,
			attentionSeq: 8,
			answers: ["Yes"],
			answeredFrom: "bot_home",
			resolvedAt: 2_000,
		};

		const itemsFeed = makeFeed({ items: [item15, item14] });
		const { rerenderCanvas } = renderCanvas(itemsFeed, {
			attention: { items: [openQuestion], loading: false, error: null, unsupported: false, refresh: vi.fn() },
		});

		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-home-open-board]")!);
		expect(document.querySelector('[data-bot-board-card-asks="15"]')).not.toBeNull();
		expect(document.querySelector('[data-bot-board-card-asks="14"]')).toBeNull();

		rerenderCanvas({
			items: itemsFeed,
			attention: { items: [closedQuestion], loading: false, error: null, unsupported: false, refresh: vi.fn() },
		});
		expect(document.querySelector('[data-bot-board-card-asks="15"]')).toBeNull();
	});
});
