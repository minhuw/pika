import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { JsonObject } from "@earendil-works/pi-durable";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveDoName, signCloudConvHeaders } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { DOCUMENT_TOOL_NAMES, PICTURE_CONTEXT_BYTES, signDocumentsRequest } from "../src/documents.ts";
import { DOCUMENT_GUIDELINES, DOCUMENT_TOOLS, PICTURE_LIMITS } from "../../../packages/agent-modules/shared/document-tools.ts";
import { ServiceBindingBudget } from "../src/limits.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import { type CloudToolHost, computeEnabledCloudToolNames, createPikaCloudExtension } from "../src/tools.ts";
import { type CloudDataAccessMode, type CloudModelDescriptor, type Env, MAX_ACTIVE_CONTEXT_BYTES, MAX_TOOL_OUTPUT_BYTES, MAX_USER_WIRE_BYTES } from "../src/types.ts";

const typedEnv = env as unknown as Env;
const SECRET = "test-secret-of-this-suite";
const SUMMARY = { id: "doc_x", type: "text", title: "Plan", createdAt: 0, updatedAt: 0, openThreads: 0 };
/** Characters of base64 of the largest picture. */
const FULL_PICTURE = Math.ceil(PICTURE_LIMITS.bytes / 3) * 4;
const EDIT = { documentId: "doc_x", ops: [{ op: "replace", address: "a1", expected: "Hello", content: "Hi" }] };

interface Seen {
	method: string;
	url: URL;
	headers: Headers;
	body: any;
	mode: CloudDataAccessMode;
}

/** A documents Worker that records what arrives, and in which mode the conversation was then. */
function documentsService(answer: (seen: Seen) => Response | Promise<Response>, mode: () => CloudDataAccessMode) {
	const requests: Seen[] = [];
	const service = {
		async fetch(input: string, init: RequestInit) {
			const body = init.body ? JSON.parse(String(init.body)) : undefined;
			const seen = { method: init.method!, url: new URL(input), headers: new Headers(init.headers), body, mode: mode() };
			requests.push(seen);
			return answer(seen);
		},
	} as unknown as Fetcher;
	return { requests, service };
}

async function expectSigned(seen: Seen, uid: string, scope: string): Promise<void> {
	const header = seen.headers.get("X-Pika-Docs-Auth")!;
	expect(seen.headers.get("X-Pika-Docs-Scope")).toBe(scope);
	const timestampMs = Number(header.split(".")[1]);
	expect(header).toBe(await signDocumentsRequest(SECRET, { uid, scope, method: seen.method, target: seen.url.pathname + seen.url.search, timestampMs }));
}

function setup(options: { mode?: CloudDataAccessMode; answer?: (seen: Seen) => Response; env?: Partial<Env>; budget?: number; latch?: CloudDataAccessMode; contextBytes?: () => number } = {}) {
	let mode = options.mode ?? "unrestricted";
	const yields: number[] = [];
	const { requests, service } = documentsService(options.answer ?? (() => Response.json({ change: { summary: "Replaced a paragraph" }, output: "" })), () => mode);
	const host: CloudToolHost = {
		env: { ...typedEnv, PIKA_DOCS: service, PIKA_DOCS_SECRET: SECRET, ...options.env },
		uid: "übung",
		conversationId: "cc_docs_unit_1",
		now: () => 1_700_000_000_000,
		getDataAccessMode: () => mode,
		setDataAccessMode: async (next) => {
			mode = options.latch ?? next;
		},
		getToolsConfig: () => ({ memory: false, web: false, mcp: false, browser: false }),
		getPinnedLanguage: () => null,
		getServiceBindingBudget: () => new ServiceBindingBudget(options.budget),
		resolveMagpieCloud: async () => null,
		resolveRemoteMcpServers: async () => [],
		getProjectedContextBytes: async () => options.contextBytes?.() ?? 0,
		onBudgetYield: async (wakeAt) => {
			yields.push(wakeAt);
		},
	};
	const tools = (createPikaCloudExtension(host).tools ?? []) as any[];
	const api = { taskId: 41, conversationId: 1, checkpoint: undefined, snapshot: async () => ({ run: { taskId: 40, inputs: [], turns: 1, first: 7 } }) };
	return {
		requests,
		yields,
		mode: () => mode,
		tools: tools.filter((tool) => tool.name.startsWith("document_")),
		names: tools.map((tool) => tool.name as string).filter((name) => name.startsWith("document_")),
		run: (name: string, args: unknown): Promise<any> => tools.find((tool) => tool.name === name).execute(args, api, BACKGROUND_CONTEXT),
	};
}
const ARGS: Record<string, unknown> = {
	document_list: {},
	document_create: { type: "text", title: "Plan" },
	document_read: { documentId: "doc_x" },
	document_links: { documentId: "doc_x" },
	document_picture: { documentId: "doc_x" },
	document_script: { documentId: "doc_x", script: "return doc.slides.length" },
	document_edit: EDIT,
	document_output: { documentId: "doc_x" },
	document_comments: { documentId: "doc_x" },
	document_reply: { documentId: "doc_x", threadId: "t_1", text: "Done" },
};

describe("document tools", () => {
	it("signs like the documents Worker verifies", async () => {
		expect(
			await signDocumentsRequest(SECRET, {
				uid: "übung",
				scope: "node:node_1",
				method: "post",
				target: "/u/%C3%BCbung/documents/doc_x/edit?a=1",
				timestampMs: 1_700_000_000_000,
			}),
		).toBe("v1.1700000000000.210b91b95bffe6dfb2174baa52bdf4d16fe97116019efaf66116c2ceda36fcbf");
	});

	it("exist only with the binding and the secret, and never beside outside tools", () => {
		const all = { memory: true, web: true, mcp: true, browser: false };
		const documentTools = (mode: CloudDataAccessMode, available: boolean) => computeEnabledCloudToolNames(all, mode, available).filter((name) => name.startsWith("document_"));
		expect(documentTools("unrestricted", true)).toEqual([...DOCUMENT_TOOL_NAMES]);
		expect(documentTools("private_memory", true)).toEqual([...DOCUMENT_TOOL_NAMES]);
		expect(documentTools("external_tools", true)).toEqual([]);
		expect(documentTools("unrestricted", false)).toEqual([]);

		expect(setup().names).toEqual([...DOCUMENT_TOOL_NAMES]);
		expect(setup({ env: { PIKA_DOCS: undefined } }).names).toEqual([]);
		expect(setup({ env: { PIKA_DOCS_SECRET: undefined } }).names).toEqual([]);
		expect(setup({ env: { PIKA_DOCS_SECRET: "  " } }).names).toEqual([]);
	});

	// The same check for coding agents is in packages/agent-modules/pika/tests/documents.test.ts.
	it("show a model the shared text and arguments", () => {
		const { tools } = setup();
		expect(tools.map(({ name, parameters }) => ({ name, parameters }))).toEqual(DOCUMENT_TOOLS.map(({ name, parameters }) => ({ name, parameters })));
		for (const [i, { name, description }] of DOCUMENT_TOOLS.entries()) {
			// Here the guidelines have no place of their own.
			expect(tools[i].description).toBe(name === "document_read" ? `${description}\n\n${DOCUMENT_GUIDELINES.join("\n")}` : description);
		}
	});

	it.each(Object.entries(ARGS))("%s refuses after outside tools and makes no request", async (name, args) => {
		const t = setup({ mode: "external_tools" });
		const result = await t.run(name, args);
		expect(result.isError).toBe(true);
		expect(result.output[0].text).toContain("already used outside tools");
		expect(t.requests).toEqual([]);
		expect(t.mode()).toBe("external_tools");
	});

	it("refuses when outside tools won the race for the latch", async () => {
		const t = setup({ latch: "external_tools" });
		expect(await t.run("document_edit", EDIT)).toMatchObject({ isError: true });
		expect(t.requests).toEqual([]);
	});

	it("sends a signed edit after the conversation became private", async () => {
		const t = setup();
		const result = await t.run("document_edit", EDIT);
		expect(result).toEqual({ output: [{ type: "text", text: "Applied: Replaced a paragraph" }] });
		expect(t.requests).toHaveLength(1);
		const [seen] = t.requests;
		expect(seen!.mode).toBe("private_memory");
		expect(seen!.method).toBe("POST");
		expect(seen!.url.pathname).toBe("/u/%C3%BCbung/documents/doc_x/edit");
		expect(seen!.body).toEqual({ ops: EDIT.ops, requestId: "41", turnId: "run-7", agent: { name: "Cloud Conversation" } });
		await expectSigned(seen!, "übung", "conversation:cc_docs_unit_1");
	});

	it("signs the query of a list", async () => {
		const t = setup({ answer: () => Response.json({ items: [] }) });
		expect((await t.run("document_list", { query: "a b&ü" })).output[0].text).toBe("No documents found.");
		expect(t.requests[0]!.url.searchParams.get("query")).toBe("a b&ü");
		expect(t.requests[0]!.body).toBeUndefined();
		await expectSigned(t.requests[0]!, "übung", "conversation:cc_docs_unit_1");
	});

	it("puts the picture behind the text, and asks for it with GET", async () => {
		const picture = { mimeType: "image/png", data: "iVBORw0KGgo=", width: 640, height: 360, label: "Slide 1", notes: [] };
		const t = setup({ answer: () => Response.json({ picture }) });
		expect(await t.run("document_picture", { documentId: "doc_x", width: 640 })).toEqual({
			output: [
				{ type: "text", text: "Slide 1, 640×360 pixels" },
				{ type: "image", mimeType: "image/png", data: picture.data },
			],
		});
		expect(t.requests[0]).toMatchObject({ method: "GET", body: undefined });
		expect(t.requests[0]!.url.pathname + t.requests[0]!.url.search).toBe("/u/%C3%BCbung/documents/doc_x/picture?width=640");
		await expectSigned(t.requests[0]!, "übung", "conversation:cc_docs_unit_1");
		const old = setup({ answer: () => Response.json({ error: "not_found", message: "Unknown route" }, { status: 404 }) });
		expect(await old.run("document_picture", { documentId: "doc_x" })).toMatchObject({ isError: true, output: [{ text: expect.stringContaining("too old to draw pictures") }] });
	});

	it("sends the last successful observation with a script and returns its pictures", async () => {
		const picture = { mimeType: "image/png", data: "iVBORw0KGgo=", width: 640, height: 360, label: "Slide 1", notes: [] };
		let calls = 0;
		const t = setup({
			answer: ({ url }) => {
				if (url.pathname.endsWith("/read")) return Response.json({ summary: { ...SUMMARY, type: "slides" }, seen: 3, content: "Draft", help: "Use doc" });
				if (++calls === 1) return Response.json({ error: "conflict", message: "The title changed", seen: 4 }, { status: 409 });
				return Response.json({ status: "applied", changeId: "script_5", seen: 5, result: { value: "Final" }, pictures: [picture] });
			},
		});
		await t.run("document_read", ARGS.document_read);
		const args = { documentId: "doc_x", script: "show(doc.slide(1))", seen: 99 };
		expect(await t.run("document_script", args)).toMatchObject({ isError: true });
		expect(await t.run("document_script", args)).toMatchObject({
			output: [{ type: "text", text: expect.stringContaining("Final") }, { type: "image", mimeType: picture.mimeType, data: picture.data }],
		});
		await t.run("document_script", args);
		expect(t.requests.slice(1).map((r) => r.body.seen)).toEqual([3, 3, 5]);
		await expectSigned(t.requests[2]!, "übung", "conversation:cc_docs_unit_1");
	});

	describe("leave out a picture that the conversation has no room for", () => {
		const picture = (label: string, size: number) => ({ mimeType: "image/png", data: "A".repeat(size), width: 1280, height: 720, label, notes: [] });
		const sentence = (labels: string) =>
			`Not shown because this conversation has too little room left: ${labels}; use document_picture with a smaller width, and if that does not fit either, go on without the picture.`;
		const shown = (result: any) => result.output.slice(1).map((part: any) => part.data.length);

		it("and keep the others of the same result, with one sentence for all", async () => {
			const pictures = [picture("Slide 1", 300_000), picture("Slide 2", 400_000), picture("Slide 3", 90_000), picture("Slide 4", 300_000)];
			const t = setup({ contextBytes: () => PICTURE_CONTEXT_BYTES - 400_000, answer: () => Response.json({ status: "applied", changeId: "script_5", result: { value: 1 }, pictures }) });
			const result = await t.run("document_script", ARGS.document_script);
			expect(shown(result)).toEqual([300_000, 90_000]);
			expect(result.output[0].text.endsWith(`\n${sentence("Slide 2, Slide 4")}`)).toBe(true);
			expect(result.output[0].text.match(/Not shown because/g)).toHaveLength(1);
		});

		it("and still report the change of a script as applied, also when text fills the conversation", async () => {
			const answer = () => Response.json({ status: "applied", changeId: "script_5", result: "x".repeat(MAX_TOOL_OUTPUT_BYTES), pictures: [picture("Slide 1", 1_000)] });
			const result = await setup({ contextBytes: () => MAX_ACTIVE_CONTEXT_BYTES - 1_000, answer }).run("document_script", ARGS.document_script);
			expect(result.isError).toBeUndefined();
			expect(result.output).toHaveLength(1);
			expect(result.output[0].text).toMatch(/^applied\nscript_5\n/);
			expect(result.output[0].text.endsWith(sentence("Slide 1"))).toBe(true);
			expect(new TextEncoder().encode(JSON.stringify(result.output)).length).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
		});

		it("exactly from the limit on, counting the text of the same result", async () => {
			const answer = () => Response.json({ picture: picture("Slide 1", 1_000) });
			const whole = await setup({ answer }).run("document_picture", ARGS.document_picture);
			const size = new TextEncoder().encode(JSON.stringify(whole.output)).length;
			let contextBytes = PICTURE_CONTEXT_BYTES - size;
			const t = setup({ contextBytes: () => contextBytes, answer });
			expect(await t.run("document_picture", ARGS.document_picture)).toEqual(whole);
			contextBytes++;
			expect((await t.run("document_picture", ARGS.document_picture)).output).toEqual([{ type: "text", text: `Slide 1, 1280×720 pixels\n${sentence("Slide 1")}` }]);
		});

		it("with room for the largest message and the largest tool result behind every picture", () => {
			expect(PICTURE_CONTEXT_BYTES + MAX_USER_WIRE_BYTES + MAX_TOOL_OUTPUT_BYTES).toBe(MAX_ACTIVE_CONTEXT_BYTES);
			expect(FULL_PICTURE + 1_000).toBeLessThan(PICTURE_CONTEXT_BYTES);
		});
	});

	it("shows the current content after a conflict", async () => {
		const body = { error: "conflict", message: "The content is different now", details: { conflicts: [{ address: "a1", expected: "Hello", current: "Good morning" }] } };
		const result = await setup({ answer: () => Response.json(body, { status: 409 }) }).run("document_edit", EDIT);
		expect(result).toEqual({
			isError: true,
			output: [{ type: "text", text: 'Conflict, nothing was changed: The content is different now.\nNow at a1: "Good morning"' }],
		});
	});

	it("says that a change may have happened when its answer was lost", async () => {
		const lost = setup({
			answer: () => {
				throw new Error("Network connection lost");
			},
		});
		const failing = setup({ answer: () => new Response("oops", { status: 500 }) });
		for (const t of [lost, failing]) {
			const result = await t.run("document_edit", EDIT);
			expect(result.isError).toBe(true);
			expect(result.output[0].text).toContain("read the document before you repeat it");
		}
	});

	it("parks when the request budget is used up", async () => {
		const t = setup({ budget: 0 });
		expect(await t.run("document_edit", EDIT)).toMatchObject({ kind: "sleep", until: 1_700_000_001_000, checkpoint: { budgetYields: 1 } });
		expect(t.yields).toEqual([1_700_000_001_000]);
		expect(t.requests).toEqual([]);
	});
});

const MODEL_META: CloudModelDescriptor = {
	id: "gpt-docs",
	name: "GPT Docs",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
};

const toolCall = (id: string, name: string, args: JsonObject) => ({ type: "toolCall" as const, id, name, arguments: args });

function assistant(model: Model<Api>, content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason,
		timestamp: Date.now(),
	};
}

async function signedFetch(uid: string, convId: string, method: string, path: string, body?: unknown, scopeExtra?: string): Promise<Response> {
	const headers = await signCloudConvHeaders(typedEnv, { dir: "e2c", uid, convId, method, relPath: path, scopeExtra });
	return SELF.fetch(`https://pika-conv.internal/u/${uid}/conversations/${convId}${path}`, {
		method,
		headers: { ...headers, "content-type": "application/json" },
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
}

describe("document tools in a conversation", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
	});
	afterEach(() => setTestProviderStreamFactory(null));

	/** A new conversation whose documents come from `service`. */
	async function start(uid: string, convId: string, service: Fetcher, modelMeta = MODEL_META): Promise<DurableObjectStub> {
		const tools = { memory: false, web: false, mcp: false, browser: false };
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				configResponse: {
					status: 200,
					body: {
						conversationId: convId,
						lifecycleState: "active",
						initNonce: "nonce-docs",
						configRevision: 1,
						archiveEpoch: 1,
						sessionId: `sess-${convId}`,
						dataAccessMode: "unrestricted",
						provider: "magpie",
						model: modelMeta.id,
						tools,
						modelMeta,
						magpieCloud: { baseUrl: "https://magpie.example.com/v1", apiKey: "k" },
					},
				},
			}),
		});
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, (instance: ConversationDO) => {
			const target = instance as unknown as { env: Env };
			target.env = { ...target.env, PIKA_DOCS: service, PIKA_DOCS_SECRET: SECRET };
		});
		const init = { uid, conversationId: convId, initNonce: "nonce-docs", sessionId: `sess-${convId}`, tools, modelMeta };
		expect((await signedFetch(uid, convId, "POST", "/__internal/init", init, "nonce-docs")).status).toBe(200);
		return stub;
	}

	it("edits a document, with one turn id for all edits of a run", async () => {
		const uid = "alice";
		const convId = "cc_docs_e2e_001";
		const { requests, service } = documentsService(
			(seen) => Response.json(seen.url.pathname.endsWith("/read") ? { summary: SUMMARY, content: "[a1] Hello", help: "replace" } : { change: { summary: "Replaced" }, output: "" }),
			() => "unrestricted",
		);
		await start(uid, convId, service);

		const script: AssistantMessage["content"][] = [
			[toolCall("c1", "document_read", { documentId: "doc_x" }), toolCall("c2", "document_edit", EDIT)],
			[toolCall("c3", "document_edit", EDIT)],
			[{ type: "text", text: "First run done" }],
			[toolCall("c4", "document_edit", EDIT)],
			[{ type: "text", text: "Second run done" }],
		];
		let step = 0;
		setTestProviderStreamFactory((model) => {
			const stream = createAssistantMessageEventStream();
			const content = script[step++]!;
			const reason = content[0]!.type === "toolCall" ? "toolUse" : "stop";
			queueMicrotask(() => {
				const message = assistant(model, content, reason);
				stream.push({ type: "done", reason, message });
				stream.end(message);
			});
			return stream;
		});

		const send = async (requestId: string, steps: number) => {
			expect((await signedFetch(uid, convId, "POST", "/messages", { requestId, text: "edit it" })).status).toBe(202);
			await expect
				.poll(async () => step === steps && ((await (await signedFetch(uid, convId, "GET", "/status")).json()) as { status: string }).status, { timeout: 8_000 })
				.toBe("idle");
		};
		await send("docs-1", 3);
		await send("docs-2", 5);

		const edits = requests.filter((seen) => seen.url.pathname.endsWith("/edit")).map((seen) => seen.body);
		expect(requests).toHaveLength(4);
		expect(edits).toHaveLength(3);
		expect(edits[0].turnId).toMatch(/^run-\d+$/);
		expect(edits[1].turnId).toBe(edits[0].turnId);
		expect(edits[2].turnId).not.toBe(edits[0].turnId);
		expect(new Set(edits.map((edit) => edit.requestId)).size).toBe(3);
		for (const seen of requests) await expectSigned(seen, uid, `conversation:${convId}`);

		const status = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as { dataAccessMode: string };
		expect(status.dataAccessMode).toBe("private_memory");
	});

	it("stores the largest picture in one row, shows it to the model, and archives it whole", async () => {
		const uid = "alice";
		const convId = "cc_docs_e2e_002";
		const data = "A".repeat(Math.ceil(PICTURE_LIMITS.bytes / 3) * 4);
		const { service } = documentsService(() => Response.json({ picture: { mimeType: "image/png", data, width: 2048, height: 1152, label: "Slide 1", notes: [] } }), () => "unrestricted");
		const stub = await start(uid, convId, service, { ...MODEL_META, input: ["text", "image"] });

		const shown: unknown[] = [];
		setTestProviderStreamFactory((model, context) => {
			const result = context.messages.find((message) => message.role === "toolResult");
			if (result?.role === "toolResult") shown.push(...result.content.map((part) => (part.type === "image" ? part.data.length : part.type)));
			const [content, reason] = result ? [[{ type: "text" as const, text: "Seen" }], "stop" as const] : [[toolCall("c1", "document_picture", { documentId: "doc_x" })], "toolUse" as const];
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const message = assistant(model, content, reason);
				stream.push({ type: "done", reason, message });
				stream.end(message);
			});
			return stream;
		});
		expect((await signedFetch(uid, convId, "POST", "/messages", { requestId: "look-1", text: "look at it" })).status).toBe(202);
		const status = async () => (await (await signedFetch(uid, convId, "GET", "/status")).json()) as { status: string; archiveState: string };
		await expect.poll(async () => shown.length > 0 && (await status()), { timeout: 8_000 }).toMatchObject({ status: "idle", archiveState: "ok" });
		expect(shown).toEqual(["text", data.length]);

		// workerd on a computer does not enforce the limit of 2 MB for a row; Cloudflare does.
		const row = await runInDurableObject(stub, (_o, state) => state.storage.sql.exec<{ size: number }>("SELECT max(length(record)) AS size FROM pi_entries").one().size);
		expect(row).toBeGreaterThan(data.length);
		expect(row).toBeLessThan(1_500_000);
		const { requests } = (await (await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests")).json()) as { requests: { url: string; body: string }[] };
		expect(requests.filter(({ url, body }) => url.includes("/stage-line") && body.includes('"type":"image"') && body.includes(data))).toHaveLength(1);
	});

	describe("with more pictures than fit", () => {
		const LOOKING: CloudModelDescriptor = { ...MODEL_META, input: ["text", "image"], contextWindow: 2_000_000 };
		const look = (id: string, page = 1) => toolCall(id, "document_picture", { documentId: "doc_x", address: `s${page}` });
		const done: AssistantMessage["content"] = [{ type: "text", text: "Done" }];
		const answerWith = (size: number) => (seen: Seen) =>
			Response.json({ picture: { mimeType: "image/png", data: "A".repeat(size), width: 2048, height: 1152, label: `Slide ${seen.url.searchParams.get("address")?.slice(1)}`, notes: [] } });

		/** The model follows `script`; `results` has, for the last request, what each tool result showed. */
		function follow(script: AssistantMessage["content"][]) {
			const state = { step: 0, results: [] as { images: number[]; text: string; isError: boolean }[] };
			setTestProviderStreamFactory((model, context, options) => {
				const summary = options?.cacheRetention === "none";
				if (!summary) {
					state.results = context.messages.flatMap((message) =>
						message.role === "toolResult"
							? [{
									images: message.content.flatMap((part) => (part.type === "image" ? [part.data.length] : [])),
									text: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
									isError: message.isError,
								}]
							: [],
					);
				}
				const content = summary ? [{ type: "text" as const, text: "They looked at slides." }] : script[state.step++]!;
				const reason = content[0]!.type === "toolCall" ? "toolUse" : "stop";
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const message = assistant(model, content, reason);
					stream.push({ type: "done", reason, message });
					stream.end(message);
				});
				return stream;
			});
			return state;
		}
		const send = async (convId: string, requestId: string, text = "look at them") => (await signedFetch("alice", convId, "POST", "/messages", { requestId, text })).status;
		const status = async (convId: string) => (await (await signedFetch("alice", convId, "GET", "/status")).json()) as { status: string; lastError: string | null; activeContextBytes: number };
		const ended = (convId: string, state: { step: number }, steps: number) =>
			expect.poll(async () => ({ step: state.step, ...(await status(convId)) }), { timeout: 20_000 }).toMatchObject({ step: steps, status: "idle", lastError: null });
		const pages = Array.from({ length: 10 }, (_, i) => i + 1);

		it.each([
			["one after the other", "cc_docs_many_1", pages.map((page) => [look(`c${page}`, page)])],
			["in one message", "cc_docs_many_2", [pages.map((page) => look(`c${page}`, page))]],
		])("ends the run after ten full pictures %s, and takes the largest next message", async (_name, convId, calls) => {
			const { service } = documentsService(answerWith(FULL_PICTURE), () => "unrestricted");
			await start("alice", convId, service, LOOKING);
			const state = follow([...calls, done, done]);
			expect(await send(convId, "many-1")).toBe(202);
			await ended(convId, state, calls.length + 1);
			expect(state.results.map(({ images }) => images)).toEqual([[FULL_PICTURE], ...Array(9).fill([])]);
			for (const [i, { text, isError }] of state.results.entries()) {
				expect(isError).toBe(false);
				expect(text.includes(`Not shown because this conversation has too little room left: Slide ${i + 1};`)).toBe(i > 0);
			}
			expect(await send(convId, "many-2", "x".repeat(MAX_USER_WIRE_BYTES - 2_000))).toBe(202);
			await ended(convId, state, calls.length + 2);
		});

		it("counts pictures of earlier runs, and shows pictures again after a compaction", async () => {
			const convId = "cc_docs_many_3";
			const { service } = documentsService(answerWith(FULL_PICTURE), () => "unrestricted");
			await start("alice", convId, service, LOOKING);
			const state = follow([[look("c1", 1)], done, [look("c2", 2)], done, [look("c3", 3)], done]);
			expect(await send(convId, "again-1")).toBe(202);
			await ended(convId, state, 2);
			expect(await send(convId, "again-2")).toBe(202);
			await ended(convId, state, 4);
			expect(state.results.map(({ images }) => images.length)).toEqual([1, 0]);
			expect((await signedFetch("alice", convId, "POST", "/commands", { type: "compact" })).status).toBe(202);
			await expect.poll(async () => (await status(convId)).activeContextBytes, { timeout: 8_000 }).toBeLessThan(FULL_PICTURE);
			expect(await send(convId, "again-3")).toBe(202);
			await ended(convId, state, 6);
			expect(state.results.at(-1)!.images).toEqual([FULL_PICTURE]);
		});

		it("counts a message that waits for the run", async () => {
			const convId = "cc_docs_many_4";
			const size = 700_000;
			const { service } = documentsService(async (seen) => {
				if (seen.url.searchParams.get("address") === "s3") expect(await send(convId, "waits", "y".repeat(400_000))).toBe(202);
				return answerWith(size)(seen);
			}, () => "unrestricted");
			await start("alice", convId, service, LOOKING);
			const state = follow([[look("c1", 1)], [look("c2", 2)], [look("c3", 3)], done, done]);
			expect(await send(convId, "first")).toBe(202);
			await expect.poll(async () => state.results.length, { timeout: 8_000 }).toBe(3);
			expect(state.results.map(({ images }) => images.length)).toEqual([1, 1, 0]);
			await expect.poll(async () => await status(convId), { timeout: 8_000 }).toMatchObject({ status: "idle", lastError: null });
		});

		it("decides again when a restart repeats the tool", async () => {
			const convId = "cc_docs_many_5";
			let repeated = 0;
			const { service } = documentsService((seen) => {
				// The first request for the second slide never gets an answer.
				if (seen.url.searchParams.get("address") === "s2" && ++repeated === 1) return new Promise<Response>(() => {});
				return answerWith(FULL_PICTURE)(seen);
			}, () => "unrestricted");
			const stub = await start("alice", convId, service, LOOKING);
			const state = follow([[look("c1", 1)], [look("c2", 2)], done, done]);
			expect(await send(convId, "restart-1")).toBe(202);
			await expect.poll(() => repeated, { timeout: 8_000 }).toBe(1);
			await runInDurableObject(stub, (instance: ConversationDO) => instance._configureForTest({ resetOpenHandlesForTest: true }));
			await runDurableObjectAlarm(stub);
			await ended(convId, state, 3);
			expect(repeated).toBe(2);
			expect(state.results.map(({ images, isError }) => [images.length, isError])).toEqual([[1, false], [0, false]]);
			expect(state.results[1]!.text).toContain("too little room left: Slide 2;");
			expect(await send(convId, "restart-2")).toBe(202);
			await ended(convId, state, 4);
		});
	});
});

it("attaches the last observation and requested pictures to a script call", async () => {
	const picture = { mimeType: "image/png", data: "iVBORw0KGgo=", width: 640, height: 360, label: "Slide 1", notes: [] };
	const t = setup({ answer: ({ url }) => url.pathname.endsWith("/read")
		? Response.json({ content: "Title", summary: { id: "doc_x", title: "Pilot", type: "slides", updatedAt: 1 }, seen: 3 })
		: Response.json({ status: "applied", result: { value: 1 }, pictures: [picture], seen: 4 }) });
	await t.run("document_read", { documentId: "doc_x" });
	const result = await t.run("document_script", { documentId: "doc_x", script: "show(doc.slide(1))" });
	expect(t.requests.at(-1)?.body).toMatchObject({ seen: 3, turnId: "run-7", script: "show(doc.slide(1))" });
	expect(result.output[1]).toEqual({ type: "image", data: picture.data, mimeType: "image/png" });
});
it("forwards the proposal requested by Ask, including the id on the updated edit", async () => {
	const proposal = "proposal_1";
	const t = setup({
		answer: ({ url }) =>
			Response.json(
				url.pathname.endsWith("/read")
					? { summary: SUMMARY, content: "Suggested wording" }
					: { proposed: true, change: { summary: "Proposed, not applied: Wording" } },
			),
	});
	expect((await t.run("document_read", { documentId: "doc_x", proposal })).output[0].text).toContain("Suggested wording");
	expect((await t.run("document_edit", { ...EDIT, proposal })).output[0].text).toBe("Proposed, not applied: Wording");
	expect(t.requests.map((r) => r.body.proposal)).toEqual([proposal, proposal]);
});
