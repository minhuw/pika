import { createMemoryDevice, isValidEntry, Outbox } from "@pika/outbox";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiContext, ApiError, type BotConversationSummary, type CloudBotRecord, PikaApi } from "../src/lib/api";
import type { CloudApiClient, CloudConversationDetail, CloudMessageEntry } from "../src/lib/cloud";
import type { AgentImage, AgentInfo, AttentionItem, AttentionResolveRequest, AttentionUpdated } from "../src/nodes/contract";
import { type DraftPlace, MessageDrafts, MessageDraftsContext } from "../src/nodes/message-drafts";
import { type AttentionApiLike, useAttention } from "../src/nodes/useAttention";
import { BotChatTab, type BotChatTabProps } from "../src/nodes/workspace/bots/BotChatTab";
import { buildTranscript, type TranscriptItem, type WorkedItem } from "../src/nodes/workspace/bots/BotTranscript";
import { type BotAttentionFeed, type ControlledAgent, homeIdempotencyKey, homeLogicalKey } from "../src/nodes/workspace/bots/botActivity";
import type { SurfaceContextChip } from "../src/nodes/workspace/surfaceContext";
import { nodeCrypto } from "./support/fakeNode";

const picker = vi.hoisted(() => ({
	props: undefined as
		| undefined
		| {
				provider?: string;
				modelId?: string;
				thinking?: string;
				contextUsage?: unknown;
				telemetry?: { usage?: { totalTokens?: number; costUsd?: number; scope?: string } };
				disabled?: boolean;
				onSelectModel?: (provider: string, model: string, tier?: string, thinking?: string) => void;
				onThinkingChange?: (level: string) => void;
				onChangeServiceTier?: (tier: string) => void;
				onChangeResponseLanguage?: (language: string | undefined) => void;
		  },
}));

// The real composer, with its props in view: the model picker itself has its own tests.
vi.mock("../src/nodes/workspace/ComposerDock", async (load) => {
	const real = await load<typeof import("../src/nodes/workspace/ComposerDock")>();
	const Real = real.ComposerDock;
	return {
		...real,
		ComposerDock: (props: Parameters<typeof Real>[0]) => {
			picker.props = props as never;
			return <Real {...props} />;
		},
	};
});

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
	picker.props = undefined;
});

const NOW = 1_780_000_000_000;
const BOT_ID = "bot_1";
const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const all = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
const textarea = () => q<HTMLTextAreaElement>("[data-composer-textarea]")!;

const makeBot = (over: Partial<CloudBotRecord> = {}): CloudBotRecord => ({
	id: BOT_ID,
	botId: BOT_ID,
	slug: "pika-dev",
	name: "Pika Dev",
	description: "Watches main and stages small fixes.",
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
	createdAt: NOW,
	updatedAt: NOW,
	openNeedsCount: 0,
	...over,
});

const makeDetail = (over: Partial<CloudConversationDetail> = {}): CloudConversationDetail => ({
	id: "cc_1",
	lifecycleState: "active",
	configRevision: 1,
	dataAccessMode: "unrestricted",
	ownerKind: "bot_persistent",
	trustClass: "owner_trusted",
	botId: BOT_ID,
	name: "Release check",
	provider: "openai",
	model: "gpt-in-chat",
	thinking: "high",
	tools: { memory: true, web: false, mcp: false },
	sessionId: "sess_1",
	pinned: false,
	archived: false,
	status: "idle",
	archiveState: "ok",
	createdAt: NOW,
	updatedAt: NOW,
	...over,
});

const user = (id: number, text: string, at?: number): CloudMessageEntry => ({
	id,
	type: "message",
	...(at !== undefined ? { timestamp: at } : {}),
	message: { role: "user", content: [{ type: "text", text }] },
});
const assistant = (id: number, content: unknown[], at?: number): CloudMessageEntry => ({
	id,
	type: "message",
	...(at !== undefined ? { timestamp: at } : {}),
	message: { role: "assistant", content },
});
const result = (id: number, toolCallId: string, text: string, at?: number, isError = false): CloudMessageEntry => ({
	id,
	type: "message",
	...(at !== undefined ? { timestamp: at } : {}),
	message: { role: "toolResult", toolCallId, toolName: "bash", content: [{ type: "text", text }], isError },
});
const think = (thinking: string) => ({ type: "thinking", thinking });
const say = (text: string) => ({ type: "text", text });
const call = (id: string, name = "bash") => ({ type: "toolCall", id, name, arguments: { command: `run ${id}` } });

type Client = { [K in "getConversation" | "listMessages" | "sendMessage" | "sendCommand"]: ReturnType<typeof vi.fn> } & {
	[K in "createConversation" | "listConversations" | "patchConversation" | "subscribeEvents"]: ReturnType<typeof vi.fn>;
};

function makeClient(details: CloudConversationDetail[], entries: CloudMessageEntry[] = [], over: Partial<Client> = {}): Client {
	return {
		getConversation: vi.fn(async (id: string) => {
			const found = details.find((conv) => conv.id === id);
			if (!found) throw new ApiError(404, "not found", { error: "not_found" });
			return found;
		}),
		listMessages: vi.fn(async () => ({ items: entries })),
		sendMessage: vi.fn(async (_id: string, body: { requestId: string }) => ({ accepted: true, requestId: body.requestId, status: "idle" })),
		sendCommand: vi.fn(async () => ({ ok: true, status: "interrupted" })),
		createConversation: vi.fn(async () => makeDetail({ id: "cc_new" })),
		listConversations: vi.fn(async () => ({ items: [], nextCursor: null })),
		patchConversation: vi.fn(async (id: string, patch: object) => ({
			...details.find((conv) => conv.id === id)!,
			configRevision: 2,
			...patch,
		})),
		subscribeEvents: vi.fn(() => ({ close: vi.fn(), wake: vi.fn() })),
		...over,
	};
}

const tab = (client: Client, props: Partial<BotChatTabProps> = {}) => (
	<BotChatTab bot={makeBot()} cloudClient={client as unknown as CloudApiClient} {...props} />
);
const opened = async () => waitFor(() => expect(picker.props?.disabled).toBe(false));
const send = async (text: string) => {
	fireEvent.change(textarea(), { target: { value: text } });
	await act(async () => void fireEvent.click(q("[data-composer-send]")!));
};

describe("settings of an existing chat", () => {
	it("starts from the conversation, not from the Bot, and patches a model change", async () => {
		const client = makeClient([makeDetail()]);
		client.getConversation.mockImplementation(async () =>
			client.patchConversation.mock.calls.length > 0
				? makeDetail({ configRevision: 2, provider: "anthropic", model: "claude-x", thinking: "low" })
				: makeDetail(),
		);
		render(tab(client, { selectedConversationId: "cc_1" }));
		await opened();
		expect(picker.props).toMatchObject({ provider: "openai", modelId: "gpt-in-chat", thinking: "high" });

		await act(async () => picker.props!.onSelectModel!("anthropic", "claude-x", "fast", "low"));
		expect(client.patchConversation).toHaveBeenCalledWith("cc_1", {
			provider: "anthropic",
			model: "claude-x",
			serviceTier: "fast",
			thinking: "low",
		});
		await waitFor(() => expect(picker.props).toMatchObject({ provider: "anthropic", modelId: "claude-x", thinking: "low" }));
	});

	it("patches effort, service tier and language, each by itself", async () => {
		const client = makeClient([makeDetail()]);
		render(tab(client, { selectedConversationId: "cc_1" }));
		await opened();
		await act(async () => picker.props!.onThinkingChange!("low"));
		await act(async () => picker.props!.onChangeServiceTier!("fast"));
		await act(async () => picker.props!.onChangeResponseLanguage!("de"));
		await act(async () => picker.props!.onChangeResponseLanguage!(undefined));
		expect(client.patchConversation.mock.calls).toEqual([
			["cc_1", { thinking: "low" }],
			["cc_1", { serviceTier: "fast" }],
			["cc_1", { language: "de" }],
			["cc_1", { language: null }],
		]);
	});

	it("shows a failed change, returns to the server's value and does not send with the wrong model", async () => {
		let reject!: (cause: unknown) => void;
		const client = makeClient([makeDetail()], [], {
			patchConversation: vi.fn(() => new Promise((_resolve, no) => (reject = no))),
		});
		render(tab(client, { selectedConversationId: "cc_1" }));
		await opened();
		await act(async () => picker.props!.onSelectModel!("anthropic", "claude-x"));
		expect(picker.props?.modelId).toBe("claude-x");
		await send("Use the new model");
		expect(client.sendMessage).not.toHaveBeenCalled();
		await act(async () => reject(new ApiError(400, "Unknown model")));
		await waitFor(() => expect(picker.props?.modelId).toBe("gpt-in-chat"));
		expect(document.body.textContent).toContain("could not be changed");
		expect(client.sendMessage).not.toHaveBeenCalled();
		await waitFor(() => expect(textarea().value).toBe("Use the new model"));
	});

	it("ignores the answer of a chat that is no longer open", async () => {
		let resolve!: (conv: CloudConversationDetail) => void;
		const client = makeClient([makeDetail(), makeDetail({ id: "cc_2", model: "gpt-two" })], [], {
			patchConversation: vi.fn(() => new Promise((yes) => (resolve = yes))),
		});
		const view = render(tab(client, { selectedConversationId: "cc_1" }));
		await opened();
		await act(async () => picker.props!.onSelectModel!("anthropic", "claude-x"));
		view.rerender(tab(client, { selectedConversationId: "cc_2" }));
		await waitFor(() => expect(picker.props?.modelId).toBe("gpt-two"));
		await act(async () => resolve(makeDetail({ configRevision: 9, model: "claude-x" })));
		expect(picker.props?.modelId).toBe("gpt-two");
	});

	it("keeps a change in a draft local", async () => {
		const client = makeClient([]);
		render(tab(client));
		await act(async () => picker.props!.onSelectModel!("anthropic", "claude-x"));
		expect(picker.props?.modelId).toBe("claude-x");
		expect(client.patchConversation).not.toHaveBeenCalled();
	});

	it("passes the context use and summed usage of the server on, and nothing when there is none", async () => {
		const contextUsage = { tokens: 36_000, contextWindow: 200_000, percent: 18 };
		const usage = {
			models: {
				"magpie/one": {
					input: 1_000,
					output: 500,
					cacheRead: 100,
					cacheWrite: 50,
					totalTokens: 1_650,
					cost: { input: 0.01, output: 0.02, cacheRead: 0.003, cacheWrite: 0.002, total: 0.035 },
				},
			},
			tools: {},
		};
		const client = makeClient([makeDetail({ contextUsage, usage }), makeDetail({ id: "cc_2" })]);
		const view = render(tab(client, { selectedConversationId: "cc_1" }));
		await opened();
		expect(picker.props?.contextUsage).toEqual(contextUsage);
		expect(picker.props?.telemetry?.usage).toMatchObject({ totalTokens: 1_650, costUsd: 0.035, scope: "conversation" });
		view.rerender(tab(client, { selectedConversationId: "cc_2" }));
		await opened();
		expect(picker.props?.contextUsage).toBeUndefined();
		expect(picker.props?.telemetry).toBeUndefined();
	});
});

const agent = (id: string, conversationId: string, working = true): ControlledAgent => ({
	key: `n1\u0000${id}`,
	nodeId: "n1",
	nodeName: "mac-studio",
	online: true,
	botId: BOT_ID,
	conversationId,
	working,
	agent: {
		agentId: id,
		name: `Agent ${id}`,
		cwd: "/repo",
		runState: working ? "running" : "idle",
		pendingRequests: [],
		createdAt: NOW,
		updatedAt: NOW,
	} as unknown as AgentInfo,
});

describe("Waiting for N agents", () => {
	it("counts only working agents of the open chat and opens one of them", async () => {
		const client = makeClient([makeDetail()]);
		const onOpenAgent = vi.fn();
		const agents = [agent("a", "cc_1"), agent("b", "cc_1"), agent("c", "cc_other"), agent("d", "cc_1", false)];
		const view = render(tab(client, { selectedConversationId: "cc_1", agents, onOpenAgent }));
		await opened();
		const line = q("[data-bot-waiting-agents]")!;
		expect(line.textContent).toBe("Waiting for 2 agents");
		expect(line.querySelectorAll("[data-agent-face][data-size='24']")).toHaveLength(2);

		fireEvent.click(line.querySelector("button")!);
		await waitFor(() => expect(all("[data-bot-waiting-agent]")).toHaveLength(2));
		expect(q("[data-bot-waiting-agent='c']")).toBeNull();
		fireEvent.click(q("[data-bot-waiting-agent='b']")!);
		expect(onOpenAgent).toHaveBeenCalledWith("n1", "b");

		view.rerender(tab(client, { selectedConversationId: "cc_1", agents: [agent("a", "cc_1")] }));
		expect(q("[data-bot-waiting-agents]")?.textContent).toBe("Waiting for 1 agent");
		view.rerender(tab(client, { selectedConversationId: "cc_1", agents: [agent("c", "cc_other")] }));
		expect(q("[data-bot-waiting-agents]")).toBeNull();
	});
});

describe("Worked", () => {
	const kinds = (items: TranscriptItem[]) => items.map((item) => item.kind);
	const worked = (items: TranscriptItem[]) => items.filter((item): item is WorkedItem => item.kind === "worked");

	it("folds thinking and tools, counts a call with its result once and takes the time from the entries", async () => {
		const entries = [
			user(1, "What is open?", NOW),
			assistant(2, [think("Look first"), call("c1"), call("c2")], NOW + 5_000),
			result(3, "c1", "ok one", NOW + 9_000),
			result(4, "c2", "ok two", NOW + 41_000),
			assistant(5, [say("Three things.")], NOW + 50_000),
		];
		const client = makeClient([makeDetail()], entries);
		render(tab(client, { selectedConversationId: "cc_1" }));
		await waitFor(() => expect(q("[data-bot-worked]")).not.toBeNull());
		const row = q("[data-bot-worked]")!;
		expect(row.textContent).toBe("Worked 41s · 2 tools");
		expect(row.getAttribute("aria-expanded")).toBe("false");
		expect(document.body.textContent).not.toContain("ok one");
		expect(q("[data-bot-chat-message='assistant']")?.textContent).toContain("Three things.");

		fireEvent.click(row);
		await waitFor(() => expect(q("[data-bot-worked-steps]")?.textContent).toContain("ok one"));
		expect(q("[data-bot-worked-steps]")?.textContent).toContain("Look first");
	});

	it("keeps a failed tool and an error in view, outside the fold", async () => {
		const entries = [
			user(1, "Go", NOW),
			assistant(2, [call("c1"), call("c2")], NOW + 1_000),
			result(3, "c1", "exit code 1", NOW + 2_000, true),
			result(4, "c2", "fine", NOW + 3_000),
			{ id: 5, type: "message", message: { role: "assistant", content: [], errorMessage: "Provider overloaded" } },
		];
		const client = makeClient([makeDetail()], entries);
		render(tab(client, { selectedConversationId: "cc_1" }));
		await waitFor(() => expect(q("[data-bot-chat-tool-error]")).not.toBeNull());
		expect(q("[data-bot-chat-tool-error]")?.textContent).toContain("exit code 1");
		expect(q("[data-bot-chat-message='error']")?.textContent).toBe("Provider overloaded");
		expect(all("[data-bot-worked]").map((row) => row.textContent)).toEqual(["Worked 3s · 1 tool"]);
	});

	it("never folds an answer, and starts a new fold after it", () => {
		const items = buildTranscript([
			user(1, "Go", NOW),
			assistant(2, [think("a"), say("First I look."), call("c1")], NOW + 2_000),
			result(3, "c1", "ok", NOW + 6_000),
			assistant(4, [say("Done.")], NOW + 8_000),
		]);
		expect(kinds(items)).toEqual(["user", "worked", "text", "worked", "text"]);
		expect(worked(items).map((item) => item.toolCount)).toEqual([0, 1]);
	});

	it("leaves the time out when the entries have none", () => {
		const items = buildTranscript([user(1, "Go"), assistant(2, [call("c1")]), result(3, "c1", "ok")]);
		expect(worked(items)).toHaveLength(1);
		expect(worked(items)[0]).not.toHaveProperty("durationMs");
	});

	it("does not count the pause between two turns as work", () => {
		const items = buildTranscript([
			assistant(1, [say("Good night.")], NOW),
			assistant(2, [call("c1")], NOW + 3_600_000),
			result(3, "c1", "ok", NOW + 3_604_000),
		]);
		expect(worked(items)[0]?.durationMs).toBe(4_000);
	});
});

describe("the home chat", () => {
	const home = (over: Partial<CloudConversationDetail> = {}) => makeDetail({ id: "cc_home", logicalKey: homeLogicalKey(BOT_ID), ...over });

	it("asks the server again and creates it with the fixed keys", async () => {
		const client = makeClient([makeDetail({ id: "cc_new" })]);
		const onConversationCreated = vi.fn();
		render(tab(client, { draftIntent: "home", onConversationCreated }));
		await send("Hello");
		await waitFor(() => expect(q("[data-bot-chat-active='cc_new']")).not.toBeNull());
		expect(client.listConversations).toHaveBeenCalledWith({ owner: "bot", archived: false });
		expect(client.createConversation).toHaveBeenCalledTimes(1);
		expect(client.createConversation).toHaveBeenCalledWith(
			expect.objectContaining({ ownerKind: "bot_persistent", botId: BOT_ID, logicalKey: homeLogicalKey(BOT_ID) }),
			{ idempotencyKey: homeIdempotencyKey(BOT_ID) },
		);
		expect(client.sendMessage).toHaveBeenCalledWith("cc_new", expect.objectContaining({ message: "Hello", delivery: "prompt" }));
		expect(onConversationCreated).toHaveBeenCalledTimes(1);
	});

	it("sends into a home chat that exists by now, also on a later page, and never into another Bot's or a run", async () => {
		const client = makeClient([home()], [], {
			listConversations: vi.fn(async (params: { cursor?: string }) =>
				params.cursor
					? { items: [home()], nextCursor: null }
					: {
							items: [
								makeDetail({ id: "cc_foreign", botId: "bot_2" }),
								makeDetail({ id: "cc_auto", logicalKey: "auto:au_1", updatedAt: NOW + 9 }),
								makeDetail({ id: "cc_hook", ownerKind: "bot_automated", logicalKey: "hook:whr_1", updatedAt: NOW + 9 }),
							],
							nextCursor: "p2",
						},
			),
		});
		render(tab(client, { draftIntent: "home" }));
		await send("Hello");
		await waitFor(() => expect(q("[data-bot-chat-active='cc_home']")).not.toBeNull());
		expect(client.createConversation).not.toHaveBeenCalled();
		expect(client.sendMessage.mock.calls.map((args) => args[0])).toEqual(["cc_home"]);
	});

	it("uses the chat of the other tab when the server reports a conflict", async () => {
		const client = makeClient([home()], [], {
			listConversations: vi
				.fn()
				.mockResolvedValueOnce({ items: [] })
				.mockResolvedValue({ items: [home()] }),
			createConversation: vi.fn().mockRejectedValue(new ApiError(409, "conflict", { error: "idempotency_conflict" })),
		});
		render(tab(client, { draftIntent: "home" }));
		await send("Hello");
		await waitFor(() => expect(client.sendMessage).toHaveBeenCalledWith("cc_home", expect.anything()));
		expect(client.createConversation).toHaveBeenCalledTimes(1);
	});

	it.each([
		["deleted", () => Promise.reject(new ApiError(410, "gone", { error: "conversation_deleted" }))],
		["archived", () => Promise.resolve(home({ archived: true }))],
	])("creates with a fresh key when the fixed one belongs to a chat that is %s", async (_state, first) => {
		const createConversation = vi
			.fn()
			.mockImplementationOnce(first)
			.mockResolvedValue(makeDetail({ id: "cc_new" }));
		const client = makeClient([makeDetail({ id: "cc_new" })], [], { createConversation });
		render(tab(client, { draftIntent: "home" }));
		await send("Hello");
		await waitFor(() => expect(client.sendMessage).toHaveBeenCalledWith("cc_new", expect.anything()));
		expect(createConversation).toHaveBeenCalledTimes(2);
		expect(createConversation.mock.calls[1]).toEqual([expect.objectContaining({ logicalKey: homeLogicalKey(BOT_ID) })]);
	});

	it("does not create anything when the server cannot say what exists, and keeps the text", async () => {
		const client = makeClient([], [], { listConversations: vi.fn().mockRejectedValue(new ApiError(503, "Try later")) });
		render(tab(client, { draftIntent: "home" }));
		await send("Hello");
		await waitFor(() => expect(document.body.textContent).toContain("Try later"));
		expect(client.createConversation).not.toHaveBeenCalled();
		expect(textarea().value).toBe("Hello");
	});

	it("gives a new chat and a chat with a project no home key", async () => {
		const client = makeClient([makeDetail({ id: "cc_new" })]);
		render(tab(client, { draftIntent: "new" }));
		await send("Hello");
		await waitFor(() => expect(client.createConversation).toHaveBeenCalledTimes(1));
		expect(client.createConversation.mock.calls[0]![0]).not.toHaveProperty("logicalKey");
		expect(client.listConversations).not.toHaveBeenCalled();
		cleanup();

		const scoped = makeClient([makeDetail({ id: "cc_new" })]);
		render(tab(scoped, { bot: makeBot({ projectIds: ["proj_1"] }), draftIntent: "home" }));
		fireEvent.click(q("[data-bot-chat-project]")!);
		const option = await screen.findByRole("option", { name: "proj_1" });
		fireEvent.pointerDown(option);
		fireEvent.click(option);
		await send("Hello");
		await waitFor(() => expect(scoped.createConversation).toHaveBeenCalledTimes(1));
		expect(scoped.createConversation.mock.calls[0]![0]).toMatchObject({ projectId: "proj_1" });
		expect(scoped.createConversation.mock.calls[0]![0]).not.toHaveProperty("logicalKey");
	});

	it("sends again into the chat it created when only the message failed", async () => {
		const client = makeClient([makeDetail({ id: "cc_new" })]);
		client.sendMessage.mockRejectedValueOnce(new ApiError(503, "Try later"));
		render(tab(client));
		await send("Hello");
		await waitFor(() => expect(textarea().value).toBe("Hello"));
		await act(async () => void fireEvent.click(q("[data-composer-send]")!));
		await waitFor(() => expect(q("[data-bot-chat-active='cc_new']")).not.toBeNull());
		expect(client.createConversation).toHaveBeenCalledTimes(1);
		expect(client.sendMessage).toHaveBeenCalledTimes(2);
	});
});

describe("unsent text", () => {
	const HOME_ID = "cc_home";
	const at = (rest = ""): DraftPlace => ({ node: "__cloud__", conversation: `bot:${BOT_ID}${rest}` });
	const homeDetail = (over: Partial<CloudConversationDetail> = {}) =>
		makeDetail({ id: HOME_ID, logicalKey: homeLogicalKey(BOT_ID), ...over });
	const listed = (...details: CloudConversationDetail[]) => details as unknown as BotConversationSummary[];
	const picture: AgentImage = { type: "image", data: "iVBORw0KGgo", mimeType: "image/png" };
	const chip: SurfaceContextChip = { id: "c1", kind: "code-selection", label: "c1", file: "src/a.ts" };
	const settled = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
	const write = (text: string) => fireEvent.change(textarea(), { target: { value: text } });

	const stops: (() => void)[] = [];
	afterEach(() => {
		for (const stop of stops.splice(0)) stop();
	});
	/** A window on the storage of this device. */
	const openWindow = (device = createMemoryDevice("drafts")) => {
		const drafts = new MessageDrafts(new Outbox(device, { openThrottleMs: 0, beforeUnload: false }));
		const stop = drafts.connect();
		stops.push(stop);
		const kept = async (place: DraftPlace) => {
			drafts.field(place).read();
			await drafts.ready(place);
			await settled();
			return drafts.field(place).read().text;
		};
		const wrap = (children: ReactNode) => <MessageDraftsContext.Provider value={drafts}>{children}</MessageDraftsContext.Provider>;
		return { device, drafts, kept, wrap, stop };
	};
	const stored = async (device: ReturnType<typeof createMemoryDevice>) =>
		(await device.listAll()).rows.flatMap((row) => (isValidEntry(row) ? [[row.address, row.words]] : []));

	it("of Home stays in Home when another tab creates its chat, with pictures, chips and focus, and never shows in New chat", async () => {
		const { drafts, kept, wrap } = openWindow();
		const client = makeClient([homeDetail()]);
		const view = render(wrap(tab(client, { draftIntent: "home", conversations: [] })));
		write("Not sent yet");
		act(() => {
			drafts.field(at(":home")).read();
			drafts.attach(at(":home"), [picture]);
			drafts.pinChip(at(":home"), chip, 5);
		});
		textarea().focus();
		const before = textarea();

		view.rerender(wrap(tab(client, { conversations: listed(homeDetail()), selectedConversationId: HOME_ID })));
		expect(textarea()).not.toBe(before);
		// Also while the detail is loading.
		expect(textarea().value).toBe("Not sent yet");
		expect(document.activeElement).toBe(textarea());
		write("Not sent yet, and more");
		await opened();
		expect(textarea().value).toBe("Not sent yet, and more");
		const { images, chips } = drafts.field(at(":home")).read();
		expect([images.length, chips.map(({ id }) => id)]).toEqual([1, ["c1"]]);

		view.rerender(wrap(tab(client, { draftIntent: "new", conversations: listed(homeDetail()) })));
		expect(textarea().value).toBe("");
		expect(await kept(at())).toBe("");
	});

	it("of Home survives a first message that fails, and the next attempt goes to the same chat", async () => {
		const { wrap, drafts } = openWindow();
		const server: CloudConversationDetail[] = [];
		const client = makeClient([homeDetail()], [], {
			listConversations: vi.fn(async () => ({ items: [...server], nextCursor: null })),
			createConversation: vi.fn(async () => {
				server.push(homeDetail());
				return homeDetail();
			}),
		});
		let fail!: (cause: unknown) => void;
		client.sendMessage.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
		const view = render(wrap(tab(client, { draftIntent: "home", conversations: [] })));
		await send("First words");
		await waitFor(() => expect(client.sendMessage).toHaveBeenCalledTimes(1));
		// The live list hears of the chat while its message is still on the way: the text is not there twice.
		view.rerender(wrap(tab(client, { conversations: listed(homeDetail()), selectedConversationId: HOME_ID })));
		await opened();
		expect(textarea().value).toBe("");
		await act(async () => fail(new ApiError(503, "Try later")));
		await waitFor(() => expect(textarea().value).toBe("First words"));

		await act(async () => void fireEvent.click(q("[data-composer-send]")!));
		await waitFor(() => expect(client.sendMessage).toHaveBeenCalledTimes(2));
		expect(client.sendMessage.mock.calls.map(([id, body]) => [id, body.message])).toEqual([
			[HOME_ID, "First words"],
			[HOME_ID, "First words"],
		]);
		// One message for the server, however often it is sent.
		expect(client.sendMessage.mock.calls[1]![1].requestId).toBe(client.sendMessage.mock.calls[0]![1].requestId);
		expect(client.createConversation).toHaveBeenCalledTimes(1);
		await settled();
		expect([textarea().value, drafts.has(at(":home")), drafts.has(at()), drafts.has(at(`:${HOME_ID}`))]).toEqual(["", false, false, false]);
	});

	it("of Home that failed is sent again into the chat that exists by then, also from the empty Home", async () => {
		const { wrap, kept } = openWindow();
		const server: CloudConversationDetail[] = [];
		const client = makeClient([homeDetail()], [], {
			listConversations: vi.fn(async () => ({ items: [...server], nextCursor: null })),
			createConversation: vi.fn(async () => {
				server.push(homeDetail());
				return homeDetail();
			}),
		});
		client.sendMessage.mockRejectedValueOnce(new ApiError(503, "Try later"));
		render(wrap(tab(client, { draftIntent: "home", conversations: [] })));
		await send("First words");
		await waitFor(() => expect(textarea().value).toBe("First words"));
		expect(await kept(at())).toBe("");
		await act(async () => void fireEvent.click(q("[data-composer-send]")!));
		await waitFor(() => expect(client.sendMessage).toHaveBeenCalledTimes(2));
		expect(client.sendMessage.mock.calls.map(([id]) => id)).toEqual([HOME_ID, HOME_ID]);
		expect(client.createConversation).toHaveBeenCalledTimes(1);
		await settled();
		expect(await kept(at(":home"))).toBe("");
	});

	it("of New chat stays in New chat", async () => {
		const { drafts, kept, wrap } = openWindow();
		drafts.field(at()).write("For a new chat", []);
		await settled();
		const client = makeClient([homeDetail()]);
		const conversations = listed(homeDetail());
		const view = render(wrap(tab(client, { draftIntent: "home", conversations: [] })));
		expect(textarea().value).toBe("");
		view.rerender(wrap(tab(client, { conversations, selectedConversationId: HOME_ID })));
		await opened();
		await settled();
		expect(textarea().value).toBe("");
		view.rerender(wrap(tab(client, { draftIntent: "new", conversations })));
		expect(textarea().value).toBe("For a new chat");
		expect(await kept(at(":home"))).toBe("");
	});

	it("of another chat stays with that chat", async () => {
		const { drafts, wrap } = openWindow();
		const client = makeClient([homeDetail(), makeDetail({ logicalKey: "room:r1" })]);
		const conversations = listed(homeDetail(), makeDetail({ logicalKey: "room:r1" }));
		const view = render(wrap(tab(client, { conversations, selectedConversationId: "cc_1" })));
		write("For this chat");
		view.rerender(wrap(tab(client, { conversations, selectedConversationId: HOME_ID })));
		await settled();
		expect(textarea().value).toBe("");
		expect([drafts.has(at(":cc_1")), drafts.has(at(":home"))]).toEqual([true, false]);
	});

	it("that the version before kept under the id of the chat is taken over once, beside what Home has", async () => {
		const old = openWindow();
		old.drafts.field(at(`:${HOME_ID}`)).write("Old words", [picture]);
		old.drafts.pinChip(at(`:${HOME_ID}`), chip, 5);
		old.drafts.field(at(":home")).write("Home words", []);
		await settled();
		old.stop();
		await settled();

		const { device, drafts, kept, wrap } = openWindow(old.device);
		const client = makeClient([homeDetail()]);
		const shown = { conversations: listed(homeDetail()), selectedConversationId: HOME_ID };
		const view = render(wrap(tab(client, shown)));
		await waitFor(() => expect(textarea().value).toBe("Home words\n\nOld words"));
		const { images, chips } = drafts.field(at(":home")).read();
		expect([images.length, chips.map(({ id }) => id)]).toEqual([1, ["c1"]]);
		expect(await kept(at(`:${HOME_ID}`))).toBe("");
		expect((await stored(device)).map(([address]) => address)).not.toContain(`cloud:bot:${BOT_ID}:${HOME_ID}`);

		write("");
		view.unmount();
		render(wrap(tab(client, shown)));
		await settled();
		expect(textarea().value).toBe("");
	});

	it("moves into Home when the open chat turns out to be it, also of a message on its way", async () => {
		const { kept, wrap } = openWindow();
		const client = makeClient([homeDetail()]);
		let fail!: (cause: unknown) => void;
		client.sendMessage.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
		const view = render(wrap(tab(client, { conversations: [], selectedConversationId: HOME_ID })));
		await opened();
		await send("On its way");
		write("Typed since");
		view.rerender(wrap(tab(client, { conversations: listed(homeDetail()), selectedConversationId: HOME_ID })));
		await waitFor(() => expect(textarea().value).toBe("Typed since"));
		await act(async () => fail(new ApiError(503, "Try later")));
		await settled();
		expect(await kept(at(`:${HOME_ID}`))).toBe("");
		const all = await kept(at(":home"));
		expect(all).toContain("On its way");
		expect(all).toContain("Typed since");
	});

	it("is not lost when it cannot be stored in its new place", async () => {
		const base = createMemoryDevice("drafts");
		const old = openWindow(base);
		old.drafts.field(at(`:${HOME_ID}`)).write("Old words", []);
		await settled();
		old.stop();
		await settled();
		let full = true;
		const device = {
			...base,
			casWrite: (...args: Parameters<typeof base.casWrite>) =>
				full && args[0].endsWith(":home") ? Promise.reject(new DOMException("full", "QuotaExceededError")) : base.casWrite(...args),
		};
		const { wrap } = openWindow(device as typeof base);
		const client = makeClient([homeDetail()]);
		render(wrap(tab(client, { conversations: listed(homeDetail()), selectedConversationId: HOME_ID })));
		await waitFor(() => expect(textarea().value).toBe("Old words"));
		expect(await stored(base)).toEqual([[`cloud:bot:${BOT_ID}:${HOME_ID}`, "Old words"]]);
		full = false;
		await waitFor(async () => expect(await stored(base)).toEqual([[`cloud:bot:${BOT_ID}:home`, "Old words"]]), { timeout: 5_000 });
	});

	it("is there for the new Home when the old one is archived, and a message that was sent is not", async () => {
		const { wrap } = openWindow();
		const next = homeDetail({ id: "cc_home2" });
		const client = makeClient([homeDetail(), next]);
		const view = render(wrap(tab(client, { conversations: listed(homeDetail()), selectedConversationId: HOME_ID })));
		await opened();
		await send("Sent");
		await waitFor(() => expect(client.sendMessage).toHaveBeenCalledTimes(1));
		await settled();
		write("Not sent");
		const archived = homeDetail({ archived: true });
		view.rerender(wrap(tab(client, { draftIntent: "home", conversations: listed(archived) })));
		expect(textarea().value).toBe("Not sent");
		view.rerender(wrap(tab(client, { conversations: listed(archived, next), selectedConversationId: "cc_home2" })));
		await opened();
		expect(textarea().value).toBe("Not sent");
	});
});

describe("when the owner cannot write", () => {
	it.each([
		["released", { lifecycleState: "released" }, "has ended"],
		["sealed", { lifecycleState: "sealed" }, "is sealed"],
		["archived", { archived: true }, "is archived"],
	] as const)("shows %s as read-only with its history", async (_name, over, words) => {
		const client = makeClient([makeDetail(over)], [user(1, "Old question")]);
		render(tab(client, { selectedConversationId: "cc_1" }));
		await waitFor(() => expect(q("[data-bot-chat-readonly]")?.textContent).toContain(words));
		expect(textarea()).toBeNull();
		await waitFor(() => expect(q("[data-bot-chat-transcript]")?.textContent).toContain("Old question"));
	});

	it.each([
		["paused", { paused: true }, "Pika Dev is paused"],
		["turned off", { enabled: false }, "Pika Dev is turned off"],
	])("keeps history and draft of a Bot that is %s, and blocks sending", async (_name, over, placeholder) => {
		const client = makeClient([makeDetail()], [user(1, "Old question")]);
		render(tab(client, { bot: makeBot(over), selectedConversationId: "cc_1" }));
		await waitFor(() => expect(q("[data-bot-chat-transcript]")?.textContent).toContain("Old question"));
		expect(textarea().placeholder).toBe(placeholder);
		expect(textarea().disabled).toBe(false);
		expect(q("[data-composer-offline]")).toBeNull();
		await send("Later");
		expect(textarea().value).toBe("Later");
		expect(client.sendMessage).not.toHaveBeenCalled();
	});

	it("lets the owner reply in the run of an automation that they opened themselves", async () => {
		const client = makeClient([makeDetail({ logicalKey: "auto:au_1" })], [user(1, "Old question")]);
		render(tab(client, { selectedConversationId: "cc_1" }));
		await waitFor(() => expect(q("[data-bot-chat-transcript]")?.textContent).toContain("Old question"));
		expect(q("[data-bot-chat-readonly]")).toBeNull();
		await send("Also check the tags");
		await waitFor(() =>
			expect(client.sendMessage).toHaveBeenCalledWith("cc_1", expect.objectContaining({ message: "Also check the tags" })),
		);
	});

	it("offers a way back when the chat could not be read", async () => {
		const client = makeClient([makeDetail()]);
		client.getConversation.mockRejectedValueOnce(new ApiError(503, "Try later"));
		render(tab(client, { selectedConversationId: "cc_1" }));
		await waitFor(() => expect(q("[data-bot-chat-read-error]")).not.toBeNull());
		fireEvent.click(q("[data-bot-chat-read-error] button")!);
		await opened();
		expect(q("[data-bot-chat-read-error]")).toBeNull();
	});
});

describe("the open chat", () => {
	it("has one Stop while it runs, in the composer", async () => {
		const client = makeClient([makeDetail({ status: "running" })]);
		render(tab(client, { selectedConversationId: "cc_1", sseSupported: true }));
		await opened();
		expect(all("[data-composer-stop], [data-bot-chat-stop]")).toHaveLength(1);
		await act(async () => void fireEvent.click(q("[data-composer-stop]")!));
		expect(client.sendCommand).toHaveBeenCalledWith("cc_1", { type: "abort" });
	});

	it("reads again when the list hears of a new turn", async () => {
		const client = makeClient([makeDetail()]);
		const listed = (over: Partial<BotConversationSummary>): BotConversationSummary[] => [
			{ id: "cc_1", status: "idle", updatedAt: NOW, ...over },
		];
		const view = render(tab(client, { selectedConversationId: "cc_1", sseSupported: true, conversations: listed({}) }));
		await opened();
		expect(client.getConversation).toHaveBeenCalledTimes(1);
		view.rerender(
			tab(client, {
				selectedConversationId: "cc_1",
				sseSupported: true,
				conversations: listed({ status: "running", updatedAt: NOW + 1_000 }),
			}),
		);
		await waitFor(() => expect(client.getConversation).toHaveBeenCalledTimes(2));
	});

	it("opens at the end and restores the reading place", async () => {
		vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1_000);
		vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(200);
		const client = makeClient([makeDetail({ id: "cc_s1" }), makeDetail({ id: "cc_s2" })], [user(1, "Old question")]);
		const view = render(tab(client, { selectedConversationId: "cc_s1" }));
		await opened();
		const scroller = () => q("[data-bot-chat-transcript]")!;
		expect(scroller().scrollTop).toBe(800);
		scroller().scrollTop = 120;
		fireEvent.scroll(scroller());

		view.rerender(tab(client, { selectedConversationId: "cc_s2" }));
		await waitFor(() => expect(scroller().scrollTop).toBe(800));
		view.rerender(tab(client, { selectedConversationId: "cc_s1" }));
		await waitFor(() => expect(scroller().scrollTop).toBe(120));
	});
});

describe("storage notice and continuing a persistent Bot chat", () => {
	const LIMIT = 768 * 1024 * 1024;
	const at = (rest = ""): DraftPlace => ({ node: "__cloud__", conversation: `bot:${BOT_ID}${rest}` });
	const settled = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
	const openWindow = () => {
		const device = createMemoryDevice("drafts");
		const drafts = new MessageDrafts(new Outbox(device, { openThrottleMs: 0, beforeUnload: false }));
		const stop = drafts.connect();
		const wrap = (children: ReactNode) => <MessageDraftsContext.Provider value={drafts}>{children}</MessageDraftsContext.Provider>;
		const read = async (place: DraftPlace) => {
			drafts.field(place).read();
			await drafts.ready(place);
			await settled();
			return drafts.field(place).read();
		};
		return { drafts, wrap, stop, read };
	};

	it("warns from 80%, shows the full notice for an already-full chat, and stays silent for non-persistent runs", async () => {
		const warning = makeClient([
			makeDetail({ storageBytes: Math.ceil(LIMIT * 0.85), storageLimitBytes: LIMIT }),
		]);
		const view = render(tab(warning, { selectedConversationId: "cc_1" }));
		await opened();
		expect(q("[data-bot-storage-notice]")?.getAttribute("data-bot-storage-notice")).toBe("warning");
		expect(q("[data-bot-storage-notice]")?.textContent).toContain("This conversation is at 85% of its storage limit.");
		expect(q("[data-bot-continue-new-chat]")).not.toBeNull();
		view.unmount();
		cleanup();

		const full = makeClient([makeDetail({ storageBytes: LIMIT, storageLimitBytes: LIMIT })]);
		render(tab(full, { selectedConversationId: "cc_1" }));
		await opened();
		expect(q("[data-bot-storage-notice]")?.getAttribute("data-bot-storage-notice")).toBe("full");
		expect(q("[data-bot-storage-notice]")?.textContent).toContain("This conversation reached its storage limit.");

		cleanup();
		const below = makeClient([makeDetail({ storageBytes: Math.ceil(LIMIT * 0.79), storageLimitBytes: LIMIT })]);
		const lowView = render(tab(below, { selectedConversationId: "cc_1" }));
		await opened();
		expect(q("[data-bot-storage-notice]")).toBeNull();
		lowView.unmount();
		cleanup();

		const automated = makeClient([
			makeDetail({ ownerKind: "bot_automated", storageBytes: LIMIT, storageLimitBytes: LIMIT }),
		]);
		render(tab(automated, { selectedConversationId: "cc_1" }));
		await opened();
		expect(q("[data-bot-storage-notice]")).toBeNull();
	});

	it("shows the full notice when sending is refused as storage full", async () => {
		const client = makeClient([makeDetail({ storageBytes: 10, storageLimitBytes: LIMIT })]);
		client.sendMessage.mockRejectedValueOnce(
			new ApiError(507, "storage full", { error: "storage_quota_exceeded", storageBytes: 10, storageLimitBytes: 10 }),
		);
		render(tab(client, { selectedConversationId: "cc_1" }));
		await opened();
		expect(q("[data-bot-storage-notice]")).toBeNull();
		await send("One more");
		await waitFor(() => expect(q("[data-bot-storage-notice]")?.getAttribute("data-bot-storage-notice")).toBe("full"));
		expect(q("[data-bot-storage-notice]")?.textContent).toContain("This conversation reached its storage limit.");
	});

	it("continues in one server call, keeps the old draft, fills the new chat once, opens it, and never auto-sends or archives", async () => {
		const { drafts, wrap, stop, read } = openWindow();
		try {
			const source = makeDetail({
				id: "cc_full",
				name: "Release check",
				provider: "openai",
				model: "gpt-in-chat",
				thinking: "high",
				serviceTier: "fast",
				language: "de",
				projectId: "proj_1",
				storageBytes: LIMIT,
				storageLimitBytes: LIMIT,
			});
			const created = makeDetail({
				id: "cc_new",
				storageBytes: 0,
				storageLimitBytes: LIMIT,
			});
			const firstPage: CloudMessageEntry[] = [user(2, "Last question", NOW)];
			const earlierPage: CloudMessageEntry[] = [
				{ id: 1, type: "compaction", summary: "Earlier summary" },
				user(0, "Earlier question", NOW - 1_000),
			];
			const client = makeClient([source, created], firstPage, {
				createConversation: vi.fn(async () => created),
				listMessages: vi.fn(async (_id: string, opts?: { beforeEntry?: number }) =>
					opts?.beforeEntry ? { items: earlierPage, hasMoreBefore: false } : { items: firstPage, hasMoreBefore: true },
				),
			});
			const conversations = [created] as unknown as BotConversationSummary[];
			const Harness = () => {
				const [selected, setSelected] = useState<string | undefined>("cc_full");
				return (
					<BotChatTab
						bot={makeBot()}
						cloudClient={client as unknown as CloudApiClient}
						conversations={conversations}
						selectedConversationId={selected}
						onSelectConversation={setSelected}
					/>
				);
			};
			const view = render(wrap(<Harness />));
			await opened();
			fireEvent.change(textarea(), { target: { value: "Draft I typed" } });
			await settled();

			await act(async () => void fireEvent.click(q<HTMLButtonElement>("[data-bot-continue-new-chat]")!));
			await waitFor(() => expect(q("[data-bot-chat-active='cc_new']")).not.toBeNull());

			expect(client.createConversation).toHaveBeenCalledTimes(1);
			const [createBody] = client.createConversation.mock.calls[0]! as [Record<string, unknown>];
			expect(createBody).toMatchObject({
				ownerKind: "bot_persistent",
				botId: BOT_ID,
				continueFrom: "cc_full",
				provider: "openai",
				model: "gpt-in-chat",
				thinking: "high",
				serviceTier: "fast",
				language: "de",
				projectId: "proj_1",
			});
			expect(createBody).not.toHaveProperty("logicalKey");
			expect(createBody).not.toHaveProperty("replaceHomeConversationId");
			expect(client.patchConversation).not.toHaveBeenCalled();
			expect(client.sendMessage).not.toHaveBeenCalled();

			// Old draft stays under the old conversation id.
			expect((await read(at(":cc_full"))).text).toBe("Draft I typed");
			// New chat got carry-over plus the old draft.
			const newDraft = await read(at(":cc_new"));
			expect(newDraft.text).toContain("This continues the conversation");
			expect(newDraft.text).toContain("Earlier summary");
			expect(newDraft.text).toContain("Earlier question");
			expect(newDraft.text).toContain("Last question");
			expect(newDraft.text).toContain("Draft I typed");
			await waitFor(() => expect(textarea().value).toContain("This continues the conversation"));
			expect(drafts.has(at(":cc_full"))).toBe(true);
			view.unmount();
		} finally {
			stop();
		}
	});

	it("does not overwrite a new chat that already has a draft", async () => {
		const { drafts, wrap, stop, read } = openWindow();
		try {
			const source = makeDetail({ id: "cc_full", storageBytes: LIMIT, storageLimitBytes: LIMIT });
			const created = makeDetail({ id: "cc_new", storageBytes: 0, storageLimitBytes: LIMIT });
			const client = makeClient([source, created], [user(1, "Old words", NOW)], {
				createConversation: vi.fn(async () => created),
			});
			drafts.field(at(":cc_new")).write("Already there", []);
			await drafts.ready(at(":cc_new"));
			await settled();
			const Harness = () => {
				const [selected, setSelected] = useState<string | undefined>("cc_full");
				return (
					<BotChatTab
						bot={makeBot()}
						cloudClient={client as unknown as CloudApiClient}
						selectedConversationId={selected}
						onSelectConversation={setSelected}
					/>
				);
			};
			const view = render(wrap(<Harness />));
			await opened();
			fireEvent.change(textarea(), { target: { value: "Old draft" } });
			await settled();
			await act(async () => void fireEvent.click(q<HTMLButtonElement>("[data-bot-continue-new-chat]")!));
			await waitFor(() => expect(q("[data-bot-chat-active='cc_new']")).not.toBeNull());
			expect((await read(at(":cc_new"))).text).toBe("Already there");
			expect((await read(at(":cc_full"))).text).toBe("Old draft");
			expect(client.sendMessage).not.toHaveBeenCalled();
			view.unmount();
		} finally {
			stop();
		}
	});

	it("shows the full notice from the live page capacity when the detail came from an older server", async () => {
		const client = makeClient([makeDetail({ storageBytes: undefined, storageLimitBytes: undefined })], [], {
			listMessages: vi.fn(async () => ({ items: [], storageBytes: LIMIT, storageLimitBytes: LIMIT })),
		});
		render(tab(client, { selectedConversationId: "cc_1" }));
		await opened();
		expect(q("[data-bot-storage-notice]")?.getAttribute("data-bot-storage-notice")).toBe("full");
	});

	it("moves an old Home draft under the old conversation id and gives the new Home only the new draft", async () => {
		const { wrap, stop, read } = openWindow();
		try {
			const source = makeDetail({
				id: "cc_home",
				logicalKey: `direct:${BOT_ID}`,
				storageBytes: LIMIT,
				storageLimitBytes: LIMIT,
			});
			const created = makeDetail({ id: "cc_new", logicalKey: `direct:${BOT_ID}`, storageBytes: 0, storageLimitBytes: LIMIT });
			const client = makeClient([source, created], [user(1, "Old words", NOW)], {
				createConversation: vi.fn(async () => created),
			});
			const Harness = ({ initial }: { initial: BotConversationSummary[] }) => {
				const [selected, setSelected] = useState<string | undefined>("cc_home");
				const [conversations, setConversations] = useState(initial);
				return (
					<BotChatTab
						bot={makeBot()}
						cloudClient={client as unknown as CloudApiClient}
						conversations={conversations}
						selectedConversationId={selected}
						onSelectConversation={setSelected}
						onConversationCreated={(detail) =>
							setConversations((cur) => [
								...cur.filter((conv) => conv.id !== detail.id),
								{ ...detail } as unknown as BotConversationSummary,
							])
						}
						onConversationUpdated={(summary) =>
							setConversations((cur) => cur.map((conv) => (conv.id === summary.id ? summary : conv)))
						}
					/>
				);
			};
			const view = render(wrap(<Harness initial={[source as unknown as BotConversationSummary]} />));
			await opened();
			fireEvent.change(textarea(), { target: { value: "Home draft" } });
			await settled();
			await act(async () => void fireEvent.click(q<HTMLButtonElement>("[data-bot-continue-new-chat]")!));
			await waitFor(() => expect(q("[data-bot-chat-active='cc_new']")).not.toBeNull());
			await waitFor(() => expect(textarea().value).toContain("This continues the conversation"));
			expect(textarea().value).toContain("Home draft");
			expect((await read(at(":cc_home"))).text).toBe("Home draft");
			expect((await read(at(":home"))).text).toContain("This continues the conversation");
			expect(client.sendMessage).not.toHaveBeenCalled();
			view.unmount();
		} finally {
			stop();
		}
	});
});

function makeChatQuestion(over: Partial<AttentionItem> = {}): AttentionItem {
	return {
		id: "ask_chat_1",
		itemId: "ask_chat_1",
		kind: "bot_question",
		source: "conv",
		state: "open",
		priority: "normal",
		attentionSeq: 12,
		projRev: 1,
		botId: BOT_ID,
		convId: "cc_1",
		title: "Pin wrangler 4.60?",
		createdAt: NOW,
		updatedAt: NOW,
		questions: [
			{
				question: "Pin wrangler 4.60?",
				options: [
					{ label: "Pin 4.60", detail: "Restores green tests right away." },
					{ label: "Stay on 4.61", detail: "Widen the replay test margin." },
				],
			},
		],
		...over,
	};
}

function makeFeed(items: readonly AttentionItem[], over: Partial<BotAttentionFeed> = {}): BotAttentionFeed {
	return { items, loading: false, error: null, unsupported: false, refresh: vi.fn(), ...over };
}

describe("questions in the chat", () => {
	it("shows a question after the Worked row", async () => {
		const entries: CloudMessageEntry[] = [
			user(1, "Check main", NOW),
			assistant(2, [call("c1", "bot_ask")], NOW + 1_000),
			{
				id: 3,
				type: "message",
				timestamp: NOW + 2_000,
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "bot_ask",
					content: [{ type: "text", text: JSON.stringify({ ok: true, itemId: "ask_chat_1", state: "open" }) }],
					isError: false,
				},
			},
		];
		const built = buildTranscript(entries);
		expect(built.map((item) => item.kind)).toEqual(["user", "worked", "question"]);
		expect((built[1] as WorkedItem).steps).toHaveLength(1);
		expect(built[2]).toMatchObject({ kind: "question", itemId: "ask_chat_1" });

		const onResolveAttention = vi.fn(async () => ({ ok: true }));
		const client = makeClient([makeDetail()], entries);
		render(
			tab(client, {
				selectedConversationId: "cc_1",
				attention: makeFeed([makeChatQuestion()]),
				onResolveAttention,
			}),
		);
		await opened();

		const worked = q("[data-bot-worked]")!;
		const card = q("[data-bot-chat-question='ask_chat_1']")!;
		expect(worked).not.toBeNull();
		expect(card).not.toBeNull();
		expect(worked.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

		fireEvent.click(screen.getByText("Pin 4.60"));
		fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
		await waitFor(() =>
			expect(onResolveAttention).toHaveBeenCalledWith("ask_chat_1", {
				action: "answer",
				answers: ["Pin 4.60"],
				from: "chat",
			}),
		);
	});

	it("reads a closed question after a reload", async () => {
		const closedQuestion = makeChatQuestion({
			itemId: "ask_closed_1",
			id: "ask_closed_1",
			state: "resolved",
			answers: ["Pin 4.60"],
			answeredFrom: "bot_home",
			delivery: "delivered",
		});
		const entries: CloudMessageEntry[] = [
			assistant(1, [call("c1", "bot_ask"), call("c2", "bot_ask")], NOW),
			{
				id: 2,
				type: "message",
				timestamp: NOW + 1_000,
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "bot_ask",
					content: [{ type: "text", text: JSON.stringify({ ok: true, itemId: "ask_closed_1", state: "open" }) }],
					isError: false,
				},
			},
			{
				id: 3,
				type: "message",
				timestamp: NOW + 2_000,
				message: {
					role: "toolResult",
					toolCallId: "c2",
					toolName: "bot_ask",
					content: [{ type: "text", text: JSON.stringify({ ok: true, itemId: "ask_pruned_404", state: "open" }) }],
					isError: false,
				},
			},
		];
		const getAttention = vi.fn(async (id: string) => {
			if (id === "ask_closed_1") return { item: closedQuestion };
			throw new ApiError(404, "not found", { error: "not_found" });
		});
		const api = new PikaApi("", async (input) => {
			const id = decodeURIComponent(String(input).split("/api/v1/attention/")[1]!);
			if (id === "ask_closed_1") return Response.json(await getAttention(id));
			await getAttention(id).catch(() => {});
			return Response.json({ error: "not_found" }, { status: 404 });
		});

		const client = makeClient([makeDetail()], entries);
		render(
			<ApiContext.Provider value={api}>
				{tab(client, { selectedConversationId: "cc_1", attention: makeFeed([]) })}
			</ApiContext.Provider>,
		);
		await waitFor(() => expect(q("[data-bot-chat-question='ask_closed_1']")?.textContent).toContain("Answered in Bot Home"));
		expect(q("[data-bot-chat-question='ask_closed_1']")?.textContent).toContain("Pin 4.60");
		expect(getAttention).toHaveBeenCalledWith("ask_closed_1");
		expect(getAttention).toHaveBeenCalledWith("ask_pruned_404");
		// On 404, only the step in the fold stays — no card is rendered.
		await waitFor(() => expect(q("[data-bot-chat-question='ask_pruned_404']")).toBeNull());
		expect(q("[data-bot-worked]")).not.toBeNull();
	});

	it("a typed message closes the open question of this chat only", async () => {
		const thisChatQuestion = makeChatQuestion({ itemId: "ask_this", id: "ask_this", convId: "cc_1" });
		const otherChatQuestion = makeChatQuestion({ itemId: "ask_other", id: "ask_other", convId: "cc_2" });
		const thisChatApproval = makeChatQuestion({
			itemId: "apr_this",
			id: "apr_this",
			kind: "host_approval",
			convId: "cc_1",
		});
		const onResolveAttention = vi.fn(async (_id: string, _req: AttentionResolveRequest) => ({ ok: true }));
		const client = makeClient([makeDetail()]);

		render(
			tab(client, {
				selectedConversationId: "cc_1",
				attention: makeFeed([thisChatQuestion, otherChatQuestion, thisChatApproval]),
				onResolveAttention,
			}),
		);
		await opened();

		await send("Go ahead and pin 4.60");
		await waitFor(() => expect(onResolveAttention).toHaveBeenCalledTimes(1));
		expect(onResolveAttention).toHaveBeenCalledWith("ask_this", { action: "resolve" });

		// If resolving the open question fails, the error is shown while the message stays sent.
		cleanup();
		const onResolveFail = vi.fn(async () => {
			throw new Error("Could not close question");
		});
		const client2 = makeClient([makeDetail()]);
		render(
			tab(client2, {
				selectedConversationId: "cc_1",
				attention: makeFeed([thisChatQuestion]),
				onResolveAttention: onResolveFail,
			}),
		);
		await opened();
		await send("Another message");
		await waitFor(() => expect(document.body.textContent).toContain("Could not close question"));
		expect(client2.sendMessage).toHaveBeenCalledTimes(1);
		expect(textarea().value).toBe("");
	});

	it("Sending goes away without a reload", async () => {
		const pendingItem = makeChatQuestion({
			itemId: "ask_send_1",
			id: "ask_send_1",
			state: "resolved",
			attentionSeq: 12,
			answers: ["Pin 4.60"],
			answeredFrom: "chat",
			delivery: "pending",
		});
		const deliveredItem: AttentionItem = { ...pendingItem, delivery: "delivered" };
		const entries: CloudMessageEntry[] = [
			assistant(1, [call("c1", "bot_ask")], NOW),
			{
				id: 2,
				type: "message",
				timestamp: NOW + 1_000,
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "bot_ask",
					content: [{ type: "text", text: JSON.stringify({ ok: true, itemId: "ask_send_1", state: "open" }) }],
					isError: false,
				},
			},
		];
		const listeners = new Set<(event: AttentionUpdated) => void>();
		const onAttentionUpdated = (fn: (event: AttentionUpdated) => void) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		};
		const onGetAttention = vi.fn(async () => ({ item: deliveredItem }));
		const client = makeClient([makeDetail()], entries);

		render(
			tab(client, {
				selectedConversationId: "cc_1",
				attention: makeFeed([pendingItem]),
				onAttentionUpdated,
				onGetAttention,
			}),
		);
		await opened();
		expect(q("[data-bot-chat-question='ask_send_1']")?.textContent).toContain("Sending");

		// Server broadcasts attention_updated with the SAME attentionSeq (not higher) when delivery settles.
		act(() => {
			for (const listener of listeners) {
				listener({
					type: "attention_updated",
					attentionSeq: 12,
					updatedAt: NOW + 5_000,
					itemId: "ask_send_1",
					kind: "bot_question",
					state: "resolved",
				});
			}
		});

		await waitFor(() => expect(onGetAttention).toHaveBeenCalledWith("ask_send_1"));
		await waitFor(() => expect(q("[data-bot-chat-question='ask_send_1']")?.textContent).not.toContain("Sending"));
		expect(q("[data-bot-chat-question='ask_send_1']")?.textContent).toContain("Answered in the chat");
	});

	it("a message that fails leaves it open", async () => {
		const thisChatQuestion = makeChatQuestion({ itemId: "ask_fail_msg", id: "ask_fail_msg", convId: "cc_1" });
		const onResolveAttention = vi.fn(async () => ({ ok: true }));
		const client = makeClient([makeDetail()], [], {
			sendMessage: vi.fn(async () => {
				throw new ApiError(503, "Unavailable");
			}),
		});

		render(
			tab(client, {
				selectedConversationId: "cc_1",
				attention: makeFeed([thisChatQuestion]),
				onResolveAttention,
			}),
		);
		await opened();

		await send("This will fail");
		await waitFor(() => expect(document.body.textContent).toContain("Unavailable"));
		expect(onResolveAttention).not.toHaveBeenCalled();
	});

	it("shows a question closed elsewhere as a lost card in the chat when unsent words exist, then turns into the closed card on Dismiss", async () => {
		const device = createMemoryDevice();
		const outbox = new Outbox(device);
		const drafts = new MessageDrafts(outbox);
		const stop = drafts.connect();
		await drafts.ready();

		drafts.answers.write("attention", "ask_chat_elsewhere", {
			answers: { "0": { selected: [], otherActive: true, otherText: "Wait for tomorrow morning" } },
			note: "",
			noteOpen: false,
		});

		const closedItem = makeChatQuestion({
			itemId: "ask_chat_elsewhere",
			id: "ask_chat_elsewhere",
			state: "resolved",
			answers: ["Pin 4.60"],
			answeredFrom: "phone",
			delivery: "delivered",
			resolvedAt: NOW,
		});
		const entries: CloudMessageEntry[] = [
			assistant(1, [call("c1", "bot_ask")], NOW),
			{
				id: 2,
				type: "message",
				timestamp: NOW + 1_000,
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "bot_ask",
					content: [{ type: "text", text: JSON.stringify({ ok: true, itemId: "ask_chat_elsewhere", state: "open" }) }],
					isError: false,
				},
			},
		];
		const onGetAttention = vi.fn(async () => ({ item: closedItem }));
		const client = makeClient([makeDetail()], entries);

		render(
			<MessageDraftsContext.Provider value={drafts}>
				{tab(client, {
					selectedConversationId: "cc_1",
					attention: makeFeed([]),
					onGetAttention,
				})}
			</MessageDraftsContext.Provider>,
		);

		await waitFor(() => expect(q("[data-bot-chat-question='ask_chat_elsewhere']")?.textContent).toContain("Already answered"));
		const card = q("[data-bot-chat-question='ask_chat_elsewhere']")!;
		expect(card.textContent).toContain("Pin 4.60");
		expect(card.textContent).toContain("Answered on the phone");
		expect(card.textContent).toContain("Your answer was not sent");
		expect(card.textContent).toContain("Wait for tomorrow morning");

		const dismissBtn = card.querySelector<HTMLButtonElement>("[data-attention-action='dismiss']")!;
		fireEvent.click(dismissBtn);
		await waitFor(() => expect(card.textContent).not.toContain("Your answer was not sent"));
		expect(card.textContent).toContain("Answered on the phone");
		expect(card.textContent).toContain("Pin 4.60");
		expect(drafts.answers.read("attention", "ask_chat_elsewhere")).toBeUndefined();

		stop();
		drafts.dispose();
		outbox.dispose();
	});

	it("does not close a question that arrives while a typed message is sending", async () => {
		let resolveSend!: (value: unknown) => void;
		const sendPromise = new Promise((res) => {
			resolveSend = res;
		});
		const onResolveAttention = vi.fn(async () => ({ ok: true }));
		const client = makeClient([makeDetail()], [], {
			sendMessage: vi.fn(() => sendPromise as never),
		});

		const { rerender } = render(
			tab(client, {
				selectedConversationId: "cc_1",
				attention: makeFeed([]),
				onResolveAttention,
			}),
		);
		await opened();

		fireEvent.change(textarea(), { target: { value: "Checking status" } });
		fireEvent.click(q("[data-composer-send]")!);
		await waitFor(() => expect(client.sendMessage).toHaveBeenCalledTimes(1));

		// A new question arrives in this chat while sendMessage is still in flight.
		const arrivedQuestion = makeChatQuestion({ itemId: "ask_arrived_mid_send", id: "ask_arrived_mid_send", convId: "cc_1" });
		rerender(
			tab(client, {
				selectedConversationId: "cc_1",
				attention: makeFeed([arrivedQuestion]),
				onResolveAttention,
			}),
		);

		await act(async () => {
			resolveSend({ status: "running" });
			await sendPromise;
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(onResolveAttention).not.toHaveBeenCalled();
	});

	it("keeps unsent question words as a lost card when a composer message closes the question through the real useAttention hook", async () => {
		const device = createMemoryDevice();
		const outbox = new Outbox(device);
		const drafts = new MessageDrafts(outbox);
		const stop = drafts.connect();
		await drafts.ready();

		const openQuestion = makeChatQuestion({
			itemId: "ask_real_hook_msg",
			id: "ask_real_hook_msg",
			convId: "cc_1",
		});
		const resolvedByChat: AttentionItem = {
			...openQuestion,
			state: "resolved",
			attentionSeq: 6,
			resolvedAt: NOW + 2_000,
		};
		const entries: CloudMessageEntry[] = [
			assistant(1, [call("c1", "bot_ask")], NOW),
			{
				id: 2,
				type: "message",
				timestamp: NOW + 1_000,
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "bot_ask",
					content: [{ type: "text", text: JSON.stringify({ ok: true, itemId: "ask_real_hook_msg", state: "open" }) }],
					isError: false,
				},
			},
		];
		const api: AttentionApiLike = {
			attention: vi.fn(async () => ({ attentionSeq: 5, items: [openQuestion] })),
			resolveAttention: vi.fn(async () => ({ ok: true, attentionSeq: 6, item: resolvedByChat })),
			ackAttention: vi.fn(async (seq) => ({ ok: true, ackedSeq: seq })),
			getAttention: vi.fn(async () => ({ item: resolvedByChat })),
		};
		const client = makeClient([makeDetail()], entries);

		const bot = makeBot();

		function Harness() {
			const att = useAttention({ api, enabled: true });
			return (
				<BotChatTab
					bot={bot}
					cloudClient={client as unknown as CloudApiClient}
					selectedConversationId="cc_1"
					attention={att}
					onResolveAttention={att.resolve}
					onGetAttention={api.getAttention}
				/>
			);
		}

		render(
			<MessageDraftsContext.Provider value={drafts}>
				<Harness />
			</MessageDraftsContext.Provider>,
		);
		await opened();
		await waitFor(() => expect(q("[data-bot-chat-question='ask_real_hook_msg'] [data-ask-user-other-input='0']")).not.toBeNull());

		// Type unsent words in the question card, then send a message in the composer.
		fireEvent.change(q("[data-bot-chat-question='ask_real_hook_msg'] [data-ask-user-other-input='0']")!, {
			target: { value: "Hold off until Windows trace arrives" },
		});
		await send("Actually let us check staging first");

		await waitFor(() => expect(api.resolveAttention).toHaveBeenCalledWith("ask_real_hook_msg", { action: "resolve" }));
		await waitFor(() => expect(q("[data-bot-chat-question='ask_real_hook_msg']")?.textContent).toContain("Already answered"));
		const card = q("[data-bot-chat-question='ask_real_hook_msg']")!;
		expect(card.textContent).toContain("Answered in the chat");
		expect(card.textContent).toContain("Your answer was not sent");
		expect(card.textContent).toContain("Hold off until Windows trace arrives");

		stop();
		drafts.dispose();
		outbox.dispose();
	});

	it("shows a load error with Retry and renders a cancelled question in the chat", async () => {
		const cancelledItem = makeChatQuestion({
			itemId: "ask_cancelled_chat",
			id: "ask_cancelled_chat",
			state: "cancelled",
			resolvedAt: NOW + 2_000,
		});
		const entries: CloudMessageEntry[] = [
			assistant(1, [call("c1", "bot_ask")], NOW),
			{
				id: 2,
				type: "message",
				timestamp: NOW + 1_000,
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "bot_ask",
					content: [{ type: "text", text: JSON.stringify({ ok: true, itemId: "ask_cancelled_chat", state: "open" }) }],
					isError: false,
				},
			},
		];
		let calls = 0;
		const onGetAttention = vi.fn(async () => {
			calls += 1;
			if (calls === 1) throw new ApiError(503, "Temporary outage");
			return { item: cancelledItem };
		});
		const client = makeClient([makeDetail()], entries);

		render(
			tab(client, {
				selectedConversationId: "cc_1",
				attention: makeFeed([]),
				onGetAttention,
			}),
		);
		await opened();

		await waitFor(() => expect(q("[data-bot-chat-question='ask_cancelled_chat']")?.textContent).toContain("Temporary outage"));
		fireEvent.click(q("[data-bot-chat-question='ask_cancelled_chat'] [data-question-retry]")!);
		await waitFor(() => expect(q("[data-bot-chat-question='ask_cancelled_chat']")?.textContent).toContain("Cancelled"));
		expect(onGetAttention).toHaveBeenCalledTimes(2);
	});

	it("refreshes Sending on reconnect, ignores a late POST reply after delivered, and returns focus to the composer", async () => {
		const openItem = makeChatQuestion({ itemId: "ask_focus_reconnect", id: "ask_focus_reconnect", convId: "cc_1" });
		const pendingItem: AttentionItem = {
			...openItem,
			state: "resolved",
			attentionSeq: 12,
			answers: ["Pin 4.60"],
			answeredFrom: "chat",
			delivery: "pending",
		};
		const deliveredItem: AttentionItem = { ...pendingItem, delivery: "delivered" };
		const entries: CloudMessageEntry[] = [
			assistant(1, [call("c1", "bot_ask")], NOW),
			{
				id: 2,
				type: "message",
				timestamp: NOW + 1_000,
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "bot_ask",
					content: [{ type: "text", text: JSON.stringify({ ok: true, itemId: "ask_focus_reconnect", state: "open" }) }],
					isError: false,
				},
			},
		];
		const reconnectListeners = new Set<() => void>();
		const onAttentionReconnect = (fn: () => void) => {
			reconnectListeners.add(fn);
			return () => reconnectListeners.delete(fn);
		};
		let resolvePost!: (v: unknown) => void;
		const postPromise = new Promise((res) => {
			resolvePost = res;
		});
		const onResolveAttention = vi.fn(() => postPromise);
		const onGetAttention = vi.fn(async () => ({ item: deliveredItem }));
		const client = makeClient([makeDetail()], entries);

		render(
			tab(client, {
				selectedConversationId: "cc_1",
				attention: makeFeed([openItem]),
				onAttentionReconnect,
				onResolveAttention,
				onGetAttention,
			}),
		);
		await opened();
		await waitFor(() => expect(q("[data-bot-chat-question='ask_focus_reconnect'] [data-ask-user-option='0']")).not.toBeNull());

		// Start answering; before the POST reply returns, reconnect reads the already-delivered state.
		fireEvent.click(q("[data-bot-chat-question='ask_focus_reconnect'] [data-ask-user-option='0']")!);
		fireEvent.click(q("[data-bot-chat-question='ask_focus_reconnect'] [data-attention-action='answer']")!);
		await waitFor(() => expect(onResolveAttention).toHaveBeenCalledTimes(1));

		act(() => {
			for (const listener of reconnectListeners) listener();
		});
		await waitFor(() => expect(onGetAttention).toHaveBeenCalledWith("ask_focus_reconnect"));

		// Now the late POST reply arrives with stale `delivery: "pending"`; it must not overwrite `delivered`, and focus moves to the composer.
		await act(async () => {
			resolvePost({ ok: true, attentionSeq: 12, item: pendingItem });
			await postPromise;
		});
		await waitFor(() => expect(document.activeElement).toBe(textarea()));
		expect(q("[data-bot-chat-question='ask_focus_reconnect']")?.textContent).not.toContain("Sending");
		expect(q("[data-bot-chat-question='ask_focus_reconnect']")?.textContent).toContain("Answered in the chat");
	});
});
