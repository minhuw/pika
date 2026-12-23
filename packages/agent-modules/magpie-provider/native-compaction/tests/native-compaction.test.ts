import type { Model } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fx from "../../tests/helpers/fixtures.ts";
import { piInput } from "../../tests/helpers/replay.ts";
import { isEligibleModel, type MagpieCompactionConfig, registerNativeCompaction } from "../lifecycle.ts";
import * as nc from "../native-compaction.ts";

const model = fx.magpieModel();
const cfg: MagpieCompactionConfig = { enabled: true, models: [model.id], fallbackToBuiltin: true };
const uIn = (text: string) => ({ role: "user", content: [{ type: "input_text", text }] });
const op = (encrypted_content = "opaque") => ({ type: "compaction", encrypted_content });
const frame = (v: unknown) => `data: ${JSON.stringify(v)}\n\n`;
const [sseHdr, jsonHdr] = [{ "content-type": "text/event-stream" }, { "content-type": "application/json" }];
const detailsOf = (m: Model<any>, h: unknown[], version = nc.NATIVE_COMPACTION_VERSION, endpoint = "responses") => {
	return { kind: nc.NATIVE_COMPACTION_KIND, version, endpoint, modelKey: nc.modelKey(m), replacementHistory: h };
};
const headers0 = nc.buildCompactHeaders({ apiKey: "synthetic-gateway-key", sessionId: "session" });
const baseReq = { url: "https://gateway.example/v1/responses", headers: headers0, body: nc.buildCompactRequestBody(model, []), model };
const compact = (o: Partial<Parameters<typeof nc.callRemoteCompaction>[0]>) => nc.callRemoteCompaction({ ...baseReq, ...o });
const mkFetch = (fn: typeof fetch) => vi.fn<typeof fetch>(fn);
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const sseRes = (text: string, leaveOpen = false) => {
	const cancel = vi.fn();
	const start = (c: ReadableStreamDefaultController<Uint8Array>) => {
		for (const b of new TextEncoder().encode(text)) c.enqueue(Uint8Array.of(b));
		if (!leaveOpen) c.close();
	};
	const body = new ReadableStream<Uint8Array>({ start, cancel });
	return { response: new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } }), body, cancel };
};
const expectClosed = (s: { body: ReadableStream; cancel: ReturnType<typeof vi.fn> }, f?: ReturnType<typeof vi.fn>) => (
	f && expect(f).toHaveBeenCalledOnce(), expect([s.cancel.mock.calls.length, s.body.locked]).toEqual([1, false])
);

it("derives /v1/responses, rejects legacy/invalid URLs, builds headers, and normalizes request items", () => {
	for (const u of ["https://gateway.example", "https://gateway.example/", "https://gateway.example/v1", "https://gateway.example/v1/"])
		expect(nc.resolveCompactUrl(u)).toBe("https://gateway.example/v1/responses");
	expect(nc.resolveCompactUrl("http://127.0.0.1:3425/v1")).toBe("http://127.0.0.1:3425/v1/responses");
	for (const u of ["https://gateway.example/v1/responses/compact", "https://gateway.example/responses/compact/"])
		expect(() => nc.resolveCompactUrl(u)).toThrow(/origin, optionally ending in \/v1/);
	const badU = [
		undefined,
		..."|   |not-a-url|ftp://gateway.example/v1|https://user:pass@gateway.example/v1|http://127.0.0.1:3425/?|http://127.0.0.1:3425/#".split(
			"|",
		),
	];
	for (const u of [...badU, ..."v1?x=1|v1#frag|v1?|v1#|v1/responses|v2".split("|").map((s) => `https://gateway.example/${s}`)])
		expect(() => nc.resolveCompactUrl(u)).toThrow();
	const hdrIn = { "chatgpt-account-id": "drop", "x-extra": "kept" };
	const h = nc.buildCompactHeaders({ apiKey: "plain-gateway-key", headers: hdrIn, sessionId: "s1" });
	const got = ["authorization", "chatgpt-account-id", "x-extra", "accept", "x-codex-beta-features"].map((k) => h.get(k));
	expect(got).toEqual(["Bearer plain-gateway-key", null, "kept", "text/event-stream, application/json", "remote_compaction_v2"]);
	const [u, trig] = [[uIn("hello")], { type: "compaction_trigger" }];
	expect(nc.buildCompactRequestBody(model, u)).toEqual({ model: model.id, stream: true, instructions: "", input: [...u, trig] });
	const msg = { type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: "hello", annotations: [] }] };
	const search = { type: "tool_search_output", call_id: "search_1", execution: "client", status: "completed", tools: [] };
	const rs = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" };
	const inp = [{ ...rs, status: "completed" }, { ...msg, status: "completed" }, search];
	expect(nc.buildCompactRequestBody(model, inp).input).toEqual([rs, msg, search, trig]);
	expect(inp[0]).toHaveProperty("status", "completed");
});

it.each(["compaction", "custom"] as const)(
	"preserves %s checkpoints with tails, omissions, edits, errors, and length recovery",
	(cpType) => {
		const mk = () => {
			const session = SessionManager.inMemory();
			const addU = (content: string, timestamp = 1) => session.appendMessage({ role: "user", content, timestamp });
			const beforeId = addU("pre-checkpoint history", 0);
			const history = [uIn("retained canonical input"), op()];
			const d = detailsOf(model, history);
			cpType === "compaction"
				? session.appendCompaction("native marker", beforeId, 100, d)
				: session.appendCustomEntry(nc.NATIVE_COMPACTION_KIND, d);
			const check = (expected: unknown[], excludeLastAssistantError?: boolean) => {
				const branch = session.getBranch();
				const orig = structuredClone(branch);
				expect(nc.effectiveInputForBranch({ branch, model, tools: [], excludeLastAssistantError })).toEqual(expected);
				expect(branch).toEqual(orig);
			};
			return { session, addU, beforeId, history, check };
		};
		const s1 = mk();
		s1.check(s1.history), s1.addU("tail"), s1.check([...s1.history, uIn("tail")]);
		const s2 = mk();
		s2.session.appendContextEdit(s2.addU("omit me"), null), s2.check(s2.history);
		const s3 = mk();
		const tid = s3.addU("original tail");
		for (const edit of [{ content: "first replacement" }, null, { content: "latest replacement" }]) s3.session.appendContextEdit(tid, edit);
		s3.session.appendContextEdit(s3.beforeId, { content: "must not reappear" });
		s3.check([...s3.history, uIn("latest replacement")]);
		for (const following of ["metadata", "context edit"] as const) {
			const s = mk();
			const id = s.addU("important tail");
			s.session.appendMessage(fauxAssistantMessage("failed response", { stopReason: "error" }));
			following === "metadata" ? s.session.appendCustomEntry("metadata", {}) : s.session.appendContextEdit(id, { content: "edited tail" });
			s.check([...s.history, uIn(following === "metadata" ? "important tail" : "edited tail")], true);
		}
		for (const excludeErr of [false, true]) {
			const s = mk();
			s.addU("retry this request");
			const call = { type: "toolCall" as const, id: "truncated-call", name: "read", arguments: { path: "abandoned.txt" } };
			const aId = s.session.appendMessage(fauxAssistantMessage(call, { stopReason: "length" }));
			const content = [{ type: "text" as const, text: "abandoned" }];
			const toolRes = { role: "toolResult" as const, toolCallId: "truncated-call", toolName: "read", content, isError: true, timestamp: 2 };
			s.session.appendContextEdit(aId, null), s.session.appendContextEdit(s.session.appendMessage(toolRes), null);
			s.check([...s.history, uIn("retry this request")], excludeErr);
		}
	},
);

it("enforces eligibility, replays checkpoints, validates v2 budgets/legacy v1, and parses JSON/SSE responses", async () => {
	const foreign = fx.magpieModel({ provider: "other", id: "gpt-6-luna" });
	const [sealed, sealedUp] = [op("sealed-✓"), op("upstream-sealed-checkpoint")];
	const doneRes = { status: "completed", output: [sealed], usage: { input_tokens: 10, output_tokens: 5 } };
	const doneEvt = { type: "response.completed", response: doneRes };
	expect([isEligibleModel(model, cfg), isEligibleModel(model, { ...cfg, enabled: false })]).toEqual([true, false]);
	for (const m of [{ ...model, api: "openai-completions" as const }, { ...model, id: "group/fast" }, foreign])
		expect(isEligibleModel(m, cfg)).toBe(false);
	const [input, trig] = [[uIn("remember this")], { type: "compaction_trigger" }];
	const url0 = nc.resolveCompactUrl(model.baseUrl);
	const hdr0 = nc.buildCompactHeaders({ apiKey: "magpie-pi", sessionId: "test-session" });
	const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
		const reqMeta = [url, init?.redirect, new Headers(init?.headers).get("authorization")];
		expect(reqMeta).toEqual(["http://127.0.0.1:3425/v1/responses", "error", "Bearer magpie-pi"]);
		expect(JSON.parse(String(init?.body))).toEqual({ model: model.id, stream: true, instructions: "", input: [...input, trig] });
		return Response.json({ output: [sealedUp] });
	}) as typeof fetch;
	const body0 = nc.buildCompactRequestBody(model, input);
	const remote = await nc.callRemoteCompaction({ url: url0, headers: hdr0, body: body0, model, fetchImpl });
	expect(remote.replacementHistory).toEqual([...input, sealedUp]);
	const sess = SessionManager.inMemory();
	const fid = sess.appendMessage({ role: "user", content: "remember this", timestamp: 0 });
	sess.appendCompaction("native marker", fid, 100, detailsOf(model, remote.replacementHistory));
	sess.appendMessage({ role: "user", content: "continue", timestamp: 1 });
	expect(nc.effectiveInputForBranch({ branch: sess.getBranch(), model, tools: [] })).toEqual([...input, sealedUp, uIn("continue")]);
	expect(() => nc.effectiveInputForBranch({ branch: sess.getBranch(), model: foreign, tools: [] })).toThrow();
	const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
	for (const type of ["compaction", "compaction_summary"]) {
		const val = { object: "response.compaction", output: [uIn("hello"), { id: "cmp_1", type, encrypted_content: "opaque" }], usage };
		const p = nc.parseCompactResponse(val);
		expect(p.output).toEqual(val.output);
		expect(p.output).not.toBe(val.output);
	}
	const badO1 = [{ type: "message", role: "user", content: "hello" }];
	const badO2 = [{ type: "compaction_summary", encrypted_content: "one" }, op("two")];
	for (const output of [badO1, badO2]) expect(() => nc.parseCompactResponse({ output })).toThrow("expected exactly one");
	const aMsg = { type: "message", role: "assistant", content: [{ type: "output_text", text: "drop" }] };
	const fc = { type: "function_call", call_id: "c1", name: "bash", arguments: "{}" };
	const fco = { type: "function_call_output", call_id: "c1", output: "drop" };
	const mix = [uIn("keep first"), { type: "reasoning", encrypted_content: "old" }, aMsg, fc, fco, uIn("keep last")];
	const out = [op()];
	expect(nc.buildRemoteCompactionV2ReplacementHistory(mix, out)).toEqual([mix[0], mix[5], out[0]]);
	const trunc = nc.buildRemoteCompactionV2ReplacementHistory([uIn("older"), uIn("x".repeat(300_000))], out);
	const tLen = ((trunc[0]?.content as Array<{ text: string }> | undefined)?.[0]?.text ?? "").length;
	expect([trunc.length, tLen, trunc[1]]).toEqual([2, 256_000, out[0]]);
	const imgs = Array.from({ length: 65 }, (_, i) => ({ type: "input_image", image_url: `data:image/png;base64,i-${i}` }));
	const imgRes = nc.buildRemoteCompactionV2ReplacementHistory([{ role: "user", content: imgs }], out);
	expect([(imgRes[0]?.content as unknown[] | undefined)?.length, imgRes[1]]).toEqual([62, out[0]]);
	expect(nc.shouldFallbackToBuiltinCompaction({ checkpoint: { status: "none" }, fallbackToBuiltin: true })).toBe(true);
	expect(nc.shouldFallbackToBuiltinCompaction({ checkpoint: { status: "none" }, fallbackToBuiltin: false })).toBe(false);
	const v1 = { ...detailsOf(model, out, 1, "responses/compact"), modelKey: "cliproxyapi:cliproxyapi-codex-responses:gpt-6-luna" };
	const cpA = { type: "compaction", id: "cmp_1", parentId: null, timestamp: new Date().toISOString(), summary: "m" };
	const cp = nc.findNativeCheckpoint([
		{ ...cpA, firstKeptEntryId: "m1", tokensBefore: 100, details: v1 } as Parameters<typeof nc.findNativeCheckpoint>[0][number],
	]);
	expect([cp.status, nc.shouldFallbackToBuiltinCompaction({ checkpoint: cp, fallbackToBuiltin: true })]).toEqual(["invalid", false]);
	const [keep, keepBody] = [[uIn("keep me")], nc.buildCompactRequestBody(model, [uIn("keep me")])];
	const keepRes = await compact({ body: keepBody, fetchImpl: async () => Response.json({ output: out, usage }) });
	expect(keepRes.replacementHistory).toEqual([keep[0], out[0]]);
	const errObj = { error: { message: "auth_unavailable: no auth available", type: "server_error", code: "internal_server_error" } };
	const fAuth = mkFetch(async () => new Response(JSON.stringify(errObj), { status: 503 }));
	await expect(compact({ fetchImpl: fAuth })).rejects.toThrow(/auth_unavailable/);
	expect(fAuth).toHaveBeenCalledOnce();
	const fGate = mkFetch(async (_u, init) => {
		if (JSON.parse(String(init?.body)).stream !== true) return new Response("stream only", { status: 400 });
		expect(new Headers(init?.headers).get("accept")).toContain("text/event-stream");
		return sseRes(frame({ type: "response.output_item.done", item: sealed }) + frame(doneEvt)).response;
	});
	const e400 = "Native Responses compaction failed (400): bad_request";
	await expect(compact({ body: { ...baseReq.body, stream: false }, fetchImpl: fGate })).rejects.toThrow(e400);
	expect(fGate).toHaveBeenCalledTimes(1);
	const res = await compact({ fetchImpl: fGate });
	expect([res.replacementHistory, fGate.mock.calls.length]).toEqual([[sealed], 2]);
	expect(res.usage).toMatchObject({ input: 10, output: 5, totalTokens: 15 });
	for (const nl of ["\n", "\r\n", "\r"]) {
		const l1 = [": heartbeat", "id: ignored", "event: response.completed", 'data: {"type":"response.completed",'];
		const s = sseRes(`${[...l1, `data: "response":${JSON.stringify(doneRes)}}`, "", ""].join(nl)}: still open\n`, true);
		await expect(compact({ fetchImpl: async () => s.response })).resolves.toMatchObject({ replacementHistory: [sealed] });
		expectClosed(s);
	}
});

it("fails closed on malformed SSE, caps retries, honors aborts/timeouts, sanitizes errors, and bounds response sizes", async () => {
	const sealed = op("sealed-✓");
	const doneRes = { status: "completed", output: [sealed], usage: { input_tokens: 10, output_tokens: 5 } };
	const doneEvt = { type: "response.completed", response: doneRes };
	const fr = (type: string, extra: Record<string, unknown> = {}) => frame({ type, ...extra });
	const pushSse = (arr: ReturnType<typeof sseRes>[], t: string, open = false) => {
		const s = sseRes(t, open);
		return (arr.push(s), s.response);
	};
	const bf1 = [fr("response.output_item.done", { item: sealed }), "data: [DONE]\n\n", "data: {bad}\n\n", "data: null\n\n"];
	const bf2 = [frame(doneEvt).trimEnd(), fr("response.failed", { response: doneRes }), fr("response.incomplete", { response: doneRes })];
	const bf3 = [fr("error", { message: "upstream error" }), fr("response.error", { error: { message: "upstream error" } })];
	const bf4 = [
		fr("response.completed", { response: { ...doneRes, status: "failed" } }),
		fr("response.completed", { response: { output: [] } }),
	];
	const bf5 = [
		fr("response.completed", { response: { ...doneRes, error: { message: "failed" } } }),
		`event: response.failed\n${frame(doneEvt)}`,
	];
	const badFrames = [...bf1, ...bf2, ...bf3, ...bf4, ...bf5];
	const maxD = nc.MAX_RETRY_DELAY_MS;
	const checkBackoff = async (status: number, headers: Record<string, string>, waits: number[]) => {
		const f = mkFetch(async () => new Response("overloaded", { status, headers }));
		const p = expect(compact({ fetchImpl: f })).rejects.toThrow(`(${status})`);
		await tick(0);
		for (const [i, w] of waits.entries())
			await tick(w - 1), expect(f).toHaveBeenCalledTimes(i + 1), await tick(1), expect(f).toHaveBeenCalledTimes(i + 2);
		await p, expect(vi.getTimerCount()).toBe(0);
	};
	await fx.withFakeTimers(async () => {
		for (const text of badFrames) {
			const [streams, open] = [[] as ReturnType<typeof sseRes>[], text === "data: {bad}\n\n"];
			const f = mkFetch(async () => pushSse(streams, text, open));
			const p = expect(compact({ fetchImpl: f })).rejects.toThrow();
			await vi.runAllTimersAsync(), await p, expect(f).toHaveBeenCalledTimes(3);
			for (const s of streams) expect(s.body.locked).toBe(false), open && expect(s.cancel).toHaveBeenCalledOnce();
		}
		await checkBackoff(429, {}, [1000, 2000]);
		await checkBackoff(503, { "retry-after": "2" }, [2000, 2000]);
		await checkBackoff(429, { "retry-after-ms": "999999999" }, [maxD, maxD]);
		await checkBackoff(429, { "retry-after": "86400" }, [maxD, maxD]);
		await checkBackoff(429, { "retry-after": "Wed, 21 Oct 2099 07:28:00 GMT" }, [maxD, maxD]);
		for (const headers of [{ "retry-after": "60" }, { "retry-after": "0" }]) {
			const reason = new Error("pre-aborted");
			const f = mkFetch(async () => new Response("overloaded", { status: 503, headers }));
			await expect(compact({ signal: AbortSignal.abort(reason), fetchImpl: f })).rejects.toBe(reason);
			expect([f.mock.calls.length, vi.getTimerCount()]).toEqual([1, 0]);
		}
		const c3 = new AbortController();
		const res503a = new Response("overloaded", { status: 503, headers: { "retry-after": "30" } });
		const f3 = mkFetch(async () => (c3.abort("non-error reason"), res503a));
		await expect(compact({ signal: c3.signal, fetchImpl: f3 })).rejects.toThrow("Compaction aborted");
		expect([f3.mock.calls.length, vi.getTimerCount(), nc.DEFAULT_REMOTE_COMPACTION_TIMEOUT_MS > 0]).toEqual([1, 0, true]);
		const sigs: (AbortSignal | null | undefined)[] = [];
		const stall = mkFetch((_u, init) => (sigs.push(init?.signal), new Promise<Response>(() => {})));
		const a1 = expect(compact({ fetchImpl: stall, timeoutMs: 250 })).rejects.toThrow("timed out after 250ms");
		await tick(249), expect(sigs[0]?.aborted).toBe(false), await tick(1), expect(sigs[0]?.aborted).toBe(true);
		await tick(999), expect(stall).toHaveBeenCalledTimes(1), await tick(1), expect(stall).toHaveBeenCalledTimes(2);
		await tick(250 + 2000 + 250), await a1;
		expect([stall.mock.calls.length, sigs.every((s) => s?.aborted), vi.getTimerCount()]).toEqual([3, true, 0]);
		const streams: ReturnType<typeof sseRes>[] = [];
		const sseStall = mkFetch(async () => pushSse(streams, ": heartbeat\n\n", true));
		const a2 = expect(compact({ fetchImpl: sseStall, timeoutMs: 250 })).rejects.toThrow("timed out after 250ms");
		await vi.runAllTimersAsync(), await a2;
		expect([sseStall.mock.calls.length, vi.getTimerCount()]).toEqual([3, 0]);
		for (const s of streams) expectClosed(s);
		for (const [timeoutMs, adv] of [
			[5_000, 100],
			[250, 750],
		] as const) {
			const [c, reason] = [new AbortController(), new Error("caller aborted")];
			let lastSig: AbortSignal | null | undefined;
			const f = mkFetch((_u, init) => ((lastSig = init?.signal), new Promise<Response>(() => {})));
			const p = expect(compact({ signal: c.signal, fetchImpl: f, timeoutMs })).rejects.toBe(reason);
			await tick(adv), c.abort(reason), await p;
			expect([lastSig?.aborted, f.mock.calls.length, vi.getTimerCount()]).toEqual([true, 1, 0]);
		}
		const badJsonF = mkFetch(async () => new Response("Bearer json-7a8b9c", { status: 200, headers: jsonHdr }));
		const pJson = fx.catchError(compact({ fetchImpl: badJsonF }));
		await vi.runAllTimersAsync();
		const eJson = await pJson;
		expect([eJson.message, eJson.message.includes("json-7a8b9c")]).toEqual(["Native Responses returned invalid JSON.", false]);
	});
	const [r1, s1] = [new Error("already cancelled"), sseRes("", true)];
	const f1 = mkFetch(async () => s1.response);
	await expect(compact({ signal: AbortSignal.abort(r1), fetchImpl: f1 })).rejects.toBe(r1);
	expectClosed(s1, f1);
	const [ctrl, r2] = [new AbortController(), new Error("cancel compaction")];
	let sig: AbortSignal | null | undefined;
	const p2 = fx.pullStream(() => ctrl.abort(r2), { highWaterMark: 0 });
	const f2 = mkFetch(async (_u, init) => {
		sig = init?.signal;
		expect([sig instanceof AbortSignal, sig?.aborted]).toEqual([true, false]);
		return new Response(p2.body, { headers: sseHdr });
	});
	await expect(compact({ signal: ctrl.signal, fetchImpl: f2 })).rejects.toBe(r2);
	expect([sig?.aborted, sig?.reason]).toEqual([true, r2]);
	expectClosed(p2, f2);
	const checkErr = async (resp: Response, msg: string, secret: RegExp) => {
		const f = mkFetch(async () => resp);
		const err = await fx.catchError(compact({ fetchImpl: f }));
		expect(err).toBeInstanceOf(nc.RemoteCompactionError);
		expect([err.message, f.mock.calls.length, secret.test(err.message)]).toEqual([msg, 1, false]);
	};
	const b401 = JSON.stringify({ error: { message: "Bearer body-9f8e7d" } });
	const m401 = "Native Responses compaction failed (401): unauthorized";
	await checkErr(new Response(b401, { status: 401, statusText: "status-1a2b3c" }), m401, /body-9f8e7d|status-1a2b3c/);
	const sseE = frame({ type: "error", error: { message: "auth_unavailable for sse-4d5e6f" } });
	const mSse = "Native Responses compaction stream failed (error): auth_unavailable";
	await checkErr(new Response(sseE, { status: 200, headers: sseHdr }), mSse, /sse-4d5e6f/);
	const [sz, pre, fill] = [
		4096,
		new TextEncoder().encode("auth_unavailable: token=synthetic-prefix-secret-001 "),
		new Uint8Array(4096).fill(0x61),
	];
	for (const [status, code, inPrefix] of [
		[503, "auth_unavailable", true],
		[400, "bad_request", false],
	] as const) {
		const chunkOf = (n: number) => (inPrefix ? (n === 1 ? pre : fill) : n * sz > nc.MAX_ERROR_PREFIX_BYTES + sz * 2 ? pre : fill);
		const s = fx.pullStream((c, n) => c.enqueue(chunkOf(n)));
		const f = mkFetch(async () => new Response(s.body, { status }));
		const err = (await fx.catchError(compact({ fetchImpl: f }))) as nc.RemoteCompactionError;
		expect(err).toBeInstanceOf(nc.RemoteCompactionError);
		expect([err.code, err.status, err.message]).toEqual([code, status, `Native Responses compaction failed (${status}): ${code}`]);
		expect(err.message).not.toContain("synthetic-prefix-secret-001");
		expectClosed(s, f);
		expect(s.pulls() * sz).toBeLessThanOrEqual(nc.MAX_ERROR_PREFIX_BYTES + sz * 2);
	}
	const bigLen = String(nc.MAX_COMPACT_RESPONSE_BYTES + 1);
	const sizeCases = [
		["application/json", new Uint8Array(1024), new Uint8Array(1024 * 1024).fill(0x20)],
		["text/event-stream", new TextEncoder().encode(": heartbeat\n\n"), new TextEncoder().encode(`: ${"x".repeat(1024 * 1024 - 4)}\n\n`)],
	] as const;
	const checkTooLarge = async (s: ReturnType<typeof fx.pullStream>, headers: Record<string, string>) => {
		const f = mkFetch(async () => new Response(s.body, { status: 200, headers }));
		await expect(compact({ fetchImpl: f })).rejects.toThrow("Native Responses compaction failed: response_too_large");
		expectClosed(s, f);
	};
	for (const [ct, head, chunk] of sizeCases) {
		const [hs, ss] = [fx.pullStream((c) => c.enqueue(head)), fx.pullStream((c) => c.enqueue(chunk))];
		await checkTooLarge(hs, { "content-type": ct, "content-length": bigLen });
		await checkTooLarge(ss, { "content-type": ct });
		expect(ss.pulls() * chunk.byteLength).toBeLessThanOrEqual(nc.MAX_COMPACT_RESPONSE_BYTES + chunk.byteLength * 2);
	}
});

afterEach(() => vi.unstubAllGlobals());

it("runs Magpie-owned lifecycle: replay, alias, optouts, fail-closed, config/auth errors, command, and sanitized UI notices", async () => {
	const lm = (provider = "magpie", id = "test-model") =>
		fx.magpieModel({ provider, id, name: "Test", baseUrl: "https://gateway.example/v1", contextWindow: 100000, maxTokens: 1000 });
	const sealed = op("sealed");
	const reg = (overrides: Partial<MagpieCompactionConfig> = {}, broken = false) => {
		const c: MagpieCompactionConfig = { enabled: true, models: ["test-model"], fallbackToBuiltin: true, ...overrides };
		const { pi, handlers, commands, emit } = fx.createMockPi();
		registerNativeCompaction(pi, () => {
			if (broken) throw new Error("bad config");
			return c;
		});
		return { handlers, emit, commands };
	};
	const fix = (current: string | Model<any> = "magpie", checkpoint?: string | Model<any>, malformed = false) => {
		const [cur, cp] = [typeof current === "string" ? lm(current) : current, typeof checkpoint === "string" ? lm(checkpoint) : checkpoint];
		const session = SessionManager.inMemory();
		const fid = session.appendMessage({ role: "user", content: "task", timestamp: 0 });
		if (cp) session.appendCompaction("marker", fid, 100, detailsOf(cp, malformed ? [] : [sealed]));
		const [abort, notify, auth] = [vi.fn(), vi.fn(), vi.fn(async () => ({ ok: true, apiKey: "secret", headers: {} }))];
		const base = { model: cur, sessionManager: session, abort, hasUI: true, ui: { notify } };
		const ctx = { ...base, modelRegistry: { getApiKeyAndHeaders: auth } } as unknown as ExtensionContext;
		const prep = { firstKeptEntryId: fid, tokensBefore: 100 };
		const evBase = { type: "session_before_compact", branchEntries: session.getBranch(), reason: "manual", willRetry: false };
		const event = { ...evBase, preparation: prep, signal: new AbortController().signal };
		const payload = { model: cur.id, input: ["stale"], messages: ["stale"], previous_response_id: "stale" };
		const before = async (r: ReturnType<typeof reg>) => {
			const input = await piInput(ctx, r.handlers.get("context") ?? []);
			return r.emit("before_provider_request", { payload: { ...payload, input } }, ctx) as Promise<any>;
		};
		const runC = (emit: ReturnType<typeof reg>["emit"]) => emit("session_before_compact", event, ctx) as Promise<any>;
		const context = (emit: ReturnType<typeof reg>["emit"]) =>
			emit("context", { messages: [{ role: "compactionSummary" }, { role: "user" }] }, ctx);
		return { ctx, event, abort, notify, auth, before, compact: runC, context };
	};
	const r0 = reg();
	const { emit } = r0;
	const [f, fOk] = [fix("magpie", "magpie"), fx.stubJson({ output: [sealed] })];
	expect(await f.before(r0)).toEqual({ model: "test-model", input: [sealed] });
	expect(await f.context(emit)).toEqual({
		messages: [expect.objectContaining({ role: "custom", customType: nc.NATIVE_COMPACTION_KIND }), { role: "user" }],
	});
	const res = await f.compact(emit);
	const gotOk = [res.compaction.details.modelKey, fOk.mock.calls[0]?.[0], f.abort.mock.calls.length];
	expect(gotOk).toEqual([nc.modelKey(lm("magpie")), "https://gateway.example/v1/responses", 0]);
	expect(res.compaction.summary).toContain("Magpie");
	const other = fix("other");
	fOk.mockClear();
	const gotOther = [await other.before(r0), await other.context(emit), await other.compact(emit), fOk.mock.calls.length];
	expect(gotOther).toEqual([undefined, undefined, undefined, 0]);
	const target = lm("magpie", "auto/gpt-6-astra");
	const alias = { ...target, id: "gpt-6-astra", magpieAliasTarget: target.id };
	const [fa, ra] = [fix(alias, target), reg({ models: [target.id] })];
	expect(await fa.before(ra)).toEqual({ model: alias.id, input: [sealed] });
	const ac = await fa.compact(ra.emit);
	const gotAlias = [ac.compaction.details.modelKey, JSON.parse(String(fOk.mock.calls[0]?.[1]?.body)).model, fa.abort.mock.calls.length];
	expect(gotAlias).toEqual([nc.modelKey(target), target.id, 0]);
	for (const opt of [{ enabled: false }, { models: [] }]) {
		const [ro, fo] = [reg(opt), fix("magpie", "magpie")];
		const gotOpt = [(await fo.before(ro)).input, await fo.compact(ro.emit), fo.auth.mock.calls.length, await fix("magpie").compact(ro.emit)];
		expect(gotOpt).toEqual([[sealed], { cancel: true }, 0, undefined]);
	}
	const checkBad = async (cur: string, cp: string, bad: boolean) => {
		const fm = fix(cur, cp, bad);
		expect(await fm.before(r0)).toEqual({ model: "test-model", input: [] });
		expect([fm.abort.mock.calls.length, await fm.compact(emit), fm.auth.mock.calls.length]).toEqual([1, { cancel: true }, 0]);
	};
	await checkBad("magpie", "other", false);
	await checkBad("other", "magpie", false);
	await checkBad("magpie", "magpie", true);
	await checkBad("third-party", "removed-provider", false);
	await checkBad("third-party", "removed-provider", true);
	await checkBad("removed-provider", "removed-provider", true);
	const [broken, bf] = [reg({}, true), fix("magpie")];
	expect([await bf.compact(broken.emit), bf.auth.mock.calls.length]).toEqual([{ cancel: true }, 0]);
	await expect(broken.commands.get("magpie-native-compaction")!.handler("", bf.ctx)).resolves.toBeUndefined();
	expect(bf.notify).toHaveBeenLastCalledWith("Magpie native compaction configuration failed: bad config", "error");
	const checkFb = async (cp: string | undefined, fallbackToBuiltin: boolean, expected: unknown) => {
		const fFb = fix("magpie", cp);
		fFb.auth.mockRejectedValue(new Error("authentication failed"));
		expect(await fFb.compact(reg({ fallbackToBuiltin }).emit)).toEqual(expected);
	};
	await checkFb(undefined, true, undefined);
	await checkFb(undefined, false, { cancel: true });
	await checkFb("magpie", true, { cancel: true });
	const af = fix("magpie");
	(af.event.signal = AbortSignal.abort()), af.auth.mockRejectedValue(new Error("aborted"));
	expect(await af.compact(reg().emit)).toEqual({ cancel: true });
	const [cf, cmd] = [fix("magpie"), reg().commands.get("magpie-native-compaction")!];
	await cmd.handler("unexpected", cf.ctx), expect(cf.notify).toHaveBeenLastCalledWith("Usage: /magpie-native-compaction", "error");
	await cmd.handler("", cf.ctx),
		expect(cf.notify).toHaveBeenLastCalledWith(expect.stringContaining("Enabled for magpie/test-model"), "info");
	const body503 = JSON.stringify({ error: { message: "auth_unavailable: secret=synthetic-lifecycle-secret" } });
	const sseBody = frame({ type: "error", error: { message: "auth_unavailable: synthetic-lifecycle-secret" } });
	const over = fx.pullStream((c) => c.enqueue(new Uint8Array(1024)));
	const overHdr = { ...jsonHdr, "content-length": String(nc.MAX_COMPACT_RESPONSE_BYTES + 1) };
	const failPfx = "Magpie native compaction failed";
	const checkUi = async (fb: boolean, resFn: () => Response, out: unknown, msg: string, level: string) => {
		const [mock, fxCase] = [fx.stubFetch(async () => resFn()), fix("magpie")];
		expect([await fxCase.compact(reg({ fallbackToBuiltin: fb }).emit), mock.mock.calls.length]).toEqual([out, 1]);
		expect(fxCase.notify).toHaveBeenCalledWith(msg, level);
		expect(String(fxCase.notify.mock.calls[0]?.[0])).not.toMatch(/synthetic-(?:lifecycle|status)-secret/);
	};
	const res503 = () => new Response(body503, { status: 503, statusText: "synthetic-status-secret" });
	await checkUi(true, res503, undefined, `${failPfx}; falling back to Pi's built-in summarizer. HTTP 503 (auth_unavailable).`, "warning");
	await checkUi(false, res503, { cancel: true }, `${failPfx}: HTTP 503 (auth_unavailable).`, "error");
	await checkUi(
		false,
		() => new Response(sseBody, { status: 200, headers: sseHdr }),
		{ cancel: true },
		`${failPfx}: auth_unavailable.`,
		"error",
	);
	await checkUi(
		false,
		() => new Response(over.body, { status: 200, headers: overHdr }),
		{ cancel: true },
		`${failPfx}: response_too_large.`,
		"error",
	);
	expectClosed(over);
});

it("avoids redundant structuredClone calls across context and before_provider_request and scans chunked SSE in O(N)", async () => {
	const lm = fx.magpieModel({
		provider: "magpie",
		id: "test-model",
		name: "Test",
		baseUrl: "https://gateway.example/v1",
		contextWindow: 100000,
		maxTokens: 1000,
	});
	const history = [uIn("msg-1"), uIn("msg-2"), op("sealed-opaque")];
	const session = SessionManager.inMemory();
	const fid = session.appendMessage({ role: "user", content: "task", timestamp: 0 });
	session.appendCompaction("marker", fid, 100, detailsOf(lm, history));
	session.appendMessage({ role: "user", content: "next", timestamp: 1 });
	const branch = session.getBranch();

	const { pi, handlers, emit } = fx.createMockPi();
	registerNativeCompaction(pi, () => ({ enabled: true, models: [lm.id], fallbackToBuiltin: true }));
	const ctx = {
		model: lm,
		sessionManager: session,
		abort: vi.fn(),
		hasUI: false,
		ui: { notify: vi.fn() },
		modelRegistry: { getApiKeyAndHeaders: vi.fn() },
	} as unknown as ExtensionContext;
	const input = await piInput(ctx, handlers.get("context") ?? []);

	const cloneSpy = vi.spyOn(globalThis, "structuredClone");
	try {
		// Read-only checkpoint inspection performs zero structuredClone calls.
		const ref = nc.inspectNativeCheckpoint(branch);
		expect(ref.status).toBe("valid");
		expect(cloneSpy).toHaveBeenCalledTimes(0);

		// A full turn (context + before_provider_request) clones each checkpoint item only once (inside normalizeItem).
		await emit("context", { messages: [{ role: "compactionSummary" }, { role: "user" }] }, ctx);
		expect(cloneSpy).toHaveBeenCalledTimes(0);

		const rewritten = (await emit("before_provider_request", { payload: { model: lm.id, input } }, ctx)) as {
			input: nc.ResponseItem[];
		};
		expect(rewritten.input).toEqual([...history, uIn("next")]);
		expect(cloneSpy).toHaveBeenCalledTimes(history.length);
	} finally {
		cloneSpy.mockRestore();
	}

	// Large single-line SSE payload delivered across many small chunks plus split CRLF boundaries parses accurately and fast.
	const bigOpaque = op("a".repeat(200_000));
	const doneEvt = { type: "response.completed", response: { status: "completed", output: [bigOpaque] } };
	const rawSse = `: keepalive\r\nevent: response.completed\r\ndata: ${JSON.stringify(doneEvt)}\r\n\r\n`;
	const encoded = new TextEncoder().encode(rawSse);
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			// Intentionally split right inside the CRLF after keepalive and in 1 KiB chunks across the 200 KiB line.
			const firstCr = rawSse.indexOf("\r\n");
			controller.enqueue(encoded.subarray(0, firstCr + 1));
			controller.enqueue(encoded.subarray(firstCr + 1, firstCr + 2));
			for (let offset = firstCr + 2; offset < encoded.length; offset += 1024) {
				controller.enqueue(encoded.subarray(offset, Math.min(encoded.length, offset + 1024)));
			}
			controller.close();
		},
	});
	const res = await compact({ fetchImpl: async () => new Response(body, { headers: sseHdr }) });
	expect(res.replacementHistory).toEqual([bigOpaque]);
});

describe("HTTP retry cleanup cancellation", () => {
	it.each([
		[1, 503, "abort"],
		[2, 429, "abort"],
		[3, 503, "service_unavailable"],
		[1, 400, "bad_request"],
	] as const)("on attempt %i, abort during HTTP %i prefix cleanup rejects with %s", async (attempt, status, expected) => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const reason = new Error("cancel during HTTP cleanup");
		let finishCancel!: () => void;
		const cancel = vi.fn(() => new Promise<void>((resolve) => void (finishCancel = resolve)));
		const body = new ReadableStream<Uint8Array>({
			start(stream) {
				stream.enqueue(new Uint8Array(16 * 1024));
			},
			cancel,
		});
		const fetchImpl = vi.fn<typeof fetch>();
		for (let i = 1; i < attempt; i++) {
			fetchImpl.mockResolvedValueOnce(new Response(null, { status: 503, headers: { "retry-after": "0" } }));
		}
		fetchImpl.mockResolvedValueOnce(new Response(body, { status }));
		try {
			const result = compact({ signal: controller.signal, fetchImpl });
			await tick(0);
			expect(cancel).toHaveBeenCalledOnce();
			expect(body.locked).toBe(true);
			expect(vi.getTimerCount()).toBe(1);
			controller.abort(reason);
			finishCancel();
			if (expected === "abort") {
				await expect(result).rejects.toBe(reason);
			} else {
				await expect(result).rejects.toMatchObject({
					name: "RemoteCompactionError",
					code: expected,
					status,
					retryable: status === 503,
					message: `Native Responses compaction failed (${status}): ${expected}`,
				});
			}
			expect(fetchImpl).toHaveBeenCalledTimes(attempt);
			expect(body.locked).toBe(false);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("images for a model without image input", () => {
	const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
	const text = (value: string) => ({ type: "text" as const, text: value });
	const omitted = text("(image omitted: model does not support images)");
	const toolOmitted = text("(tool image omitted: model does not support images)");

	it.each([
		["one image", [image]],
		["adjacent images", [text("look"), image, image, text("done")]],
		["separated images", [image, text("between"), image]],
		["images after a quoted placeholder", [omitted, toolOmitted, image, omitted, image]],
		["a placeholder quoted twice", [image, omitted, omitted, toolOmitted, toolOmitted]],
	])("sends %s as Pi's own converter does, also from a checkpoint", async (_case, content) => {
		const session = SessionManager.inMemory();
		const firstId = session.appendMessage({ role: "user", content, timestamp: 0 });
		session.appendMessage({ role: "toolResult", toolCallId: "call_1", toolName: "screenshot", content, isError: false, timestamp: 1 });
		const expected = await piInput({ sessionManager: session, model } as unknown as ExtensionContext, []);
		expect(expected.map((item) => item.type ?? item.role)).toEqual(["user", "function_call_output"]);
		expect(nc.effectiveInputForBranch({ branch: session.getBranch(), model, tools: [] })).toEqual(expected);

		const withImages = { ...model, input: ["text", "image"] } as Model<any>;
		const [stored] = nc.effectiveInputForBranch({ branch: session.getBranch(), model: withImages, tools: [] });
		expect(JSON.stringify(stored)).toContain(image.data);
		const opaque = op();
		session.appendCompaction("native marker", firstId, 100, detailsOf(model, [stored, opaque]));
		const branch = session.getBranch();
		expect(nc.effectiveInputForBranch({ branch, model, tools: [] })).toEqual([expected[0], opaque]);
		expect(nc.effectiveInputForBranch({ branch, model: withImages, tools: [] })).toEqual([stored, opaque]);
	});
});

describe("replayed input", () => {
	const sealed = op("sealed");
	const history = [uIn("retained question"), sealed];
	const tool = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } }) as any;
	const prompt = { role: "developer", content: "Pi rules\n\nPinned memory" };

	function registration() {
		const { pi, handlers, emit } = fx.createMockPi();
		registerNativeCompaction(pi, () => ({ enabled: true, models: ["test-model"], fallbackToBuiltin: true }));
		return { contextHandler: handlers.get("context")![0]!, beforeRequest: (payload: unknown, ctx: ExtensionContext) => emit("before_provider_request", { payload }, ctx) as Promise<any> };
	}

	/** A session whose raw messages from before the checkpoint are still in Pi's context, as after a real compaction. */
	function compacted({
		reasoning = true,
		checkpointType = "compaction",
	}: { reasoning?: boolean; checkpointType?: "compaction" | "custom" } = {}) {
		const current = fx.magpieModel({ id: "test-model", reasoning });
		const session = SessionManager.inMemory();
		const answer = (value: string, timestamp: number) =>
			session.appendMessage({
				...fauxAssistantMessage(value, { timestamp }),
				provider: current.provider,
				api: current.api,
				model: current.id,
				providerThinkingLevel: "low",
			});
		session.appendMessage({
			role: "system",
			content: "",
			sections: { rules: "Pi rules", memory: "Pinned memory" },
			toolsAdded: [tool("read")],
			timestamp: 1,
		});
		session.appendMessage({ role: "user", content: "summarized question", timestamp: 2 });
		const keptId = answer("<!-- rewritten -->\nkept answer", 3);
		session.appendMessage({ role: "user", content: "kept question", timestamp: 4 });
		const details = detailsOf(current, history);
		if (checkpointType === "compaction") session.appendCompaction("marker", keptId, 100, details);
		else session.appendCustomEntry(nc.NATIVE_COMPACTION_KIND, details);
		const abort = vi.fn();
		const notify = vi.fn();
		const ctx = { model: current, sessionManager: session, abort, hasUI: true, ui: { notify } } as unknown as ExtensionContext;
		return { ctx, session, answer, abort, notify };
	}

	it.each([
		["developer", true],
		["system", false],
	] as const)("keeps Pi's leading %s prompt first and once", async (role, reasoning) => {
		const { contextHandler, beforeRequest } = registration();
		const { ctx, session, abort } = compacted({ reasoning });
		session.appendMessage({ role: "user", content: "new question", timestamp: 5 });
		const input = await piInput(ctx, [contextHandler]);
		expect(input[0]).toEqual({ ...prompt, role });
		expect((await beforeRequest({ input }, ctx)).input).toEqual([{ ...prompt, role }, ...history, uIn("new question")]);
		expect(abort).not.toHaveBeenCalled();
	});

	it.each(["compaction", "custom"] as const)(
		"sends only what follows a %s checkpoint, even when queued messages share a timestamp",
		async (checkpointType) => {
			const { contextHandler, beforeRequest } = registration();
			const { ctx, session } = compacted({ checkpointType });
			session.appendMessage({ role: "user", content: "queued with the kept question", timestamp: 4 });
			session.appendMessage({ role: "user", content: "new question", timestamp: 5 });
			const input = await piInput(ctx, [contextHandler]);
			expect((await beforeRequest({ input }, ctx)).input).toEqual([
				prompt,
				...history,
				uIn("queued with the kept question"),
				uIn("new question"),
			]);
		},
	);

	it("leaves the kept messages in the context for later handlers, ahead of the checkpoint's place", () => {
		const { contextHandler } = registration();
		const { ctx, session } = compacted();
		session.appendMessage({ role: "user", content: "new question", timestamp: 5 });
		const messages = session.buildSessionProjection().messages.filter((message) => message.role !== "system");
		expect(contextHandler({ messages }, ctx).messages).toEqual([
			expect.objectContaining({ role: "assistant", timestamp: 3 }),
			expect.objectContaining({ content: "kept question" }),
			expect.objectContaining({ role: "custom", customType: nc.NATIVE_COMPACTION_KIND }),
			expect.objectContaining({ content: "new question" }),
		]);
	});

	it("keeps tool declarations, thinking levels, and later prompt changes that Pi puts into input", async () => {
		const { contextHandler, beforeRequest } = registration();
		const { ctx, session, answer } = compacted();
		session.appendMessage({ role: "user", content: "new question", timestamp: 5 });
		answer("new answer", 6);
		session.appendMessage({ role: "system", content: "", sections: { memory: "Updated memory" }, toolsAdded: [tool("grep")], timestamp: 7 });
		session.appendMessage({ role: "user", content: "follow-up", timestamp: 8 });
		const input = await piInput(ctx, [contextHandler], {
			supportsMidConvoSystemMessages: true,
			supportsAdditionalTools: true,
			configurationUpdateEffort: "high",
		});
		expect((await beforeRequest({ input }, ctx)).input).toEqual([
			{ type: "additional_tools", role: "developer", tools: [expect.objectContaining({ name: "read" }), expect.objectContaining({ name: "grep" })] },
			{ ...prompt, content: "Pi rules\n\nUpdated memory" },
			...history,
			uIn("new question"),
			{ type: "configuration_update", reasoning: { effort: "low" } },
			expect.objectContaining({ type: "message", role: "assistant", content: [{ type: "output_text", text: "new answer", annotations: [] }] }),
			uIn("follow-up"),
			{ type: "configuration_update", reasoning: { effort: "high" } },
		]);
	});

	it.each(["before", "after"])("sends the context as another extension's handler changed it %s this one", async (order) => {
		const { contextHandler, beforeRequest } = registration();
		const { ctx, session, answer } = compacted();
		answer("<!-- rewritten -->\nnew answer", 5);
		session.appendMessage({ role: "user", content: "follow-up", timestamp: 6 });
		const strip = ({ messages }: any) => ({
			messages: messages.map((message: any) =>
				message.role !== "assistant"
					? message
					: {
							...message,
							content: message.content.map((part: any) => ({ ...part, text: part.text.replace("<!-- rewritten -->\n", "") })),
						},
			),
		});
		const input = await piInput(ctx, order === "before" ? [strip, contextHandler] : [contextHandler, strip]);
		expect((await beforeRequest({ input }, ctx)).input).toEqual([
			prompt,
			...history,
			expect.objectContaining({ role: "assistant", content: [{ type: "output_text", text: "new answer", annotations: [] }] }),
			uIn("follow-up"),
		]);
	});

	it("blocks a request that lost the checkpoint's place instead of sending part of the history", async () => {
		const { contextHandler, beforeRequest } = registration();
		const { ctx, session, abort, notify } = compacted();
		session.appendMessage({ role: "user", content: "new question", timestamp: 5 });
		const newest = ({ messages }: any) => ({ messages: messages.slice(-1) });
		for (const contextHandlers of [[], [newest], [contextHandler, newest], [newest, contextHandler]]) {
			abort.mockClear();
			const input = await piInput(ctx, contextHandlers);
			expect(await beforeRequest({ input }, ctx)).toEqual({ input: [] });
			expect(abort).toHaveBeenCalledOnce();
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("request blocked"), "error");
		}
	});
});
