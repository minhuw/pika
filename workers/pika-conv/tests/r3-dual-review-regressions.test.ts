import { env, runInDurableObject, SELF } from "cloudflare:test";
import type { SqliteDatabase, SqliteValue } from "@earendil-works/chord/sqlite";
import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import type { Api, AssistantMessage, JsonObject, Model, SystemMessage, TranscriptContext } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IMAGE_TOKEN_COST_ESTIMATE, normalizePostMessageBody } from "../src/admission.ts";
import { deriveDoName, signCloudConvHeaders, utf8ByteLength } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { isolateSemaphore, ServiceBindingBudget, validateRequestId } from "../src/limits.ts";
import { flushArchiveOutbox } from "../src/outbox.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import { rescueReadInbox } from "../src/rescue.ts";
import {
	type CloudModelDescriptor,
	type CloudRemoteMcpConfig,
	type Env,
	KiB,
	MAX_ACTIVE_CONTEXT_BYTES,
	MAX_INBOX_ITEMS,
	MiB,
} from "../src/types.ts";

const typedEnv = env as unknown as Env;

const MODEL_200K: CloudModelDescriptor = {
	id: "gpt-r3-200k",
	name: "GPT R3 200K",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 16_384,
};

const MODEL_128K: CloudModelDescriptor = {
	...MODEL_200K,
	id: "gpt-r3-128k",
	name: "GPT R3 128K",
	contextWindow: 128_000,
	maxTokens: 8_192,
};

const MODEL_1M: CloudModelDescriptor = {
	...MODEL_200K,
	id: "gpt-r3-1m",
	name: "GPT R3 1M",
	contextWindow: 1_000_000,
	maxTokens: 16_384,
};

function makeBase64Payload(targetBase64Bytes: number): string {
	// Multiple of 4 valid base64 bytes (all 'A's decode cleanly to zero bytes)
	const len = Math.floor(targetBase64Bytes / 4) * 4;
	return "A".repeat(len);
}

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
			input: 20,
			output: 12,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 32,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		...(errorMessage ? { errorMessage } : {}),
		timestamp: Date.now(),
	};
}

function isCompactionPrompt(ctx: TranscriptContext): boolean {
	const first = ctx.messages[0];
	if (first?.role === "system") {
		const sysText = typeof first.content === "string" ? first.content : first.content.map((b) => b.text).join("\n");
		if (/summariz|compaction/i.test(sysText)) return true;
	}
	return ctx.messages.some((m) => {
		if (m.role !== "user") return false;
		const text = typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
		return text.includes("<conversation>") || text.includes("summarize the conversation");
	});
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
	return SELF.fetch(`https://pika-conv.internal/u/${encodeURIComponent(uid)}/conversations/${convId}${actionPath}${qs}`, {
		method,
		headers: {
			...headers,
			...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
			...(opts?.extraHeaders ?? {}),
		},
		...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
	});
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

async function waitForStatus(
	uid: string,
	convId: string,
	expected: string | readonly string[],
	timeoutMs = 8_000,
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

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 8_000, label = "condition"): Promise<void> {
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
		modelMeta?: CloudModelDescriptor;
		tools?: { memory?: boolean; web?: boolean; mcp?: boolean; browser?: boolean };
		dataAccessMode?: "unrestricted" | "private_memory" | "external_tools";
		remoteMcpServers?: CloudRemoteMcpConfig[];
		language?: string | null;
	},
): Promise<void> {
	const nonce = opts?.nonce ?? "nonce-r3-1";
	const modelMeta = opts?.modelMeta ?? MODEL_200K;
	const tools = { memory: true, web: false, mcp: false, browser: false, ...(opts?.tools ?? {}) };
	const dataAccessMode = opts?.dataAccessMode ?? (tools.web || tools.mcp ? "external_tools" : "unrestricted");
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
				provider: modelMeta.provider,
				model: modelMeta.id,
				thinking: "off",
				serviceTier: "standard",
				language: opts?.language ?? null,
				tools,
				modelMeta,
				magpieCloud: {
					baseUrl: "https://magpie.example.com",
					apiKey: "mp-secret-r3",
				},
				remoteMcpServers: opts?.remoteMcpServers ?? [],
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
			provider: modelMeta.provider,
			model: modelMeta.id,
			dataAccessMode,
			language: opts?.language ?? null,
			tools,
			modelMeta,
		},
	});
	expect(resp.status).toBe(200);
}

describe("R3 Dual-Review P1 & P2 Regressions (Opus + Astra)", () => {
	beforeEach(async () => {
		await resetMockEdge();
		setTestProviderStreamFactory(null);
	});

	afterEach(() => {
		setTestProviderStreamFactory(null);
	});

	// -------------------------------------------------------------------------
	// 1. Opus P1-2: Image token estimation (1600 tokens/image) + GET /status activeContextTokens
	it("estimates images at 1600 tokens instead of base64Bytes/3, accepts 512 KiB and 2x512 KiB images on 200K/128K models, rejects huge text with 413, and exposes activeContextTokens in GET /status (Opus P1-2)", async () => {
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "Image received." }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		const img512KiB = makeBase64Payload(512 * KiB);
		const img480KiB = makeBase64Payload(480 * KiB);

		// Verify pure token estimation helpers directly
		const normTwoImgs = await normalizePostMessageBody({
			requestId: "norm-2-imgs",
			content: [
				{ type: "text", text: "Compare these two screenshots." },
				{ type: "image", mimeType: "image/png", data: img512KiB },
				{ type: "image", mimeType: "image/png", data: img512KiB },
			],
		});
		expect(normTwoImgs.imageCount).toBe(2);
		expect(normTwoImgs.rawContentBytes).toBeGreaterThan(1 * MiB);
		expect(normTwoImgs.estimatedTokens).toBe(
			Math.ceil(utf8ByteLength("Compare these two screenshots.") / 3) + 2 * IMAGE_TOKEN_COST_ESTIMATE,
		);
		expect(normTwoImgs.estimatedTokens).toBeLessThan(4_000);

		// A. 200K model: accept single 480 KiB image AND two 512 KiB images, reject excessive text
		const uid = "alice";
		const conv200k = "cc_r3_img_200k";
		await initConv(uid, conv200k, { modelMeta: MODEL_200K });

		const rSingle200k = await signedFetch(uid, conv200k, "POST", "/messages", {
			body: {
				requestId: "img-single-200k",
				content: [
					{ type: "text", text: "What is in this 480 KiB image?" },
					{ type: "image", mimeType: "image/png", data: img480KiB },
				],
			},
		});
		expect(rSingle200k.status).toBe(202);
		await waitForStatus(uid, conv200k, "idle");

		const rDouble200k = await signedFetch(uid, conv200k, "POST", "/messages", {
			body: {
				requestId: "img-double-200k",
				content: [
					{ type: "text", text: "Now compare two 512 KiB images." },
					{ type: "image", mimeType: "image/png", data: img512KiB },
					{ type: "image", mimeType: "image/png", data: img512KiB },
				],
			},
		});
		expect(rDouble200k.status).toBe(202);
		const status200k = (await waitForStatus(uid, conv200k, "idle")) as {
			activeContextBytes: number;
			activeContextTokens: number;
			contextUsage: { tokens: number; contextWindow: number; percent: number };
		};
		// Active bytes measures REAL bytes including all 3 base64 images (~1.5 MiB)
		expect(status200k.activeContextBytes).toBeGreaterThan(1_500_000);
		// Active tokens charges 1600/image (3 images ≈ 4800 + tiny text < 6000), NOT 1.5MB/3 = 500k!
		expect(status200k.activeContextTokens).toBeGreaterThanOrEqual(3 * IMAGE_TOKEN_COST_ESTIMATE);
		expect(status200k.activeContextTokens).toBeLessThan(8_000);
		expect(status200k.contextUsage.tokens).toBe(status200k.activeContextTokens);
		expect(status200k.contextUsage.contextWindow).toBe(200_000);

		// Model switch from 200K -> 128K MUST SUCCEED because activeContextTokens (~5k) << 128K
		// (even though activeContextBytes / 3 would have been ~500K!)
		const switchResp = await signedFetch(uid, conv200k, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 2,
				provider: MODEL_128K.provider,
				model: MODEL_128K.id,
				modelMeta: MODEL_128K,
			},
		});
		expect(switchResp.status).toBe(200);

		// Genuinely excessive text prompt (~700 KiB ASCII -> ~239K tokens > 128K/200K available) MUST STILL return 413
		const hugeTextResp = await signedFetch(uid, conv200k, "POST", "/messages", {
			body: {
				requestId: "huge-text-413",
				content: "x".repeat(700 * KiB),
			},
		});
		expect(hugeTextResp.status).toBe(413);
		expect(((await hugeTextResp.json()) as { error?: string }).error).toBe("message_exceeds_context_window");

		// B. 128K model: accept single 512 KiB image AND two 512 KiB images directly
		const conv128k = "cc_r3_img_128k";
		await initConv(uid, conv128k, { modelMeta: MODEL_128K });

		const rDouble128k = await signedFetch(uid, conv128k, "POST", "/messages", {
			body: {
				requestId: "img-double-128k",
				content: [
					{ type: "text", text: "Two 512 KiB images on 128K model" },
					{ type: "image", mimeType: "image/png", data: img512KiB },
					{ type: "image", mimeType: "image/png", data: img512KiB },
				],
			},
		});
		expect(rDouble128k.status).toBe(202);
		const status128k = (await waitForStatus(uid, conv128k, "idle")) as {
			activeContextBytes: number;
			activeContextTokens: number;
		};
		expect(status128k.activeContextBytes).toBeGreaterThan(1 * MiB);
		expect(status128k.activeContextTokens).toBeGreaterThanOrEqual(2 * IMAGE_TOKEN_COST_ESTIMATE);
		expect(status128k.activeContextTokens).toBeLessThan(6_000);
	});

	// -------------------------------------------------------------------------
	// 2A. Opus P1-1: Multi-image 4 MiB admission guard + manual byte-aware compaction (RFC:706)
	it("rejects turn 8 of 8x512 KiB images at admission with 409 context_compaction_required before LLM, compacts image bytes via byte-aware keepRecentTokens, and allows turn 8 to succeed (Opus P1-1 manual)", async () => {
		const uid = "alice";
		const convId = "cc_r3_4mib_manual";
		let generationCalls = 0;
		let compactionCalls = 0;

		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			const isComp = isCompactionPrompt(ctx);
			if (isComp) compactionCalls++;
			else generationCalls++;
			queueMicrotask(() => {
				const text = isComp
					? "Summary of earlier multi-image turns: user shared 7 screenshots."
					: `Acknowledged image turn #${generationCalls}.`;
				const msg = makeAssistant(model, [{ type: "text", text }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		await initConv(uid, convId, { modelMeta: MODEL_1M });
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (instance) => {
			(instance as ConversationDO)._configureForTest({ proactiveCompactionEnabled: false });
		});

		const img512KiB = makeBase64Payload(512 * KiB);

		// Send 7 turns × 512 KiB base64 image (~3.60 MiB active context, ~11.5k tokens << 20k default keepRecentTokens)
		for (let turn = 1; turn <= 7; turn++) {
			const resp = await signedFetch(uid, convId, "POST", "/messages", {
				body: {
					requestId: `img-turn-${turn}`,
					content: [
						{ type: "text", text: `Turn ${turn}` },
						{ type: "image", mimeType: "image/png", data: img512KiB },
					],
				},
			});
			expect(resp.status).toBe(202);
			await waitForStatus(uid, convId, "idle");
		}
		expect(generationCalls).toBe(7);

		const before8 = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			activeContextBytes: number;
			activeContextTokens: number;
		};
		expect(before8.activeContextBytes).toBeGreaterThan(3_600_000);
		expect(before8.activeContextBytes).toBeLessThan(MAX_ACTIVE_CONTEXT_BYTES);
		expect(before8.activeContextTokens).toBeLessThan(20_000);

		// Turn 8 would push projected active context past 4 MiB -> rejected at ADMISSION (0 LLM calls!)
		const turn8Blocked = await signedFetch(uid, convId, "POST", "/messages", {
			body: {
				requestId: "img-turn-8-blocked",
				content: [
					{ type: "text", text: "Turn 8" },
					{ type: "image", mimeType: "image/png", data: img512KiB },
				],
			},
		});
		expect(turn8Blocked.status).toBe(409);
		expect(((await turn8Blocked.json()) as { error?: string }).error).toBe("context_compaction_required");
		expect(generationCalls).toBe(7);

		// Manual compaction MUST NOT be a no-op despite < 20k tokens: byte-aware keepRecentTokens drops older images!
		const compactResp = await signedFetch(uid, convId, "POST", "/commands", {
			body: { type: "compact" },
		});
		expect(compactResp.status).toBe(202);

		await waitUntil(
			async () => {
				const st = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
					activeContextBytes: number;
				};
				return compactionCalls >= 1 && st.activeContextBytes < 1 * MiB;
			},
			8_000,
			"manual byte-aware compaction reducing activeContextBytes < 1 MiB",
		);

		const afterCompact = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			activeContextBytes: number;
			activeContextTokens: number;
		};
		expect(afterCompact.activeContextBytes).toBeLessThan(1 * MiB);

		// Turn 8 now succeeds cleanly!
		const turn8Ok = await signedFetch(uid, convId, "POST", "/messages", {
			body: {
				requestId: "img-turn-8-ok",
				content: [
					{ type: "text", text: "Turn 8 after compaction" },
					{ type: "image", mimeType: "image/png", data: img512KiB },
				],
			},
		});
		expect(turn8Ok.status).toBe(202);
		await waitForStatus(uid, convId, "idle");
		expect(generationCalls).toBe(8);
	});

	// -------------------------------------------------------------------------
	// 2B. Opus P1-1: Proactive byte-aware compaction across 8 consecutive 512 KiB image turns
	it("proactively compacts image-heavy context across 8 consecutive 512 KiB image turns on a 1M model without bricking (Opus P1-1 proactive)", async () => {
		const uid = "alice";
		const convId = "cc_r3_4mib_proactive";
		let generationCalls = 0;
		let compactionCalls = 0;

		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			const isComp = isCompactionPrompt(ctx);
			if (isComp) compactionCalls++;
			else generationCalls++;
			queueMicrotask(() => {
				const text = isComp ? "Proactive summary of older image turns." : `Proactive reply #${generationCalls}.`;
				const msg = makeAssistant(model, [{ type: "text", text }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		await initConv(uid, convId, { modelMeta: MODEL_1M });
		const img512KiB = makeBase64Payload(512 * KiB);

		for (let turn = 1; turn <= 8; turn++) {
			const resp = await signedFetch(uid, convId, "POST", "/messages", {
				body: {
					requestId: `proactive-turn-${turn}`,
					content: [
						{ type: "text", text: `Proactive turn ${turn}` },
						{ type: "image", mimeType: "image/png", data: img512KiB },
					],
				},
			});
			expect(resp.status).toBe(202);
			await waitForStatus(uid, convId, "idle");
			// Wait for any background proactive compaction task launched during this turn to settle
			await waitUntil(
				async () => {
					const stRes = await signedFetch(uid, convId, "GET", "/status");
					const stJson = (await stRes.json()) as { status: string; activeContextBytes: number };
					return stJson.status === "idle" && stJson.activeContextBytes < 3 * MiB;
				},
				8_000,
				`turn ${turn} proactive compaction settle`,
			);
		}

		expect(generationCalls).toBe(8);
		expect(compactionCalls).toBeGreaterThanOrEqual(1);

		const finalStatus = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			activeContextBytes: number;
			status: string;
		};
		expect(finalStatus.status).toBe("idle");
		expect(finalStatus.activeContextBytes).toBeLessThan(3 * MiB);
	});

	// -------------------------------------------------------------------------
	// 3A. Astra P1-02: Async manual compaction reserves 1 inbox slot so concurrent submits never reach 9 items
	it("reserves 1 inbox slot while async manual compaction is in flight so 8 concurrent submits never exceed 8 inbox items (Astra P1-02 case 1)", async () => {
		const uid = "alice";
		const convId = "cc_r3_compact_reserve";

		let holdCompact: (() => void) | undefined;
		let compactStartedResolve!: () => void;
		const compactStarted = new Promise<void>((r) => {
			compactStartedResolve = r;
		});

		let holdGen: (() => void) | undefined;
		let genStartedResolve!: () => void;
		const genStarted = new Promise<void>((r) => {
			genStartedResolve = r;
		});

		let genCalls = 0;
		setTestProviderStreamFactory((model, ctx, opts) => {
			const s = createAssistantMessageEventStream();
			if (isCompactionPrompt(ctx)) {
				compactStartedResolve();
				holdCompact = () => {
					const msg = makeAssistant(model, [{ type: "text", text: "Reserved-slot compaction summary." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				};
				opts?.signal?.addEventListener("abort", () => {
					const msg = makeAssistant(model, [], "aborted");
					s.push({ type: "error", reason: "aborted", error: msg });
					s.end(msg);
				});
				return s;
			}
			genCalls++;
			if (genCalls === 3) {
				genStartedResolve();
				holdGen = () => {
					const msg = makeAssistant(model, [{ type: "text", text: "Held busy generation done." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				};
				opts?.signal?.addEventListener("abort", () => {
					const msg = makeAssistant(model, [], "aborted");
					s.push({ type: "error", reason: "aborted", error: msg });
					s.end(msg);
				});
				return s;
			}
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: `Seed reply ${genCalls}` }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		await initConv(uid, convId, { modelMeta: MODEL_1M });
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (instance) => {
			(instance as ConversationDO)._configureForTest({ proactiveCompactionEnabled: false });
		});

		// Seed 2 turns (~1.05 MiB) so manual compaction has a real cut
		const img512KiB = makeBase64Payload(512 * KiB);
		for (let i = 1; i <= 2; i++) {
			const r = await signedFetch(uid, convId, "POST", "/messages", {
				body: {
					requestId: `seed-${i}`,
					content: [
						{ type: "text", text: `Seed ${i}` },
						{ type: "image", mimeType: "image/png", data: img512KiB },
					],
				},
			});
			expect(r.status).toBe(202);
			await waitForStatus(uid, convId, "idle");
		}

		// Start async manual compaction (held on summarization LLM)
		const compResp = await signedFetch(uid, convId, "POST", "/commands", {
			body: { type: "compact" },
		});
		expect(compResp.status).toBe(202);
		await compactStarted;

		// Start a busy generation (`msg-busy`, genCalls === 3) while compaction is STILL in flight
		const busyStart = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "msg-busy", content: "Busy turn while compacting" },
		});
		expect(busyStart.status).toBe(202);
		await genStarted;

		// Submit 8 queued messages while compaction is in flight: ONLY 7 may be admitted; #8 MUST fail 429 inbox_full!
		for (let q = 1; q <= 7; q++) {
			const qr = await signedFetch(uid, convId, "POST", "/messages", {
				body: { requestId: `q-${q}`, content: `Queued item ${q}` },
			});
			expect(qr.status).toBe(202);
		}
		const q8 = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "q-8", content: "8th queued item must be rejected due to compaction reservation" },
		});
		expect(q8.status).toBe(429);
		expect(((await q8.json()) as { error?: string }).error).toBe("inbox_full");

		// Release compaction summary -> commits `pi.compaction` into `pi.inbox` while busy -> total MUST be 8 (NEVER 9!)
		holdCompact?.();
		await waitUntil(
			async () => {
				const st = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
					inboxCount: number;
				};
				return st.inboxCount === MAX_INBOX_ITEMS;
			},
			8_000,
			"compaction summary placed into 8th inbox slot",
		);

		const inboxAfterPlacement = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			inboxCount: number;
		};
		expect(inboxAfterPlacement.inboxCount).toBe(MAX_INBOX_ITEMS);

		// Release busy generation and verify everything drains cleanly to idle
		holdGen?.();
		await waitForStatus(uid, convId, "idle");
		const doneStatus = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			inboxCount: number;
		};
		expect(doneStatus.inboxCount).toBe(0);
	});

	// -------------------------------------------------------------------------
	// 3B. Astra P1-02: Manual compaction NEVER consumes preserved failed-run inbox or starts an unintended generation
	it("rejects manual compaction with 409 compaction_blocked_by_pending_input on failed-run preserved inbox AND aborts in-flight compaction on failed-run race without starting a generation (Astra P1-02 case 2)", async () => {
		const uid = "alice";
		const convId = "cc_r3_compact_failed_guard";

		let failGen: (() => void) | undefined;
		let genStartedResolve!: () => void;
		const genStarted = new Promise<void>((r) => {
			genStartedResolve = r;
		});
		let genCalls = 0;

		setTestProviderStreamFactory((model, ctx, opts) => {
			const s = createAssistantMessageEventStream();
			if (isCompactionPrompt(ctx)) {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "Should not drain preserved input." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
				return s;
			}
			genCalls++;
			if (genCalls === 2) {
				genStartedResolve();
				failGen = () => {
					const errMsg = makeAssistant(model, [], "error", "synthetic_upstream_failure");
					s.push({ type: "error", reason: "error", error: errMsg });
					s.end(errMsg);
				};
				opts?.signal?.addEventListener("abort", () => {
					const msg = makeAssistant(model, [], "aborted");
					s.push({ type: "error", reason: "aborted", error: msg });
					s.end(msg);
				});
				return s;
			}
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: `Seed ok ${genCalls}` }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		await initConv(uid, convId, { modelMeta: MODEL_1M });
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (instance) => {
			(instance as ConversationDO)._configureForTest({ proactiveCompactionEnabled: false });
		});

		// Seed 1 turn so history exists
		const r1 = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "fail-seed-1", content: "Initial seed turn" },
		});
		expect(r1.status).toBe(202);
		await waitForStatus(uid, convId, "idle");

		// Start run #2, queue 1 user message, then fail run #2 leaving preserved inbox item!
		const r2 = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "fail-run-2", content: "Run that will fail" },
		});
		expect(r2.status).toBe(202);
		await genStarted;

		const rQueued = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "preserved-user-input", content: "Must stay preserved until explicit continue" },
		});
		expect(rQueued.status).toBe(202);

		failGen?.();
		const errStatus = (await waitForStatus(uid, convId, "error")) as {
			status: string;
			inboxCount: number;
		};
		expect(errStatus.inboxCount).toBe(1);
		expect(genCalls).toBe(2);

		// Part 1: Manual compact MUST reject with 409 compaction_blocked_by_pending_input and start 0 generations!
		const compactRejected = await signedFetch(uid, convId, "POST", "/commands", {
			body: { type: "compact" },
		});
		expect(compactRejected.status).toBe(409);
		expect(((await compactRejected.json()) as { error?: string }).error).toBe("compaction_blocked_by_pending_input");
		await new Promise((r) => setTimeout(r, 100));
		const afterReject = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			status: string;
			inboxCount: number;
		};
		expect(afterReject.status).toBe("error");
		expect(afterReject.inboxCount).toBe(1);
		expect(genCalls).toBe(2);

		// Part 2: Async race — compaction ALREADY running before run fails with preserved inbox!
		const convRace = "cc_r3_compact_race_guard";
		let raceCompactStartedResolve!: () => void;
		const raceCompactStarted = new Promise<void>((r) => {
			raceCompactStartedResolve = r;
		});
		let releaseRaceCompact: (() => void) | undefined;
		let raceGenStartedResolve!: () => void;
		const raceGenStarted = new Promise<void>((r) => {
			raceGenStartedResolve = r;
		});
		let failRaceGen: (() => void) | undefined;
		let raceGenCalls = 0;

		setTestProviderStreamFactory((model, ctx, opts) => {
			const s = createAssistantMessageEventStream();
			if (isCompactionPrompt(ctx)) {
				raceCompactStartedResolve();
				releaseRaceCompact = () => {
					const msg = makeAssistant(model, [{ type: "text", text: "Late async compaction summary" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				};
				opts?.signal?.addEventListener("abort", () => {
					const msg = makeAssistant(model, [], "aborted");
					s.push({ type: "error", reason: "aborted", error: msg });
					s.end(msg);
				});
				return s;
			}
			raceGenCalls++;
			if (raceGenCalls === 3) {
				raceGenStartedResolve();
				failRaceGen = () => {
					const errMsg = makeAssistant(model, [], "error", "race_upstream_failure");
					s.push({ type: "error", reason: "error", error: errMsg });
					s.end(errMsg);
				};
				return s;
			}
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: `Race seed ${raceGenCalls}` }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		await initConv(uid, convRace, { modelMeta: MODEL_1M });
		const raceStub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convRace));
		await runInDurableObject(raceStub, async (instance) => {
			(instance as ConversationDO)._configureForTest({ proactiveCompactionEnabled: false });
		});

		const img512KiB = makeBase64Payload(512 * KiB);
		for (let i = 1; i <= 2; i++) {
			const rs = await signedFetch(uid, convRace, "POST", "/messages", {
				body: {
					requestId: `race-seed-${i}`,
					content: [
						{ type: "text", text: `Race seed ${i}` },
						{ type: "image", mimeType: "image/png", data: img512KiB },
					],
				},
			});
			expect(rs.status).toBe(202);
			await waitForStatus(uid, convRace, "idle");
		}

		// Start manual compaction, hold its LLM stream, start run #3, queue 1 user message, then fail run #3!
		expect((await signedFetch(uid, convRace, "POST", "/commands", { body: { type: "compact" } })).status).toBe(202);
		await raceCompactStarted;

		expect(
			(
				await signedFetch(uid, convRace, "POST", "/messages", {
					body: { requestId: "race-run-3", content: "Will fail while compaction in flight" },
				})
			).status,
		).toBe(202);
		await raceGenStarted;

		expect(
			(
				await signedFetch(uid, convRace, "POST", "/messages", {
					body: { requestId: "race-preserved", content: "Preserved during race" },
				})
			).status,
		).toBe(202);

		failRaceGen?.();
		await waitForStatus(uid, convRace, "error");
		// Release the in-flight compaction summary (if not already aborted) and confirm it NEVER drains preserved input!
		releaseRaceCompact?.();
		await new Promise((r) => setTimeout(r, 150));

		const raceAfter = (await (await signedFetch(uid, convRace, "GET", "/status")).json()) as {
			status: string;
			inboxCount: number;
		};
		expect(raceAfter.status).toBe("error");
		expect(raceAfter.inboxCount).toBe(1);
		expect(raceGenCalls).toBe(3);
	});

	// -------------------------------------------------------------------------
	// 4. Opus P1-3 & Astra P1-03: Remote MCP tool discovery (`cloud_mcp_list_tools`) + fail-closed config refresh
	it("exposes cloud_mcp_list_tools while keeping systemPrompt fixed, guides cloud_mcp_call with available IDs/tools, and fails closed with 0 external HTTP calls on config pause/error/revocation (Opus P1-3 + Astra P1-03)", async () => {
		const uid = "alice";
		const convId = "cc_r3_mcp_discovery";
		const servers: CloudRemoteMcpConfig[] = [
			{
				id: "github-mcp",
				name: "GitHub",
				url: "https://mcp.github.example.com/rpc",
				apiKey: "gh-token-secret",
				allowedTools: ["list_issues", "create_issue"],
			},
			{
				id: "linear-mcp",
				name: "Linear",
				url: "https://mcp.linear.example.com/rpc",
				allowedTools: ["search_tickets"],
			},
		];

		let externalMcpHttpCalls = 0;
		const mcpMockFetch: typeof fetch = async (input, init) => {
			externalMcpHttpCalls++;
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const bodyText = typeof init?.body === "string" ? init.body : "";
			const parsed = bodyText ? (JSON.parse(bodyText) as { id?: number; method?: string; params?: Record<string, unknown> }) : {};
			if (parsed.method === "initialize") {
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: parsed.id,
						result: { protocolVersion: "2025-03-26", serverInfo: { name: "mock-mcp" } },
					}),
					{ status: 200, headers: { "content-type": "application/json", "mcp-session-id": "sess-1" } },
				);
			}
			if (parsed.method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			if (parsed.method === "tools/list") {
				if (url.includes("github.example.com")) {
					return new Response(
						JSON.stringify({
							jsonrpc: "2.0",
							id: parsed.id,
							result: {
								tools: [
									{
										name: "list_issues",
										description: "List repository issues",
										inputSchema: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] },
									},
									{
										name: "create_issue",
										description: "Create an issue",
										inputSchema: { type: "object", properties: { title: { type: "string" } } },
									},
									{
										name: "delete_repo",
										description: "Dangerous unallowlisted tool",
										inputSchema: { type: "object" },
									},
								],
							},
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: parsed.id,
						result: {
							tools: [
								{
									name: "search_tickets",
									description: "Search Linear tickets",
									inputSchema: { type: "object", properties: { q: { type: "string" } } },
								},
							],
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (parsed.method === "tools/call") {
				const name = String(parsed.params?.name ?? "");
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: parsed.id,
						result: {
							content: [{ type: "text", text: `executed:${name}:${JSON.stringify(parsed.params?.arguments ?? {})}` }],
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response("not found", { status: 404 });
		};

		let step = 0;
		const seenToolResults: Array<{ toolName: string; isError: boolean; text: string }> = [];
		let capturedSystemPrompt = "";
		let capturedSectionKeys: string[] = [];
		let capturedToolNames: string[] = [];
		let capturedCallToolDesc = "";

		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			step++;
			if (step === 1) {
				const sysMsgs = ctx.messages.filter((m): m is SystemMessage => m.role === "system");
				capturedSystemPrompt = sysMsgs
					.map((m) =>
						[typeof m.content === "string" ? m.content : m.content.map((b) => b.text).join("\n"), JSON.stringify(m.sections ?? {})].join(
							"\n",
						),
					)
					.join("\n");
				capturedSectionKeys = sysMsgs.flatMap((m) => Object.keys(m.sections ?? {}));
				const addedTools = sysMsgs.flatMap((m) => m.toolsAdded ?? []);
				capturedToolNames = addedTools.map((t) => t.name);
				capturedCallToolDesc = addedTools.find((t) => t.name === "cloud_mcp_call")?.description ?? "";
			}
			// Capture the latest tool result(s) fed back to the model
			for (const m of ctx.messages) {
				if (m.role === "toolResult") {
					const text = m.content.map((b) => (b.type === "text" ? b.text : "")).join("");
					if (!seenToolResults.some((r) => r.text === text && r.toolName === m.toolName)) {
						seenToolResults.push({ toolName: m.toolName, isError: m.isError, text });
					}
				}
			}

			queueMicrotask(() => {
				let msg: AssistantMessage;
				if (step === 1) {
					msg = makeAssistant(model, [{ type: "toolCall", id: "tc-list-all", name: "cloud_mcp_list_tools", arguments: {} }], "toolUse");
				} else if (step === 2) {
					msg = makeAssistant(
						model,
						[
							{
								type: "toolCall",
								id: "tc-bad-srv",
								name: "cloud_mcp_call",
								arguments: { serverId: "nonexistent-srv", toolName: "list_issues", arguments: {} },
							},
						],
						"toolUse",
					);
				} else if (step === 3) {
					msg = makeAssistant(
						model,
						[
							{
								type: "toolCall",
								id: "tc-bad-tool",
								name: "cloud_mcp_call",
								arguments: { serverId: "github-mcp", toolName: "delete_repo", arguments: {} },
							},
						],
						"toolUse",
					);
				} else if (step === 4) {
					msg = makeAssistant(
						model,
						[
							{
								type: "toolCall",
								id: "tc-good-call",
								name: "cloud_mcp_call",
								arguments: { serverId: "github-mcp", toolName: "list_issues", arguments: { repo: "pika" } },
							},
						],
						"toolUse",
					);
				} else {
					msg = makeAssistant(model, [{ type: "text", text: "Discovery and call complete." }]);
				}
				s.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		await initConv(uid, convId, {
			tools: { memory: false, web: false, mcp: true, browser: false },
			dataAccessMode: "external_tools",
			remoteMcpServers: servers,
		});
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (instance) => {
			(instance as ConversationDO)._configureForTest({ baseFetch: mcpMockFetch });
		});

		const r1 = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "mcp-discover-1", content: "List MCP tools and query GitHub issues" },
		});
		expect(r1.status).toBe(202);
		await waitForStatus(uid, convId, "idle");

		// System prompt remains fixed (no dynamic MCP server IDs injected -> prefix cache preserved!)
		expect(capturedSectionKeys).toEqual(["pika_cloud", "live_links"]);
		expect(capturedSystemPrompt).not.toContain("github-mcp");
		expect(capturedSystemPrompt).not.toContain("linear-mcp");
		expect(capturedToolNames).toContain("cloud_mcp_list_tools");
		expect(capturedToolNames).toContain("cloud_mcp_call");
		expect(capturedCallToolDesc).toContain("cloud_mcp_list_tools");

		// Discovery result framed and allowlist-filtered (delete_repo excluded!)
		const listRes = seenToolResults.find((r) => r.toolName === "cloud_mcp_list_tools");
		expect(listRes?.isError).toBe(false);
		expect(listRes?.text).toContain('<untrusted_external_tool_output source="mcp:list_tools">');
		expect(listRes?.text).toContain("github-mcp");
		expect(listRes?.text).toContain("list_issues");
		expect(listRes?.text).toContain("linear-mcp");
		expect(listRes?.text).toContain("search_tickets");
		expect(listRes?.text).not.toContain("delete_repo");

		// Invalid serverId error lists available serverIds
		const badSrvRes = seenToolResults.find((r) => r.toolName === "cloud_mcp_call" && r.text.includes("nonexistent-srv"));
		expect(badSrvRes?.isError).toBe(true);
		expect(badSrvRes?.text).toContain("github-mcp");
		expect(badSrvRes?.text).toContain("linear-mcp");

		// Disallowed toolName error includes allowlist hint
		const badToolRes = seenToolResults.find((r) => r.toolName === "cloud_mcp_call" && r.text.includes("delete_repo"));
		expect(badToolRes?.isError).toBe(true);
		expect(badToolRes?.text).toContain("not in the allowlist");
		expect(badToolRes?.text).toContain("list_issues");

		// Valid tool call succeeded
		const goodCallRes = seenToolResults.find((r) => r.toolName === "cloud_mcp_call" && r.text.includes("executed:list_issues"));
		expect(goodCallRes?.isError).toBe(false);
		expect(externalMcpHttpCalls).toBeGreaterThan(0);

		// --- Astra P1-03: Fail-closed on EVERY control-plane config refresh failure / pause / revocation ---
		await runInDurableObject(stub, async (instance) => {
			(instance as ConversationDO)._configureForTest({ configCacheTtlMs: 0 });
		});

		const baseValidCfg = {
			conversationId: convId,
			lifecycleState: "active",
			initNonce: "nonce-r3-1",
			configRevision: 1,
			archiveEpoch: 1,
			sessionId: `sess-${convId}`,
			dataAccessMode: "external_tools",
			provider: MODEL_200K.provider,
			model: MODEL_200K.id,
			thinking: "off",
			serviceTier: "standard",
			tools: { memory: false, web: false, mcp: true, browser: false },
			modelMeta: MODEL_200K,
			magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-secret-r3" },
			remoteMcpServers: servers,
		};

		const failClosedScenarios: Array<{
			name: string;
			toolCallName: "cloud_mcp_list_tools" | "cloud_mcp_call";
			toolArgs: JsonObject;
			configResponse: Record<string, unknown>;
			expectedErrorSubstring: string;
		}> = [
			{
				name: "503 control plane outage",
				toolCallName: "cloud_mcp_call",
				toolArgs: { serverId: "github-mcp", toolName: "list_issues", arguments: {} },
				configResponse: { status: 503, body: { error: "service_unavailable" } },
				expectedErrorSubstring: "mcp_config_unavailable",
			},
			{
				name: "paused control plane config",
				toolCallName: "cloud_mcp_list_tools",
				toolArgs: {},
				configResponse: { status: 200, body: { ...baseValidCfg, paused: true } },
				expectedErrorSubstring: "mcp_config_unavailable",
			},
			{
				name: "mcp disabled in config",
				toolCallName: "cloud_mcp_call",
				toolArgs: { serverId: "github-mcp", toolName: "list_issues", arguments: {} },
				configResponse: {
					status: 200,
					body: { ...baseValidCfg, tools: { memory: false, web: false, mcp: false, browser: false } },
				},
				expectedErrorSubstring: "mcp_config_unavailable",
			},
			{
				name: "server revoked from remoteMcpServers",
				toolCallName: "cloud_mcp_call",
				toolArgs: { serverId: "github-mcp", toolName: "list_issues", arguments: {} },
				configResponse: { status: 200, body: { ...baseValidCfg, remoteMcpServers: [] } },
				expectedErrorSubstring: "not in the owner allowlist",
			},
		];

		for (let i = 0; i < failClosedScenarios.length; i++) {
			const sc = failClosedScenarios[i]!;
			externalMcpHttpCalls = 0;
			let callStep = 0;
			let capturedToolResult: { isError: boolean; text: string } | null = null;

			setTestProviderStreamFactory((model, ctx) => {
				const s = createAssistantMessageEventStream();
				callStep++;
				if (callStep === 2) {
					const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult");
					if (lastTool && lastTool.role === "toolResult") {
						capturedToolResult = {
							isError: lastTool.isError,
							text: lastTool.content.map((b) => (b.type === "text" ? b.text : "")).join(""),
						};
					}
				}
				queueMicrotask(() => {
					const msg =
						callStep === 1
							? makeAssistant(model, [{ type: "toolCall", id: `tc-fc-${i}`, name: sc.toolCallName, arguments: sc.toolArgs }], "toolUse")
							: makeAssistant(model, [{ type: "text", text: `Handled ${sc.name}` }]);
					s.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
					s.end(msg);
				});
				return s;
			});

			// First /config fetch is for LLM credentials (needs 200 active); SECOND /config fetch is inside the MCP tool!
			await configureMockEdge({
				configResponses: [{ status: 200, body: baseValidCfg }, sc.configResponse],
				configResponse: { status: 200, body: baseValidCfg },
			});

			const msgResp = await signedFetch(uid, convId, "POST", "/messages", {
				body: { requestId: `mcp-fc-${i}`, content: `Run fail-closed scenario: ${sc.name}` },
			});
			expect(msgResp.status).toBe(202);
			await waitForStatus(uid, convId, "idle");

			expect(capturedToolResult).not.toBeNull();
			expect(capturedToolResult!.isError).toBe(true);
			expect(capturedToolResult!.text).toContain(sc.expectedErrorSubstring);
			// STRICT INVARIANT: ZERO external MCP HTTP calls when config refresh fails/pauses/revokes!
			expect(externalMcpHttpCalls).toBe(0);
		}
	});

	// -------------------------------------------------------------------------
	// 5. Opus P2-16: `/seal` failure rolls back `PikaAdmissionDoc.sealed` cleanly
	it("resets PikaAdmissionDoc.sealed when /seal rejects before commit AND reconciles stale adm.sealed on reopen (Opus P2-16)", async () => {
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "Hello before seal" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		const uid = "alice";
		const convId = "cc_r3_seal_rollback";
		await initConv(uid, convId);

		const r1 = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "pre-seal-1", content: "Normal turn" },
		});
		expect(r1.status).toBe(202);
		await waitForStatus(uid, convId, "idle");

		// Inject an orphan submission into PikaAdmissionDoc so `/seal` fails at step 3 (`409 seal_reconciliation_failed`)
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (instance) => {
			const doInst = instance as unknown as {
				ctx: DurableObjectState;
			};
			// Read & patch PikaAdmissionDoc via live harness by injecting a fake FIFO entry
			const db = new DurableObjectSqliteDatabase(
				doInst.ctx.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
			const docRow = await db.get<{ id: number }>(
				`SELECT id FROM pi_documents WHERE kind IN ('pika.admission', '"pika.admission"') AND retired_at IS NULL LIMIT 1`,
			);
			expect(docRow).toBeDefined();
		});

		// Simpler & realistic: corrupt pi_document_revisions for pi.inbox with a bogus future delta so
		// `rescueReadInbox` inside `/seal` rejects with `409 export_incomplete` AFTER `adm.sealed = true` was set!
		await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0]);
			const inboxDoc = await db.get<{ id: number }>(
				`SELECT id FROM pi_documents WHERE kind IN ('pi.inbox', '"pi.inbox"') AND retired_at IS NULL LIMIT 1`,
			);
			expect(inboxDoc).toBeDefined();
			await db.run(
				`INSERT INTO pi_document_revisions (document_id, seq, kind, version, content) VALUES (?, 999999, 'delta', 1, ?)`,
				inboxDoc!.id,
				JSON.stringify([["invalid_chord_op"]]),
			);
		});

		const failedSeal = await signedFetch(uid, convId, "POST", "/__internal/seal", {
			body: { reason: "test_rollback" },
		});
		expect(failedSeal.status).toBe(409);
		expect(((await failedSeal.json()) as { error?: string }).error).toBe("export_incomplete");

		// Clean up the injected corrupt delta and verify conversation is NOT stuck sealed!
		await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0]);
			await db.run(`DELETE FROM pi_document_revisions WHERE seq = 999999`);
			const meta = await db.get<{ sealed: number }>(`SELECT sealed FROM host_meta WHERE singleton = 1`);
			expect(meta?.sealed).toBe(0);
		});

		const afterFailedSealMsg = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "post-failed-seal-ok", content: "Must NOT be stuck 409 conversation_sealed!" },
		});
		expect(afterFailedSealMsg.status).toBe(202);
		await waitForStatus(uid, convId, "idle");

		// Part 2: Crash-safe reconciliation on reopen — simulate a crash right after setting
		// `PikaAdmissionDoc.sealed = true` (before committing `host_meta.sealed = 1`), reopen DO,
		// and verify `#openInternal` heals `PikaAdmissionDoc.sealed = false` cleanly!
		await runInDurableObject(stub, async (instance, state) => {
			const db = new DurableObjectSqliteDatabase(state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0]);
			const admDoc = await db.get<{ id: number }>(
				`SELECT id FROM pi_documents WHERE kind IN ('pika.admission', '"pika.admission"') AND retired_at IS NULL LIMIT 1`,
			);
			expect(admDoc).toBeDefined();
			const lastRev = await db.get<{ seq: number }>(`SELECT MAX(seq) AS seq FROM pi_document_revisions WHERE document_id = ?`, admDoc!.id);
			await db.run(
				`INSERT INTO pi_document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, 'delta', 1, ?)`,
				admDoc!.id,
				(lastRev?.seq ?? 0) + 1,
				JSON.stringify([["s", ["sealed"], true]]),
			);
			(instance as ConversationDO)._configureForTest({ resetOpenHandlesForTest: true });
		});

		const afterCrashReopenMsg = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "post-crash-reopen-ok", content: "Crash-recovered adm.sealed must allow new messages!" },
		});
		expect(afterCrashReopenMsg.status).toBe(202);
		await waitForStatus(uid, convId, "idle");
	});

	// -------------------------------------------------------------------------
	// 6. Astra P2-03: Paginated `rescueReadInbox` delta reader + `/seal` isolateSemaphore guard
	it("paginates rescueReadInbox delta reading by seq + byte budget and guards /seal with isolateSemaphore (Astra P2-03)", async () => {
		const uid = "alice";
		const convId = "cc_r3_rescue_sem";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		// Part 1: Populate 1 base + 120 deltas on `pi.inbox` and verify `rescueReadInbox` paginates with strict row bounds
		const paginationCheck = await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0]);
			const docRow = await db.get<{ id: number }>(
				`SELECT id FROM pi_documents WHERE kind IN ('pi.inbox', '"pi.inbox"') AND retired_at IS NULL LIMIT 1`,
			);
			expect(docRow).toBeDefined();
			const docId = docRow!.id;
			await db.run(`DELETE FROM pi_document_revisions WHERE document_id = ?`, docId);
			await db.run(
				`INSERT INTO pi_document_revisions (document_id, seq, kind, version, content) VALUES (?, 1, 'base', 1, ?)`,
				docId,
				JSON.stringify({ items: [] }),
			);
			// Apply 120 authentic Chord delta ops adding and replacing an item so final state has 3 well-formed items
			for (let seq = 2; seq <= 121; seq++) {
				const op =
					seq === 2
						? [["p", ["items"], 0, 0, [{ id: 1, mode: "followUp", content: "v1" }]]]
						: seq === 120
							? [["p", ["items"], 1, 0, [{ id: 2, mode: "followUp", content: "second" }]]]
							: seq === 121
								? [["p", ["items"], 2, 0, [{ id: 3, mode: "steer", content: "third" }]]]
								: [["s", ["items", 0, "content"], `rev-${seq}-${"z".repeat(80)}`]];
				await db.run(
					`INSERT INTO pi_document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, 'delta', 1, ?)`,
					docId,
					seq,
					JSON.stringify(op),
				);
			}

			let deltaPageQueries = 0;
			let maxRowsInSingleQuery = 0;
			const spyDb: Pick<SqliteDatabase, "get" | "all"> = {
				get: <T extends object>(sql: string, ...params: SqliteValue[]) => db.get<T>(sql, ...params),
				all: async <T extends object>(sql: string, ...params: SqliteValue[]) => {
					const rows = await db.all<T>(sql, ...params);
					if (sql.includes("pi_document_revisions")) {
						deltaPageQueries++;
						if (rows.length > maxRowsInSingleQuery) maxRowsInSingleQuery = rows.length;
					}
					return rows;
				},
			};

			const rescued = await rescueReadInbox(spyDb, Number(ROOT_CONVERSATION_ID), {
				maxRowsPerPage: 16,
				pageBudgetBytes: 2048,
			});
			// Restore clean base revision for Part 2 seal test
			await db.run(`DELETE FROM pi_document_revisions WHERE document_id = ?`, docId);
			await db.run(
				`INSERT INTO pi_document_revisions (document_id, seq, kind, version, content) VALUES (?, 1, 'base', 1, ?)`,
				docId,
				JSON.stringify({ items: [] }),
			);
			return { rescued, deltaPageQueries, maxRowsInSingleQuery };
		});

		expect(paginationCheck.rescued.incomplete).toBe(false);
		expect(paginationCheck.rescued.items).toHaveLength(3);
		expect(paginationCheck.rescued.items[0]).toMatchObject({ id: 1, content: `rev-119-${"z".repeat(80)}` });
		expect(paginationCheck.rescued.items[1]).toMatchObject({ id: 2, content: "second" });
		expect(paginationCheck.rescued.items[2]).toMatchObject({ id: 3, content: "third" });
		expect(paginationCheck.maxRowsInSingleQuery).toBeLessThanOrEqual(16);
		expect(paginationCheck.deltaPageQueries).toBeGreaterThanOrEqual(16);

		// Part 2: Exhaust `isolateSemaphore` read permits -> `/seal` MUST return 503 isolate_busy
		const releases: Array<() => void> = [];
		for (;;) {
			const rel = isolateSemaphore.tryAcquireRead();
			if (!rel) break;
			releases.push(rel);
		}
		expect(releases.length).toBeGreaterThan(0);
		try {
			const busySeal = await signedFetch(uid, convId, "POST", "/__internal/seal", {
				body: { reason: "semaphore_test" },
			});
			expect(busySeal.status).toBe(503);
			expect(((await busySeal.json()) as { error?: string }).error).toBe("isolate_busy");
			expect(busySeal.headers.get("retry-after")).toBe("1");
		} finally {
			for (const rel of releases) rel();
		}

		// Once permits are released, `/seal` succeeds cleanly!
		const okSeal = await signedFetch(uid, convId, "POST", "/__internal/seal", {
			body: { reason: "semaphore_released" },
		});
		expect(okSeal.status).toBe(200);
	});

	// -------------------------------------------------------------------------
	// 7. Astra P2-05: Outbox contiguous offset chain validation + verified seq range deletion
	it("detects corrupted duplicate outbox offsets [0, 0, 16] before sending/deleting even with maxLines=1 and preserves all rows (Astra P2-05)", async () => {
		const uid = "alice";
		const convId = "cc_r3_outbox_contig";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		for (const maxLines of [64, 1]) {
			const result = await runInDurableObject(stub, async (_i, state) => {
				const db = new DurableObjectSqliteDatabase(
					state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
				);
				await db.run(`DELETE FROM host_archive_outbox`);
				await db.run(
					`UPDATE host_meta SET archive_state = 'ok', sealed = 0, current_max_batch_lines = ?, next_archive_retry_at = NULL WHERE singleton = 1`,
					maxLines,
				);
				await db.run(`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = 24 WHERE singleton = 1`);
				// Inject corrupted duplicate offsets [0, 0, 16] with wire_bytes = 8 each
				await db.run(
					`INSERT INTO host_archive_outbox (outbox_seq, byte_offset, wire_bytes, line_utf8)
					 VALUES (1, 0, 8, '{"a":1}'),
					        (2, 0, 8, '{"a":2}'),
					        (3, 16, 8, '{"a":3}')`,
				);

				let edgeCalls = 0;
				const mockEnv = {
					...typedEnv,
					PIKA_EDGE: {
						fetch: async () => {
							edgeCalls++;
							return new Response(JSON.stringify({ streams: { [`session:sess-${convId}`]: { length: 8 } } }), {
								status: 200,
								headers: { "content-type": "application/json" },
							});
						},
					},
				} as unknown as Env;

				await flushArchiveOutbox({
					db,
					env: mockEnv,
					now: () => Date.now(),
					budget: new ServiceBindingBudget(),
					isPurged: () => false,
					fetchConfig: async () => ({ status: 200, body: null }),
					onConfigConverge: async () => {},
					onPurgeConfirmed: async () => {},
				});

				const meta = await db.get<{ archive_state: string; last_error: string | null }>(
					`SELECT archive_state, last_error FROM host_meta WHERE singleton = 1`,
				);
				const remaining = await db.all<{ outbox_seq: number }>(`SELECT outbox_seq FROM host_archive_outbox ORDER BY outbox_seq ASC`);
				return { edgeCalls, meta, remaining };
			});

			expect(result.edgeCalls).toBe(0);
			expect(result.meta?.archive_state).toBe("desynced");
			expect(result.meta?.last_error).toContain("outbox_offset_mismatch");
			// ALL 3 rows MUST remain intact (0 extra rows deleted!)
			expect(result.remaining.map((r) => r.outbox_seq)).toEqual([1, 2, 3]);
		}
	});

	// -------------------------------------------------------------------------
	// 8. Astra P2-06: Reserved `lang-sync:` & `pika-internal:` requestId prefixes + legacy collision compat
	it("rejects client requestIds using reserved lang-sync:/pika-internal: prefixes and handles legacy persisted lang-sync:<rev> collisions cleanly (Astra P2-06)", async () => {
		expect(validateRequestId("lang-sync:2").ok).toBe(false);
		expect(validateRequestId("pika-internal:lang-sync:2").ok).toBe(false);
		expect(validateRequestId("resume:1").ok).toBe(false);
		expect(validateRequestId("compaction:1").ok).toBe(false);

		const uid = "alice";
		const convId = "cc_r3_lang_prefix";
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "Hello in English." }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		await initConv(uid, convId, { language: "English" });

		// Complete turn 1 so pinned_language is locked and subsequent language switches emit mid-session `pika.language`
		const seedTurn = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "lang-seed-1", content: "Hello" },
		});
		expect(seedTurn.status).toBe(202);
		await waitForStatus(uid, convId, "idle");

		// Client attempts with reserved prefixes rejected 400 invalid_request_id
		for (const badId of ["lang-sync:2", "pika-internal:lang-sync:2"]) {
			const r = await signedFetch(uid, convId, "POST", "/messages", {
				body: { requestId: badId, content: "Spoofed internal requestId" },
			});
			expect(r.status).toBe(400);
			expect(((await r.json()) as { error?: string }).error).toBe("invalid_request_id");
		}

		// Simulate a pre-fix persisted legacy client `input` submission with `request_id = "lang-sync:2"`
		// AND a pre-fix persisted internal `write` submission with `request_id = "lang-sync:3"`!
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0]);
			await db.run(
				`INSERT INTO pi_submissions (id, conversation_id, request_id, status, record)
				 VALUES (90001, ?, 'lang-sync:2', 'done', ?),
				        (90002, ?, 'lang-sync:3', 'done', ?)`,
				Number(ROOT_CONVERSATION_ID),
				JSON.stringify({
					id: 90001,
					conversationId: Number(ROOT_CONVERSATION_ID),
					requestId: "lang-sync:2",
					type: "input",
					status: "done",
				}),
				Number(ROOT_CONVERSATION_ID),
				JSON.stringify({
					id: 90002,
					conversationId: Number(ROOT_CONVERSATION_ID),
					requestId: "lang-sync:3",
					type: "write",
					status: "done",
				}),
			);
		});

		// Config sync rev 2 (language -> French) MUST succeed (using `pika-internal:lang-sync:2`, NOT crashing on legacy `input`!)
		const sync2 = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: { configRevision: 2, language: "French" },
		});
		expect(sync2.status).toBe(200);

		const entriesAfter2 = await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0]);
			return db.all<{ kind: string }>(
				`SELECT json_extract(record, '$.kind') AS kind FROM pi_entries WHERE json_extract(record, '$.kind') = 'pika.language'`,
			);
		});
		expect(entriesAfter2.length).toBe(1);

		// Config sync rev 3 (language -> Spanish) sees existing legacy `write` submission `lang-sync:3` -> idempotent (no duplicate!)
		const sync3 = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: { configRevision: 3, language: "Spanish" },
		});
		expect(sync3.status).toBe(200);

		const entriesAfter3 = await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0]);
			return db.all<{ kind: string }>(
				`SELECT json_extract(record, '$.kind') AS kind FROM pi_entries WHERE json_extract(record, '$.kind') = 'pika.language'`,
			);
		});
		expect(entriesAfter3.length).toBe(1);
	});

	// -------------------------------------------------------------------------
	// 9. Astra P2-07: Idempotency replay checked BEFORE dynamic context-window / 4 MiB / storage-quota checks
	it("returns 202 deduplicated idempotency replay even after contextWindow shrinks or storage quota is exceeded, while rejecting conflicting body with 409 (Astra P2-07)", async () => {
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "Admitted once." }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		const uid = "alice";
		const convId = "cc_r3_idem_order";
		await initConv(uid, convId, { modelMeta: MODEL_200K });

		const bodyPayload = {
			requestId: "idem-replay-order-1",
			content: "A".repeat(120 * KiB), // ~41K tokens (fits 200K, exceeds 16K!)
		};

		const first = await signedFetch(uid, convId, "POST", "/messages", { body: bodyPayload });
		expect(first.status).toBe(202);
		const firstJson = (await first.json()) as { submissionId: string; deduplicated: boolean };
		expect(firstJson.deduplicated).toBe(false);
		await waitForStatus(uid, convId, "idle");

		// Now shrink model contextWindow to 16K AND drop maxDbBytes to 1 byte!
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (instance, state) => {
			(instance as ConversationDO)._configureForTest({ maxDbBytes: 1 });
			const db = new DurableObjectSqliteDatabase(state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0]);
			const tinyModel: CloudModelDescriptor = {
				...MODEL_200K,
				contextWindow: 16_000,
				maxTokens: 2_048,
			};
			await db.run(`UPDATE host_meta SET model_meta_json = ? WHERE singleton = 1`, JSON.stringify(tinyModel));
		});

		// Exact replay MUST return 202 deduplicated with the SAME submissionId (NOT 507 or 413!)
		const replay = await signedFetch(uid, convId, "POST", "/messages", { body: bodyPayload });
		expect(replay.status).toBe(202);
		const replayJson = (await replay.json()) as { submissionId: string; deduplicated: boolean };
		expect(replayJson.deduplicated).toBe(true);
		expect(replayJson.submissionId).toBe(firstJson.submissionId);

		// Conflicting body with same requestId MUST return 409 idempotency_key_conflict (NOT 507 or 413!)
		const conflict = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "idem-replay-order-1", content: "Different body" },
		});
		expect(conflict.status).toBe(409);
		expect(((await conflict.json()) as { error?: string }).error).toBe("idempotency_key_conflict");

		// Brand-new requestId IS rejected by storage quota (507)
		const freshBlocked = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "idem-fresh-blocked", content: "Brand new message" },
		});
		expect(freshBlocked.status).toBe(507);
		expect(((await freshBlocked.json()) as { error?: string }).error).toBe("storage_quota_exceeded");
	});

	it("reports storageBytes and storageLimitBytes on GET /status, GET /messages, and the 507 storage_quota_exceeded body", async () => {
		const uid = "alice";
		const convId = "cc_r3_storage_capacity";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const setLimit = (maxDbBytes: number | null) =>
			runInDurableObject(stub, async (instance) => (instance as ConversationDO)._configureForTest({ maxDbBytes }));
		type Capacity = { error?: string; storageBytes: number; storageLimitBytes: number };
		const read = async (path: string, query?: string) =>
			(await (await signedFetch(uid, convId, "GET", path, query ? { query } : undefined)).json()) as Capacity;

		for (const capacity of [await read("/status"), await read("/messages"), await read("/messages", "afterEntry=0")]) {
			expect(capacity.storageLimitBytes).toBe(768 * MiB);
			expect(capacity.storageBytes).toBeGreaterThan(0);
			expect(capacity.storageBytes).toBeLessThan(768 * MiB);
		}

		await setLimit(1);
		const blocked = await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "storage-full-1", content: "One more" } });
		expect(blocked.status).toBe(507);
		const body = (await blocked.json()) as Capacity;
		expect(body).toMatchObject({ error: "storage_quota_exceeded", storageLimitBytes: 1 });
		expect(body.storageBytes).toBeGreaterThan(1);
		// A full conversation still opens, and says so.
		expect(await read("/messages")).toMatchObject({ storageLimitBytes: 1 });
	});

	// -------------------------------------------------------------------------
	// 10. Opus P2-20: Dead `repair_pending` column removed cleanly from fresh schema
	it("omits dead repair_pending column from host_meta schema (Opus P2-20)", async () => {
		const uid = "alice";
		const convId = "cc_r3_no_repair_pending";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		const cols = await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0]);
			return db.all<{ name: string }>(`PRAGMA table_info(host_meta)`);
		});
		expect(cols.some((c) => c.name === "repair_pending")).toBe(false);
	});

	// -------------------------------------------------------------------------
	// 11. Verifier-4 Seam 2: GET /status reports `sealInProgress: true` while POST /seal is mid-flight
	it("reports sealInProgress: true on concurrent GET /status while /seal is draining tasks so maintenance cannot roll back seal_pending prematurely", async () => {
		const uid = "alice";
		const convId = "cc_r3_seal_in_progress";
		let genStartedResolve!: () => void;
		const genStarted = new Promise<void>((resolve) => {
			genStartedResolve = resolve;
		});
		let finishAbortedStream: (() => void) | undefined;

		setTestProviderStreamFactory((model, _ctx, opts) => {
			const s = createAssistantMessageEventStream();
			genStartedResolve();
			opts?.signal?.addEventListener("abort", () => {
				// Defer settling the aborted stream so concurrent GET /status observes in-flight seal!
				finishAbortedStream = () => {
					const msg = makeAssistant(model, [], "aborted");
					s.push({ type: "error", reason: "aborted", error: msg });
					s.end(msg);
				};
			});
			return s;
		});

		await initConv(uid, convId);
		const sendRes = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "seal-in-flight-1", content: "Start a long run before seal" },
		});
		expect(sendRes.status).toBe(202);
		await genStarted;

		// Before seal starts: sealed=false, sealInProgress=false
		const preStatus = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			sealed: boolean;
			sealInProgress: boolean;
		};
		expect(preStatus.sealed).toBe(false);
		expect(preStatus.sealInProgress).toBe(false);

		// Start POST /seal concurrently while the run waits to settle
		const sealPromise = signedFetch(uid, convId, "POST", "/__internal/seal");
		let sawInProgress = false;
		for (let i = 0; i < 60; i++) {
			const midStatus = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
				sealed: boolean;
				sealInProgress: boolean;
			};
			if (midStatus.sealInProgress === true && midStatus.sealed === false) {
				sawInProgress = true;
				break;
			}
			await new Promise((r) => setTimeout(r, 15));
		}
		expect(sawInProgress).toBe(true);

		// Wait until abort listener fired, then settle the aborted stream so /seal commits cleanly
		for (let i = 0; i < 60 && !finishAbortedStream; i++) {
			await new Promise((r) => setTimeout(r, 15));
		}
		expect(finishAbortedStream).toBeDefined();
		finishAbortedStream?.();

		const sealRes = await sealPromise;
		expect(sealRes.status).toBe(200);

		const postStatus = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			sealed: boolean;
			sealInProgress: boolean;
		};
		expect(postStatus.sealed).toBe(true);
		expect(postStatus.sealInProgress).toBe(false);
	});
});
