import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveDoName, signCloudConvHeaders } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { IsolateSemaphore } from "../src/limits.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import type { CloudModelDescriptor, Env } from "../src/types.ts";

const typedEnv = env as unknown as Env;

const DEFAULT_MODEL_META: CloudModelDescriptor = {
	id: "gpt-test",
	name: "GPT Test",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 4096,
};

function makeAssistant(model: Model<Api>, text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 20,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0.00002, output: 0.00002, cacheRead: 0, cacheWrite: 0, total: 0.00004 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

async function signedConvFetch(
	uid: string,
	convId: string,
	method: string,
	actionPath: string,
	opts?: { body?: unknown; scopeExtra?: string; query?: string },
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
	const init: RequestInit = {
		method,
		headers: {
			...headers,
			...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
		},
		...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
	};
	return SELF.fetch(`https://pika-conv.internal/u/${encodeURIComponent(uid)}/conversations/${convId}${actionPath}${qs}`, init);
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

async function initConv(
	uid: string,
	convId: string,
	initNonce = "nonce-init-1",
	sessionId = `sess-${convId}`,
	modelMeta: CloudModelDescriptor = DEFAULT_MODEL_META,
): Promise<Response> {
	await configureMockEdge({
		configResponse: {
			status: 200,
			body: {
				conversationId: convId,
				lifecycleState: "active",
				initNonce,
				configRevision: 1,
				archiveEpoch: 1,
				sessionId,
				dataAccessMode: "unrestricted",
				provider: modelMeta.provider,
				model: modelMeta.id,
				thinking: "off",
				serviceTier: "standard",
				tools: { memory: true, web: false, mcp: false, browser: false },
				modelMeta,
				magpieCloud: { baseUrl: "https://magpie.example.com/v1", apiKey: "ephemeral-secret" },
			},
		},
	});
	return signedConvFetch(uid, convId, "POST", "/__internal/init", {
		scopeExtra: initNonce,
		body: {
			uid,
			conversationId: convId,
			initNonce,
			sessionId,
			modelMeta,
		},
	});
}

async function waitForStatus(uid: string, convId: string, expected: string, timeoutMs = 4_000): Promise<Record<string, unknown>> {
	const start = Date.now();
	for (;;) {
		const res = await signedConvFetch(uid, convId, "GET", "/status");
		const json = (await res.json()) as Record<string, unknown>;
		if (json.status === expected) return json;
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timed out waiting for status=${expected}, got ${JSON.stringify(json)}`);
		}
		await new Promise((r) => setTimeout(r, 25));
	}
}

describe("ConversationDO Admission, contextWindow, Images, Recovery, and Alarm Silence", () => {
	beforeEach(async () => {
		await resetMockEdge();
		setTestProviderStreamFactory(null);
	});

	afterEach(() => {
		setTestProviderStreamFactory(null);
	});

	it("keeps constructor strictly lazy (zero tables, zero alarms) and makes /__internal/init idempotent", async () => {
		const uid = "alice";
		const convId = "cc_lazy_init_0001";

		// Uninitialized DO returns 404 without creating tables or alarms
		const statusBefore = await signedConvFetch(uid, convId, "GET", "/status");
		expect(statusBefore.status).toBe(404);

		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (_instance: ConversationDO, state) => {
			const tables = state.storage.sql
				.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
				.toArray();
			expect(tables.length).toBe(0);
			expect(await state.storage.getAlarm()).toBeNull();
		});

		// First init succeeds and arms pre-write recovery alarm
		const init1 = await initConv(uid, convId, "nonce-A");
		expect(init1.status).toBe(200);

		// Same nonce -> idempotent 200
		const init2 = await initConv(uid, convId, "nonce-A");
		expect(init2.status).toBe(200);

		// Different nonce -> 409
		const initDiff = await signedConvFetch(uid, convId, "POST", "/__internal/init", {
			scopeExtra: "nonce-B",
			body: {
				uid,
				conversationId: convId,
				initNonce: "nonce-B",
				sessionId: "sess-other",
				modelMeta: DEFAULT_MODEL_META,
			},
		});
		expect(initDiff.status).toBe(409);

		// Alarm converges `initializing` -> `active` and silences alarm when no work remains
		await runDurableObjectAlarm(stub);
		await runInDurableObject(stub, async (_instance: ConversationDO, state) => {
			const row = state.storage.sql.exec("SELECT state FROM host_meta WHERE singleton = 1").toArray()[0];
			expect(row?.state).toBe("active");
			expect(await state.storage.getAlarm()).toBeNull();
		});
	});

	it("validates requestId, lone surrogates, contextWindow (367K tokens vs 200K model), Stage 4 images, and >64 FIFO eviction", async () => {
		const uid = "alice";
		const convId = "cc_admit_rules_01";
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, "ok");
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		expect((await initConv(uid, convId)).status).toBe(200);

		// Invalid requestIds rejected with 400
		for (const badId of ["", "has space", "resume:1:2", "compaction:1", "a".repeat(129)]) {
			const r = await signedConvFetch(uid, convId, "POST", "/messages", {
				body: { requestId: badId, text: "hello" },
			});
			expect(r.status, `requestId=${badId}`).toBe(400);
		}

		// 367K-token ASCII prompt (~1.1 MB) against 200K model -> 413 message_exceeds_context_window
		const bigPrompt = "a".repeat(1_100_000);
		const ctxTooBig = await signedConvFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "req-ctx-overflow", text: bigPrompt },
		});
		expect(ctxTooBig.status).toBe(413);
		expect((await ctxTooBig.json()) as { error: string }).toMatchObject({
			error: "message_exceeds_context_window",
		});

		// Stage 4 image bounds: max 2 images, <= 512 KiB base64, PNG/JPEG/WebP only
		const validPngB64 = btoa("fake-png-bytes-12345");
		const threeImages = await signedConvFetch(uid, convId, "POST", "/messages", {
			body: {
				requestId: "req-3-imgs",
				text: "look",
				images: [
					{ type: "image", mimeType: "image/png", data: validPngB64 },
					{ type: "image", mimeType: "image/jpeg", data: validPngB64 },
					{ type: "image", mimeType: "image/webp", data: validPngB64 },
				],
			},
		});
		expect(threeImages.status).toBe(400);

		const badMime = await signedConvFetch(uid, convId, "POST", "/messages", {
			body: {
				requestId: "req-gif",
				images: [{ type: "image", mimeType: "image/gif", data: validPngB64 }],
			},
		});
		expect(badMime.status).toBe(400);

		const hugeImg = await signedConvFetch(uid, convId, "POST", "/messages", {
			body: {
				requestId: "req-big-img",
				images: [{ type: "image", mimeType: "image/png", data: "A".repeat(512 * 1024 + 4) }],
			},
		});
		expect(hugeImg.status).toBe(413);

		// Valid image + lone surrogate text normalizes via toWellFormed() and admits 202
		const okImg = await signedConvFetch(uid, convId, "POST", "/messages", {
			body: {
				requestId: "req-img-ok",
				text: `hi \uD800 surrogate`,
				images: [{ type: "image", mimeType: "image/png", data: validPngB64 }],
			},
		});
		expect(okImg.status).toBe(202);
		const okImgJson = (await okImg.json()) as {
			ok: boolean;
			accepted: boolean;
			submissionId: string;
			status: string;
		};
		expect(okImgJson.ok).toBe(true);
		expect(okImgJson.accepted).toBe(true);
		expect(typeof okImgJson.submissionId).toBe("string");
		expect(okImgJson.status).toBe("running");

		// Idempotent replay with identical body returns same submissionId
		const replay = await signedConvFetch(uid, convId, "POST", "/messages", {
			body: {
				requestId: "req-img-ok",
				text: `hi \uD800 surrogate`,
				images: [{ type: "image", mimeType: "image/png", data: validPngB64 }],
			},
		});
		expect(replay.status).toBe(202);
		expect(((await replay.json()) as { submissionId: string; deduplicated: boolean })).toMatchObject({
			submissionId: okImgJson.submissionId,
			deduplicated: true,
		});

		// Same requestId with different body -> 409 idempotency_key_conflict
		const conflict = await signedConvFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "req-img-ok", text: "different body" },
		});
		expect(conflict.status).toBe(409);

		await waitForStatus(uid, convId, "idle");

		// > 64 requests evict "req-img-ok" from FIFO; tx.submissionByRequest STILL rejects reuse with 409!
		for (let i = 0; i < 65; i++) {
			const r = await signedConvFetch(uid, convId, "POST", "/messages", {
				body: { requestId: `fifo-${i}`, text: `m${i}` },
			});
			expect(r.status).toBe(202);
			await waitForStatus(uid, convId, "idle");
		}
		const evictedReuse = await signedConvFetch(uid, convId, "POST", "/messages", {
			body: {
				requestId: "req-img-ok",
				text: `hi \uD800 surrogate`,
				images: [{ type: "image", mimeType: "image/png", data: validPngB64 }],
			},
		});
		expect(evictedReuse.status).toBe(409);

		// Model downgrade via config-sync whose contextWindow is too small -> 409 context_exceeds_target_model_window
		const downgrade = await signedConvFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 2,
				modelMeta: { ...DEFAULT_MODEL_META, id: "tiny-model", contextWindow: 1200, maxTokens: 256 },
			},
		});
		expect(downgrade.status).toBe(409);
		expect((await downgrade.json()) as { error: string }).toMatchObject({
			error: "context_exceeds_target_model_window",
		});
	});

	it("enforces queued item 512 KiB cap and rolls back admit atomically on > 8 inbox items (429 inbox_full)", async () => {
		const uid = "alice";
		const convId = "cc_inbox_bounds_1";

		let finishFirst: (() => void) | undefined;
		let startedFirst!: () => void;
		const firstStarted = new Promise<void>((r) => {
			startedFirst = r;
		});

		setTestProviderStreamFactory((model, _ctx, opts) => {
			const s = createAssistantMessageEventStream();
			if (!finishFirst) {
				startedFirst();
				const done = () => {
					const msg = makeAssistant(model, "first done");
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				};
				finishFirst = done;
				opts?.signal?.addEventListener("abort", () => {
					const msg = makeAssistant(model, "", "aborted");
					s.push({ type: "error", reason: "aborted", error: msg });
					s.end(msg);
				});
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, "drained");
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});

		await initConv(uid, convId);
		expect(
			(await signedConvFetch(uid, convId, "POST", "/messages", { body: { requestId: "m0", text: "first" } }))
				.status,
		).toBe(202);
		await firstStarted;

		// Single queued item > 512 KiB -> 413 queued_message_too_large
		const tooBigQueued = await signedConvFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "q-big", text: "x".repeat(520 * 1024), mode: "followUp" },
		});
		expect(tooBigQueued.status).toBe(413);
		expect((await tooBigQueued.json()) as { error: string }).toMatchObject({ error: "queued_message_too_large" });

		// Queue 8 items cleanly
		for (let i = 1; i <= 8; i++) {
			const r = await signedConvFetch(uid, convId, "POST", "/messages", {
				body: { requestId: `q-${i}`, text: `queued ${i}`, mode: i % 2 === 0 ? "steer" : "followUp" },
			});
			expect(r.status).toBe(202);
		}

		// 9th queued item rolls back admit with 429 inbox_full
		const ninth = await signedConvFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "q-9", text: "overflow item", mode: "followUp" },
		});
		expect(ninth.status).toBe(429);
		expect((await ninth.json()) as { error: string }).toMatchObject({ error: "inbox_full" });

		// Manual compact while busy -> 409 conversation_busy
		const busyCompact = await signedConvFetch(uid, convId, "POST", "/commands", {
			body: { type: "compact" },
		});
		expect(busyCompact.status).toBe(409);

		// Finish active stream and verify all 8 queued items drain to 0
		finishFirst?.();
		const finalStatus = await waitForStatus(uid, convId, "idle");
		expect(finalStatus.inboxCount).toBe(0);
	});

	it("pauses on control-plane 503 outage, recovers via atomic continue + pause_epoch CAS, and respects user abort", async () => {
		const uid = "alice";
		const convId = "cc_pause_recover_1";
		let llmCalls = 0;

		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				llmCalls++;
				const msg = makeAssistant(model, `recovered-answer-${llmCalls}`);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		// Simulate control-plane 503 outage on /config
		await configureMockEdge({
			configResponse: { status: 503, body: { error: "cloud_conv_paused" } },
		});

		const postRes = await signedConvFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "outage-1", text: "Hello during control outage" },
		});
		expect(postRes.status).toBe(202);

		// Wait until DO transitions to paused (fast-fail on bare sentinel, zero LLM calls!)
		const pausedStatus = await waitForStatus(uid, convId, "paused");
		expect(pausedStatus.status).toBe("paused");
		expect(llmCalls).toBe(0);

		// Restore Edge /config to 200 OK and fire DO alarm -> atomic continue recovers!
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: "nonce-init-1",
					configRevision: 1,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "unrestricted",
					provider: "magpie",
					model: "gpt-test",
					tools: { memory: true, web: false, mcp: false, browser: false },
					modelMeta: DEFAULT_MODEL_META,
					magpieCloud: { baseUrl: "https://magpie.example.com/v1", apiKey: "restored-key" },
				},
			},
		});

		await runDurableObjectAlarm(stub);
		const recoveredStatus = await waitForStatus(uid, convId, "idle");
		expect(recoveredStatus.status).toBe("idle");
		expect(llmCalls).toBe(1);

		// Now test user `abort` prevents stale pause recovery resurrection!
		await configureMockEdge({
			configResponse: { status: 503, body: { error: "cloud_conv_paused" } },
		});
		expect(
			(await signedConvFetch(uid, convId, "POST", "/messages", { body: { requestId: "outage-2", text: "Cancel me" } }))
				.status,
		).toBe(202);
		await waitForStatus(uid, convId, "paused");

		// User explicitly aborts
		const abortRes = await signedConvFetch(uid, convId, "POST", "/commands", { body: { type: "abort" } });
		expect(abortRes.status).toBe(200);

		// Restore Edge /config and fire alarm -> llmCalls MUST remain 1 (no resurrection!)
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: "nonce-init-1",
					configRevision: 1,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "unrestricted",
					provider: "magpie",
					model: "gpt-test",
					tools: { memory: true, web: false, mcp: false, browser: false },
					modelMeta: DEFAULT_MODEL_META,
					magpieCloud: { baseUrl: "https://magpie.example.com/v1", apiKey: "restored-key" },
				},
			},
		});
		await runDurableObjectAlarm(stub);
		await new Promise((r) => setTimeout(r, 80));
		expect(llmCalls).toBe(1);
	});

	it("splits isolate semaphore: reads fail fast (null -> 503) while >4 admitted generations queue asynchronously", async () => {
		const sem = new IsolateSemaphore(2, 2);
		const r1 = sem.tryAcquireRead();
		const r2 = sem.tryAcquireRead();
		expect(r1).not.toBeNull();
		expect(r2).not.toBeNull();
		expect(sem.tryAcquireRead()).toBeNull(); // Fast-fail for HTTP reads!
		r1!();
		expect(sem.tryAcquireRead()).not.toBeNull();
		r2!();

		// Generations queue asynchronously without throwing 503
		const g1 = await sem.acquireGeneration();
		const g2 = await sem.acquireGeneration();
		let g3Acquired = false;
		const g3Promise = sem.acquireGeneration().then((rel) => {
			g3Acquired = true;
			return rel;
		});
		expect(sem.queuedGenerations).toBe(1);
		expect(g3Acquired).toBe(false);
		g1();
		const g3 = await g3Promise;
		expect(g3Acquired).toBe(true);
		g2();
		g3();
		expect(sem.activeGenerations).toBe(0);
	});

	it("supports GET /messages beforeEntry XOR afterEntry pagination and mid-session hidden language switches", async () => {
		const uid = "alice";
		const convId = "cc_msgs_lang_0001";
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, "ack");
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		await initConv(uid, convId);
		expect(
			(await signedConvFetch(uid, convId, "POST", "/messages", { body: { requestId: "l1", text: "first turn" } }))
				.status,
		).toBe(202);
		await waitForStatus(uid, convId, "idle");

		// Mid-session language switch appends hidden `pika.language` entry without modifying pinned_language
		const langSwitch = await signedConvFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: { configRevision: 2, language: "Japanese" },
		});
		expect(langSwitch.status).toBe(200);

		// beforeEntry and afterEntry together -> 400
		const bothCursors = await signedConvFetch(uid, convId, "GET", "/messages", {
			query: "beforeEntry=10&afterEntry=1",
		});
		expect(bothCursors.status).toBe(400);

		// Paginated ascending read via afterEntry=0 (P1-06: canonical `items`, no duplicate `entries`)
		const page = await signedConvFetch(uid, convId, "GET", "/messages", { query: "afterEntry=0&limit=50" });
		expect(page.status).toBe(200);
		const pageJson = (await page.json()) as {
			items: Array<{ kind: string; data?: { display?: boolean } }>;
			entries?: unknown;
		};
		expect(pageJson.entries).toBeUndefined();
		expect(pageJson.items.some((e) => e.kind === "pika.language" && e.data?.display === false)).toBe(true);
	});
});
