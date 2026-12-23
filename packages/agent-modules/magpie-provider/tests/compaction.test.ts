import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../catalog-pricing.ts", async (o) => ({ ...(await o<object>()), loadModelsDevPricing: async () => undefined }));

import {
	type AgentSession,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import spokesman, { HIDDEN_ORIGINAL_MARKER } from "../../spokesman/index.ts";
import { COMPACTION_CONFIG_FILE, loadMagpieCompactionConfig, registerMagpieCompaction } from "../compaction.ts";
import magpie, { parseModels } from "../index.ts";
import * as fx from "./helpers/fixtures.ts";
import { piInput } from "./helpers/replay.ts";

const temp = fx.useTempAgentDir("pi-magpie-compaction-");
const project = () => join(temp.dir, "project");
beforeEach(() => mkdirSync(join(project(), ".pi"), { recursive: true }));
const saveConfig = (value: unknown, dir = temp.dir) => writeFileSync(join(dir, COMPACTION_CONFIG_FILE), JSON.stringify(value));
const load = (trusted = false, cat?: any) => loadMagpieCompactionConfig(project(), trusted, cat);
const parse = (data: unknown[]) => parseModels({ data }, "http://127.0.0.1:3425");
const [model] = parse([{ id: "codex/gpt-6.1-sol", native_endpoints: ["/v1/responses"] }]);
const mockCompact = (encrypted_content = "sealed") => fx.stubJson({ output: [{ type: "compaction", encrypted_content }] });

it("loads defaults, trusted overrides, automatic/explicit allowlists, optouts, and rejects invalid configs", () => {
	writeFileSync(join(temp.dir, "cliproxyapi-native-compaction.json"), JSON.stringify({ enabled: true, models: [model.id] }));
	expect(load()).toEqual({ enabled: true, models: [], fallbackToBuiltin: true });
	saveConfig({ enabled: true, models: [model.id, model.id] });
	saveConfig({ models: ["openai/another-model"], fallbackToBuiltin: false }, join(project(), ".pi"));
	expect(load(false)).toMatchObject({ enabled: true, models: [model.id], fallbackToBuiltin: true });
	expect(load(true)).toMatchObject({ enabled: true, models: ["openai/another-model"], fallbackToBuiltin: false });
	saveConfig({});
	const ids = [model.id, "gpt-6.1-sol", "relay/gpt-future", "another/nested/o99", "o3-mini", "custom/chatgpt-future", "group/gpt-6-astra"];
	const ex1 = "group/fast|deepseek/chat|anthropic/claude|alias/gpt|openai/|codex/|openai/*|codex/?|openai/[model]".split("|");
	const ex2 = "openai/has space|codex/line\n|codex/future-model|openai/claude-opus-4-6|gpt-|chatgpt-|other/oops".split("|");
	const ex3 = "gpt4|/gpt-6-astra|relay//gpt-6-astra|relay/gpt-6-astra*|gpt-6\u0000-astra".split("|");
	const catIds = [...ids, model.id, ...ex1, ...ex2, ...ex3].map((id) => ({ ...model, id }));
	const cat = [...catIds, { ...model, provider: "other" }, { ...model, api: "openai-completions" }];
	expect(load(false, cat)).toMatchObject({ enabled: true, models: ids, fallbackToBuiltin: true });
	const row = (id: string, ep?: string, owned_by?: string | null) => ({
		id,
		...(owned_by !== undefined ? { owned_by } : {}),
		...(ep ? { native_endpoints: [ep] } : {}),
	});
	const r1 = [row("gpt-6-astra", "/v1/responses", "unrelated"), row("any-provider/gpt-6-astra", "/v1/responses", null)];
	const r2 = [row("misleading/claude-opus-4-6", "/v1/responses", "openai"), row("gpt-chat-only", "/v1/chat/completions")];
	const parsed = parse([...r1, ...r2, row("gpt-messages-only", "/v1/messages"), row("gpt-group", undefined, "codex")]);
	expect(load(false, [...parsed, parsed[0]]).models).toEqual(["gpt-6-astra", "any-provider/gpt-6-astra"]);
	saveConfig({ models: ["verified-bare", "verified-bare", "custom/verified"] });
	expect(load(false, [model]).models).toEqual(["verified-bare", "custom/verified"]);
	const vIds = ["verified-bare", "relay/verified-bare", "nested/provider/verified-bare"];
	const vRest = [
		{ ...model, id: "chat/verified-bare", api: "openai-completions" },
		{ ...model, id: "foreign/verified-bare", provider: "other" },
	];
	const vCat = [...vIds.map((id) => ({ ...model, id })), { ...model, id: "relay/unlisted" }, ...vRest];
	for (const configured of ["verified-bare", "old-provider/verified-bare"]) {
		saveConfig({ models: [configured] }), expect(load(false, vCat).models).toEqual([...new Set([configured, ...vIds])]);
		saveConfig({ models: [] }), expect(load(false, vCat).models).toEqual([]);
	}
	saveConfig({ enabled: false }), expect(load(false, [model])).toMatchObject({ enabled: false, models: [model.id] });
	saveConfig({ models: ["custom/verified", "custom/verified"] }), expect(load(false, [model]).models).toEqual(["custom/verified"]);
	saveConfig({ enabled: false }), saveConfig({ enabled: true }, join(project(), ".pi"));
	expect(load(false, [model])).toMatchObject({ enabled: false, models: [model.id] });
	expect(load(true, [model])).toMatchObject({ enabled: true, models: [model.id] });
	saveConfig({ models: [] }, join(project(), ".pi")), expect(load(true, [model]).models).toEqual([]);
	const bm1 = "gpt-{a,b}|openai/*|gpt-*|gpt-?|gpt-[6]|gpt-6\n|gpt-6\u0000|relay//gpt-6|has space|/gpt|codex/| openai/gpt|".split("|");
	const bc1 = [null, [], { enabled: "true" }, { fallbackToBuiltin: 1 }, { models: [12] }, { models: "openai/gpt" }];
	const bc2 = [{ providerId: "other" }, { apiId: "openai-completions" }, { endpoint: "https://elsewhere.example/responses" }];
	for (const bad of [...bc1, ...bc2, ...bm1.map((m) => ({ models: [m] }))]) saveConfig(bad), expect(() => load()).toThrow();
	saveConfig({}), writeFileSync(join(project(), ".pi", COMPACTION_CONFIG_FILE), "invalid");
	expect(load(false).enabled).toBe(true), expect(() => load(true)).toThrow("valid JSON");
});

function harness(selectedModel = model, catalog = [selectedModel]) {
	const { pi, handlers, commands, emit } = fx.createMockPi();
	registerMagpieCompaction(pi);
	const session = SessionManager.inMemory();
	const firstId = session.appendMessage({ role: "user", content: "remember this", timestamp: 0 });
	const auth = async () => ({ ok: true, apiKey: "magpie-pi", headers: {} });
	const base = { cwd: project(), model: selectedModel, hasUI: true, isProjectTrusted: () => false, sessionManager: session };
	const reg = { getAll: () => catalog, getApiKeyAndHeaders: auth };
	const ctx = { ...base, modelRegistry: reg, ui: { notify: vi.fn() }, abort: vi.fn() } as unknown as ExtensionContext;
	const prep = { firstKeptEntryId: firstId, tokensBefore: 100 };
	const compact = () => {
		const ev = { branchEntries: session.getBranch(), preparation: prep, signal: new AbortController().signal, reason: "manual" };
		return emit("session_before_compact", ev, ctx) as Promise<any>;
	};
	const append = (c: any, rt = false) => {
		session.appendCompaction(c.summary, c.firstKeptEntryId, c.tokensBefore, rt ? JSON.parse(JSON.stringify(c.details)) : c.details);
		session.appendMessage({ role: "user", content: "continue", timestamp: 1 });
	};
	const replay = async (payload: Record<string, unknown> = {}) => {
		const input = await piInput(ctx, handlers.get("context") ?? []);
		return emit("before_provider_request", { payload: { ...payload, input } }, ctx) as Promise<any>;
	};
	return { commands, session, ctx, compact, append, replay };
}

it("compacts, replays, handles aliases/identities, command, optouts, fallback, saved gateway, and bad configs", async () => {
	const [h, f] = [harness(), mockCompact()];
	expect(h.commands.has("magpie-native-compaction")).toBe(true);
	const { compaction: c } = await h.compact();
	const got0 = [f.mock.calls.length, f.mock.calls[0][0], c.details.modelKey];
	expect(got0).toEqual([1, "http://127.0.0.1:3425/v1/responses", `magpie:openai-responses:${model.id}`]);
	const expTrig = { model: model.id, input: expect.arrayContaining([{ type: "compaction_trigger" }]) };
	expect(JSON.parse(f.mock.calls[0][1].body)).toMatchObject(expTrig);
	h.append(c, true), saveConfig({ enabled: false, models: [] });
	const pl = await h.replay({ input: [], previous_response_id: "obsolete" });
	expect(pl.input).toContainEqual({ type: "compaction", encrypted_content: "sealed" });
	expect(pl.input.at(-1)).toEqual({ role: "user", content: [{ type: "input_text", text: "continue" }] });
	expect([await h.compact(), f.mock.calls.length, "previous_response_id" in pl]).toEqual([{ cancel: true }, 1, false]);
	saveConfig({});
	for (const id of ["gpt-6-astra", "custom-relay/gpt-6-astra"]) {
		const [bare] = parse([{ id, native_endpoints: ["/v1/responses"] }]);
		const [hb, fb] = [harness(bare), mockCompact("sealed-bare")];
		const { compaction: cb } = await hb.compact();
		expect([JSON.parse(fb.mock.calls[0][1].body).model, cb.details.modelKey]).toEqual([bare.id, `magpie:openai-responses:${bare.id}`]);
		hb.append(cb);
		const pb = await hb.replay({ model: bare.id, input: [] });
		expect(pb.model).toBe(bare.id), expect(pb.input).toContainEqual({ type: "compaction", encrypted_content: "sealed-bare" });
		hb.ctx.model = { ...bare, id: "codex/gpt-6-astra" };
		expect(await hb.replay()).toEqual({ input: [] }), expect(hb.ctx.abort).toHaveBeenCalledOnce();
		expect(hb.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("request blocked"), "error");
	}
	const mkClaude = (o: string) => parse([{ id: `${o}/claude-opus-5-5`, owned_by: o, native_endpoints: ["/v1/responses"] }]);
	const cat = mkClaude("claude1");
	const [source, alias] = [cat[0], cat.find((m) => m.magpieAliasTarget)!];
	saveConfig({ models: [alias.id], fallbackToBuiltin: false });
	const [ha, fa] = [harness(alias, cat), mockCompact("claude-sealed")];
	const { compaction: ca } = await ha.compact();
	expect([JSON.parse(fa.mock.calls[0][1].body).model, ca.details.modelKey]).toEqual([source.id, `magpie:openai-responses:${source.id}`]);
	ha.append(ca);
	const sealedItem = { type: "compaction", encrypted_content: "claude-sealed" };
	expect((await ha.replay({ model: source.id, input: [] })).input).toContainEqual(sealedItem);
	ha.ctx.model = source;
	expect((await ha.replay({ model: source.id, input: [] })).input).toContainEqual(sealedItem);
	expect(ha.ctx.abort).not.toHaveBeenCalled();
	ha.ctx.model = mkClaude("claude2").find((m) => m.magpieAliasTarget)!;
	expect((await ha.replay({ model: source.id, input: [] })).input).toEqual([]), expect(ha.ctx.abort).toHaveBeenCalledOnce();
	saveConfig({});
	const [noNet, hCmd] = [fx.stubReject("no net"), harness()];
	await hCmd.commands.get("magpie-native-compaction").handler("", hCmd.ctx);
	const expInfo = `Enabled for magpie/${model.id}. Fallback to built-in: on. Allowlist: ${model.id}.`;
	expect(hCmd.ctx.ui.notify).toHaveBeenCalledWith(expInfo, "info");
	vi.spyOn(hCmd.ctx.modelRegistry, "getAll").mockReturnValue([]), expect(await hCmd.compact()).toBeUndefined();
	for (const cfg of [{ enabled: false }, { models: [] }]) saveConfig(cfg), expect(await harness().compact()).toBeUndefined();
	saveConfig({});
	const hOther = harness();
	(hOther.ctx.model = { ...model, id: "deepseek/chat" }), expect(await hOther.compact()).toBeUndefined();
	saveConfig({ enabled: "true" }), expect([await hOther.compact(), noNet.mock.calls.length]).toEqual([{ cancel: true }, 0]);
	saveConfig({});
	const [hFb, fFb] = [harness(), fx.stubFetch(async () => new Response("native compaction unsupported", { status: 400 }))];
	expect([await hFb.compact(), hFb.session.getBranch().some((e) => e.type === "compaction")]).toEqual([undefined, false]);
	expect(hFb.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("falling back"), "warning");
	fFb.mockResolvedValueOnce(Response.json({ output: [{ type: "compaction", encrypted_content: "sealed" }] }));
	hFb.append((await hFb.compact()).compaction);
	expect([await hFb.compact(), fFb.mock.calls.length]).toEqual([{ cancel: true }, 3]);
	expect((await hFb.replay()).input).toContainEqual({ type: "compaction", encrypted_content: "sealed" });
	saveConfig({ enabled: true, models: [model.id], fallbackToBuiltin: false });
	const [hLogin, fLogin] = [harness(), mockCompact()];
	const savedAuth = { ok: true as const, apiKey: "saved-key", baseUrl: "https://saved-gateway.example/v1", headers: {} };
	vi.spyOn(hLogin.ctx.modelRegistry, "getApiKeyAndHeaders").mockResolvedValue(savedAuth);
	expect((await hLogin.compact()).compaction).toBeDefined();
	const gotLogin = [fLogin.mock.calls.length, fLogin.mock.calls[0][0], hLogin.ctx.model?.baseUrl];
	expect(gotLogin).toEqual([1, "https://saved-gateway.example/v1/responses", "http://127.0.0.1:3425/v1"]);
	expect(new Headers(fLogin.mock.calls[0][1].headers).get("authorization")).toBe("Bearer saved-key");
});

const COMMUNICATOR = "codex/gpt-communicator";
type ResponsesBody = { input: Record<string, any>[]; [key: string]: unknown };

/**
 * Real Pi sessions on one session log, with a gateway that answers from `outputs` and seals every compaction. An output
 * with an `error` fails the request; the communicator model answers every request with a numbered clear reply.
 */
function piGateway(outputs: Record<string, unknown>[]) {
	const origin = "http://127.0.0.1:3425";
	const fixture = {
		id: "codex/gpt-fixture",
		native_endpoints: ["/v1/responses"],
		reasoning_levels: ["low", "high"],
		context_window: 200000,
		modalities: { input: ["text", "image"] },
	};
	const catalog = { data: [fixture, { id: COMMUNICATOR, native_endpoints: ["/v1/responses"] }] };
	/** What the gateway says the fixture model accepts, for the sessions opened afterwards. */
	const advertise = (...input: string[]) => {
		fixture.modalities.input = input;
	};
	let rewrites = 0;
	const requests: ResponsesBody[] = [];
	const compactions: ResponsesBody[] = [];
	vi.stubEnv("PI_OFFLINE", undefined);
	vi.stubEnv("MAGPIE_BASE_URL", origin);
	vi.stubEnv("MAGPIE_API_KEY", "fixture-key");
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			const request = new Request(input, init);
			if (request.url === `${origin}/v1/models`) return Response.json(catalog);
			if (request.url !== `${origin}/v1/responses`) throw new Error("Unexpected network request");
			const body = (await request.json()) as ResponsesBody;
			if (body.input.at(-1)?.type === "compaction_trigger") {
				compactions.push(body);
				return Response.json({ output: [{ type: "compaction", encrypted_content: `sealed-${compactions.length}` }] });
			}
			const rewrite = body.model === COMMUNICATOR;
			if (!rewrite) requests.push(body);
			const item: Record<string, unknown> | undefined = rewrite
				? answer(`msg_clear_${++rewrites}`, `Clear reply ${rewrites}.`)
				: outputs.shift();
			if (!item) throw new Error("Unexpected model request");
			if (item.error) return Response.json({ error: item.error }, { status: 400 });
			const events = [
				{ type: "response.output_item.added", output_index: 0, item },
				{ type: "response.output_item.done", output_index: 0, item },
				{
					type: "response.completed",
					response: { id: "resp", status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } },
				},
			];
			return new Response(events.map((data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		}),
	);
	const sessionManager = SessionManager.inMemory(project());
	const open = async (
		extension: ExtensionFactory = () => {},
		options: { factories?: ExtensionFactory[]; autoCompact?: boolean; blockImages?: boolean } = {},
	) =>
		(
			await fx.createMagpieTestSession({
				cwd: project(),
				agentDir: temp.dir,
				modelsStorePath: join(temp.dir, "models-cache.json"),
				sessionManager,
				model: parseModels(catalog, origin)[0],
				thinkingLevel: "high",
				noTools: "builtin",
				settings: {
					defaultTools: [],
					compaction: { enabled: options.autoCompact === true, keepRecentTokens: 1 },
					retry: { enabled: false },
					images: { blockImages: options.blockImages === true },
				},
				extensionFactories: options.factories ?? [magpie, extension],
				// Spokesman rewrites only in sessions with a user interface (tui/rpc).
				bindExtensions: {
					mode: options.factories ? "rpc" : "print",
					onError: (error) => {
						throw new Error(error.error);
					},
				},
			})
		).session;
	return { requests, compactions, sessionManager, advertise, open };
}
const answer = (id: string, text: string) => ({
	type: "message",
	id,
	role: "assistant",
	status: "completed",
	content: [{ type: "output_text", text, annotations: [] }],
});
const userItem = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });

it("sends a real Pi session's prompt, checkpoint and later turns after native compaction", async () => {
	const { requests, compactions, sessionManager, open } = piGateway([
		answer("msg_1", "First answer."),
		answer("msg_2", "Kept answer."),
		{ type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: '{"key":"a"}', status: "completed" },
		answer("msg_3", "[internal] Tool answer."),
		answer("msg_4", "Resumed answer."),
		answer("msg_5", "Last answer."),
	]);
	const extension = (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "lookup",
			label: "Lookup",
			description: "Look up a key.",
			parameters: { type: "object", properties: { key: { type: "string" } }, required: ["key"] } as any,
			execute: async () => ({ content: [{ type: "text", text: "value of a" }], details: undefined }),
		});
		// Like Spokesman: the session keeps an internal marker that only the context handler removes.
		pi.on("context", (event) => ({
			messages: event.messages.map((message) =>
				message.role !== "assistant"
					? message
					: {
							...message,
							content: message.content.map((part) => (part.type === "text" ? { ...part, text: part.text.replace("[internal] ", "") } : part)),
						},
			),
		}));
	};
	const sessions: AgentSession[] = [];
	try {
		let session = await open(extension);
		sessions.push(session);
		await session.prompt("First question.");
		await session.prompt("Second question.");
		const prompt = requests[0]!.input[0];
		expect(prompt).toEqual({ role: "developer", content: session.systemPrompt });
		expect(session.systemPrompt).not.toBe("");
		await session.compact();
		const replacement = [userItem("First question."), userItem("Second question."), { type: "compaction", encrypted_content: "sealed-1" }];

		await session.prompt("Use the tool.");
		const toolCall = { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", status: "completed", arguments: '{"key":"a"}' };
		const toolResult = { type: "function_call_output", call_id: "call_1", output: "value of a" };
		expect(requests[2]!.input).toEqual([prompt, ...replacement, userItem("Use the tool.")]);
		expect(requests[3]!.input).toEqual([...requests[2]!.input, toolCall, toolResult]);
		expect(requests[3]!.tools).toEqual(requests[0]!.tools);

		// The log now holds an existing checkpoint; a reopened session extends the same prefix.
		session.dispose();
		session = await open(extension);
		sessions.push(session);
		await session.prompt("Continue.");
		expect(requests[4]!.input.slice(0, requests[3]!.input.length)).toEqual(requests[3]!.input);
		expect(JSON.stringify(requests[4]!.input).startsWith(JSON.stringify(requests[3]!.input).slice(0, -1))).toBe(true);
		expect(requests[4]!.input.slice(requests[3]!.input.length)).toEqual([
			expect.objectContaining({ role: "assistant", content: [{ type: "output_text", text: "Tool answer.", annotations: [] }] }),
			userItem("Continue."),
		]);

		await session.compact();
		for (const compaction of compactions) {
			expect(compaction.instructions).toBe("");
			expect(compaction.input.filter((item) => item.role === "developer" || item.role === "system")).toEqual([]);
		}
		const latest = sessionManager.getBranch().findLast((entry) => entry.type === "compaction");
		const second = [
			...replacement.slice(0, 2),
			userItem("Use the tool."),
			userItem("Continue."),
			{ type: "compaction", encrypted_content: "sealed-2" },
		];
		expect(latest?.details).toMatchObject({ replacementHistory: second });
		await session.prompt("Finish.");
		expect(requests[5]!.input).toEqual([prompt, ...second, userItem("Finish.")]);
		expect(requests).toHaveLength(6);
	} finally {
		for (const session of sessions) session.dispose();
	}
}, 15_000);

it("sends nothing when another extension removes the checkpoint from a real Pi session's context", async () => {
	const { requests, open } = piGateway([answer("msg_1", "First answer."), answer("msg_2", "Kept answer.")]);
	const session = await open((pi) => {
		pi.on("context", (event) => ({ messages: event.messages.slice(-1) }));
	});
	try {
		await session.prompt("First question.");
		await session.prompt("Second question.");
		await session.compact();
		await session.prompt("New question.");
		expect(requests).toHaveLength(2);
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
	} finally {
		session.dispose();
	}
}, 15_000);

describe.each([
	["Magpie", [magpie, spokesman]],
	["Spokesman", [spokesman, magpie]],
] as const)("with %s loaded first", (_first, order) => {
	const factories = [...order];
	const sealed = (index: number) => ({ type: "compaction", encrypted_content: `sealed-${index}` });
	const trigger = { type: "compaction_trigger" };
	const clear = (index: number) =>
		expect.objectContaining({
			role: "assistant",
			content: [{ type: "output_text", text: `Clear reply ${index}.`, annotations: [] }],
		});
	const storedReplies = (manager: SessionManager) =>
		manager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "assistant"
					? entry.message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
					: [],
			);
	beforeEach(() => writeFileSync(join(temp.dir, "spokesman.json"), JSON.stringify({ default: `magpie/${COMMUNICATOR}` })));

	it("compacts the replies as Spokesman shows them, again after reopening and after /tree", async () => {
		const { requests, compactions, sessionManager, open } = piGateway(
			["One", "Two", "Three", "Four", "Five"].map((text, index) => answer(`msg_${index}`, `Dense ${text}.`)),
		);
		const sessions: AgentSession[] = [];
		try {
			let session = await open(undefined, { factories });
			sessions.push(session);
			await session.prompt("First question.");
			await session.prompt("Second question.");
			await session.compact();
			expect(storedReplies(sessionManager)).toEqual([1, 2].map((index) => `${HIDDEN_ORIGINAL_MARKER}Clear reply ${index}.`));
			expect(compactions[0]?.input).toEqual([userItem("First question."), clear(1), userItem("Second question."), clear(2), trigger]);

			session.dispose();
			session = await open(undefined, { factories });
			sessions.push(session);
			const replacement = [userItem("First question."), userItem("Second question."), sealed(1)];
			await session.prompt("Third question.");
			await session.compact();
			expect(compactions[1]?.input).toEqual([...replacement, userItem("Third question."), clear(3), trigger]);

			const third = sessionManager
				.getEntries()
				.find((entry) => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry.message.content).includes("Third question."))!;
			await session.navigateTree(third.id);
			await session.prompt("Other question.");
			await session.prompt("Last question.");
			expect(requests[4]?.input.slice(1)).toEqual([...replacement, userItem("Other question."), clear(4), userItem("Last question.")]);
			await session.compact();
			expect(compactions[2]?.input).toEqual([
				...replacement,
				userItem("Other question."),
				clear(4),
				userItem("Last question."),
				clear(5),
				trigger,
			]);
			expect(JSON.stringify(compactions)).not.toContain("spokesman:rewritten");
			for (const compaction of compactions) expect(compaction).not.toHaveProperty("tools");
		} finally {
			for (const session of sessions) session.dispose();
		}
	}, 15_000);

	it("sends every message once and in order when Pi compacts and retries after an overflow", async () => {
		const { requests, compactions, open } = piGateway([
			answer("msg_1", "Dense one."),
			{ error: { message: "Your input exceeds the context window of this model.", code: "context_length_exceeded" } },
			answer("msg_2", "Dense two."),
			answer("msg_3", "Dense three."),
		]);
		const session = await open(undefined, { factories, autoCompact: true });
		try {
			await session.prompt("First question.");
			await session.prompt("Second question.");
			expect(compactions).toHaveLength(1);
			expect(compactions[0]?.input).toEqual([userItem("First question."), clear(1), userItem("Second question."), trigger]);
			const replacement = [userItem("First question."), userItem("Second question."), sealed(1)];
			expect(requests).toHaveLength(3);
			expect(requests[2]?.input.slice(1)).toEqual(replacement);
			await session.prompt("Third question.");
			await session.compact();
			expect(compactions[1]?.input).toEqual([...replacement, clear(2), userItem("Third question."), clear(3), trigger]);
		} finally {
			session.dispose();
		}
	}, 15_000);
});

describe("images in a real Pi session", () => {
	const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
	const image = { type: "image" as const, data, mimeType: "image/png" };
	const sentImage = { type: "input_image", detail: "auto", image_url: `data:image/png;base64,${data}` };
	const blocked = { type: "input_text", text: "Image reading is disabled." };
	const omitted = { type: "input_text", text: "(image omitted: model does not support images)" };
	const question = (...parts: object[]) => ({ role: "user", content: [{ type: "input_text", text: "What is this?" }, ...parts] });
	const gateway = () =>
		piGateway([
			{ type: "function_call", id: "fc_1", call_id: "call_1", name: "screenshot", arguments: "{}", status: "completed" },
			answer("msg_1", "A dot."),
			answer("msg_2", "Second answer."),
			answer("msg_3", "Third answer."),
			answer("msg_4", "Fourth answer."),
		]);
	const screenshot = (pi: ExtensionAPI) =>
		pi.registerTool({
			name: "screenshot",
			label: "Screenshot",
			description: "Take a screenshot.",
			parameters: { type: "object", properties: {} } as any,
			execute: async () => ({ content: [{ type: "text", text: "captured" }, image], details: undefined }),
		});

	it("are left out of the compaction request while Pi blocks them", async () => {
		const { requests, compactions, open } = gateway();
		const session = await open(screenshot, { blockImages: true });
		try {
			await session.prompt("What is this?", { images: [image, image] });
			await session.compact();
			const sent = requests[1]!.input.slice(1);
			expect(sent).toEqual([
				question(blocked),
				expect.objectContaining({ type: "function_call" }),
				{ type: "function_call_output", call_id: "call_1", output: "captured\nImage reading is disabled." },
			]);
			expect(compactions[0]?.input).toEqual([...sent, expect.objectContaining({ role: "assistant" }), { type: "compaction_trigger" }]);
			expect(JSON.stringify(compactions)).not.toContain(data);
		} finally {
			session.dispose();
		}
	}, 15_000);

	it("are left out of the replayed history only while Pi blocks them", async () => {
		const { requests, compactions, sessionManager, open } = gateway();
		const session = await open(screenshot);
		try {
			await session.prompt("What is this?", { images: [image, image] });
			await session.compact();
			expect(compactions[0]?.input[0]).toEqual(question(sentImage, sentImage));
			expect(compactions[0]?.input[2]).toMatchObject({ output: [{ type: "input_text", text: "captured" }, sentImage] });
			const checkpoint = () => sessionManager.getBranch().findLast((entry) => entry.type === "compaction");
			const stored = structuredClone(checkpoint());
			const opaque = { type: "compaction", encrypted_content: "sealed-1" };
			expect(stored?.details).toMatchObject({ replacementHistory: [question(sentImage, sentImage), opaque] });

			session.settingsManager.setBlockImages(true);
			await session.prompt("Second question.");
			await session.prompt("Third question.");
			expect(requests[2]?.input.slice(1)).toEqual([question(blocked), opaque, userItem("Second question.")]);
			expect(requests[3]?.input.slice(0, requests[2]!.input.length)).toEqual(requests[2]?.input);
			expect(checkpoint()).toEqual(stored);

			session.settingsManager.setBlockImages(false);
			await session.prompt("Fourth question.");
			expect(requests[4]?.input.slice(1, 3)).toEqual([question(sentImage, sentImage), opaque]);

			session.settingsManager.setBlockImages(true);
			await session.compact();
			expect(compactions[1]?.input.slice(0, 3)).toEqual([question(blocked), opaque, userItem("Second question.")]);
			expect(JSON.stringify(compactions[1])).not.toContain(data);
		} finally {
			session.dispose();
		}
	}, 15_000);

	it.each([
		["", false, omitted.text, "(tool image omitted: model does not support images)"],
		[" while Pi blocks them", true, blocked.text, blocked.text],
	])(
		"are Pi's text in the compaction request and history of a model without image input%s",
		async (_when, blockImages, text, toolText) => {
			const { requests, compactions, sessionManager, advertise, open } = gateway();
			advertise("text");
			const session = await open(screenshot, { blockImages });
			try {
				await session.prompt("What is this?", { images: [image, image] });
				await session.compact();
				const sent = requests[1]!.input.slice(1);
				expect(sent).toEqual([
					question({ type: "input_text", text }),
					expect.objectContaining({ type: "function_call" }),
					{ type: "function_call_output", call_id: "call_1", output: `captured\n${toolText}` },
				]);
				expect(compactions[0]?.input).toEqual([...sent, expect.objectContaining({ role: "assistant" }), { type: "compaction_trigger" }]);
				expect(sessionManager.getBranch().findLast((entry) => entry.type === "compaction")?.details).toMatchObject({
					replacementHistory: [sent[0], { type: "compaction", encrypted_content: "sealed-1" }],
				});
			} finally {
				session.dispose();
			}
		},
		15_000,
	);

	it("are Pi's text when a model without image input replays a checkpoint that holds them", async () => {
		const { requests, compactions, sessionManager, advertise, open } = gateway();
		const sessions: AgentSession[] = [];
		try {
			let session = await open(screenshot);
			sessions.push(session);
			await session.prompt("What is this?", { images: [image, image] });
			await session.compact();
			const checkpoint = () => sessionManager.getBranch().findLast((entry) => entry.type === "compaction");
			const stored = structuredClone(checkpoint());
			const opaque = { type: "compaction", encrypted_content: "sealed-1" };
			expect(stored?.details).toMatchObject({ replacementHistory: [question(sentImage, sentImage), opaque] });

			session.dispose();
			advertise("text");
			session = await open(screenshot);
			sessions.push(session);
			// Pi converts the repeated question itself, after the checkpoint.
			await session.prompt("What is this?", { images: [image, image] });
			const asked = requests[2]!.input.at(-1);
			expect(asked).toEqual(question(omitted));
			expect(requests[2]?.input.slice(1)).toEqual([asked, opaque, asked]);
			expect(checkpoint()).toEqual(stored);

			session.settingsManager.setBlockImages(true);
			await session.prompt("Third question.");
			expect(requests[3]?.input.slice(1, 4)).toEqual([question(blocked), opaque, question(blocked)]);
			session.settingsManager.setBlockImages(false);
			await session.compact();
			expect(compactions[1]?.input.slice(0, 3)).toEqual([asked, opaque, asked]);
			expect(JSON.stringify(compactions[1])).not.toContain(data);
		} finally {
			for (const session of sessions) session.dispose();
		}
	}, 15_000);
});

it("loads and registers compaction from the Magpie directory alone", () => {
	const root = join(temp.dir, "standalone");
	mkdirSync(join(root, "extensions"), { recursive: true });
	cpSync(fileURLToPath(new URL("..", import.meta.url)), join(root, "extensions/magpie-provider"), { recursive: true });
	symlinkSync(fileURLToPath(new URL("../../node_modules", import.meta.url)), join(root, "node_modules"), "dir");
	writeFileSync(join(root, "package.json"), '{"type":"module"}');
	const entry = pathToFileURL(join(root, "extensions/magpie-provider/index.ts")).href;
	const script = `import assert from 'node:assert/strict';
globalThis.fetch = () => { throw new Error('No network allowed'); };
const { default: ext } = await import(${JSON.stringify(entry)});
const events = [], commands = [], providers = [], tools = [];
await ext({ registerProvider: p => providers.push(p), on: n => events.push(n), registerCommand: n => commands.push(n), registerTool: t => tools.push(t.name) });
assert.equal(providers[0].id, 'magpie');
assert.ok(tools.includes('magpie_quota'));
assert.ok(events.includes('session_before_compact') && events.includes('before_provider_request'));
assert.ok(commands.includes('magpie-native-compaction') && commands.includes('quota'));`;
	const extraEnv = { PI_OFFLINE: "1", MAGPIE_BASE_URL: "http://127.0.0.1:3425", MAGPIE_API_KEY: "", PI_CODING_AGENT_DIR: temp.dir };
	const args = ["--experimental-strip-types", "--input-type=module", "-e", script];
	expect(() =>
		execFileSync(process.execPath, args, { cwd: root, env: { ...process.env, ...extraEnv }, timeout: 15000, stdio: "pipe" }),
	).not.toThrow();
}, 20_000);
