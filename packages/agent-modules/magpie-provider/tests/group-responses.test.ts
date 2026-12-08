import { InMemoryCredentialStore, normalizeContext } from "@earendil-works/pi-ai";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";

vi.mock("../catalog-pricing.ts", async (o) => ({ ...(await o<object>()), loadModelsDevPricing: async () => undefined }));

import { registerMagpieFast } from "../fast.ts";
import { createMagpieProvider, parseModels, readConfig } from "../index.ts";
import { withResponsesToolStrict } from "../streams.ts";
import * as fx from "./helpers/fixtures.ts";

const origin = "https://gateway.example";
const name = "gpt-6-luna";
const group = { id: `auto/${name}`, owned_by: "remote", context_window: 64000, max_output_tokens: 2048, reasoning_levels: ["high"] };
const concrete = { id: `remote/codex/${name}`, owned_by: "remote", native_endpoints: ["/v1/responses"], context_window: 272000 };
const parse = (data: unknown[], o = origin) => parseModels({ data }, o);
const temp = fx.useTempAgentDir("magpie-transport-");

it("routes uniform groups to Responses, preserves strict flags, and sends priority tier via real Responses delegate", async () => {
	for (const advertised of [false, true]) {
		const extra = advertised ? [{ ...group, id: name }] : [];
		const ms = parse([group, concrete, { ...concrete, id: `codex/${name}`, owned_by: "codex" }, ...extra]);
		for (const id of [group.id, name]) {
			const m = ms.find((x) => x.id === id)!;
			const exp = { api: "openai-responses", baseUrl: `${origin}/v1`, contextWindow: 64000, maxTokens: 2048 };
			const rExp = { thinkingLevelMap: { high: "high", max: null }, magpieRoute: { canonicalId: group.id, group: true } };
			expect(m).toMatchObject({ ...exp, ...rExp });
			expect([m.compat, m.magpieAliasTarget]).toEqual([undefined, id === name && !advertised ? group.id : undefined]);
		}
	}
	const apiOf = (rows: unknown[]) => parse(rows).find((m) => m.id === name)?.api;
	const mkC = (id: string, ep?: string) => ({ ...concrete, id, ...(ep ? { native_endpoints: [ep] } : {}) });
	for (const id of ["", "remote/gpt-other", "remote/GPT-6-luna", `group/${name}`])
		expect(apiOf(id ? [group, mkC(id)] : [group])).toBe("openai-completions");
	const nu2 = [mkC(`chat/${name}`, "/v1/chat/completions"), mkC(`messages/${name}`, "/v1/messages"), { id: `unknown/${name}` }];
	for (const r of nu2) expect(apiOf([group, concrete, r])).toBe("openai-completions");
	expect(apiOf([{ ...group, native_endpoints: ["/v1/chat/completions"] }, concrete])).toBe("openai-completions");
	expect(apiOf([{ ...group, native_endpoints: ["/v1/messages"] }, concrete])).toBe("anthropic-messages");
	expect(apiOf([{ id: name }, { ...concrete, id: "remote/other", display_name: name }])).toBe("openai-completions");
	let rows: unknown[] = [group, concrete];
	fx.stubFetch(async () => Response.json({ data: rows }));
	const p = createMagpieProvider({ MAGPIE_BASE_URL: origin, MAGPIE_API_KEY: "fixture-key" });
	const chkRef = async (next: unknown[], api: string) => (
		(rows = next), await fx.ref(p), expect(p.getModels().find((m) => m.id === name)?.api).toBe(api)
	);
	await chkRef([group, concrete], "openai-responses");
	await chkRef([group, concrete, { id: `unknown/${name}` }], "openai-completions");
	await chkRef([group, concrete], "openai-responses");
	const unchanged = { model: "gpt-6.1-terra", tools: [{ type: "function", name: "strict_fn", strict: true }, { type: "web_search" }] };
	expect(withResponsesToolStrict(unchanged)).toBe(unchanged);
	const fn = (n: string, extra?: Record<string, unknown>) => ({ type: "function", name: n, ...extra });
	const ns = (t: unknown) => ({ type: "namespace", name: "functions", tools: [t] });
	const addT = (t: unknown) => [
		{ type: "additional_tools", role: "developer", tools: [t] },
		{ role: "user", content: "hi" },
	];
	const t0 = fn("relay_send", { parameters: { type: "object" } });
	const tools = [t0, fn("kept_true", { strict: true }), ns(fn("nested"))];
	const expT = [{ ...t0, strict: false }, fn("kept_true", { strict: true }), ns(fn("nested", { strict: false }))];
	const resStrict = withResponsesToolStrict({ model: "gpt-6.1-terra", tools, input: addT(fn("loaded")) });
	expect(resStrict).toEqual({ model: "gpt-6.1-terra", tools: expT, input: addT(fn("loaded", { strict: false })) });

	const usage = { input_tokens: 1, output_tokens: 0, total_tokens: 1 };
	const done = { type: "response.completed", response: { id: "response-1", status: "completed", output: [], usage } };
	const properties = { to: { type: "string" }, room: { type: "string" }, text: { type: "string" } };
	const parameters = { type: "object", properties, required: ["text"] };
	const msg = { role: "user" as const, content: "Hi", timestamp: 0 };
	const tSpec = [
		{
			name: "relay_send",
			description: "Send",
			parameters: parameters as unknown as NonNullable<Parameters<typeof normalizeContext>[0]["tools"]>[number]["parameters"],
		},
	];
	const context = normalizeContext({ messages: [msg], tools: tSpec });
	for (const advertised of [false, true]) {
		fx.stubJson({ data: [group, concrete, ...(advertised ? [{ ...group, id: name }] : [])] });
		const prov = createMagpieProvider({ MAGPIE_BASE_URL: origin, MAGPIE_API_KEY: "fixture-key" });
		await fx.ref(prov);
		const model = prov.getModels().find((m) => m.id === name)!;
		const [reqs, seen] = [[] as Request[], [] as unknown[]];
		const mockedFetch: typeof fetch = async (i, init) => (
			reqs.push(new Request(i, init)), fx.sseResponse(`event: response.completed\ndata: ${JSON.stringify(done)}\n\n`)
		);
		for (const method of ["stream", "streamSimple"] as const) {
			const onPayload = (pl: unknown) => (seen.push(pl), { ...(pl as Record<string, unknown>), service_tier: "priority" });
			const opts = { apiKey: "fixture-key", fetch: mockedFetch, maxRetries: 0, serviceTier: "priority" as const, onPayload };
			const res = await prov[method](model, context, opts).result();
			expect(res.stopReason, res.errorMessage).toBe("stop");
			expect([reqs.at(-1)!.url, res.model]).toEqual([`${origin}/v1/responses`, name]);
			const expT0 = [{ type: "function", name: "relay_send", strict: false, parameters }];
			expect(await reqs.at(-1)!.json()).toMatchObject({ model: advertised ? name : group.id, service_tier: "priority", tools: expT0 });
		}
		expect(seen).toHaveLength(2);
		for (const pl of seen) expect(pl).toMatchObject({ tools: [{ name: "relay_send", strict: false }] });
	}
});

it("sends session affinity and pairs saved auth with stale endpoints for chat and messages", async () => {
	const r1 = ["/v1/chat/completions", "chat-model", fx.chatSse("Hello", "chat-model")] as const;
	const r2 = ["/v1/messages", "claude-sonnet-4-6", fx.messagesSse("Hello", "claude-sonnet-4-6")] as const;
	const ctx = fx.msgCtx();
	for (const method of ["stream", "streamSimple"] as const) {
		for (const [endpoint, id, sse] of [r1, r2]) {
			const unexpected = fx.stubReject("Unexpected network request");
			const reqs: Request[] = [];
			const mockedFetch: typeof fetch = vi.fn(async (i, init) => (reqs.push(new Request(i, init)), fx.sseResponse(sse)));
			const cfg = readConfig({});
			const [model] = parse([{ id, native_endpoints: [endpoint] }], cfg.origin);
			const optsA = { apiKey: "test-key", sessionId: "magpie-session-123", cacheRetention: "short" as const };
			const res1 = await createMagpieProvider({})
				[method](model, ctx, { ...optsA, fetch: mockedFetch, maxRetries: 0 })
				.result();
			expect(res1.stopReason, res1.errorMessage).toBe("stop");
			expect(res1.content).toContainEqual(expect.objectContaining({ type: "text", text: "Hello" }));
			const u0 = new URL(reqs[0].url);
			expect([u0.origin, u0.pathname, reqs[0].headers.get("x-session-affinity")]).toEqual([cfg.origin, endpoint, "magpie-session-123"]);
			if (endpoint === "/v1/chat/completions") {
				const h = reqs[0].headers;
				expect([h.get("session_id"), h.get("x-client-request-id")]).toEqual(["magpie-session-123", "magpie-session-123"]);
			} else expect(model.compat).toEqual({ sendSessionAffinityHeaders: true, forceAdaptiveThinking: true });
			const credentials = new InMemoryCredentialStore();
			const saved = { type: "api_key" as const, key: "new-key", env: { MAGPIE_BASE_URL: "https://new.example" } };
			await credentials.modify("magpie", async () => saved);
			const rt = await fx.createRuntime(temp.dir, { credentials });
			rt.registerNativeProvider(createMagpieProvider({}));
			const [stale] = parse([{ id, native_endpoints: [endpoint] }], "https://old.example");
			const spies = { onPayload: vi.fn(), onResponse: vi.fn(), onProviderStreamEvent: vi.fn() };
			const res2 = await rt[method](stale, ctx, { fetch: mockedFetch, maxRetries: 0, ...spies }).result();
			expect(res2.stopReason, res2.errorMessage).toBe("stop");
			const u1 = new URL(reqs[1].url);
			expect([u1.origin, u1.pathname]).toEqual(["https://new.example", endpoint]);
			const isMsg = endpoint === "/v1/messages";
			expect(reqs[1].headers.get(isMsg ? "x-api-key" : "authorization")).toBe(isMsg ? "new-key" : "Bearer new-key");
			expect(stale.baseUrl).toContain("old.example");
			for (const spy of Object.values(spies)) expect(spy).toHaveBeenCalled();
			expect(unexpected).not.toHaveBeenCalled();
		}
	}
});

it("preserves service tiers, gates /fast priority by branch/catalog/model, and rejects unsupported models", () => {
	const [local, tier] = ["http://127.0.0.1:3425", [{ id: "priority", name: "Fast" }]];
	const r1 = { id: "auto/gpt-6.1-terra", service_tiers: tier };
	const models = parse([r1, { id: "codex/gpt-6.1-terra", native_endpoints: ["/v1/responses"], service_tiers: tier }], local);
	for (const id of ["auto/gpt-6.1-terra", "gpt-6.1-terra", "codex/gpt-6.1-terra"])
		expect(models.find((m) => m.id === id)).toMatchObject({ api: "openai-responses", magpieServiceTiers: ["priority"] });
	const dedup = parse([{ id: "other", service_tiers: ["priority", { id: "priority" }, null, { id: 5 }] }], local);
	expect(dedup[0].magpieServiceTiers).toEqual(["priority"]);

	const selected = models.find((m) => m.id === "gpt-6.1-terra")!;
	const session = SessionManager.inMemory();
	const anchor = session.appendMessage({ role: "user", content: "hello", timestamp: 0 });
	const { pi, handlers, commands } = fx.createMockPi({ appendEntry: (t: string, d: unknown) => session.appendCustomEntry(t, d) });
	registerMagpieFast(pi);
	const reg = { getAll: () => models };
	const ctx = { model: selected, modelRegistry: reg, sessionManager: session, ui: { notify: vi.fn() } } as unknown as ExtensionContext;
	const cmd = (args: string) => commands.get("fast")!.handler(args, ctx);
	const req = (payload: unknown) => handlers.get("before_provider_request")![0]!({ payload }, ctx);
	const payload = { model: "auto/gpt-6.1-terra", input: [{ role: "user", content: "hello" }] };

	expect(req(payload)).toBeUndefined(), cmd("on");
	const onLeaf = session.getLeafId()!;
	expect(req(payload)).toEqual({ ...payload, service_tier: "priority" });
	expect([req({ ...payload, model: "another-model" }), req(null), "service_tier" in payload]).toEqual([undefined, undefined, false]);
	for (const patch of [{ provider: "other" }, { api: "anthropic-messages" as const }])
		(ctx.model = { ...selected, ...patch }), expect(req(payload)).toBeUndefined();
	ctx.model = selected;
	const idx = models.findIndex((m) => m.id === selected.id);
	const savedModel = models[idx];
	(models[idx] = { ...savedModel, magpieServiceTiers: [] }), expect(req(payload)).toBeUndefined(), (models[idx] = savedModel);
	cmd("off"), expect(req(payload)).toBeUndefined();
	session.branch(onLeaf), expect(req(payload)).toMatchObject({ service_tier: "priority" });
	session.branch(anchor), expect(req(payload)).toBeUndefined();
	models.splice(0), cmd("on");
	expect(ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("advertises priority"), "warning");
	expect(session.getBranch().some((e) => e.type === "custom" && e.customType !== "pi-extensions.command")).toBe(false);
});
