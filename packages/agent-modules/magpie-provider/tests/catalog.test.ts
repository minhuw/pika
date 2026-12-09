import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../catalog-pricing.ts", async (o) => ({ ...(await o<object>()), loadModelsDevPricing: async () => undefined }));

import { InMemoryCredentialStore, normalizeContext, type Provider } from "@earendil-works/pi-ai";
import { type AgentSession, createMcpExtension, type ExtensionCommandContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { createAgentHostContext } from "../../host-context.ts";
import { sharedMagpieCatalogs } from "../catalog.ts";
import magpie, { createMagpieProvider, createModule as createMagpieModule, parseModels } from "../index.ts";
import * as fx from "./helpers/fixtures.ts";

const name = "claude-opus-5-5";
const source = { id: `contabo/claude/${name}`, owned_by: "contabo", native_endpoints: ["/v1/messages"] };
const env = { MAGPIE_BASE_URL: "http://127.0.0.1:3425", MAGPIE_API_KEY: "fixture-key" };
const temp = fx.useTempAgentDir("magpie-catalog-");
const provider = (scope = temp.dir, connection = env) =>
	createMagpieProvider(connection, undefined, undefined, undefined, sharedMagpieCatalogs(scope));
const deferredFetch = () => {
	const { promise, resolve } = fx.deferred<Response>();
	vi.mocked(fetch).mockImplementationOnce(() => promise);
	return (data: unknown[]) => resolve(Response.json({ data }));
};

describe("shared process-local catalogs", () => {
	beforeEach(() => fx.stubJson({ data: [source] }));

	it("shares catalogs by scope, detaches changed creds, publishes route changes, and blocks stale/refused/cancelled updates", async () => {
		const parent = provider();
		await fx.ref(parent);
		const [prev, child] = [parent.getModels(), provider()];
		expect([child !== parent, child.getModels() === prev]).toEqual([true, true]);
		await fx.ref(child, { allowNetwork: false });
		vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
		await expect(fx.ref(child)).rejects.toThrow("discovery failed");
		expect([parent.getModels(), child.getModels()]).toEqual([prev, prev]);
		const isoA = [provider(join(temp.dir, "other-agent")), provider(temp.dir, { ...env, MAGPIE_API_KEY: "other-key" })];
		const isoB = [provider(temp.dir, { ...env, MAGPIE_BASE_URL: "http://127.0.0.1:4000" }), createMagpieProvider(env)];
		for (const p of [...isoA, ...isoB]) expect(p.getModels()).toEqual([]);
		const cred = { type: "api_key" as const, key: env.MAGPIE_API_KEY };
		await fx.ref(child, { allowNetwork: false, credential: cred }), expect([child.getModels(), parent.getModels()]).toEqual([[], prev]);
		await fx.ref(child, { credential: cred });
		const [saved, another] = [child.getModels(), provider()];
		expect(saved).not.toBe(prev);
		await fx.ref(another, { allowNetwork: false, credential: cred }), expect(another.getModels()).toBe(saved);
		await fx.ref(child, { allowNetwork: false, credential: { ...cred, key: "rotated" } });
		expect([child.getModels(), another.getModels(), parent.getModels()]).toEqual([[], saved, prev]);
		const [p2, c2] = [provider(), provider()];
		vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [{ id: "rejected-model" }] }));
		await fx.ref(c2, { publish: async () => false }), expect(p2.getModels()).toBe(prev);
		const [rel1, ac] = [deferredFetch(), new AbortController()];
		const cancelled = fx.ref(c2, { signal: ac.signal });
		ac.abort(), rel1([{ id: "cancelled-model" }]), await expect(cancelled).rejects.toThrow("cancelled");
		expect([p2.getModels(), c2.getModels()]).toEqual([prev, prev]);
		const [rel2, stale] = [deferredFetch(), fx.ref(c2)];
		await fx.ref(c2, { allowNetwork: false, credential: { type: "api_key", key: "changed-key" } });
		rel2([{ id: "stale-model" }]), await stale, expect([c2.getModels(), p2.getModels()]).toEqual([[], prev]);
		const chkRoute = async (rows: unknown[], reason: RegExp) => {
			fx.stubJson({ data: [source] });
			const scope = join(temp.dir, String(reason));
			const [p, c] = [provider(scope), provider(scope)];
			await fx.ref(p);
			const alias = p.getModels().find((m) => m.id === name)!;
			fx.stubJson({ data: rows }), await fx.ref(c);
			for (const inst of [p, c])
				for (const m of ["stream", "streamSimple"] as const)
					expect(() => inst[m](alias, normalizeContext({ messages: [] }))).toThrow(reason);
			expect(p.getModels()).toBe(c.getModels());
		};
		await chkRoute([{ id: "unrelated" }], /target is missing/);
		await chkRoute([{ ...source, owned_by: "other" }], /metadata conflicts/);
		await chkRoute([source, { ...source, id: `other/${name}`, owned_by: "other" }], /competing sources/);
		for (const latest of ["success", "failure"] as const) {
			fx.stubJson({ data: [source] });
			const scope = join(temp.dir, latest);
			const [p, c] = [provider(scope), provider(scope)];
			await fx.ref(p);
			const [p0, rel] = [p.getModels(), deferredFetch()];
			const s = fx.ref(p);
			if (latest === "success") vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [{ id: "new-model" }] })), await fx.ref(c);
			else vi.mocked(fetch).mockRejectedValueOnce(new Error("offline")), await expect(fx.ref(c)).rejects.toThrow("discovery failed");
			rel([{ id: "stale-model" }]), await s;
			expect(p.getModels()).toBe(c.getModels());
			if (latest === "success") expect(fx.idsOf(p.getModels())).toEqual(["new-model"]);
			else expect(p.getModels()).toBe(p0);
		}
	});
});

describe("/magpie-refresh command", () => {
	beforeEach(() => {
		vi.stubEnv("PI_OFFLINE", "1"), vi.stubEnv("MAGPIE_BASE_URL", env.MAGPIE_BASE_URL), vi.stubEnv("MAGPIE_API_KEY", "");
		fx.stubJson({ data: [{ id: "first" }] });
	});

	async function setupCmd(credentials = new InMemoryCredentialStore(), getSettings = () => ({}) as { enabledModels?: string[] }) {
		const runtime = await fx.createRuntime(temp.dir, { credentials });
		const refresh = vi.spyOn(runtime, "refresh");
		const { pi, commands } = fx.createMockPi({ registerProvider: (p: Provider) => runtime.registerNativeProvider(p), getSettings });
		await magpie(pi);
		await refresh.mock.results[0].value;
		refresh.mockClear();
		const [registry, notify] = [new ModelRegistry(runtime), vi.fn()];
		const ctx = { modelRegistry: registry, ui: { notify } } as unknown as ExtensionCommandContext;
		const cmd = commands.get("magpie-refresh")!;
		expect(cmd).toBeDefined();
		const vis = () => fx.idsOf(runtime.getAvailableSnapshot().filter((m) => m.provider === "magpie"));
		const rawCount = () => registry.getAll().filter((m) => m.provider === "magpie").length;
		const has = (id: string) => Boolean(registry.find("magpie", id));
		const msg = (m: unknown, lvl = "info") => expect(notify).toHaveBeenLastCalledWith(m, lvl);
		return { runtime, registry, refresh, notify, ctx, vis, rawCount, has, msg, run: () => cmd.handler("", ctx) };
	}

	it("refreshes offline sessions, counts visible/scoped routes, uses current creds, sanitizes errors, and handles cancel/login", async () => {
		const s1 = await setupCmd();
		expect(fetch).not.toHaveBeenCalled(), await s1.run();
		expect(s1.refresh).toHaveBeenCalledExactlyOnceWith({ providers: ["magpie"], allowNetwork: true, force: true, signal: undefined });
		fx.expectAuthFetch("http://127.0.0.1:3425/v1/models", "magpie-pi");
		expect([vi.mocked(fetch).mock.calls.length, s1.has("first")]).toEqual([1, true]), s1.msg("Magpie model list refreshed: 1 model.");
		fx.stubJson({ data: [{ id: "second" }, { id: "third" }] }), await s1.run();
		expect(["first", "second", "third"].map(s1.has)).toEqual([false, true, true]), s1.msg("Magpie model list refreshed: 2 models.");
		const r1 = { id: "codex/gpt-6-astra", owned_by: "codex", native_endpoints: ["/v1/responses"] };
		const r2 = { id: "gpt-6-astra", owned_by: "codex", native_endpoints: ["/v1/responses"] };
		fx.stubJson({ data: [r1, r2, source, { id: `claude/${name}`, owned_by: "contabo", native_endpoints: ["/v1/messages"] }] });
		const s2 = await setupCmd();
		await s2.run();
		expect([s2.rawCount(), s2.has("codex/gpt-6-astra"), s2.has(`contabo/claude/${name}`), s2.vis()]).toEqual([
			5,
			true,
			true,
			["gpt-6-astra", name],
		]);
		s2.msg("Magpie model list refreshed: 2 models.");
		fx.stubJson({
			data: [
				{ id: "vendor/next", owned_by: "vendor" },
				{ id: "next", owned_by: "vendor" },
			],
		}),
			await s2.run();
		expect([s2.rawCount(), s2.has("vendor/next"), s2.has("codex/gpt-6-astra"), s2.vis()]).toEqual([2, true, false, ["next"]]);
		s2.msg("Magpie model list refreshed: 1 model.");
		fx.stubReject("fixture offline"), await s2.run();
		expect([s2.rawCount(), s2.has("vendor/next"), s2.vis()]).toEqual([2, true, ["next"]]);
		s2.msg(expect.stringContaining("Magpie model refresh failed"), "error");
		fx.stubJson({ data: [r1, r2] });
		let enabledModels = ["magpie/codex/gpt-6-astra:high"];
		const s3 = await setupCmd(new InMemoryCredentialStore(), () => ({ enabledModels }));
		await s3.run(), expect(s3.vis()).toEqual(["codex/gpt-6-astra", "gpt-6-astra"]), s3.msg("Magpie model list refreshed: 2 models.");
		(enabledModels = []), await s3.run(), expect(s3.vis()).toEqual(["gpt-6-astra"]), s3.msg("Magpie model list refreshed: 1 model.");
		fx.stubJson({ data: [{ id: "first" }] });
		const creds = new InMemoryCredentialStore();
		await creds.modify("magpie", async () => ({ type: "api_key", key: "saved-secret", env: { MAGPIE_BASE_URL: "https://saved.example" } }));
		const s4 = await setupCmd(creds);
		await s4.run(), fx.expectAuthFetch("https://saved.example/v1/models", "saved-secret", true);
		await s4.runtime.setRuntimeApiKey("magpie", "runtime-secret"), await s4.run();
		fx.expectAuthFetch("http://127.0.0.1:3425/v1/models", "runtime-secret", true);
		expect(s4.has("first")).toBe(true), s4.msg("Magpie model list refreshed: 1 model.");
		const s5 = await setupCmd();
		await s5.run(), fx.stubReject("SECRET response body"), await s5.run();
		s5.msg(expect.stringContaining("Magpie model refresh failed"), "error");
		expect([JSON.stringify(s5.notify.mock.calls).includes("SECRET"), s5.has("first")]).toEqual([false, true]);
		fx.stubJson({ data: [{ id: "first" }] });
		const [s6, ac] = [await setupCmd(), new AbortController()];
		ac.abort(), (s6.ctx.signal = ac.signal), await s6.run();
		expect(s6.refresh).toHaveBeenCalledWith(expect.objectContaining({ signal: ac.signal })), expect(fetch).not.toHaveBeenCalled();
		expect(s6.notify).toHaveBeenCalledExactlyOnceWith("Magpie model refresh cancelled.", "warning");
		const s7 = await setupCmd();
		s7.refresh.mockRejectedValueOnce(new Error("SECRET registry failure")), await s7.run();
		expect(s7.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Magpie model refresh failed"), "error");
		expect(JSON.stringify(s7.notify.mock.calls)).not.toContain("SECRET");
		vi.stubEnv("MAGPIE_BASE_URL", "https://remote.example");
		const s8 = await setupCmd();
		await s8.run(), expect(fetch).not.toHaveBeenCalled();
		expect(s8.notify).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("/login magpie"), "warning");
	});
});

it.each(["healthy", "unavailable", "offline", "saved-unavailable", "saved-offline"] as const)(
	"keeps the parent's Claude alias through four concurrent worktree sessions with %s child discovery",
	async (mode) => {
		const origin = env.MAGPIE_BASE_URL;
		const catalog = { data: [{ ...source, context_window: 200000, max_output_tokens: 4096 }] };
		const sessions: AgentSession[] = [];
		try {
			const git = (...a: string[]) => execFileSync("git", ["-C", temp.dir, ...a], { stdio: "pipe" });
			git("init", "--quiet");
			git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "--allow-empty", "-m", "fixture");
			const worktrees = Array.from({ length: 4 }, (_, i) => join(temp.dir, `worker-${i}`));
			for (const cwd of worktrees) git("worktree", "add", "--quiet", "--detach", cwd, "HEAD");
			const [agentDir, saved, offline] = [join(temp.dir, "agent"), mode.startsWith("saved-"), mode.endsWith("offline")];
			const cred = { type: "api_key" as const, key: "saved-key", env: { MAGPIE_BASE_URL: origin } };
			if (saved) mkdirSync(agentDir), writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ magpie: cred }));
			vi.stubEnv("PI_CODING_AGENT_DIR", agentDir), vi.stubEnv("PI_OFFLINE", undefined);
			vi.stubEnv("MAGPIE_BASE_URL", origin), vi.stubEnv("MAGPIE_API_KEY", env.MAGPIE_API_KEY);
			let [unavailable, discoveries] = [false, 0];
			const requests: Record<string, unknown>[] = [];
			fx.stubFetch(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
				if (url.href === "https://models.dev/api.json") return new Response(null, { status: 503 });
				if (url.origin !== origin) throw new Error("Unexpected network request");
				const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
				const key = saved ? cred.key : env.MAGPIE_API_KEY;
				const isModels = url.pathname === "/v1/models";
				expect(headers.get(isModels ? "authorization" : "x-api-key")).toBe(isModels ? `Bearer ${key}` : key);
				if (isModels) {
					discoveries++;
					if (unavailable) throw new Error("simulated catalog outage");
					return Response.json(catalog);
				}
				if (url.pathname !== "/v1/messages") throw new Error("Unexpected gateway endpoint");
				requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
				return fx.sseResponse(fx.messagesSse("OK", source.id));
			});
			const credentials = new InMemoryCredentialStore();
			if (saved) await credentials.modify("magpie", async () => cred);
			const runtime = await fx.createRuntime(undefined, { credentials });
			const selected = parseModels(catalog, origin).find((m) => m.id === name)!;
			const mcpCfg = { url: `${origin}/mcp`, enabled: false };
			const mcpSrv = { name: "magpie-web-search", config: mcpCfg, source: "fixture", scope: "global" as const };
			const mcp = createMcpExtension({ loadConfig: () => ({ servers: [mcpSrv], errors: [], autoEnableCodemode: false }) });
			const host = createAgentHostContext({ config: { agentDir } });
			const shared = { agentDir, modelRuntime: runtime, model: selected, thinkingLevel: "off" as const, noTools: "all" as const };
			const settings = { defaultTools: [], compaction: { enabled: false }, retry: { enabled: false } };
			const exts = { settings, extensionFactories: [createMagpieModule(host), ...(saved ? [mcp] : [])] };
			const start = async (cwd: string) => {
				const { session } = await fx.createMagpieTestSession({ ...shared, ...exts, cwd });
				return (sessions.push(session), session);
			};
			const okExp = { model: name, magpiePhysicalModel: source.id, stopReason: "stop", content: [{ type: "text", text: "OK" }] };
			const ok = (s: AgentSession) => expect(s.messages.findLast((m) => m.role === "assistant")).toMatchObject(okExp);
			const parent = await start(temp.dir);
			await parent.prompt("First parent request."), ok(parent);
			unavailable = mode.endsWith("unavailable");
			if (offline) vi.stubEnv("PI_OFFLINE", "1");
			const workers = await Promise.all(worktrees.map(start));
			await Promise.all(workers.map((w) => w.prompt("First worker request.")));
			for (const w of workers) ok(w), await w.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }), w.dispose();
			unavailable = true;
			expect((await runtime.refresh({ providers: ["magpie"], allowNetwork: true, force: true })).errors.has("magpie")).toBe(true);
			unavailable = false;
			await parent.prompt("Parent continues after worker cleanup."), ok(parent);
			expect([requests.length, requests.every((r) => r.model === source.id), discoveries]).toEqual([6, true, offline ? 2 : 6]);
			expect(parent.messages.filter((m) => m.role === "assistant")).toHaveLength(2);
		} finally {
			for (const s of sessions) s.dispose();
		}
	},
	30_000,
);
