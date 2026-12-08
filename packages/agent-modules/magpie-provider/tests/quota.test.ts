import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isMagpieQuotaError, queryMagpieQuotaWait } from "../quota.ts";
import * as fx from "./helpers/fixtures.ts";

const NOW = Date.parse("2030-05-04T12:00:00Z");
const conn = { origin: "https://gateway.example", apiKey: "secret-gateway-key" };
const reqA = { sessionId: "session-1", modelIds: ["gpt-6-astra", "auto/gpt-6-astra"] };
const req = { ...reqA, startedAt: NOW - 5000, errorMessage: "You've hit your usage limit" };
type Rec = Record<string, unknown>;
const iso = (at: number) => new Date(at).toISOString();
const win = (after = 60_000, f: Rec = {}) => ({ used: 100, remaining: 0, resetsAt: iso(NOW + after), ...f });
const card = (provider = "remote/codex", windows: unknown = [win()], f: Rec = {}) => ({ provider, kind: "subscription", windows, ...f });
const att = (model = "remote/codex/gpt-6-astra", f: Rec = {}) => ({ model, done: true, status: 429, fail: "quota", ...f });
const route = (f: Rec = {}, env: Rec = {}) => {
	const r = { time: iso(req.startedAt), asked: "auto/gpt-6-astra", done: true, status: 429, tries: [att()], ...f };
	return { session: req.sessionId, route: r, ...env };
};
const list = (data: unknown = [card()]) => ({ object: "list", data });
type QOpts = Partial<typeof req & { directModel?: string }>;
const query = (o: QOpts = {}, sig?: AbortSignal) => queryMagpieQuotaWait(conn, { ...req, ...o }, sig);
const waitOk = (due = 60_000, providers = ["remote/codex"], o?: QOpts) =>
	expect(query(o)).resolves.toEqual({ dueAt: NOW + due, providers });
const waitNone = (o?: QOpts) => expect(query(o)).resolves.toBeUndefined();
const http = (quotas: unknown = list(), routing: unknown = route()) =>
	fx.stubFetch(async (input: string | URL | Request) => {
		const path = new URL(String(input)).pathname;
		if (path === "/v1/magpie/quotas") return typeof quotas === "function" ? quotas(input) : Response.json(quotas);
		if (path === "/v1/magpie/route") return typeof routing === "function" ? routing(input) : Response.json(routing);
		throw new Error("Unexpected request");
	});
const safeErr = async (p: Promise<unknown>, match?: RegExp | string) => {
	const err = await fx.catchError(p);
	if (match) expect(err.message).toMatch(match);
	expect(err.message).not.toMatch(/secret-gateway-key|gateway\.example|owner@example\.com|account-identity|secret-session/);
	return (expect(err.cause).toBeUndefined(), err);
};
const adv = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => vi.spyOn(Date, "now").mockReturnValue(NOW));
afterEach(() => (vi.unstubAllGlobals(), vi.restoreAllMocks(), vi.useRealTimers()));

it("recognizes quota/rate-limit messages and excludes billing, auth, and token/context errors", async () => {
	const isQ = (v: boolean, ...xs: string[]) => xs.forEach((m) => expect(isMagpieQuotaError(m), m).toBe(v));
	isQ(true, "You've hit your usage limit", "usage_limit_reached", "Your weekly usage limit has been reached");
	isQ(true, "Usage has exceeded the limit. Your usage limit will reset in 5 hours.", "Go usage limit exceeded");
	isQ(true, "Quota exhausted", "You exceeded your current quota", "Your plan's allowance is used up");
	isQ(true, "All accounts are out of their allowance", "No remaining allowance", "Usage cap reached");
	isQ(true, "Codex is at 91% of a usage window, past its 90% cap", "HTTP 429", "Too many requests");
	isQ(true, "rate_limit_error", "rate-limit exceeded", "Rate limit reached on tokens per minute (TPM)");
	isQ(true, "Too many tokens per minute: rate limit reached");
	isQ(false, "", "quota", "Usage data unavailable", "Something went wrong", "HTTP 503 overloaded");
	isQ(false, "429 insufficient_quota: You exceeded your current quota", "429 quota exceeded; check billing details");
	isQ(false, "429 payment required", "Usage limit: insufficient credits", "429 credit balance too low");
	isQ(false, "429 out of funds", "429 budget exceeded", "429 invalid API key", "429 incorrect_api_key");
	isQ(false, "429 unauthorized", "429 unauthenticated", "429 authentication_error", "429 permission denied");
	isQ(false, "429 usage_not_included: upgrade to Plus", "429 context_length_exceeded", "429 context window is full");
	isQ(false, "429 maximum context length", "429 prompt is too long", "429 input is too long");
	isQ(false, "429 input token count exceeds the maximum", "429 exceeded model token limit", "429 token limit exceeded");
	isQ(false, "429 too many input tokens", "429 max_tokens must be positive", "429 max_output_tokens exceeded");
	isQ(false, "429 output token limit reached", "429 output token budget exhausted", "429 request too large");
	const mock = http();
	await waitNone({ errorMessage: "429 insufficient_quota" });
	expect(mock).not.toHaveBeenCalled();
});

it("fetches freshly with encoded session, matches nested providers/earliest windows, and validates routes/windows/cards", async () => {
	const direct = "remote/codex/gpt-6-astra";
	const m0 = http();
	vi.resetModules(), await import("../quota.ts"), expect(m0).not.toHaveBeenCalled();
	const sessionId = "session /?#&=中文";
	http(list(), route({}, { session: sessionId }));
	await waitOk(60_000, ["remote/codex"], { sessionId }), await waitOk(60_000, ["remote/codex"], { sessionId });
	expect(vi.mocked(fetch)).toHaveBeenCalledTimes(4);
	const headers = { Authorization: `Bearer ${conn.apiKey}`, Accept: "application/json" };
	const opts = { method: "GET", headers, redirect: "error", credentials: "omit", cache: "no-store", signal: expect.any(AbortSignal) };
	for (const p of ["/v1/magpie/quotas", `/v1/magpie/route?session=${encodeURIComponent(sessionId)}`])
		expect(fetch).toHaveBeenCalledWith(`${conn.origin}${p}`, opts);
	const nA = [card("codex", [win(1000)]), card("remote", [win(2000)]), card("remote/codex", [win(3000)])];
	const nB1 = card("remote/codex/team", [win(20_000), win(90_000)], { user: "owner@example.com", account: "account-identity" });
	const nB2 = card("remote/codex/team", [win(10_000)], { user: "other@example.com", name: "Account Two" });
	const nC1 = card("remote/codex/team", [win(500, { used: 12, remaining: 88 })]);
	const nC = [nC1, card("remote/codex/team-other", [win(100)]), card("unrelated", [win(50)])];
	http(list([...nA, nB1, nB2, ...nC]), route({ tries: [att("remote/codex/team/gpt-6-astra")] }));
	await waitOk(10_000, ["remote/codex/team"]);
	http(list([card("remote/codex", [win(24 * 60 * 60_000), win(60_000), win(500, { used: 90, remaining: 10 })])]));
	await waitOk();
	const ex = ["credit", "auth", "other", "overflow", "canceled", "unknown"];
	const cExtra = [card("remote/codex", [win(90_000)]), card("claude", [win(30_000)], { kind: "plan" }), card("fallback", [win(60_000)])];
	const cards = [...ex.map((p) => card(p, [win(100)])), ...cExtra, card("still-running", [win(10)]), card("success", [win(10)])];
	const t1 = [...ex.map((fail) => att(`${fail}/model`, { fail })), att(), att(), att("claude/opus", { fail: "rate", status: 503 })];
	const t2 = [
		att("fallback/model", { fail: undefined }),
		att("still-running/model", { done: false }),
		att("success/model", { status: 200 }),
	];
	http(list(cards), route({ tries: [...t1, ...t2] }));
	await waitOk(30_000, ["remote/codex", "claude", "fallback"]);
	for (const fail of ["credit", "auth", "other"])
		http(list(), route({ tries: [att(undefined, { fail })] })), await waitNone({ directModel: direct });
	const mapF = <K extends string>(k: K, xs: unknown[]) => xs.map((v) => ({ [k]: v }));
	const bR1 = [...mapF("time", [iso(req.startedAt - 1001), "bad", NOW]), ...mapF("done", [false, undefined])];
	const bR2 = [...mapF("status", [200, "429", undefined]), ...mapF("asked", ["group/other", "codex/gpt-6-astra", undefined])];
	const bR3 = [
		...mapF("kind", ["title", "subagent", null]),
		...mapF("tries", [[], undefined, [att(undefined, { done: undefined })], [att(undefined, { model: undefined })]]),
	];
	for (const f of [...bR1, ...bR2, ...bR3]) http(list(), route(f)), await waitNone();
	http(list(), route({}, { session: "other-session" })), await waitNone();
	http(list(), route({ time: iso(req.startedAt - 1000), asked: req.modelIds[0], kind: "" })), await waitOk();
	http(list([card(), card("codex"), card("claude")]), { session: req.sessionId, route: null });
	for (const modelIds of [["group/gpt-6-astra"], ["gpt-6-astra"], ["codex/gpt-6-astra"]]) await waitNone({ modelIds });
	await waitNone({ directModel: "gpt-6-astra" });
	for (const r of [{ session: req.sessionId, route: null }, route({ time: iso(req.startedAt - 2000) }), route({ tries: [] })]) {
		http(list([card("remote", [win(100)]), card(), card("codex", [win(200)])]), r);
		await waitOk(60_000, ["remote/codex"], { directModel: direct });
	}
	for (const f of [{ kind: "balance" }, { kind: undefined }, { windows: undefined }])
		http(list([card("remote", [win(100)]), card("remote/codex", [win()], f)])), await waitNone();
	http(list(), route({ model: direct, tries: [att("unlisted/gpt-6-astra")] })), await waitNone({ directModel: direct });
	const rBadS = "2030-05-05|2030-05-05T12:00:00|2031-02-30T12:00:00Z|2030-05-05T24:00:00Z".split("|");
	const rBad = [null, "bad", NOW + 60_000, iso(NOW - 1), iso(NOW), ...rBadS];
	const wB1 = [...mapF("unlimited", [true, "false", null]), ...mapF("text", [true, "false"]), ...mapF("balance", [0, 100, null])];
	const wB2 = [...mapF("used", ["100", null, -1]), ...mapF("remaining", ["0", null])];
	const wB3 = [{ used: undefined, remaining: undefined }, { used: 99.9, remaining: 0.1 }, ...mapF("resetsAt", rBad)];
	for (const f of [...wB1, ...wB2, ...wB3]) http(list([card("remote/codex", [win(60_000, f)])])), await waitNone();
	const ok1 = { used: 100, remaining: undefined, resetsAt: "2030-05-04T14:01:00+02:00" };
	const ok2 = { used: undefined, remaining: -1, resetsAt: "2030-05-04T12:01:00.000000000Z" };
	for (const f of [ok1, ok2]) http(list([card("remote/codex", [win(60_000, f)])])), await waitOk();
	for (const cap of [80, 90, 95.5, 100]) {
		const ws = [win(100, { used: cap - 0.1, remaining: 100 - cap + 0.1 }), win(30_000, { used: cap, remaining: 100 - cap })];
		http(list([card("remote/codex", ws)]));
		if (cap < 100)
			for (const m of [req.errorMessage, `429 usage at ${cap}%`, "429 past its 0% cap", "429 past its 101% cap"])
				await waitNone({ errorMessage: m });
		await waitOk(30_000, ["remote/codex"], { errorMessage: `Codex is past its ${cap}% cap` });
	}
	const mock = http();
	await waitOk(), vi.mocked(Date.now).mockReturnValue(NOW + 60_001), await waitNone();
	expect(mock).toHaveBeenCalledTimes(4);
	vi.mocked(Date.now).mockReturnValue(NOW);
	for (const q of [null, [], {}, { object: "other", data: [] }, { object: "list", data: {} }])
		http(q), await safeErr(query(), /Magpie quotas returned an invalid list/);
	const bCardA = [null, [], {}, card(undefined, null), card("", [win()]), card("remote/codex", [win(10, { used: 0, remaining: 100 })])];
	const bKind = ["balance", undefined, "unknown"].map((kind) => card("remote/codex", [win()], { kind }));
	http(list([...bCardA, ...bKind, card("remote/codex", [null, {}, []])])), await waitNone();
});

it("sanitizes failures, refuses redirects, enforces 1 MiB cap and 15s timeouts, honors aborts, and rejects unsafe origins", async () => {
	const direct = "remote/codex/gpt-6-astra";
	for (const status of [401, 403, 404, 500]) {
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({ cancel });
		const read = vi.spyOn(body, "getReader");
		http(() => new Response(body, { status, statusText: "owner@example.com secret-gateway-key" }));
		await safeErr(query({ directModel: direct }), new RegExp(`HTTP ${status}.*credentials.*sharing`));
		expect([read.mock.calls.length, cancel.mock.calls.length]).toEqual([0, 1]);
	}
	const secret = "https://gateway.example secret-gateway-key owner@example.com account-identity";
	for (const mode of ["network", "invalid-json", "body-error", "redirect"] as const) {
		const m = http(() => {
			if (mode === "network") throw new Error(secret);
			if (mode === "invalid-json") return new Response(secret);
			if (mode === "redirect") return new Response(secret, { status: 302, headers: { Location: "https://evil.example" } });
			return new Response(new ReadableStream({ start: (c) => c.error(new Error(secret)) }));
		});
		await safeErr(query(), /Magpie quotas/), expect(m).toHaveBeenCalledTimes(2);
	}
	const received: (string | undefined)[] = [];
	let destHits = 0;
	const dest = await fx.startHttpServer((_r, res) => (destHits++, res.end("{}")));
	const gw = await fx.startHttpServer((r, res) => {
		received.push(r.headers.authorization);
		res.writeHead(302, { Location: `${dest.origin}/secret-gateway-key` });
		res.end("owner@example.com account-identity");
	});
	try {
		vi.unstubAllGlobals();
		const err = await safeErr(queryMagpieQuotaWait({ ...conn, origin: gw.origin }, req), /Magpie quotas request failed/);
		expect(err.message).not.toMatch(/127\.0\.0\.1/);
		expect([received.length > 0, received.every((a) => a === `Bearer ${conn.apiKey}`), destHits]).toEqual([true, true, 0]);
	} finally {
		await Promise.all([gw.close(), dest.close()]);
	}
	http(list(), () => new Response("owner@example.com secret-gateway-key", { status: 403 }));
	for (const directModel of [undefined, "gpt-6-astra", "unknown/gpt-6-astra"])
		await safeErr(query({ directModel }), /Magpie route.*HTTP 403/);
	await waitOk(60_000, ["remote/codex"], { directModel: direct });
	const max = 1024 * 1024;
	for (const mode of ["headers", "stream", "multibyte"] as const) {
		const cancel = vi.fn();
		const bytes = mode === "multibyte" ? new TextEncoder().encode("ü".repeat(max / 2 + 1)) : new Uint8Array(max + 1);
		const start = (c: ReadableStreamDefaultController<Uint8Array>) =>
			void (mode !== "headers" && (c.enqueue(bytes.subarray(0, 512)), c.enqueue(bytes.subarray(512))));
		const init = mode === "headers" ? { headers: { "content-length": String(max + 1) } } : {};
		http(() => new Response(new ReadableStream<Uint8Array>({ start, cancel }), init));
		await safeErr(query(), /exceeds 1 MiB/), expect(cancel).toHaveBeenCalledOnce();
	}
	http(() => new Response(JSON.stringify(list()).padEnd(max), { headers: { "content-length": String(max) } })), await waitOk();

	vi.useFakeTimers({ now: NOW });
	for (const ep of ["quotas", "route"] as const) {
		vi.setSystemTime(NOW);
		const sigs: AbortSignal[] = [];
		fx.stubFetch(async (i: string, init: RequestInit) => {
			sigs.push(init.signal as AbortSignal);
			return i.includes(`/magpie/${ep}`) ? new Promise<Response>(() => {}) : Response.json(ep === "route" ? list() : route());
		});
		const p = safeErr(query(), `Magpie ${ep} request timed out after 15 seconds.`);
		await adv(14_999), expect(sigs.some((s) => !s.aborted)).toBe(true);
		await adv(1), await p;
		expect([sigs.every((s) => s.aborted), vi.getTimerCount()]).toEqual([true, 0]);
	}
	vi.setSystemTime(NOW);
	const cancel = vi.fn(() => new Promise<void>(() => {}));
	fx.stubFetch(async (i: string) => {
		if (!i.includes("/quotas")) return Response.json(route());
		await new Promise((r) => setTimeout(r, 10_000));
		return new Response(new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode("{")), cancel }));
	});
	const p1 = safeErr(query(), "Magpie quotas request timed out after 15 seconds.");
	await adv(15_000), await p1;
	expect([cancel.mock.calls.length, vi.getTimerCount()]).toEqual([1, 0]);
	vi.setSystemTime(NOW);
	fx.stubFetch(async (i: string) => (i.includes("/quotas") ? Response.json(list()) : new Promise<Response>(() => {})));
	const p2 = query({ directModel: direct });
	await adv(15_000), await expect(p2).resolves.toEqual({ dueAt: NOW + 60_000, providers: ["remote/codex"] });
	vi.useRealTimers();

	const [mPre, pre] = [http(), new AbortController()];
	pre.abort(new Error("secret-gateway-key https://gateway.example owner@example.com"));
	const ePre = await safeErr(query({}, pre.signal), /cancelled/);
	expect([ePre.name, mPre.mock.calls.length]).toEqual(["AbortError", 0]);
	for (const mode of ["headers", "body"] as const) {
		const [c, sigs, can, started] = [new AbortController(), [] as AbortSignal[], vi.fn(), fx.deferred()];
		fx.stubFetch(async (_i: string, init: RequestInit) => {
			sigs.push(init.signal as AbortSignal);
			if (mode === "headers") return (started.resolve(), new Promise<Response>(() => {}));
			return new Response(new ReadableStream<Uint8Array>({ pull: () => started.resolve(), cancel: can }));
		});
		const pend = safeErr(query({ directModel: direct }, c.signal));
		await started.promise, c.abort(new Error("secret-gateway-key https://gateway.example owner@example.com"));
		expect([(await pend).name, sigs.length, sigs.every((s) => s.aborted)]).toEqual(["AbortError", 2, true]);
		if (mode === "body") expect(can).toHaveBeenCalledTimes(2);
	}
	const badO1 =
		"https://owner@example.com|https://gateway.example/?secret=key|https://gateway.example/#key|http://127.0.0.1:3425/?|http://127.0.0.1:3425/#";
	const badO2 =
		"http://127.0.0.1:3425?|http://127.0.0.1:3425#|https://gateway.example/v1|file:///secret-gateway-key|https://gateway.example@evil.example";
	for (const origin of [...badO1.split("|"), ...badO2.split("|")]) {
		const m = http();
		await safeErr(queryMagpieQuotaWait({ ...conn, origin }, req), /Invalid Magpie connection/);
		expect(m).not.toHaveBeenCalled();
	}
});
