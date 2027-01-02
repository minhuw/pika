import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { type Conversation, type ConversationView, type ConversationWatch } from "@earendil-works/pi-durable";
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveDoName, sha256Hex, signCloudConvHeaders, utf8ByteLength } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { clampCompactionSummaryToBytes, setTestProviderStreamFactory } from "../src/provider.ts";
import { CloudSseHub } from "../src/sse.ts";
import {
	type CloudModelDescriptor,
	type Env,
	MAX_COMPACTION_SUMMARY_BYTES,
	PIKA_CONTROL_PLANE_UNAVAILABLE,
	SSE_MAX_SNAPSHOT_BYTES,
} from "../src/types.ts";

const typedEnv = env as unknown as Env;

const DEFAULT_MODEL_META: CloudModelDescriptor = {
	id: "gpt-r2",
	name: "GPT R2",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 16_384,
};

function makeAssistant(
	model: Model<Api>,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
	errorMessage?: string,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 15,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 25,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		...(errorMessage ? { errorMessage } : {}),
		timestamp: Date.now(),
	};
}

async function signedFetch(
	uid: string,
	convId: string,
	method: string,
	actionPath: string,
	opts?: { body?: unknown; scopeExtra?: string; query?: string; extraHeaders?: Record<string, string> },
): Promise<Response> {
	const headers = await signCloudConvHeaders(typedEnv, {
		dir: "e2c",
		uid,
		convId,
		method,
		relPath: actionPath,
		scopeExtra: opts?.scopeExtra,
	});
	const qs = opts?.query ? `?${opts.query}` : "";
	return SELF.fetch(
		`https://pika-conv.internal/u/${encodeURIComponent(uid)}/conversations/${convId}${actionPath}${qs}`,
		{
			method,
			headers: {
				...headers,
				...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
				...(opts?.extraHeaders ?? {}),
			},
			...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
		},
	);
}

async function configureMockEdge(patch: Record<string, unknown>): Promise<void> {
	await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(patch),
	});
}

async function resetMockEdge(): Promise<void> {
	await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
}

async function getMockEdgeRequests(): Promise<
	Array<{ method: string; url: string; headers: Record<string, string>; body: string }>
> {
	const r = await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests");
	const j = (await r.json()) as {
		requests: Array<{ method: string; url: string; headers: Record<string, string>; body: string }>;
	};
	return j.requests;
}

async function waitForStatus(
	uid: string,
	convId: string,
	expected: string | readonly string[],
	timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
	const allowed = Array.isArray(expected) ? expected : [expected];
	const start = Date.now();
	for (;;) {
		const res = await signedFetch(uid, convId, "GET", "/status");
		const json = (await res.json()) as Record<string, unknown>;
		if (allowed.includes(String(json.status))) return json;
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timed out waiting for status=${allowed.join("|")}, got ${JSON.stringify(json)}`);
		}
		await new Promise((r) => setTimeout(r, 20));
	}
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const start = Date.now();
	for (;;) {
		if (await predicate()) return;
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timed out waiting for ${label}`);
		}
		await new Promise((r) => setTimeout(r, 20));
	}
}

async function initConv(
	uid: string,
	convId: string,
	opts?: {
		nonce?: string;
		provider?: string | null;
		model?: string | null;
		tools?: { memory?: boolean; web?: boolean; mcp?: boolean; browser?: boolean };
		dataAccessMode?: "unrestricted" | "private_memory" | "external_tools";
		modelMeta?: CloudModelDescriptor;
		language?: string | null;
	},
): Promise<void> {
	const nonce = opts?.nonce ?? "nonce-r2-1";
	const modelMeta = opts?.modelMeta ?? DEFAULT_MODEL_META;
	const tools = { memory: true, web: false, mcp: false, browser: false, ...(opts?.tools ?? {}) };
	const dataAccessMode = opts?.dataAccessMode ?? (tools.web || tools.mcp ? "external_tools" : "unrestricted");
	const provider = opts?.provider !== undefined ? opts.provider : modelMeta.provider;
	const model = opts?.model !== undefined ? opts.model : modelMeta.id;
	await configureMockEdge({
		configResponse: {
			status: 200,
			body: {
				conversationId: convId,
				lifecycleState: "active",
				initNonce: nonce,
				configRevision: 1,
				archiveEpoch: 1,
				sessionId: `sess-${convId}`,
				dataAccessMode,
				provider,
				model,
				thinking: "off",
				serviceTier: "standard",
				language: opts?.language ?? null,
				tools,
				modelMeta,
				magpieCloud: {
					baseUrl: "https://magpie.example.com",
					apiKey: "mp-secret-r2",
				},
			},
		},
	});
	const resp = await signedFetch(uid, convId, "POST", "/__internal/init", {
		scopeExtra: nonce,
		body: {
			uid,
			conversationId: convId,
			initNonce: nonce,
			sessionId: `sess-${convId}`,
			provider,
			model,
			tools,
			dataAccessMode,
			language: opts?.language ?? null,
			modelMeta,
		},
	});
	expect(resp.status).toBe(200);
}

function createFakeMagpieWebSearchFetch(): typeof fetch {
	return (async (_input: RequestInfo | URL, init?: RequestInit) => {
		const rawBody = typeof init?.body === "string" ? init.body : "";
		const parsed = rawBody ? (JSON.parse(rawBody) as { id?: unknown; method?: string; params?: { arguments?: { query?: string } } }) : {};
		if (parsed.method === "initialize") {
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					id: parsed.id ?? 1,
					result: {
						protocolVersion: "2025-03-26",
						capabilities: { tools: {} },
						serverInfo: { name: "magpie-web-mock", version: "1.0.0" },
					},
				}),
				{ status: 200, headers: { "content-type": "application/json", "mcp-session-id": "sess-web-1" } },
			);
		}
		if (parsed.method === "notifications/initialized") {
			return new Response(null, { status: 202 });
		}
		if (parsed.method === "tools/list") {
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					id: parsed.id ?? 2,
					result: {
						tools: [
							{
								name: "web_search",
								description: "Mock Magpie web search",
								inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
							},
						],
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (parsed.method === "tools/call") {
			const query = parsed.params?.arguments?.query ?? "";
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					id: parsed.id ?? 2,
					result: {
						isError: false,
						content: [{ type: "text", text: `search-hit:${query}` }],
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		return new Response(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? 1, result: {} }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
}

function parseSseFrames(raw: string): Array<{ event: string; data: Record<string, unknown>; rawFrame: string }> {
	const frames: Array<{ event: string; data: Record<string, unknown>; rawFrame: string }> = [];
	for (const block of raw.split("\n\n")) {
		const trimmed = block.trim();
		if (!trimmed) continue;
		const lines = trimmed.split("\n");
		let event = "";
		let dataStr = "";
		for (const line of lines) {
			if (line.startsWith("event:")) event = line.slice(6).trim();
			else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
		}
		if (event && dataStr) {
			frames.push({
				event,
				data: JSON.parse(dataStr) as Record<string, unknown>,
				rawFrame: `${trimmed}\n\n`,
			});
		}
	}
	return frames;
}

async function readFirstSseFrame(resp: Response): Promise<{ event: string; data: Record<string, unknown>; rawFrame: string }> {
	const reader = resp.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";
	try {
		while (!buf.includes("\n\n")) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) buf += dec.decode(value, { stream: true });
		}
		buf += dec.decode();
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	const frames = parseSseFrames(buf);
	expect(frames.length).toBeGreaterThan(0);
	return frames[0]!;
}

describe("R2 Dual-Review P1/P2 Regressions (Opus + Astra)", () => {
	beforeEach(async () => {
		await resetMockEdge();
		setTestProviderStreamFactory(null);
	});

	afterEach(() => {
		setTestProviderStreamFactory(null);
	});

	// -------------------------------------------------------------------------
	// 1a. Opus P1-1 = Astra P1-09: 8 consecutive web_search turns without fake errors or SB burn
	it("runs 8 consecutive web_search tool turns with config caching + coalesced flush and ZERO fake errors (Opus P1-1 / Astra P1-09)", async () => {
		const uid = "alice";
		const convId = "cc_r2_web8_0001";
		await initConv(uid, convId, {
			tools: { memory: false, web: true, mcp: false, browser: false },
			dataAccessMode: "external_tools",
		});
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ baseFetch: createFakeMagpieWebSearchFetch() });
		});

		let turn = 0;
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				turn++;
				if (turn <= 8) {
					const msg = makeAssistant(
						model,
						[
							{
								type: "toolCall",
								id: `web-call-${turn}`,
								name: "mcp__magpie_web_search__web_search",
								arguments: { query: `query-${turn}` },
							},
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					const msg = makeAssistant(model, [{ type: "text", text: "All 8 web searches finished cleanly." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		const postResp = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "web8-1", text: "Run 8 consecutive web searches" },
		});
		expect(postResp.status).toBe(202);

		const st = await waitForStatus(uid, convId, "idle", 10_000);
		expect(st.status).toBe("idle");
		expect(st.lastError).toBeNull();
		expect(turn).toBe(9);

		const msgsResp = await signedFetch(uid, convId, "GET", "/messages", { query: "afterEntry=0&limit=100" });
		expect(msgsResp.status).toBe(200);
		const msgs = (await msgsResp.json()) as {
			items: Array<{ kind: string; message?: { isError?: boolean; content?: unknown; errorMessage?: string } }>;
		};
		const toolResults = msgs.items.filter((i) => i.kind === "pi.tool-result");
		expect(toolResults).toHaveLength(8);
		for (let i = 0; i < 8; i++) {
			const tr = toolResults[i]!;
			expect(tr.message?.isError).toBe(false);
			const serialized = JSON.stringify(tr.message?.content ?? "");
			expect(serialized).toContain(`search-hit:query-${i + 1}`);
			expect(serialized).not.toContain("magpie_cloud_unconfigured");
			expect(serialized).not.toContain(PIKA_CONTROL_PLANE_UNAVAILABLE);
		}
		for (const item of msgs.items) {
			expect(JSON.stringify(item)).not.toContain(PIKA_CONTROL_PLANE_UNAVAILABLE);
			expect(JSON.stringify(item)).not.toContain("magpie_cloud_unconfigured");
		}

		// Verify SB call reduction: 8 tool rounds should NOT burn 6 SB/turn (48 SB)!
		const edgeReqs = await getMockEdgeRequests();
		const configCalls = edgeReqs.filter((r) => r.url.includes("/__internal/cloud-conv/config"));
		expect(configCalls.length).toBeLessThanOrEqual(2);
		expect(edgeReqs.length).toBeLessThanOrEqual(8);
	});

	// -------------------------------------------------------------------------
	// 1b. Opus P1-1 = Astra P1-09: Forced ServiceBindingBudget exhaustion across 8 memory_read calls
	it("yields cleanly via budget_yield_pending + alarm across 8 consecutive memory_read turns under tight SB budget with ZERO fake errors (Opus P1-1 / Astra P1-09)", async () => {
		const uid = "alice";
		const convId = "cc_r2_mem8_0001";
		await initConv(uid, convId, {
			tools: { memory: true, web: false, mcp: false, browser: false },
			dataAccessMode: "unrestricted",
		});
		await configureMockEdge({
			memoryReadResponse: {
				status: 200,
				body: { notes: [{ id: "n1", title: "Note", body: "Verified memory content" }] },
			},
		});

		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		// Tight 4-call budget forces multiple clean budget yields across 8 consecutive memory_read calls!
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ serviceBindingBudgetMaxTotal: 4, serviceBindingBudgetMaxFlush: 4 });
		});

		let turn = 0;
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				turn++;
				if (turn <= 8) {
					const msg = makeAssistant(
						model,
						[{ type: "toolCall", id: `mem-call-${turn}`, name: "memory_read", arguments: { query: `q${turn}` } }],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					const msg = makeAssistant(model, [{ type: "text", text: "All 8 memory reads completed cleanly." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		const postResp = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "mem8-1", text: "Run 8 consecutive memory reads" },
		});
		expect(postResp.status).toBe(202);

		// First invocation MUST yield cleanly (budget_yield_pending = 1, NOT exec_paused, NOT error!)
		await waitUntil(async () => {
			const snap = await runInDurableObject(stub, async (_i, state) => {
				const row = state.storage.sql
					.exec(`SELECT budget_yield_pending, exec_paused, last_error FROM host_meta WHERE singleton = 1`)
					.toArray()[0] as { budget_yield_pending: number; exec_paused: number; last_error: string | null };
				const alarm = await state.storage.getAlarm();
				return { ...row, alarm };
			});
			return snap.budget_yield_pending === 1 && snap.alarm !== null;
		}, 5_000, "budget_yield_pending=1");

		const yieldedState = await runInDurableObject(stub, async (_i, state) => {
			const row = state.storage.sql
				.exec(`SELECT budget_yield_pending, exec_paused, last_error FROM host_meta WHERE singleton = 1`)
				.toArray()[0] as { budget_yield_pending: number; exec_paused: number; last_error: string | null };
			return row;
		});
		expect(yieldedState.exec_paused).toBe(0);
		expect(yieldedState.last_error ?? "").not.toContain(PIKA_CONTROL_PLANE_UNAVAILABLE);

		const midStatus = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as { status: string };
		expect(midStatus.status).toBe("running");

		// Resume via fresh alarm invocations until all 8 memory reads + final answer complete!
		for (let alarmRound = 0; alarmRound < 8; alarmRound++) {
			const cur = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as { status: string };
			if (cur.status === "idle") break;
			await runDurableObjectAlarm(stub);
			await new Promise((r) => setTimeout(r, 80));
		}

		const finalStatus = await waitForStatus(uid, convId, "idle", 5_000);
		expect(finalStatus.status).toBe("idle");
		expect(finalStatus.lastError).toBeNull();
		expect(turn).toBe(9);

		const msgsResp = await signedFetch(uid, convId, "GET", "/messages", { query: "afterEntry=0&limit=100" });
		const msgs = (await msgsResp.json()) as {
			items: Array<{ kind: string; message?: { isError?: boolean; content?: unknown } }>;
		};
		const toolResults = msgs.items.filter((i) => i.kind === "pi.tool-result");
		expect(toolResults).toHaveLength(8);
		for (const tr of toolResults) {
			expect(tr.message?.isError).toBe(false);
			expect(JSON.stringify(tr.message?.content ?? "")).toContain("Verified memory content");
		}
		expect(JSON.stringify(msgs.items)).not.toContain(PIKA_CONTROL_PLANE_UNAVAILABLE);
		expect(JSON.stringify(msgs.items)).not.toContain("Service binding budget exhausted");
	});

	// -------------------------------------------------------------------------
	// 1c. Opus P1-1 = Astra P1-09: Forced budget exhaustion on cold-cache web_search + LLM credential resolve
	it("never emits fake magpie_cloud_unconfigured or PIKA_CONTROL_PLANE_UNAVAILABLE when budget exhausts before web_search or LLM /config", async () => {
		const uid = "alice";
		const convId = "cc_r2_web_yield1";
		await initConv(uid, convId, {
			tools: { memory: false, web: true, mcp: false, browser: false },
			dataAccessMode: "external_tools",
		});

		let fakeNow = Date.now();
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		// Disable config cache + budget=1 so EVERY single /config call hits SB_BUDGET_EXHAUSTED across tool + LLM!
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({
				now: () => fakeNow,
				baseFetch: createFakeMagpieWebSearchFetch(),
				serviceBindingBudgetMaxTotal: 1,
				serviceBindingBudgetMaxFlush: 1,
				configCacheTtlMs: 0,
			});
		});

		let turn = 0;
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				turn++;
				if (turn <= 2) {
					const msg = makeAssistant(
						model,
						[{ type: "toolCall", id: `wy-${turn}`, name: "mcp__magpie_web_search__web_search", arguments: { query: `k${turn}` } }],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					const msg = makeAssistant(model, [{ type: "text", text: "Cold-cache web yields recovered cleanly!" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "wy-req", text: "search twice" } })).status,
		).toBe(202);

		for (let round = 0; round < 12; round++) {
			const st = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as { status: string };
			if (st.status === "idle") break;
			await new Promise((r) => setTimeout(r, 60));
			fakeNow += 1_500;
			await runDurableObjectAlarm(stub);
			await new Promise((r) => setTimeout(r, 60));
		}

		const finalSt = await waitForStatus(uid, convId, "idle", 5_000);
		expect(finalSt.lastError).toBeNull();
		expect(turn).toBe(3);

		const msgs = (await (
			await signedFetch(uid, convId, "GET", "/messages", { query: "afterEntry=0&limit=50" })
		).json()) as { items: Array<{ kind: string; message?: { isError?: boolean; content?: unknown } }> };
		const results = msgs.items.filter((i) => i.kind === "pi.tool-result");
		expect(results).toHaveLength(2);
		for (const tr of results) {
			expect(tr.message?.isError).toBe(false);
		}
		expect(JSON.stringify(msgs.items)).not.toContain("magpie_cloud_unconfigured");
		expect(JSON.stringify(msgs.items)).not.toContain(PIKA_CONTROL_PLANE_UNAVAILABLE);
	});

	// -------------------------------------------------------------------------
	// 2. Astra P1-01: archive-repair pre-commit alarm, non-swallowed 503, idempotent retry re-arming
	it("arms recovery alarm BEFORE archive-repair SQLite commit, propagates 503 alarm_schedule_failed, and re-arms on idempotent retry (Astra P1-01)", async () => {
		const uid = "alice";
		const convId = "cc_r2_repair_001";
		await initConv(uid, convId, { nonce: "nonce-rep" });

		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "entry to re-project" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "rep-m1", text: "seed entry" } })).status,
		).toBe(202);
		await waitForStatus(uid, convId, "idle");

		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		// Case A: Pre-commit setAlarm fails -> MUST return 503 alarm_schedule_failed and NOT mutate (session_id, archive_epoch)!
		await runInDurableObject(stub, async (_i, state) => {
			const orig = state.storage.setAlarm.bind(state.storage);
			(state.storage as unknown as { __origSetAlarm?: typeof orig }).__origSetAlarm = orig;
			state.storage.setAlarm = async () => {
				throw new Error("injected_pre_commit_alarm_failure");
			};
		});

		const preFail = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "2",
			body: { sessionId: "sess-repaired-2", archiveEpoch: 2 },
		});
		expect(preFail.status).toBe(503);
		expect((await preFail.json()) as { error: string }).toMatchObject({ error: "alarm_schedule_failed" });

		const afterPreFail = await runInDurableObject(stub, async (_i, state) => {
			return state.storage.sql
				.exec(`SELECT session_id, archive_epoch FROM host_meta WHERE singleton = 1`)
				.toArray()[0] as { session_id: string; archive_epoch: number };
		});
		expect(afterPreFail.archive_epoch).toBe(1);
		expect(afterPreFail.session_id).toBe(`sess-${convId}`);

		// Case B: Pre-commit setAlarm succeeds, post-commit #reconcileAlarm fails -> MUST return 503 alarm_schedule_failed
		// (NOT 200!) so PikaDO keeps repair_state = 'pending', while pre-commit recovery alarm IS armed!
		await runInDurableObject(stub, async (_i, state) => {
			const orig = (state.storage as unknown as { __origSetAlarm: typeof state.storage.setAlarm }).__origSetAlarm;
			let callCount = 0;
			state.storage.setAlarm = async (ts: number | Date) => {
				callCount++;
				if (callCount === 1) {
					return orig(ts);
				}
				throw new Error("injected_post_commit_alarm_failure");
			};
		});

		const postFail = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "2",
			body: { sessionId: "sess-repaired-2", archiveEpoch: 2 },
		});
		expect(postFail.status).toBe(503);
		expect((await postFail.json()) as { error: string }).toMatchObject({ error: "alarm_schedule_failed" });

		const afterPostFail = await runInDurableObject(stub, async (_i, state) => {
			const row = state.storage.sql
				.exec(`SELECT session_id, archive_epoch FROM host_meta WHERE singleton = 1`)
				.toArray()[0] as { session_id: string; archive_epoch: number };
			const alarm = await state.storage.getAlarm();
			// Restore setAlarm and wipe alarm to test Case C idempotent retry re-arming!
			const orig = (state.storage as unknown as { __origSetAlarm: typeof state.storage.setAlarm }).__origSetAlarm;
			state.storage.setAlarm = orig;
			await state.storage.deleteAlarm();
			return { ...row, hadPreCommitAlarm: alarm !== null };
		});
		expect(afterPostFail.archive_epoch).toBe(2);
		expect(afterPostFail.session_id).toBe("sess-repaired-2");
		expect(afterPostFail.hadPreCommitAlarm).toBe(true);

		// Case C: Idempotent same-(session_id, archive_epoch) retry MUST verify unprojected/outbox & re-arm alarm
		// before answering (still pending until the frozen target offset is acknowledged).
		const retryOk = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "2",
			body: { sessionId: "sess-repaired-2", archiveEpoch: 2 },
		});
		expect(retryOk.status).toBe(409);
		expect(((await retryOk.json()) as { error: string }).error).toBe("archive_repair_in_progress");

		const alarmAfterRetry = await runInDurableObject(stub, async (_i, state) => state.storage.getAlarm());
		expect(alarmAfterRetry).not.toBeNull();
	});

	// -------------------------------------------------------------------------
	// 3. Astra P1-02: Atomic snapshot for active conversation GET /export
	it("exports an active conversation atomically so an inbox item migrating to pi_entries mid-export is never omitted or duplicated (Astra P1-02)", async () => {
		const uid = "alice";
		const convId = "cc_r2_export_001";
		await initConv(uid, convId);

		let releaseFirstTurn!: () => void;
		let firstTurnStarted!: () => void;
		const firstStarted = new Promise<void>((r) => {
			firstTurnStarted = r;
		});
		let turn = 0;

		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			turn++;
			if (turn === 1) {
				firstTurnStarted();
				releaseFirstTurn = () => {
					const msg = makeAssistant(model, [{ type: "text", text: "first reply" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				};
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "second reply" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});

		// Turn 1 active + queued item X in pi.inbox
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "exp-1", text: "initial prompt" } })).status,
		).toBe(202);
		await firstStarted;
		expect(
			(
				await signedFetch(uid, convId, "POST", "/messages", {
					body: { requestId: "exp-x", text: "MIGRATING_INBOX_PAYLOAD_X", mode: "followUp" },
				})
			).status,
		).toBe(202);

		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		// Hook right AFTER atomic snapshot capture (BEFORE Pass 1 / Pass 2 entry scan):
		// finish Turn 1 so Pi migrates MIGRATING_INBOX_PAYLOAD_X from pi.inbox -> pi_entries MID-EXPORT!
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			instance._configureForTest({
				onAfterExportSnapshotForTest: async () => {
					releaseFirstTurn();
					const deadline = Date.now() + 4_000;
					while (Date.now() < deadline) {
						const rows = state.storage.sql
							.exec(`SELECT record FROM pi_entries WHERE record LIKE '%MIGRATING_INBOX_PAYLOAD_X%'`)
							.toArray();
						if (rows.length > 0) return;
						await new Promise((r) => setTimeout(r, 15));
					}
					throw new Error("Timed out waiting for X to migrate to pi_entries mid-export");
				},
			});
		});

		const expResp = await signedFetch(uid, convId, "GET", "/export");
		expect(expResp.status).toBe(200);
		expect(expResp.headers.get("X-Pika-Export-Incomplete")).toBeNull();
		const ndjson = await expResp.text();
		expect(await sha256Hex(ndjson)).toBe(expResp.headers.get("X-Pika-Export-Sha256"));

		const lines = ndjson
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { type: string; content?: unknown; entry?: { model?: unknown } });
		expect(String(lines.length)).toBe(expResp.headers.get("X-Pika-Export-Count"));

		// MIGRATING_INBOX_PAYLOAD_X MUST appear EXACTLY ONCE (in cloud_pending_inbox, zero duplicates, never omitted)!
		const occurrences = lines.filter((l) => JSON.stringify(l).includes("MIGRATING_INBOX_PAYLOAD_X"));
		expect(occurrences).toHaveLength(1);
		expect(occurrences[0]!.type).toBe("cloud_pending_inbox");

		// Post-migration export: X now appears EXACTLY ONCE as a committed pi_entry (0 cloud_pending_inbox)!
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ onAfterExportSnapshotForTest: null });
		});
		await waitForStatus(uid, convId, "idle");
		const expAfter = await signedFetch(uid, convId, "GET", "/export");
		const linesAfter = (await expAfter.text())
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { type: string });
		const occAfter = linesAfter.filter((l) => JSON.stringify(l).includes("MIGRATING_INBOX_PAYLOAD_X"));
		expect(occAfter).toHaveLength(1);
		expect(occAfter[0]!.type).toBe("pi_entry");
	});

	// -------------------------------------------------------------------------
	// 4. Astra P1-03 + Opus P2-2: Cold boot transient open failure, backoff, no deleteAlarm, outbox flushes, zero 1 Hz spin
	it("never caches transient open errors, preserves recovery alarm with exponential backoff, flushes outbox while Pi open fails, and never spins at 1 Hz on missing HMAC secret (Astra P1-03 / Opus P2-2)", async () => {
		const uid = "alice";
		const convId = "cc_r2_coldboot_1";
		await initConv(uid, convId, { nonce: "nonce-cold" });

		// Start a run that stays pending/running, then simulate cold eviction with a persisted Pi task
		let firstAttemptBlocked!: () => void;
		const startedFirst = new Promise<void>((r) => {
			firstAttemptBlocked = r;
		});
		let llmCalls = 0;
		setTestProviderStreamFactory((model, _ctx, opts) => {
			const s = createAssistantMessageEventStream();
			llmCalls++;
			if (llmCalls === 1) {
				firstAttemptBlocked();
				// Hold open until cold-boot reset leaves a live persisted task in SQLite!
				opts?.signal?.addEventListener("abort", () => {
					const msg = makeAssistant(model, [], "aborted");
					s.push({ type: "error", reason: "aborted", error: msg });
					s.end(msg);
				});
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "Recovered after transient open error!" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});

		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "cold-1", text: "resume me after cold boot" } })).status,
		).toBe(202);
		await startedFirst;

		// Anchor mocked clock safely in the future so slow CI runs never cross fakeNow and auto-fire alarms.
		let fakeNow = Date.now() + 3_600_000;
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		// Simulate DO eviction right after Pi task persisted: clear outbox + meta_dirty = 0 so ONLY Pi open recovery keeps alarm alive!
		let failOpen = true;
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			instance._configureForTest({
				now: () => fakeNow,
				resetOpenHandlesForTest: true,
				onOpenAttemptForTest: () => {
					if (failOpen) throw new Error("transient_sqlite_io_busy");
				},
			});
			state.storage.sql.exec(`DELETE FROM host_archive_outbox`);
			state.storage.sql.exec(`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = 0, outbox_bytes = 0 WHERE singleton = 1`);
			state.storage.sql.exec(`UPDATE host_meta SET meta_dirty = 0, projected_entry_id = 999999, state = 'active', init_check_at = NULL WHERE singleton = 1`);
			await state.storage.setAlarm(fakeNow + 1_000);
		});

		// Alarm #1: Pi open fails transiently -> MUST NOT call deleteAlarm(), MUST arm >= +5 s exponential backoff!
		await runDurableObjectAlarm(stub);
		const afterFail1 = await runInDurableObject(stub, async (_i, state) => {
			const alarm = await state.storage.getAlarm();
			const row = state.storage.sql
				.exec(`SELECT open_retry_attempts, next_open_retry_at FROM host_meta WHERE singleton = 1`)
				.toArray()[0] as { open_retry_attempts: number; next_open_retry_at: number | null };
			return { alarm, ...row };
		});
		expect(afterFail1.alarm).not.toBeNull();
		expect(afterFail1.alarm! - fakeNow).toBeGreaterThanOrEqual(5_000);
		expect(afterFail1.open_retry_attempts).toBe(1);

		// Alarm #2 with outbox row seeded while Pi open STILL fails:
		// Outbox MUST still flush cleanly AND open retry backoff MUST double to >= 10 s!
		fakeNow += 5_000;
		await runInDurableObject(stub, async (_i, state) => {
			const line = '{"type":"session","id":"sess-cold"}';
			const w = utf8ByteLength(line) + 1;
			state.storage.sql.exec(
				`INSERT INTO host_archive_outbox (byte_offset, wire_bytes, line_utf8) VALUES (0, ?, ?)`,
				w,
				line,
			);
			state.storage.sql.exec(
				`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = ?, outbox_bytes = ? WHERE singleton = 1`,
				w,
				w,
			);
			state.storage.sql.exec(`UPDATE host_meta SET archive_state = 'pending', next_archive_retry_at = NULL WHERE singleton = 1`);
		});
		await runDurableObjectAlarm(stub);

		const afterFail2 = await runInDurableObject(stub, async (_i, state) => {
			const alarm = await state.storage.getAlarm();
			const outboxLeft = (
				state.storage.sql.exec(`SELECT COUNT(*) AS c FROM host_archive_outbox`).toArray()[0] as { c: number }
			).c;
			const row = state.storage.sql
				.exec(`SELECT open_retry_attempts FROM host_meta WHERE singleton = 1`)
				.toArray()[0] as { open_retry_attempts: number };
			return { alarm, outboxLeft, openRetryAttempts: row.open_retry_attempts };
		});
		expect(afterFail2.outboxLeft).toBe(0); // Outbox STILL flushed even while Pi failed to open!
		expect(afterFail2.openRetryAttempts).toBe(2);
		expect(afterFail2.alarm).not.toBeNull();
		expect(afterFail2.alarm! - fakeNow).toBeGreaterThanOrEqual(10_000);

		// Alarm #3: Transient fault clears -> open retries & succeeds, open_retry_attempts resets to 0, persisted Pi task resumes!
		failOpen = false;
		fakeNow += 15_000;
		await runDurableObjectAlarm(stub);
		// Pi retry sleep after restart needs clock to pass retry delay -> advance and alarm once more if sleeping
		for (let i = 0; i < 4; i++) {
			const st = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as { status: string };
			if (st.status === "idle") break;
			fakeNow += 5_000;
			await runDurableObjectAlarm(stub);
			await new Promise((r) => setTimeout(r, 40));
		}

		const recovered = await waitForStatus(uid, convId, "idle", 5_000);
		expect(recovered.status).toBe("idle");
		expect(llmCalls).toBeGreaterThanOrEqual(2);
		const resetCount = await runInDurableObject(stub, async (_i, state) => {
			return (
				state.storage.sql.exec(`SELECT open_retry_attempts FROM host_meta WHERE singleton = 1`).toArray()[0] as {
					open_retry_attempts: number;
				}
			).open_retry_attempts;
		});
		expect(resetCount).toBe(0);

		// Opus P2-2: Missing HMAC secret MUST back off (>= 5 s, never +1 s 1 Hz spin)!
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const line = '{"type":"message","id":"e_99"}';
			const w = utf8ByteLength(line) + 1;
			state.storage.sql.exec(
				`INSERT INTO host_archive_outbox (byte_offset, wire_bytes, line_utf8) VALUES (0, ?, ?)`,
				w,
				line,
			);
			state.storage.sql.exec(
				`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = ?, outbox_bytes = ? WHERE singleton = 1`,
				w,
				w,
			);
			state.storage.sql.exec(
				`UPDATE host_meta SET meta_dirty = 1, archive_state = 'pending', next_archive_retry_at = NULL, next_meta_retry_at = NULL WHERE singleton = 1`,
			);
			const envRef = (instance as unknown as { env: Record<string, unknown> }).env;
			const savedSecret = envRef.PIKA_CLOUD_CONV_SECRET;
			envRef.PIKA_CLOUD_CONV_SECRET = "";
			try {
				await instance.alarm();
				const alarm = await state.storage.getAlarm();
				expect(alarm).not.toBeNull();
				expect(alarm! - fakeNow).toBeGreaterThanOrEqual(5_000);
			} finally {
				envRef.PIKA_CLOUD_CONV_SECRET = savedSecret;
			}
		});
	});

	// -------------------------------------------------------------------------
	// 5. Astra P1-04 + P1-05: Serialized #configQueue, revision CAS, omitted-provider model switch A -> B
	it("serializes overlapping config syncs via #configQueue + revision CAS and resolves omitted provider via modelMeta across turns & cold restart (Astra P1-04 / P1-05)", async () => {
		const uid = "alice";
		const convId = "cc_r2_cfg_model1";
		const modelA: CloudModelDescriptor = { ...DEFAULT_MODEL_META, id: "model-A", provider: "magpie" };
		const modelB: CloudModelDescriptor = { ...DEFAULT_MODEL_META, id: "model-B", provider: "magpie" };
		const modelC: CloudModelDescriptor = { ...DEFAULT_MODEL_META, id: "model-C", provider: "magpie" };

		// Create with provider: null (omitted provider) + model: "model-A"
		await initConv(uid, convId, { provider: null, model: "model-A", modelMeta: modelA });

		const seenModels: string[] = [];
		setTestProviderStreamFactory((model) => {
			seenModels.push(`${model.provider}/${model.id}`);
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: `ok from ${model.provider}/${model.id}` }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		// Turn 1 uses magpie/model-A
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "m-a1", text: "hello A" } })).status,
		).toBe(202);
		await waitForStatus(uid, convId, "idle");
		expect(seenModels).toEqual(["magpie/model-A"]);

		// Switch A -> B with EXPLICIT `provider: null` (Astra P1-05 exact counterexample!)
		const switchB = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 2,
				provider: null,
				model: "model-B",
				modelMeta: modelB,
			},
		});
		expect(switchB.status).toBe(200);

		// Update mock edge /config to match rev 2 with provider: null
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: "nonce-r2-1",
					configRevision: 2,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "unrestricted",
					provider: null,
					model: "model-B",
					thinking: "off",
					serviceTier: "standard",
					tools: { memory: true, web: false, mcp: false, browser: false },
					modelMeta: modelB,
					magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-secret-r2" },
				},
			},
		});

		// Turn 2 MUST run on magpie/model-B (NO no_model failure!)
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "m-b1", text: "hello B" } })).status,
		).toBe(202);
		const stB = await waitForStatus(uid, convId, "idle");
		expect(stB.lastError).toBeNull();
		expect(seenModels).toEqual(["magpie/model-A", "magpie/model-B"]);

		// Cold restart: Turn 3 MUST STILL run on magpie/model-B!
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ resetOpenHandlesForTest: true });
		});
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "m-b2", text: "hello B after cold restart" } })).status,
		).toBe(202);
		await waitForStatus(uid, convId, "idle");
		expect(seenModels).toEqual(["magpie/model-A", "magpie/model-B", "magpie/model-B"]);

		// Astra P1-04: Concurrent overlapping config syncs (rev 3 slow, rev 4 queued behind #configQueue) -> rev 4 MUST win!
		let delayOnce = true;
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({
				onBeforeConfigureForTest: async () => {
					if (delayOnce) {
						delayOnce = false;
						await new Promise((r) => setTimeout(r, 80));
					}
				},
			});
		});

		const [sync3, sync4] = await Promise.all([
			signedFetch(uid, convId, "POST", "/__internal/config-sync", {
				body: { configRevision: 3, provider: null, model: "model-B", thinking: "low", modelMeta: modelB },
			}),
			signedFetch(uid, convId, "POST", "/__internal/config-sync", {
				body: { configRevision: 4, provider: null, model: "model-C", thinking: "high", modelMeta: modelC },
			}),
		]);
		expect(sync3.status).toBe(200);
		expect(sync4.status).toBe(200);

		// Stale out-of-order rev 3 arriving AFTER rev 4 MUST NOT overwrite rev 4!
		const staleRev3 = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: { configRevision: 3, provider: null, model: "model-A", thinking: "off", modelMeta: modelA },
		});
		expect(staleRev3.status).toBe(200);

		const finalStatus = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			configRevision: number;
			provider: string;
			model: string;
			thinking: string;
		};
		expect(finalStatus.configRevision).toBe(4);
		expect(finalStatus.provider).toBe("magpie");
		expect(finalStatus.model).toBe("model-C");
		expect(finalStatus.thinking).toBe("high");
	});

	// -------------------------------------------------------------------------
	// 6. Astra P1-06: Unified inbox cap on language switch, failed-run guard, 64 KiB compaction cap, duplicate compaction guard
	it("enforces inbox capacity & failed-run guard on language switch, 64 KiB compaction summary cap, and duplicate compaction dedup (Astra P1-06)", async () => {
		// Part A: Pure unit check on clampCompactionSummaryToBytes with heavy JSON escaping (`"` doubles in JSON!)
		const heavyQuotes = '"'.repeat(90 * 1024);
		const clamped = clampCompactionSummaryToBytes(heavyQuotes, MAX_COMPACTION_SUMMARY_BYTES);
		const simulatedInboxItem = {
			id: 999_999_999,
			mode: "write",
			entry: {
				kind: "pi.compaction",
				head: 123,
				model: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${clamped}\n</summary>`,
							},
						],
						timestamp: Date.now(),
					},
				],
				data: { reason: "manual" },
			},
		};
		expect(utf8ByteLength(JSON.stringify(simulatedInboxItem))).toBeLessThanOrEqual(MAX_COMPACTION_SUMMARY_BYTES);
		expect(clamped).toContain("truncated to 64 KiB limit");

		// Part B: 8 queued inbox items + mid-session language switch -> NEVER exceeds 8 items; defers then emits!
		const uid = "alice";
		const convId = "cc_r2_lang_cap1";
		await initConv(uid, convId);

		let releaseBlocked!: () => void;
		let blockedStarted!: () => void;
		const startedP = new Promise<void>((r) => {
			blockedStarted = r;
		});
		let callNum = 0;

		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			callNum++;
			if (callNum === 1) {
				blockedStarted();
				releaseBlocked = () => {
					const msg = makeAssistant(model, [{ type: "text", text: "first turn done" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				};
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: `reply-${callNum}` }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});

		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "lc-0", text: "turn 1" } })).status,
		).toBe(202);
		await startedP;

		for (let i = 1; i <= 8; i++) {
			const r = await signedFetch(uid, convId, "POST", "/messages", {
				body: { requestId: `lc-q-${i}`, text: `queued ${i}`, mode: "followUp" },
			});
			expect(r.status).toBe(202);
		}

		// Inbox now has 8 items (full) -> language switch MUST NOT push a 9th item; must persist pending_language!
		const langFull = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: { configRevision: 2, language: "French" },
		});
		expect(langFull.status).toBe(200);

		const stFull = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as { inboxCount: number };
		expect(stFull.inboxCount).toBe(8);

		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const pendingMeta = await runInDurableObject(stub, async (_i, state) => {
			return state.storage.sql
				.exec(`SELECT pending_language_pending, pending_language FROM host_meta WHERE singleton = 1`)
				.toArray()[0] as { pending_language_pending: number; pending_language: string | null };
		});
		expect(pendingMeta.pending_language_pending).toBe(1);
		expect(pendingMeta.pending_language).toBe("French");

		// Release blocked stream -> drains inbox and automatically emits deferred pika.language!
		releaseBlocked();
		await waitForStatus(uid, convId, "idle", 8_000);
		await waitUntil(async () => {
			const r = await runInDurableObject(stub, async (_i, state) => {
				return (
					state.storage.sql.exec(`SELECT pending_language_pending FROM host_meta WHERE singleton = 1`).toArray()[0] as {
						pending_language_pending: number;
					}
				).pending_language_pending;
			});
			return r === 0;
		}, 3_000, "pending_language flushed");

		const msgsAfterLang = (await (
			await signedFetch(uid, convId, "GET", "/messages", { query: "afterEntry=0&limit=100" })
		).json()) as { items: Array<{ kind: string; content?: unknown }> };
		expect(
			msgsAfterLang.items.some((e) => e.kind === "pika.language" && String(e.content ?? "").includes("French")),
		).toBe(true);

		// Part C: Failed run with retained inbox + language switch -> MUST NOT trigger startRun()!
		const convFail = "cc_r2_lang_fail1";
		await initConv(uid, convFail);
		let failCalls = 0;
		let failTurnStarted!: () => void;
		let finishWithFailure!: () => void;
		const failStarted = new Promise<void>((r) => {
			failTurnStarted = r;
		});

		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			failCalls++;
			if (failCalls === 1) {
				failTurnStarted();
				finishWithFailure = () => {
					const errMsg = makeAssistant(model, [], "error", "deterministic_invalid_request_error");
					s.push({ type: "error", reason: "error", error: errMsg });
					s.end(errMsg);
				};
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "continued cleanly" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});

		expect(
			(await signedFetch(uid, convFail, "POST", "/messages", { body: { requestId: "lf-1", text: "will fail" } })).status,
		).toBe(202);
		await failStarted;
		expect(
			(
				await signedFetch(uid, convFail, "POST", "/messages", {
					body: { requestId: "lf-2", text: "retained follow-up", mode: "followUp" },
				})
			).status,
		).toBe(202);
		finishWithFailure();

		const errStatus = await waitForStatus(uid, convFail, "error");
		expect(errStatus.inboxCount).toBe(1);
		expect(failCalls).toBe(1);

		// Language switch while failed-run-with-retained-inbox MUST defer and NOT call startRun()!
		const langOnFail = await signedFetch(uid, convFail, "POST", "/__internal/config-sync", {
			body: { configRevision: 2, language: "German" },
		});
		expect(langOnFail.status).toBe(200);
		await new Promise((r) => setTimeout(r, 120));
		expect(failCalls).toBe(1);

		const stillErr = (await (await signedFetch(uid, convFail, "GET", "/status")).json()) as {
			status: string;
			inboxCount: number;
		};
		expect(stillErr.status).toBe("error");
		expect(stillErr.inboxCount).toBe(1);

		// Explicit continue starts the run and applies the deferred German language switch!
		const contResp = await signedFetch(uid, convFail, "POST", "/commands", { body: { type: "continue" } });
		expect(contResp.status).toBe(202);
		await waitForStatus(uid, convFail, "idle");
		expect(failCalls).toBe(2);

		// Part D: Duplicate concurrent compaction guard + real 64 KiB compaction summary clamping!
		const convComp = "cc_r2_compact_01";
		await initConv(uid, convComp);
		let releaseSummary!: () => void;
		let summaryStarted!: () => void;
		const summaryStartedP = new Promise<void>((r) => {
			summaryStarted = r;
		});

		setTestProviderStreamFactory((model, context, options) => {
			const s = createAssistantMessageEventStream();
			const isSummary =
				options?.cacheRetention === "none" &&
				context.messages[0]?.role === "system" &&
				typeof context.messages[0].content === "string" &&
				context.messages[0].content.includes("context summarization assistant");
			if (isSummary) {
				summaryStarted();
				releaseSummary = () => {
					// Return an oversized 100 KiB summary -> provider.ts MUST clamp to <= 64 KiB JSON-encoded!
					const hugeSummary = `## Goal\n${"S".repeat(100 * 1024)}`;
					const msg = makeAssistant(model, [{ type: "text", text: hugeSummary }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				};
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "A".repeat(32 * 1024) }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});

		// Create enough history (> keepRecentTokens = 20k tokens) so compaction selects a real cut!
		for (let i = 1; i <= 4; i++) {
			expect(
				(
					await signedFetch(uid, convComp, "POST", "/messages", {
						body: { requestId: `cmp-m-${i}`, text: `Turn ${i}: ${"U".repeat(24 * 1024)}` },
					})
				).status,
			).toBe(202);
			await waitForStatus(uid, convComp, "idle", 5_000);
		}

		// Fire 3 concurrent manual compact commands -> ONLY ONE succeeds (202), the others get 409!
		const [c1, c2, c3] = await Promise.all([
			signedFetch(uid, convComp, "POST", "/commands", { body: { type: "compact" } }),
			signedFetch(uid, convComp, "POST", "/commands", { body: { type: "compact" } }),
			signedFetch(uid, convComp, "POST", "/commands", { body: { type: "compact" } }),
		]);
		const statuses = [c1.status, c2.status, c3.status].sort();
		expect(statuses).toEqual([202, 409, 409]);

		await summaryStartedP;
		releaseSummary();

		const compStub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convComp));
		await waitUntil(async () => {
			const rows = await runInDurableObject(compStub, async (_i, state) => {
				return state.storage.sql
					.exec(`SELECT record FROM pi_entries WHERE record LIKE '%"kind":"pi.compaction"%'`)
					.toArray() as Array<{ record: string }>;
			});
			return rows.length > 0;
		}, 5_000, "pi.compaction committed");

		const compRecord = await runInDurableObject(compStub, async (_i, state) => {
			return (
				state.storage.sql
					.exec(`SELECT record FROM pi_entries WHERE record LIKE '%"kind":"pi.compaction"%'`)
					.toArray()[0] as { record: string }
			).record;
		});
		expect(utf8ByteLength(compRecord)).toBeLessThanOrEqual(MAX_COMPACTION_SUMMARY_BYTES);
		expect(compRecord).toContain("truncated to 64 KiB limit");
	});

	// -------------------------------------------------------------------------
	// 7. Astra P1-07 + Opus P2-3: Status priority & LiveDoc-only terminal meta sync
	it("prioritizes error/interrupted over queued in both GET /status and SSE and syncs meta on LiveDoc-only terminal transitions (Astra P1-07 / Opus P2-3)", async () => {
		const uid = "alice";
		const convId = "cc_r2_status_001";
		await initConv(uid, convId);

		let startSignal!: () => void;
		let finishAbortOrError!: () => void;
		const startedP = new Promise<void>((r) => {
			startSignal = r;
		});

		setTestProviderStreamFactory((model, _ctx, opts) => {
			const s = createAssistantMessageEventStream();
			startSignal();
			finishAbortOrError = () => {
				const errMsg = makeAssistant(model, [], "error", "hard_model_failure_p107");
				s.push({ type: "error", reason: "error", error: errMsg });
				s.end(errMsg);
			};
			opts?.signal?.addEventListener("abort", () => {
				const aborted = makeAssistant(model, [], "aborted");
				s.push({ type: "error", reason: "aborted", error: aborted });
				s.end(aborted);
			});
			return s;
		});

		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "st-1", text: "trigger failure" } })).status,
		).toBe(202);
		await startedP;
		expect(
			(
				await signedFetch(uid, convId, "POST", "/messages", {
					body: { requestId: "st-q1", text: "queued behind failure", mode: "followUp" },
				})
			).status,
		).toBe(202);

		finishAbortOrError();

		// Status MUST be `error` (NOT `queued`!) while pendingInboxCount === 1
		const st = await waitForStatus(uid, convId, "error");
		expect(st.status).toBe("error");
		expect(st.inboxCount).toBe(1);
		expect(st.pendingInboxCount).toBe(1);

		// SSE snapshot MUST match: `status: "error"` (NOT `"queued"`!)
		const sseResp = await signedFetch(uid, convId, "GET", "/events");
		expect(sseResp.status).toBe(200);
		const snapFrame = await readFirstSseFrame(sseResp);
		expect(snapFrame.event).toBe("snapshot");
		expect(snapFrame.data.status).toBe("error");

		// Also verify `interrupted` beats `queued` in BOTH GET /status and SSE snapshot!
		const convInt = "cc_r2_status_int";
		await initConv(uid, convInt);
		let intStartSignal!: () => void;
		const intStartedP = new Promise<void>((r) => {
			intStartSignal = r;
		});
		setTestProviderStreamFactory((model, _ctx, opts) => {
			const s = createAssistantMessageEventStream();
			intStartSignal();
			opts?.signal?.addEventListener("abort", () => {
				const aborted = makeAssistant(model, [], "aborted");
				s.push({ type: "error", reason: "aborted", error: aborted });
				s.end(aborted);
			});
			return s;
		});
		expect(
			(await signedFetch(uid, convInt, "POST", "/messages", { body: { requestId: "int-1", text: "trigger abort" } })).status,
		).toBe(202);
		await intStartedP;
		expect(
			(
				await signedFetch(uid, convInt, "POST", "/messages", {
					body: { requestId: "int-q1", text: "queued behind abort", mode: "followUp" },
				})
			).status,
		).toBe(202);
		expect(
			(await signedFetch(uid, convInt, "POST", "/commands", { body: { type: "abort", onAbort: "keep" } })).status,
		).toBe(200);

		const intSt = await waitForStatus(uid, convInt, "interrupted");
		expect(intSt.status).toBe("interrupted");
		expect(intSt.inboxCount).toBe(1);
		const intSseResp = await signedFetch(uid, convInt, "GET", "/events");
		expect(intSseResp.status).toBe(200);
		const intSnapFrame = await readFirstSseFrame(intSseResp);
		expect(intSnapFrame.event).toBe("snapshot");
		expect(intSnapFrame.data.status).toBe("interrupted");

		// LiveDoc-only terminal transition (ZERO new pi_entries!):
		// Complete a normal conversation so last message is assistant, then send `continue` ->
		// GenerationTask.prepare hits `failNothingToAnswer` (pure LiveDoc commit, zero new entries!).
		const convLiveOnly = "cc_r2_liveonly_1";
		await initConv(uid, convLiveOnly);
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "already answered" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		expect(
			(await signedFetch(uid, convLiveOnly, "POST", "/messages", { body: { requestId: "lo-1", text: "hi" } })).status,
		).toBe(202);
		await waitForStatus(uid, convLiveOnly, "idle");
		// Wait briefly for Turn 1 meta sync to settle, then clear edge request log
		await new Promise((r) => setTimeout(r, 80));
		await resetMockEdge();

		// Trigger LiveDoc-only failNothingToAnswer (`continue` on answered conversation -> 0 new pi_entries!)
		const contResp = await signedFetch(uid, convLiveOnly, "POST", "/commands", { body: { type: "continue" } });
		expect(contResp.status).toBe(202);

		await waitForStatus(uid, convLiveOnly, "error");
		// Verify #syncMetaToEdge pushed status="error" to Edge despite zero new pi_entries!
		await waitUntil(async () => {
			const reqs = await getMockEdgeRequests();
			return reqs.some((r) => {
				if (!r.url.includes(`/__internal/cloud-conv/meta/${convLiveOnly}`)) return false;
				const body = JSON.parse(r.body) as { status?: string };
				return body.status === "error";
			});
		}, 3_000, "LiveDoc-only meta sync with status=error");
	});

	// -------------------------------------------------------------------------
	// 8a. Astra P2-02: SSE concurrent slot reservation <= 8 & hard 192 KiB snapshot cap
	it("reserves SSE subscriber slots BEFORE await #ensureWatch (max 8 concurrent) and enforces exact 192 KiB snapshot cap on all paths (Astra P2-02)", async () => {
		let releaseWatch!: () => void;
		const watchGate = new Promise<void>((r) => {
			releaseWatch = r;
		});
		let watchCalls = 0;

		// Build a pathological ConversationView whose streamingText has 32 KiB of quotes + control chars
		// (expands up to 6x in JSON!) PLUS 220 KiB runFailure.detail + 120 KiB usage metadata!
		const hugeEscapedText = "\u0000".repeat(32 * 1024);
		const hugeUsage = { models: { "magpie/big": { notes: "X".repeat(120 * 1024) } } };
		const fakeView: ConversationView = {
			before: 50 as never,
			entries: [],
			docs: {
				"pi.live": {
					run: { taskId: 1 as never, inputs: [], turns: 1 },
					generation: {
						attempt: 1,
						message: {
							role: "assistant",
							content: [
								{ type: "text", text: hugeEscapedText },
								{ type: "thinking", thinking: hugeEscapedText },
							],
						},
					},
					runFailure: {
						taskId: 1 as never,
						reason: "model_error",
						detail: "E".repeat(220 * 1024),
					},
				},
				"pi.usage": hugeUsage,
			},
		} as unknown as ConversationView;

		const fakeConv = {
			watch: async () => {
				watchCalls++;
				await watchGate;
				const watch: ConversationWatch = {
					value: fakeView,
					start: () => {},
					stop: async () => {},
				} as unknown as ConversationWatch;
				return watch;
			},
		} as unknown as Conversation;

		const hub = new CloudSseHub("cc_r2_sse_cap01", () => false, 60_000, () => false);

		// Launch 12 concurrent subscribe() calls BEFORE watch opens -> ONLY 8 may pass, 4 MUST get 429!
		const subPromises = Array.from({ length: 12 }, (_, idx) =>
			hub.subscribe(fakeConv, BACKGROUND_CONTEXT, {
				// Mix reconnect-gap (`afterEntry: 10 < before: 50`) and non-gap paths!
				afterEntry: idx % 2 === 0 ? 10 : undefined,
			}),
		);
		expect(hub.subscriberCount).toBe(8);
		releaseWatch();
		const responses = await Promise.all(subPromises);

		const okResps = responses.filter((r) => r.status === 200);
		const rejectedResps = responses.filter((r) => r.status === 429);
		expect(okResps).toHaveLength(8);
		expect(rejectedResps).toHaveLength(4);
		expect(watchCalls).toBe(1);
		expect(hub.subscriberCount).toBe(8);

		// Verify EVERY single snapshot frame (both reconnect-gap AND normal paths) is strictly <= 192 KiB UTF-8!
		for (const resp of okResps) {
			const frame = await readFirstSseFrame(resp);
			expect(frame.event).toBe("snapshot");
			expect(utf8ByteLength(frame.rawFrame)).toBeLessThanOrEqual(SSE_MAX_SNAPSHOT_BYTES);
			expect(frame.data.snapshotTruncated).toBe(true);
		}

		await hub.closeAll();
	});

	// -------------------------------------------------------------------------
	// 8b. Astra P2-03: Break outbox -> 410 -> #executePurge -> wait(#flushInFlight) self-wait!
	it("executes purge AFTER #flushInFlight settles on outbox 410 without hitting the 3 s self-wait timeout (Astra P2-03)", async () => {
		const uid = "alice";
		const convId = "cc_r2_purge410_1";
		const nonce = "nonce-p203";
		await initConv(uid, convId, { nonce });

		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (_i, state) => {
			const line = '{"type":"session","id":"sess-purge"}';
			const w = utf8ByteLength(line) + 1;
			state.storage.sql.exec(
				`INSERT INTO host_archive_outbox (byte_offset, wire_bytes, line_utf8) VALUES (0, ?, ?)`,
				w,
				line,
			);
			state.storage.sql.exec(
				`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = ?, outbox_bytes = ? WHERE singleton = 1`,
				w,
				w,
			);
			state.storage.sql.exec(
				`UPDATE host_meta SET state = 'active', init_check_at = NULL, archive_state = 'pending', next_archive_retry_at = NULL WHERE singleton = 1`,
			);
			await state.storage.setAlarm(Date.now() + 1_000);
		});

		await configureMockEdge({
			ingestBatchResponses: [
				{
					status: 410,
					body: { error: "conversation_deleted", conversationId: convId, initNonce: nonce },
				},
			],
		});

		const t0 = Date.now();
		await runDurableObjectAlarm(stub);
		const elapsedMs = Date.now() - t0;

		// Before Astra P2-03 fix, self-wait ALWAYS blocked for the full 3,000 ms PURGE_WAIT_BUDGET_MS!
		expect(elapsedMs).toBeLessThan(1_500);

		// Verify DO is completely purged (404 + zero SQLite tables + no alarm)
		expect((await signedFetch(uid, convId, "GET", "/status")).status).toBe(404);
		const remainingTables = await runInDurableObject(stub, async (_i, state) => {
			const alarm = await state.storage.getAlarm();
			const tables = state.storage.sql
				.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'`)
				.toArray();
			return { alarm, tableCount: tables.length };
		});
		expect(remainingTables.alarm).toBeNull();
		expect(remainingTables.tableCount).toBe(0);
	});

	it("waits for the purge when a caller joins an in-flight outbox flush (P2-03 join)", async () => {
		const uid = "alice";
		const convId = "cc_r2_purge410_join";
		const nonce = "nonce-p203-join";
		await initConv(uid, convId, { nonce });

		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (_i, state) => {
			const line = '{"type":"session","id":"sess-purge-join"}';
			const w = utf8ByteLength(line) + 1;
			state.storage.sql.exec(
				`INSERT INTO host_archive_outbox (byte_offset, wire_bytes, line_utf8) VALUES (0, ?, ?)`,
				w,
				line,
			);
			state.storage.sql.exec(
				`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = ?, outbox_bytes = ? WHERE singleton = 1`,
				w,
				w,
			);
			state.storage.sql.exec(
				`UPDATE host_meta SET state = 'active', init_check_at = NULL, archive_state = 'pending', next_archive_retry_at = NULL WHERE singleton = 1`,
			);
			await state.storage.setAlarm(Date.now() + 1_000);
		});

		await configureMockEdge({
			ingestBatchResponses: [
				{
					status: 410,
					delayMs: 250,
					body: { error: "conversation_deleted", conversationId: convId, initNonce: nonce },
				},
			],
		});

		// A background flush is in flight; a second caller (the alarm) joins it and must also wait for the purge.
		const creator = runInDurableObject(stub, async (instance: ConversationDO) => instance._runFlushForTest());
		for (let i = 0; i < 100; i++) {
			const reqs = (await (await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests")).json()) as {
				requests: Array<{ url: string }>;
			};
			if (reqs.requests.some((r) => r.url.includes("/__internal/cloud-conv/ingest/batch"))) break;
			await new Promise((r) => setTimeout(r, 5));
		}
		const joined = await runInDurableObject(stub, async (instance: ConversationDO) => instance._runFlushForTest());
		expect(joined).toBe(true);
		expect(await creator).toBe(true);
		expect((await signedFetch(uid, convId, "GET", "/status")).status).toBe(404);
	});
});
