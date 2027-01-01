import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { EntryId } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveDoName, signCloudConvHeaders } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import workerEntry from "../src/index.ts";
import { ServiceBindingBudget } from "../src/limits.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import { normalizeEntryForWire } from "../src/rescue.ts";
import { createCloudMemoryReadTool, createCloudMemorySaveTool } from "../src/tools.ts";
import type { CloudModelDescriptor, Env } from "../src/types.ts";

const typedEnv = env as unknown as Env;

const DEFAULT_MODEL_META: CloudModelDescriptor = {
	id: "gpt-contract",
	name: "GPT Contract",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 4096,
};

function makeAssistant(
	model: Model<Api>,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 25,
			output: 15,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 40,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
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
	expected: string,
	timeoutMs = 4_000,
): Promise<Record<string, unknown>> {
	const start = Date.now();
	for (;;) {
		const res = await signedFetch(uid, convId, "GET", "/status");
		const json = (await res.json()) as Record<string, unknown>;
		if (json.status === expected) return json;
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timed out waiting for status=${expected}, got ${JSON.stringify(json)}`);
		}
		await new Promise((r) => setTimeout(r, 25));
	}
}

async function initConv(
	uid: string,
	convId: string,
	opts?: {
		nonce?: string;
		magpieBaseUrl?: string;
		tools?: { memory?: boolean; web?: boolean; mcp?: boolean; browser?: boolean };
		modelMeta?: CloudModelDescriptor;
	},
): Promise<void> {
	const nonce = opts?.nonce ?? "nonce-wire-1";
	const modelMeta = opts?.modelMeta ?? DEFAULT_MODEL_META;
	const tools = { memory: true, web: false, mcp: false, browser: false, ...(opts?.tools ?? {}) };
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
				dataAccessMode: "unrestricted",
				provider: modelMeta.provider,
				model: modelMeta.id,
				thinking: "off",
				serviceTier: "standard",
				tools,
				modelMeta,
				magpieCloud: {
					baseUrl: opts?.magpieBaseUrl ?? "https://magpie.example.com",
					apiKey: "mp-secret-key",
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
			tools,
			modelMeta,
		},
	});
	expect(resp.status).toBe(200);
}

function parseSseFrames(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
	const frames: Array<{ event: string; data: Record<string, unknown> }> = [];
	for (const block of raw.split("\n\n")) {
		const lines = block.trim().split("\n");
		let event = "";
		let dataStr = "";
		for (const line of lines) {
			if (line.startsWith("event:")) event = line.slice(6).trim();
			else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
		}
		if (event && dataStr) {
			frames.push({ event, data: JSON.parse(dataStr) as Record<string, unknown> });
		}
	}
	return frames;
}

describe("RFC-010 Cross-Layer Wire Contract Parity (Web <-> Edge <-> Conv)", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
		setTestProviderStreamFactory(null);
	});

	afterEach(() => {
		setTestProviderStreamFactory(null);
	});

	it("normalizes all EntryRecord kinds cleanly with both Web fields and raw EntryRecord fields (P0 #2)", () => {
		const userNorm = normalizeEntryForWire({
			id: 1 as EntryId,
			conversationId: 1 as never,
			kind: "pi.user",
			model: [{ role: "user", content: "hello", timestamp: 1_700_000_001_000 }],
		});
		expect(userNorm).toMatchObject({
			id: 1,
			entryId: "e_1",
			type: "message",
			role: "user",
			timestamp: 1_700_000_001_000,
			message: { role: "user", content: "hello", timestamp: 1_700_000_001_000 },
			kind: "pi.user",
		});
		// P1-06: no duplicate raw `model` or duplicate top-level `content` on normalized message entries
		expect((userNorm as unknown as Record<string, unknown>).model).toBeUndefined();
		expect(userNorm.content).toBeUndefined();

		const compNorm = normalizeEntryForWire({
			id: 4 as EntryId,
			conversationId: 1 as never,
			kind: "pi.compaction",
			head: 3 as EntryId,
			model: [
				{
					role: "user",
					content: [{ type: "text", text: "Prefix\n<summary>\nSummary text\n</summary>" }],
					timestamp: 1_700_000_004_000,
				},
			],
		});
		expect(compNorm).toMatchObject({
			id: 4,
			entryId: "e_4",
			type: "compaction",
			summary: "Summary text",
			kind: "pi.compaction",
		});
		expect((compNorm as unknown as Record<string, unknown>).model).toBeUndefined();

		const langNorm = normalizeEntryForWire({
			id: 5 as EntryId,
			conversationId: 1 as never,
			kind: "pika.language",
			model: [{ role: "user", content: "Respond in French", timestamp: 1_700_000_005_000 }],
			data: { content: "Respond in French", display: false },
		});
		expect(langNorm).toMatchObject({
			id: 5,
			entryId: "e_5",
			type: "custom",
			role: "custom",
			customType: "language",
			content: "Respond in French",
			kind: "pika.language",
			data: { display: false },
		});
		// Must NOT leak role:"user" via `message` or duplicate `content` inside `data` on hidden custom language entry!
		expect(langNorm.message).toBeUndefined();
		expect((langNorm.data as Record<string, unknown> | undefined)?.content).toBeUndefined();
	});

	it("accepts Web POST /messages { message, delivery, images }, returns { accepted, submissionId: string, status }, and exposes pendingInboxCount & contextUsage in GET /status (P0 #1, P0 #6)", async () => {
		const uid = "alice";
		const convId = "cc_web_msg_status";

		let releaseFirst = false;
		let firstStream = false;
		let startedFirst!: () => void;
		const firstStarted = new Promise<void>((r) => {
			startedFirst = r;
		});

		setTestProviderStreamFactory((model, _ctx, opts) => {
			const s = createAssistantMessageEventStream();
			if (!firstStream) {
				firstStream = true;
				startedFirst();
				// Poll from a timer created inside ConversationDO's own I/O context; the test releases it later.
				const finish = () => {
					if (!releaseFirst) {
						setTimeout(finish, 5);
						return;
					}
					const msg = makeAssistant(model, [{ type: "text", text: "First reply" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				};
				setTimeout(finish, 5);
				opts?.signal?.addEventListener("abort", () => {
					const msg = makeAssistant(model, [], "aborted");
					s.push({ type: "error", reason: "aborted", error: msg });
					s.end(msg);
				});
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "Queued reply" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});

		await initConv(uid, convId);

		// Initial status: empty context -> tokens = 0, pendingInboxCount = 0
		const initStatusResp = await signedFetch(uid, convId, "GET", "/status");
		expect(initStatusResp.status).toBe(200);
		const initStatus = (await initStatusResp.json()) as {
			inboxCount: number;
			pendingInboxCount: number;
			contextUsage: { tokens: number; contextWindow: number; percent: number };
		};
		expect(initStatus.inboxCount).toBe(0);
		expect(initStatus.pendingInboxCount).toBe(0);
		expect(initStatus.contextUsage).toEqual({ tokens: 0, contextWindow: 200_000, percent: 0 });

		// Send canonical Web payload `{ requestId, message, delivery: "prompt" }`
		const firstResp = await signedFetch(uid, convId, "POST", "/messages", {
			body: {
				requestId: "web-req-1",
				message: "Hello from Web client",
				delivery: "prompt",
			},
		});
		expect(firstResp.status).toBe(202);
		const firstJson = (await firstResp.json()) as Record<string, unknown>;
		expect(firstJson).toMatchObject({
			ok: true,
			accepted: true,
			requestId: "web-req-1",
			deduplicated: false,
			queued: false,
			status: "running",
		});
		expect(typeof firstJson.submissionId).toBe("string");

		await firstStarted;

		// Queue steer + follow_up (and image-only with empty `message: ""`) while running
		const steerResp = await signedFetch(uid, convId, "POST", "/messages", {
			body: {
				requestId: "web-req-steer",
				message: "Steer now",
				delivery: "steer",
			},
		});
		expect(steerResp.status).toBe(202);
		expect(await steerResp.json()).toMatchObject({
			ok: true,
			accepted: true,
			queued: true,
			status: "queued",
		});

		const imgOnlyResp = await signedFetch(uid, convId, "POST", "/messages", {
			body: {
				requestId: "web-req-img",
				message: "",
				delivery: "follow_up",
				images: [{ type: "image", mimeType: "image/png", data: btoa("tiny-png-payload") }],
			},
		});
		expect(imgOnlyResp.status).toBe(202);

		// While busy with 2 queued messages, GET /status reports pendingInboxCount: 2
		const busyStatusResp = await signedFetch(uid, convId, "GET", "/status");
		const busyStatus = (await busyStatusResp.json()) as {
			inboxCount: number;
			pendingInboxCount: number;
			contextUsage: { tokens: number; contextWindow: number; percent: number };
		};
		expect(busyStatus.inboxCount).toBe(2);
		expect(busyStatus.pendingInboxCount).toBe(2);

		releaseFirst = true;
		const finalStatus = (await waitForStatus(uid, convId, "idle")) as {
			inboxCount: number;
			pendingInboxCount: number;
			contextUsage: { tokens: number; contextWindow: number; percent: number };
		};
		expect(finalStatus.pendingInboxCount).toBe(0);
		expect(finalStatus.contextUsage.tokens).toBeGreaterThan(0);
		expect(finalStatus.contextUsage.contextWindow).toBe(200_000);
		expect(finalStatus.contextUsage.percent).toBeGreaterThanOrEqual(0);

		// Verify GET /messages returns canonical Web pagination envelope WITHOUT duplicating `entries` (P0 #2 & P1-06)
		const page1Resp = await signedFetch(uid, convId, "GET", "/messages", { query: "limit=2" });
		expect(page1Resp.status).toBe(200);
		const page1 = (await page1Resp.json()) as {
			items: Array<{ id: number; entryId: string; type: string; role?: string; message?: Record<string, unknown>; kind: string }>;
			entries?: unknown;
			nextBeforeEntry: number | null;
			nextAfterEntry: number | null;
			hasMoreBefore: boolean;
			hasMoreAfter: boolean;
			hasMore: boolean;
			nextCursor: number | null;
			order: string;
		};
		expect(page1.order).toBe("descending");
		expect(page1.items).toHaveLength(2);
		expect(page1.entries).toBeUndefined();
		// items is chronological ascending
		expect(page1.items[0]!.id).toBeLessThan(page1.items[1]!.id);
		expect(page1.hasMoreBefore).toBe(true);
		expect(page1.hasMoreAfter).toBe(false);
		expect(page1.nextBeforeEntry).toBe(page1.items[0]!.id);
		expect(page1.nextAfterEntry).toBeNull();
		expect(page1.nextCursor).toBe(page1.nextBeforeEntry);
		expect(page1.items[0]!.entryId).toBe(`e_${page1.items[0]!.id}`);
		expect(["message", "system", "compaction", "custom"]).toContain(page1.items[0]!.type);

		// Fetch earlier page using nextBeforeEntry
		const olderResp = await signedFetch(uid, convId, "GET", "/messages", {
			query: `beforeEntry=${page1.nextBeforeEntry}&limit=2`,
		});
		expect(olderResp.status).toBe(200);
		const older = (await olderResp.json()) as { items: Array<{ id: number }> };
		expect(older.items.length).toBeGreaterThan(0);
		expect(older.items.at(-1)!.id).toBeLessThan(page1.nextBeforeEntry!);

		// Fetch ascending page via afterEntry=0
		const ascResp = await signedFetch(uid, convId, "GET", "/messages", {
			query: "afterEntry=0&limit=2",
		});
		expect(ascResp.status).toBe(200);
		const asc = (await ascResp.json()) as {
			items: Array<{ id: number }>;
			nextBeforeEntry: number | null;
			nextAfterEntry: number | null;
			hasMoreBefore: boolean;
			hasMoreAfter: boolean;
			order: string;
		};
		expect(asc.order).toBe("ascending");
		expect(asc.hasMoreBefore).toBe(false);
		expect(asc.nextBeforeEntry).toBeNull();
		expect(asc.hasMoreAfter).toBe(true);
		expect(asc.nextAfterEntry).toBe(asc.items.at(-1)!.id);
	});

	it("streams thinking_delta/text_delta assistantMessageEvent, snapshot streamingText/Thinking + normalized items, compaction_start/end, and accepts compact customInstructions (P0 #3, P0 #8)", async () => {
		const uid = "alice";
		const convId = "cc_sse_parity_01";
		await initConv(uid, convId);

		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		let seenCompactionPrompt = "";
		let turnCount = 0;
		let turnOneReleased = false;

		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			const allText = JSON.stringify(ctx.messages);
			// Detect compaction summary call (user prompt contains summarization instructions)
			if (allText.includes("PRESERVE_SQL_SCHEMAS_TOKEN")) {
				seenCompactionPrompt = allText;
				setTimeout(() => {
					const msg = makeAssistant(model, [
						{ type: "text", text: "<summary>\nCompacted with SQL schemas.\n</summary>" },
					]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}, 60);
				return s;
			}
			turnCount++;
			if (turnCount === 1) {
				// Emit the streaming partial, then keep Turn 1 running until the test has read it.
				const thinking = makeAssistant(
					model,
					[{ type: "thinking", thinking: "Step 1 reasoning..." }],
					"pending" as never,
				);
				s.push({ type: "thinking_delta", contentIndex: 0, delta: "Step 1 reasoning...", partial: thinking });
				const partial = makeAssistant(
					model,
					[
						{ type: "thinking", thinking: "Step 1 reasoning..." },
						{ type: "text", text: "Final answer " },
					],
					"pending" as never,
				);
				s.push({ type: "text_delta", contentIndex: 1, delta: "Final answer ", partial });
				// Poll from a timer created inside ConversationDO's own I/O context; the test releases it later.
				const finish = () => {
					if (!turnOneReleased) {
						setTimeout(finish, 5);
						return;
					}
					const finalMsg = makeAssistant(model, [
						{ type: "thinking", thinking: "Step 1 reasoning..." },
						{ type: "text", text: `Final answer #1 ${"a".repeat(36_000)}` },
					]);
					s.push({ type: "done", reason: "stop", message: finalMsg });
					s.end(finalMsg);
				};
				setTimeout(finish, 5);
				return s;
			}
			setTimeout(() => {
				const msg = makeAssistant(model, [{ type: "text", text: `Turn #${turnCount} ${"b".repeat(36_000)}` }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			}, 10);
			return s;
		});

		// Subscriber #1 drains continuously with a reader, so every frame can be awaited and none piles up.
		const sseResp = await signedFetch(uid, convId, "GET", "/events");
		expect(sseResp.status).toBe(200);
		const reader = sseResp.body!.getReader();
		const decoder = new TextDecoder();
		const frames: Array<{ event: string; data: Record<string, unknown> }> = [];
		const waiters: Array<() => void> = [];
		let buffered = "";
		let streamEnded = false;
		let streamError: unknown;
		const notify = () => {
			for (const wake of waiters.splice(0)) wake();
		};
		const pump = (async () => {
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (value) buffered += decoder.decode(value, { stream: true });
					if (done) buffered += decoder.decode();
					for (;;) {
						const cut = buffered.indexOf("\n\n");
						if (cut < 0) break;
						const block = buffered.slice(0, cut);
						buffered = buffered.slice(cut + 2);
						frames.push(...parseSseFrames(`${block}\n\n`));
						notify();
					}
					if (done) break;
				}
			} catch (error) {
				streamError = error;
			} finally {
				streamEnded = true;
				notify();
			}
		})();
		const waitForFrame = async (
			what: string,
			match: (frame: { event: string; data: Record<string, unknown> }) => boolean,
		) => {
			for (;;) {
				const found = frames.find(match);
				if (found) return found;
				if (streamEnded) {
					throw new Error(
						`subscriber 1 stream ended before ${what}${streamError ? `: ${String(streamError)}` : ""} (frames: ${frames.map((f) => f.event).join(", ")})`,
					);
				}
				await new Promise<void>((resolve) => waiters.push(resolve));
			}
		};
		const releaseTurnOne = () => {
			turnOneReleased = true;
		};

		try {
			// Turn 1 (> 20K tokens combined with Turn 2 so compaction cuts cleanly!)
			expect(
				(await signedFetch(uid, convId, "POST", "/messages", {
					body: { requestId: "sse-p1", message: `Turn 1 prompt ${"u".repeat(36_000)}` },
				})).status,
			).toBe(202);

			// Wait until the text_delta frame has really arrived on subscriber #1; the provider holds Turn 1 open
			// until released, so the partial is still live when subscriber #2 connects.
			const liveText = await waitForFrame(
				"text_delta",
				(f) => f.event === "message_update" && f.data.kind === "text_delta",
			);
			expect(liveText.data.assistantMessageEvent).toMatchObject({ type: "text_delta", delta: expect.any(String) });
			expect(
				frames.some((f) => f.event === "message_update" && f.data.kind === "thinking_delta"),
			).toBe(true);

			// Open a mid-stream SSE subscriber #2 to verify `snapshot.streamingText` & `snapshot.streamingThinking`.
			const midAbort = new AbortController();
			const midSseHeaders = await signCloudConvHeaders(typedEnv, {
				dir: "e2c",
				uid,
				convId,
				method: "GET",
				relPath: "/events",
			});
			const midSseResp = await SELF.fetch(
				`https://pika-conv.internal/u/${encodeURIComponent(uid)}/conversations/${convId}/events`,
				{ method: "GET", headers: midSseHeaders, signal: midAbort.signal },
			);
			expect(midSseResp.status).toBe(200);
			const midReader = midSseResp.body!.getReader();
			const midDec = new TextDecoder();
			try {
				let midSnapshotText = "";
				while (!midSnapshotText.includes("\n\n")) {
					const chunk = await midReader.read();
					if (chunk.done) break;
					if (chunk.value) midSnapshotText += midDec.decode(chunk.value, { stream: true });
				}
				midSnapshotText += midDec.decode();
				const midFrames = parseSseFrames(midSnapshotText);
				const midSnapshot = midFrames.find((f) => f.event === "snapshot");
				expect(midSnapshot).toBeDefined();
				expect(midSnapshot!.data.streamingThinking).toBe("Step 1 reasoning...");
				expect(midSnapshot!.data.streamingText).toBe("Final answer ");
			} finally {
				midAbort.abort();
				await midReader.cancel().catch(() => {});
			}
		} finally {
			releaseTurnOne();
		}

		// Wait for Turn 1 to finish and add Turn 2 (> 20_000 tokens total)
		await waitForStatus(uid, convId, "idle");

		expect(
			(await signedFetch(uid, convId, "POST", "/messages", {
				body: { requestId: "sse-p2", message: `Turn 2 prompt ${"v".repeat(36_000)}` },
			})).status,
		).toBe(202);
		await waitForStatus(uid, convId, "idle");

		// Only the end of this stream needs a short idle close; arm it right before the compaction part.
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ sseIdleCloseMs: 250 });
		});

		// Trigger manual compact with `customInstructions` (P0 #8) while SSE subscriber #1 is still open!
		const compactResp = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "compact",
				customInstructions: "PRESERVE_SQL_SCHEMAS_TOKEN",
			},
		});
		expect(compactResp.status).toBe(202);

		await pump;
		if (streamError) throw streamError;
		expect(frames.at(-1)?.event).toBe("idle_close");

		const snapshot = frames.find((f) => f.event === "snapshot");
		expect(snapshot).toBeDefined();
		expect(Array.isArray(snapshot!.data.items)).toBe(true);
		expect(Array.isArray(snapshot!.data.entries)).toBe(true);
		expect(typeof snapshot!.data.streamingText).toBe("string");
		expect(typeof snapshot!.data.streamingThinking).toBe("string");

		const thinkingUpdate = frames.find(
			(f) => f.event === "message_update" && f.data.kind === "thinking_delta",
		);
		expect(thinkingUpdate).toBeDefined();
		expect(thinkingUpdate!.data.assistantMessageEvent).toMatchObject({
			type: "thinking_delta",
			delta: expect.any(String),
		});

		const textUpdate = frames.find(
			(f) => f.event === "message_update" && f.data.kind === "text_delta",
		);
		expect(textUpdate).toBeDefined();
		expect(textUpdate!.data.assistantMessageEvent).toMatchObject({
			type: "text_delta",
			delta: expect.any(String),
		});

		const appended = frames.find(
			(f) =>
				f.event === "entry_appended" &&
				(f.data.entry as { role?: string } | undefined)?.role === "assistant",
		);
		expect(appended).toBeDefined();
		expect(appended!.data.entry).toMatchObject({
			id: expect.any(Number),
			entryId: expect.stringMatching(/^e_\d+$/),
			type: "message",
			role: "assistant",
			message: { role: "assistant" },
			kind: "pi.assistant",
		});

		const compStart = frames.find((f) => f.event === "compaction_start");
		const compEnd = frames.find((f) => f.event === "compaction_end");
		expect(compStart).toBeDefined();
		expect(compEnd).toBeDefined();
		expect(seenCompactionPrompt).toContain("PRESERVE_SQL_SCHEMAS_TOKEN");
	});

	it("appends /v1 to Magpie Cloud LLM auth.baseUrl while keeping raw origin for Magpie Web MCP (P0 #4)", async () => {
		const uid = "alice";
		const convId = "cc_magpie_v1_url";

		// Configure magpieCloud.baseUrl WITHOUT `/v1` (matching Rust vault.rs!)
		await initConv(uid, convId, {
			magpieBaseUrl: "https://magpie.example.com",
			tools: { memory: false, web: true, mcp: false, browser: false },
		});

		const seenModelBaseUrls: string[] = [];
		const seenMcpUrls: string[] = [];

		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({
				baseFetch: async (input, init) => {
					const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
					seenMcpUrls.push(url);
					const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
					if (body.method === "initialize") {
						return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					}
					if (body.method === "notifications/initialized") {
						return new Response(null, { status: 202 });
					}
					if (body.method === "tools/list") {
						return new Response(
							JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "web_search" }] } }),
							{ status: 200, headers: { "content-type": "application/json" } },
						);
					}
					return new Response(
						JSON.stringify({
							jsonrpc: "2.0",
							id: body.id,
							result: { content: [{ type: "text", text: "ok result" }] },
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				},
			});
		});

		let step = 0;
		setTestProviderStreamFactory((model) => {
			seenModelBaseUrls.push(model.baseUrl);
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				step++;
				if (step === 1) {
					const msg = makeAssistant(
						model,
						[{ type: "toolCall", id: "web-1", name: "mcp__magpie_web_search__web_search", arguments: { query: "test" } }],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					const msg = makeAssistant(model, [{ type: "text", text: "Searched!" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		expect(
			(await signedFetch(uid, convId, "POST", "/messages", {
				body: { requestId: "mp-v1-1", message: "search web" },
			})).status,
		).toBe(202);
		await waitForStatus(uid, convId, "idle");

		// LLM resolved baseUrl MUST include `/v1`!
		expect(seenModelBaseUrls.length).toBeGreaterThanOrEqual(2);
		for (const u of seenModelBaseUrls) {
			expect(u).toBe("https://magpie.example.com/v1");
		}
		// Magpie Web MCP MUST hit raw origin WITHOUT `/v1`!
		expect(seenMcpUrls.length).toBeGreaterThanOrEqual(1);
		for (const u of seenMcpUrls) {
			expect(u).toBe("https://magpie.example.com/mcp/magpie/web-search");
		}
	});

	it("forwards Last-Event-ID, If-None-Match, Idempotency-Key, and X-Pika-Req-Id from Worker entrypoint to CONVERSATION_DO (P1 #2)", async () => {
		const uid = "alice";
		const convId = "cc_fwd_headers_1";
		const capturedHeaders: Record<string, string> = {};

		const fakeEnv: Env = {
			...typedEnv,
			CONVERSATION_DO: {
				getByName: () => ({
					fetch: async (req: Request) => {
						req.headers.forEach((v, k) => {
							capturedHeaders[k] = v;
						});
						return new Response(JSON.stringify({ ok: true }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				}),
			} as unknown as DurableObjectNamespace,
		};

		const hmacHeaders = await signCloudConvHeaders(typedEnv, {
			dir: "e2c",
			uid,
			convId,
			method: "GET",
			relPath: "/events",
		});
		const req = new Request(`https://pika-conv.internal/u/${uid}/conversations/${convId}/events`, {
			method: "GET",
			headers: {
				...hmacHeaders,
				"Last-Event-ID": "e_42",
				"If-None-Match": '"etag-abc"',
				"Idempotency-Key": "idem-99",
				"X-Pika-Req-Id": "req-trace-123",
			},
		});

		const resp = await workerEntry.fetch(req, fakeEnv);
		expect(resp.status).toBe(200);
		expect(capturedHeaders["last-event-id"]).toBe("e_42");
		expect(capturedHeaders["if-none-match"]).toBe('"etag-abc"');
		expect(capturedHeaders["idempotency-key"]).toBe("idem-99");
		expect(capturedHeaders["x-pika-req-id"]).toBe("req-trace-123");
	});

	it("advances meta_seq on 200 ignored:true, converges on 409 stale_archive_epoch even with empty outbox, and populates autoName + lastTurnAt (P1 #3, P2 #2)", async () => {
		const uid = "alice";
		const convId = "cc_meta_converge";
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "Done" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		await initConv(uid, convId, { nonce: "nonce-meta-1" });
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		const longFirstPrompt = `   Explain   ${"x".repeat(140)}   details\n\tplease `;
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", {
				body: { requestId: "meta-1", message: longFirstPrompt },
			})).status,
		).toBe(202);
		await waitForStatus(uid, convId, "idle");

		// Configure exact sequence AFTER turn completes so background waitUntil doesn't consume it!
		await configureMockEdge({
			metaResponses: [
				{ status: 200, body: { ok: true, ignored: true, metaSeq: 10 } },
				{ status: 200, body: { ok: true, ignored: false, metaSeq: 11 } },
			],
		});

		// Force meta_dirty = 1, meta_seq = 0, and schedule alarm -> alarm #1 advances meta_seq to 10!
		await runInDurableObject(stub, async (_i, state) => {
			state.storage.sql.exec("UPDATE host_meta SET meta_seq = 0, meta_dirty = 1, next_meta_retry_at = NULL WHERE singleton = 1");
			await state.storage.setAlarm(Date.now() + 1_000);
		});
		expect(await runDurableObjectAlarm(stub)).toBe(true);

		await runInDurableObject(stub, async (_i, state) => {
			const row = state.storage.sql
				.exec("SELECT meta_seq, meta_dirty, auto_name, last_turn_at FROM host_meta WHERE singleton = 1")
				.toArray()[0] as { meta_seq: number; meta_dirty: number; auto_name: string | null; last_turn_at: number | null };
			expect(row.meta_seq).toBe(10);
			expect(row.meta_dirty).toBe(1);
			expect(row.auto_name).toBeTruthy();
			expect(Array.from(row.auto_name!).length).toBeLessThanOrEqual(120);
			expect(row.auto_name!.startsWith("Explain ")).toBe(true);
			expect(row.last_turn_at).toBeGreaterThan(0);
		});

		// Fire alarm #2 (already armed by #reconcileAlarm because meta_dirty === 1!) -> sends metaSeq: 11!
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		await runInDurableObject(stub, async (_i, state) => {
			const row = state.storage.sql
				.exec("SELECT meta_seq, meta_dirty FROM host_meta WHERE singleton = 1")
				.toArray()[0] as { meta_seq: number; meta_dirty: number };
			expect(row.meta_seq).toBe(11);
			expect(row.meta_dirty).toBe(0);
		});

		// Inspect POST /meta/:id bodies: verify autoName, lastTurnAt, NO updatedAt, and metaSeq progression!
		const reqs = await getMockEdgeRequests();
		const metaPosts = reqs
			.filter((r) => r.method === "POST" && r.url.includes(`/__internal/cloud-conv/meta/${convId}`))
			.map((r) => JSON.parse(r.body) as Record<string, unknown>);
		const seq11Post = metaPosts.find((p) => p.metaSeq === 11);
		expect(seq11Post).toBeDefined();
		expect(typeof seq11Post!.autoName).toBe("string");
		expect(Array.from(String(seq11Post!.autoName)).length).toBeLessThanOrEqual(120);
		expect(typeof seq11Post!.lastTurnAt).toBe("number");
		expect(seq11Post!.updatedAt).toBeUndefined();

		// Now test 409 stale_archive_epoch on POST /meta/:id with EMPTY outbox -> immediately calls /config and converges!
		await configureMockEdge({
			metaResponses: [{ status: 409, body: { error: "stale_archive_epoch", details: { expectedEpoch: 4 } } }],
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: "nonce-meta-1",
					configRevision: 1,
					archiveEpoch: 4,
					sessionId: "sess-converged-epoch-4",
					dataAccessMode: "unrestricted",
				},
			},
		});
		await runInDurableObject(stub, async (_i, state) => {
			state.storage.sql.exec("DELETE FROM host_archive_outbox");
			state.storage.sql.exec("UPDATE host_archive_watermarks SET outbox_bytes = 0 WHERE singleton = 1");
			state.storage.sql.exec("UPDATE host_meta SET meta_dirty = 1, next_meta_retry_at = NULL WHERE singleton = 1");
			await state.storage.setAlarm(Date.now() + 1_000);
		});
		expect(await runDurableObjectAlarm(stub)).toBe(true);

		await runInDurableObject(stub, async (_i, state) => {
			const row = state.storage.sql
				.exec("SELECT archive_epoch, session_id FROM host_meta WHERE singleton = 1")
				.toArray()[0] as { archive_epoch: number; session_id: string };
			expect(row.archive_epoch).toBe(4);
			expect(row.session_id).toBe("sess-converged-epoch-4");
		});
	});

	it("rejects forbidden 'action' field in memory_read and memory_save tools locally (P2 #3)", async () => {
		let fetched = false;
		const host = {
			env: {
				...typedEnv,
				PIKA_EDGE: {
					fetch: async () => {
						fetched = true;
						return new Response("{}", { status: 200 });
					},
				} as unknown as Fetcher,
			},
			uid: "alice",
			conversationId: "cc_mem_action_01",
			now: () => Date.now(),
			getDataAccessMode: () => "unrestricted" as const,
			setDataAccessMode: async () => {},
			getToolsConfig: () => ({ memory: true, web: false, mcp: false, browser: false }),
			getPinnedLanguage: () => null,
			getServiceBindingBudget: () => new ServiceBindingBudget(),
			getProjectedContextBytes: async () => 0,
			resolveMagpieCloud: async () => null,
			resolveRemoteMcpServers: async () => [],
		};

		const readTool = createCloudMemoryReadTool(host);
		const saveTool = createCloudMemorySaveTool(host);

		const r1 = await readTool.execute({ action: "delete" }, { taskId: 1 } as never, BACKGROUND_CONTEXT);
		expect("isError" in r1 && r1.isError).toBe(true);

		const r2 = await saveTool.execute(
			{ action: "update", title: "x", body: "y" },
			{ taskId: 2 } as never,
			BACKGROUND_CONTEXT,
		);
		expect("isError" in r2 && r2.isError).toBe(true);
		expect(fetched).toBe(false);
	});
});
