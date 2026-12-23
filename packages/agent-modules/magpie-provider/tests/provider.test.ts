import { afterEach, expect, it, vi } from "vitest";

vi.mock("../catalog-pricing.ts", async (o) => ({ ...(await o<object>()), loadModelsDevPricing: async () => undefined }));

import { type AssistantMessage, createModels, type Provider } from "@earendil-works/pi-ai";
import magpie, { createMagpieProvider, DISCOVERY_TIMEOUT_MS, discoverModels, parseModels, readConfig } from "../index.ts";
import { MagpieAliasRouteError } from "../model-aliases.ts";
import * as fx from "./helpers/fixtures.ts";

const delegates = vi.hoisted(() => {
	const mk = () => ({ stream: vi.fn(), streamSimple: vi.fn() });
	return { chat: mk(), responses: mk(), messages: mk() };
});
vi.mock("@earendil-works/pi-ai/providers/all", () => {
	const list = [delegates.chat, delegates.responses, delegates.messages];
	return { builtinProviders: () => ["groq", "openai", "anthropic"].map((id, i) => ({ id, getModels: () => [], ...list[i] })) };
});
vi.mock("@earendil-works/pi-coding-agent", async (o) => ({ ...(await o<object>()), readStoredCredential: vi.fn() }));

const config = readConfig({});
const catalog = (id = "group/foo") => ({ data: [{ id }] });
const parse = (data: unknown[]) => parseModels({ data }, config.origin);
const stallFetch = () => fx.stubFetch((_u, i) => new Promise((_r, rej) => i.signal.addEventListener("abort", () => rej(i.signal.reason))));
const refresh = (o: Parameters<typeof fx.refreshCtx>[0] = {}) => {
	const base = fx.refreshCtx(o);
	return { ...base, publish: o.publish ?? vi.fn(base.publish) };
};
const ctx0 = (messages: unknown[] = []) => fx.msgCtx(messages);
fx.useTempAgentDir("magpie-provider-");
afterEach(() => vi.restoreAllMocks());

it("normalizes config, parses/validates metadata, chooses native APIs, and retains mixed bare/qualified rows", () => {
	expect(config).toEqual({ origin: "http://127.0.0.1:3425", apiKey: "magpie-pi" });
	for (const h of ["localhost", "127.0.0.2", "[::1]"])
		expect(readConfig({ MAGPIE_BASE_URL: `http://${h}:3425/v1/` }).origin).toBe(`http://${h}:3425`);
	const remote = readConfig({ MAGPIE_BASE_URL: "https://gateway.example/v1", MAGPIE_API_KEY: "secret" });
	expect(remote).toEqual({ origin: "https://gateway.example", apiKey: "secret" });
	for (const u of ["https://remote.example", "http://127.evil.example", "http://localhost.example"])
		expect(readConfig({ MAGPIE_BASE_URL: u }).apiKey).toBeUndefined();
	const badU1 = "bad|ftp://localhost|http://user:secret@localhost|http://localhost?|http://localhost#";
	const badU2 = "http://127.0.0.1:3425/?|http://127.0.0.1:3425/#|http://localhost/v1/models|http://localhost/prefix";
	for (const u of [...badU1.split("|"), ...badU2.split("|")]) expect(() => readConfig({ MAGPIE_BASE_URL: u })).toThrow("MAGPIE_BASE_URL");

	const gA = { id: "group/foo", display_name: "Group", reasoning_levels: ["none", "high"], modalities: { input: ["image"] } };
	const gRow = { ...gA, context_window: 10000, max_output_tokens: 20000 };
	const lvls = [{ effort: "high" }, { effort: "max" }];
	const cRow = { id: "vendor/claude-opus-4-6", native_endpoints: ["/v1/messages"], supported_reasoning_levels: lvls };
	const r1 = { id: "vendor/gpt", native_endpoints: ["/v1/messages", "/v1/responses"] };
	const models = parse([gRow, r1, cRow, { id: "glm", native_endpoints: ["/v1/messages"], reasoning_levels: ["high"] }]);
	const map = { off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null };
	const e0A = {
		id: "group/foo",
		name: "Group",
		api: "openai-completions",
		input: ["text", "image"],
		contextWindow: 10000,
		maxTokens: 10000,
	};
	expect(models[0]).toMatchObject({ ...e0A, thinkingLevelMap: map, compat: { sendSessionAffinityHeaders: true } });
	expect(models[1]).toMatchObject({ api: "openai-responses", baseUrl: `${config.origin}/v1`, input: ["text"] });
	expect(models[1].compat).toBeUndefined();
	expect(models[2]).toMatchObject({ api: "anthropic-messages", baseUrl: config.origin, compat: { forceAdaptiveThinking: true } });
	expect(models[2].thinkingLevelMap).not.toHaveProperty("off");
	expect([models[3].thinkingLevelMap?.off, models[3].compat]).toEqual([null, { sendSessionAffinityHeaders: true }]);
	const every = ["/v1/chat/completions", "/v1/responses", "/v1/messages"];
	for (const [id, native_endpoints, api] of [
		["relay/claude/claude-opus-5-6", every, "anthropic-messages"],
		["relay/claude-opus-5-6", ["/v1/chat/completions", "/v1/responses"], "openai-completions"],
		["codex/gpt-6-astra", every, "openai-responses"],
		["openai/o3-mini", every, "openai-responses"],
		["volcengine/glm-5.4", every, "openai-completions"],
		["minimax-cn/MiniMax-M4", ["/v1/chat/completions", "/v1/messages"], "openai-completions"],
		["grok/grok-4.7@500k", ["/v1/responses"], "openai-responses"],
		["relay/claude-opus-5-6", undefined, "openai-completions"],
	] as const) {
		const [model] = parseModels({ data: [{ id, native_endpoints }] }, config.origin);
		expect(model).toMatchObject({ id, api, baseUrl: api === "anthropic-messages" ? config.origin : `${config.origin}/v1` });
		expect((model as { promptCache?: unknown }).promptCache).toBeUndefined();
	}
	const badLim = { context_window: Number.MAX_SAFE_INTEGER + 1, max_output_tokens: -1, reasoning: "true", modalities: { input: "image" } };
	const skipA = [null, {}, { id: " " }, { id: 4 }, { id: "image", modalities: { output: ["image"] } }];
	const olderRow = { id: "claude-3-7-sonnet", native_endpoints: ["/v1/messages"], reasoning: true };
	const [ok, older] = parse([
		...skipA,
		{ id: "audio", modalities: { output: ["audio"] } },
		{ id: "ok", ...badLim },
		{ id: "ok", display_name: "duplicate" },
		olderRow,
	]);
	const expOk = { id: "ok", name: "ok", contextWindow: 32768, maxTokens: 4096, reasoning: false, input: ["text"] };
	expect(ok).toMatchObject({ ...expOk, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
	expect([older.compat, older.thinkingLevelMap]).toEqual([{ sendSessionAffinityHeaders: true }, undefined]);
	const metaA = { display_name: "Direct model", owned_by: "codex", native_endpoints: ["/v1/responses"], context_window: 123456 };
	const rLvls = [{ effort: "none" }, { effort: "high" }];
	const meta = { ...metaA, max_output_tokens: 12345, modalities: { input: ["text", "image"] }, supported_reasoning_levels: rLvls };
	const rowQ = { ...meta, id: "codex/gpt-5.4", owned_by: "anthropic" };
	const mixed = parse([{ ...meta, id: "gpt-5.4" }, rowQ, { id: "routing-choice", owned_by: "codex" }]);
	expect(fx.idsOf(mixed)).toEqual(["gpt-5.4", "codex/gpt-5.4", "routing-choice"]);
	const [{ magpieRoute: bareRoute, ...bare }, { magpieRoute: qRoute, ...qModel }] = mixed;
	expect(bare).toEqual({ ...qModel, id: "gpt-5.4" });
	expect(bareRoute).toEqual({ canonicalId: "gpt-5.4", owner: "codex", group: false });
	expect(qRoute).toEqual({ canonicalId: "codex/gpt-5.4", owner: "anthropic", group: false });
	const [{ magpieRoute: _r, ...pubQ }] = parse([{ ...meta, id: "codex/gpt-5.4" }]);
	expect(qModel).toEqual(pubQ);
	for (const body of [null, [], {}, { data: {} }, { data: [] }, { data: [null] }]) expect(() => parseModels(body, config.origin)).toThrow();
});

it("discovers models safely, publishes only on success, respects PI_OFFLINE, and resolves credentials", async () => {
	fx.stubJson(catalog());
	await discoverModels(config);
	fx.expectAuthFetch(`${config.origin}/v1/models`, "magpie-pi", false, { redirect: "error", signal: expect.any(AbortSignal) });
	const badFetches = [
		...[401, 500, 302].map((status) => async () => new Response("SECRET", { status })),
		async () => new Response("SECRET"),
		() => Promise.reject(new Error("SECRET")),
	];
	for (const fn of badFetches) fx.stubFetch(fn), await expect(discoverModels(config)).rejects.toThrow("Magpie model discovery failed");

	stallFetch();
	const c = new AbortController();
	const pending = discoverModels(config, c.signal);
	c.abort(new Error("SECRET"));
	await expect(pending).rejects.toThrow("cancelled");
	vi.mocked(fetch).mockClear();
	await expect(discoverModels(config, c.signal)).rejects.toThrow("cancelled");
	expect(fetch).not.toHaveBeenCalled();

	const provider = createMagpieProvider({});
	fx.stubJson(catalog()), await fx.ref(provider, { allowNetwork: false }), expect(fetch).not.toHaveBeenCalled();
	const cred = { type: "api_key" as const, key: "effective" };
	const ctx = refresh({ credential: cred });
	await provider.refreshModels!(ctx);
	expect(ctx.publish).toHaveBeenCalledWith({ update: expect.any(Function) });
	expect(vi.mocked(fetch).mock.calls[0][1]?.headers).toEqual({ Authorization: "Bearer effective" });
	const prev = provider.getModels();
	for (const body of [{}, { data: [] }]) {
		fx.stubJson(body), await expect(fx.ref(provider, { credential: cred })).rejects.toThrow();
		expect(provider.getModels()).toBe(prev);
	}
	fx.stubReject(), await expect(fx.ref(provider, { credential: cred })).rejects.toThrow(), expect(provider.getModels()).toBe(prev);
	fx.stubJson(catalog("new")), await fx.ref(provider, { publish: async () => false }), expect(provider.getModels()).toBe(prev);

	const models = createModels();
	models.setProvider(createMagpieProvider({}));
	fx.stubJson({ data: [{ id: "gpt-6-astra", owned_by: "codex", native_endpoints: ["/v1/responses"] }] });
	expect([(await models.refresh()).errors.size, models.getModel("magpie", "gpt-6-astra")?.api]).toEqual([0, "openai-responses"]);
	fx.stubJson({ data: [{ id: "gpt-6-astra", owned_by: "codex" }] });
	const rComp = await models.refresh({ force: true });
	expect([rComp.errors.size, models.getModel("magpie", "gpt-6-astra")?.api]).toEqual([0, "openai-completions"]);
	fx.stubJson({ data: [] });
	expect([(await models.refresh()).errors.has("magpie"), Boolean(models.getModel("magpie", "gpt-6-astra"))]).toEqual([true, true]);

	const resolve = createMagpieProvider({}).auth.apiKey!.resolve;
	const rCtx = { env: async (n: string) => (n === "MAGPIE_API_KEY" ? "env-key" : undefined), fileExists: async () => false };
	const sig = new AbortController().signal;
	expect((await resolve({ ctx: rCtx, signal: sig, credential: { type: "api_key", key: "stored" } }))?.auth.apiKey).toBe("stored");
	expect((await resolve({ ctx: rCtx, signal: sig }))?.auth.apiKey).toBe("env-key");

	vi.stubEnv("MAGPIE_BASE_URL", "http://127.0.0.1:3425"), vi.stubEnv("MAGPIE_API_KEY", "");
	for (const offline of ["1", "true", "TRUE", "yes", "YES"]) {
		vi.stubEnv("PI_OFFLINE", offline), fx.stubJson(catalog());
		const { pi, registerProvider } = fx.createMockPi();
		await magpie(pi);
		const p = registerProvider.mock.calls[0][0] as Provider;
		expect([vi.mocked(fetch).mock.calls.length, registerProvider.mock.calls.length, p.id, p.getModels()]).toEqual([0, 1, "magpie", []]);
	}
	for (const offline of [undefined, "0", "false", "no"]) {
		vi.stubEnv("PI_OFFLINE", offline), fx.stubJson(catalog());
		await magpie(fx.createMockPi().pi), expect(fetch).toHaveBeenCalledOnce();
	}
	vi.stubEnv("PI_OFFLINE", undefined);
	const registered: Provider[] = [];
	const { pi } = fx.createMockPi({ registerProvider: (p: Provider) => registered.push(p) });
	fx.stubJson(catalog()), await magpie(pi), expect(registered[0].getModels()[0].id).toBe("group/foo");
	fx.stubReject(), await magpie(pi);
	expect([registered[1].getModels() === registered[0].getModels(), registered[1].getModels()[0].id]).toEqual([true, "group/foo"]);
	vi.stubEnv("MAGPIE_BASE_URL", "https://remote.example"), await magpie(pi);
	expect([registered.length, registered[2].getModels()]).toEqual([3, []]);
});

it("bounds stalled HTTP with a timeout", async () => {
	const timeout = vi.spyOn(AbortSignal, "timeout");
	stallFetch();
	await expect(discoverModels(config)).rejects.toThrow("timed out");
	expect(timeout).toHaveBeenCalledWith(DISCOVERY_TIMEOUT_MS);
}, 5000);

it("delegates streams, records pricing provenance, dispatches local aliases, and enforces route guards", async () => {
	vi.stubEnv("PI_OFFLINE", "1"), vi.stubEnv("MAGPIE_BASE_URL", "http://127.0.0.1:3425");
	const { pi, registerProvider, appendEntry } = fx.createMockPi();
	await magpie(pi);
	const prov0 = registerProvider.mock.calls[0][0] as Provider;
	const [m0] = parse([{ id: "group/foo" }]);
	const u0 = fx.emptyUsage({ input: 10, output: 2, totalTokens: 12 });
	const m0Msg = fx.assistantMessage({ model: m0.id, api: m0.api, timestamp: 0, usage: u0 });
	delegates.chat.streamSimple.mockReturnValue(fx.eventStream({ type: "done", reason: "stop", message: m0Msg }));
	const r0 = await prov0.streamSimple(m0, ctx0()).result();
	expect(r0.usage.cost).toMatchObject({ magpiePricing: "unavailable" });
	expect(appendEntry).toHaveBeenCalledExactlyOnceWith("magpie-pricing", { pricing: "unavailable" });

	const rMap: [string, "chat" | "responses" | "messages"][] = [
		["/v1/chat/completions", "chat"],
		["/v1/responses", "responses"],
		["/v1/messages", "messages"],
	];
	async function* yieldOne(ev: unknown) {
		yield ev;
	}
	for (const [endpoint, key] of rMap) {
		for (const id of ["group/foo", "bare-model"] as const) {
			const [model] = parse([{ id, owned_by: "codex", native_endpoints: [endpoint] }]);
			const [p, context] = [createMagpieProvider({}), ctx0()];
			const cb = { onPayload: vi.fn(), onResponse: vi.fn(), onProviderStreamEvent: vi.fn() };
			const opts = { apiKey: "secret", signal: new AbortController().signal, ...cb };
			for (const method of ["stream", "streamSimple"] as const) {
				const event = { type: "text_delta", delta: "raw delegated event" };
				delegates[key][method].mockReturnValue(yieldOne(event));
				expect(await fx.drain(p[method](model, context, opts))).toEqual([event]);
				const expOpts = key === "responses" ? { ...opts, onPayload: expect.any(Function) } : opts;
				expect(delegates[key][method]).toHaveBeenCalledWith(model, context, expOpts);
				if (key === "responses") {
					await delegates[key][method].mock.lastCall![2].onPayload({ tools: [{ type: "function", name: "relay_send" }] }, model);
					expect(cb.onPayload).toHaveBeenLastCalledWith({ tools: [{ type: "function", name: "relay_send", strict: false }] }, model);
				}
				expect(delegates[key][method].mock.lastCall![0].id).toBe(id);
			}
		}
	}
	type K = "chat" | "responses" | "messages";
	type A = "anthropic-messages" | "openai-responses" | "openai-completions";
	const testAlias = async (name: string, prefix: string, endpoint: string | undefined, key: K, api: A, owned_by?: string) => {
		for (const method of ["stream", "streamSimple"] as const) {
			const id = `${prefix}/${name}`;
			fx.stubJson({ data: [{ id, owned_by, native_endpoints: endpoint ? [endpoint] : undefined }] });
			const p = createMagpieProvider({});
			await fx.ref(p);
			const alias = p.getModels().find((m) => m.id === name)!;
			const selected = { ...alias, baseUrl: `${config.origin}/v1`, cost: { ...alias.cost, input: 7, output: 9 } };
			const [context, options] = [ctx0(), { apiKey: "secret" }];
			const cost = { input: 0.007, output: 0.0009, cacheRead: 0, cacheWrite: 0, total: 0.0079 };
			const think = { type: "thinking" as const, thinking: "fixture reasoning", thinkingSignature: "signed-fixture" };
			const content = [think, { type: "text" as const, text: "Physical route response" }];
			const usage = fx.emptyUsage({ input: 1000, output: 100, totalTokens: 1100, cost });
			const msg = fx.assistantMessage({ model: id, api, timestamp: 0, content, usage });
			const evs = fx.eventStream({ type: "start", partial: msg }, { type: "done", reason: "stop", message: msg });
			delegates[key][method].mockReturnValue(evs);
			const stream = p[method](selected, context, options);
			const result = await stream.result();
			const expModel = { ...selected, id, baseUrl: key === "messages" ? config.origin : `${config.origin}/v1` };
			const expOpts = key === "responses" ? { ...options, onPayload: expect.any(Function) } : options;
			expect(delegates[key][method]).toHaveBeenLastCalledWith(expModel, context, expOpts);
			expect(result).toMatchObject({ model: name, magpiePhysicalModel: id });
			expect(result.usage.cost).toMatchObject({ total: 0.0079, magpiePricing: "unavailable" });
			const events = await fx.drain(stream);
			expect(events[0]).toMatchObject({ partial: { model: name, magpiePhysicalModel: id } });
			expect(events[1]).toMatchObject({ message: { model: name, magpiePhysicalModel: id } });
			expect(selected.id).toBe(name);
			const persisted = JSON.parse(JSON.stringify(result)) as AssistantMessage;
			delegates[key][method].mockReturnValue(fx.eventStream({ type: "done", reason: "stop", message: msg }));
			await p[method](selected, ctx0([persisted]), options).result();
			const replayed = delegates[key][method].mock.lastCall![1].messages.find((r: { role: string }) => r.role === "assistant");
			expect([replayed.model, replayed.content, persisted.model]).toEqual([id, msg.content, name]);
		}
	};
	await testAlias("claude-opus-5-5", "claude1", "/v1/messages", "messages", "anthropic-messages", "claude1");
	await testAlias("gpt-6-astra", "auto", "/v1/responses", "responses", "openai-responses");
	await testAlias("gpt-6-astra", "auto", undefined, "chat", "openai-completions");

	const cname = "claude-opus-5-5";
	const orig = { id: `claude1/${cname}`, owned_by: "claude1", native_endpoints: ["/v1/messages"] };
	for (const method of ["stream", "streamSimple"] as const) {
		fx.stubJson({ data: [orig] });
		const p = createMagpieProvider({});
		await fx.ref(p);
		const saved = p.getModels().find((m) => m.id === cname)!;
		const alt = { ...orig, id: `claude2/${cname}`, owned_by: "claude2" };
		for (const data of [[alt], [{ ...orig, owned_by: "claude2" }], [orig, alt]]) {
			fx.stubJson({ data }), await fx.ref(p), delegates.messages[method].mockClear();
			expect(() => p[method](saved, ctx0())).toThrow(MagpieAliasRouteError);
			expect(delegates.messages[method]).not.toHaveBeenCalled();
		}
		fx.stubJson({ data: [alt] }), await fx.ref(p);
		const rebound = p.getModels().find((m) => m.id === cname)!;
		const prior = fx.assistantMessage({ model: orig.id, api: "anthropic-messages", timestamp: 0 });
		expect(() => p[method](rebound, ctx0([prior]))).toThrow(/Start a new session/);
		expect(delegates.messages[method]).not.toHaveBeenCalled();

		fx.stubJson({ data: [orig, { ...orig, id: cname }] }), await fx.ref(p);
		const [bare, context] = [p.getModels().find((m) => m.id === cname)!, ctx0()];
		delegates.messages[method].mockReturnValue((async function* () {})());
		await fx.drain(p[method](bare, context));
		expect(delegates.messages[method]).toHaveBeenLastCalledWith(bare, context, undefined);
		expect(delegates.messages[method].mock.lastCall![0].id).toBe(cname);
	}
});
