/** A cloud conversation that is nearly full says so, and goes on in a new one with the same settings and privacy lock. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudConversationCanvas } from "../src/cloud/CloudConversationCanvas";
import { buildCloudCarryOver } from "../src/cloud/carryOver";
import { type CloudConversationsController, useCloudConversations } from "../src/cloud/useCloudConversations";
import { ApiContext, PikaApi } from "../src/lib/api";
import {
	CLOUD_STORAGE_FULL_MESSAGE,
	CloudApiClient,
	type CloudConversationDetail,
	type CloudMessageEntry,
	cloudStorageCapacityOf,
	isUncertainCloudError,
} from "../src/lib/cloud";
import type { CloudCapability } from "../src/lib/types";
import { MessageDrafts, MessageDraftsContext } from "../src/nodes/message-drafts";
import { makeController, makeConversation } from "./support/cloud";

const LIMIT = 768 * 1024 * 1024;
const at = (share: number) => ({ storageBytes: Math.ceil(LIMIT * share), storageLimitBytes: LIMIT });
const reply = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const REFUSED = {
	error: "storage_quota_exceeded",
	message: "Conversation database size (805306368 B) reached admission cutoff (805306368 B)",
};
const user = (id: number, text: string): CloudMessageEntry => ({
	id,
	type: "message",
	role: "user",
	message: { role: "user", content: text },
});
const summary = (id: number, text: string): CloudMessageEntry => ({ id, type: "compaction", summary: text });

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const notice = () => q("[data-cloud-storage-notice]");
const button = () => q<HTMLButtonElement>("[data-cloud-continue-elsewhere]");
const field = () => q<HTMLTextAreaElement>("[data-cloud-composer-input]")!;
const shown = () => q("[data-cloud-conversation-canvas]")?.getAttribute("data-cloud-conversation-id");

beforeEach(() => localStorage.clear());
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("the storage notice", () => {
	const show = (detail: Partial<CloudConversationDetail>, over: Parameters<typeof makeController>[0] = {}) =>
		render(
			<CloudConversationCanvas
				ctrl={makeController({ activeDetail: makeConversation(detail), continueInNewConversation: vi.fn(), ...over })}
			/>,
		);

	it("is silent below 80%, and when the server does not say", () => {
		for (const detail of [{}, at(0), at(0.5), at(0.7999)]) {
			const view = show(detail);
			expect([notice(), button()]).toEqual([null, null]);
			view.unmount();
		}
	});

	it("warns from 80% on, with one button", () => {
		show(at(0.8449));
		expect(notice()?.dataset.cloudStorageNotice).toBe("warning");
		expect(notice()?.textContent).toBe("This conversation is at 84% of its storage limit.Continue in a new conversation");
		expect(q("[data-callout]")?.dataset.callout).toBe("yellow");
		cleanup();
		show(at(0.8));
		expect(notice()?.textContent).toContain("at 80% of");
		cleanup();
		show(at(0.9999));
		expect(notice()?.textContent).toContain("at 99% of");
	});

	it("says at 100% that it is full", () => {
		show(at(1));
		expect(notice()?.dataset.cloudStorageNotice).toBe("full");
		expect(notice()?.textContent).toContain(CLOUD_STORAGE_FULL_MESSAGE);
		expect(button()).not.toBeNull();
	});

	it("offers no new conversation for a bot's, and says nothing where nothing can be sent", () => {
		show({ ...at(0.9), ownerKind: "bot_persistent", botId: "bot_1" });
		expect([notice() !== null, button()]).toEqual([true, null]);
		cleanup();
		show({ ...at(0.9), lifecycleState: "sealed" });
		expect(notice()).toBeNull();
	});
});

describe("CloudApiClient", () => {
	it("turns 507 into a clear message for every caller, and knows that nothing was stored", async () => {
		const client = new CloudApiClient(new PikaApi("/", async () => reply(507, { ...REFUSED, ...at(1) })));
		const error = await client.sendMessage("cc_a", { requestId: "req_1", message: "Hi" }).catch((cause: unknown) => cause);
		expect(error).toMatchObject({
			status: 507,
			code: "storage_quota_exceeded",
			message: CLOUD_STORAGE_FULL_MESSAGE,
			body: { error: "storage_quota_exceeded", message: CLOUD_STORAGE_FULL_MESSAGE, ...at(1) },
		});
		expect(isUncertainCloudError(error)).toBe(false);
	});

	it("reads the capacity only when it makes sense", () => {
		expect(cloudStorageCapacityOf(at(0.5))).toEqual(at(0.5));
		for (const raw of [
			undefined,
			null,
			{},
			{ storageBytes: 1 },
			{ storageBytes: 1, storageLimitBytes: 0 },
			{ storageBytes: "1", storageLimitBytes: 2 },
		])
			expect(cloudStorageCapacityOf(raw)).toEqual({});
	});
});

describe("what is carried over", () => {
	it("is the last summary and what was said, without tools, thinking, pictures or control characters", () => {
		const text = buildCloudCarryOver("Plan\nB", [
			summary(1, "Old summary"),
			summary(5, "New\u0000 summary\u001b[31m"),
			user(6, "Is it done?"),
			{
				id: 7,
				type: "message",
				role: "assistant",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "secret thought" },
						{ type: "toolCall", name: "web", arguments: { q: "secret query" } },
						{ type: "text", text: "Almost." },
					],
				},
			},
			{ id: 8, type: "message", role: "toolResult", message: { role: "toolResult", content: [{ type: "text", text: "secret result" }] } },
			{
				id: 9,
				type: "message",
				role: "user",
				message: { role: "user", content: [{ type: "image", data: "secret", mimeType: "image/png" }] },
			},
		]);
		expect(text).toBe(
			"This continues the conversation “Plan B”.\n\nSummary:\nNew summary[31m\n\nLatest messages:\n\nUser: Is it done?\n\nAssistant: Almost.",
		);
	});

	it("stays short, keeps the newest messages, and cuts no character in half", () => {
		const entries = [summary(1, "摘要".repeat(40_000)), ...Array.from({ length: 50 }, (_, i) => user(i + 2, `${i} ${"字".repeat(2_000)}`))];
		const text = buildCloudCarryOver(null, entries);
		expect(new TextEncoder().encode(text).byteLength).toBeLessThan(33 * 1024);
		expect(text).toContain("User: 49 ");
		expect(text).not.toContain("User: 40 ");
		expect(text).not.toContain("\uFFFD");
	});

	it("is nothing for an empty conversation", () => expect(buildCloudCarryOver("Empty", [])).toBe(""));
});

describe("Continue in a new conversation", () => {
	const capabilities = new Set<CloudCapability>(["messages", "memory", "web", "images"]);
	const withSse = new Set<CloudCapability>([...capabilities, "sse"]);
	type Call = { method: string; path: string; body?: Record<string, unknown>; key?: string | null };

	/** A server with one conversation, that locks a new one as the real one does: only by Web, MCP, or `dataAccessMode`. */
	const open = async (
		source: Partial<CloudConversationDetail>,
		over: {
			pages?: Record<string, unknown>;
			send?: () => Response | Promise<Response>;
			patch?: (made: CloudConversationDetail) => Response;
			seal?: () => Response | Promise<Response>;
			/** Answers for the detail of `cc_old`, when it is not what the server has. */
			detail?: () => Response | undefined;
			sse?: boolean;
		} = {},
	) => {
		const all = new Map([
			["cc_old", makeConversation({ id: "cc_old", ...source })],
			["cc_b", makeConversation({ id: "cc_b", name: "Beta" })],
		]);
		let push!: (event: string, data: unknown) => void;
		let ctrl!: CloudConversationsController;
		const calls: Call[] = [];
		const fetcher: typeof fetch = async (input, init) => {
			const url = new URL(String(input instanceof Request ? input.url : input), "http://localhost");
			const method = init?.method ?? "GET";
			const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
			if (method !== "GET")
				calls.push({ method, path: url.pathname, ...(body ? { body } : {}), key: new Headers(init?.headers).get("Idempotency-Key") });
			if (url.pathname.endsWith("/cloud/models")) return reply(200, makeController().models);
			const [, id, part] = /\/cloud\/conversations(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(url.pathname) ?? [];
			if (!id) {
				if (method === "GET") return reply(200, { items: [...all.values()], nextCursor: null });
				const tools = body!.tools as CloudConversationDetail["tools"];
				const {
					storageBytes: _bytes,
					storageLimitBytes: _limit,
					...fresh
				} = makeConversation({
					...(body as Partial<CloudConversationDetail>),
					id: "cc_next",
					name: null,
					dataAccessMode: tools.web || tools.mcp ? "external_tools" : "unrestricted",
				});
				all.set("cc_next", fresh);
				return reply(201, fresh);
			}
			if (part === "events") {
				const body = new ReadableStream<Uint8Array>({
					start(stream) {
						push = (event, data) => stream.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
					},
				});
				return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
			}
			if (part === "seal") return over.seal!();
			if (part === "messages") {
				if (method === "POST") return over.send?.() ?? reply(202, { submissionId: "1" });
				if (id !== "cc_old") return reply(200, { items: [], hasMoreBefore: false });
				return reply(200, over.pages?.[url.searchParams.get("beforeEntry") ?? "last"] ?? { items: [], hasMoreBefore: false, ...at(0.9) });
			}
			if (method === "PATCH") {
				const made = { ...all.get(id)!, ...(body as Partial<CloudConversationDetail>) };
				const answer = over.patch?.(made);
				if (answer) return answer;
				all.set(id, made);
			}
			return (method === "GET" && id === "cc_old" && over.detail?.()) || reply(200, all.get(id));
		};
		const drafts = new MessageDrafts("test");
		function App() {
			const [route, setRoute] = useState<string | undefined>("cc_old");
			ctrl = useCloudConversations({
				enabled: true,
				capabilities: over.sse ? withSse : capabilities,
				client: null,
				socketStatus: "open",
				routeConversationId: route,
				onNavigateCloud: setRoute,
			});
			return <CloudConversationCanvas ctrl={ctrl} />;
		}
		render(
			<ApiContext.Provider value={new PikaApi("/", fetcher)}>
				<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
					<MessageDraftsContext.Provider value={drafts}>
						<App />
					</MessageDraftsContext.Provider>
				</QueryClientProvider>
			</ApiContext.Provider>,
		);
		await waitFor(() => expect(shown()).toBe("cc_old"));
		await waitFor(() => expect(field().disabled).toBe(false));
		return { calls, drafts, all, push: (event: string, data: unknown) => act(async () => push(event, data)), ctrl: () => ctrl };
	};
	const type = (text: string) => act(async () => void fireEvent.change(field(), { target: { value: text } }));
	const click = (selector: string) => act(async () => void fireEvent.click(q(selector)!));
	const go = async () => {
		await waitFor(() => expect(button()).not.toBeNull());
		await click("[data-cloud-continue-elsewhere]");
	};

	it("takes the settings, the last summary and the unsent words along, and sends nothing", async () => {
		const { calls, drafts } = await open(
			{ name: "Plan", thinking: "high", language: "German", projectId: "proj_1" },
			{
				pages: {
					last: { items: [user(9, "Go on")], hasMoreBefore: true, ...at(0.84) },
					"9": { items: [summary(8, "We chose B.")], hasMoreBefore: true },
				},
			},
		);
		await waitFor(() => expect(notice()?.textContent).toContain("at 84% of"));
		await type("And now C");
		await go();
		await waitFor(() => expect(shown()).toBe("cc_next"));
		await waitFor(() =>
			expect(field().value).toBe(
				"This continues the conversation “Plan”.\n\nSummary:\nWe chose B.\n\nLatest messages:\n\nUser: Go on\n\nAnd now C",
			),
		);
		expect(calls.map((call) => call.method)).toEqual(["POST"]);
		expect(calls[0]!.body).toMatchObject({
			provider: "magpie",
			model: "claude-sonnet-5-5",
			thinking: "high",
			serviceTier: "standard",
			language: "German",
			projectId: "proj_1",
			tools: { memory: true, web: false, mcp: false },
		});
		expect(drafts.has({ node: "__cloud__", conversation: "cc_old" })).toBe(false);
		expect(notice()).toBeNull();
	});

	it("shows a refused message as full, once, and keeps its words for the new conversation", async () => {
		const { calls } = await open({}, { pages: { last: { items: [user(1, "Hello")] } }, send: () => reply(507, REFUSED) });
		expect(notice()).toBeNull();
		await type("One more");
		await click("[data-cloud-send]");
		await waitFor(() => expect(notice()?.dataset.cloudStorageNotice).toBe("full"));
		expect(notice()?.textContent).toContain(CLOUD_STORAGE_FULL_MESSAGE);
		expect(q("[data-cloud-error-banner]")).toBeNull();
		expect(document.body.textContent).not.toContain("admission cutoff");
		await waitFor(() => expect(field().value).toBe("One more"));
		await go();
		await waitFor(() => expect(shown()).toBe("cc_next"));
		await waitFor(() => expect(field().value).toMatch(/User: Hello\n\nOne more$/));
		expect(calls.filter((call) => call.path.endsWith("/messages"))).toHaveLength(1);
	});

	it.each([
		["private_memory", { memory: true, web: false, mcp: false }],
		["private_memory", { memory: false, web: false, mcp: false }],
		["external_tools", { memory: false, web: false, mcp: false }],
	] as const)("locks the new conversation to %s with tools %o before anything goes in", async (dataAccessMode, tools) => {
		const { calls } = await open({ dataAccessMode, tools: { ...tools, browser: false } });
		await go();
		await waitFor(() => expect(shown()).toBe("cc_next"));
		expect(calls.map((call) => [call.method, call.body?.tools ?? call.body])).toEqual([
			["POST", tools],
			["PATCH", { dataAccessMode }],
		]);
	});

	it("needs no second step where Web locks it, and asks for no tool that was off", async () => {
		const { calls } = await open({ dataAccessMode: "external_tools", tools: { memory: false, web: true, mcp: false } });
		await go();
		await waitFor(() => expect(shown()).toBe("cc_next"));
		expect(calls.map((call) => [call.method, call.body?.tools])).toEqual([["POST", { memory: false, web: true, mcp: false }]]);
	});

	it("carries nothing over when the lock fails, and the next try takes the same conversation", async () => {
		let answers = [
			() => reply(503, { error: "busy", message: "Busy" }),
			(made: CloudConversationDetail) => reply(200, { ...made, dataAccessMode: "unrestricted" }),
		];
		const { calls, drafts } = await open(
			{ dataAccessMode: "private_memory" },
			{
				pages: { last: { items: [user(1, "Private")], ...at(0.9) } },
				patch: (made) => {
					const [next, ...rest] = answers;
					answers = rest;
					return next?.(made) as Response;
				},
			},
		);
		await type("Mine");
		for (const why of ["Busy", "could not keep the privacy lock"]) {
			await go();
			await waitFor(() => expect(q("[data-cloud-error-banner]")?.textContent).toContain(why));
			expect([shown(), field().value, drafts.has({ node: "__cloud__", conversation: "cc_next" })]).toEqual(["cc_old", "Mine", false]);
		}
		await go();
		await waitFor(() => expect(shown()).toBe("cc_next"));
		const keys = calls.filter((call) => call.method === "POST").map((call) => call.key);
		expect([keys.length, new Set(keys).size]).toEqual([3, 1]);
	});

	it("asks the server for the lock that a run took meanwhile, and sets it before the draft goes in", async () => {
		const seen: boolean[] = [];
		const world = await open(
			{ dataAccessMode: "unrestricted" },
			{
				sse: true,
				pages: { last: { items: [user(1, "What do you know of me?")], ...at(0.9) } },
				patch: () => {
					seen.push(world.drafts.has({ node: "__cloud__", conversation: "cc_next" }));
					return undefined as unknown as Response;
				},
			},
		);
		world.all.set("cc_old", { ...world.all.get("cc_old")!, dataAccessMode: "private_memory" });
		const said = { role: "assistant", content: [{ type: "text", text: "Your private fact." }] };
		await world.push("message_end", {
			id: 2,
			role: "assistant",
			message: said,
			entry: { id: 2, type: "message", role: "assistant", message: said },
		});
		await waitFor(() => expect(document.body.textContent).toContain("Your private fact."));
		expect(world.ctrl().activeDetail?.dataAccessMode).toBe("unrestricted");

		await go();
		await waitFor(() => expect(shown()).toBe("cc_next"));
		await waitFor(() => expect(field().value).toContain("Assistant: Your private fact."));
		expect(world.calls.map((call) => [call.method, call.body?.dataAccessMode])).toEqual([
			["POST", undefined],
			["PATCH", "private_memory"],
		]);
		expect([seen, world.all.get("cc_next")!.dataAccessMode]).toEqual([[false], "private_memory"]);
	});

	it.each<[string, () => Response, string]>([
		["cannot be read", () => reply(503, { error: "busy", message: "Busy" }), "Busy"],
		["is not of this conversation", () => reply(200, {}), "did not describe this conversation"],
		[
			"shows a bot's conversation",
			() => reply(200, makeConversation({ id: "cc_old", ownerKind: "bot_persistent", botId: "bot_1" })),
			"A bot's",
		],
		[
			"shows another lock than the known one",
			() => reply(200, makeConversation({ id: "cc_old", dataAccessMode: "external_tools" })),
			"privacy lock of this conversation is not clear",
		],
		[
			"denies the known lock",
			() => reply(200, makeConversation({ id: "cc_old", dataAccessMode: "unrestricted" })),
			"privacy lock of this conversation is not clear",
		],
	])("makes nothing when the detail on the server %s", async (_what, answer, why) => {
		let late = false;
		const { calls, drafts } = await open({ dataAccessMode: "private_memory" }, { sse: true, detail: () => (late ? answer() : undefined) });
		await type("Mine");
		late = true;
		await go();
		await waitFor(() => expect(q("[data-cloud-error-banner]")?.textContent).toContain(why));
		expect([calls, shown(), field().value]).toEqual([[], "cc_old", "Mine"]);
		expect(drafts.has({ node: "__cloud__", conversation: "cc_next" })).toBe(false);
	});

	it("remembers a lock it saw when setting it failed, and stops when the server then denies it", async () => {
		const world = await open(
			{ dataAccessMode: "unrestricted" },
			{
				sse: true,
				pages: { last: { items: [user(1, "What do you know of me?")], ...at(0.9) } },
				patch: () => reply(503, { error: "busy", message: "Busy" }),
			},
		);
		const lock = (dataAccessMode: CloudConversationDetail["dataAccessMode"]) =>
			world.all.set("cc_old", { ...world.all.get("cc_old")!, dataAccessMode });
		const said = { role: "assistant", content: [{ type: "text", text: "Your private fact." }] };
		await world.push("message_end", {
			id: 2,
			role: "assistant",
			message: said,
			entry: { id: 2, type: "message", role: "assistant", message: said },
		});
		await waitFor(() => expect(document.body.textContent).toContain("Your private fact."));
		expect(world.ctrl().activeDetail?.dataAccessMode).toBe("unrestricted");
		await type("Mine");

		lock("private_memory");
		await go();
		await waitFor(() => expect(q("[data-cloud-error-banner]")?.textContent).toContain("Busy"));
		expect(world.calls.map((call) => call.method)).toEqual(["POST", "PATCH"]);
		expect(world.ctrl().activeDetail?.dataAccessMode).toBe("private_memory");

		// Also when a refresh of the open conversation took the wrong answer in before.
		lock("unrestricted");
		await world.push("agent_end", {});
		await waitFor(() => expect(world.ctrl().activeDetail?.dataAccessMode).toBe("unrestricted"));
		await go();
		await waitFor(() => expect(q("[data-cloud-error-banner]")?.textContent).toContain("privacy lock of this conversation is not clear"));
		expect(world.calls.map((call) => call.method)).toEqual(["POST", "PATCH"]);
		expect([shown(), field().value, world.drafts.has({ node: "__cloud__", conversation: "cc_next" })]).toEqual(["cc_old", "Mine", false]);
	});

	describe("a failure that comes after another conversation was opened", () => {
		const later = () => {
			let answer!: (response: Response) => void;
			const response = new Promise<Response>((resolve) => (answer = resolve));
			return { response: () => response, answer: (value: Response) => act(async () => answer(value)) };
		};
		const quiet = { pages: { last: { items: [] } } };
		const show = async (ctrl: () => CloudConversationsController, id: string) => {
			await act(async () => ctrl().selectConversation(id));
			await waitFor(() => expect([shown(), ctrl().activeDetail?.id, ctrl().loadingDetail]).toEqual([id, id, false]));
		};
		const clean = (ctrl: () => CloudConversationsController) => {
			expect([notice(), q("[data-cloud-error-banner]")]).toEqual([null, null]);
			expect([ctrl().actionError, ctrl().actionErrorCode, ctrl().storageFull]).toEqual([null, undefined, false]);
		};

		it.each(["seal", "send"] as const)("of %s with 507 marks only its own conversation as full", async (what) => {
			const slow = later();
			const { ctrl } = await open({}, { ...quiet, seal: slow.response, send: slow.response });
			let failed: Promise<unknown>;
			await act(async () => {
				failed = (what === "seal" ? ctrl().sealConversation("cc_old") : ctrl().sendMessage({ message: "Hi" })).catch(
					(cause: unknown) => cause,
				);
			});
			await show(ctrl, "cc_b");
			await slow.answer(reply(507, { error: "storage_full", message: "Durable Object SQLite storage is full" }));
			expect(await failed!).toMatchObject({ status: 507 });
			clean(ctrl);

			await show(ctrl, "cc_old");
			expect(notice()?.dataset.cloudStorageNotice).toBe("full");
			await show(ctrl, "cc_b");
			clean(ctrl);
		});

		it("with another error is not said there either", async () => {
			const slow = later();
			const { ctrl } = await open({}, { ...quiet, seal: slow.response });
			let failed: Promise<unknown>;
			await act(
				async () =>
					void (failed = ctrl()
						.sealConversation("cc_old")
						.catch((cause: unknown) => cause)),
			);
			await show(ctrl, "cc_b");
			await slow.answer(reply(409, { error: "conversation_busy", message: "Still running" }));
			await failed!;
			clean(ctrl);
		});

		it("of a sidebar row is said where it was asked for, by name, and not as the open one's", async () => {
			const { ctrl } = await open({ name: "Alpha" }, { ...quiet, patch: () => reply(507, { error: "storage_full", message: "full" }) });
			await waitFor(() => expect(ctrl().conversations).toHaveLength(2));
			await show(ctrl, "cc_b");
			await act(
				async () =>
					void (await ctrl()
						.patchConversation("cc_old", { pinned: true }, { allowNonSelected: true })
						.catch(() => {})),
			);
			expect(q("[data-cloud-error-banner]")?.textContent).toContain(`Alpha: ${CLOUD_STORAGE_FULL_MESSAGE}`);
			expect([notice(), ctrl().storageFull, ctrl().actionErrorCode]).toEqual([null, false, undefined]);
		});
	});
});
