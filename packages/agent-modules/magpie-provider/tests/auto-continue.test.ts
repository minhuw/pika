import { join } from "node:path";
import { type AgentSession, type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../catalog-pricing.ts", async (o) => ({ ...(await o<object>()), loadModelsDevPricing: async () => undefined }));

import { registerMagpieAutoContinue } from "../auto-continue.ts";
import magpie, { parseModels } from "../index.ts";
import type { MagpieModel } from "../model-aliases.ts";
import * as fx from "./helpers/fixtures.ts";

const NOW = Date.parse("2026-11-01T12:00:00Z");
const [RESET, RETRY] = [NOW + 60_000, NOW + 90_000];
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const toRetry = (extra = 0) => tick(RETRY - NOW + extra);
const okAuth = (baseUrl = "https://active.example/v1", apiKey = "private-key") => ({ ok: true as const, apiKey, baseUrl });
const userIn = (text = "stop") => ({ text, source: "interactive" });
const routeInfo = { canonicalId: "auto/gpt-test", group: true, owner: "codex" };
const modelBase = { id: "gpt-test", name: "GPT", baseUrl: "https://stale.example/v1", contextWindow: 10000, maxTokens: 1000 };
const model = fx.magpieModel({ ...modelBase, magpieAliasTarget: "auto/gpt-test", magpieRoute: routeInfo }) as MagpieModel;
const msg = (o: Parameters<typeof fx.assistantMessage>[0] = {}) =>
	fx.assistantMessage({ model: model.id, stopReason: "error", errorMessage: "429 usage_limit_reached", timestamp: Date.now(), ...o });
const quotasJson = (at = RESET) => {
	const windows = [{ name: "5 hours", used: 100, remaining: 0, resetsAt: new Date(at).toISOString() }];
	return { object: "list", data: [{ provider: "codex", kind: "subscription", windows }] };
};
const routeJson = (session: string, asked = "auto/gpt-test", tried = "codex/gpt-test") => {
	const tries = [{ model: tried, done: true, status: 429, fail: "quota" }];
	return { session, route: { asked, time: new Date(Date.now()).toISOString(), done: true, status: 429, tries } };
};
type SessRef = { ctx: ExtensionContext; setStatus: ReturnType<typeof vi.fn>; statuses: Map<string, string> };

function harness(mode: ExtensionContext["mode"] = "tui", child = false) {
	const [auth, notify, controller] = [vi.fn(async () => okAuth()), vi.fn(), new AbortController()];
	const st = { idle: false, pending: false } as { idle: boolean; pending: boolean; session: SessionManager } & SessRef;
	const makeSession = (m = mode, isChild = false, prompt = "Finish the task") => {
		const session = SessionManager.inMemory();
		session.appendMessage({ role: "user", content: prompt, timestamp: Date.now() - 100 });
		if (isChild) session.appendCustomEntry("pi-extensions.session-link", { parentSessionId: "parent" });
		const statuses = new Map<string, string>();
		const setStatus = vi.fn((k: string, t: string | undefined) => (t === undefined ? statuses.delete(k) : statuses.set(k, t)));
		const base = { mode: m, hasUI: true, model: { ...model }, sessionManager: session, modelRegistry: { getApiKeyAndHeaders: auth } };
		const dyn = { signal: controller.signal, isIdle: () => st.idle, hasPendingMessages: () => st.pending, ui: { notify, setStatus } };
		const ctx = { ...base, ...dyn } as unknown as ExtensionContext;
		return (Object.assign(st, { session, ctx, statuses, setStatus }), { session, ctx, statuses, setStatus });
	};
	const appendEntry = vi.fn((type: string, data: unknown) => st.session.appendCustomEntry(type, structuredClone(data)));
	const mockPi = fx.createMockPi({ appendEntry });
	const fetcher = fx.stubFetch(async (url: string | URL | Request) =>
		Response.json(String(url).includes("/quotas") ? quotasJson() : routeJson(st.session.getSessionId())),
	);
	registerMagpieAutoContinue(mockPi.pi);
	const emit = (event: string, data: unknown = {}, ctx = st.ctx) => mockPi.emit(event, data, ctx);
	const start = async () => ((st.idle = false), emit("before_agent_start"));
	const finishMsg = async (m = msg()) => (await emit("message_end", { message: m }), st.session.appendMessage(m));
	const settled = async (aborted = false) => ((st.idle = true), emit("agent_settled", { aborted }));
	const clearMocks = (t: { setStatus: ReturnType<typeof vi.fn> } = st) => (t.setStatus.mockClear(), appendEntry.mockClear());
	const reload = async () => {
		await emit("session_shutdown");
		mockPi.handlers.clear();
		registerMagpieAutoContinue(mockPi.pi);
		await emit("session_start", { reason: "reload" });
	};
	const startInFlight = async (once = false) => {
		let sig: AbortSignal | undefined;
		const { promise, resolve } = fx.deferred<Response>();
		const impl = (_u: unknown, init?: RequestInit) => ((sig = init?.signal ?? undefined), promise);
		once ? fetcher.mockImplementationOnce(impl) : fetcher.mockImplementation(impl);
		await start();
		const pending = finishMsg();
		await tick(0);
		expect(sig?.aborted).toBe(false);
		return { signal: () => sig, finish: async () => (resolve(Response.json({ object: "list", data: [] })), pending) };
	};
	const expectDead = async (t: SessRef, evs = ["input", "session_shutdown"]) => {
		expect([vi.getTimerCount(), t.statuses.size]).toEqual([0, 0]);
		expect(t.setStatus).toHaveBeenCalledWith("magpie-quota", undefined);
		clearMocks(t);
		for (const ev of evs) await emit(ev, ev === "input" ? userIn("late") : { reason: "quit" }, t.ctx);
		expect([t.setStatus.mock.calls.length, appendEntry.mock.calls.length]).toEqual([0, 0]);
		await toRetry(60_000);
		expect(mockPi.sendMessage).not.toHaveBeenCalled();
	};
	makeSession(mode, child);
	const status = () => st.statuses.get("magpie-quota");
	const fail = async () => (await start(), await finishMsg(), await settled());
	const cmd = (args: string, ctx = st.ctx) => mockPi.commands.get("magpie-auto-continue")!.handler(args, ctx);
	const replaceSession = (m = mode, c = false) => makeSession(m, c, "Next session task");
	const expectClear = () => expect([mockPi.sendMessage.mock.calls.length, st.statuses.size]).toEqual([0, 0]);
	const fns = { auth, notify, sendMessage: mockPi.sendMessage, appendEntry, fetcher, status, emit, start, finishMsg, settled, fail };
	return { st, ...fns, cmd, replaceSession, clearMocks, expectClear, reload, startInFlight, expectDead };
}
const fresh = (m?: ExtensionContext["mode"], c?: boolean) => (vi.setSystemTime(NOW), harness(m, c));
const failed = async () => {
	const h = fresh();
	await h.fail();
	return h;
};
const expectResumeWorks = async (h: ReturnType<typeof harness>, match: string) => {
	expect([h.status(), h.sendMessage.mock.calls.length]).toEqual([expect.stringContaining(match), 0]);
	await h.cmd("resume"), await tick(1);
	expect(h.sendMessage).toHaveBeenCalledTimes(1);
};

describe("Magpie quota continuation", () => {
	beforeEach(() => (vi.useFakeTimers(), vi.setSystemTime(NOW)));
	afterEach(() => (vi.clearAllTimers(), vi.useRealTimers(), vi.unstubAllGlobals()));

	it("handles countdown, resume, retries/aborts, cancellation, busy/dialog waits, auth/gateway/reload pauses, commands, and errors", async () => {
		const h = harness();
		await h.emit("session_start");
		expect(h.fetcher).not.toHaveBeenCalled();
		await h.fail();
		const activeOk = h.fetcher.mock.calls.every(([u]) => String(u).startsWith("https://active.example/"));
		expect([h.fetcher.mock.calls.length, activeOk]).toEqual([2, true]);
		expect(h.status()).toContain("quota awaiting · retry in 2m");
		await tick(30_000), expect(h.status()).toContain("retry in 1m");
		await toRetry(-30_001), expect(h.sendMessage).not.toHaveBeenCalled();
		await tick(1);
		const sent = { customType: "magpie-auto-continue", content: expect.stringContaining("Check completed tool results"), display: true };
		expect(h.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(sent), { triggerTurn: true });
		expect(h.st.statuses.has("magpie-quota")).toBe(false);
		await tick(7 * 24 * 60 * 60_000);
		expect([h.sendMessage.mock.calls.length, h.fetcher.mock.calls.length]).toEqual([1, 2]);
		expect(JSON.stringify(h.st.session.getEntries())).not.toContain("private-key");

		const hr = fresh();
		await hr.start(), await hr.finishMsg(), await tick(10_000), await hr.finishMsg();
		expect([hr.fetcher.mock.calls.length, hr.sendMessage.mock.calls.length]).toEqual([2, 0]);
		await hr.settled(), await tick(RETRY - Date.now());
		expect(hr.sendMessage).toHaveBeenCalledTimes(1);

		const ha = fresh();
		await ha.start(), await ha.finishMsg(), await ha.settled(true), await toRetry();
		ha.expectClear();
		for (const patch of [
			{ stopReason: "stop" as const, errorMessage: undefined },
			{ errorMessage: "401 invalid API key" },
			{ provider: "other" },
		]) {
			const hd = fresh();
			await hd.start(), await hd.finishMsg(), await hd.finishMsg(msg(patch)), await hd.settled(), await toRetry();
			hd.expectClear();
		}
		for (const ev of ["input", "model_select", "session_before_switch", "session_before_fork", "session_tree", "session_compact"]) {
			const hc = await failed();
			await hc.emit(ev, userIn("new task")), await toRetry(60_000);
			hc.expectClear();
		}
		for (const kind of ["busy", "pending", "dialog"] as const) {
			const hb = await failed();
			if (kind === "busy") hb.st.idle = false;
			if (kind === "pending") hb.st.pending = true;
			if (kind === "dialog") await hb.emit("ui_prompt_start");
			await toRetry(2000);
			expect([hb.sendMessage.mock.calls.length, hb.status()]).toEqual([0, expect.stringContaining("waiting for idle")]);
			[hb.st.idle, hb.st.pending] = [true, false];
			if (kind === "dialog") await hb.emit("ui_prompt_end");
			await tick(1000), expect(hb.sendMessage).toHaveBeenCalledTimes(1);
		}
		const h1 = await failed();
		h1.auth.mockResolvedValue(okAuth(undefined, "replacement-key"));
		await toRetry(), await expectResumeWorks(h1, "credentials changed");
		const h2 = await failed();
		h2.auth.mockResolvedValue(okAuth("https://another.example/v1", "another-key"));
		await toRetry(), await h2.cmd("resume"), await tick(1000);
		expect([h2.sendMessage.mock.calls.length, h2.fetcher.mock.calls.length]).toEqual([0, 2]);
		expect(h2.status()).toContain("gateway changed");
		const h3 = await failed();
		await h3.reload(), await toRetry(1000), await expectResumeWorks(h3, "quota paused");
		const h4 = await failed();
		await h4.cmd("cancel"), expect(h4.st.statuses.size).toBe(0);
		await h4.fail(), expect(h4.status()).toContain("awaiting");
		await h4.cmd("off"), await h4.reload(), h4.fetcher.mockClear();
		await h4.fail(), expect(h4.fetcher).not.toHaveBeenCalled();
		await h4.cmd("status"), expect(h4.notify).toHaveBeenLastCalledWith(expect.stringContaining("off"), "info");
		await h4.cmd("on"), await h4.fail(), expect(h4.fetcher).toHaveBeenCalledTimes(2);
		for (const kind of ["no-reset", "forbidden", "auth-error"] as const) {
			const hf = fresh();
			if (kind === "no-reset") hf.fetcher.mockResolvedValue(Response.json({ object: "list", data: [] }));
			if (kind === "forbidden") hf.fetcher.mockImplementation(async () => Response.json({ message: "private-body-key" }, { status: 403 }));
			if (kind === "auth-error") hf.auth.mockRejectedValue(new Error("private-auth-key"));
			await hf.fail(), await toRetry();
			expect([hf.status(), hf.sendMessage.mock.calls.length]).toEqual([expect.stringContaining("quota paused"), 0]);
			expect(JSON.stringify(hf.notify.mock.calls)).not.toMatch(/private-(?:body|auth)-key/);
		}
	});

	it("handles in-flight races, ineligible sessions, stale assistant, invalid URLs, and runtime cleanup", async () => {
		const h1 = harness();
		const inf1 = await h1.startInFlight();
		await h1.emit("input", userIn()), await inf1.finish(), await h1.settled(), await toRetry();
		h1.expectClear();
		const h2 = await failed();
		const { promise, resolve } = fx.deferred<Awaited<ReturnType<typeof h2.auth>>>();
		h2.auth.mockImplementationOnce(() => promise);
		await toRetry(), await h2.emit("input", userIn()), resolve(okAuth()), await tick(1);
		h2.expectClear();
		for (const kind of ["print", "json", "child"] as const) {
			const h = harness(kind === "child" ? "tui" : kind, kind === "child");
			await h.emit("session_start"), await h.fail();
			expect([h.fetcher.mock.calls.length, h.st.statuses.size]).toEqual([0, 0]);
		}
		const h3 = await failed();
		h3.st.session.appendMessage(msg({ stopReason: "stop", timestamp: NOW + 1 }));
		await toRetry(), h3.expectClear();
		for (const badUrl of ["http://127.0.0.1:3425/?", "http://127.0.0.1:3425/#", "http://127.0.0.1:3425/v1?", "http://127.0.0.1:3425/v1#"]) {
			const ha = fresh();
			ha.auth.mockResolvedValue(okAuth(badUrl));
			await ha.fail();
			expect([ha.fetcher.mock.calls.length, ha.status()]).toEqual([0, expect.stringContaining("quota paused")]);
			const hb = await failed();
			hb.auth.mockResolvedValue(okAuth(badUrl));
			await toRetry();
			expect([hb.status(), hb.sendMessage.mock.calls.length]).toEqual([expect.stringContaining("check /login magpie"), 0]);
		}
		const h = await failed();
		expect(vi.getTimerCount()).toBe(1);
		h.clearMocks();
		await h.emit("session_shutdown", { reason: "quit" });
		const waitExp = { version: 1, enabled: true, wait: expect.objectContaining({ model: model.id, retryAt: RETRY }) };
		expect(h.appendEntry).toHaveBeenCalledWith("magpie-auto-continue", expect.objectContaining(waitExp));
		await h.expectDead(h.st, ["input", "session_tree", "session_shutdown"]);
		await h.emit("session_start", { reason: "reload" });
		await expectResumeWorks(h, "quota paused");
		const verifyLeave = async (leave: (hx: ReturnType<typeof harness>) => Promise<unknown>, hx = harness(), once = false) => {
			const inf = await hx.startInFlight(once);
			await leave(hx);
			expect([inf.signal()?.aborted, hx.st.statuses.size]).toEqual([true, 0]);
			hx.clearMocks();
			await inf.finish(), await hx.settled(), await hx.emit("input", userIn("after leave"));
			expect([hx.st.setStatus.mock.calls.length, hx.appendEntry.mock.calls.length]).toEqual([0, 0]);
		};
		await verifyLeave((hx) => hx.emit("session_shutdown", { reason: "quit" }));
		expect(vi.getTimerCount()).toBe(0);
		for (const ev of ["session_before_switch", "session_before_fork"] as const) {
			const pl = (id: string) => (ev === "session_before_switch" ? { reason: "new" } : { entryId: id, position: "before" });
			const hs = await failed();
			expect(vi.getTimerCount()).toBe(1);
			hs.clearMocks();
			await hs.emit(ev, pl("e1"));
			await hs.expectDead(hs.st, ["input", "model_select", "session_tree", "session_shutdown"]);
			vi.setSystemTime(NOW);
			await hs.cmd("status"), expect(hs.notify).toHaveBeenLastCalledWith(expect.stringContaining("no quota wait is pending"), "info");
			await hs.fail(), expect(hs.status()).toContain("quota awaiting");
			await verifyLeave((hx) => hx.emit(ev, pl("e2")), hs, true);
			await hs.cmd("off"), await hs.emit(ev, pl("e3")), hs.fetcher.mockClear();
			await hs.fail(), expect(hs.fetcher).not.toHaveBeenCalled();
		}
		const hr = await failed();
		const first = { ctx: hr.st.ctx, setStatus: hr.st.setStatus, statuses: hr.st.statuses };
		expect(vi.getTimerCount()).toBe(1);
		const second = hr.replaceSession();
		hr.clearMocks(first);
		await hr.emit("session_start", { reason: "new" }, second.ctx);
		expect(hr.appendEntry).not.toHaveBeenCalled();
		expect(second.session.getEntries().some((e) => e.type === "custom" && e.customType === "magpie-auto-continue")).toBe(false);
		await hr.expectDead(first);
		vi.setSystemTime(NOW);
		await hr.fail(), expect(second.statuses.get("magpie-quota")).toContain("quota awaiting");
		const inf = await hr.startInFlight(true);
		const third = hr.replaceSession("print");
		hr.clearMocks(second);
		await hr.emit("session_start", { reason: "resume" }, third.ctx);
		expect([inf.signal()?.aborted, second.statuses.size, hr.appendEntry.mock.calls.length]).toEqual([true, 0, 0]);
		second.setStatus.mockClear();
		await inf.finish(), await hr.emit("input", userIn("stale second"), second.ctx);
		expect(second.setStatus).not.toHaveBeenCalled();
	});
});

describe("Magpie quota continuation SDK", () => {
	const origin = "https://quota-fixture.example";
	const row1 = { id: "auto/gpt-fixture", owned_by: "codex" };
	const catalog = { data: [row1, { id: "codex/gpt-fixture", owned_by: "codex", native_endpoints: ["/v1/responses"] }] };
	const temp = fx.useTempAgentDir("magpie-quota-sdk-", { MAGPIE_BASE_URL: origin, MAGPIE_API_KEY: "fixture-key" });

	it("continues a real Pi session once after core retries settle, preserving its original conversation", async () => {
		let session: AgentSession | undefined;
		try {
			vi.stubEnv("PI_OFFLINE", undefined);
			const sessionManager = SessionManager.inMemory(temp.dir);
			const [statuses, errors, bodies] = [new Map<string, string>(), [] as string[], [] as Record<string, unknown>[]];
			let [limited, quotaReqs, routeReqs] = [true, 0, 0];
			const reset = Date.now() + 60_000;
			fx.stubFetch(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
				const req = new Request(input, init);
				const url = new URL(req.url);
				if (url.origin !== origin) throw new Error("Unexpected network request");
				expect(req.headers.get("authorization")).toBe("Bearer fixture-key");
				if (url.pathname === "/v1/models") return Response.json(catalog);
				if (url.pathname === "/v1/magpie/quotas") return (quotaReqs++, Response.json(quotasJson(reset)));
				if (url.pathname === "/v1/magpie/route") {
					routeReqs++;
					expect(url.searchParams.get("session")).toBe(sessionManager.getSessionId());
					return Response.json(routeJson(sessionManager.getSessionId(), "auto/gpt-fixture", "codex/gpt-fixture"));
				}
				if (url.pathname !== "/v1/responses") throw new Error("Unexpected endpoint");
				bodies.push(JSON.parse(await req.text()));
				const err = { error: { type: "rate_limit_error", message: "Usage limit reached" } };
				return limited
					? Response.json(err, { status: 429, headers: { "retry-after": "0" } })
					: fx.sseResponse(fx.responsesSse("Task resumed.", "resp-resumed"));
			});
			const retry = { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 10 };
			const setSt = (k: string, t?: string) => (t === undefined ? statuses.delete(k) : statuses.set(k, t));
			const bindExtensions = (cur: AgentSession) => {
				const uiContext = { ...cur.extensionRunner!.createContext().ui, setStatus: setSt, notify: () => {} };
				return { mode: "rpc" as const, onError: (e: { error: string }) => errors.push(e.error), uiContext };
			};
			const o1 = { cwd: temp.dir, agentDir: temp.dir, modelsStorePath: join(temp.dir, "models-cache.json"), sessionManager };
			const m0 = parseModels(catalog, origin).find((m) => m.id === "gpt-fixture")!;
			const o2 = { thinkingLevel: "off" as const, noTools: "all" as const, model: m0 };
			const settings = { defaultTools: [], compaction: { enabled: false }, retry };
			({ session } = await fx.createMagpieTestSession({ ...o1, ...o2, settings, extensionFactories: [magpie], bindExtensions }));
			let coreRetries = 0;
			session.subscribe((e) => {
				if (e.type === "auto_retry_start") coreRetries++;
			});
			await session.prompt("Finish the original fixture task.");
			expect([coreRetries, quotaReqs, routeReqs]).toEqual([1, 1, 1]);
			expect(statuses.get("magpie-quota")).toContain("quota awaiting");
			const before = bodies.length;
			expect(before).toBeGreaterThanOrEqual(2);
			limited = false;
			vi.spyOn(Date, "now").mockReturnValue(reset + 30_001);
			const done = fx.deferred();
			session.subscribe((e) => {
				if (e.type === "agent_settled") done.resolve();
			});
			await session.prompt("/magpie-auto-continue resume");
			await done.promise;
			expect(session.messages.findLast((m) => m.role === "assistant")).toMatchObject({ stopReason: "stop", model: "gpt-fixture" });
			expect([session.getLastAssistantText(), bodies.length, statuses.has("magpie-quota")]).toEqual(["Task resumed.", before + 1, false]);
			const lastBody = JSON.stringify(bodies.at(-1));
			expect([lastBody.includes("Finish the original fixture task."), lastBody.includes("Check completed tool results")]).toEqual([
				true,
				true,
			]);
			expect(sessionManager.getBranch().filter((e) => e.type === "custom_message" && e.customType === "magpie-auto-continue")).toHaveLength(
				1,
			);
			expect(errors).toEqual([]);
		} finally {
			await session?.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			session?.dispose();
		}
	}, 15_000);
});
