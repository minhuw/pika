// @vitest-environment jsdom
import { createMemoryDevice, Outbox } from "@pika/outbox";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildDesignBotsFixture } from "../src/dev/designBotsFixtures";
import { ApiError, type CloudBotRecord } from "../src/lib/api";
import type { CloudApiClient, CloudConversationDetail, CloudMessageEntry } from "../src/lib/cloud";
import { AttentionAlerts } from "../src/nodes/bot-alerts";
import { PaneAlerts, paneCounts, totalNeedsYouCount } from "../src/nodes/alerts";
import { NodeRequestError } from "../src/nodes/channel";
import type { NodeView } from "../src/nodes/client";
import {
	type AgentInfo,
	type AttentionItem,
	type AttentionUpdated,
	type BotNeedRecord,
	isAttentionItem,
	type PendingAgentUIRequest,
} from "../src/nodes/contract";
import { agentQuestionItemId, MessageDrafts, MessageDraftsContext } from "../src/nodes/message-drafts";
import { type AttentionApiLike, type AttentionClientLike, useAttention } from "../src/nodes/useAttention";
import { AgentThreadView, ApprovalCard } from "../src/nodes/workspace/AgentThreadView";
import { AttentionSidebarRow, attentionItemTip } from "../src/nodes/workspace/AttentionFeed";
import { AttentionQuestion } from "../src/nodes/workspace/AttentionQuestion";
import { BotsCanvas } from "../src/nodes/workspace/BotsView";
import { BotChatTab } from "../src/nodes/workspace/bots/BotChatTab";
import { BotHomePane } from "../src/nodes/workspace/bots/BotHomePane";
import { buildTranscript } from "../src/nodes/workspace/bots/BotTranscript";
import { type BotAttentionFeed, normalizeNeed, selectBotActivity, selectBotNeeds } from "../src/nodes/workspace/bots/botActivity";
import { agentRawSection } from "../src/nodes/workspace/inbox";
import { MachineCanvas } from "../src/nodes/workspace/MachineCanvas";
import { usePaneAlerts } from "../src/pages/workspace/useNodeWorkspaceHooks";
import { nodeCrypto } from "./support/fakeNode";
import { makeAgent } from "./support/workspace";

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

afterEach(() => {
	cleanup();
	localStorage.clear();
	vi.restoreAllMocks();
});

const NOW = 1_796_649_300_000;
const BOT_ID = "bot_1";
const CONV_ID = "cc_home";
const NODE_ID = "mac-studio";
const AGENT_ID = "ag-replay-window";
const REQ_ID = "req_ask_1";
const AGENTQ_ID = "agentq_0123456789abcdef";

const makeBot = (over: Partial<CloudBotRecord> = {}): CloudBotRecord => ({
	id: BOT_ID,
	botId: BOT_ID,
	slug: "pika-dev",
	name: "Pika Dev",
	description: "Watches main and coordinates agents.",
	soulMd: "",
	preset: "proposer",
	enabled: true,
	paused: false,
	botEpoch: 1,
	defaultModel: "anthropic/bot-default",
	defaultThinking: "medium",
	budgetCapUsdMicros: null,
	budgetCapTokens: null,
	budgetPeriod: "monthly",
	blockUnpricedModels: false,
	projectIds: [],
	createdAt: NOW - 60_000,
	updatedAt: NOW - 10_000,
	openNeedsCount: 0,
	...over,
});

const makeAskUserRequest = (id = REQ_ID): PendingAgentUIRequest => ({
	id,
	method: "ask_user",
	title: "Replay window decision",
	payload: {
		title: "Replay window decision",
		questions: [
			{
				id: "0",
				prompt: "Should the replay window widen to 305s?",
				kind: "single",
				required: true,
				allowOther: true,
				options: [
					{ id: "0", label: "Widen to 305s", recommended: true },
					{ id: "1", label: "Keep 300s" },
				],
			},
		],
	},
	createdAt: NOW - 30_000,
});

const makeConfirmRequest = (id = "req_confirm_1"): PendingAgentUIRequest => ({
	id,
	method: "confirm",
	title: "Edit AGENTS.md",
	message: "Allow editing AGENTS.md?",
	createdAt: NOW - 20_000,
});

const makeAgentQuestion = (over: Partial<AttentionItem> = {}): AttentionItem => ({
	id: AGENTQ_ID,
	itemId: AGENTQ_ID,
	kind: "agent_question",
	source: "node",
	state: "with_bot",
	priority: "high",
	attentionSeq: 12,
	projRev: 1,
	nodeId: NODE_ID,
	botId: BOT_ID,
	convId: CONV_ID,
	title: "Should the replay window widen to 305s?",
	questions: [
		{
			question: "Should the replay window widen to 305s?",
			options: [{ label: "Widen to 305s" }, { label: "Keep 300s" }],
		},
	],
	agent: {
		nodeId: NODE_ID,
		agentId: AGENT_ID,
		requestId: REQ_ID,
		name: "Widen the replay window",
		online: true,
	},
	createdAt: NOW - 30_000,
	updatedAt: NOW - 30_000,
	...over,
});

const makeBotControlledAgent = (over: Partial<AgentInfo> = {}): AgentInfo =>
	makeAgent(AGENT_ID, {
		name: "Widen the replay window",
		runState: "waiting_approval",
		controller: {
			actorKind: "bot",
			actor: "bot",
			botId: BOT_ID,
			conversationId: CONV_ID,
			controllerGeneration: 1,
		},
		pendingRequests: [makeAskUserRequest()],
		...over,
	});

const makeNodeView = (agents: readonly AgentInfo[]): NodeView => ({
	info: { id: NODE_ID, name: "mac-studio", online: true },
	link: {
		kind: "ready",
		welcome: { home: "/Users/me", role: "admin", buildNumber: 2, activeRuns: 0, capabilities: [] },
	} as unknown as NodeView["link"],
	terminals: [],
	listed: true,
	agents: [...agents],
	agentsListed: true,
	checkouts: [],
	epoch: 1,
});

function makeChatClient(entries: readonly CloudMessageEntry[]): CloudApiClient {
	const detail: CloudConversationDetail = {
		id: CONV_ID,
		lifecycleState: "active",
		configRevision: 1,
		dataAccessMode: "unrestricted",
		ownerKind: "bot_persistent",
		trustClass: "owner_trusted",
		botId: BOT_ID,
		name: "Main is red",
		provider: "openai",
		model: "gpt-in-chat",
		thinking: "high",
		tools: { memory: true, web: false, mcp: false },
		sessionId: "sess_1",
		pinned: false,
		archived: false,
		status: "idle",
		archiveState: "ok",
		createdAt: NOW - 60_000,
		updatedAt: NOW - 10_000,
	};
	return {
		listModels: vi.fn(async () => ({ providers: [] })),
		getConversation: vi.fn(async () => detail),
		listMessages: vi.fn(async () => ({ items: [...entries], hasMoreBefore: false })),
		sendMessage: vi.fn(),
		patchConversation: vi.fn(),
	} as unknown as CloudApiClient;
}

describe("Agent questions (Commit 17)", () => {
	it("shows the question in the chat and not in Needs you", async () => {
		const wakeEntry: CloudMessageEntry = {
			id: 10,
			type: "message",
			timestamp: NOW - 30_000,
			message: {
				role: "user",
				content: [
					{
						type: "text",
						text: `Question ${AGENTQ_ID} of agent:${NODE_ID}/${AGENT_ID}:\nShould the replay window widen to 305s?\n- Widen to 305s\n- Keep 300s\n\nUse agent_answer.`,
					},
				],
			},
		};

		// Transcript turns the wake message into a question item, never a user bubble.
		const transcript = buildTranscript([wakeEntry]);
		expect(transcript).toHaveLength(1);
		expect(transcript[0]).toMatchObject({ kind: "question", itemId: AGENTQ_ID });

		// Bot-controlled Agent waiting on ask_user counts as working, not Needs you.
		const botAgent = makeBotControlledAgent();
		expect(agentRawSection(botAgent)).toBe("working");
		expect(paneCounts([makeNodeView([botAgent])]).waiting).toBe(0);

		// A with_bot record stays out of Needs you (Bot Home count 0, items empty).
		const withBotItem = makeAgentQuestion({ state: "with_bot" });
		const feed: BotAttentionFeed = {
			items: [withBotItem],
			loading: false,
			error: null,
			unsupported: false,
			refresh: vi.fn(),
		};
		const bot = makeBot();
		const needs = selectBotNeeds(feed, bot, []);
		expect(needs.count).toBe(0);
		expect(needs.items).toHaveLength(0);

		// In the Bot's chat, the card renders with `With the Bot`, clickable Agent link, and buttons.
		const onOpenAgent = vi.fn();
		const onResolveAttention = vi.fn(async () => ({
			ok: true,
			attentionSeq: 13,
			item: makeAgentQuestion({
				state: "answered",
				answers: ["Widen to 305s"],
				answeredFrom: "chat",
				delivery: "pending",
			}),
		}));
		const onGetAttention = vi.fn(async () => ({ item: withBotItem }));

		render(
			<BotChatTab
				bot={bot}
				cloudClient={makeChatClient([wakeEntry])}
				selectedConversationId={CONV_ID}
				attention={{ items: [], loading: false, error: null, unsupported: false, refresh: vi.fn() }}
				onGetAttention={onGetAttention}
				onResolveAttention={onResolveAttention}
				onOpenAgent={onOpenAgent}
			/>,
		);

		const card = await waitFor(() => {
			const el = document.querySelector<HTMLElement>(`[data-bot-chat-question="${AGENTQ_ID}"]`);
			expect(el?.textContent).toContain("With the Bot");
			return el!;
		});
		expect(document.querySelector('[data-bot-chat-message="user"]')).toBeNull();
		expect(card.textContent).toContain("Widen the replay window");
		expect(within(card).getByRole("button", { name: "Send answer" })).toBeTruthy();

		fireEvent.click(card.querySelector<HTMLElement>(`[data-question-agent="${NODE_ID}/${AGENT_ID}"]`)!);
		expect(onOpenAgent).toHaveBeenCalledWith(NODE_ID, AGENT_ID);

		// Answering while `with_bot` sends from="chat" and transitions to Answered in the chat + Sending.
		fireEvent.click(within(card).getByText("Widen to 305s"));
		fireEvent.click(within(card).getByRole("button", { name: "Send answer" }));
		await waitFor(() =>
			expect(onResolveAttention).toHaveBeenCalledWith(AGENTQ_ID, {
				action: "answer",
				answers: ["Widen to 305s"],
				from: "chat",
			}),
		);
		await waitFor(() => expect(card.textContent).toContain("Answered in the chat"));
		expect(card.textContent).toContain("Sending");
	});

	it("notifies once when it becomes open", () => {
		const paneAlerts = new PaneAlerts();
		const attentionAlerts = new AttentionAlerts();
		const screenState = { shown: new Set<string>(), canAlert: true };

		// 1. Bot-controlled Agent runs, then asks a question -> PaneAlerts stays silent.
		const runningAgent = makeBotControlledAgent({ runState: "running", pendingRequests: [] });
		const askingAgent = makeBotControlledAgent({ runState: "waiting_approval", pendingRequests: [makeAskUserRequest()] });
		expect(paneAlerts.update([makeNodeView([runningAgent])], screenState)).toHaveLength(0);
		expect(paneAlerts.update([makeNodeView([askingAgent])], screenState)).toHaveLength(0);

		// 2. AttentionAlerts stays silent while state is `with_bot`.
		const withBot = makeAgentQuestion({ state: "with_bot", attentionSeq: 12 });
		expect(attentionAlerts.update([withBot])).toHaveLength(0);

		// 3. Handed to the owner (`open`) -> AttentionAlerts notifies ONCE with agent name & kind.
		const openItem = makeAgentQuestion({ state: "open", attentionSeq: 13 });
		const fired = attentionAlerts.update([openItem]);
		expect(fired).toHaveLength(1);
		expect(fired[0]).toMatchObject({
			itemId: AGENTQ_ID,
			kind: "agent_question",
			title: "Should the replay window widen to 305s?",
		});
		expect(fired[0]!.body).toContain("Widen the replay window");

		// Repeat updates for the same seq never notify again.
		expect(attentionAlerts.update([openItem])).toHaveLength(0);

		// Sidebar Needs you renders `Question from agent` and `Waits for you`, and sends from="needs_you" on dismiss/answer.
		const onResolve = vi.fn(async () => ({ ok: true }));
		const onOpenAgent = vi.fn();
		render(
			<ul>
				<AttentionSidebarRow
					item={openItem}
					now={NOW}
					expanded
					onToggle={vi.fn()}
					onResolve={onResolve}
					onOpenAgent={onOpenAgent}
				/>
			</ul>,
		);
		expect(document.body.textContent).toContain("Question from agent");
		expect(document.body.textContent).toContain("Waits for you");
		fireEvent.click(document.querySelector<HTMLElement>(`[data-question-agent="${NODE_ID}/${AGENT_ID}"]`)!);
		expect(onOpenAgent).toHaveBeenCalledWith(NODE_ID, AGENT_ID);

		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(onResolve).toHaveBeenCalledWith(AGENTQ_ID, { action: "dismiss", from: "needs_you" });
	});

	it("does not list it as resolved", () => {
		const bot = makeBot();
		const withBot = makeAgentQuestion({ id: "agentq_with_bot", itemId: "agentq_with_bot", state: "with_bot", title: "Still with Bot?" });
		const answered = makeAgentQuestion({
			id: "agentq_answered",
			itemId: "agentq_answered",
			state: "answered",
			title: "Waiting for daemon receipt?",
			answers: ["Widen to 305s"],
			answeredFrom: "bot",
			delivery: "pending",
		});
		const resolved = makeAgentQuestion({
			id: "agentq_resolved",
			itemId: "agentq_resolved",
			state: "resolved",
			title: "Finished agent question?",
			answers: ["Keep 300s"],
			answeredFrom: "bot",
			delivery: "delivered",
			resolvedAt: NOW - 5_000,
		});

		const attention: BotAttentionFeed = {
			items: [withBot, answered, resolved],
			loading: false,
			error: null,
			unsupported: false,
			refresh: vi.fn(),
		};

		render(
			<MemoryRouter>
				<BotsCanvas
					bots={[bot]}
					detail={{
						bot,
						automations: [],
						webhooks: [],
						runs: [],
						needs: [],
						conversations: [],
					}}
					attention={attention}
					deliveriesByWebhook={new Map()}
					onCreateBot={vi.fn(async () => {})}
					onUpdateBot={vi.fn(async () => {})}
					onDeleteBot={vi.fn(async () => {})}
					onCreateAutomation={vi.fn(async () => ({}) as never)}
					onUpdateAutomation={vi.fn(async () => ({}) as never)}
					onDeleteAutomation={vi.fn(async () => {})}
					onTriggerRun={vi.fn(async () => {})}
					onCreateWebhook={vi.fn(async () => ({}) as never)}
					onUpdateWebhook={vi.fn(async () => ({}) as never)}
					onDeleteWebhook={vi.fn(async () => {})}
					onRotateWebhook={vi.fn(async () => ({}) as never)}
					onLoadDeliveries={vi.fn(async () => [])}
					onResolveNeed={vi.fn(async () => {})}
				/>
			</MemoryRouter>,
		);

		fireEvent.click(screen.getByRole("button", { name: "View resolved" }));
		const list = document.querySelector<HTMLElement>("[data-bot-needs-resolved]")!;
		expect(list).not.toBeNull();
		// Only terminal state (`resolved`) appears in View resolved — never `with_bot` or `answered`.
		expect(list.textContent).toContain("Finished agent question?");
		expect(list.textContent).toContain("Answered by the Bot");
		expect(list.textContent).not.toContain("Still with Bot?");
		expect(list.textContent).not.toContain("Waiting for daemon receipt?");
	});

	it("tells whose answer was not used", () => {
		const botUnused = makeAgentQuestion({
			itemId: "agentq_unused_bot",
			state: "resolved",
			answers: ["Keep 300s"],
			answeredFrom: "agent",
			delivery: "delivered",
			unused: { answers: ["Widen to 305s"], from: "bot" },
			resolvedAt: NOW - 1_000,
		});
		const ownerUnused = makeAgentQuestion({
			itemId: "agentq_unused_owner",
			state: "resolved",
			answers: ["Widen to 305s"],
			answeredFrom: "bot",
			delivery: "delivered",
			unused: { answers: ["Keep 300s"], from: "chat" },
			resolvedAt: NOW - 1_000,
		});
		const dismissedInFlight = makeAgentQuestion({
			itemId: "agentq_dismiss_sending",
			state: "answered",
			answeredFrom: "chat",
			delivery: "pending",
			agent: { nodeId: NODE_ID, agentId: AGENT_ID, requestId: REQ_ID, name: "Widen the replay window", online: false },
		});

		render(
			<div>
				<AttentionQuestion item={botUnused} from="chat" />
				<AttentionQuestion item={ownerUnused} from="chat" />
				<AttentionQuestion item={dismissedInFlight} from="chat" />
			</div>,
		);

		const botCard = document.querySelector<HTMLElement>('[data-attention-question="agentq_unused_bot"]')!;
		expect(botCard.textContent).toContain("Answered at the Agent");
		expect(botCard.textContent).toContain("Keep 300s");
		expect(botCard.textContent).toContain("Bot's answer was not used");
		expect(botCard.textContent).toContain("Widen to 305s");
		expect(within(botCard).getByRole("button", { name: "Copy" })).toBeTruthy();

		const ownerCard = document.querySelector<HTMLElement>('[data-attention-question="agentq_unused_owner"]')!;
		expect(ownerCard.textContent).toContain("Answered by the Bot");
		expect(ownerCard.textContent).toContain("Widen to 305s");
		expect(ownerCard.textContent).toContain("Your answer was not used");
		expect(ownerCard.textContent).toContain("Keep 300s");
		expect(within(ownerCard).getByRole("button", { name: "Copy" })).toBeTruthy();

		// Dismissed in flight shows Dismissed + Sending + Machine offline (never "Answered in the chat").
		const dismissCard = document.querySelector<HTMLElement>('[data-attention-question="agentq_dismiss_sending"]')!;
		expect(dismissCard.textContent).toContain("Dismissed");
		expect(dismissCard.textContent).toContain("Sending");
		expect(dismissCard.textContent).toContain("Machine offline");
		expect(dismissCard.textContent).not.toContain("Answered");
	});

	it("keeps an Agent without a Bot as today", () => {
		const humanAgent = makeAgent("ag-human", {
			name: "My local agent",
			runState: "waiting_approval",
			pendingRequests: [makeAskUserRequest("req_human")],
		});
		expect(agentRawSection(humanAgent)).toBe("needs");
		expect(paneCounts([makeNodeView([humanAgent])]).waiting).toBe(1);

		// PaneAlerts notifies for a non-Bot Agent asking a question.
		const alerts = new PaneAlerts();
		const runningHuman = makeAgent("ag-human", { name: "My local agent", runState: "running", pendingRequests: [] });
		expect(alerts.update([makeNodeView([runningHuman])], { shown: new Set(), canAlert: true })).toHaveLength(0);
		const waitingAlerts = alerts.update([makeNodeView([humanAgent])], { shown: new Set(), canAlert: true });
		expect(waitingAlerts).toHaveLength(1);
		expect(waitingAlerts[0]).toMatchObject({ agentId: "ag-human", kind: "waiting" });

		// Safety approval (confirm) on a Bot-controlled Agent STILL goes straight to Needs you and notifies.
		const botAgentConfirm = makeBotControlledAgent({
			runState: "waiting_approval",
			pendingRequests: [makeConfirmRequest()],
		});
		expect(agentRawSection(botAgentConfirm)).toBe("needs");
		expect(paneCounts([makeNodeView([botAgentConfirm])]).waiting).toBe(1);

		// Non-Bot Agent's AskUserCard has no Bot status pill and keeps Submit/Dismiss buttons.
		render(
			<ApprovalCard
				agentId="ag-human"
				request={makeAskUserRequest("req_human")}
				botControlled={false}
				connected
				onRespond={vi.fn(async () => {})}
			/>,
		);
		expect(document.querySelector("[data-ask-user-agent-status]")).toBeNull();
		expect(screen.getByRole("button", { name: /Submit/ })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
	});

	it("shows With the Bot, Waits for you, Sending, and Machine offline in Agent view and treats already_answered like not_found", async () => {
		const req = makeAskUserRequest();
		const onRespond = vi.fn(async () => {
			throw new NodeRequestError({ code: "already_answered", message: "request was already answered" });
		});

		// 1. Default when not in open attention feed -> With the Bot (with buttons).
		const view = render(
			<ApprovalCard agentId={AGENT_ID} request={req} botControlled connected attentionItems={[]} onRespond={onRespond} />,
		);
		expect(document.querySelector('[data-ask-user-agent-status="with_bot"]')?.textContent).toBe("With the Bot");
		expect(screen.getByRole("button", { name: /Submit/ })).toBeTruthy();

		// Answering with `already_answered` behaves like `not_found`: no error banner shown.
		fireEvent.click(screen.getByText("Widen to 305s"));
		fireEvent.click(screen.getByRole("button", { name: /Submit/ }));
		await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1));
		expect(document.querySelector("[data-approval-error]")).toBeNull();

		// 2. Record is open in attention feed -> Waits for you (with buttons).
		view.rerender(
			<ApprovalCard
				agentId={AGENT_ID}
				request={req}
				botControlled
				connected
				attentionItems={[makeAgentQuestion({ state: "open" })]}
				onRespond={onRespond}
			/>,
		);
		expect(document.querySelector('[data-ask-user-agent-status="open"]')?.textContent).toBe("Waits for you");
		expect(screen.getByRole("button", { name: /Submit/ })).toBeTruthy();

		// 3. Record is answered -> Sending (no buttons).
		view.rerender(
			<ApprovalCard
				agentId={AGENT_ID}
				request={req}
				botControlled
				connected
				attentionItems={[makeAgentQuestion({ state: "answered", answers: ["Widen to 305s"], answeredFrom: "bot" })]}
				onRespond={onRespond}
			/>,
		);
		expect(document.querySelector('[data-ask-user-agent-status="answered"]')?.textContent).toBe("Sending");
		expect(screen.queryByRole("button", { name: /Submit/ })).toBeNull();
		expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();

		// 4. Machine offline -> Machine offline (no buttons).
		view.rerender(
			<ApprovalCard
				agentId={AGENT_ID}
				request={req}
				botControlled
				connected={false}
				attentionItems={[makeAgentQuestion({ state: "open" })]}
				onRespond={onRespond}
			/>,
		);
		expect(document.querySelector('[data-ask-user-agent-status="offline"]')?.textContent).toBe("Machine offline");
		expect(screen.queryByRole("button", { name: /Submit/ })).toBeNull();
	});

	it("does not promote a with_bot agent_question draft into lost and handles 409 answered conflict cleanly", async () => {
		const device = createMemoryDevice();
		const outbox = new Outbox(device);
		const drafts = new MessageDrafts(outbox);
		const stop = drafts.connect();
		await drafts.ready();

		drafts.answers.write("attention", AGENTQ_ID, {
			answers: { "0": { selected: [], otherActive: true, otherText: "Check Windows trace first" } },
			note: "",
			noteOpen: false,
		});

		const withBotItem = makeAgentQuestion({ state: "with_bot" });
		const api: AttentionApiLike = {
			attention: vi.fn(async () => ({ attentionSeq: 12, items: [] })),
			resolveAttention: vi.fn(async () => {
				throw new ApiError(409, "attention item is already closed", {
					error: "already_answered",
					details: {
						item: makeAgentQuestion({
							state: "answered",
							answers: ["Widen to 305s"],
							answeredFrom: "bot",
							delivery: "pending",
						}),
					},
				});
			}),
			ackAttention: vi.fn(async (seq) => ({ ok: true, ackedSeq: seq })),
			getAttention: vi.fn(async () => ({ item: withBotItem })),
		};

		const wrapper = ({ children }: { children: React.ReactNode }) => (
			<MessageDraftsContext.Provider value={drafts}>{children}</MessageDraftsContext.Provider>
		);
		const { result } = renderHook(() => useAttention({ api, enabled: true }), { wrapper });
		await waitFor(() => expect(api.getAttention).toHaveBeenCalledWith(AGENTQ_ID));
		// Still `with_bot`: must NOT enter `lost`.
		expect(result.current.lost).toHaveLength(0);

		// A 409 conflict with an `answered` winner enters `lost` and displays Already answered + Answered by the Bot.
		await act(async () => {
			await expect(
				result.current.resolve(AGENTQ_ID, { action: "answer", answers: ["Check Windows trace first"], from: "chat" }),
			).rejects.toThrow();
		});
		expect(result.current.lost).toHaveLength(1);

		render(
			<MessageDraftsContext.Provider value={drafts}>
				<AttentionQuestion item={result.current.lost[0]!.item} from="chat" lost onForget={result.current.forget} />
			</MessageDraftsContext.Provider>,
		);
		const lostCard = document.querySelector<HTMLElement>(`[data-attention-question="${AGENTQ_ID}"]`)!;
		expect(lostCard.textContent).toContain("Already answered");
		expect(lostCard.textContent).toContain("Answered by the Bot");
		expect(lostCard.textContent).toContain("Widen to 305s");
		expect(lostCard.textContent).toContain("Your answer was not sent");
		expect(lostCard.textContent).toContain("Check Windows trace first");

		stop();
		drafts.dispose();
		outbox.dispose();
	});

	it("keeps bot_ask toolName out of alerts/tooltips and validates all design fixture attention rows against the protocol schema", () => {
		const fixture = buildDesignBotsFixture("/Users/me", NOW);
		for (const row of [...fixture.attention, ...(fixture.closedAttention ?? [])]) {
			expect(isAttentionItem(row), `invalid AttentionItem fixture: ${row.itemId}`).toBe(true);
		}
		const botQ = fixture.attention.find((entry) => entry.itemId === "att-dev-release-questions")!;
		expect(botQ.toolName).toBe("bot_ask");
		expect(attentionItemTip(botQ)).not.toContain("bot_ask");
		const alerts = new AttentionAlerts();
		const fired = alerts.update([botQ]);
		expect(fired).toHaveLength(1);
		expect(fired[0]!.body).not.toContain("bot_ask");
	});

	it("computes the item id of an Agent question like the server (`catalog/tests.rs` has the same value)", async () => {
		expect(await agentQuestionItemId("node-1", "agent-1", "req-1")).toBe(
			"agentq_c85c1e4e758c98d024706d3bea5ba461e2ea91b4f3331ce2cb9f7b3f31dd8ce4",
		);
	});

	it("preserves own words typed in the Agent view when the Bot answers first, shows the lost card in Agent view, and drops equal or option-only drafts", async () => {
		const device = createMemoryDevice();
		const outbox = new Outbox(device);
		const drafts = new MessageDrafts(outbox);
		const stop = drafts.connect();
		await drafts.ready();

		const expectedItemId = await agentQuestionItemId(NODE_ID, AGENT_ID, REQ_ID);

		// Real node payload uses q1 / opt1, opt2 without recommended flag.
		const realNodeReq: PendingAgentUIRequest = {
			id: REQ_ID,
			method: "ask_user",
			title: "Replay window decision",
			payload: {
				questions: [
					{
						id: "q1",
						prompt: "Should the replay window widen to 305s?",
						kind: "single",
						required: true,
						allowOther: true,
						options: [
							{ id: "opt1", label: "Widen to 305s" },
							{ id: "opt2", label: "Keep 300s" },
						],
					},
				],
			},
			createdAt: NOW - 30_000,
		};

		// Path A: submit hits already_answered after typing own words -> preserves into ("attention", itemId) and renders lost card in Agent view.
		const botWinner = makeAgentQuestion({
			id: expectedItemId,
			itemId: expectedItemId,
			state: "resolved",
			answers: ["Widen to 305s"],
			answeredFrom: "bot",
			delivery: "delivered",
			resolvedAt: NOW,
		});
		const onRespond = vi.fn(async () => {
			throw new NodeRequestError({ code: "already_answered", message: "already answered" });
		});

		const view = render(
			<MessageDraftsContext.Provider value={drafts}>
				<ApprovalCard
					nodeId={NODE_ID}
					agentId={AGENT_ID}
					request={realNodeReq}
					botControlled
					connected
					attentionItems={[makeAgentQuestion({ id: expectedItemId, itemId: expectedItemId, state: "with_bot" })]}
					onRespond={onRespond}
				/>
			</MessageDraftsContext.Provider>,
		);

		// Point 6: real node payload without `recommended` still renders Recommended on the first option for a Bot-controlled Agent.
		expect(document.body.textContent).toContain("Recommended");

		const otherInput = document.querySelector<HTMLTextAreaElement>('[data-ask-user-other-input="q1"]')!;
		fireEvent.change(otherInput, { target: { value: "Wait for Windows trace before merging" } });
		fireEvent.click(screen.getByRole("button", { name: /Submit/ }));
		await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1));

		const preserved = drafts.answers.read("attention", expectedItemId);
		expect(preserved?.answers["0"]?.otherText).toBe("Wait for Windows trace before merging");
		expect(drafts.answers.read(AGENT_ID, REQ_ID)).toBeUndefined();

		// When useAttention promotes the record to lost, ApprovalCard renders the lost card in place of Handled elsewhere.
		const onForget = vi.fn();
		view.rerender(
			<MessageDraftsContext.Provider value={drafts}>
				<ApprovalCard
					nodeId={NODE_ID}
					agentId={AGENT_ID}
					entryId="e1"
					persisted
					resolved={{
						requestId: REQ_ID,
						method: "ask_user",
						title: "Replay window decision",
						decisionLabel: "Handled elsewhere",
						outcomeTone: "neutral",
						phase: "settled",
						resolvedAt: NOW,
						anchorEntryId: null,
					}}
					botControlled
					connected
					lostAttention={[{ item: botWinner, code: "already_answered" }]}
					onForgetAttention={onForget}
				/>
			</MessageDraftsContext.Provider>,
		);
		const lostCard = document.querySelector<HTMLElement>(`[data-agent-lost-question="${expectedItemId}"]`)!;
		expect(lostCard).not.toBeNull();
		expect(lostCard.textContent).toContain("Already answered");
		expect(lostCard.textContent).toContain("Answered by the Bot");
		expect(lostCard.textContent).toContain("Widen to 305s");
		expect(lostCard.textContent).toContain("Your answer was not sent");
		expect(lostCard.textContent).toContain("Wait for Windows trace before merging");
		expect(within(lostCard).getByRole("button", { name: "Copy" })).toBeTruthy();
		fireEvent.click(within(lostCard).getByRole("button", { name: "Dismiss" }));
		expect(onForget).toHaveBeenCalledWith(expectedItemId);
		cleanup();

		// Path B: settle() when Bot answers first and pendingRequests empties -> moves own words to ("attention", itemId) -> useAttention adopts into lost, and AgentThreadView renders it.
		const req2Id = "req_settle_2";
		const item2Id = await agentQuestionItemId(NODE_ID, AGENT_ID, req2Id);
		const req2: PendingAgentUIRequest = { ...realNodeReq, id: req2Id };
		const botWinner2 = makeAgentQuestion({
			id: item2Id,
			itemId: item2Id,
			state: "resolved",
			answers: ["Keep 300s"],
			answeredFrom: "bot",
			delivery: "delivered",
			agent: { nodeId: NODE_ID, agentId: AGENT_ID, requestId: req2Id, name: "Widen the replay window", online: true },
			resolvedAt: NOW,
		});
		drafts.answers.write(AGENT_ID, req2Id, {
			answers: { q1: { selected: [], otherActive: true, otherText: "Check staging first" } },
			note: "",
			noteOpen: false,
		});
		// Observe pending request first (caching questions), then Bot answers and pendingRequests becomes empty.
		drafts.answers.settle([{ nodeId: NODE_ID, agentId: AGENT_ID, pendingRequests: [req2], botControlled: true }], () => false);
		drafts.answers.settle([{ nodeId: NODE_ID, agentId: AGENT_ID, pendingRequests: [], botControlled: true }], () => false);
		await waitFor(() => expect(drafts.answers.read("attention", item2Id)?.answers["0"]?.otherText).toBe("Check staging first"));
		expect(drafts.answers.read(AGENT_ID, req2Id)).toBeUndefined();

		const api2: AttentionApiLike = {
			attention: vi.fn(async () => ({ attentionSeq: 15, items: [] })),
			resolveAttention: vi.fn(),
			ackAttention: vi.fn(async (seq) => ({ ok: true, ackedSeq: seq })),
			getAttention: vi.fn(async (id) => ({ item: id === item2Id ? botWinner2 : botWinner })),
		};
		const wrapper = ({ children }: { children: React.ReactNode }) => (
			<MessageDraftsContext.Provider value={drafts}>{children}</MessageDraftsContext.Provider>
		);
		const { result: attHook } = renderHook(() => useAttention({ api: api2, enabled: true }), { wrapper });
		await waitFor(() => expect(attHook.current.lost.some((entry) => entry.item.itemId === item2Id)).toBe(true));

		// Render AgentThreadView when pendingRequests is empty and no approval_resolution entry exists yet -> unmatchedLost renders the lost card in place!
		render(
			<MemoryRouter>
				<MessageDraftsContext.Provider value={drafts}>
					<AgentThreadView
						node={NODE_ID}
						nodeName="mac-studio"
						home="/Users/me"
						agent={makeBotControlledAgent({ runState: "running", pendingRequests: [] })}
						connected
						lostAttention={attHook.current.lost}
						onForgetAttention={attHook.current.forget}
						onAttach={vi.fn()}
						onDetach={vi.fn()}
						onCommand={vi.fn(async () => {})}
						onRespond={vi.fn(async () => {})}
						onStop={vi.fn(async () => {})}
					/>
				</MessageDraftsContext.Provider>
			</MemoryRouter>,
		);
		expect(document.querySelector(`[data-agent-lost-question="${item2Id}"]`)?.textContent).toContain("Check staging first");
		drafts.answers.remove("attention", item2Id);
		cleanup();

		// Negative 1: an answer whose words EQUAL the recorded answer is NOT lost.
		const req3Id = "req_equal_3";
		const item3Id = await agentQuestionItemId(NODE_ID, AGENT_ID, req3Id);
		const equalWinner = makeAgentQuestion({
			id: item3Id,
			itemId: item3Id,
			state: "resolved",
			answers: ["Same exact answer"],
			answeredFrom: "bot",
			delivery: "delivered",
			agent: { nodeId: NODE_ID, agentId: AGENT_ID, requestId: req3Id, name: "Widen the replay window", online: true },
			resolvedAt: NOW,
		});
		drafts.answers.write(AGENT_ID, req3Id, {
			answers: { q1: { selected: [], otherActive: true, otherText: "  Same exact answer  " } },
			note: "",
			noteOpen: false,
		});
		drafts.answers.settle([{ nodeId: NODE_ID, agentId: AGENT_ID, pendingRequests: [], botControlled: true }], () => false);
		await waitFor(() => expect(drafts.answers.read("attention", item3Id)).toBeDefined());
		const api3: AttentionApiLike = {
			attention: vi.fn(async () => ({ attentionSeq: 16, items: [] })),
			resolveAttention: vi.fn(),
			ackAttention: vi.fn(async (seq) => ({ ok: true, ackedSeq: seq })),
			getAttention: vi.fn(async () => ({ item: equalWinner })),
		};
		const { result: attEqual } = renderHook(() => useAttention({ api: api3, enabled: true }), { wrapper });
		await waitFor(() => expect(api3.getAttention).toHaveBeenCalledWith(item3Id));
		await waitFor(() => expect(drafts.answers.read("attention", item3Id)).toBeUndefined());
		expect(attEqual.current.lost).toHaveLength(0);

		// Negative 2: a mere chosen option (no own words) is deleted without moving to ("attention", itemId).
		const req4Id = "req_option_only_4";
		const item4Id = await agentQuestionItemId(NODE_ID, AGENT_ID, req4Id);
		drafts.answers.write(AGENT_ID, req4Id, {
			answers: { q1: { selected: ["opt1"], otherActive: false, otherText: "" } },
			note: "",
			noteOpen: false,
		});
		drafts.answers.settle([{ nodeId: NODE_ID, agentId: AGENT_ID, pendingRequests: [], botControlled: true }], () => false);
		expect(drafts.answers.read(AGENT_ID, req4Id)).toBeUndefined();
		expect(drafts.answers.read("attention", item4Id)).toBeUndefined();

		// Negative 3: a non-Bot Agent with own words is NOT moved to ("attention", itemId).
		const req5Id = "req_human_5";
		const item5Id = await agentQuestionItemId(NODE_ID, "ag-human", req5Id);
		drafts.answers.write("ag-human", req5Id, {
			answers: { q1: { selected: [], otherActive: true, otherText: "Human agent draft" } },
			note: "",
			noteOpen: false,
		});
		drafts.answers.settle([{ nodeId: NODE_ID, agentId: "ag-human", pendingRequests: [], botControlled: false }], () => false);
		expect(drafts.answers.read("ag-human", req5Id)).toBeUndefined();
		expect(drafts.answers.read("attention", item5Id)).toBeUndefined();

		stop();
		drafts.dispose();
		outbox.dispose();
	});

	it("counts open Bot and Agent questions in the browser tab title from one helper and updates when with_bot becomes open", async () => {
		document.title = "Pika";
		const botAgent = makeBotControlledAgent();
		const snapshot = { status: "open" as const, nodes: [makeNodeView([botAgent])] };
		const reads = { getSnapshot: () => new Set<string>(), isLoaded: () => true };

		// Live feed transition: with_bot -> open through useAttention updates openCount, Bot Home needs, totalNeedsYouCount, Alerts, and tab title!
		const listeners = new Set<(event: AttentionUpdated) => void>();
		const client: AttentionClientLike = {
			attentionSeq: 10,
			getSnapshot: () => ({ status: "open" }),
			onAttentionUpdated: (fn) => {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		};
		const withBotItem = makeAgentQuestion({ state: "with_bot", attentionSeq: 11, projRev: 1 });
		const openItem = makeAgentQuestion({ state: "open", attentionSeq: 12, projRev: 2 });
		const attentionMock = vi
			.fn()
			.mockResolvedValueOnce({ attentionSeq: 10, items: [] })
			.mockResolvedValueOnce({ attentionSeq: 11, items: [withBotItem], closed: [] })
			.mockResolvedValueOnce({ attentionSeq: 12, items: [openItem], closed: [] });
		const api: AttentionApiLike = {
			attention: attentionMock,
			resolveAttention: vi.fn(),
			ackAttention: vi.fn(async (seq) => ({ ok: true, ackedSeq: seq })),
		};

		const { result: att } = renderHook(() => useAttention({ api, client, enabled: true }));
		await waitFor(() => expect(att.current.loading).toBe(false));

		// Step 1: with_bot arrives via delta sync -> counts are 0 everywhere.
		act(() => {
			for (const fn of listeners) {
				fn({ type: "attention_updated", attentionSeq: 11, updatedAt: NOW, itemId: AGENTQ_ID, kind: "agent_question", state: "with_bot" });
			}
		});
		await waitFor(() => expect(att.current.attentionSeq).toBe(11));
		expect(att.current.openCount).toBe(0);
		const bot = makeBot();
		expect(selectBotNeeds(att.current, bot, []).count).toBe(0);
		const countWhileWithBot = totalNeedsYouCount(paneCounts(snapshot.nodes).waiting, 0, att.current.openCount);
		expect(countWhileWithBot).toBe(0);

		const titleHook = renderHook(
			({ waitingCount }) => usePaneAlerts(snapshot, vi.fn(), 1, reads as never, new Map(), waitingCount),
			{ initialProps: { waitingCount: countWhileWithBot } },
		);
		expect(document.title).toBe("(1 working) Pika");

		// Step 2: question transitions with_bot -> open via delta sync -> counts as 1 everywhere + tab title says (1 waiting) Pika!
		act(() => {
			for (const fn of listeners) {
				fn({ type: "attention_updated", attentionSeq: 12, updatedAt: NOW + 1_000, itemId: AGENTQ_ID, kind: "agent_question", state: "open" });
			}
		});
		await waitFor(() => expect(att.current.openCount).toBe(1));
		expect(selectBotNeeds(att.current, bot, []).count).toBe(1);
		const countWhenOpen = totalNeedsYouCount(paneCounts(snapshot.nodes).waiting, selectBotNeeds(att.current, bot, []).count, att.current.openCount);
		expect(countWhenOpen).toBe(1);

		titleHook.rerender({ waitingCount: countWhenOpen });
		expect(document.title).toBe("(1 waiting) Pika");

		const alerts = new AttentionAlerts();
		expect(alerts.update(att.current.openItems)).toHaveLength(1);
	});

	it("shows Running instead of Needs you on MachineCanvas while a Bot has the question, keeps approved in View resolved, shows plain text on 404, and uses live node online state", async () => {
		// Point 2: MachineCanvas uses agentRawSection.
		const botAgent = makeBotControlledAgent();
		const humanWaitingAgent = makeAgent("ag-human-wait", {
			name: "Human approval agent",
			runState: "waiting_approval",
			pendingRequests: [makeConfirmRequest("req_h_confirm")],
		});
		const machineView = render(
			<MachineCanvas
				nodeView={makeNodeView([botAgent])}
				client={null}
				home="/Users/me"
				canAgent
				pollIntervalMs={0}
				onSelectAgent={vi.fn()}
			/>,
		);
		const botRow = document.querySelector<HTMLElement>(`[data-machine-agent-row="${AGENT_ID}"]`)!;
		expect(botRow.textContent).toContain("Running");
		expect(botRow.textContent).not.toContain("Needs you");
		expect(document.body.textContent).not.toContain("1 needs you");

		// Human waiting agent still shows Needs you and 1 needs you on MachineCanvas.
		machineView.rerender(
			<MachineCanvas
				nodeView={makeNodeView([botAgent, humanWaitingAgent])}
				client={null}
				home="/Users/me"
				canAgent
				pollIntervalMs={0}
				onSelectAgent={vi.fn()}
			/>,
		);
		expect(document.querySelector(`[data-machine-agent-row="ag-human-wait"]`)?.textContent).toContain("Needs you");
		expect(document.body.textContent).toContain("1 needs you");
		cleanup();

		// Point 4: View resolved includes `approved` immediately (excludes only open, with_bot, answered).
		const bot = makeBot();
		const approvedItem: AttentionItem = {
			id: "att_approved_1",
			itemId: "att_approved_1",
			kind: "host_approval",
			source: "conv",
			state: "approved",
			priority: "high",
			attentionSeq: 20,
			projRev: 2,
			botId: BOT_ID,
			title: "Open a pull request",
			createdAt: NOW - 20_000,
			updatedAt: NOW - 1_000,
			resolvedAt: NOW - 1_000,
		};
		const withBotItem = makeAgentQuestion({ id: "agentq_wb", itemId: "agentq_wb", state: "with_bot", title: "Still with Bot?" });
		const answeredItem = makeAgentQuestion({ id: "agentq_ans", itemId: "agentq_ans", state: "answered", title: "Still sending?" });
		render(
			<MemoryRouter>
				<BotsCanvas
					bots={[bot]}
					detail={{ bot, automations: [], webhooks: [], runs: [], needs: [], conversations: [] }}
					attention={{ items: [approvedItem, withBotItem, answeredItem], loading: false, error: null, unsupported: false, refresh: vi.fn() }}
					deliveriesByWebhook={new Map()}
					onCreateBot={vi.fn(async () => {})}
					onUpdateBot={vi.fn(async () => {})}
					onDeleteBot={vi.fn(async () => {})}
					onCreateAutomation={vi.fn(async () => ({}) as never)}
					onUpdateAutomation={vi.fn(async () => ({}) as never)}
					onDeleteAutomation={vi.fn(async () => {})}
					onTriggerRun={vi.fn(async () => {})}
					onCreateWebhook={vi.fn(async () => ({}) as never)}
					onUpdateWebhook={vi.fn(async () => ({}) as never)}
					onDeleteWebhook={vi.fn(async () => {})}
					onRotateWebhook={vi.fn(async () => ({}) as never)}
					onLoadDeliveries={vi.fn(async () => [])}
					onResolveNeed={vi.fn(async () => {})}
				/>
			</MemoryRouter>,
		);
		fireEvent.click(screen.getByRole("button", { name: "View resolved" }));
		const resolvedList = document.querySelector<HTMLElement>("[data-bot-needs-resolved]")!;
		expect(resolvedList.textContent).toContain("Open a pull request");
		expect(resolvedList.textContent).not.toContain("Still with Bot?");
		expect(resolvedList.textContent).not.toContain("Still sending?");
		cleanup();

		// Point 5: 404 after 30 days shows plain text of the wake message in BotChatTab instead of vanishing.
		const wakeText = `Question agentq_expired_30d of agent:${NODE_ID}/${AGENT_ID}:\nShould we keep the legacy flag?\n- Yes\n- No\n\nUse agent_answer.`;
		const wakeEntry: CloudMessageEntry = {
			id: 42,
			type: "message",
			timestamp: NOW - 30_000,
			message: { role: "user", content: [{ type: "text", text: wakeText }] },
		};
		render(
			<BotChatTab
				bot={bot}
				cloudClient={makeChatClient([wakeEntry])}
				selectedConversationId={CONV_ID}
				attention={{ items: [], loading: false, error: null, unsupported: false, refresh: vi.fn() }}
				onGetAttention={vi.fn(async () => {
					throw new ApiError(404, "not_found", { error: "not_found" });
				})}
			/>,
		);
		const goneEl = await waitFor(() => {
			const el = document.querySelector<HTMLElement>('[data-bot-chat-question-gone="agentq_expired_30d"]');
			expect(el).not.toBeNull();
			return el!;
		});
		expect(goneEl.textContent).toContain("Should we keep the legacy flag?");
		cleanup();

		// Point 7: live nodes list overrides stale server `agent.online` snapshot.
		const staleOfflineItem = makeAgentQuestion({
			state: "open",
			agent: { nodeId: NODE_ID, agentId: AGENT_ID, requestId: REQ_ID, name: "Widen the replay window", online: false },
		});
		const onlineNode = makeNodeView([]);
		const offlineNode: NodeView = {
			...onlineNode,
			info: { ...onlineNode.info, online: false },
			link: { kind: "idle" } as unknown as NodeView["link"],
		};
		const liveView = render(<AttentionQuestion item={staleOfflineItem} from="chat" nodes={[onlineNode]} />);
		expect(document.querySelector("[data-question-offline]")).toBeNull();
		liveView.rerender(<AttentionQuestion item={staleOfflineItem} from="chat" nodes={[offlineNode]} />);
		expect(document.querySelector("[data-question-offline]")?.textContent).toBe("Machine offline");
		cleanup();

		// Base note: BotHomePane View resolved shows reloaded resolved agent_question with item, agent, questions, answers, delivery, unused, and no raw resolution.
		const reloadedRecord = {
			id: "agentq_reloaded_resolved",
			botId: BOT_ID,
			kind: "agent_question",
			title: "Should we widen the replay window?",
			status: "resolved",
			createdAt: NOW - 10_000,
			resolvedAt: NOW - 2_000,
			questions: [
				{
					question: "Should we widen the replay window?",
					options: [{ label: "Widen to 305s" }, { label: "Keep 300s" }],
				},
			],
			answers: ["Widen to 305s"],
			answeredFrom: "agent",
			delivery: "held",
			agent: { nodeId: NODE_ID, agentId: AGENT_ID, requestId: REQ_ID, name: "Widen the replay window", online: true },
			item: { no: 12, title: "Release 0.14" },
			unused: { answers: ["Keep 300s"], from: "bot" },
		} as unknown as BotNeedRecord;
		const reloadedResolved = normalizeNeed(reloadedRecord);
		const onOpenAgent = vi.fn();
		render(
			<MemoryRouter>
				<BotHomePane
					bot={bot}
					slotIndex={0}
					activity={selectBotActivity(bot, [], [])}
					needs={{ items: [], count: 0, complete: true, loading: false, error: null }}
					resolvedNeeds={[reloadedResolved]}
					conversations={[]}
					runs={[]}
					automations={[]}
					webhooks={[]}
					projectIds={[]}
					nodes={[makeNodeView([makeBotControlledAgent()])]}
					onOpenConversation={vi.fn()}
					onOpenAgent={onOpenAgent}
					onResolveNeed={vi.fn(async () => {})}
					onOpenSettings={vi.fn()}
					onDelete={vi.fn()}
				/>
			</MemoryRouter>,
		);
		fireEvent.click(screen.getByRole("button", { name: "View resolved" }));
		const reloadedList = document.querySelector<HTMLElement>("[data-bot-needs-resolved]")!;
		expect(reloadedList.textContent).toContain("#12 Release 0.14");
		expect(reloadedList.textContent).toContain("Widen the replay window");
		expect(reloadedList.textContent).toContain("Answered at the Agent");
		expect(reloadedList.textContent).toContain("Bot is paused");
		expect(reloadedList.textContent).toContain("Should we widen the replay window?");
		expect(reloadedList.textContent).toContain("Widen to 305s");
		expect(reloadedList.textContent).toContain("Bot's answer was not used: Keep 300s");
		fireEvent.click(reloadedList.querySelector<HTMLElement>(`[data-bot-need-resolved-agent="${NODE_ID}/${AGENT_ID}"]`)!);
		expect(onOpenAgent).toHaveBeenCalledWith(NODE_ID, AGENT_ID);
	});
});
