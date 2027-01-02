// @vitest-environment jsdom
import { createMemoryDevice, Outbox } from "@pika/outbox";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { ApiError, type CloudBotRecord } from "../src/lib/api";
import type { AttentionItem, AttentionListResponse, AttentionResolveRequest, AttentionUpdated } from "../src/nodes/contract";
import { MessageDrafts, MessageDraftsContext } from "../src/nodes/message-drafts";
import { type AttentionApiLike, type AttentionClientLike, type LostAttentionItem, useAttention } from "../src/nodes/useAttention";
import { AgentRail, RAIL_KEY, railAgents, useInbox } from "../src/nodes/workspace/AgentRail";
import { AttentionQuestion } from "../src/nodes/workspace/AttentionQuestion";
import { BotHomePane } from "../src/nodes/workspace/bots/BotHomePane";
import { BotNeedList } from "../src/nodes/workspace/bots/BotNeedRow";
import { type BotAttentionFeed, normalizeNeed, selectBotActivity, selectBotNeeds } from "../src/nodes/workspace/bots/botActivity";
import { gitCheckout, rail } from "./support/checkouts";
import { DEFAULT_REPO, makeNodeView } from "./support/workspace";

const TEST_REPO = gitCheckout("a", DEFAULT_REPO);
const TEST_RAIL = rail("mac", [TEST_REPO]);

function SidebarNeedsHarness({
	items,
	lost,
	onResolve,
	onForget,
}: {
	items: readonly AttentionItem[];
	lost: readonly LostAttentionItem[];
	onResolve?: (itemId: string, req: AttentionResolveRequest) => unknown;
	onForget?: (itemId: string) => void;
}) {
	const nodes = [makeNodeView("mac", [])];
	const agents = railAgents(nodes, () => "other");
	const map = new Map(agents.map((a) => [a.key, a]));
	const inbox = useInbox(agents, undefined, false);
	return (
		<div data-workspace="">
			<AgentRail
				nodes={nodes}
				agents={map}
				inbox={inbox}
				railNodeOf={() => TEST_RAIL}
				homeOf={() => "/home/dev"}
				onHover={() => {}}
				onAgent={() => {}}
				onNode={() => {}}
				onPlace={() => {}}
				canClosePane={() => false}
				onClosePane={() => {}}
				onKill={() => {}}
				attentionItems={items}
				lostAttention={lost}
				{...(onResolve ? { onResolveAttention: onResolve } : {})}
				{...(onForget ? { onForgetAttention: onForget } : {})}
			/>
		</div>
	);
}

const NOW = 1_796_649_300_000;

function makeQuestionItem(over: Partial<AttentionItem> = {}): AttentionItem {
	return {
		id: "ask_1",
		itemId: "ask_1",
		kind: "bot_question",
		source: "conv",
		state: "open",
		priority: "normal",
		attentionSeq: 5,
		projRev: 1,
		botId: "bot_1",
		convId: "cc_1",
		title: "Which version should we pin?",
		createdAt: NOW - 60_000,
		updatedAt: NOW - 60_000,
		questions: [
			{
				question: "Which wrangler version should we pin?",
				options: [
					{ label: "Pin 4.60", detail: "Restores green tests right away." },
					{ label: "Stay on 4.61", detail: "Widen the replay test margin." },
					{ label: "Fake clock only", detail: "Rewrite three async tests." },
					{ label: "Defer upgrade", detail: "Open an item and revisit next week." },
				],
			},
			{
				question: "Where should the fix land?",
				options: [
					{ label: "Only on main" },
					{ label: "main and rc2" },
					{ label: "Release branch only" },
					{ label: "Wait for QA" },
				],
			},
			{
				question: "中文发布说明要附带日志吗？",
				options: [
					{ label: "附带脱敏摘要" },
					{ label: "只发链接" },
					{ label: "附带完整日志" },
					{ label: "暂不发送" },
				],
			},
		],
		...over,
	};
}

function makeApprovalItem(over: Partial<AttentionItem> = {}): AttentionItem {
	return {
		id: "apr_1",
		itemId: "apr_1",
		kind: "host_approval",
		source: "conv",
		state: "open",
		priority: "high",
		attentionSeq: 8,
		projRev: 1,
		botId: "bot_1",
		convId: "cc_1",
		toolName: "cloud_mcp_call",
		title: "Open a pull request",
		targetSummary: "Call remote MCP github/create_pull_request",
		createdAt: NOW - 30_000,
		updatedAt: NOW - 30_000,
		...over,
	};
}

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("AttentionQuestion", () => {
	it("sends one answer for each question", async () => {
		const onResolve = vi.fn(async () => ({ ok: true }));
		const item = makeQuestionItem();
		const { container } = render(<AttentionQuestion item={item} from="bot_home" onResolve={onResolve} />);

		// First option of each question is marked Recommended.
		const recommendedBadges = screen.getAllByText("Recommended");
		expect(recommendedBadges).toHaveLength(3);

		const sendBtn = container.querySelector<HTMLButtonElement>('[data-attention-action="answer"]')!;
		expect(sendBtn.disabled).toBe(true);

		// Tapping an option selects and never sends.
		const q0 = container.querySelector<HTMLElement>('[data-question-card="0"]')!;
		const q1 = container.querySelector<HTMLElement>('[data-question-card="1"]')!;
		const q2 = container.querySelector<HTMLElement>('[data-question-card="2"]')!;
		fireEvent.click(within(q0).getByText("Pin 4.60"));
		expect(onResolve).not.toHaveBeenCalled();
		expect(sendBtn.disabled).toBe(true);

		// Second question: pick an option.
		fireEvent.click(within(q1).getByText("main and rc2"));
		expect(sendBtn.disabled).toBe(true);

		// Third question: write own words in Chinese.
		const other2 = within(q2).getByPlaceholderText("Other answer…");
		fireEvent.change(other2, { target: { value: "只贴关键报错行即可" } });
		expect(sendBtn.disabled).toBe(false);

		fireEvent.click(sendBtn);
		await waitFor(() =>
			expect(onResolve).toHaveBeenCalledWith("ask_1", {
				action: "answer",
				answers: ["Pin 4.60", "main and rc2", "只贴关键报错行即可"],
				from: "bot_home",
			}),
		);
	});

	it("keeps the draft after a reload and in the other place", async () => {
		const device = createMemoryDevice();
		const outbox1 = new Outbox(device);
		const drafts1 = new MessageDrafts(outbox1);
		const stop1 = drafts1.connect();
		await drafts1.ready();

		const item = makeQuestionItem({
			itemId: "ask_sync",
			questions: [
				{
					question: "Which target?",
					options: [{ label: "Staging" }, { label: "Production" }],
				},
			],
		});
		const onResolve = vi.fn(async () => {
			throw new Error("Offline");
		});

		// Render the same question in Needs you and Bot Home side by side.
		const view = render(
			<MessageDraftsContext.Provider value={drafts1}>
				<div data-place="needs-you">
					<AttentionQuestion item={item} from="needs_you" onResolve={onResolve} />
				</div>
				<div data-place="bot-home">
					<AttentionQuestion item={item} from="bot_home" onResolve={onResolve} />
				</div>
			</MessageDraftsContext.Provider>,
		);

		const needsYouEl = view.container.querySelector<HTMLElement>('[data-place="needs-you"]')!;
		const botHomeEl = view.container.querySelector<HTMLElement>('[data-place="bot-home"]')!;
		const needsInput = within(needsYouEl).getByPlaceholderText("Other answer…") as HTMLInputElement;
		fireEvent.change(needsInput, { target: { value: "Deploy after nightly checks" } });

		// The other place sees the exact same typed words.
		await waitFor(() => {
			const homeInput = within(botHomeEl).getByPlaceholderText("Other answer…") as HTMLInputElement;
			expect(homeInput.value).toBe("Deploy after nightly checks");
		});

		// A failed send keeps the draft and shows Retry.
		fireEvent.click(within(needsYouEl).getByRole("button", { name: "Send answer" }));
		await waitFor(() => expect(within(needsYouEl).getByRole("alert").textContent).toContain("Offline"));
		expect(within(needsYouEl).getByRole("button", { name: "Retry" })).toBeTruthy();
		expect(needsInput.value).toBe("Deploy after nightly checks");

		// Dismissing with typed words asks before discarding, without explanatory copy.
		fireEvent.click(within(needsYouEl).getByRole("button", { name: "Dismiss" }));
		const dialog = screen.getByRole("dialog");
		expect(within(dialog).getByText("Discard your answer?")).toBeTruthy();
		expect(dialog.textContent).not.toContain("Dismissing this question");
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(needsInput.value).toBe("Deploy after nightly checks");

		// Wait for persistence, unmount, and simulate a full page reload with a fresh Outbox + MessageDrafts on the same device.
		await new Promise((resolve) => setTimeout(resolve, 25));
		view.unmount();
		stop1();
		drafts1.dispose();
		outbox1.dispose();

		const outbox2 = new Outbox(device);
		const drafts2 = new MessageDrafts(outbox2);
		const stop2 = drafts2.connect();
		await drafts2.ready();

		const onResolveOk = vi.fn(async () => ({ ok: true }));
		const reloaded = render(
			<MessageDraftsContext.Provider value={drafts2}>
				<AttentionQuestion item={item} from="bot_home" onResolve={onResolveOk} />
			</MessageDraftsContext.Provider>,
		);
		await waitFor(() => {
			const restoredInput = reloaded.getByPlaceholderText("Other answer…") as HTMLInputElement;
			expect(restoredInput.value).toBe("Deploy after nightly checks");
		});

		// Successful 200 removes the draft.
		fireEvent.click(reloaded.getByRole("button", { name: "Send answer" }));
		await waitFor(() => expect(onResolveOk).toHaveBeenCalledTimes(1));
		expect(drafts2.answers.read("attention", "ask_sync")).toBeUndefined();

		reloaded.unmount();
		stop2();
		drafts2.dispose();
		outbox2.dispose();
	});

	it("shows the winner with its place and keeps the own words after 409", async () => {
		const device = createMemoryDevice();
		const outbox = new Outbox(device);
		const drafts = new MessageDrafts(outbox);
		const stop = drafts.connect();
		await drafts.ready();

		const openItem = makeQuestionItem({
			itemId: "ask_409",
			questions: [
				{
					question: "Which version should we pin?",
					options: [{ label: "Pin 4.60" }, { label: "Stay on 4.61" }],
				},
			],
		});
		const winner: AttentionItem = {
			...openItem,
			state: "resolved",
			attentionSeq: 6,
			answers: ["Pin 4.60"],
			answeredFrom: "phone",
			delivery: "delivered",
			resolvedAt: NOW,
		};

		const api: AttentionApiLike = {
			attention: vi.fn(async (): Promise<AttentionListResponse> => ({ attentionSeq: 5, items: [openItem] })),
			resolveAttention: vi.fn(async () => {
				throw new ApiError(409, "attention item is already closed", {
					error: "already_answered",
					details: { item: winner },
				});
			}),
			ackAttention: vi.fn(async (seq) => ({ ok: true, ackedSeq: seq })),
		};

		const { result } = renderHook(() => useAttention({ api, enabled: true }));
		await waitFor(() => expect(result.current.openItems).toHaveLength(1));

		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

		const forgetSpy = vi.fn((id: string) => result.current.forget(id));
		const onResolve = (id: string, req: AttentionResolveRequest) => result.current.resolve(id, req);

		localStorage.setItem(RAIL_KEY, JSON.stringify({ view: "project" }));
		const { container, rerender } = render(
			<MessageDraftsContext.Provider value={drafts}>
				<SidebarNeedsHarness items={result.current.openItems} lost={result.current.lost} onResolve={onResolve} onForget={forgetSpy} />
			</MessageDraftsContext.Provider>,
		);

		const bell = container.querySelector<HTMLButtonElement>("[data-rail-needs-filter]")!;
		if (bell.getAttribute("aria-pressed") === "false") fireEvent.click(bell);
		fireEvent.click(container.querySelector<HTMLButtonElement>('[data-pinned-attention-row="ask_409"]')!);

		const input = screen.getByPlaceholderText("Other answer…") as HTMLTextAreaElement;
		expect(input.tagName).toBe("TEXTAREA");
		expect(input.getAttribute("aria-label")).toContain("Which version should we pin?");
		fireEvent.change(input, { target: { value: "Stay on 4.61 with wider margin" } });
		fireEvent.click(screen.getByRole("button", { name: "Send answer" }));

		// Hook moved the winner to `lost`, removed it from `openItems`, and did not count it in `openCount`.
		await waitFor(() => expect(result.current.lost).toHaveLength(1));
		expect(result.current.openItems).toEqual([]);
		expect(result.current.openCount).toBe(0);

		// selectBotNeeds includes the lost row for display while keeping count at 0.
		const botFeed: BotAttentionFeed = {
			items: result.current.items,
			lost: result.current.lost,
			loading: false,
			error: null,
			unsupported: false,
			refresh: vi.fn(),
			forget: forgetSpy,
		};
		const botNeeds = selectBotNeeds(botFeed, { id: "bot_1", openNeedsCount: 0 });
		expect(botNeeds.count).toBe(0);
		expect(botNeeds.items).toHaveLength(1);
		expect(botNeeds.items[0]?.lost).toBe(true);

		rerender(
			<MessageDraftsContext.Provider value={drafts}>
				<SidebarNeedsHarness items={result.current.openItems} lost={result.current.lost} onResolve={onResolve} onForget={forgetSpy} />
			</MessageDraftsContext.Provider>,
		);

		const statusEl = screen.getByRole("status");
		expect(statusEl.textContent).toContain("Already answered");
		expect(screen.getByText("Pin 4.60")).toBeTruthy();
		expect(screen.getByText("Answered on the phone")).toBeTruthy();
		expect(screen.getByText("Your answer was not sent")).toBeTruthy();
		expect(screen.getByText("Stay on 4.61 with wider margin")).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "Copy" }));
		expect(writeText).toHaveBeenCalledWith("Stay on 4.61 with wider margin");

		// Dismissing the lost card only forgets it locally and removes the draft — no second resolve call.
		expect(api.resolveAttention).toHaveBeenCalledTimes(1);
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(forgetSpy).toHaveBeenCalledWith("ask_409");
		expect(api.resolveAttention).toHaveBeenCalledTimes(1);
		expect(drafts.answers.read("attention", "ask_409")).toBeUndefined();

		stop();
		drafts.dispose();
		outbox.dispose();
	});

	it("shows held and failed delivery and wires metadata.conversationId for answer-failed notices", () => {
		const base = makeQuestionItem({
			state: "resolved",
			questions: [{ question: "Ship rc2?", options: [{ label: "Yes" }, { label: "No" }] }],
			answers: ["Yes"],
			answeredFrom: "bot_home",
		});

		const { rerender } = render(<AttentionQuestion item={{ ...base, delivery: "held" }} from="bot_home" />);
		expect(screen.getByText("Yes")).toBeTruthy();
		expect(screen.getByText("Answered in Bot Home")).toBeTruthy();
		expect(screen.getByText("Bot is paused")).toBeTruthy();

		rerender(<AttentionQuestion item={{ ...base, delivery: "failed" }} from="bot_home" />);
		expect(screen.getByText("Not delivered")).toBeTruthy();

		rerender(<AttentionQuestion item={{ ...base, delivery: "pending" }} from="bot_home" />);
		expect(screen.getByText("Sending")).toBeTruthy();

		// Delivered hides the delivery status line.
		rerender(<AttentionQuestion item={{ ...base, delivery: "delivered" }} from="bot_home" />);
		expect(screen.queryByText("Sending")).toBeNull();
		expect(screen.queryByText("Bot is paused")).toBeNull();
		expect(screen.queryByText("Not delivered")).toBeNull();

		// Resolved without answers (owner typed in the chat) shows "Answered in the chat".
		rerender(<AttentionQuestion item={{ ...base, answers: undefined, answeredFrom: undefined, delivery: undefined }} from="chat" />);
		expect(screen.getByText("Answered in the chat")).toBeTruthy();

		// normalizeNeed takes convId from metadata.conversationId for bot_failure notices so Open run works.
		const notice = normalizeNeed({
			id: "answer_failed:ask_1",
			itemId: "answer_failed:ask_1",
			kind: "bot_failure",
			source: "pika",
			state: "open",
			priority: "high",
			attentionSeq: 9,
			projRev: 1,
			botId: "bot_1",
			convId: null,
			title: "Answer not delivered",
			body: 'Answer to "Ship rc2?":\nYes\n\nThe chat is closed.',
			metadata: { sourceKind: "answer", conversationId: "cc_origin", questionId: "ask_1" },
			createdAt: NOW,
			updatedAt: NOW,
		});
		expect(notice.convId).toBe("cc_origin");
	});

	it("keeps a host_approval cancelled with 409 destination_changed in lost even when the row closed before the reply arrived", async () => {
		const approval = makeApprovalItem();
		const serverMsg = "The settings of this tool changed after you were asked, so the approval was cancelled. The Bot may ask again.";

		let resolvePost!: (value: never) => void;
		let rejectPost!: (err: unknown) => void;
		const postPromise = new Promise<never>((res, rej) => {
			resolvePost = res;
			rejectPost = rej;
		});
		void resolvePost;

		const listeners = new Set<(event: AttentionUpdated) => void>();
		const client: AttentionClientLike = {
			attentionSeq: 8,
			getSnapshot: () => ({ status: "open" }),
			onAttentionUpdated: (fn) => {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		};

		let attentionCall = 0;
		const api: AttentionApiLike = {
			attention: vi.fn(async (params): Promise<AttentionListResponse> => {
				attentionCall += 1;
				if (attentionCall === 1) return { attentionSeq: 8, items: [approval] };
				if (params?.sinceSeq === 8) {
					return {
						attentionSeq: 9,
						items: [],
						closed: [
							{
								itemId: "apr_1",
								kind: "host_approval",
								convId: "cc_1",
								botId: "bot_1",
								closedState: "cancelled",
								attentionSeq: 9,
								closedAt: NOW,
							},
						],
					};
				}
				return { attentionSeq: 9, items: [] };
			}),
			resolveAttention: vi.fn(() => postPromise),
			ackAttention: vi.fn(async (seq) => ({ ok: true, ackedSeq: seq })),
		};

		const { result } = renderHook(() => useAttention({ api, client, enabled: true }));
		await waitFor(() => expect(result.current.openItems).toHaveLength(1));

		// Start approving; before the HTTP 409 returns, attention_updated closes the row on the feed!
		let approveError: unknown;
		const pendingApprove = result.current.resolve("apr_1", { action: "approve" }).catch((err) => {
			approveError = err;
		});

		act(() => {
			for (const listener of listeners) {
				listener({
					type: "attention_updated",
					attentionSeq: 9,
					updatedAt: NOW,
					itemId: "apr_1",
					kind: "host_approval",
					state: "cancelled",
				});
			}
		});
		await waitFor(() => expect(result.current.openItems).toEqual([]));

		// Now the 409 destination_changed reply arrives.
		await act(async () => {
			rejectPost(
				new ApiError(409, serverMsg, {
					error: "destination_changed",
					message: serverMsg,
					approvalId: "apr_1",
					state: "cancelled",
					projRev: 2,
				}),
			);
			await pendingApprove;
		});

		expect(approveError).toBeInstanceOf(ApiError);
		expect(result.current.openCount).toBe(0);
		expect(result.current.lost).toHaveLength(1);
		expect(result.current.lost[0]?.item.state).toBe("cancelled");
		expect(result.current.lost[0]?.message).toBe(serverMsg);

		// Render in Needs you (real AgentRail sidebar path) -> auto-opens Needs you, shows Cancelled + server message, Dismiss forgets it.
		localStorage.setItem(RAIL_KEY, JSON.stringify({ view: "project" }));
		const onForgetFeed = vi.fn();
		const railView = render(
			<SidebarNeedsHarness items={result.current.openItems} lost={result.current.lost} onForget={onForgetFeed} />,
		);
		await waitFor(() => expect(railView.getByRole("alert").textContent).toBe(serverMsg));
		expect(railView.getAllByText("Cancelled").length).toBeGreaterThan(0);
		expect(railView.queryByRole("button", { name: "Approve" })).toBeNull();
		expect(railView.queryByRole("button", { name: "Deny" })).toBeNull();
		fireEvent.click(railView.getByRole("button", { name: "Dismiss" }));
		expect(onForgetFeed).toHaveBeenCalledWith("apr_1");
		railView.unmount();

		// Render in Bot Home (selectBotNeeds + BotNeedList) -> count stays 0, row opens automatically with server message.
		const botNeeds = selectBotNeeds(
			{
				items: result.current.items,
				lost: result.current.lost,
				loading: false,
				error: null,
				unsupported: false,
				refresh: vi.fn(),
				forget: result.current.forget,
			},
			{ id: "bot_1", openNeedsCount: 0 },
		);
		expect(botNeeds.count).toBe(0);
		expect(botNeeds.items).toHaveLength(1);

		const onForgetBot = vi.fn((id: string) => result.current.forget(id));
		const botView = render(
			<BotNeedList
				items={botNeeds.items}
				automations={[]}
				canRun
				now={NOW}
				onResolveNeed={vi.fn(async () => {})}
				onForgetNeed={onForgetBot}
				onOpenConversation={vi.fn()}
			/>,
		);
		await waitFor(() => expect(botView.getByRole("alert").textContent).toBe(serverMsg));
		expect(botView.queryByRole("button", { name: "Approve" })).toBeNull();
		fireEvent.click(botView.getByRole("button", { name: "Dismiss" }));
		expect(onForgetBot).toHaveBeenCalledWith("apr_1");
	});

	it("keeps every 409 approval refusal whose state is cancelled, denied, or expired", async () => {
		for (const [code, state, label] of [
			["bot_paused", "cancelled", "Cancelled"],
			["policy_denied", "denied", "Denied"],
			["approval_expired", "expired", "Expired"],
		] as const) {
			const approval = makeApprovalItem({ itemId: `apr_${code}`, id: `apr_${code}` });
			const serverMsg = `Approval rejected (${code}) and transitioned to '${state}'`;
			const api: AttentionApiLike = {
				attention: vi.fn(async (): Promise<AttentionListResponse> => ({ attentionSeq: 8, items: [approval] })),
				resolveAttention: vi.fn(async () => {
					throw new ApiError(409, serverMsg, {
						error: code,
						message: serverMsg,
						approvalId: approval.itemId,
						state,
						projRev: 2,
					});
				}),
				ackAttention: vi.fn(async (seq) => ({ ok: true, ackedSeq: seq })),
			};
			const { result, unmount } = renderHook(() => useAttention({ api, enabled: true }));
			await waitFor(() => expect(result.current.openItems).toHaveLength(1));

			await act(async () => {
				await expect(result.current.resolve(approval.itemId, { action: "approve" })).rejects.toBeInstanceOf(ApiError);
			});

			expect(result.current.openItems).toEqual([]);
			expect(result.current.lost).toHaveLength(1);
			expect(result.current.lost[0]?.item.state).toBe(state);
			expect(result.current.lost[0]?.message).toBe(serverMsg);

			const botNeeds = selectBotNeeds(
				{
					items: result.current.items,
					lost: result.current.lost,
					loading: false,
					error: null,
					unsupported: false,
					refresh: vi.fn(),
					forget: result.current.forget,
				},
				{ id: "bot_1", openNeedsCount: 0 },
			);
			const botView = render(
				<BotNeedList
					items={botNeeds.items}
					automations={[]}
					canRun
					now={NOW}
					onResolveNeed={vi.fn(async () => {})}
					onForgetNeed={result.current.forget}
					onOpenConversation={vi.fn()}
				/>,
			);
			await waitFor(() => expect(botView.getByRole("alert").textContent).toBe(serverMsg));
			expect(botView.getByText(label)).toBeTruthy();
			expect(botView.queryByRole("button", { name: "Approve" })).toBeNull();
			botView.unmount();
			unmount();
		}
	});

	it("does not put an already-closed bot_failure or notice into lost on 409", async () => {
		const failureItem: AttentionItem = {
			id: "fail_1",
			itemId: "fail_1",
			kind: "bot_failure",
			source: "pika",
			state: "open",
			priority: "high",
			attentionSeq: 10,
			projRev: 1,
			botId: "bot_1",
			title: "Nightly sweep failed",
			createdAt: NOW - 60_000,
			updatedAt: NOW - 60_000,
		};
		const closedFailure: AttentionItem = { ...failureItem, state: "resolved", attentionSeq: 11, resolvedAt: NOW };
		const api: AttentionApiLike = {
			attention: vi.fn(async (): Promise<AttentionListResponse> => ({ attentionSeq: 10, items: [failureItem] })),
			resolveAttention: vi.fn(async () => {
				throw new ApiError(409, "Already closed", {
					error: "already_resolved",
					details: { item: closedFailure },
				});
			}),
			ackAttention: vi.fn(async (seq) => ({ ok: true, ackedSeq: seq })),
		};
		const { result } = renderHook(() => useAttention({ api, enabled: true }));
		await waitFor(() => expect(result.current.openItems).toHaveLength(1));

		await act(async () => {
			await expect(result.current.resolve("fail_1", { action: "dismiss" })).rejects.toBeInstanceOf(ApiError);
		});

		expect(result.current.openItems).toEqual([]);
		expect(result.current.lost).toEqual([]);
	});

	it("keeps the draft when collapsing and reopening a question row while sending and pressing Send answer again", async () => {
		const device = createMemoryDevice();
		const outbox = new Outbox(device);
		const drafts = new MessageDrafts(outbox);
		const stop = drafts.connect();
		await drafts.ready();

		const item = makeQuestionItem({
			itemId: "ask_in_flight",
			questions: [{ question: "Ship today?", options: [{ label: "Yes" }, { label: "No" }] }],
		});
		let rejectFirst!: (err: unknown) => void;
		const firstPending = new Promise<void>((_, rej) => {
			rejectFirst = rej;
		});
		const onResolveNeed = vi.fn(() => firstPending);

		const { container } = render(
			<MessageDraftsContext.Provider value={drafts}>
				<BotNeedList
					items={[normalizeNeed(item)]}
					automations={[]}
					canRun
					now={NOW}
					onResolveNeed={onResolveNeed}
					onOpenConversation={vi.fn()}
				/>
			</MessageDraftsContext.Provider>,
		);

		const toggle = container.querySelector<HTMLButtonElement>('[data-bot-need-toggle="ask_in_flight"]')!;
		fireEvent.click(toggle);
		const input = screen.getByPlaceholderText("Other answer…") as HTMLInputElement | HTMLTextAreaElement;
		fireEvent.change(input, { target: { value: "Wait for Windows trace first" } });
		fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
		expect(onResolveNeed).toHaveBeenCalledTimes(1);

		// Collapse and reopen while first request is still in flight.
		fireEvent.click(toggle);
		fireEvent.click(toggle);

		const reopenedInput = screen.getByPlaceholderText("Other answer…") as HTMLInputElement | HTMLTextAreaElement;
		expect(reopenedInput.value).toBe("Wait for Windows trace first");
		fireEvent.click(screen.getByRole("button", { name: "Send answer" }));

		// Must not treat the in-flight guard as success or clear the draft!
		await waitFor(() => {
			expect(onResolveNeed).toHaveBeenCalledTimes(1);
			expect(drafts.answers.read("attention", "ask_in_flight")?.answers["0"]?.otherText).toBe("Wait for Windows trace first");
		});
		expect((screen.getByPlaceholderText("Other answer…") as HTMLInputElement | HTMLTextAreaElement).value).toBe(
			"Wait for Windows trace first",
		);

		rejectFirst(new Error("Offline"));
		await firstPending.catch(() => {});
		stop();
		drafts.dispose();
		outbox.dispose();
	});

	it("submits with Command+Enter, keeps line breaks on plain Enter, and ignores Enter during composition", async () => {
		const onResolve = vi.fn(async () => ({ ok: true }));
		const item = makeQuestionItem({
			itemId: "ask_keys",
			questions: [
				{
					question: "First line\nLong_identifier_without_spaces_for_wrapping_check_1234567890",
					options: [{ label: "Pin 4.60" }, { label: "Stay on 4.61" }],
				},
			],
		});
		const { container } = render(<AttentionQuestion item={item} from="bot_home" onResolve={onResolve} />);

		const promptEl = container.querySelector<HTMLElement>("[data-ask-user-prompt]")!;
		expect(promptEl.className).toContain("whitespace-pre-wrap");
		expect(promptEl.className).toContain("[overflow-wrap:anywhere]");

		const otherField = container.querySelector<HTMLTextAreaElement>('[data-ask-user-other-input="0"]')!;
		expect(otherField.tagName).toBe("TEXTAREA");
		expect(otherField.getAttribute("rows")).toBe("1");
		expect(otherField.className).toContain("[field-sizing:content]");
		expect(otherField.getAttribute("aria-label")).toContain("Other answer for");

		fireEvent.change(otherField, { target: { value: "第一行说明\n第二行补充更多上下文" } });

		// Plain Enter stays in the growing field and never sends.
		fireEvent.keyDown(otherField, { key: "Enter" });
		expect(onResolve).not.toHaveBeenCalled();

		// Enter during IME composition does nothing.
		fireEvent.keyDown(otherField, { key: "Enter", metaKey: true, keyCode: 229 });
		expect(onResolve).not.toHaveBeenCalled();

		// Command+Enter sends the multi-line own answer intact.
		fireEvent.keyDown(otherField, { key: "Enter", metaKey: true });
		await waitFor(() =>
			expect(onResolve).toHaveBeenCalledWith("ask_keys", {
				action: "answer",
				answers: ["第一行说明\n第二行补充更多上下文"],
				from: "bot_home",
			}),
		);
	});

	it("handles 409 of a question through BotNeedList without repeating the title or showing Sending", async () => {
		const device = createMemoryDevice();
		const outbox = new Outbox(device);
		const drafts = new MessageDrafts(outbox);
		const stop = drafts.connect();
		await drafts.ready();

		const firstPrompt = "wrangler 4.61 导致异步测试时钟前进，先怎么处理？";
		const openItem = makeQuestionItem({
			itemId: "ask_list_409",
			title: firstPrompt,
			questions: [
				{
					question: firstPrompt,
					options: [{ label: "固定在 4.60" }, { label: "升级到 4.61" }],
				},
			],
		});
		const winner: AttentionItem = {
			...openItem,
			state: "resolved",
			attentionSeq: 9,
			answers: ["固定在 4.60"],
			answeredFrom: "phone",
			delivery: "pending",
			resolvedAt: NOW,
		};

		const api: AttentionApiLike = {
			attention: vi.fn(async (): Promise<AttentionListResponse> => ({ attentionSeq: 5, items: [openItem] })),
			resolveAttention: vi.fn(async () => {
				throw new ApiError(409, "attention item is already closed", {
					error: "already_answered",
					details: { item: winner },
				});
			}),
			ackAttention: vi.fn(async (seq) => ({ ok: true, ackedSeq: seq })),
		};
		const { result } = renderHook(() => useAttention({ api, enabled: true }));
		await waitFor(() => expect(result.current.openItems).toHaveLength(1));

		const forgetSpy = vi.fn((id: string) => result.current.forget(id));
		const makeNeeds = () =>
			selectBotNeeds(
				{
					items: result.current.items,
					lost: result.current.lost,
					loading: false,
					error: null,
					unsupported: false,
					refresh: vi.fn(),
					forget: forgetSpy,
				},
				{ id: "bot_1", openNeedsCount: result.current.openCount },
			);

		const onResolveNeed = vi.fn(async (id: string, action: string, payload?: unknown) => {
			if (action === "answer" && payload && typeof payload === "object" && "answers" in payload) {
				const p = payload as { answers: string[]; from: "bot_home" };
				await result.current.resolve(id, { action: "answer", answers: p.answers, from: p.from });
			}
		});

		const { container, rerender } = render(
			<MessageDraftsContext.Provider value={drafts}>
				<BotNeedList
					items={makeNeeds().items}
					automations={[]}
					canRun
					now={NOW}
					onResolveNeed={onResolveNeed}
					onForgetNeed={forgetSpy}
					onOpenConversation={vi.fn()}
				/>
			</MessageDraftsContext.Provider>,
		);

		fireEvent.click(container.querySelector<HTMLButtonElement>('[data-bot-need-toggle="ask_list_409"]')!);
		// Title equals the first question: it is printed once, never twice.
		expect(screen.getAllByText(firstPrompt)).toHaveLength(1);

		const input = screen.getByPlaceholderText("Other answer…") as HTMLTextAreaElement;
		fireEvent.change(input, { target: { value: "先在 worker 测试使用假时钟" } });
		fireEvent.click(screen.getByRole("button", { name: "Send answer" }));

		await waitFor(() => expect(result.current.lost).toHaveLength(1));
		rerender(
			<MessageDraftsContext.Provider value={drafts}>
				<BotNeedList
					items={makeNeeds().items}
					automations={[]}
					canRun
					now={NOW}
					onResolveNeed={onResolveNeed}
					onForgetNeed={forgetSpy}
					onOpenConversation={vi.fn()}
				/>
			</MessageDraftsContext.Provider>,
		);

		expect(screen.getByRole("status").textContent).toContain("Already answered");
		expect(screen.getByText("固定在 4.60")).toBeTruthy();
		expect(screen.getByText("Answered on the phone")).toBeTruthy();
		expect(screen.getByText("先在 worker 测试使用假时钟")).toBeTruthy();
		// A lost card never leaves transient "Sending" stuck until dismissed.
		expect(screen.queryByText("Sending")).toBeNull();
		// Title is still printed only once in the lost row.
		expect(screen.getAllByText(firstPrompt)).toHaveLength(1);

		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(forgetSpy).toHaveBeenCalledWith("ask_list_409");
		expect(onResolveNeed).toHaveBeenCalledTimes(1);

		stop();
		drafts.dispose();
		outbox.dispose();
	});

	it("shows both the place and Bot is paused in View resolved after answering a paused Bot", () => {
		const pausedBot: CloudBotRecord = {
			id: "bot_paused_1",
			botId: "bot_paused_1",
			slug: "oncall-triage",
			name: "Oncall Triage",
			preset: "proposer",
			permissionMode: "propose-only",
			enabled: true,
			paused: true,
			botEpoch: 2,
			hostGeneration: 1,
			revision: 1,
			createdAt: NOW - 10_000,
			updatedAt: NOW - 5_000,
		};
		const resolvedNeed = normalizeNeed(
			makeQuestionItem({
				itemId: "ask_paused",
				botId: pausedBot.id,
				state: "resolved",
				title: "Rotate credentials now?",
				questions: [{ question: "Rotate credentials now?", options: [{ label: "Rotate" }, { label: "Wait" }] }],
				answers: ["Rotate"],
				answeredFrom: "bot_home",
				delivery: "held",
				resolvedAt: NOW - 1_000,
			}),
		);
		const { container } = render(
			<MemoryRouter>
				<BotHomePane
					bot={pausedBot}
					slotIndex={0}
					activity={selectBotActivity(pausedBot, [], [])}
					needs={{ items: [], count: 0, complete: true, loading: false, error: null }}
					resolvedNeeds={[resolvedNeed]}
					conversations={[]}
					runs={[]}
					automations={[]}
					webhooks={[]}
					projectIds={[]}
					onOpenConversation={vi.fn()}
					onOpenAgent={vi.fn()}
					onResolveNeed={vi.fn(async () => {})}
					onOpenSettings={vi.fn()}
					onDelete={vi.fn()}
				/>
			</MemoryRouter>,
		);

		fireEvent.click(screen.getByRole("button", { name: "View resolved" }));
		expect(container.querySelector('[data-bot-need-resolved-place="ask_paused"]')?.textContent).toBe("Answered in Bot Home");
		expect(container.querySelector('[data-bot-need-resolved-delivery="held"]')?.textContent).toBe("Bot is paused");
		expect(container.textContent).toContain("Rotate");
	});

	it("shows a question answered elsewhere as a lost card when unsent words exist, and drops it without unsent words", async () => {
		const device = createMemoryDevice();
		const outbox = new Outbox(device);
		const drafts = new MessageDrafts(outbox);
		const stop = drafts.connect();
		await drafts.ready();

		const qWithWords = makeQuestionItem({
			itemId: "ask_closed_with_words",
			id: "ask_closed_with_words",
			title: "Pin 4.60 or upgrade?",
			questions: [{ question: "Pin 4.60 or upgrade?", options: [{ label: "Pin 4.60" }, { label: "Upgrade" }] }],
		});
		const qWithoutWords = makeQuestionItem({
			itemId: "ask_closed_no_words",
			id: "ask_closed_no_words",
			title: "Run nightly sweep?",
			questions: [{ question: "Run nightly sweep?", options: [{ label: "Yes" }, { label: "No" }] }],
		});
		const winner: AttentionItem = {
			...qWithWords,
			state: "resolved",
			attentionSeq: 12,
			answers: ["Pin 4.60"],
			answeredFrom: "phone",
			delivery: "delivered",
			resolvedAt: NOW,
		};

		// Owner has typed unsent words on qWithWords, and only tapped a radio option (no words) on qWithoutWords.
		drafts.answers.write("attention", "ask_closed_with_words", {
			answers: { "0": { selected: [], otherActive: true, otherText: "Hold off until Windows trace lands" } },
			note: "",
			noteOpen: false,
		});
		drafts.answers.write("attention", "ask_closed_no_words", {
			answers: { "0": { selected: ["0"], otherActive: false, otherText: "" } },
			note: "",
			noteOpen: false,
		});

		const listeners = new Set<(event: AttentionUpdated) => void>();
		const client: AttentionClientLike = {
			attentionSeq: 5,
			getSnapshot: () => ({ status: "open" }),
			onAttentionUpdated: (fn) => {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
		};
		let callCount = 0;
		const getAttention = vi.fn(async (id: string) => ({ item: id === "ask_closed_with_words" ? winner : qWithoutWords }));
		const api: AttentionApiLike = {
			attention: vi.fn(async (params): Promise<AttentionListResponse> => {
				callCount += 1;
				if (callCount === 1) return { attentionSeq: 5, items: [qWithWords, qWithoutWords] };
				if (params?.sinceSeq === 5) {
					return {
						attentionSeq: 12,
						items: [],
						closed: [
							{
								itemId: "ask_closed_with_words",
								kind: "bot_question",
								convId: "cc_1",
								botId: "bot_1",
								closedState: "resolved",
								attentionSeq: 11,
								closedAt: NOW,
							},
							{
								itemId: "ask_closed_no_words",
								kind: "bot_question",
								convId: "cc_1",
								botId: "bot_1",
								closedState: "resolved",
								attentionSeq: 12,
								closedAt: NOW,
							},
						],
					};
				}
				return { attentionSeq: 12, items: [] };
			}),
			resolveAttention: vi.fn(async () => ({ ok: true, attentionSeq: 13, item: winner })),
			ackAttention: vi.fn(async (seq) => ({ ok: true, ackedSeq: seq })),
			getAttention,
		};

		const wrapper = ({ children }: { children: React.ReactNode }) => (
			<MessageDraftsContext.Provider value={drafts}>{children}</MessageDraftsContext.Provider>
		);
		const { result } = renderHook(() => useAttention({ api, client, enabled: true }), { wrapper });
		await waitFor(() => expect(result.current.openItems).toHaveLength(2));

		// Another device answers both questions; attention_updated triggers delta sync.
		act(() => {
			for (const listener of listeners) {
				listener({
					type: "attention_updated",
					attentionSeq: 12,
					updatedAt: NOW,
					itemId: "ask_closed_no_words",
					kind: "bot_question",
					state: "resolved",
				});
			}
		});

		await waitFor(() => expect(result.current.openItems).toEqual([]));
		await waitFor(() => expect(result.current.lost).toHaveLength(1));
		expect(result.current.openCount).toBe(0);
		expect(result.current.lost[0]?.item.itemId).toBe("ask_closed_with_words");
		expect(result.current.lost[0]?.item.answers).toEqual(["Pin 4.60"]);
		expect(getAttention).toHaveBeenCalledTimes(1);
		expect(getAttention).toHaveBeenCalledWith("ask_closed_with_words");

		// Renders as a lost card in Bot Home with the winner, place, own words, Copy, and Dismiss.
		const forgetSpy = vi.fn((id: string) => result.current.forget(id));
		const botNeeds = selectBotNeeds(
			{
				items: result.current.items,
				lost: result.current.lost,
				loading: false,
				error: null,
				unsupported: false,
				refresh: vi.fn(),
				forget: forgetSpy,
			},
			{ id: "bot_1", openNeedsCount: 0 },
		);
		const view = render(
			<MessageDraftsContext.Provider value={drafts}>
				<BotNeedList
					items={botNeeds.items}
					automations={[]}
					canRun
					now={NOW}
					onResolveNeed={vi.fn(async () => {})}
					onForgetNeed={forgetSpy}
					onOpenConversation={vi.fn()}
				/>
			</MessageDraftsContext.Provider>,
		);

		await waitFor(() => expect(view.getByRole("status").textContent).toContain("Already answered"));
		expect(view.getByText("Pin 4.60")).toBeTruthy();
		expect(view.getByText("Answered on the phone")).toBeTruthy();
		expect(view.getByText("Your answer was not sent")).toBeTruthy();
		expect(view.getByText("Hold off until Windows trace lands")).toBeTruthy();

		fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
		expect(forgetSpy).toHaveBeenCalledWith("ask_closed_with_words");
		expect(drafts.answers.read("attention", "ask_closed_with_words")).toBeUndefined();

		view.unmount();
		stop();
		drafts.dispose();
		outbox.dispose();
	});

	it("restores a closed question with unsent words as a lost card after a reload with a fresh MessageDrafts", async () => {
		const device = createMemoryDevice();
		const outbox1 = new Outbox(device);
		const drafts1 = new MessageDrafts(outbox1);
		const stop1 = drafts1.connect();
		await drafts1.ready();

		drafts1.answers.write("attention", "ask_reload_lost", {
			answers: { "0": { selected: [], otherActive: true, otherText: "Keep 4.60 until Monday" } },
			note: "",
			noteOpen: false,
		});
		await new Promise((resolve) => setTimeout(resolve, 25));
		stop1();
		drafts1.dispose();
		outbox1.dispose();

		// Fresh MessageDrafts over the same storage (simulates reload; nobody called answers.read yet).
		const outbox2 = new Outbox(device);
		const drafts2 = new MessageDrafts(outbox2);
		const stop2 = drafts2.connect();
		await drafts2.ready();

		const winner = makeQuestionItem({
			itemId: "ask_reload_lost",
			id: "ask_reload_lost",
			state: "resolved",
			attentionSeq: 14,
			questions: [{ question: "Pin 4.60?", options: [{ label: "Yes" }, { label: "No" }] }],
			answers: ["Yes"],
			answeredFrom: "phone",
			delivery: "delivered",
			resolvedAt: NOW,
		});
		const getAttention = vi.fn(async () => ({ item: winner }));
		const api: AttentionApiLike = {
			attention: vi.fn(async (): Promise<AttentionListResponse> => ({ attentionSeq: 14, items: [] })),
			resolveAttention: vi.fn(async () => ({ ok: true, attentionSeq: 15, item: winner })),
			ackAttention: vi.fn(async (seq) => ({ ok: true, ackedSeq: seq })),
			getAttention,
		};

		const wrapper = ({ children }: { children: React.ReactNode }) => (
			<MessageDraftsContext.Provider value={drafts2}>{children}</MessageDraftsContext.Provider>
		);
		const { result, unmount } = renderHook(() => useAttention({ api, enabled: true }), { wrapper });

		await waitFor(() => expect(getAttention).toHaveBeenCalledWith("ask_reload_lost"));
		await waitFor(() => expect(result.current.lost).toHaveLength(1));
		expect(result.current.lost[0]?.item.itemId).toBe("ask_reload_lost");

		unmount();
		stop2();
		drafts2.dispose();
		outbox2.dispose();
	});

	it("clears the draft and shows the normal closed card when the recorded answer equals the owner's own draft", async () => {
		const device = createMemoryDevice();
		const outbox = new Outbox(device);
		const drafts = new MessageDrafts(outbox);
		const stop = drafts.connect();
		await drafts.ready();

		const closedSame = makeQuestionItem({
			itemId: "ask_same_sent",
			id: "ask_same_sent",
			state: "resolved",
			attentionSeq: 15,
			questions: [
				{ question: "Which version?", options: [{ label: "Pin 4.60" }, { label: "Stay on 4.61" }] },
				{ question: "Any extra note?", options: [{ label: "None" }, { label: "Later" }] },
			],
			answers: ["Pin 4.60", "Wait for Windows trace"],
			answeredFrom: "chat",
			delivery: "delivered",
			resolvedAt: NOW,
		});
		// Same normal-form answers with surrounding whitespace (e.g. reply was lost or page reloaded while sending).
		drafts.answers.write("attention", "ask_same_sent", {
			answers: {
				"0": { selected: ["0"], otherActive: false, otherText: "" },
				"1": { selected: [], otherActive: true, otherText: "  Wait for Windows trace  " },
			},
			note: "",
			noteOpen: false,
		});

		const api: AttentionApiLike = {
			attention: vi.fn(async (): Promise<AttentionListResponse> => ({ attentionSeq: 15, items: [] })),
			resolveAttention: vi.fn(async () => ({ ok: true, attentionSeq: 16, item: closedSame })),
			ackAttention: vi.fn(async (seq) => ({ ok: true, ackedSeq: seq })),
			getAttention: vi.fn(async () => ({ item: closedSame })),
		};
		const wrapper = ({ children }: { children: React.ReactNode }) => (
			<MessageDraftsContext.Provider value={drafts}>{children}</MessageDraftsContext.Provider>
		);
		const { result, unmount } = renderHook(() => useAttention({ api, enabled: true }), { wrapper });
		await waitFor(() => expect(api.getAttention).toHaveBeenCalledWith("ask_same_sent"));
		await waitFor(() => expect(drafts.answers.read("attention", "ask_same_sent")).toBeUndefined());
		expect(result.current.lost).toEqual([]);
		unmount();

		// Also verify AttentionQuestion directly (e.g. closed card opened in chat while matching draft still exists).
		drafts.answers.write("attention", "ask_same_sent", {
			answers: {
				"0": { selected: ["0"], otherActive: false, otherText: "" },
				"1": { selected: [], otherActive: true, otherText: "  Wait for Windows trace  " },
			},
			note: "",
			noteOpen: false,
		});
		const view = render(
			<MessageDraftsContext.Provider value={drafts}>
				<AttentionQuestion item={closedSame} from="chat" />
			</MessageDraftsContext.Provider>,
		);
		await waitFor(() => expect(drafts.answers.read("attention", "ask_same_sent")).toBeUndefined());
		expect(view.queryByText("Already answered")).toBeNull();
		expect(view.queryByText("Your answer was not sent")).toBeNull();
		expect(view.getByText("Answered in the chat")).toBeTruthy();

		view.unmount();
		stop();
		drafts.dispose();
		outbox.dispose();
	});

	it("does not call scrollIntoView when a chat question card becomes lost", async () => {
		const scrollSpy = vi.fn();
		Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollSpy });
		const item = makeQuestionItem({
			itemId: "ask_no_scroll_chat",
			questions: [{ question: "Pin 4.60?", options: [{ label: "Yes" }, { label: "No" }] }],
		});
		const winner: AttentionItem = {
			...item,
			state: "resolved",
			answers: ["Yes"],
			answeredFrom: "phone",
			delivery: "delivered",
			resolvedAt: NOW,
		};
		const onResolve = vi.fn(async () => {
			throw new ApiError(409, "already closed", { error: "already_answered", details: { item: winner } });
		});
		render(<AttentionQuestion item={item} from="chat" onResolve={onResolve} />);
		fireEvent.click(screen.getByText("No"));
		fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
		await waitFor(() => expect(screen.getByText("Already answered")).toBeTruthy());
		expect(scrollSpy).not.toHaveBeenCalled();
	});
});
