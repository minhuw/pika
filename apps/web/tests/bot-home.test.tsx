// @vitest-environment jsdom
import { createMemoryDevice, Outbox } from "@pika/outbox";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ComponentProps, useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudBotAutomation, CloudBotRecord, CloudBotWebhook } from "../src/lib/api";
import type { BotRunRecord } from "../src/nodes/contract";
import { MessageDrafts, MessageDraftsContext } from "../src/nodes/message-drafts";
import type { BotAutomationsTabProps } from "../src/nodes/workspace/bots/BotAutomationsTab";
import { BotHomePane } from "../src/nodes/workspace/bots/BotHomePane";
import type { BotIdentityTabProps } from "../src/nodes/workspace/bots/BotIdentityTab";
import { BotSettingsDrawer } from "../src/nodes/workspace/bots/BotSettingsDrawer";
import type { BotActivity, BotNeedItem, BotNeedsView, BotSettingsTarget, ControlledAgent } from "../src/nodes/workspace/bots/botActivity";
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
const automation: CloudBotAutomation = {
	id: "auto1",
	botId: "b1",
	name: "Staging digest",
	prompt: "Look at staging",
	triggerKind: "cron",
	scheduleSpec: "0 9 * * *",
	enabled: true,
	createdAt: 1,
	updatedAt: 1,
};
const webhook: CloudBotWebhook = {
	id: "hook1",
	botId: "b1",
	name: "GitHub push",
	provider: "github",
	enabled: true,
	createdAt: 1,
	updatedAt: 1,
};
const idle: BotActivity = { conversations: [], agents: [], workingCount: 0, workingAgentCount: 0, face: "idle" };

let seq = 0;
const need = (kind: string, over: Partial<BotNeedItem> = {}): BotNeedItem => {
	seq += 1;
	return { itemId: `need-${seq}`, botId: "b1", kind, open: true, state: "open", metadata: {}, createdAt: seq, ...over };
};
const ready = (items: BotNeedItem[]): BotNeedsView => ({ items, count: items.length, complete: true, loading: false, error: null });

type PaneProps = ComponentProps<typeof BotHomePane>;
const paneProps = (over: Partial<PaneProps> = {}): PaneProps => ({
	bot,
	slotIndex: 0,
	activity: idle,
	needs: ready([]),
	resolvedNeeds: [],
	conversations: [],
	runs: [],
	automations: [automation],
	webhooks: [],
	projectIds: [],
	onOpenConversation: vi.fn(),
	onOpenAgent: vi.fn(),
	onResolveNeed: vi.fn(async () => {}),
	onRunAutomation: vi.fn(async () => {}),
	onOpenSettings: vi.fn(),
	...over,
});
const pane = (over: Partial<PaneProps> = {}) => {
	const props = paneProps(over);
	const element = (next: Partial<PaneProps> = {}) => (
		<MemoryRouter>
			<BotHomePane {...props} {...next} />
		</MemoryRouter>
	);
	const view = render(element());
	return { props, rerender: (next: Partial<PaneProps>) => view.rerender(element(next)) };
};
/** The live feed: a resolved item leaves it. */
function Live({ items, props }: { items: BotNeedItem[]; props: PaneProps }) {
	const [open, setOpen] = useState(items);
	return (
		<BotHomePane
			{...props}
			needs={ready(open)}
			onResolveNeed={async (id, action, text) => {
				await props.onResolveNeed(id, action, text);
				setOpen((prev) => prev.filter((item) => item.itemId !== id));
			}}
		/>
	);
}
const livePane = (items: BotNeedItem[], over: Partial<PaneProps> = {}) => {
	const props = paneProps(over);
	render(
		<MemoryRouter>
			<Live items={items} props={props} />
		</MemoryRouter>,
	);
	return props;
};

const row = (item: BotNeedItem) => document.querySelector<HTMLElement>(`[data-bot-need-row="${item.itemId}"]`)!;
const toggle = (item: BotNeedItem) => document.querySelector<HTMLElement>(`[data-bot-need-toggle="${item.itemId}"]`)!;
const body = (item: BotNeedItem) => within(document.querySelector<HTMLElement>(`[data-bot-need-body="${item.itemId}"]`)!);
const quick = (item: BotNeedItem) => document.querySelector<HTMLElement>(`[data-bot-need-quick="${item.itemId}"]`);
const labels = (item: BotNeedItem) =>
	body(item)
		.getAllByRole("button")
		.map((button) => button.textContent);
const press = async (element: HTMLElement) => {
	await act(async () => {
		fireEvent.click(element);
	});
};

beforeEach(() => {
	localStorage.clear();
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("Needs you", () => {
	it("opens no row by itself, one at a time, and offers only what the kind really does", async () => {
		const items = [
			need("bot_need", {
				title: "Merge it",
				body: "Tests pass",
				metadata: { needKind: "approval", workerBranch: "bot/x", url: "https://git.example/pr/1" },
			}),
			need("host_approval", {
				title: "Approve cloud_mcp_call",
				toolName: "cloud_mcp_call",
				targetSummary: "Call remote MCP github/create_pull_request",
				convId: "c1",
			}),
			need("bot_memory_proposal", { title: "Remember this" }),
			need("bot_paused", { title: "Budget reached" }),
		];
		const [report, approval, memory, notice] = items as [BotNeedItem, BotNeedItem, BotNeedItem, BotNeedItem];
		const { props } = pane({ needs: ready(items) });
		expect(document.querySelector("[data-bot-need-body]")).toBeNull();

		await press(toggle(report));
		expect(labels(report)).toEqual(["Resolve", "Dismiss"]);
		expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
		expect(row(report).textContent).toContain("bot/x");
		expect(
			body(report)
				.getByRole("link", { name: /git\.example/ })
				.getAttribute("href"),
		).toBe("https://git.example/pr/1");

		await press(toggle(approval));
		await waitFor(() => expect(document.querySelectorAll("[data-bot-need-body]")).toHaveLength(1));
		expect(labels(approval)).toEqual(["Approve", "Deny", "Open run"]);
		expect(toggle(approval).textContent).toContain("Call remote MCP github/create_pull_request");
		expect(toggle(approval).textContent).not.toContain("Approve cloud_mcp_call");
		await press(body(approval).getByRole("button", { name: "Deny" }));
		expect(props.onResolveNeed).toHaveBeenCalledWith(approval.itemId, "deny", undefined);

		await press(toggle(memory));
		expect(labels(memory)).toEqual(["Accept", "Dismiss"]);
		await press(toggle(notice));
		expect(labels(notice)).toEqual(["Dismiss"]);
		// A decision is never one press away in a closed row.
		expect([quick(report), quick(approval), quick(memory)]).toEqual([null, null, null]);
	});

	it("shows no link that is not http", async () => {
		const item = need("bot_need", { title: "Odd link", metadata: { url: "javascript:alert(1)" } });
		pane({ needs: ready([item]) });
		await press(toggle(item));
		expect(body(item).queryByRole("link")).toBeNull();
	});

	it("keeps the answer when sending fails, also when the row moves and the pane is mounted again", async () => {
		const drafts = new MessageDrafts(new Outbox(createMemoryDevice()));
		const stopDrafts = drafts.connect();
		await drafts.ready();
		const first = need("bot_need", { title: "First" });
		const question = need("bot_question", { title: "Which branch?" });
		const onResolveNeed = vi.fn(async () => {
			throw new Error("Conversation is released");
		});
		const props = paneProps({ needs: ready([first, question]), onResolveNeed });
		const renderWithDrafts = (next: Partial<PaneProps> = {}) => (
			<MemoryRouter>
				<MessageDraftsContext.Provider value={drafts}>
					<BotHomePane {...props} {...next} />
				</MessageDraftsContext.Provider>
			</MemoryRouter>
		);
		const view = render(renderWithDrafts());
		const questionDraft = () =>
			document.querySelector<HTMLTextAreaElement>(`[data-bot-need-body="${question.itemId}"] [data-ask-user-text-input="0"]`)!;

		await press(toggle(question));
		expect((body(question).getByRole("button", { name: "Send answer" }) as HTMLButtonElement).disabled).toBe(true);
		fireEvent.change(questionDraft(), { target: { value: "main, please" } });
		await press(body(question).getByRole("button", { name: "Send answer" }));
		expect(onResolveNeed).toHaveBeenCalledWith(question.itemId, "answer", { answers: ["main, please"], from: "bot_home" });
		expect(row(question).querySelector("[role=alert]")?.textContent).toContain("Conversation is released");
		expect(questionDraft().value).toBe("main, please");

		view.rerender(renderWithDrafts({ needs: ready([question]) }));
		expect(questionDraft().value).toBe("main, please");
		view.unmount();

		render(renderWithDrafts({ needs: ready([question]) }));
		await press(toggle(question));
		expect(questionDraft().value).toBe("main, please");
		stopDrafts();
		drafts.dispose();
	});

	it("runs a failed schedule again and then resolves the row", async () => {
		const failed = need("bot_failure", { title: "Automation auto1 failed", metadata: { automationId: "auto1" } });
		const calls: string[] = [];
		livePane([failed], {
			onRunAutomation: async (id) => void calls.push(`run ${id}`),
			onResolveNeed: async (id, action) => void calls.push(`${action} ${id}`),
		});
		expect(toggle(failed).textContent).toContain("Staging digest failed");
		await press(within(quick(failed)!).getByRole("button", { name: "Run again" }));
		expect(calls).toEqual(["run auto1", `resolve ${failed.itemId}`]);
		await waitFor(() => expect(document.querySelector("[data-bot-need-list]")).toBeNull());
		expect(screen.queryByText("Needs you")).toBeNull();
	});

	it("opens the row with the error when the run does not start, and never starts it twice when only closing failed", async () => {
		const failed = need("bot_failure", { metadata: { automationId: "auto1" } });
		const onRunAutomation = vi.fn(async () => {});
		onRunAutomation.mockRejectedValueOnce(new Error("Pause is draining"));
		const onResolveNeed = vi.fn(async () => {
			throw new Error("Offline");
		});
		pane({ needs: ready([failed]), onRunAutomation, onResolveNeed });
		await press(within(quick(failed)!).getByRole("button", { name: "Run again" }));
		expect(onResolveNeed).not.toHaveBeenCalled();
		expect(toggle(failed).getAttribute("aria-expanded")).toBe("true");
		expect(row(failed).querySelector("[role=alert]")?.textContent).toBe("Pause is draining");

		await press(body(failed).getByRole("button", { name: "Run again" }));
		expect(onRunAutomation).toHaveBeenCalledTimes(2);
		expect(row(failed).querySelector("[role=alert]")?.textContent).toContain("The run has started");
		expect(labels(failed)).toEqual(["Dismiss"]);
	});

	it("never offers to run a webhook failure again, nor a schedule of a paused bot", async () => {
		const hook = need("bot_failure", { title: "Webhook failed", convId: "c9", metadata: { webhookId: "hook1", automationId: "auto1" } });
		const schedule = need("bot_failure", { metadata: { automationId: "auto1" } });
		const { props, rerender } = pane({ needs: ready([hook]) });
		await press(toggle(hook));
		expect(labels(hook)).toEqual(["Dismiss", "Open run"]);
		await press(body(hook).getByRole("button", { name: "Open run" }));
		expect(props.onOpenConversation).toHaveBeenCalledWith("c9");
		rerender({ needs: ready([schedule]), bot: { ...bot, paused: true } });
		expect(screen.queryByRole("button", { name: "Run again" })).toBeNull();
	});

	it("offers no Run again for a look_around, by its record or by the report, nor for an unknown automation", async () => {
		const look: CloudBotAutomation = { ...automation, id: "look1", name: "Look around", triggerKind: "look_around" };
		const byRecord = need("bot_failure", { convId: "c7", metadata: { sourceKind: "schedule", automationId: "look1" } });
		const byReport = need("bot_failure", { metadata: { automationId: "auto1", triggerKind: "look_around" } });
		const unknown = need("bot_failure", { metadata: { sourceKind: "schedule", automationId: "elsewhere" } });
		pane({ needs: ready([byRecord, byReport, unknown]), automations: [automation, look] });
		expect(screen.queryByRole("button", { name: "Run again" })).toBeNull();
		await press(toggle(byRecord));
		expect(labels(byRecord)).toEqual(["Dismiss", "Open run"]);
		await press(toggle(byReport));
		expect(labels(byReport)).toEqual(["Dismiss"]);
		await press(toggle(unknown));
		expect(labels(unknown)).toEqual(["Dismiss"]);
	});

	it("moves the focus to the next row after a decision, and holds the order while it is in the list", async () => {
		const [a, b, c] = [need("bot_need", { title: "A" }), need("bot_need", { title: "B" }), need("bot_need", { title: "C" })];
		livePane([a, b, c]);
		await press(toggle(b));
		const resolve = body(b).getByRole("button", { name: "Resolve" });
		resolve.focus();
		await press(resolve);
		await waitFor(() => expect(document.activeElement).toBe(toggle(c)));
		cleanup();

		const { rerender } = pane({ needs: ready([b, c]) });
		act(() => toggle(b).focus());
		rerender({ needs: ready([a, b, c]) });
		const order = () => [...document.querySelectorAll<HTMLElement>("[data-bot-need-row]")].map((element) => element.dataset.botNeedRow);
		expect(order()).toEqual([b.itemId, c.itemId, a.itemId]);
		act(() => toggle(b).blur());
		expect(order()).toEqual([a.itemId, b.itemId, c.itemId]);
	});

	it("keeps the count of the server while the feed is not ready, and never claims that nothing waits", async () => {
		const item = need("bot_need", { title: "One of many" });
		const onRetryNeeds = vi.fn();
		const partial = { items: [item], count: 7, complete: false };
		const { rerender } = pane({ needs: { ...partial, loading: true, error: null }, onRetryNeeds });
		expect(screen.getByRole("img", { name: "7 waiting for you" })).toBeTruthy();
		expect(document.querySelector("[data-bot-needs-status=loading]")).not.toBeNull();
		rerender({ needs: { items: [], count: 0, complete: false, loading: false, error: "HTTP 500" }, onRetryNeeds });
		expect(document.querySelector("[data-bot-needs-status=error]")?.textContent).toContain("HTTP 500");
		await press(screen.getByRole("button", { name: "Retry" }));
		expect(onRetryNeeds).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).not.toContain("All clear");
	});

	it("keeps resolved items behind a closed disclosure", async () => {
		pane({ resolvedNeeds: [need("bot_need", { title: "Old one", open: false, state: "resolved", resolution: "Merged" })] });
		expect(screen.queryByText("Old one")).toBeNull();
		await press(screen.getByRole("button", { name: "View resolved" }));
		expect(screen.getByText("Old one")).toBeTruthy();
		expect(screen.getByText("Merged")).toBeTruthy();
	});
});

describe("the other groups", () => {
	it("opens an agent, a running conversation and the settings that a row concerns", async () => {
		const entry: ControlledAgent = {
			key: "n1\u0000a1",
			nodeId: "n1",
			nodeName: "mac",
			online: true,
			agent: makeAgent("a1", { name: "Widen the replay window" }),
			botId: "b1",
			working: true,
		};
		const conv = { id: "c1", botId: "b1", name: "GitHub main push", status: "running", logicalKey: "hook:whr_1" };
		const { props } = pane({
			activity: { conversations: [conv], agents: [entry], workingCount: 2, workingAgentCount: 1, face: "delegating" },
			conversations: [conv],
			webhooks: [webhook],
		});
		await press(screen.getByRole("button", { name: /Widen the replay window/ }));
		expect(props.onOpenAgent).toHaveBeenCalledWith("n1", "a1");
		await press(screen.getByRole("button", { name: /GitHub main push/ }));
		expect(props.onOpenConversation).toHaveBeenCalledWith("c1");
		expect(screen.queryByText("Recent")).toBeNull();

		await press(screen.getByRole("button", { name: /Staging digest/ }));
		await press(screen.getByRole("button", { name: /GitHub push/ }));
		await press(screen.getByRole("button", { name: "Add automation" }));
		await press(screen.getByRole("button", { name: "Add project" }));
		expect(vi.mocked(props.onOpenSettings).mock.calls.map(([target]) => target)).toEqual([
			{ panel: "automations", automationId: "auto1" },
			{ panel: "automations", webhookId: "hook1" },
			{ panel: "automations", create: true },
			{ panel: "identity", section: "projects" },
		]);
	});

	it("shows the three newest finished ones, and the rest on demand", async () => {
		const conversations = [1, 2, 3, 4].map((at) => ({
			id: `c${at}`,
			botId: "b1",
			name: `Chat ${at}`,
			status: at === 4 ? "error" : "idle",
			lastTurnAt: at,
		}));
		const run: BotRunRecord = {
			id: "r1",
			botId: "b1",
			triggerKind: "cron",
			permissionMode: "propose-only",
			status: "stopped",
			startedAt: 5,
			finishedAt: 6,
		};
		pane({ conversations, runs: [run] });
		const group = document.querySelector<HTMLElement>("[data-bot-home-recent]")!;
		expect(group.textContent).toMatch(/StoppedCron.*FailedChat 4.*DoneChat 3/);
		expect(group.textContent).not.toContain("Chat 2");
		await press(within(group).getByRole("button", { name: "2 more" }));
		expect(group.textContent).toContain("Chat 1");
	});

	it("tells a disabled bot from a paused one, and asks before it deletes", async () => {
		const onDelete = vi.fn(async () => {});
		const { props, rerender } = pane({ bot: { ...bot, enabled: false }, onPause: vi.fn(), onResume: vi.fn(), onDelete });
		const disabled = document.querySelector<HTMLElement>("[data-bot-home-disabled]")!;
		expect(disabled.textContent).toContain("Disabled");
		await press(within(disabled).getByRole("button", { name: "Open settings" }));
		expect(props.onOpenSettings).toHaveBeenCalledWith({ panel: "identity" });
		rerender({ bot: { ...bot, paused: true } });
		expect(document.querySelector("[data-bot-home-disabled]")).toBeNull();

		await press(screen.getByRole("button", { name: "Actions for Pika Dev" }));
		expect((await screen.findByRole("menuitem", { name: "Resume" })).textContent).toBe("Resume");
		await press(screen.getByRole("menuitem", { name: "Delete bot" }));
		expect(onDelete).not.toHaveBeenCalled();
		await press(await screen.findByRole("button", { name: "Delete bot" }));
		expect(onDelete).toHaveBeenCalledTimes(1);
	});
});

describe("BotSettingsDrawer", () => {
	const identity: BotIdentityTabProps = { bot, onUpdateBot: async () => {}, onDeleteBot: async () => {} };
	const issued = "shown-once";
	const automations: BotAutomationsTabProps = {
		bot,
		automations: [automation],
		webhooks: [webhook],
		deliveriesByWebhook: new Map(),
		onCreateAutomation: async () => {},
		onUpdateAutomation: async () => {},
		onDeleteAutomation: async () => {},
		onCreateWebhook: async () => ({ webhook, secret: issued }),
		onUpdateWebhook: async () => {},
		onDeleteWebhook: async () => {},
		onRotateWebhook: async () => ({ webhook, secret: issued }),
		onLoadDeliveries: async () => [],
	};
	const drawer = (target: BotSettingsTarget, over: Partial<BotAutomationsTabProps> = {}) => {
		const onClose = vi.fn();
		render(
			<BotSettingsDrawer
				target={target}
				onClose={onClose}
				botName="Pika Dev"
				identity={identity}
				automations={{ ...automations, ...over }}
			/>,
		);
		return onClose;
	};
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
	const question = () => document.querySelector<HTMLElement>("[data-dialog=confirm-close-bot-settings]");
	const settled = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

	it("opens at one entry, and closes at once while nothing can be lost", async () => {
		const onClose = drawer({ panel: "automations", automationId: "auto1" });
		expect(document.querySelector<HTMLInputElement>("[data-automation-name]")?.value).toBe("Staging digest");
		await settled();
		await pressOutside();
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(question()).toBeNull();
	});

	it("asks before a press outside or Escape drops an unsaved form", async () => {
		const onClose = drawer({ panel: "automations", create: true });
		fireEvent.change(document.querySelector("[data-automation-name]")!, { target: { value: "Nightly" } });
		await settled();
		await pressOutside();
		expect(onClose).not.toHaveBeenCalled();
		expect(question()?.textContent).toContain("will be lost");
		await press(within(question()!).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(question()).toBeNull());
		expect(document.querySelector<HTMLInputElement>("[data-automation-name]")?.value).toBe("Nightly");

		await pressEscape();
		expect(onClose).not.toHaveBeenCalled();
		await press(within(question()!).getByRole("button", { name: "Discard changes" }));
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("does not drop a visible secret, and Escape in the dialog above closes only that dialog", async () => {
		const onClose = drawer({ panel: "automations", webhookId: "hook1" });
		await press(document.querySelector<HTMLElement>("[data-webhook-form] [aria-label='Close webhook form']")!);
		await press(screen.getByRole("button", { name: "Actions for GitHub push" }));
		await press(await screen.findByRole("menuitem", { name: "Rotate secret" }));
		const rotate = await waitFor(() => {
			const dialog = document.querySelector<HTMLElement>("[data-dialog=confirm-rotate-webhook]");
			expect(dialog).not.toBeNull();
			return dialog!;
		});
		await settled();
		await pressEscape();
		await waitFor(() => expect(document.querySelector("[data-dialog=confirm-rotate-webhook]")).toBeNull());
		expect(rotate.isConnected).toBe(false);
		expect(onClose).not.toHaveBeenCalled();

		await press(screen.getByRole("button", { name: "Actions for GitHub push" }));
		await press(await screen.findByRole("menuitem", { name: "Rotate secret" }));
		await press(await screen.findByRole("button", { name: "Rotate secret" }));
		expect(document.querySelector("[data-webhook-secret-value]")?.textContent).toBe(issued);
		await settled();
		await pressOutside();
		expect(onClose).not.toHaveBeenCalled();
		expect(question()?.textContent).toContain("shown only once");
		await press(within(question()!).getByRole("button", { name: "Cancel" }));
		await press(document.querySelector<HTMLElement>("[data-bot-settings-close]")!);
		expect(onClose).not.toHaveBeenCalled();
		expect(document.querySelector("[data-webhook-secret-value]")).not.toBeNull();
	});

	it("shows the conversation of a started run, unless that would drop an unsaved form", async () => {
		const onTriggerRun = vi.fn(async () => {});
		const onClose = drawer({ panel: "automations", create: true }, { onTriggerRun });
		const run = () => document.querySelector<HTMLElement>("[data-automation-run]")!;
		const name = document.querySelector("[data-automation-name]")!;
		fireEvent.change(name, { target: { value: "Nightly" } });
		await press(run());
		expect(onTriggerRun).toHaveBeenCalledTimes(1);
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.change(name, { target: { value: "" } });
		await press(run());
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("offers Run for a schedule, but not for a look_around", () => {
		const look: CloudBotAutomation = { ...automation, id: "look1", name: "Look around", triggerKind: "look_around" };
		drawer({ panel: "automations" }, { onTriggerRun: vi.fn(async () => {}), automations: [automation, look] });
		const runs = [...document.querySelectorAll("[data-automation-run]")].map((button) => button.getAttribute("data-automation-run"));
		expect(runs).toEqual(["auto1"]);
	});

	it("asks for unsaved settings, but not for SOUL.md, whose text is kept", async () => {
		const onClose = drawer({ panel: "identity" });
		fireEvent.change(document.querySelector("[data-bot-soul-editor]")!, { target: { value: "A new soul" } });
		await settled();
		await press(document.querySelector<HTMLElement>("[data-bot-settings-close]")!);
		expect(onClose).toHaveBeenCalledTimes(1);
		fireEvent.change(document.querySelector("[data-bot-settings-name]")!, { target: { value: "Other name" } });
		await press(document.querySelector<HTMLElement>("[data-bot-settings-close]")!);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(question()?.textContent).toContain("SOUL.md is kept");
	});
});
