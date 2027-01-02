// @vitest-environment jsdom
import { createMemoryDevice, Outbox } from "@pika/outbox";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { type ComponentProps } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentPlacesContext } from "../src/components/DocumentEmbed";
import { AppToastProvider } from "../src/components/ui/toast";
import {
	ApiContext,
	ApiError,
	type BotItemDetail,
	type BotItemsListResponse,
	type BotItemSummary,
	type CloudBotRecord,
	type CreateBotItemRequest,
	PikaApi,
} from "../src/lib/api";
import type { NodeView } from "../src/nodes/client";
import type { AttentionItem, AttentionResolveRequest, AttentionUpdated, BotItemsUpdated } from "../src/nodes/contract";
import { MessageDrafts, MessageDraftsContext } from "../src/nodes/message-drafts";
import { BotBoard } from "../src/nodes/workspace/bots/BotBoard";
import { BotHomePane } from "../src/nodes/workspace/bots/BotHomePane";
import { BotItemDrawer } from "../src/nodes/workspace/bots/BotItemDrawer";
import {
	type BotActivity,
	type BotAttentionFeed,
	type BotNeedsView,
	type ControlledAgent,
	needTitle,
	normalizeNeed,
	selectBotActivity,
	selectBotNeeds,
} from "../src/nodes/workspace/bots/botActivity";
import { type BotItemsFeed, useBotItems } from "../src/pages/workspace/useBotItems";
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

const emptyNeeds: BotNeedsView = { items: [], count: 0, complete: true, loading: false, error: null };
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

type PaneProps = ComponentProps<typeof BotHomePane>;
function renderHome(over: Partial<PaneProps> = {}) {
	const props: PaneProps = {
		bot,
		slotIndex: 0,
		activity: idle,
		needs: emptyNeeds,
		resolvedNeeds: [],
		conversations: [],
		runs: [],
		automations: [],
		webhooks: [],
		projectIds: [],
		onOpenConversation: vi.fn(),
		onOpenAgent: vi.fn(),
		onResolveNeed: vi.fn(async () => {}),
		onOpenSettings: vi.fn(),
		onOpenItem: vi.fn(),
		...over,
	};
	const view = render(
		<MemoryRouter>
			<BotHomePane {...props} />
		</MemoryRouter>,
	);
	return {
		props,
		rerender: (next: Partial<PaneProps>) =>
			view.rerender(
				<MemoryRouter>
					<BotHomePane {...props} {...next} />
				</MemoryRouter>,
			),
	};
}

function makeDeferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function makeFakeClient(initialStatus: "open" | "closed" = "open") {
	let status = initialStatus;
	const subs = new Set<() => void>();
	const itemListeners = new Set<(event: BotItemsUpdated) => void>();
	return {
		getSnapshot: () => ({ status, nodes: [] }) as ReturnType<NonNullable<Parameters<typeof useBotItems>[0]["client"]>["getSnapshot"]>,
		subscribe: (listener: () => void) => {
			subs.add(listener);
			return () => {
				subs.delete(listener);
			};
		},
		onBotItemsUpdated: (listener: (event: BotItemsUpdated) => void) => {
			itemListeners.add(listener);
			return () => {
				itemListeners.delete(listener);
			};
		},
		emitItemsUpdated: (botId: string) => {
			for (const listener of itemListeners) listener({ type: "bot_items_updated", botId });
		},
		setStatus: (next: "open" | "closed") => {
			status = next;
			for (const listener of subs) listener();
		},
	};
}

const settled = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

const pressOutside = async () => {
	const backdrop = document.querySelector<HTMLElement>("[data-slot=drawer-backdrop]")!;
	await act(async () => {
		fireEvent.pointerDown(backdrop, { button: 0, pointerType: "mouse" });
		fireEvent.mouseDown(backdrop, { button: 0 });
		fireEvent.pointerUp(backdrop, { button: 0, pointerType: "mouse" });
		fireEvent.mouseUp(backdrop, { button: 0 });
		fireEvent.click(backdrop, { button: 0 });
	});
};

const pressEscape = () =>
	act(async () => {
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
	});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("BotHomePane items", () => {
	it("groups items and puts linked agents under them", async () => {
		const linkedAgent: ControlledAgent = {
			key: "mac-studio\u0000ag-1",
			nodeId: "mac-studio",
			nodeName: "mac-studio",
			online: true,
			agent: makeAgent("ag-1", { name: "Widen replay window" }),
			botId: bot.id,
			working: true,
		};
		const freeAgent: ControlledAgent = {
			key: "mac-studio\u0000ag-2",
			nodeId: "mac-studio",
			nodeName: "mac-studio",
			online: true,
			agent: makeAgent("ag-2", { name: "Unlinked check" }),
			botId: bot.id,
			working: true,
		};
		const runningConv = { id: "c_run", botId: bot.id, name: "GitHub main push", status: "running", logicalKey: "hook:whr_1" };

		const items = makeFeed({
			items: [
				makeSummary(14, { title: "Fix replay window", status: "in_progress", links: ["agent:mac-studio/ag-1"] }),
				makeSummary(11, { title: "QA sign-off", status: "waiting", note: "Waiting on Windows trace" }),
				makeSummary(16, { title: "Audit dark contrast", status: "planned" }),
			],
			closed: [
				makeSummary(9, { title: "Closed 9", status: "done", closedAt: 9_000 }),
				makeSummary(8, { title: "Closed 8", status: "done", closedAt: 8_000 }),
				makeSummary(7, { title: "Closed 7", status: "done", closedAt: 7_000 }),
				makeSummary(6, { title: "Closed 6", status: "cancelled", closedAt: 6_000 }),
			],
			closedCount: 4,
		});

		const { props } = renderHome({
			items,
			activity: {
				conversations: [runningConv],
				agents: [linkedAgent, freeAgent],
				workingCount: 3,
				workingAgentCount: 2,
				face: "delegating",
			},
			conversations: [runningConv],
		});

		const progress = document.querySelector<HTMLElement>("[data-bot-home-progress]")!;
		expect(progress).not.toBeNull();
		const itemGroup = within(progress).getByText("Fix replay window").closest("[data-bot-home-item-group='14']")!;
		expect(within(itemGroup as HTMLElement).getByText("Widen replay window")).toBeTruthy();
		expect(progress.querySelectorAll("[data-bot-home-agent='ag-1']")).toHaveLength(1);
		expect(progress.querySelector("[data-bot-home-linked-to='14']")).not.toBeNull();
		expect(within(progress).getByText("Unlinked check")).toBeTruthy();
		expect(within(progress).getByText("GitHub main push")).toBeTruthy();

		// Waiting shows the note on a second line below the title.
		const waiting = document.querySelector<HTMLElement>("[data-bot-home-waiting]")!;
		expect(waiting.textContent).toContain("QA sign-off");
		expect(waiting.querySelector("[data-bot-home-item-note]")?.textContent).toBe("Waiting on Windows trace");

		// Planned is behind a closed Disclosure with its count.
		const planned = document.querySelector<HTMLElement>("[data-bot-home-planned]")!;
		expect(planned.textContent).toContain("Planned");
		expect(planned.textContent).toContain("1");
		expect(screen.queryByText("Audit dark contrast")).toBeNull();
		fireEvent.click(planned.querySelector<HTMLElement>("[data-bot-home-planned-toggle]")!);
		expect(screen.getByText("Audit dark contrast")).toBeTruthy();

		// Closed shows 3 rows and "1 more" -> expands to reveal the 4th.
		const closed = document.querySelector<HTMLElement>("[data-bot-home-closed]")!;
		expect(closed.textContent).toContain("Closed 9");
		expect(closed.textContent).toContain("Closed 7");
		expect(closed.textContent).not.toContain("Closed 6");
		fireEvent.click(within(closed).getByRole("button", { name: "1 more" }));
		expect(closed.textContent).toContain("Closed 6");

		fireEvent.click(within(progress).getByText("Fix replay window"));
		expect(props.onOpenItem).toHaveBeenCalledWith(14);
	});

	it("shows Recent only without items, and keeps Recent when the first reading fails", () => {
		const finished = [{ id: "c1", botId: bot.id, name: "Finished chat", status: "idle", lastTurnAt: 1_000 }];

		const { rerender } = renderHome({
			conversations: finished,
			items: makeFeed({ items: [], closed: [], closedCount: 0, loaded: false, loading: false, error: "HTTP 503" }),
		});
		expect(document.querySelector("[data-bot-home-recent]")).not.toBeNull();
		expect(screen.getByText("Finished chat")).toBeTruthy();
		expect(screen.getByText("Could not load items")).toBeTruthy();

		rerender({
			conversations: finished,
			items: makeFeed({ items: [], closed: [], closedCount: 0 }),
		});
		expect(document.querySelector("[data-bot-home-recent]")).not.toBeNull();

		rerender({
			conversations: finished,
			items: makeFeed({
				items: [],
				closed: [makeSummary(1, { title: "Done item", status: "done", closedAt: 2_000 })],
				closedCount: 1,
			}),
		});
		expect(document.querySelector("[data-bot-home-recent]")).toBeNull();

		rerender({
			conversations: finished,
			items: makeFeed({
				items: [makeSummary(2, { title: "Open item", status: "planned" })],
				closed: [],
				closedCount: 0,
			}),
		});
		expect(document.querySelector("[data-bot-home-recent]")).toBeNull();
	});
});

describe("useBotItems", () => {
	it("reads once more after a frame during a request", async () => {
		const first = makeDeferred<BotItemsListResponse>();
		const second = makeDeferred<BotItemsListResponse>();
		const calls: string[] = [];
		const api = new PikaApi("", async () => Response.json({}));
		const spy = vi.spyOn(api, "botItems").mockImplementation((id) => {
			calls.push(id);
			return calls.length === 1 ? first.promise : second.promise;
		});
		const client = makeFakeClient("open");

		const { result } = renderHook(() => useBotItems({ api, client, botId: "b1", enabled: true }));
		expect(spy).toHaveBeenCalledTimes(1);
		expect(result.current.loading).toBe(true);

		act(() => {
			client.emitItemsUpdated("b1");
			client.emitItemsUpdated("b1");
		});
		expect(spy).toHaveBeenCalledTimes(1);

		await act(async () => {
			first.resolve({ items: [makeSummary(1, { title: "First" })], closed: [], closedCount: 0 });
			await Promise.resolve();
		});
		await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
		expect(result.current.items.map((item) => item.title)).toEqual(["First"]);

		await act(async () => {
			second.resolve({ items: [makeSummary(1, { title: "Updated" })], closed: [], closedCount: 0 });
			await Promise.resolve();
		});
		await waitFor(() => expect(result.current.items.map((item) => item.title)).toEqual(["Updated"]));
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("a frame of another Bot alone causes no request", async () => {
		const api = new PikaApi("", async () => Response.json({}));
		const spy = vi.spyOn(api, "botItems").mockResolvedValue({ items: [makeSummary(1)], closed: [], closedCount: 0 });
		const client = makeFakeClient("open");

		const { result } = renderHook(() => useBotItems({ api, client, botId: "b1", enabled: true }));
		await waitFor(() => expect(result.current.loaded).toBe(true));
		expect(spy).toHaveBeenCalledTimes(1);

		act(() => {
			client.emitItemsUpdated("b2");
		});
		await settled();
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it("keeps the rows when reading fails", async () => {
		const api = new PikaApi("", async () => Response.json({}));
		const spy = vi
			.spyOn(api, "botItems")
			.mockResolvedValueOnce({ items: [makeSummary(3, { title: "Still here" })], closed: [], closedCount: 0 })
			.mockRejectedValueOnce(new Error("HTTP 503"));
		const client = makeFakeClient("open");

		const { result } = renderHook(() => useBotItems({ api, client, botId: "b1", enabled: true }));
		await waitFor(() => expect(result.current.loaded).toBe(true));
		expect(result.current.items.map((item) => item.title)).toEqual(["Still here"]);

		await act(async () => {
			client.setStatus("closed");
			client.setStatus("open");
			await Promise.resolve();
		});
		await waitFor(() => expect(result.current.error).toBe("HTTP 503"));
		expect(spy).toHaveBeenCalledTimes(2);
		expect(result.current.items.map((item) => item.title)).toEqual(["Still here"]);

		renderHome({ items: result.current });
		expect(screen.getByText("Still here")).toBeTruthy();
		expect(screen.getByText("Could not load items")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
	});

	it("discards an answer for another Bot", async () => {
		const slowB1 = makeDeferred<BotItemsListResponse>();
		const fastB2 = makeDeferred<BotItemsListResponse>();
		const api = new PikaApi("", async () => Response.json({}));
		vi.spyOn(api, "botItems").mockImplementation((id) => (id === "b1" ? slowB1.promise : fastB2.promise));
		const client = makeFakeClient("open");

		const { result, rerender } = renderHook(({ botId }) => useBotItems({ api, client, botId, enabled: true }), {
			initialProps: { botId: "b1" },
		});
		rerender({ botId: "b2" });
		await act(async () => {
			fastB2.resolve({ items: [makeSummary(20, { title: "Bot 2 item" })], closed: [], closedCount: 0 });
			await Promise.resolve();
		});
		await waitFor(() => expect(result.current.items.map((item) => item.title)).toEqual(["Bot 2 item"]));

		await act(async () => {
			slowB1.resolve({ items: [makeSummary(10, { title: "Stale Bot 1 item" })], closed: [], closedCount: 0 });
			await Promise.resolve();
		});
		expect(result.current.items.map((item) => item.title)).toEqual(["Bot 2 item"]);
	});
});

describe("BotItemDrawer", () => {
	const baseDetail: BotItemDetail = {
		no: 14,
		title: "Fix replay window",
		status: "in_progress",
		links: ["https://github.com/pika-labs/pika/pull/422"],
		body: "Keep the 300 s window intact.",
		notes: [
			{ at: 1_000, by: "bot", convId: "cc_home", status: "planned", text: "Older note" },
			{ at: 2_000, by: "owner", status: "in_progress", text: "Newer note" },
		],
		createdAt: 1_000,
		updatedAt: 2_000,
	};

	it("shows details, notes newest first, adds a standalone note, and keeps the note across status changes", async () => {
		const loadItem = vi.fn(async () => ({ item: baseDetail, questions: [] }));
		const updateItem = vi.fn(async (_botId, _no, input) => ({
			...baseDetail,
			status: input.status ?? baseDetail.status,
			notes: input.note
				? [...baseDetail.notes, { at: 3_000, by: "owner" as const, status: input.status ?? baseDetail.status, text: input.note }]
				: baseDetail.notes,
		}));
		const onOpenConversation = vi.fn();

		render(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={14}
				loadItem={loadItem}
				updateItem={updateItem}
				conversations={[{ id: "cc_home", botId: "b1", name: "Main is red" }]}
				onOpenConversation={onOpenConversation}
				onClose={vi.fn()}
			/>,
		);

		await waitFor(() => expect(screen.getByText("Keep the 300 s window intact.")).toBeTruthy());
		const noteNodes = [...document.querySelectorAll("[data-bot-item-note]")];
		expect(noteNodes).toHaveLength(2);
		expect(noteNodes[0]!.textContent).toContain("Newer note");
		expect(noteNodes[1]!.textContent).toContain("Older note");

		// Add a note without changing status.
		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-add-note]")!);
		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-bot-item-note-input]")!, {
			target: { value: "Checked the CI logs" },
		});
		await act(async () => {
			fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-note-save]")!);
		});
		expect(updateItem).toHaveBeenCalledWith("b1", 14, { note: "Checked the CI logs" });

		// Choose Waiting, type a note, then change to Done: the note text stays.
		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-status-select]")!);
		const waitingOpt = await screen.findByRole("option", { name: "Waiting" });
		fireEvent.pointerDown(waitingOpt);
		fireEvent.click(waitingOpt);
		expect(updateItem).toHaveBeenCalledTimes(1);

		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-bot-item-note-input]")!, {
			target: { value: "Done on main" },
		});
		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-status-select]")!);
		const doneOpt = await screen.findByRole("option", { name: "Done" });
		fireEvent.pointerDown(doneOpt);
		fireEvent.click(doneOpt);

		expect(document.querySelector<HTMLTextAreaElement>("[data-bot-item-note-input]")?.value).toBe("Done on main");
		await act(async () => {
			fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-note-save]")!);
		});
		expect(updateItem).toHaveBeenLastCalledWith("b1", 14, { status: "done", note: "Done on main" });

		// Clicking the chat link of a Bot's note opens that conversation.
		fireEvent.click(screen.getByRole("button", { name: "Main is red" }));
		expect(onOpenConversation).toHaveBeenCalledWith("cc_home");
	});

	it("a failed save keeps the note and does not close while saving", async () => {
		const deferred = makeDeferred<BotItemDetail>();
		const updateItem = vi.fn(() => deferred.promise);
		const onClose = vi.fn();

		render(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={14}
				loadItem={vi.fn(async () => ({ item: baseDetail, questions: [] }))}
				updateItem={updateItem}
				onClose={onClose}
			/>,
		);
		await waitFor(() => expect(screen.getByText("Keep the 300 s window intact.")).toBeTruthy());

		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-status-select]")!);
		const waitingOpt = await screen.findByRole("option", { name: "Waiting" });
		fireEvent.pointerDown(waitingOpt);
		fireEvent.click(waitingOpt);
		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-bot-item-note-input]")!, {
			target: { value: "Keep this note" },
		});
		await settled();

		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-note-save]")!);
		// While saving, status select shows Waiting and closing is blocked.
		expect(document.querySelector("[data-bot-item-status-select]")?.textContent).toContain("Waiting");
		await pressEscape();
		await pressOutside();
		expect(onClose).not.toHaveBeenCalled();

		await act(async () => {
			deferred.reject(new Error("Offline"));
			await Promise.resolve();
		});
		await waitFor(() => expect(document.querySelector("[data-bot-item-save-error]")?.textContent).toContain("Not saved"));
		expect(document.querySelector<HTMLTextAreaElement>("[data-bot-item-note-input]")?.value).toBe("Keep this note");
	});

	it("closing with a note asks, and shows an error toast if a save fails after closing", async () => {
		const onClose = vi.fn();
		const onOpenConversation = vi.fn();
		const deferred = makeDeferred<BotItemDetail>();
		const updateItem = vi.fn(() => deferred.promise);

		const { rerender } = render(
			<AppToastProvider>
				<BotItemDrawer
					botId="b1"
					botName="Pika Dev"
					itemNo={14}
					loadItem={vi.fn(async () => ({ item: baseDetail, questions: [] }))}
					updateItem={updateItem}
					conversations={[{ id: "cc_home", botId: "b1", name: "Main is red" }]}
					onOpenConversation={onOpenConversation}
					onClose={onClose}
				/>
			</AppToastProvider>,
		);
		await waitFor(() => expect(screen.getByText("Keep the 300 s window intact.")).toBeTruthy());

		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-add-note]")!);
		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-bot-item-note-input]")!, {
			target: { value: "Unsaved note" },
		});
		await settled();

		// Escape, backdrop click, close button, and a link all ask first.
		await pressEscape();
		expect(onClose).not.toHaveBeenCalled();
		const dialog1 = document.querySelector<HTMLElement>("[data-dialog='confirm-close-bot-item']")!;
		expect(dialog1).not.toBeNull();
		fireEvent.click(within(dialog1).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(document.querySelector("[data-dialog='confirm-close-bot-item']")).toBeNull());

		await pressOutside();
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.click(within(document.querySelector<HTMLElement>("[data-dialog='confirm-close-bot-item']")!).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(document.querySelector("[data-dialog='confirm-close-bot-item']")).toBeNull());

		fireEvent.click(screen.getByRole("button", { name: "Main is red" }));
		expect(onOpenConversation).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.click(within(document.querySelector<HTMLElement>("[data-dialog='confirm-close-bot-item']")!).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(document.querySelector("[data-dialog='confirm-close-bot-item']")).toBeNull());

		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-close]")!);
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.click(within(document.querySelector<HTMLElement>("[data-dialog='confirm-close-bot-item']")!).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(document.querySelector("[data-dialog='confirm-close-bot-item']")).toBeNull());

		// Start a save and close programmatically; the late rejection must still surface in a toast.
		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-note-save]")!);
		rerender(
			<AppToastProvider>
				<BotItemDrawer
					botId="b1"
					botName="Pika Dev"
					itemNo={null}
					loadItem={vi.fn(async () => ({ item: baseDetail, questions: [] }))}
					updateItem={updateItem}
					onClose={onClose}
				/>
			</AppToastProvider>,
		);
		await act(async () => {
			deferred.reject(new Error("Gateway down"));
			await Promise.resolve();
		});
		await waitFor(() => expect(document.body.textContent).toContain("Not saved: Gateway down"));
	});

	it("an Agent that is gone is plain muted text, and a known Agent opens", async () => {
		const liveNode: NodeView = {
			info: { id: "mac-studio", name: "mac-studio", online: true },
			link: { kind: "ready", welcome: { home: "/Users/me", role: "admin", buildNumber: 2, activeRuns: 0, capabilities: [] } } as unknown as NodeView["link"],
			terminals: [],
			listed: true,
			agents: [
				makeAgent("ag-live", { name: "Live agent", archived: false }),
				makeAgent("ag-archived", { name: "Old archived agent", archived: true }),
			],
			agentsListed: true,
			checkouts: [],
			epoch: 1,
		};
		const detail: BotItemDetail = {
			...baseDetail,
			links: ["agent:mac-studio/ag-live", "agent:mac-studio/ag-archived", "agent:gone-box/ag-missing"],
		};
		const onOpenAgent = vi.fn();

		render(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={14}
				loadItem={vi.fn(async () => ({ item: detail, questions: [] }))}
				updateItem={vi.fn()}
				nodes={[liveNode]}
				onOpenAgent={onOpenAgent}
				onClose={vi.fn()}
			/>,
		);
		await waitFor(() => expect(screen.getByText("Live agent")).toBeTruthy());

		const archivedRow = document.querySelector<HTMLElement>("[data-bot-item-link='agent:mac-studio/ag-archived']")!;
		const goneBoxRow = document.querySelector<HTMLElement>("[data-bot-item-link='agent:gone-box/ag-missing']")!;
		expect(archivedRow.tagName).toBe("DIV");
		expect(goneBoxRow.tagName).toBe("DIV");
		expect(archivedRow.hasAttribute("data-bot-item-link-gone")).toBe(true);
		expect(goneBoxRow.hasAttribute("data-bot-item-link-gone")).toBe(true);
		fireEvent.click(archivedRow);
		fireEvent.click(goneBoxRow);
		expect(onOpenAgent).not.toHaveBeenCalled();

		fireEvent.click(screen.getByRole("button", { name: /Live agent/ }));
		expect(onOpenAgent).toHaveBeenCalledWith("mac-studio", "ag-live");
	});

	it("a link that is not https is not rendered as an anchor, and a document uses DocumentLink", async () => {
		const api = new PikaApi("", async () => Response.json({}));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(["documents", "facts", api.url(""), "doc_spec"], {
			state: "ready",
			summary: { id: "doc_spec", title: "Release Spec", type: "text", updatedAt: 1_000 },
		});
		const openDoc = vi.fn();
		const detail: BotItemDetail = {
			...baseDetail,
			links: ["http://insecure.example/x", "javascript:alert(1)", "https://github.com/pika-labs/pika/pull/1", "doc:cloud:doc_spec"],
		};

		render(
			<ApiContext.Provider value={api}>
				<QueryClientProvider client={queryClient}>
					<DocumentPlacesContext.Provider value={{ server: "/", open: openDoc, openFull: openDoc }}>
						<BotItemDrawer
							botId="b1"
							botName="Pika Dev"
							itemNo={14}
							loadItem={vi.fn(async () => ({ item: detail, questions: [] }))}
							updateItem={vi.fn()}
							onClose={vi.fn()}
						/>
					</DocumentPlacesContext.Provider>
				</QueryClientProvider>
			</ApiContext.Provider>,
		);

		const docLink = await waitFor(() => {
			const el = document.querySelector<HTMLAnchorElement>("[data-document-link='doc_spec']");
			expect(el).not.toBeNull();
			return el!;
		});
		expect(document.querySelector("[data-bot-item-link='http://insecure.example/x']")?.tagName).toBe("DIV");
		expect(document.querySelector("[data-bot-item-link='javascript:alert(1)']")?.tagName).toBe("DIV");
		expect(document.querySelector("a[href^='http:']")).toBeNull();
		expect(document.querySelector("a[href^='javascript:']")).toBeNull();
		expect(document.querySelector<HTMLAnchorElement>("[data-bot-item-link='https://github.com/pika-labs/pika/pull/1']")?.tagName).toBe("A");

		// Document link uses DocumentLink and displays the resolved title, not the raw id.
		expect(docLink.textContent).toContain("Release Spec");
		expect(docLink.textContent).not.toContain("doc_spec");
		fireEvent.click(docLink);
		expect(openDoc).toHaveBeenCalledWith("doc_spec");
	});

	it("shows a Retry line when re-reading fails, and a deleted notice on 404", async () => {
		const loadItem = vi
			.fn()
			.mockResolvedValueOnce({ item: baseDetail, questions: [] })
			.mockRejectedValueOnce(new Error("HTTP 502"))
			.mockRejectedValueOnce(new ApiError(404, "item_not_found", { error: "item_not_found" }));

		const { rerender } = render(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={14}
				itemsVersion={1}
				loadItem={loadItem}
				updateItem={vi.fn()}
				onClose={vi.fn()}
			/>,
		);
		await waitFor(() => expect(screen.getByText("Keep the 300 s window intact.")).toBeTruthy());

		rerender(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={14}
				itemsVersion={2}
				loadItem={loadItem}
				updateItem={vi.fn()}
				onClose={vi.fn()}
			/>,
		);
		await waitFor(() => expect(document.querySelector("[data-bot-item-reload-error]")?.textContent).toContain("Could not load this item"));
		expect(screen.getByText("Keep the 300 s window intact.")).toBeTruthy();

		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-reload-retry]")!);
		await waitFor(() => expect(document.querySelector("[data-bot-item-deleted]")?.textContent).toContain("deleted"));
	});

	it("a second press after a lost reply makes one item, and applies text changed before retrying", async () => {
		const seenByRequestId = new Map<string, BotItemDetail>();
		let calls = 0;
		const createItem = vi.fn(async (_botId: string, input: CreateBotItemRequest): Promise<BotItemDetail> => {
			calls += 1;
			let existing = seenByRequestId.get(input.requestId);
			if (!existing) {
				existing = {
					no: seenByRequestId.size + 1,
					title: input.title,
					status: input.status ?? "planned",
					links: input.links ?? [],
					body: input.body ?? "",
					notes: [],
					createdAt: 1_000,
					updatedAt: 1_000,
				};
				seenByRequestId.set(input.requestId, existing);
			}
			if (calls === 1) throw new Error("Network error");
			return existing;
		});
		const updateItem = vi.fn(async (_botId: string, no: number, input) => {
			const existing = [...seenByRequestId.values()].find((item) => item.no === no)!;
			return { ...existing, ...input };
		});
		const onClose = vi.fn();

		render(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={null}
				creating
				createKey={1}
				loadItem={vi.fn()}
				createItem={createItem}
				updateItem={updateItem}
				onClose={onClose}
			/>,
		);

		const titleInput = document.querySelector<HTMLInputElement>("[data-bot-item-form-title]")!;
		fireEvent.change(titleInput, { target: { value: "Verify replay idempotency" } });
		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-bot-item-form-links]")!, {
			target: { value: "https://github.com/pika-labs/pika/pull/1\n\ndoc:cloud:doc_123" },
		});

		await act(async () => {
			fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-form-save]")!);
		});
		expect(createItem).toHaveBeenCalledTimes(1);
		expect(onClose).not.toHaveBeenCalled();

		// Owner edits the title after the lost reply and presses Command+Enter to retry.
		fireEvent.change(titleInput, { target: { value: "Verify replay idempotency v2" } });
		await act(async () => {
			fireEvent.keyDown(titleInput, { key: "Enter", metaKey: true });
		});
		expect(createItem).toHaveBeenCalledTimes(2);
		const firstReq = createItem.mock.calls[0]![1];
		const secondReq = createItem.mock.calls[1]![1];
		expect(secondReq.requestId).toBe(firstReq.requestId);
		expect(firstReq.links).toEqual(["https://github.com/pika-labs/pika/pull/1", "doc:cloud:doc_123"]);
		expect(seenByRequestId.size).toBe(1);
		// Replayed reply carried the old title, so the drawer reconciles the changed words before closing.
		expect(updateItem).toHaveBeenCalledWith("b1", 1, { title: "Verify replay idempotency v2" });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("keeps the form and says Not saved, places field refusals beside their fields, and asks before closing a dirty form", async () => {
		const createItem = vi
			.fn()
			.mockRejectedValueOnce(new Error("Gateway timeout"))
			.mockRejectedValueOnce(new ApiError(400, "body must be at most 8192 bytes", { error: "bad_request" }))
			.mockRejectedValueOnce(new ApiError(400, 'unknown link "http://bad.example"', { error: "bad_request" }))
			.mockRejectedValueOnce(new ApiError(400, "too_many_items", { error: "too_many_items" }));
		const onClose = vi.fn();

		render(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={null}
				creating
				createKey={2}
				loadItem={vi.fn()}
				createItem={createItem}
				updateItem={vi.fn()}
				onClose={onClose}
			/>,
		);

		const titleInput = document.querySelector<HTMLInputElement>("[data-bot-item-form-title]")!;
		const bodyInput = document.querySelector<HTMLTextAreaElement>("[data-bot-item-form-body]")!;
		const linksInput = document.querySelector<HTMLTextAreaElement>("[data-bot-item-form-links]")!;
		// No silent maxLength truncation on long pastes.
		expect(titleInput.hasAttribute("maxlength")).toBe(false);
		expect(document.querySelector("[data-bot-item-form-note]")?.hasAttribute("maxlength")).toBe(false);

		fireEvent.change(titleInput, { target: { value: "Keep my draft" } });
		fireEvent.change(bodyInput, { target: { value: "Important details" } });
		fireEvent.change(linksInput, { target: { value: "https://example.com/a\nhttp://bad.example" } });
		await settled();

		// 1. Generic failure says Not saved and keeps all fields.
		await act(async () => {
			fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-form-save]")!);
		});
		expect(document.querySelector("[data-bot-item-form-error]")?.textContent).toContain("Not saved");
		expect(titleInput.value).toBe("Keep my draft");
		expect(bodyInput.value).toBe("Important details");
		expect(linksInput.value).toBe("https://example.com/a\nhttp://bad.example");

		// 2. Details too long stands beside the Details field.
		await act(async () => {
			fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-form-save]")!);
		});
		const bodyField = bodyInput.closest("[data-slot='field']")!;
		expect(bodyField.textContent).toContain("Details too long");

		// 3. Rejected link stands beside the Links field naming Line 2 and what is accepted.
		await act(async () => {
			fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-form-save]")!);
		});
		const linksField = linksInput.closest("[data-slot='field']")!;
		expect(linksField.textContent).toContain("Line 2");
		expect(linksField.textContent).toMatch(/https.*Agent.*document/i);

		// 4. Too many open items in plain words.
		await act(async () => {
			fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-form-save]")!);
		});
		expect(document.querySelector("[data-bot-item-form-error]")?.textContent).toContain("Too many open items");
		expect(onClose).not.toHaveBeenCalled();

		// Escape asks before discarding the dirty form.
		await pressEscape();
		expect(onClose).not.toHaveBeenCalled();
		const dialog = document.querySelector<HTMLElement>("[data-dialog='confirm-close-bot-item']")!;
		expect(dialog.textContent).toContain("Discard unsaved changes?");
		fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("asks before it deletes, takes 404 as deleted, and says Not deleted on failure", async () => {
		const detail: BotItemDetail = {
			no: 12,
			title: "Old migration check",
			status: "planned",
			links: [],
			body: "Check old migration rows.",
			notes: [],
			createdAt: 1_000,
			updatedAt: 1_000,
		};
		const deleteItem = vi
			.fn()
			.mockRejectedValueOnce(new Error("HTTP 500"))
			.mockRejectedValueOnce(new ApiError(404, "item_not_found", { error: "item_not_found" }));
		const onDeleted = vi.fn();
		const onClose = vi.fn();

		render(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={12}
				loadItem={vi.fn(async () => ({ item: detail, questions: [] }))}
				updateItem={vi.fn()}
				deleteItem={deleteItem}
				onDeleted={onDeleted}
				onClose={onClose}
			/>,
		);

		await waitFor(() => expect(screen.getByText("Check old migration rows.")).toBeTruthy());

		// First delete attempt fails with 500 -> stays open and says "Not deleted".
		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-menu]")!);
		fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
		const dialog1 = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-dialog='confirm-delete-bot-item']");
			expect(el).not.toBeNull();
			return el!;
		});
		expect(dialog1.textContent).toContain("Delete item 12?");
		expect(deleteItem).not.toHaveBeenCalled();

		await act(async () => {
			fireEvent.click(within(dialog1).getByRole("button", { name: "Delete" }));
		});
		expect(document.querySelector("[data-bot-item-save-error]")?.textContent).toContain("Not deleted");
		expect(onClose).not.toHaveBeenCalled();

		// Second attempt gets 404 -> treated as deleted and closes cleanly.
		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-menu]")!);
		fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
		const dialog2 = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-dialog='confirm-delete-bot-item']");
			expect(el).not.toBeNull();
			return el!;
		});
		await act(async () => {
			fireEvent.click(within(dialog2).getByRole("button", { name: "Delete" }));
		});
		expect(deleteItem).toHaveBeenCalledWith("b1", 12);
		expect(onDeleted).toHaveBeenCalledWith(12);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("sends only changed fields on edit so a Bot status change is not overwritten, and Escape ends edit", async () => {
		const onNewItem = vi.fn();
		renderHome({ items: makeFeed({ items: [], closed: [], closedCount: 0 }), onNewItem });
		const progress = document.querySelector<HTMLElement>("[data-bot-home-progress]")!;
		expect(progress).not.toBeNull();
		fireEvent.click(within(progress).getByRole("button", { name: "New item" }));
		expect(onNewItem).toHaveBeenCalledTimes(1);
		cleanup();

		let serverItem: BotItemDetail = {
			no: 7,
			title: "Initial title",
			status: "in_progress",
			links: ["https://example.com/old"],
			body: "Old details",
			notes: [],
			createdAt: 1_000,
			updatedAt: 1_000,
		};
		const loadItem = vi.fn(async () => ({ item: { ...serverItem }, questions: [] }));
		const updateItem = vi.fn(async (_botId, _no, patch) => {
			serverItem = { ...serverItem, ...patch };
			return { ...serverItem };
		});
		let openNo: number | null = 7;
		const onClose = vi.fn(() => {
			openNo = null;
		});

		const view = render(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={openNo}
				loadItem={loadItem}
				updateItem={updateItem}
				onClose={onClose}
			/>,
		);
		await waitFor(() => expect(screen.getByText("Old details")).toBeTruthy());

		// Open Edit, press Escape without editing, then reopen the same item: it opens in view mode, not the edit form.
		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-menu]")!);
		fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
		expect(document.querySelector("[data-bot-item-form='edit']")).not.toBeNull();
		await settled();
		await pressEscape();
		expect(onClose).toHaveBeenCalledTimes(1);

		view.rerender(
			<BotItemDrawer botId="b1" botName="Pika Dev" itemNo={null} loadItem={loadItem} updateItem={updateItem} onClose={onClose} />,
		);
		view.rerender(
			<BotItemDrawer botId="b1" botName="Pika Dev" itemNo={7} loadItem={loadItem} updateItem={updateItem} onClose={onClose} />,
		);
		await waitFor(() => expect(screen.getByText("Old details")).toBeTruthy());
		expect(document.querySelector("[data-bot-item-form='edit']")).toBeNull();

		// Now open Edit again and only fix the title while the Bot marks the item Done on the server meanwhile.
		fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-menu]")!);
		fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
		serverItem = { ...serverItem, status: "done", closedAt: 2_000 };

		fireEvent.change(document.querySelector<HTMLInputElement>("[data-bot-item-form-title]")!, {
			target: { value: "Fixed title" },
		});
		await act(async () => {
			fireEvent.click(document.querySelector<HTMLElement>("[data-bot-item-form-save]")!);
		});

		// PATCH contains ONLY `title` — never overwrites the Bot's `done` status or untouched body/links.
		expect(updateItem).toHaveBeenCalledWith("b1", 7, { title: "Fixed title" });
		await waitFor(() => expect(document.querySelector("[data-bot-item-status-select]")?.textContent).toContain("Done"));
	});

	it("marks an item with an open question", () => {
		const now = 1_796_649_300_000;
		const item15 = makeSummary(15, { title: "发布说明补充已知问题", status: "in_progress" });
		const item14 = makeSummary(14, { title: "Fix webhook replay window", status: "in_progress" });
		const item11 = makeSummary(11, { title: "Wait on QA sign-off", status: "waiting", note: "Waiting on Windows trace" });
		const openQuestion: AttentionItem = {
			id: "ask_item_15",
			itemId: "ask_item_15",
			kind: "bot_question",
			source: "conv",
			state: "open",
			priority: "high",
			attentionSeq: 10,
			projRev: 1,
			botId: "b1",
			convId: "cc_home",
			title: "wrangler 4.61 导致异步测试时钟前进，先怎么处理？",
			item: { no: 15, title: "发布说明补充已知问题" },
			questions: [
				{
					question: "wrangler 4.61 导致异步测试时钟前进，先怎么处理？",
					options: [{ label: "固定在 4.60" }, { label: "升级到 4.61" }],
				},
			],
			createdAt: now - 60_000,
			updatedAt: now - 60_000,
		};
		const deletedItemQuestion: AttentionItem = {
			...openQuestion,
			id: "ask_item_99",
			itemId: "ask_item_99",
			item: { no: 99 },
		};
		expect(needTitle(normalizeNeed(openQuestion))).toBe("#15 发布说明补充已知问题");
		expect(needTitle(normalizeNeed(deletedItemQuestion))).toBe("Item #99");

		const feed: BotAttentionFeed = {
			items: [openQuestion],
			loading: false,
			error: null,
			unsupported: false,
			refresh: vi.fn(),
		};
		const needs = selectBotNeeds(feed, bot, []);
		const itemsFeed = makeFeed({ items: [item15, item14, item11] });

		renderHome({ items: itemsFeed, needs });

		// Bot Home: #15 carries the amber dot before its age; #14 and #11 do not.
		expect(document.querySelector('[data-bot-home-item-asks="15"]')).not.toBeNull();
		expect(document.querySelector('[data-bot-home-item-asks="14"]')).toBeNull();
		expect(document.querySelector('[data-bot-home-item-asks="11"]')).toBeNull();
		// Needs you names the question by its item number and title.
		expect(document.querySelector('[data-bot-need-toggle="ask_item_15"]')?.textContent).toContain("#15 发布说明补充已知问题");

		cleanup();

		// Board: #15 card carries the amber dot; #14 does not.
		render(
			<BotBoard
				botId="b1"
				botName="Pika Dev"
				items={itemsFeed}
				activity={selectBotActivity(bot, [], [])}
				askingItemNos={new Set([15])}
				onOpenItem={vi.fn()}
				onNewItem={vi.fn()}
			/>,
		);
		expect(document.querySelector('[data-bot-board-card-asks="15"]')).not.toBeNull();
		expect(document.querySelector('[data-bot-board-card-asks="14"]')).toBeNull();
	});

	it("answers the question in the drawer", async () => {
		const now = 1_796_649_300_000;
		const detail: BotItemDetail = {
			no: 15,
			title: "发布说明补充已知问题",
			status: "in_progress",
			links: [],
			body: "核对桌面端 QA 反馈并补齐已知问题说明。",
			notes: [{ at: now - 120_000, by: "bot", convId: "cc_home", status: "in_progress", text: "Started notes draft" }],
			createdAt: now - 300_000,
			updatedAt: now - 60_000,
		};
		const openQuestion: AttentionItem = {
			id: "ask_drawer_open",
			itemId: "ask_drawer_open",
			kind: "bot_question",
			source: "conv",
			state: "open",
			priority: "high",
			attentionSeq: 15,
			projRev: 1,
			botId: "b1",
			convId: "cc_home",
			title: "Attach Windows trace?",
			item: { no: 15, title: detail.title },
			questions: [
				{
					question: "Attach Windows trace?",
					options: [{ label: "Summary only" }, { label: "Full trace" }],
				},
			],
			createdAt: now - 60_000,
			updatedAt: now - 60_000,
		};
		const earlierQuestion: AttentionItem = {
			id: "ask_drawer_earlier",
			itemId: "ask_drawer_earlier",
			kind: "bot_question",
			source: "conv",
			state: "resolved",
			priority: "normal",
			attentionSeq: 4,
			projRev: 2,
			botId: "b1",
			convId: "cc_home",
			title: "Hold rc2 until desktop QA signs off?",
			item: { no: 15, title: detail.title },
			questions: [
				{
					question: "Hold rc2 until desktop QA signs off?",
					options: [{ label: "Hold rc2" }, { label: "Tag anyway" }],
				},
			],
			answers: ["Hold rc2"],
			answeredFrom: "bot_home",
			delivery: "delivered",
			createdAt: now - 240_000,
			updatedAt: now - 200_000,
			resolvedAt: now - 200_000,
		};
		const answeredPending: AttentionItem = {
			...openQuestion,
			state: "resolved",
			attentionSeq: 16,
			answers: ["Summary only"],
			answeredFrom: "item",
			delivery: "pending",
			resolvedAt: now,
		};
		const answeredDelivered: AttentionItem = { ...answeredPending, delivery: "delivered" };

		let currentQuestions: AttentionItem[] = [openQuestion, earlierQuestion];
		const loadItem = vi.fn(async () => ({ item: detail, questions: currentQuestions }));
		let liveItems: AttentionItem[] = [openQuestion];
		const listeners = new Set<(event: AttentionUpdated) => void>();
		const onAttentionUpdated = (fn: (event: AttentionUpdated) => void) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		};
		const onResolveAttention = vi.fn(async (_id: string, _req: AttentionResolveRequest) => {
			liveItems = [];
			currentQuestions = [answeredPending, earlierQuestion];
			return { ok: true, attentionSeq: 16, item: answeredPending };
		});

		const makeAttention = (): BotAttentionFeed => ({
			items: liveItems,
			loading: false,
			error: null,
			unsupported: false,
			refresh: vi.fn(),
		});

		const view = render(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={15}
				loadItem={loadItem}
				updateItem={vi.fn(async () => detail)}
				attention={makeAttention()}
				onAttentionUpdated={onAttentionUpdated}
				onResolveAttention={onResolveAttention}
				onClose={vi.fn()}
			/>,
		);

		await waitFor(() => expect(document.querySelector('[data-bot-item-question="ask_drawer_open"]')).not.toBeNull());
		// Earlier closed question with its answer stands under Questions.
		const earlierSection = document.querySelector<HTMLElement>("[data-bot-item-questions]")!;
		expect(earlierSection).not.toBeNull();
		expect(earlierSection.textContent).toContain("Hold rc2 until desktop QA signs off?");
		expect(earlierSection.textContent).toContain("Hold rc2");
		expect(earlierSection.textContent).toContain("Answered in Bot Home");

		// Select option and send answer from the item drawer (`from: "item"`).
		const openCard = document.querySelector<HTMLElement>('[data-bot-item-question="ask_drawer_open"]')!;
		fireEvent.click(within(openCard).getByText("Summary only"));
		fireEvent.click(within(openCard).getByRole("button", { name: "Send answer" }));

		await waitFor(() =>
			expect(onResolveAttention).toHaveBeenCalledWith("ask_drawer_open", {
				action: "answer",
				answers: ["Summary only"],
				from: "item",
			}),
		);

		view.rerender(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={15}
				loadItem={loadItem}
				updateItem={vi.fn(async () => detail)}
				attention={makeAttention()}
				onAttentionUpdated={onAttentionUpdated}
				onResolveAttention={onResolveAttention}
				onClose={vi.fn()}
			/>,
		);

		await waitFor(() => expect(document.querySelector('[data-bot-item-question="ask_drawer_open"]')).toBeNull());
		const answeredRow = document.querySelector<HTMLElement>('[data-bot-item-earlier-question="ask_drawer_open"]')!;
		expect(answeredRow).not.toBeNull();
		expect(answeredRow.textContent).toContain("Answered on the item");
		expect(answeredRow.textContent).toContain("Sending");

		// Delivery settles via attention_updated (same attentionSeq) -> reloads item questions and clears Sending.
		currentQuestions = [answeredDelivered, earlierQuestion];
		act(() => {
			for (const listener of listeners) {
				listener({
					type: "attention_updated",
					attentionSeq: 16,
					updatedAt: now + 2_000,
					itemId: "ask_drawer_open",
					kind: "bot_question",
					state: "resolved",
				});
			}
		});
		await waitFor(() => expect(document.querySelector('[data-bot-item-earlier-question="ask_drawer_open"]')?.textContent).not.toContain("Sending"));
	});

	it("handles 409 in the drawer with unsent words, keeping the owner's text beside the winning answer", async () => {
		const now = 1_796_649_300_000;
		const device = createMemoryDevice();
		const outbox = new Outbox(device);
		const drafts = new MessageDrafts(outbox);
		const stop = drafts.connect();
		await drafts.ready();

		const detail: BotItemDetail = {
			no: 15,
			title: "发布说明补充已知问题",
			status: "in_progress",
			links: [],
			body: "核对桌面端 QA 反馈。",
			notes: [],
			createdAt: now - 300_000,
			updatedAt: now - 60_000,
		};
		const openQuestion: AttentionItem = {
			id: "ask_drawer_409",
			itemId: "ask_drawer_409",
			kind: "bot_question",
			source: "conv",
			state: "open",
			priority: "high",
			attentionSeq: 20,
			projRev: 1,
			botId: "b1",
			convId: "cc_home",
			title: "Attach Windows trace?",
			item: { no: 15, title: detail.title },
			questions: [{ question: "Attach Windows trace?", options: [{ label: "Summary only" }, { label: "Full trace" }] }],
			createdAt: now - 60_000,
			updatedAt: now - 60_000,
		};
		const winner: AttentionItem = {
			...openQuestion,
			state: "resolved",
			answers: ["Summary only"],
			answeredFrom: "phone",
			delivery: "delivered",
			resolvedAt: now,
		};
		const onResolveAttention = vi.fn(async () => {
			throw new ApiError(409, "already answered", { error: "already_answered", details: { item: winner } });
		});
		const onForget = vi.fn();

		render(
			<MessageDraftsContext.Provider value={drafts}>
				<BotItemDrawer
					botId="b1"
					botName="Pika Dev"
					itemNo={15}
					loadItem={vi.fn(async () => ({ item: detail, questions: [openQuestion] }))}
					updateItem={vi.fn(async () => detail)}
					attention={{
						items: [openQuestion],
						loading: false,
						error: null,
						unsupported: false,
						refresh: vi.fn(),
						forget: onForget,
					}}
					onResolveAttention={onResolveAttention}
					onClose={vi.fn()}
				/>
			</MessageDraftsContext.Provider>,
		);

		await waitFor(() => expect(document.querySelector('[data-bot-item-question="ask_drawer_409"]')).not.toBeNull());
		const otherInput = document.querySelector<HTMLTextAreaElement>(
			'[data-bot-item-question="ask_drawer_409"] [data-ask-user-other-input="0"]',
		)!;
		fireEvent.change(otherInput, { target: { value: "Attach trace after QA finishes" } });
		fireEvent.click(within(document.querySelector<HTMLElement>('[data-bot-item-question="ask_drawer_409"]')!).getByRole("button", { name: "Send answer" }));

		await waitFor(() => expect(document.querySelector('[data-bot-item-question="ask_drawer_409"]')?.textContent).toContain("Already answered"));
		const card = document.querySelector<HTMLElement>('[data-bot-item-question="ask_drawer_409"]')!;
		expect(card.textContent).toContain("Summary only");
		expect(card.textContent).toContain("Answered on the phone");
		expect(card.textContent).toContain("Your answer was not sent");
		expect(card.textContent).toContain("Attach trace after QA finishes");
		expect(within(card).getByRole("button", { name: "Copy" })).toBeTruthy();

		fireEvent.click(within(card).getByRole("button", { name: "Dismiss" }));
		expect(onForget).toHaveBeenCalledWith("ask_drawer_409");

		stop();
		drafts.dispose();
		outbox.dispose();
	});

	it("does not show an answered question as open when closing and reopening before detail reloads or if reload fails", async () => {
		const now = 1_796_649_300_000;
		const detail: BotItemDetail = {
			no: 15,
			title: "Fix replay window",
			status: "in_progress",
			links: [],
			body: "Keep 300s replay margin.",
			notes: [],
			createdAt: now - 300_000,
			updatedAt: now - 60_000,
		};
		const openQuestion: AttentionItem = {
			id: "ask_reopen",
			itemId: "ask_reopen",
			kind: "bot_question",
			source: "conv",
			state: "open",
			priority: "high",
			attentionSeq: 21,
			projRev: 1,
			botId: "b1",
			convId: "cc_home",
			title: "Ship in rc2?",
			item: { no: 15, title: detail.title },
			questions: [{ question: "Ship in rc2?", options: [{ label: "Include in rc2" }, { label: "Wait for 0.12.1" }] }],
			createdAt: now - 60_000,
			updatedAt: now - 60_000,
		};
		const answeredQuestion: AttentionItem = {
			...openQuestion,
			state: "resolved",
			attentionSeq: 22,
			answers: ["Include in rc2"],
			answeredFrom: "bot_home",
			delivery: "delivered",
			resolvedAt: now,
		};
		const reloadDeferred = makeDeferred<{ item: BotItemDetail; questions: AttentionItem[] }>();
		const loadItem = vi
			.fn()
			.mockResolvedValueOnce({ item: detail, questions: [openQuestion] })
			.mockReturnValueOnce(reloadDeferred.promise);

		const openFeed: BotAttentionFeed = {
			items: [openQuestion],
			loading: false,
			error: null,
			unsupported: false,
			refresh: vi.fn(),
		};
		const resolvedFeed: BotAttentionFeed = {
			items: [answeredQuestion],
			loading: false,
			error: null,
			unsupported: false,
			refresh: vi.fn(),
		};

		const view = render(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={15}
				loadItem={loadItem}
				updateItem={vi.fn(async () => detail)}
				attention={openFeed}
				onClose={vi.fn()}
			/>,
		);
		await waitFor(() => expect(document.querySelector('[data-bot-item-question="ask_reopen"]')).not.toBeNull());

		// Close drawer, answer in Bot Home (feed now marks it resolved), and reopen while detail reload is still pending/fails.
		view.rerender(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={null}
				loadItem={loadItem}
				updateItem={vi.fn(async () => detail)}
				attention={resolvedFeed}
				onClose={vi.fn()}
			/>,
		);
		view.rerender(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={15}
				loadItem={loadItem}
				updateItem={vi.fn(async () => detail)}
				attention={resolvedFeed}
				onClose={vi.fn()}
			/>,
		);

		// Live feed is ready, so stale detailOpenQuestion must NOT show as open!
		expect(document.querySelector('[data-bot-item-question="ask_reopen"]')).toBeNull();
		expect(document.querySelector('[data-bot-item-earlier-question="ask_reopen"]')?.textContent).toContain("Include in rc2");

		// Even if the reload fails, the answered question stays closed.
		await act(async () => {
			reloadDeferred.reject(new Error("HTTP 503"));
			await Promise.resolve();
		});
		expect(document.querySelector('[data-bot-item-question="ask_reopen"]')).toBeNull();
	});

	it("ignores a late question reply after switching items, and shows a toast when a send fails after closing", async () => {
		const now = 1_796_649_300_000;
		const detail15: BotItemDetail = {
			no: 15,
			title: "Item fifteen",
			status: "in_progress",
			links: [],
			body: "Body 15",
			notes: [],
			createdAt: now - 300_000,
			updatedAt: now - 60_000,
		};
		const detail14: BotItemDetail = {
			no: 14,
			title: "Item fourteen",
			status: "planned",
			links: [],
			body: "Body 14",
			notes: [],
			createdAt: now - 300_000,
			updatedAt: now - 60_000,
		};
		const q15: AttentionItem = {
			id: "ask_item15_late",
			itemId: "ask_item15_late",
			kind: "bot_question",
			source: "conv",
			state: "open",
			priority: "high",
			attentionSeq: 30,
			projRev: 1,
			botId: "b1",
			convId: "cc_home",
			title: "Question on fifteen?",
			item: { no: 15, title: detail15.title },
			questions: [{ question: "Question on fifteen?", options: [{ label: "Yes 15" }, { label: "No 15" }] }],
			createdAt: now - 60_000,
			updatedAt: now - 60_000,
		};
		const q15Answered: AttentionItem = {
			...q15,
			state: "resolved",
			answers: ["Yes 15"],
			answeredFrom: "item",
			delivery: "delivered",
			resolvedAt: now,
		};
		const loadItem = vi.fn(async (_botId: string, no: number) =>
			no === 15 ? { item: detail15, questions: [q15] } : { item: detail14, questions: [] },
		);

		// Part 1: switch from item 15 to item 14 while send is running -> late success must NOT put q15 into item 14.
		const resolveSuccess = makeDeferred<{ ok: true; item: AttentionItem }>();
		const onResolve1 = vi.fn(() => resolveSuccess.promise);
		const view = render(
			<AppToastProvider>
				<BotItemDrawer
					botId="b1"
					botName="Pika Dev"
					itemNo={15}
					loadItem={loadItem}
					updateItem={vi.fn(async () => detail15)}
					attention={{ items: [q15], loading: false, error: null, unsupported: false, refresh: vi.fn() }}
					onResolveAttention={onResolve1}
					onClose={vi.fn()}
				/>
			</AppToastProvider>,
		);
		await waitFor(() => expect(document.querySelector('[data-bot-item-question="ask_item15_late"]')).not.toBeNull());
		fireEvent.click(within(document.querySelector<HTMLElement>('[data-bot-item-question="ask_item15_late"]')!).getByText("Yes 15"));
		fireEvent.click(within(document.querySelector<HTMLElement>('[data-bot-item-question="ask_item15_late"]')!).getByRole("button", { name: "Send answer" }));

		// Switch drawer to item 14 while reply is in flight.
		view.rerender(
			<AppToastProvider>
				<BotItemDrawer
					botId="b1"
					botName="Pika Dev"
					itemNo={14}
					loadItem={loadItem}
					updateItem={vi.fn(async () => detail14)}
					attention={{ items: [q15], loading: false, error: null, unsupported: false, refresh: vi.fn() }}
					onResolveAttention={onResolve1}
					onClose={vi.fn()}
				/>
			</AppToastProvider>,
		);
		await waitFor(() => expect(screen.getByText("Body 14")).toBeTruthy());

		await act(async () => {
			resolveSuccess.resolve({ ok: true, item: q15Answered });
			await Promise.resolve();
		});
		expect(document.querySelector('[data-bot-item-earlier-question="ask_item15_late"]')).toBeNull();
		expect(document.body.textContent).not.toContain("Question on fifteen?");

		// Part 2: start send on item 15, close drawer before it fails -> shows error toast.
		const resolveFail = makeDeferred<{ ok: true; item: AttentionItem }>();
		const onResolve2 = vi.fn(() => resolveFail.promise);
		view.rerender(
			<AppToastProvider>
				<BotItemDrawer
					botId="b1"
					botName="Pika Dev"
					itemNo={15}
					loadItem={loadItem}
					updateItem={vi.fn(async () => detail15)}
					attention={{ items: [q15], loading: false, error: null, unsupported: false, refresh: vi.fn() }}
					onResolveAttention={onResolve2}
					onClose={vi.fn()}
				/>
			</AppToastProvider>,
		);
		await waitFor(() => expect(document.querySelector('[data-bot-item-question="ask_item15_late"]')).not.toBeNull());
		fireEvent.click(within(document.querySelector<HTMLElement>('[data-bot-item-question="ask_item15_late"]')!).getByText("Yes 15"));
		fireEvent.click(within(document.querySelector<HTMLElement>('[data-bot-item-question="ask_item15_late"]')!).getByRole("button", { name: "Send answer" }));

		view.rerender(
			<AppToastProvider>
				<BotItemDrawer
					botId="b1"
					botName="Pika Dev"
					itemNo={null}
					loadItem={loadItem}
					updateItem={vi.fn(async () => detail15)}
					attention={{ items: [q15], loading: false, error: null, unsupported: false, refresh: vi.fn() }}
					onResolveAttention={onResolve2}
					onClose={vi.fn()}
				/>
			</AppToastProvider>,
		);

		await act(async () => {
			resolveFail.reject(new Error("Server unreachable"));
			await Promise.resolve();
		});
		await waitFor(() => expect(document.body.textContent).toContain("Not sent: Server unreachable"));
	});

	it("remounts the card when the question is replaced while the owner types so keystrokes never leak into the new question", async () => {
		const now = 1_796_649_300_000;
		const detail: BotItemDetail = {
			no: 15,
			title: "Release notes",
			status: "in_progress",
			links: [],
			body: "Draft release notes.",
			notes: [],
			createdAt: now - 300_000,
			updatedAt: now - 60_000,
		};
		const qA: AttentionItem = {
			id: "ask_replace_a",
			itemId: "ask_replace_a",
			kind: "bot_question",
			source: "conv",
			state: "open",
			priority: "high",
			attentionSeq: 40,
			projRev: 1,
			botId: "b1",
			convId: "cc_home",
			title: "First question?",
			item: { no: 15, title: detail.title },
			questions: [{ question: "First question?", options: [] }],
			createdAt: now - 60_000,
			updatedAt: now - 60_000,
		};
		const qB: AttentionItem = {
			...qA,
			id: "ask_replace_b",
			itemId: "ask_replace_b",
			attentionSeq: 41,
			title: "Second replacement question?",
			questions: [{ question: "Second replacement question?", options: [] }],
		};

		const view = render(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={15}
				loadItem={vi.fn(async () => ({ item: detail, questions: [qA] }))}
				updateItem={vi.fn(async () => detail)}
				attention={{ items: [qA], loading: false, error: null, unsupported: false, refresh: vi.fn() }}
				onClose={vi.fn()}
			/>,
		);
		await waitFor(() => expect(document.querySelector('[data-bot-item-question="ask_replace_a"]')).not.toBeNull());
		const inputA = document.querySelector<HTMLTextAreaElement>('[data-bot-item-question="ask_replace_a"] [data-ask-user-text-input="0"]')!;
		inputA.focus();
		fireEvent.change(inputA, { target: { value: "Half typed for A" } });
		expect(document.activeElement).toBe(inputA);

		// Bot replaces question A with question B on the same item.
		view.rerender(
			<BotItemDrawer
				botId="b1"
				botName="Pika Dev"
				itemNo={15}
				loadItem={vi.fn(async () => ({ item: detail, questions: [qB] }))}
				updateItem={vi.fn(async () => detail)}
				attention={{ items: [qB], loading: false, error: null, unsupported: false, refresh: vi.fn() }}
				onClose={vi.fn()}
			/>,
		);
		await waitFor(() => expect(document.querySelector('[data-bot-item-question="ask_replace_b"]')).not.toBeNull());
		const inputB = document.querySelector<HTMLTextAreaElement>('[data-bot-item-question="ask_replace_b"] [data-ask-user-text-input="0"]')!;
		// Distinct DOM node (remounted via key), empty value, and focus is NOT silently kept in inputB.
		expect(inputB).not.toBe(inputA);
		expect(inputB.value).toBe("");
		expect(document.activeElement).not.toBe(inputB);
	});

	it("clears the amber dot when the question closes and shows the question text in View resolved", () => {
		const now = 1_796_649_300_000;
		const item15 = makeSummary(15, { title: "发布说明补充已知问题", status: "in_progress" });
		const openQuestion: AttentionItem = {
			id: "ask_dot_close",
			itemId: "ask_dot_close",
			kind: "bot_question",
			source: "conv",
			state: "open",
			priority: "high",
			attentionSeq: 50,
			projRev: 1,
			botId: "b1",
			convId: "cc_home",
			title: "Should the replay-window fix ship in rc2?",
			item: { no: 15, title: item15.title },
			questions: [
				{
					question: "Should the replay-window fix ship in rc2?",
					options: [{ label: "Include in rc2" }, { label: "Wait for 0.12.1" }],
				},
			],
			createdAt: now - 60_000,
			updatedAt: now - 60_000,
		};
		const resolvedQuestion: AttentionItem = {
			...openQuestion,
			state: "resolved",
			attentionSeq: 51,
			answers: ["Include in rc2"],
			answeredFrom: "bot_home",
			delivery: "delivered",
			resolvedAt: now,
		};
		const itemsFeed = makeFeed({ items: [item15] });
		const openFeed: BotAttentionFeed = { items: [openQuestion], loading: false, error: null, unsupported: false, refresh: vi.fn() };
		const closedFeed: BotAttentionFeed = { items: [resolvedQuestion], loading: false, error: null, unsupported: false, refresh: vi.fn() };

		const view = renderHome({ items: itemsFeed, needs: selectBotNeeds(openFeed, bot, []), resolvedNeeds: [] });
		expect(document.querySelector('[data-bot-home-item-asks="15"]')).not.toBeNull();

		view.rerender({
			needs: selectBotNeeds(closedFeed, bot, []),
			resolvedNeeds: [normalizeNeed(resolvedQuestion)],
		});

		// Amber dot disappears immediately when the question closes.
		expect(document.querySelector('[data-bot-home-item-asks="15"]')).toBeNull();

		// View resolved shows item #15 title, the question text itself, AND the answer!
		fireEvent.click(screen.getByRole("button", { name: "View resolved" }));
		const resolvedList = document.querySelector<HTMLElement>("[data-bot-needs-resolved]")!;
		expect(resolvedList.textContent).toContain("#15 发布说明补充已知问题");
		expect(resolvedList.textContent).toContain("Should the replay-window fix ship in rc2?");
		expect(resolvedList.textContent).toContain("Include in rc2");
		expect(resolvedList.textContent).toContain("Answered in Bot Home");
	});
});
