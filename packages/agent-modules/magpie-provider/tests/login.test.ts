import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../catalog-pricing.ts", async (o) => ({ ...(await o<object>()), loadModelsDevPricing: async () => undefined }));

import type { ApiKeyCredential, AuthPrompt, Model, Provider } from "@earendil-works/pi-ai";
import { createModels, getCurrentTools, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type AgentSession, createMcpExtension, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import magpie, { createMagpieProvider, isPlainRemote, parseModels } from "../index.ts";
import { MAGPIE_SEARCH_SERVER, magpieSearchConfig } from "../mcp.ts";
import { assertNativeCatalog } from "../models-config.ts";
import * as fx from "./helpers/fixtures.ts";

const nativeFetch = globalThis.fetch;
const saved: ApiKeyCredential = { type: "api_key", key: "saved-secret", env: { MAGPIE_BASE_URL: "https://saved.example" } };
const ambient = { MAGPIE_BASE_URL: "https://ambient.example", MAGPIE_API_KEY: "ambient-secret" };
const authContext = { env: async () => undefined, fileExists: async () => false };
const temp = fx.useTempAgentDir("magpie-login-", { ...ambient, PI_OFFLINE: "0" });
const modelsPath = () => join(temp.dir, "models.json");
const writeModelsCfg = (m: unknown) => writeFileSync(modelsPath(), JSON.stringify({ providers: { magpie: m } }));
const mkRuntime = (store = "catalog.json") =>
	fx.createRuntime(undefined, { modelsPath: modelsPath(), modelsStorePath: join(temp.dir, store) });
const mockJson = (body: unknown) => vi.mocked(fetch).mockImplementation(async () => Response.json(body));
const mkPrompt = (u: string, k: string) => vi.fn<(p: AuthPrompt) => Promise<string>>().mockResolvedValueOnce(u).mockResolvedValueOnce(k);
const uiOf = (url: string, key: string) => ({ prompt: mkPrompt(url, key), notify: vi.fn() });
async function setup(env: NodeJS.ProcessEnv = ambient) {
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("magpie", async () => saved);
	const [models, provider] = [createModels({ credentials, authContext }), createMagpieProvider(env)];
	models.setProvider(provider);
	await models.refresh();
	vi.mocked(fetch).mockClear();
	return { credentials, models, provider, prev: provider.getModels() };
}
const loginFail = async (s: Awaited<ReturnType<typeof setup>>, ui: Parameters<typeof s.models.login>[2], match?: string) => {
	await expect(s.models.login("magpie", "api_key", ui)).rejects.toThrow(match);
	expect([await s.credentials.read("magpie"), s.provider.getModels()]).toEqual([saved, s.prev]);
};
async function startMcpServer() {
	const reqs: { method: string; path: string; headers: IncomingHttpHeaders; rpc?: string; params?: Record<string, unknown> }[] = [];
	const prop = (n: string) => (n === "web_fetch" ? { url: { type: "string" } } : { query: { type: "string" } });
	const mkTool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: prop(name) } });
	const toolList = ["web_search", "web_fetch", "unexpected_tool"].map(mkTool);
	const serverInfo = { name: "magpie-fixture", version: "1" };
	const initRes = { protocolVersion: "2025-03-26", capabilities: { tools: {}, resources: {} }, serverInfo };
	const srv = await fx.startHttpServer(async (req, res) => {
		const r: (typeof reqs)[number] = { method: req.method!, path: req.url!, headers: req.headers };
		reqs.push(r);
		if (req.url !== "/mcp/magpie/web-search") return void res.writeHead(404).end();
		if (req.method === "DELETE") return void res.writeHead(200).end();
		if (req.method !== "POST") return void res.writeHead(405).end();
		let text = "";
		for await (const chunk of req) text += chunk;
		const body = JSON.parse(text) as { id?: string | number; method: string; params?: Record<string, unknown> };
		[r.rpc, r.params] = [body.method, body.params];
		if (body.id === undefined) return void res.writeHead(202).end();
		const tc = { content: [{ type: "text", text: `fixture ${body.params?.name}` }] };
		const r1 = { initialize: initRes, "tools/list": { tools: toolList }, "resources/list": { resources: [] } };
		const replies: Record<string, unknown> = { ...r1, "resources/templates/list": { resourceTemplates: [] }, "tools/call": tc };
		res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "fixture-session" });
		res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: replies[body.method] ?? {} }));
	});
	return { reqs, origin: srv.origin, close: srv.close };
}

beforeEach(() => fx.stubJson({ data: [{ id: "old" }] }));

it("validates/stores login atomically, handles empty catalog/local defaults/missing keys, aborts, and plain-HTTP warnings", async () => {
	const [s0, ui] = [await setup(), uiOf("https://new.example/v1/", "new-secret")];
	const cred = await s0.models.login("magpie", "api_key", ui);
	expect(cred).toEqual({ type: "api_key", key: "new-secret", env: { MAGPIE_BASE_URL: "https://new.example" } });
	expect([await s0.credentials.read("magpie"), s0.provider.getModels()]).toEqual([cred, s0.prev]);
	expect(ui.prompt.mock.calls[0][0]).toMatchObject({ type: "text", placeholder: "https://saved.example" });
	expect(ui.prompt.mock.calls[1][0]).toEqual(expect.objectContaining({ type: "secret" }));
	expect(JSON.stringify(ui.prompt.mock.calls)).not.toContain("saved-secret");
	expect(ui.notify).toHaveBeenCalledWith(expect.objectContaining({ type: "progress" }));
	fx.expectAuthFetch("https://new.example/v1/models", "new-secret", false, { redirect: "error" });
	const expAuth = { auth: { apiKey: "new-secret", baseUrl: "https://new.example/v1" }, env: { MAGPIE_BASE_URL: "https://new.example" } };
	expect(await s0.models.getAuth("magpie")).toMatchObject(expAuth);
	await s0.models.refresh({ allowNetwork: false }), expect(s0.provider.getModels()).toEqual([]);
	const s2 = await setup();
	mockJson({ data: [] }), await s2.models.login("magpie", "api_key", uiOf("", "saved-secret"));
	expect([(await s2.models.refresh()).errors.has("magpie"), s2.provider.getModels()]).toEqual([true, s2.prev]);
	mockJson({ data: [{ id: "old" }] });
	for (const url of ["", "https://new.example"])
		await loginFail(await setup(), uiOf(url, ""), "MAGPIE_API_KEY"), expect(fetch).not.toHaveBeenCalled();
	const local = createMagpieProvider({ MAGPIE_API_KEY: "not-for-login" });
	const localCred = await local.auth.apiKey!.login!({ ...uiOf("", ""), signal: new AbortController().signal });
	expect(localCred).toEqual({ type: "api_key", key: "magpie-pi", env: { MAGPIE_BASE_URL: "http://127.0.0.1:3425" } });
	const s1 = await setup();
	vi.mocked(fetch).mockRejectedValue(new Error("new-secret"));
	await loginFail(s1, uiOf("https://new.example", "new-secret"), "Magpie model discovery failed");
	const c = new AbortController();
	const abortF = async (_u: unknown, init?: RequestInit) => (
		c.abort(), init?.signal?.throwIfAborted(), Response.json({ data: [{ id: "old" }] })
	);
	vi.mocked(fetch).mockImplementation(abortF);
	await loginFail(s1, { ...uiOf("https://new.example", "new-key"), signal: c.signal });
	mockJson({ data: [{ id: "old" }] });
	for (const step of [0, 1]) {
		const [s, ac] = [await setup(), new AbortController()];
		let calls = 0;
		const prompt = vi.fn(async () => (calls++ === step && ac.abort(), "https://new.example"));
		await loginFail(s, { prompt, notify: vi.fn(), signal: ac.signal });
		expect([vi.mocked(fetch).mock.calls.length, prompt.mock.calls.length]).toEqual([0, step + 1]);
	}
	const sWarn = await setup();
	const [order, replies] = [[] as string[], ["http://remote.example:3425", "remote-secret"]];
	const prompt = vi.fn(async (p: AuthPrompt) => (order.push(`prompt:${p.type}`), replies.shift()!));
	const notify = vi.fn((e: { type: string }) => order.push(`notify:${e.type}`));
	vi.mocked(fetch).mockImplementation(async () => (order.push("fetch"), Response.json({ data: [{ id: "old" }] })));
	const warnCred = await sWarn.models.login("magpie", "api_key", { prompt, notify });
	expect(warnCred).toEqual({ type: "api_key", key: "remote-secret", env: { MAGPIE_BASE_URL: "http://remote.example:3425" } });
	expect(notify).toHaveBeenCalledWith({ type: "info", message: expect.stringMatching(/plain HTTP.*unencrypted/i) });
	expect(order).toEqual(["prompt:text", "notify:info", "prompt:secret", "notify:progress", "fetch"]);
	const noWarn = "https://remote.example|remote-secret,http://127.0.0.1:3425|,http://localhost:3425|,http://[::1]:3425|";
	for (const [url, key] of noWarn.split(",").map((x) => x.split("|"))) {
		const u = uiOf(url, key);
		await (await setup()).models.login("magpie", "api_key", u);
		expect(u.notify).not.toHaveBeenCalledWith(expect.objectContaining({ type: "info" }));
		expect(u.notify).toHaveBeenCalledWith(expect.objectContaining({ type: "progress" }));
	}
	for (const o of "http://remote.example:3425|http://127.evil.example|http://localhost.example".split("|"))
		expect(isPlainRemote(o)).toBe(true);
	const okO = "https://remote.example|http://127.0.0.1:3425|http://127.0.0.2:3425|http://localhost:3425|http://[::1]:3425";
	for (const o of okO.split("|")) expect(isPlainRemote(o)).toBe(false);
});

it("scopes refresh, key rotation, logout, missing-key remotes, and startup auth.json loading", async () => {
	const s1 = await setup();
	await s1.models.refresh();
	fx.expectAuthFetch("https://saved.example/v1/models", "saved-secret", true);
	await s1.credentials.modify("magpie", async () => ({ type: "api_key", key: "legacy-key" }));
	await s1.models.refresh();
	fx.expectAuthFetch("https://ambient.example/v1/models", "legacy-key", true);
	for (const allowNetwork of [true, false]) {
		const s = await setup();
		await s.models.logout("magpie");
		fx.stubReject();
		await s.models.refresh({ allowNetwork });
		expect(s.provider.getModels()).toEqual([]);
		expect(await s.models.getAuth("magpie")).toMatchObject({ auth: { apiKey: "ambient-secret", baseUrl: "https://ambient.example/v1" } });
		if (!allowNetwork) expect(fetch).not.toHaveBeenCalled();
	}
	fx.stubJson({ data: [{ id: "old" }] });
	const sRot = await setup();
	await sRot.credentials.modify("magpie", async () => ({ ...saved, key: "rotated" }));
	fx.stubReject();
	await sRot.models.refresh();
	expect(sRot.provider.getModels()).toEqual([]);
	fx.stubJson({ data: [{ id: "old" }] });
	const sLoc = await setup({});
	await sLoc.models.logout("magpie"), await sLoc.models.refresh({ allowNetwork: false });
	expect([sLoc.provider.getModels(), vi.mocked(fetch).mock.calls.length]).toEqual([[], 0]);
	expect(await sLoc.models.getAuth("magpie")).toMatchObject({ auth: { apiKey: "magpie-pi", baseUrl: "http://127.0.0.1:3425/v1" } });
	const noKeyCreds = new InMemoryCredentialStore();
	await noKeyCreds.modify("magpie", async () => ({ type: "api_key", env: saved.env }));
	for (const [credentials, env] of [
		[noKeyCreds, {}],
		[undefined, { MAGPIE_BASE_URL: "https://unconfigured.example" }],
	] as const) {
		const m = createModels({ credentials, authContext });
		m.setProvider(createMagpieProvider(env));
		expect(await m.getAuth("magpie")).toBeUndefined(), await m.refresh(), expect(fetch).not.toHaveBeenCalled();
	}
	const authPath = join(temp.dir, "auth.json");
	for (const offline of [false, true]) {
		vi.mocked(fetch).mockClear();
		const contents = JSON.stringify({ magpie: saved, unrelated: { type: "api_key", key: "!must-not-execute" } });
		writeFileSync(authPath, contents), vi.stubEnv("PI_OFFLINE", offline ? "1" : "0");
		const { pi, registerProvider } = fx.createMockPi();
		await magpie(pi);
		const p = registerProvider.mock.calls[0][0] as Provider;
		expect(readFileSync(authPath, "utf8")).toBe(contents);
		if (offline) expect(fetch).not.toHaveBeenCalled();
		else fx.expectAuthFetch("https://saved.example/v1/models", "saved-secret"), expect(p.getModels()[0].id).toBe("old");
		const m = createModels({ authContext });
		m.setProvider(p), await m.refresh({ allowNetwork: false }), expect(p.getModels()).toEqual([]);
		expect(await m.getAuth("magpie")).toMatchObject({ auth: { apiKey: "ambient-secret", baseUrl: "https://ambient.example/v1" } });
	}
	rmSync(authPath);
	const { pi } = fx.createMockPi();
	await magpie(pi);
	writeFileSync(authPath, JSON.stringify({ magpie: { ...saved, env: { MAGPIE_BASE_URL: "https://secret@host/path" } } }));
	await expect(magpie(pi)).rejects.toThrow("MAGPIE_BASE_URL");
});

describe("models.json single-owner guard and raw credential provenance", () => {
	const REJECT = "Remove providers.magpie";
	beforeEach(
		() => (vi.stubEnv("PI_OFFLINE", undefined), vi.stubEnv("MAGPIE_BASE_URL", "http://127.0.0.1:3425"), vi.stubEnv("MAGPIE_API_KEY", "")),
	);
	const checkBlocked = async (rt: ModelRuntime, method: "stream" | "streamSimple", sel: Model<any>, orig: string, secret?: string) => {
		const r = await rt[method](sel, fx.msgCtx()).result();
		expect(r).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining(REJECT) });
		if (secret) expect(r.errorMessage).not.toContain(secret);
		expect([vi.mocked(fetch).mock.calls.length, readFileSync(modelsPath(), "utf8")]).toEqual([0, orig]);
	};

	it.each(["stream", "streamSimple"] as const)("blocks models.json catalog and overrides before %s can fetch", async (method) => {
		const [model] = parseModels({ data: [{ id: "claude-sonnet-4-6", native_endpoints: ["/v1/messages"] }] }, "https://gateway.example");
		writeModelsCfg({ apiKey: "configured-secret", models: [model] });
		const orig = readFileSync(modelsPath(), "utf8");
		const [rt1, p1] = [await mkRuntime(), createMagpieProvider({})];
		await fx.registerProviderAndSettle(rt1, p1), expect(p1.getModels()).toEqual([]);
		const rOff = await rt1.refresh({ providers: ["magpie"], allowNetwork: false });
		expect(rOff.errors.get("magpie")?.message).toContain(REJECT);
		const sel1 = rt1.getModel("magpie", model.id)!;
		expect(sel1).toBeDefined(), await checkBlocked(rt1, method, sel1, orig, "configured-secret");
		rmSync(modelsPath()), mockJson({ data: [{ id: "claude-sonnet-4-6", native_endpoints: ["/v1/messages"] }] });
		const [rt2, p2] = [await mkRuntime("catalog2.json"), createMagpieProvider({})];
		await fx.registerProviderAndSettle(rt2, p2), await rt2.refresh({ providers: ["magpie"] });
		const sel2 = rt2.getModel("magpie", "claude-sonnet-4-6")!;
		expect(sel2?.api).toBe("anthropic-messages");
		await rt2.setRuntimeApiKey("magpie", "changed-key"), fx.stubReject("gateway unavailable");
		expect([(await rt2.refresh({ providers: ["magpie"] })).errors.has("magpie"), p2.getModels()]).toEqual([true, []]);
		writeModelsCfg({ modelOverrides: { "claude-sonnet-4-6": { name: "Custom" } } });
		const orig2 = readFileSync(modelsPath(), "utf8");
		await rt2.refresh({ providers: ["magpie"], allowNetwork: false }), vi.mocked(fetch).mockClear();
		await checkBlocked(rt2, method, sel2, orig2);
	});

	it("rejects live/login additions, malformed JSON, every magpie value, and enforces raw provenance", async () => {
		const [rt, provider] = [await mkRuntime(), createMagpieProvider({})];
		await fx.registerProviderAndSettle(rt, provider), await rt.refresh({ providers: ["magpie"] }), vi.mocked(fetch).mockClear();
		writeModelsCfg({ api: "anthropic-messages", models: [{ id: "extra", baseUrl: "https://gateway.example" }] });
		expect((await rt.refresh({ providers: ["magpie"] })).errors.get("magpie")?.message).toContain("one configuration owner");
		const ui = { prompt: vi.fn(), notify: vi.fn(), signal: new AbortController().signal };
		const { pi, registerProvider } = fx.createMockPi();
		for (const p of [provider.auth.apiKey!.login!(ui), provider.auth.apiKey!.resolve({ ctx: authContext, signal: ui.signal }), magpie(pi)])
			await expect(p).rejects.toThrow(REJECT);
		expect([registerProvider.mock.calls.length, ui.prompt.mock.calls.length, vi.mocked(fetch).mock.calls.length]).toEqual([0, 0, 0]);
		rmSync(modelsPath());
		const prompt = vi.fn(async () => (writeModelsCfg({ models: [{ id: "extra" }] }), ""));
		await expect(createMagpieProvider({}).auth.apiKey!.login!({ prompt, notify: vi.fn(), signal: ui.signal })).rejects.toThrow(REJECT);
		expect(fetch).not.toHaveBeenCalled();
		const jsonc =
			'\uFEFF{ // note\n "providers": { "unrelated": { "apiKey": "https://key.example/a,}\\"//", "models": [], "modelOverrides": { "chat": { "name": "Custom", }, }, }, }, }';
		writeFileSync(modelsPath(), jsonc), expect(assertNativeCatalog).not.toThrow();
		writeFileSync(modelsPath(), jsonc.replace('"unrelated"', '"magpie"')), expect(assertNativeCatalog).toThrow(REJECT);
		const badA = [{}, null, false, 0, "", [], { api: "anthropic-messages" }, { models: [] }];
		const badB = [{ models: [{ id: "secret" }] }, { modelOverrides: { chat: { name: "Custom" } } }, { apiKey: "secret" }];
		for (const v of [...badA, ...badB]) writeModelsCfg(v), expect(assertNativeCatalog).toThrow(REJECT);
		rmSync(modelsPath()), expect(assertNativeCatalog).not.toThrow();
		writeFileSync(modelsPath(), '{"secret": "do-not-expose"');
		const err = fx.catchSync(assertNativeCatalog) as Error;
		expect([err.message.includes("Magpie cannot safely read models.json"), err.message.includes("do-not-expose")]).toEqual([true, false]);
		rmSync(modelsPath()), mkdirSync(modelsPath()), expect(assertNativeCatalog).toThrow("Magpie cannot safely read models.json");
		rmSync(modelsPath(), { recursive: true }), writeFileSync(modelsPath(), "/* unsupported by Pi */ {}");
		expect(assertNativeCatalog).toThrow("valid JSON"), rmSync(modelsPath());
		const p1 = createMagpieProvider({});
		const [off, net] = [{ allowNetwork: false }, { credential: { type: "api_key" as const, key: "effective-secret" } }];
		await fx.ref(p1, off), await fx.ref(p1, net), fx.expectAuthFetch("http://127.0.0.1:3425/v1/models", "effective-secret", true);
		const prev = p1.getModels();
		expect(prev).toHaveLength(1), fx.stubReject(), await fx.ref(p1, off), expect(p1.getModels()).toBe(prev);
		await expect(fx.ref(p1, net)).rejects.toThrow("Magpie model discovery failed"), expect(p1.getModels()).toBe(prev);
		vi.mocked(fetch).mockClear(), await fx.ref(p1, off);
		expect([p1.getModels(), vi.mocked(fetch).mock.calls.length]).toEqual([prev, 0]);
		await expect(fx.ref(p1, { credential: { type: "api_key", key: "changed-key" } })).rejects.toThrow();
		expect(p1.getModels()).toEqual([]);
		fx.stubJson({ data: [{ id: "chat" }] });
		const p2 = createMagpieProvider({});
		await fx.ref(p2, off), await fx.ref(p2);
		const prev2 = p2.getModels();
		await fx.ref(p2, { allowNetwork: false, credential: { type: "api_key", key: "rejected-key" }, publish: async () => false });
		await fx.ref(p2, off), expect(p2.getModels()).toBe(prev2);
		const credentials = new InMemoryCredentialStore();
		const [m, p3] = [createModels({ credentials }), createMagpieProvider({})];
		m.setProvider(p3), await m.refresh(), await credentials.modify("magpie", async () => ({ type: "api_key", key: "magpie-pi" }));
		await m.refresh({ allowNetwork: false }), expect(p3.getModels()).toEqual([]);
		await m.refresh(), await m.logout("magpie"), await m.refresh({ allowNetwork: false }), expect(p3.getModels()).toEqual([]);
	});
});

it("escapes MCP headers, registers saved startup MCP once, syncs login/logout, and activates native search/fetch", async () => {
	const cfg = magpieSearchConfig({ origin: "https://saved.example", apiKey: `!never-run \${SECRET} $KEY $$ $! trailing$` });
	const expHdr = { Authorization: `Bearer !never-run $\${SECRET} $$KEY $$$$ $$! trailing$$` };
	const expTe = { web_search: "direct", web_fetch: "direct" };
	expect(cfg).toEqual({ url: "https://saved.example/mcp/magpie/web-search", headers: expHdr, exposure: "hidden", toolExposure: expTe });
	expect(cfg).not.toHaveProperty("auth");
	for (const bad of ["private\nkey", "private\rkey", "private\0key", "private🔑"]) {
		const err = fx.catchSync(() => magpieSearchConfig({ origin: "https://saved.example", apiKey: bad })) as Error;
		expect(err.message).toContain("Magpie MCP authorization header is invalid; check the saved API key.");
		expect([String(err).includes("private"), "cause" in err]).toEqual([false, false]);
	}
	const refOff = (p: Provider, o: Parameters<typeof fx.refreshCtx>[0] = {}) => fx.ref(p, { allowNetwork: false, ...o });
	const savedMcp: ApiKeyCredential = { type: "api_key", key: "saved-key", env: { MAGPIE_BASE_URL: "https://saved.example" } };
	for (const offline of [true, false]) {
		fx.stubJson({ data: [{ id: "test" }] });
		writeFileSync(join(temp.dir, "auth.json"), JSON.stringify({ magpie: savedMcp }));
		vi.stubEnv("PI_OFFLINE", offline ? "1" : "0");
		const { pi, registerMcpServer, unregisterMcpServer } = fx.createMockPi();
		await magpie(pi);
		const expCfg = magpieSearchConfig({ origin: "https://saved.example", apiKey: "saved-key" });
		expect(registerMcpServer).toHaveBeenCalledExactlyOnceWith(MAGPIE_SEARCH_SERVER, expCfg);
		const gotFiles = [unregisterMcpServer.mock.calls.length, readdirSync(temp.dir), vi.mocked(fetch).mock.calls.length];
		expect(gotFiles).toEqual([0, ["auth.json"], offline ? 0 : 1]);
		const pub = vi.fn();
		const p = createMagpieProvider(ambient, pub);
		await refOff(p, { credential: savedMcp }), await refOff(p, { credential: savedMcp, allowNetwork: true });
		const prev = p.getModels();
		await refOff(p, { credential: { ...savedMcp, env: { ...savedMcp.env } } });
		expect([pub.mock.calls.length, p.getModels()]).toEqual([1, prev]);
		const rot = { ...savedMcp, key: "rotated", env: { MAGPIE_BASE_URL: "https://new.example" } };
		fx.stubReject("secret failure");
		const pend = refOff(p, { credential: rot, allowNetwork: offline });
		if (offline) await expect(pend).rejects.toThrow("Magpie model discovery failed");
		else await pend;
		const calls = [[{ origin: "https://saved.example", apiKey: "saved-key" }], [{ origin: "https://new.example", apiKey: "rotated" }]];
		expect([p.getModels(), pub.mock.calls]).toEqual([[], calls]);
		await refOff(p), expect(pub).toHaveBeenLastCalledWith(undefined);
		await refOff(p), expect(pub).toHaveBeenCalledTimes(3);
	}
	fx.stubJson({ data: [{ id: "test" }] });
	for (const env of [{}, ambient]) {
		const pub = vi.fn();
		const p = createMagpieProvider(env, pub);
		await refOff(p), await refOff(p, { allowNetwork: true });
		expect([p.getModels().length, pub.mock.calls.length]).toEqual([1, 0]);
	}
	const pub = vi.fn();
	const p = createMagpieProvider({}, pub);
	await refOff(p, { credential: savedMcp }), await refOff(p, { credential: savedMcp, allowNetwork: true });
	const [prev, rot] = [p.getModels(), { ...savedMcp, key: "new" }];
	for (const allowNetwork of [false, true]) {
		await refOff(p, { credential: rot, allowNetwork, publish: async () => false });
		await refOff(p, { allowNetwork, publish: async () => false });
	}
	expect([pub.mock.calls.length, p.getModels()]).toEqual([1, prev]);
	await refOff(p, { credential: rot });
	expect(pub).toHaveBeenLastCalledWith({ origin: "https://saved.example", apiKey: "new" });
	await refOff(p, { credential: { type: "api_key", env: savedMcp.env } });
	expect(pub).toHaveBeenLastCalledWith(undefined);

	vi.stubEnv("PI_OFFLINE", undefined);
	const setupMcp = async () => {
		const [credentials, publish] = [new InMemoryCredentialStore(), vi.fn()];
		const runtime = await fx.createRuntime(undefined, { credentials });
		await fx.registerProviderAndSettle(runtime, createMagpieProvider(ambient, publish));
		return { credentials, publish, runtime, ui: () => uiOf("https://login.example/v1", "login-key") };
	};
	const m1 = await setupMcp();
	const origMod = m1.credentials.modify.bind(m1.credentials);
	vi.spyOn(m1.credentials, "modify").mockImplementation(async (...a) => {
		expect(m1.publish).not.toHaveBeenCalled();
		const r = await origMod(...a);
		return (expect(m1.publish).not.toHaveBeenCalled(), r);
	});
	vi.mocked(fetch).mockClear();
	await m1.runtime.login("magpie", "api_key", m1.ui());
	expect(m1.publish).toHaveBeenCalledExactlyOnceWith({ origin: "https://login.example", apiKey: "login-key" });
	const gotM1 = [await m1.credentials.read("magpie"), vi.mocked(fetch).mock.calls.length];
	expect(gotM1).toEqual([expect.objectContaining({ key: "login-key" }), 1]);
	await m1.runtime.refresh({ providers: ["magpie"], allowNetwork: true });
	expect(m1.publish).toHaveBeenCalledTimes(1);
	await m1.runtime.logout("magpie");
	expect(m1.publish).toHaveBeenLastCalledWith(undefined);
	expect(await m1.runtime.getAuth("magpie")).toMatchObject({ auth: { apiKey: "ambient-secret" } });
	await m1.runtime.refresh({ providers: ["magpie"], allowNetwork: true });
	expect(m1.publish).toHaveBeenCalledTimes(2);
	const m2 = await setupMcp();
	for (let i = 0; i < 2; i++) {
		await m2.runtime.refresh({ providers: ["magpie"], allowNetwork: true });
		expect([m2.runtime.getModels("magpie").length, m2.publish.mock.calls.length]).toEqual([1, 0]);
	}
	for (const failure of ["validation", "cancelled", "persistence"] as const) {
		const [sf, c] = [await setupMcp(), new AbortController()];
		if (failure === "validation") vi.mocked(fetch).mockRejectedValueOnce(new Error("private"));
		if (failure === "cancelled") c.abort();
		if (failure === "persistence") vi.spyOn(sf.credentials, "modify").mockRejectedValueOnce(new Error("storage unavailable"));
		await expect(sf.runtime.login("magpie", "api_key", { ...sf.ui(), signal: c.signal })).rejects.toThrow();
		expect([await sf.credentials.read("magpie"), sf.publish.mock.calls.length]).toEqual([undefined, 0]);
	}

	rmSync(join(temp.dir, "auth.json"), { force: true });
	const [srv, apiKey] = [await startMcpServer(), `literal-\${SHOULD_NOT_EXPAND}`];
	let session: AgentSession | undefined;
	try {
		vi.stubEnv("PI_OFFLINE", "1"), vi.stubEnv("MAGPIE_BASE_URL", srv.origin);
		vi.stubEnv("MAGPIE_API_KEY", "ambient-unused"), vi.stubEnv("SHOULD_NOT_EXPAND", "wrong-key");
		fx.stubFetch(async (i: Parameters<typeof fetch>[0], init?: RequestInit) =>
			String(i) === `${srv.origin}/v1/models` ? Response.json({ data: [{ id: "test" }] }) : nativeFetch(i, init),
		);
		const faux = fauxProvider({ api: "openai-responses", provider: "test", models: [{ id: "test" }] });
		const mcpCfg = { loadConfig: () => ({ servers: [], errors: [], autoEnableCodemode: false }), logPath: join(temp.dir, "mcp.log") };
		const exts = [async (pi: any) => (await magpie(pi), pi.registerProvider(faux.provider)), createMcpExtension(mcpCfg)];
		const sessOpts = { cwd: temp.dir, agentDir: temp.dir, model: faux.getModel("test")!, extensionFactories: exts };
		const res = await fx.createMagpieTestSession(sessOpts);
		session = res.session;
		expect(srv.reqs).toEqual([]);
		await res.modelRuntime.login("magpie", "api_key", uiOf(srv.origin, apiKey));
		const tools = ["mcp__magpie_web_search__web_search", "mcp__magpie_web_search__web_fetch"];
		const isMcp = (t: { name: string }) => t.name.startsWith("mcp__");
		const mcpTools = (c: { messages: any[] }) =>
			getCurrentTools(c.messages)
				.filter(isMcp)
				.map((t) => t.name)
				.sort();
		const turn1 = (ctx: { messages: any[] }) => (
			expect(mcpTools(ctx)).toEqual([...tools].sort()), fauxAssistantMessage([fauxToolCall(tools[0]!, { query: "fixture search" })])
		);
		const turn2 = fauxAssistantMessage([fauxToolCall(tools[1]!, { url: "https://example.com" })]);
		faux.setResponses([turn1, turn2, fauxAssistantMessage("done")]);
		await session.prompt("Search and fetch the fixture");
		expect(srv.reqs.filter((r) => r.rpc === "tools/call").map((r) => r.params?.name)).toEqual(["web_search", "web_fetch"]);
		expect([srv.reqs.length > 0, srv.reqs.every((r) => r.headers.authorization === `Bearer ${apiKey}`)]).toEqual([true, true]);
		await expect(readFile(join(temp.dir, "mcp.json"))).rejects.toMatchObject({ code: "ENOENT" });
		await res.modelRuntime.logout("magpie");
		faux.setResponses([(ctx) => (expect(mcpTools(ctx)).toEqual([]), fauxAssistantMessage("logged out"))]);
		await session.prompt("Confirm search tools were withdrawn");
		expect(res.resourceLoader.getExtensions().runtime.mcpServers.list()).toEqual([]);
	} finally {
		await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session?.dispose();
		await srv.close();
	}
}, 15_000);
