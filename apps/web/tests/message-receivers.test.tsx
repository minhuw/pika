/**
 * Part B3 receiver wire-id tests & Case B9 (Send click during IME composition):
 * - Case B9: clicking Send in ComposerDock during IME composition ends composition and sends once.
 * - pika-node `message-id`: sends `messageId` and auto-resends on lost answer (< 5 min); older node without capability sends no `messageId` and never auto-resends.
 * - Relay rooms/DMs: passes entry `id`, auto-resends on lost answer, detects older server ULID (no resend), and preserves mentions/Notify/replyTo across failed sends.
 * - Cloud Conversations: passes entry `id` as `requestId`, keeps it across reload/retry, and treats `409 idempotency_key_conflict` as confirmed.
 * - Agent's question: second answer returning `not_found` clears answer draft and counts as done.
 */
import { createMemoryDevice, Outbox } from "@pika/outbox";
import { MESSAGE_ID_CAPABILITY } from "@pika/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudConversationCanvas } from "../src/cloud/CloudConversationCanvas";
import { useCloudConversations } from "../src/cloud/useCloudConversations";
import { useComposer } from "../src/components/messenger/useComposer";
import { ApiContext, PikaApi } from "../src/lib/api";
import { isRelayServerIdempotent, sendRelayIdempotent } from "../src/lib/relaySend";
import { ChannelClosed, NodeRequestError } from "../src/nodes/channel";
import { type AgentCommandContext, executeCommandAgent } from "../src/nodes/client/agent-commands";
import { createMemoryMessageDrafts, MessageDrafts, MessageDraftsContext, threadPlace } from "../src/nodes/message-drafts";
import { OptimisticLedger } from "../src/nodes/optimistic-ledger";
import { AgentStreamStore } from "../src/nodes/stream-store";
import { ApprovalCard } from "../src/nodes/workspace/AgentThreadView";
import { BotChatTab } from "../src/nodes/workspace/bots/BotChatTab";
import { ComposerDock, type ComposerSubmitPayload } from "../src/nodes/workspace/ComposerDock";
import { makeController, makeConversation } from "./support/cloud";
import { nodeCrypto } from "./support/fakeNode";
import { makeAgent, reply } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => localStorage.clear());
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("Case B9: Send click during IME composition in ComposerDock", () => {
	it("ends active IME composition on Send click and submits committed characters exactly once", async () => {
		const drafts = createMemoryMessageDrafts();
		const submitted: ComposerSubmitPayload[] = [];
		render(
			<MessageDraftsContext.Provider value={drafts}>
				<ComposerDock
					draftPlace={{ node: "n1", conversation: "ag-a" }}
					providers={[]}
					onSubmit={(payload) => {
						submitted.push(payload);
					}}
				/>
			</MessageDraftsContext.Provider>,
		);
		const area = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		const sendBtn = document.querySelector<HTMLButtonElement>("[data-composer-send]")!;
		await act(async () => void (await new Promise((r) => setTimeout(r, 0))));

		// Start composing and type pre-composition letters.
		area.focus();
		fireEvent.compositionStart(area, { data: "" });
		fireEvent.change(area, { target: { value: "nihao" } });
		// Enter during composition must NOT send.
		fireEvent.keyDown(area, { key: "Enter", keyCode: 229 });
		expect(submitted).toHaveLength(0);

		// Simulate real browser behavior: blur from clicking Send commits the IME string via compositionend.
		area.addEventListener(
			"blur",
			() => {
				fireEvent.change(area, { target: { value: "你好" } });
				fireEvent.compositionEnd(area, { data: "你好" });
			},
			{ once: true },
		);

		await act(async () => {
			fireEvent.click(sendBtn);
			await new Promise((r) => setTimeout(r, 0));
		});
		expect(submitted).toHaveLength(1);
		expect(submitted[0]!.message).toBe("你好");
		expect(submitted[0]!.messageId).toMatch(/^msg_/);
	});

	it("still sends once via fallback if blur does not dispatch compositionend", async () => {
		const drafts = createMemoryMessageDrafts();
		const submitted: ComposerSubmitPayload[] = [];
		render(
			<MessageDraftsContext.Provider value={drafts}>
				<ComposerDock
					draftPlace={{ node: "n1", conversation: "ag-a" }}
					providers={[]}
					onSubmit={(payload) => {
						submitted.push(payload);
					}}
				/>
			</MessageDraftsContext.Provider>,
		);
		const area = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		const sendBtn = document.querySelector<HTMLButtonElement>("[data-composer-send]")!;
		await act(async () => void (await new Promise((r) => setTimeout(r, 0))));

		area.focus();
		fireEvent.compositionStart(area, { data: "" });
		fireEvent.change(area, { target: { value: "nihao" } });

		await act(async () => {
			fireEvent.click(sendBtn);
			fireEvent.click(sendBtn);
			await new Promise((r) => setTimeout(r, 0));
		});
		expect(submitted).toHaveLength(1);
		expect(submitted[0]!.message).toBe("nihao");
	});
});

describe("pika-node message-id capability gating and auto-resend", () => {
	it("sends messageId when node advertises message-id and strips it for older nodes", async () => {
		const seenModern: unknown[] = [];
		const pageModern = await mountWorkspacePage({
			role: "admin",
			agents: [makeAgent({ agentId: "ag-a", name: "Atlas", runState: "idle" })],
			capabilities: ["terminal", "files", "agent", MESSAGE_ID_CAPABILITY],
			initialPath: "/workspace/n1/agent:ag-a",
			onMessage: (msg, node) => {
				if (msg.type === "agent.command") {
					seenModern.push(msg.command);
					reply(node, msg.id, { response: { command: msg.command.type }, agent: makeAgent({ agentId: "ag-a", runState: "running" }) });
					return true;
				}
			},
		});
		const area = await waitFor(() => document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!);
		await act(async () => void fireEvent.change(area, { target: { value: "Hello modern" } }));
		await act(async () => void fireEvent.click(document.querySelector("[data-agent-send]")!));
		await waitFor(() => expect(seenModern).toHaveLength(1));
		expect((seenModern[0] as { messageId?: string }).messageId).toMatch(/^msg_/);
		pageModern.view.unmount();

		const seenOld: unknown[] = [];
		const pageOld = await mountWorkspacePage({
			role: "admin",
			agents: [makeAgent({ agentId: "ag-a", name: "Atlas", runState: "idle" })],
			capabilities: ["terminal", "files", "agent"], // older node without "message-id"
			initialPath: "/workspace/n1/agent:ag-a",
			onMessage: (msg, node) => {
				if (msg.type === "agent.command") {
					seenOld.push(msg.command);
					reply(node, msg.id, { response: { command: msg.command.type }, agent: makeAgent({ agentId: "ag-a", runState: "running" }) });
					return true;
				}
			},
		});
		const areaOld = await waitFor(() => document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!);
		await act(async () => void fireEvent.change(areaOld, { target: { value: "Hello old" } }));
		await act(async () => void fireEvent.click(document.querySelector("[data-agent-send]")!));
		await waitFor(() => expect(seenOld).toHaveLength(1));
		expect((seenOld[0] as { messageId?: string }).messageId).toBeUndefined();
		pageOld.view.unmount();
	});

	it("auto-resends agent.command with the same messageId after ChannelClosed when node supports message-id, and never resends for older nodes", async () => {
		const makeCtx = (caps: string[], askImpl: AgentCommandContext["ask"]): AgentCommandContext => {
			const entry = {
				agents: [makeAgent({ agentId: "ag-a", runState: "idle" })],
				rawAgents: [makeAgent({ agentId: "ag-a", runState: "idle" })],
				agentThreads: new Map(),
				threadLru: new Set(),
				prewarmCooldownUntil: new Map(),
				activeAgentAttachments: new Set(),
				attachingAgents: new Map(),
				pendingSpawns: new Map(),
				cancelledSpawns: new Map(),
				bootstrapPendingAgents: new Set(),
				bootstrapQueues: new Map(),
				inFlightCompact: new Map(),
				inFlightAbort: new Map(),
				ledger: new OptimisticLedger(),
			} as never;
			return {
				reducerCtx: {} as never,
				streamStore: new AgentStreamStore(),
				getEntry: () => entry,
				getChannel: () => undefined,
				getCapabilities: () => new Set(caps),
				waitNodeReady: async () => true,
				ask: askImpl,
				emit: () => {},
				emitWithStream: () => {},
				recordLoadedEntry: () => {},
				nextPromptId: () => "opt-1",
				cancelPendingSpawn: () => {},
				releaseSpawnQueue: () => {},
				resyncRotatedAgent: () => {},
			};
		};

		// Modern node with `message-id`: lost answer (ChannelClosed) triggers auto-resend with exact same messageId.
		const modernSeen: Array<{ messageId?: string; message?: string }> = [];
		let modernAttempts = 0;
		const modernCtx = makeCtx([MESSAGE_ID_CAPABILITY], async (_node, _type, params) => {
			const cmd = (params as { command: { messageId?: string; message?: string } }).command;
			modernSeen.push(cmd);
			if (++modernAttempts === 1) throw new ChannelClosed("drop");
			return { response: { command: "prompt" }, agent: makeAgent({ agentId: "ag-a", runState: "running" }) } as never;
		});
		await executeCommandAgent(modernCtx, "n1", "ag-a", { type: "prompt", message: "Retry me", messageId: "msg_retry_1" });
		expect(modernSeen).toEqual([
			{ type: "prompt", message: "Retry me", messageId: "msg_retry_1" },
			{ type: "prompt", message: "Retry me", messageId: "msg_retry_1" },
		]);

		// Older node without `message-id`: strips messageId and rejects immediately without resending.
		const oldSeen: Array<{ messageId?: string; message?: string }> = [];
		const oldCtx = makeCtx(["agent"], async (_node, _type, params) => {
			const cmd = (params as { command: { messageId?: string; message?: string } }).command;
			oldSeen.push(cmd);
			throw new ChannelClosed("drop");
		});
		await expect(
			executeCommandAgent(oldCtx, "n1", "ag-a", { type: "prompt", message: "No retry", messageId: "msg_old_1" }),
		).rejects.toBeInstanceOf(ChannelClosed);
		expect(oldSeen).toEqual([{ type: "prompt", message: "No retry" }]);
	});
});

describe("Relay rooms & DMs idempotency and preserved Notify/mentions/replyTo", () => {
	it("fails closed on the first request before server idempotency is confirmed", async () => {
		let calls = 0;
		const unconfirmedApi = new PikaApi("https://unknown.test/", (async () => {
			calls++;
			throw new TypeError("Failed to fetch");
		}) as typeof fetch);

		await expect(
			sendRelayIdempotent(
				unconfirmedApi,
				{ room: "alpha", text: "First drop", urgent: false },
				{ id: "msg_first_drop", retryDelayMs: 5, signal: AbortSignal.timeout(40) },
			),
		).rejects.toThrow("Failed to fetch");
		expect(calls).toBe(1);
		expect(isRelayServerIdempotent(unconfirmedApi)).toBe(false);
	});

	it("auto-resends with the same id on lost answer once confirmed idempotent and never resends for older servers", async () => {
		const seenIds: (string | undefined)[] = [];
		let attempt = 0;
		const modernApi = new PikaApi("https://modern.test/", (async (_input, init) => {
			const body = JSON.parse(String(init?.body)) as { id?: string };
			seenIds.push(body.id);
			attempt++;
			// First request succeeds and echoes body.id, confirming the server is idempotent.
			if (attempt === 1) {
				return new Response(JSON.stringify({ id: body.id, status: "delivered", notified: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			// Second request loses its HTTP answer, then succeeds on auto-resend with the exact same id.
			if (attempt === 2) throw new TypeError("Failed to fetch");
			return new Response(JSON.stringify({ id: body.id, status: "delivered", notified: [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch);

		const first = await sendRelayIdempotent(
			modernApi,
			{ room: "alpha", text: "Warmup", urgent: false },
			{ id: "msg_warm_1", retryDelayMs: 5 },
		);
		expect(first.id).toBe("msg_warm_1");
		expect(isRelayServerIdempotent(modernApi)).toBe(true);
		const res = await sendRelayIdempotent(modernApi, { room: "alpha", text: "Hi", urgent: false }, { id: "msg_same_1", retryDelayMs: 5 });
		expect(res.id).toBe("msg_same_1");
		expect(seenIds).toEqual(["msg_warm_1", "msg_same_1", "msg_same_1"]);

		// Older server returns its own ULID -> stays non-idempotent; subsequent lost answer must NOT auto-resend.
		let oldCalls = 0;
		const oldApi = new PikaApi("https://old.test/", (async () => {
			oldCalls++;
			if (oldCalls === 1) {
				return new Response(JSON.stringify({ id: "01SERVERULID", status: "delivered", notified: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			throw new TypeError("Failed to fetch");
		}) as typeof fetch);

		await sendRelayIdempotent(oldApi, { room: "alpha", text: "First", urgent: false }, { id: "msg_client_1", retryDelayMs: 5 });
		expect(isRelayServerIdempotent(oldApi)).toBe(false);
		await expect(
			sendRelayIdempotent(oldApi, { room: "alpha", text: "Second", urgent: false }, { id: "msg_client_2", retryDelayMs: 5 }),
		).rejects.toThrow("Failed to fetch");
		expect(oldCalls).toBe(2);
	});

	it("preserves mentions, urgent (Notify), and replyTo when a room send fails", async () => {
		const qc = new QueryClient();
		const api = new PikaApi(
			"https://pika.test/",
			(async () =>
				new Response(JSON.stringify({ error: "failed" }), {
					status: 500,
					headers: { "content-type": "application/json" },
				})) as typeof fetch,
		);
		const drafts = createMemoryMessageDrafts();
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={qc}>
				<ApiContext.Provider value={api}>
					<MessageDraftsContext.Provider value={drafts}>{children}</MessageDraftsContext.Provider>
				</ApiContext.Provider>
			</QueryClientProvider>
		);
		const room = {
			name: "alpha",
			createdAt: "2026-12-28T00:00:00Z",
			updatedAt: "2026-12-28T00:00:00Z",
			messageCount: 0,
			members: [],
		};
		const restoredReplies: unknown[] = [];
		const { result } = renderHook(
			() =>
				useComposer({
					resolvedSelection: { kind: "room", room: "alpha" },
					resolvedKey: "room:alpha",
					resolvedKeyRef: { current: "room:alpha" },
					activeRoom: room,
					replyTo: { id: "m0", sender: "Ada", preview: "Original" },
					onClearReply: () => {},
					onReplySent: () => {},
					onRestoreReply: (r) => restoredReplies.push(r),
					onWrite: () => {},
					onMessageSent: () => {},
				}),
			{ wrapper },
		);

		act(() => {
			result.current.onTextChange("Important note", 14);
			result.current.onToggleMention("all");
			result.current.onToggleUrgent();
		});
		await act(async () => {
			await result.current.onSend();
		});
		// Failed send returned the message with its mentions, urgent, and replyTo preserved in the outbox entry!
		const readBack = drafts.field(threadPlace("room:alpha")).read();
		expect(readBack.text).toBe("Important note");
		expect(readBack.meta).toEqual({
			mentions: ["all"],
			urgent: true,
			replyTo: { id: "m0", sender: "Ada", text: "Original" },
		});
	});
});

describe("Cloud Conversations requestId preservation across reload and 409 idempotency_key_conflict", () => {
	it("passes entry id as requestId across reload and treats 409 idempotency_key_conflict as confirmed", async () => {
		const device = createMemoryDevice("https://cloud.test/");
		const firstDrafts = new MessageDrafts(new Outbox(device, { openThrottleMs: 0, beforeUnload: false }));
		const stopFirst = firstDrafts.connect();
		const sentIds: string[] = [];

		const conv = makeConversation({ id: "cc_1" });
		const view1 = render(
			<MessageDraftsContext.Provider value={firstDrafts}>
				<CloudConversationCanvas
					ctrl={makeController({
						draftMode: false,
						selectedId: conv.id,
						activeDetail: conv,
						activeSummary: conv,
						sendMessage: async (input) => {
							if (input.requestId) sentIds.push(input.requestId);
							await new Promise(() => {});
						},
					})}
				/>
			</MessageDraftsContext.Provider>,
		);
		await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
		const input1 = document.querySelector<HTMLTextAreaElement>("[data-cloud-composer-input]")!;
		await act(async () => void fireEvent.change(input1, { target: { value: "Persist me" } }));
		await waitFor(() => expect(document.querySelector<HTMLButtonElement>("[data-cloud-send]")!.disabled).toBe(false));
		await act(async () => void fireEvent.click(document.querySelector("[data-cloud-send]")!));
		await waitFor(() => expect(sentIds).toHaveLength(1));
		const originalId = sentIds[0]!;
		view1.unmount();
		stopFirst();
		await act(async () => void (await new Promise((r) => setTimeout(r, 0))));

		// Reload: second window claims the pending entry as returned, keeping the EXACT same requestId!
		const secondDrafts = new MessageDrafts(new Outbox(device, { openThrottleMs: 0, beforeUnload: false }));
		const stopSecond = secondDrafts.connect();
		const seenByHook: string[] = [];
		const qc = new QueryClient();
		const api = new PikaApi("https://cloud.test/", (async (input, init) => {
			const url = String(input);
			if (url.includes("/messages") && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as { requestId: string };
				seenByHook.push(body.requestId);
				return new Response(JSON.stringify({ error: "idempotency_key_conflict", message: "duplicate" }), {
					status: 409,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.includes("/cloud/conversations/cc_1")) {
				return new Response(JSON.stringify(makeConversation({ id: "cc_1" })), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(JSON.stringify({ items: [makeConversation({ id: "cc_1" })], nextCursor: null }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch);

		// Verify `useCloudConversations.sendMessage` treats 409 idempotency_key_conflict as confirmed.
		const { result: hook } = renderHook(
			() =>
				useCloudConversations({
					enabled: true,
					capabilities: new Set(["messages", "images"]),
					client: null,
					socketStatus: "open",
					routeConversationId: "cc_1",
				}),
			{
				wrapper: ({ children }) => (
					<QueryClientProvider client={qc}>
						<ApiContext.Provider value={api}>
							<MessageDraftsContext.Provider value={secondDrafts}>{children}</MessageDraftsContext.Provider>
						</ApiContext.Provider>
					</QueryClientProvider>
				),
			},
		);
		await waitFor(() => expect(hook.current.activeDetail?.id).toBe("cc_1"));
		await secondDrafts.ready({ node: "__cloud__", conversation: "cc_1" });
		const field = secondDrafts.field({ node: "__cloud__", conversation: "cc_1" });
		expect(field.read().text).toBe("Persist me");
		const sending = field.send("Persist me", [], new Set());
		expect(sending.id).toBe(originalId);

		// Calling sendMessage with the same requestId receives 409 idempotency_key_conflict -> resolves cleanly (confirmed)!
		await act(async () => {
			await hook.current.sendMessage({ message: "Persist me", requestId: sending.id });
		});
		sending.taken();
		expect(seenByHook).toEqual([originalId]);
		expect(secondDrafts.has({ node: "__cloud__", conversation: "cc_1" })).toBe(false);
		stopSecond();
	});
});

describe("Agent question: second answer returning not_found counts as done", () => {
	it("clears the answer draft and shows no error when respond rejects with not_found", async () => {
		const drafts = createMemoryMessageDrafts();
		drafts.answers.write("ag-a", "req-1", {
			answers: { q1: { selected: ["yes"], otherActive: false, otherText: "" } },
			note: "my note",
			noteOpen: true,
		});
		expect(drafts.answers.read("ag-a", "req-1")).toBeDefined();

		const view = render(
			<MessageDraftsContext.Provider value={drafts}>
				<ApprovalCard
					agentId="ag-a"
					request={{
						id: "req-1",
						method: "confirm",
						title: "Approve?",
						createdAt: 1,
						message: "Run command?",
					}}
					onRespond={async () => {
						throw new NodeRequestError({ code: "not_found", message: "already answered" });
					}}
				/>
			</MessageDraftsContext.Provider>,
		);

		const approveBtn = view.getByRole("button", { name: /approve|allow|confirm/i });
		await act(async () => {
			fireEvent.click(approveBtn);
			await new Promise((r) => setTimeout(r, 0));
		});
		expect(drafts.answers.read("ag-a", "req-1")).toBeUndefined();
		expect(document.querySelector("[role='alert']")).toBeNull();
	});
});

describe("Case D12 & D15: Bot spawn failure keeps first message; full storage warns and marks atRisk", () => {
	it("Case D12: keeps first message visible in BotChatTab composer when bot worker fails to start", async () => {
		const drafts = createMemoryMessageDrafts();
		const stop = drafts.connect();
		const hostNode = {
			info: { id: "n1", name: "Mac Studio", online: true, lastSeenAt: 1 },
			link: { kind: "ready" as const, welcome: { home: "/Users/me", capabilities: ["agent", MESSAGE_ID_CAPABILITY] } },
		} as never;
		const bot = {
			id: "bot_1",
			name: "Helper",
			description: "Test bot",
			hostNodeId: "n1",
			permissionMode: "supervised" as const,
			enabled: true,
		} as never;

		render(
			<MessageDraftsContext.Provider value={drafts}>
				<BotChatTab
					bot={bot}
					hostNode={hostNode}
					chatAgent={undefined}
					chatThread={undefined}
					providers={[]}
					onSpawnChat={async () => {
						throw new Error("worker failed to start");
					}}
					onAttach={() => {}}
					onDetach={() => {}}
					onCommand={async () => {}}
					onRespond={async () => {}}
					onStop={async () => {}}
					onRequestMoveMachine={() => {}}
					hasOtherOnlineNodes={false}
				/>
			</MessageDraftsContext.Provider>,
		);

		const area = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
		await act(async () => void fireEvent.change(area, { target: { value: "First bot prompt" } }));
		await act(async () => void fireEvent.click(document.querySelector("[data-agent-send]")!));

		await waitFor(() => {
			expect(area.value).toBe("First bot prompt");
		});
		expect(drafts.has({ node: "n1", conversation: "bot:bot_1" })).toBe(true);
		stop();
	});

	it("Case D15: shows warning and sets outbox.atRisk when storage is full while writing a message or answer", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const base = createMemoryDevice("https://full.test/");
		const fullDevice = {
			...base,
			casWrite: async () => {
				throw new DOMException("QuotaExceededError", "QuotaExceededError");
			},
		};
		const outbox = new Outbox(fullDevice, { openThrottleMs: 0, beforeUnload: false });
		const drafts = new MessageDrafts(outbox);
		const stop = drafts.connect();

		render(
			<MessageDraftsContext.Provider value={drafts}>
				<ComposerDock draftPlace={{ node: "n1", conversation: "ag-a" }} providers={[]} onSubmit={() => {}} />
			</MessageDraftsContext.Provider>,
		);
		const area = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
		await act(async () => void fireEvent.change(area, { target: { value: "Storage full message" } }));

		await waitFor(() => {
			expect(outbox.atRisk.get()).toBe(true);
			expect(document.querySelector("[data-composer-unkept]")).not.toBeNull();
		});

		drafts.answers.write("ag-a", "req-full", {
			answers: { q1: { selected: ["a"], otherActive: false, otherText: "" } },
			note: "Unsaved note",
			noteOpen: true,
		});
		await waitFor(() => expect(outbox.atRisk.get()).toBe(true));

		stop();
		outbox.dispose();
	});

	it("keeps Rule 4 CAS intact when retrying a single unchanged returned message", async () => {
		const device = createMemoryDevice("https://cas.test/");
		const place = { node: "n1", conversation: "ag-cas" };
		const outboxA = new Outbox(device, { openThrottleMs: 0, beforeUnload: false });
		const draftsA = new MessageDrafts(outboxA);
		const stopA = draftsA.connect();
		const fieldA = draftsA.field(place);
		await draftsA.ready(place);

		const firstSend = fieldA.send("Retry me", [], new Set());
		firstSend.failed();
		await new Promise((r) => setTimeout(r, 20));

		// Window B loads the returned entry, then Window A discards it concurrently in the same tick as Window B retries.
		const outboxB = new Outbox(device, { openThrottleMs: 0, beforeUnload: false });
		const draftsB = new MessageDrafts(outboxB);
		const fieldB = draftsB.field(place);
		await draftsB.ready(place);
		expect(fieldB.read().text).toBe("Retry me");

		fieldA.read();
		fieldA.write("", []);
		// Window B still holds the returned entry locally in this tick; retrying must use CAS and lose to Window A's discard.
		const retry = fieldB.send("Retry me", [], new Set());
		expect(retry.id).toBe(firstSend.id);
		await new Promise((r) => setTimeout(r, 20));
		const rows = (await device.listAll()).rows.filter((r) => !("removed" in r && r.removed) && "kind" in r && r.kind === "message");
		expect(rows).toEqual([]);

		stopA();
		outboxA.dispose();
		draftsB.dispose();
		outboxB.dispose();
	});
});
