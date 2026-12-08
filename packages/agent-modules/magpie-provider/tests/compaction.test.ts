import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("../catalog-pricing.ts", async (o) => ({ ...(await o<object>()), loadModelsDevPricing: async () => undefined }));

import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { COMPACTION_CONFIG_FILE, loadMagpieCompactionConfig, registerMagpieCompaction } from "../compaction.ts";
import { parseModels } from "../index.ts";
import * as fx from "./helpers/fixtures.ts";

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
	const { pi, commands, emit } = fx.createMockPi();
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
	const replay = (payload: Record<string, unknown> = { input: [] }) => emit("before_provider_request", { payload }, ctx) as Promise<any>;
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
const events = [], commands = [], providers = [];
await ext({ registerProvider: p => providers.push(p), on: n => events.push(n), registerCommand: n => commands.push(n) });
assert.equal(providers[0].id, 'magpie');
assert.ok(events.includes('session_before_compact') && events.includes('before_provider_request') && commands.includes('magpie-native-compaction'));`;
	const extraEnv = { PI_OFFLINE: "1", MAGPIE_BASE_URL: "http://127.0.0.1:3425", MAGPIE_API_KEY: "", PI_CODING_AGENT_DIR: temp.dir };
	const args = ["--experimental-strip-types", "--input-type=module", "-e", script];
	expect(() =>
		execFileSync(process.execPath, args, { cwd: root, env: { ...process.env, ...extraEnv }, timeout: 15000, stdio: "pipe" }),
	).not.toThrow();
}, 20_000);
