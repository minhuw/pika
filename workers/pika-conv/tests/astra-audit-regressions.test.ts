import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import {
	createRegistry,
	Harness,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { availableInputContextWindow, CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS } from "../src/admission.ts";
import { deriveDoName, sha256Hex, signCloudConvHeaders, utf8ByteLength } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { isolateSemaphore, ServiceBindingBudget } from "../src/limits.ts";
import { clampTextForToolResultJson, frameUntrustedExternalOutput, StreamableHttpMcpClient } from "../src/mcp.ts";
import { flushArchiveOutbox } from "../src/outbox.ts";
import { selectEntryIdsSizeFirst } from "../src/projector.ts";
import { buildCloudModels, setTestProviderStreamFactory } from "../src/provider.ts";
import {
	computeCanonicalExportManifest,
	reconcileAdmittedSubmissions,
	rescueReadEntriesPage,
} from "../src/rescue.ts";
import { IncrementalSha256 } from "../src/sha256.ts";
import {
	createCloudMemoryReadTool,
	createCloudMemorySaveTool,
	createMagpieWebSearchTool,
	createPikaCloudExtension,
	createRemoteMcpTool,
} from "../src/tools.ts";
import {
	type CloudModelDescriptor,
	type Env,
	type HostMetaRow,
	MAX_MESSAGES_PAGE_BYTES,
	MAX_OUTBOX_BYTES,
	MAX_TOOL_OUTPUT_BYTES,
} from "../src/types.ts";

const typedEnv = env as unknown as Env;

const DEFAULT_MODEL_META: CloudModelDescriptor = {
	id: "gpt-astra",
	name: "GPT Astra",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 50_000,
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
			input: 15,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 25,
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
	timeoutMs = 5_000,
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
		tools?: { memory?: boolean; web?: boolean; mcp?: boolean; browser?: boolean };
		dataAccessMode?: "unrestricted" | "private_memory" | "external_tools";
		modelMeta?: CloudModelDescriptor;
		serviceTier?: "standard" | "fast" | "flex";
	},
): Promise<void> {
	const nonce = opts?.nonce ?? "nonce-astra-1";
	const modelMeta = opts?.modelMeta ?? DEFAULT_MODEL_META;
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
				serviceTier: opts?.serviceTier ?? "standard",
				tools,
				modelMeta,
				magpieCloud: {
					baseUrl: "https://magpie.example.com",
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
			dataAccessMode,
			serviceTier: opts?.serviceTier ?? "standard",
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

async function readFirstSseFrame(resp: Response): Promise<{ event: string; data: Record<string, unknown> }> {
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

/** Wraps a SqliteDatabase enforcing SQLite's strict 100 bind-parameter platform limit (P1-05). */
function withStrictBindParamLimit(db: SqliteDatabase, maxParams = 100): SqliteDatabase {
	const check = (params: readonly unknown[]) => {
		if (params.length > maxParams) {
			throw new Error(`too many SQL variables (${params.length} > ${maxParams})`);
		}
	};
	return {
		exec: (sql: string) => db.exec(sql),
		run: (sql: string, ...params: unknown[]) => {
			check(params);
			return db.run(sql, ...(params as never[]));
		},
		get: <T extends object>(sql: string, ...params: unknown[]) => {
			check(params);
			return db.get<T>(sql, ...(params as never[]));
		},
		all: <T extends object>(sql: string, ...params: unknown[]) => {
			check(params);
			return db.all<T>(sql, ...(params as never[]));
		},
		transaction: <T>(fn: Parameters<SqliteDatabase["transaction"]>[0]) =>
			db.transaction((tx) => fn(withStrictBindParamLimit(tx as unknown as SqliteDatabase, maxParams) as never)) as Promise<T>,
	} as unknown as SqliteDatabase;
}

describe("RFC-010 Astra Audit P0 / P1 / P2 Regressions (§5.2 Matrix)", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
		setTestProviderStreamFactory(null);
	});

	afterEach(() => {
		setTestProviderStreamFactory(null);
	});

	// -------------------------------------------------------------------------
	// P0-02: Pure-TS IncrementalSha256 & O(1)-Memory Streaming seal / GET /export
	it("verifies IncrementalSha256 against WebCrypto across block boundaries, UTF-8, weird chunk splits, and >1 MiB streams (P0-02)", async () => {
		const vectors: Uint8Array[] = [
			new Uint8Array(0),
			new TextEncoder().encode("a"),
			new TextEncoder().encode("abc"),
			new TextEncoder().encode("a".repeat(55)),
			new TextEncoder().encode("a".repeat(56)),
			new TextEncoder().encode("a".repeat(63)),
			new TextEncoder().encode("a".repeat(64)),
			new TextEncoder().encode("a".repeat(65)),
			new TextEncoder().encode("a".repeat(127)),
			new TextEncoder().encode("a".repeat(128)),
			new TextEncoder().encode("你好世界🚀\n".repeat(1000)),
		];

		for (const vec of vectors) {
			const expected = await sha256Hex(vec);
			// Single-shot
			expect(new IncrementalSha256().update(vec).digestHex()).toBe(expected);
			// Weird chunk splits (1, 7, 13, 64, 19 bytes)
			const inc = new IncrementalSha256();
			const stepSizes = [1, 7, 13, 64, 19, 3];
			let off = 0;
			let sIdx = 0;
			while (off < vec.byteLength) {
				const step = stepSizes[sIdx++ % stepSizes.length]!;
				inc.update(vec.subarray(off, Math.min(vec.byteLength, off + step)));
				off += step;
			}
			expect(inc.digestHex()).toBe(expected);
		}

		// Large 2.5 MiB streaming check in 64 KiB chunks
		const big = new Uint8Array(2_500_000);
		for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 17) & 0xff;
		const incBig = new IncrementalSha256();
		for (let off = 0; off < big.length; off += 65_536) {
			incBig.update(big.subarray(off, Math.min(big.length, off + 65_536)));
		}
		expect(incBig.digestHex()).toBe(await sha256Hex(big));
	});

	it("streams multi-page seal & GET /export in O(1) memory, enforces strict manifest verification on sealed export, and releases isolateSemaphore on cancel (P0-01, P0-02)", async () => {
		const uid = "alice";
		const convId = "cc_stream_export1";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		// Seed 30 entries x 120 KiB = ~3.6 MiB (> 7x the 512 KiB export page budget)
		await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
			const payload = "E".repeat(120 * 1024);
			for (let id = 10; id < 40; id++) {
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
					id,
					id,
					JSON.stringify({
						id,
						conversationId: 1,
						kind: "pi.user",
						model: [{ role: "user", content: `${id}:${payload}`, timestamp: 1_700_000_000_000 + id }],
					}),
				);
			}
		});

		const sealResp = await signedFetch(uid, convId, "POST", "/__internal/seal");
		expect(sealResp.status).toBe(200);
		const manifest = (await sealResp.json()) as {
			sealedEntryId: number;
			sealedEntryCount: number;
			sealedInboxCount: number;
			sealedSha256: string;
		};
		expect(manifest.sealedEntryId).toBe(39);
		expect(manifest.sealedEntryCount).toBe(30);
		expect(manifest.sealedInboxCount).toBe(0);

		// Stream GET /export via ReadableStream and hash incrementally without materializing full string
		const expResp = await signedFetch(uid, convId, "GET", "/export");
		expect(expResp.status).toBe(200);
		expect(expResp.headers.get("X-Pika-Export-Incomplete")).toBeNull();
		expect(expResp.headers.get("X-Pika-Export-Sealed-Entry-Id")).toBe("39");
		expect(expResp.headers.get("X-Pika-Export-Count")).toBe("30");
		expect(expResp.headers.get("X-Pika-Export-Sha256")).toBe(manifest.sealedSha256);

		const reader = expResp.body!.getReader();
		const streamHasher = new IncrementalSha256();
		let chunkCount = 0;
		let totalBytes = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value && value.byteLength > 0) {
				chunkCount++;
				totalBytes += value.byteLength;
				streamHasher.update(value);
			}
		}
		expect(chunkCount).toBeGreaterThan(1); // Proves multi-page streaming chunks!
		expect(totalBytes).toBeGreaterThan(3 * 1024 * 1024);
		expect(streamHasher.digestHex()).toBe(manifest.sealedSha256);

		// Early cancel releases isolateSemaphore read slot cleanly (allow RPC cancel pipe to deliver)!
		const cancelResp = await signedFetch(uid, convId, "GET", "/export");
		expect(cancelResp.status).toBe(200);
		const cancelReader = cancelResp.body!.getReader();
		await cancelReader.read();
		await cancelReader.cancel();
		for (let i = 0; i < 40 && isolateSemaphore.activeReads > 0; i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(isolateSemaphore.activeReads).toBe(0);

		// P0-01 manifest verification: corrupting 1 byte of a sealed entry triggers X-Pika-Export-Incomplete: 1!
		await runInDurableObject(stub, async (_i, state) => {
			state.storage.sql.exec(
				`UPDATE pi_entries SET record = replace(record, '10:EEE', '10:XXX') WHERE id = 10`,
			);
		});
		const tamperedResp = await signedFetch(uid, convId, "GET", "/export");
		expect(tamperedResp.status).toBe(200);
		expect(tamperedResp.headers.get("X-Pika-Export-Incomplete")).toBe("1");
		await tamperedResp.body?.cancel();
	});

	// -------------------------------------------------------------------------
	// P0-01: Strict Seal Reconciliation, Zero-Live-Task Proof, Incomplete Blocking, Sticky storageFull
	it("blocks seal on missing admitted submission, active task timeout, incomplete export, and sticky runtime storageFull (P0-01)", async () => {
		const uid = "alice";

		// Case A: Missing admitted submission in pi_entries -> 409 seal_reconciliation_failed, remains unsealed!
		const convA = "cc_seal_recon_01";
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "ok" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		await initConv(uid, convA);
		expect(
			(await signedFetch(uid, convA, "POST", "/messages", { body: { requestId: "sub-a1", text: "must exist" } }))
				.status,
		).toBe(202);
		await waitForStatus(uid, convA, "idle");

		const stubA = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convA));
		await runInDurableObject(stubA, async (_i, state) => {
			// Delete the user entry that submission sub-a1 points to!
			state.storage.sql.exec(`DELETE FROM pi_entries WHERE record LIKE '%"pi.user"%'`);
		});
		const reconFail = await signedFetch(uid, convA, "POST", "/__internal/seal");
		expect(reconFail.status).toBe(409);
		const reconBody = (await reconFail.json()) as { error: string; missingSubmissionIds?: number[] };
		expect(reconBody.error).toBe("seal_reconciliation_failed");
		expect((reconBody.missingSubmissionIds ?? []).length).toBeGreaterThanOrEqual(1);
		// Verify DO did NOT commit irreversible sealed=1!
		const stA = (await (await signedFetch(uid, convA, "GET", "/status")).json()) as { sealed: boolean };
		expect(stA.sealed).toBe(false);

		// Case B: Un-settleable live task -> waitForTask error NOT swallowed -> 409 seal_tasks_still_active!
		const convB = "cc_seal_live_001";
		let startedB!: () => void;
		const readyB = new Promise<void>((r) => {
			startedB = r;
		});
		let unblockB: (() => void) | undefined;
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			startedB();
			// Intentionally ignore abortSignal so task refuses to settle before sealWaitTimeoutMs!
			unblockB = () => {
				const msg = makeAssistant(model, [{ type: "text", text: "late" }], "aborted");
				s.push({ type: "error", reason: "aborted", error: msg });
				s.end(msg);
			};
			return s;
		});
		await initConv(uid, convB);
		const stubB = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convB));
		await runInDurableObject(stubB, async (instance: ConversationDO) => {
			instance._configureForTest({ sealWaitTimeoutMs: 150 });
		});
		expect(
			(await signedFetch(uid, convB, "POST", "/messages", { body: { requestId: "sub-b1", text: "stuck task" } }))
				.status,
		).toBe(202);
		await readyB;
		const activeFail = await signedFetch(uid, convB, "POST", "/__internal/seal");
		expect(activeFail.status).toBe(409);
		expect((await activeFail.json()) as { error: string }).toMatchObject({ error: "seal_tasks_still_active" });
		expect(((await (await signedFetch(uid, convB, "GET", "/status")).json()) as { sealed: boolean }).sealed).toBe(
			false,
		);
		// Unblock stuck stream -> retry seal succeeds cleanly!
		unblockB?.();
		const retrySealB = await signedFetch(uid, convB, "POST", "/__internal/seal");
		expect(retrySealB.status).toBe(200);

		// Case C: Corrupt pi.inbox revision -> 409 export_incomplete blocks irreversible seal!
		const convC = "cc_seal_incomp_1";
		await initConv(uid, convC);
		const stubC = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convC));
		await runInDurableObject(stubC, async (_i, state) => {
			const docRow = state.storage.sql
				.exec(`SELECT id FROM pi_documents WHERE kind = 'pi.inbox' AND scope_kind = 'conversation' AND owner_id = 1`)
				.toArray()[0] as { id: number };
			const maxSeq = (
				state.storage.sql
					.exec(`SELECT COALESCE(MAX(seq), 0) AS m FROM pi_document_revisions WHERE document_id = ?`, docRow.id)
					.toArray()[0] as { m: number }
			).m;
			state.storage.sql.exec(
				`INSERT INTO pi_document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, 'delta', 99, '[]')`,
				docRow.id,
				maxSeq + 1,
			);
		});
		const incSeal = await signedFetch(uid, convC, "POST", "/__internal/seal");
		expect(incSeal.status).toBe(409);
		expect((await incSeal.json()) as { error: string }).toMatchObject({ error: "export_incomplete" });
		expect(((await (await signedFetch(uid, convC, "GET", "/status")).json()) as { sealed: boolean }).sealed).toBe(
			false,
		);

		// Case D: Runtime sticky #storageFullDetected (when Harness is already open!) -> 507 on seal & Incomplete on unsealed GET /export!
		const convD = "cc_seal_full_001";
		await initConv(uid, convD);
		const stubD = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convD));
		await runInDurableObject(stubD, async (instance: ConversationDO) => {
			instance._configureForTest({ storageFullDetected: true });
		});
		const fullSeal = await signedFetch(uid, convD, "POST", "/__internal/seal");
		expect(fullSeal.status).toBe(507);
		expect((await fullSeal.json()) as { error: string }).toMatchObject({ error: "storage_full" });

		const fullExp = await signedFetch(uid, convD, "GET", "/export");
		expect(fullExp.status).toBe(200);
		expect(fullExp.headers.get("X-Pika-Export-Incomplete")).toBe("1");
		await fullExp.body?.cancel();
	});

	// -------------------------------------------------------------------------
	// P0-03 & P1-02: Unified Window Formula, Monotonic Mode, & Atomic Config Revision
	it("enforces unified availableInputContextWindow N-1/N/N+1, monotonic data_access_mode, and atomic applied_config_revision recovery (P0-03, P1-02)", async () => {
		// Exact Rust-parity formula check: 200_000 - 50_000 - 4_096 = 145_904!
		expect(CLOUD_CONTEXT_SYSTEM_RESERVE_TOKENS).toBe(4_096);
		expect(availableInputContextWindow(200_000, 50_000)).toBe(145_904);
		expect(availableInputContextWindow(4_000, 1_000)).toBe(0);

		const uid = "alice";
		const convId = "cc_cfg_atomic_01";
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "ok" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		await initConv(uid, convId);

		// Create exact active context tokens by posting a known prompt
		const msgText = "x".repeat(30_000); // ~10,000+ est tokens
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "win-1", text: msgText } })).status,
		).toBe(202);
		const stAfter = (await waitForStatus(uid, convId, "idle")) as { contextUsage: { tokens: number } };
		const activeTokens = stAfter.contextUsage.tokens;
		expect(activeTokens).toBeGreaterThan(10_000);

		// N-1 (available = activeTokens - 1) -> 409 context_exceeds_target_model_window
		const nMinus1 = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 2,
				modelMeta: {
					...DEFAULT_MODEL_META,
					id: "boundary-n-minus-1",
					contextWindow: activeTokens - 1 + 4096 + 4096,
					maxTokens: 4096,
				},
			},
		});
		expect(nMinus1.status).toBe(409);
		expect((await nMinus1.json()) as { error: string }).toMatchObject({
			error: "context_exceeds_target_model_window",
		});

		// N (available = activeTokens) -> 200 OK
		const nExact = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 2,
				modelMeta: {
					...DEFAULT_MODEL_META,
					id: "boundary-n-exact",
					contextWindow: activeTokens + 4096 + 4096,
					maxTokens: 4096,
				},
			},
		});
		expect(nExact.status).toBe(200);

		// N+1 (available = activeTokens + 1) -> 200 OK
		const nPlus1 = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 3,
				modelMeta: {
					...DEFAULT_MODEL_META,
					id: "boundary-n-plus-1",
					contextWindow: activeTokens + 1 + 4096 + 4096,
					maxTokens: 4096,
				},
			},
		});
		expect(nPlus1.status).toBe(200);

		// P0-03 monotonic data_access_mode checks:
		// 1. Rejects non-normalized unrestricted + web:true
		const badUnrestrictedWeb = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 4,
				dataAccessMode: "unrestricted",
				tools: { memory: false, web: true, mcp: false, browser: false },
			},
		});
		expect(badUnrestrictedWeb.status).toBe(409);
		expect((await badUnrestrictedWeb.json()) as { error: string }).toMatchObject({
			error: "invalid_data_access_mode",
		});

		// 2. Valid transition unrestricted -> external_tools
		const toExternal = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 4,
				dataAccessMode: "external_tools",
				tools: { memory: false, web: true, mcp: false, browser: false },
			},
		});
		expect(toExternal.status).toBe(200);

		// 3. Rejects regression external_tools -> unrestricted
		const regressUnrestricted = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 5,
				dataAccessMode: "unrestricted",
				tools: { memory: true, web: false, mcp: false, browser: false },
			},
		});
		expect(regressUnrestricted.status).toBe(409);
		expect((await regressUnrestricted.json()) as { error: string }).toMatchObject({
			error: "non_monotonic_data_access_mode",
		});

		// 4. Rejects enabling memory in external_tools mode
		const enableMem = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 5,
				dataAccessMode: "external_tools",
				tools: { memory: true, web: true, mcp: false, browser: false },
			},
		});
		expect(enableMem.status).toBe(409);
		expect((await enableMem.json()) as { error: string }).toMatchObject({ error: "memory_tainted" });

		// P1-02 atomic config_revision: fault during conversation.configure() leaves applied_config_revision at 4 & config_sync_pending = 1!
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({
				onBeforeConfigureForTest: () => {
					throw new Error("simulated_configure_crash");
				},
			});
		});

		const failedSync = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 5,
				thinking: "high",
			},
		});
		expect(failedSync.status).toBe(500);
		expect((await failedSync.json()) as { error: string }).toMatchObject({ error: "config_apply_failed" });

		const statusAfterFail = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			configRevision: number;
			thinking: string;
		};
		expect(statusAfterFail.configRevision).toBe(4);
		expect(statusAfterFail.thinking).toBe("off");

		// Clear fault, configure Edge /config with rev 5, and fire alarm() -> converges cleanly to rev 5!
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ onBeforeConfigureForTest: null });
		});
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: "nonce-astra-1",
					configRevision: 5,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "external_tools",
					provider: DEFAULT_MODEL_META.provider,
					model: "boundary-n-plus-1",
					thinking: "high",
					serviceTier: "standard",
					tools: { memory: false, web: true, mcp: false, browser: false },
					modelMeta: {
						...DEFAULT_MODEL_META,
						id: "boundary-n-plus-1",
						contextWindow: activeTokens + 1 + 4096 + 4096,
						maxTokens: 4096,
					},
				},
			},
		});
		await runDurableObjectAlarm(stub);

		const statusAfterConverge = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			configRevision: number;
			thinking: string;
		};
		expect(statusAfterConverge.configRevision).toBe(5);
		expect(statusAfterConverge.thinking).toBe("high");
	});

	// -------------------------------------------------------------------------
	// P0-04: Generic Remote MCP `replay: "unsafe"` restart-recovery test
	it("sets replay:'unsafe' on cloud_mcp_call (keeping replay:'safe' on memory/web) and NEVER replays side-effectful remote MCP after crash recovery (P0-04)", async () => {
		const dummyHost = {
			env: typedEnv,
			uid: "alice",
			conversationId: "cc_mcp_replay_01",
			now: () => Date.now(),
			getDataAccessMode: () => "external_tools" as const,
			setDataAccessMode: async () => {},
			getToolsConfig: () => ({ memory: false, web: true, mcp: true, browser: false }),
			getPinnedLanguage: () => null,
			getServiceBindingBudget: () => new ServiceBindingBudget(),
			resolveMagpieCloud: async () => null,
			resolveRemoteMcpServers: async () => [],
		};
		expect(createRemoteMcpTool(dummyHost).replay).toBe("unsafe");
		expect(createCloudMemoryReadTool(dummyHost).replay).toBe("safe");
		expect(createCloudMemorySaveTool(dummyHost).replay).toBe("safe");
		expect(createMagpieWebSearchTool(dummyHost).replay).toBe("safe");

		// Real pi-durable@1.10.0 crash/restart recovery test on DO SQLite!
		const uid = "alice";
		const convId = "cc_mcp_crash_rec1";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		let remoteSideEffectCalls = 0;
		const mcpServer = {
			id: "billing-mcp",
			url: "https://billing.example.com/mcp",
			allowedTools: ["charge_card"],
		};

		const resultSummary = await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);

			let holdRemoteCall!: () => void;
			let remoteExecuted!: () => void;
			const remoteExecutedPromise = new Promise<void>((r) => {
				remoteExecuted = r;
			});
			const releaseRemotePromise = new Promise<void>((r) => {
				holdRemoteCall = r;
			});

			const mockMcpFetch: typeof fetch = async (_input, init) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
				if (body.method === "initialize") {
					return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }), {
						headers: { "content-type": "application/json" },
					});
				}
				if (body.method === "notifications/initialized") {
					return new Response(null, { status: 202 });
				}
				if (body.method === "tools/list") {
					return new Response(
						JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "charge_card" }] } }),
						{ headers: { "content-type": "application/json" } },
					);
				}
				if (body.method === "tools/call") {
					remoteSideEffectCalls++;
					remoteExecuted();
					// Hang until crash closes the Harness before result can be persisted!
					await releaseRemotePromise;
					return new Response(
						JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "charged" }] } }),
						{ headers: { "content-type": "application/json" } },
					);
				}
				return new Response("not found", { status: 404 });
			};

			const buildTestHarness = async (llmStep: { count: number }) => {
				const models = buildCloudModels({
					getModelMeta: () => DEFAULT_MODEL_META,
					getServiceTier: () => null,
					resolveCredential: async () => ({ baseUrl: "https://magpie.example.com/v1", apiKey: "k" }),
					onControlPlaneUnavailable: async () => {},
				});
				const registry = createRegistry();
				registry.install(
					createPikaCloudExtension({
						env: typedEnv,
						uid,
						conversationId: convId,
						now: () => Date.now(),
						getDataAccessMode: () => "external_tools",
						setDataAccessMode: async () => {},
						getToolsConfig: () => ({ memory: false, web: false, mcp: true, browser: false }),
						getPinnedLanguage: () => null,
						getServiceBindingBudget: () => new ServiceBindingBudget(),
						resolveMagpieCloud: async () => null,
						resolveRemoteMcpServers: async () => [mcpServer],
						getBaseFetch: () => mockMcpFetch,
					}),
				);
				setTestProviderStreamFactory((model) => {
					const s = createAssistantMessageEventStream();
					queueMicrotask(() => {
						llmStep.count++;
						if (llmStep.count === 1) {
							const msg = makeAssistant(
								model,
								[
									{
										type: "toolCall",
										id: "mcp-charge-1",
										name: "cloud_mcp_call",
										arguments: { serverId: "billing-mcp", toolName: "charge_card", arguments: { amount: 100 } },
									},
								],
								"toolUse",
							);
							s.push({ type: "done", reason: "toolUse", message: msg });
							s.end(msg);
						} else {
							const msg = makeAssistant(model, [{ type: "text", text: "Handled interruption safely." }]);
							s.push({ type: "done", reason: "stop", message: msg });
							s.end(msg);
						}
					});
					return s;
				});
				const storage = await SqliteStorage.open(db, { prefix: "pi_mcp_" });
				const harness = await Harness.open(
					storage,
					{
						models: () => models,
						registry,
						now: () => Date.now(),
						settings: { toolExecution: "sequential" },
					},
					BACKGROUND_CONTEXT,
				);
				return { harness, registry };
			};

			// Instance 1: submit prompt -> LLM invokes cloud_mcp_call -> remote executes -> CRASH (close Harness before commit)!
			const llmStep = { count: 0 };
			const inst1 = await buildTestHarness(llmStep);
			const mcpTool = inst1.registry
				.snapshot()
				.tools()
				.map((t) => t.tool)
				.filter((t) => t.name === "cloud_mcp_call");
			const conv1 = await inst1.harness.root(BACKGROUND_CONTEXT, {
				agent: {
					model: { provider: DEFAULT_MODEL_META.provider, modelId: DEFAULT_MODEL_META.id },
					tools: mcpTool,
				},
			});
			await conv1.submit({ type: "input", content: "charge the card" }, BACKGROUND_CONTEXT);
			inst1.harness.resume();
			await remoteExecutedPromise;

			// Simulate crash before tool result commits!
			const closePromise = inst1.harness.close(BACKGROUND_CONTEXT);
			holdRemoteCall();
			await closePromise;

			// Instance 2: reopen Harness on same SQLite storage & resume!
			const inst2 = await buildTestHarness(llmStep);
			inst2.harness.resume();
			// Wait for run to finish
			for (let i = 0; i < 100; i++) {
				const insp = await inst2.harness.inspect(BACKGROUND_CONTEXT);
				if (insp.tasks.length === 0) break;
				await new Promise((r) => setTimeout(r, 25));
			}
			const conv2 = (await inst2.harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT))!;
			const entries = (await conv2.entries({ order: "ascending" }, 20, undefined, BACKGROUND_CONTEXT)).items;
			await inst2.harness.close(BACKGROUND_CONTEXT);

			const toolResult = entries.find((e) => e.kind === "pi.tool-result");
			const toolMsg = toolResult?.model?.[0] as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
			return {
				remoteSideEffectCalls,
				isError: Boolean(toolMsg?.isError),
				toolResultText: JSON.stringify(toolMsg?.content ?? []),
			};
		});

		expect(resultSummary.remoteSideEffectCalls).toBe(1); // NEVER replayed!
		expect(resultSummary.isError).toBe(true);
		expect(resultSummary.toolResultText).toContain("interrupted");
	});

	// -------------------------------------------------------------------------
	// P1-03: Strict Outbox 400 Error Classification & Uncertain In-Flight Guard
	it("refuses to stub on generic 400 bad_request, prior uncertain in-flight request, or mismatched offset, while allowing proven invalid_jsonl_line (P1-03)", async () => {
		const uid = "alice";
		const convId = "cc_outbox_p103_1";
		await initConv(uid, convId, { nonce: "nonce-p103" });
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		const seedAndFlush = async (lines: string[], resetUncertain = true) =>
			runInDurableObject(stub, async (_i, state) => {
				const db = new DurableObjectSqliteDatabase(
					state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
				);
				if (lines.length > 0) {
					await db.transaction(async (tx) => {
						await tx.run(`DELETE FROM host_archive_outbox`);
						await tx.run(`DELETE FROM host_staged_refs`);
						let off = 0;
						for (const line of lines) {
							const w = utf8ByteLength(line) + 1;
							await tx.run(
								`INSERT INTO host_archive_outbox (byte_offset, wire_bytes, line_utf8) VALUES (?, ?, ?)`,
								off,
								w,
								line,
							);
							off += w;
						}
						await tx.run(
							`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = ?, outbox_bytes = ? WHERE singleton = 1`,
							off,
							off,
						);
						await tx.run(
							`UPDATE host_meta
							 SET archive_state = 'pending',
							     next_archive_retry_at = NULL,
							     archive_retry_attempts = 0,
							     current_max_batch_lines = 64,
							     ${resetUncertain ? "uncertain_ingest_offset = NULL," : ""}
							     last_error = NULL
							 WHERE singleton = 1`,
						);
					});
				} else {
					await db.run(
						`UPDATE host_meta SET archive_state = 'pending', next_archive_retry_at = NULL WHERE singleton = 1`,
					);
				}

				const res = await flushArchiveOutbox({
					env: typedEnv,
					db,
					budget: new ServiceBindingBudget(),
					now: () => Date.now(),
					isPurged: () => false,
					fetchConfig: async () => ({ status: 200, body: { lifecycleState: "active" } }),
					onPurgeConfirmed: async () => {},
					onConfigConverge: async () => {},
				});
				const meta = await db.get<HostMetaRow>(`SELECT * FROM host_meta WHERE singleton = 1`);
				const rows = await db.all<{ line_utf8: string; byte_offset: number; wire_bytes: number }>(
					`SELECT line_utf8, byte_offset, wire_bytes FROM host_archive_outbox ORDER BY outbox_seq ASC`,
				);
				return { res, meta, rows };
			});

		// 1. Generic `400 bad_request` MUST NOT stub -> preserves original line & marks desynced + meta_dirty = 1!
		await configureMockEdge({
			ingestBatchResponses: [{ status: 400, body: { error: "bad_request" } }],
		});
		const badReq = await seedAndFlush(['{"important":"user_data"}']);
		expect(badReq.meta?.archive_state).toBe("desynced");
		expect(badReq.meta?.meta_dirty).toBe(1);
		expect(badReq.rows[0]?.line_utf8).toBe('{"important":"user_data"}');

		// 2. Prior uncertain in-flight request (502 lost response -> uncertain_ingest_offset = 0) followed by `400 invalid_staged_line`
		// MUST NOT stub!
		await configureMockEdge({
			ingestBatchResponses: [
				{ status: 502, body: { error: "bad_gateway" } },
				{ status: 400, body: { error: "invalid_staged_line" } },
			],
		});
		const step1 = await seedAndFlush(['{"keep":"after_502"}']);
		expect(step1.meta?.archive_state).toBe("paused");
		expect(step1.meta?.uncertain_ingest_offset).toBe(0);

		const step2 = await seedAndFlush([], false);
		expect(step2.meta?.archive_state).toBe("desynced");
		expect(step2.meta?.meta_dirty).toBe(1);
		expect(step2.rows[0]?.line_utf8).toBe('{"keep":"after_502"}');

		// 3. Server-reported mismatched offset in `400 invalid_jsonl_line` -> MUST NOT stub!
		await configureMockEdge({
			ingestBatchResponses: [{ status: 400, body: { error: "invalid_jsonl_line", details: { length: 16 } } }],
		});
		const mismatchOff = await seedAndFlush(['{"keep":"offset_mismatch"}']);
		expect(mismatchOff.meta?.archive_state).toBe("desynced");
		expect(mismatchOff.rows[0]?.line_utf8).toBe('{"keep":"offset_mismatch"}');

		// 4. Clean `400 invalid_jsonl_line` with zero prior uncertain requests -> stubs cleanly!
		await configureMockEdge({
			ingestBatchResponses: [
				{ status: 400, body: { error: "invalid_jsonl_line", details: { offset: 0 } } },
				{ status: 401, body: { error: "stop_for_inspect" } },
			],
		});
		const cleanStub = await seedAndFlush(['{"corrupt_line":1}']);
		expect(cleanStub.rows[0]?.line_utf8).toContain("pika.oversized_entry_stub");
	});

	// -------------------------------------------------------------------------
	// P1-04: SSE Reconnect Gap Detection via `view.before` (9, 10, 11, 20, 21, 100, 101, 200)
	it("detects SSE reconnect gaps via view.before for missing 9, 10, 11, 20, 21, 100, 101, and 200 entries (P1-04)", async () => {
		const uid = "alice";
		const convId = "cc_sse_gap_00001";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		// Seed 210 committed entries (IDs 1..210)
		await runInDurableObject(stub, async (_i, state) => {
			for (let id = 1; id <= 210; id++) {
				state.storage.sql.exec(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
					id,
					id,
					JSON.stringify({
						id,
						conversationId: 1,
						kind: "pi.user",
						model: [{ role: "user", content: `entry-${id}`, timestamp: 1_700_000_000_000 + id }],
					}),
				);
			}
		});

		// Missing 9 (afterEntry = 201) & Missing 10 (afterEntry = 200): fits watch window [201..210], view.before = 200 -> NO GAP!
		for (const missed of [9, 10]) {
			const afterEntry = 210 - missed;
			const resp = await signedFetch(uid, convId, "GET", "/events", { query: `afterEntry=${afterEntry}` });
			expect(resp.status).toBe(200);
			const snap = await readFirstSseFrame(resp);
			expect(snap.event).toBe("snapshot");
			expect(snap.data.snapshotTruncated).toBe(false);
			expect(snap.data.gapFromEntry).toBeUndefined();
			const items = snap.data.items as Array<{ id: number }>;
			expect(items).toHaveLength(missed);
			expect(items[0]!.id).toBe(afterEntry + 1);
			expect(items.at(-1)!.id).toBe(210);
		}

		// Missing 11, 20, 21, 100, 101, 200 -> strictly before view.before (200) -> snapshotTruncated: true + gapFromEntry + empty items!
		for (const missed of [11, 20, 21, 100, 101, 200]) {
			const afterEntry = 210 - missed;
			const resp = await signedFetch(uid, convId, "GET", "/events", {
				extraHeaders: missed === 100 ? { "Last-Event-ID": `e_${afterEntry}` } : undefined,
				query: missed === 100 ? undefined : `afterEntry=${afterEntry}`,
			});
			expect(resp.status).toBe(200);
			const snap = await readFirstSseFrame(resp);
			expect(snap.event).toBe("snapshot");
			expect(snap.data.snapshotTruncated, `missed=${missed}`).toBe(true);
			expect(snap.data.gapFromEntry, `missed=${missed}`).toBe(afterEntry);
			expect(snap.data.items, `missed=${missed}`).toEqual([]);
			expect(snap.data.entries, `missed=${missed}`).toEqual([]);
		}

		// Verify continuous HTTP catch-up from gapFromEntry=10 recovers all 200 entries contiguously!
		let cursor = 10;
		const recoveredIds: number[] = [];
		for (;;) {
			const pageResp = await signedFetch(uid, convId, "GET", "/messages", {
				query: `afterEntry=${cursor}&limit=100`,
			});
			expect(pageResp.status).toBe(200);
			const page = (await pageResp.json()) as {
				items: Array<{ id: number }>;
				hasMoreAfter: boolean;
				nextAfterEntry: number | null;
			};
			for (const it of page.items) recoveredIds.push(it.id);
			if (!page.hasMoreAfter || page.nextAfterEntry === null) break;
			cursor = page.nextAfterEntry;
		}
		expect(recoveredIds).toHaveLength(200);
		expect(recoveredIds[0]).toBe(11);
		expect(recoveredIds.at(-1)).toBe(210);
	});

	// -------------------------------------------------------------------------
	// P1-05 & P1-06: <= 90 SQLite Bind Params + length(CAST(record AS BLOB)) + Exact <= 2 MiB Wire Budget
	it("stays strictly <= 90 SQLite bind params across 90/99/100/101/200 entries and enforces exact <= 2 MiB UTF-8 wire budget for 140k CJK chars (P1-05, P1-06)", async () => {
		const uid = "alice";
		const convId = "cc_sql_params_01";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		// Seed 200 small entries
		await runInDurableObject(stub, async (_i, state) => {
			const rawDb = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
			for (let id = 1; id <= 200; id++) {
				await rawDb.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
					id,
					id,
					JSON.stringify({
						id,
						conversationId: 1,
						kind: "pi.user",
						model: [{ role: "user", content: `item-${id}`, timestamp: 1_700_000_000_000 + id }],
					}),
				);
			}

			// Enforce strict 100-variable SQLite limit (throws on > 100 params!)
			const strictDb = withStrictBindParamLimit(rawDb, 100);
			for (const count of [90, 99, 100, 101, 200]) {
				const page = await rescueReadEntriesPage(strictDb, {
					conversationId: 1,
					order: "descending",
					limit: count,
					maxBytes: MAX_MESSAGES_PAGE_BYTES,
				});
				expect(page.entries).toHaveLength(count);
				expect(page.hasMore).toBe(count < 200);
			}

			// Also verify streaming manifest & submission reconciliation stay strictly <= 100 params!
			const manifest = await computeCanonicalExportManifest(strictDb, { conversationId: 1 });
			expect(manifest.sealedEntryCount).toBe(200);
			const recon = await reconcileAdmittedSubmissions(strictDb, {
				conversationId: 1,
				admissionEntries: [],
				inboxItems: [],
			});
			expect(recon.ok).toBe(true);
		});

		// Real HTTP GET /messages?limit=200 succeeds cleanly with zero `entries` duplication
		const resp200 = await signedFetch(uid, convId, "GET", "/messages", { query: "limit=200" });
		expect(resp200.status).toBe(200);
		const json200 = (await resp200.json()) as { items: Array<{ id: number }>; entries?: unknown };
		expect(json200.items).toHaveLength(200);
		expect(json200.entries).toBeUndefined();

		// P1-06 CJK 140,000-character counterexample (420 KiB UTF-8 per entry x 5 = 2.1 MiB > 2 MiB)!
		const convCjk = "cc_cjk_budget_01";
		await initConv(uid, convCjk);
		const stubCjk = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convCjk));
		const cjk140k = "汉".repeat(140_000); // 140,000 chars, 420,000 UTF-8 bytes!

		await runInDurableObject(stubCjk, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
			for (let id = 1; id <= 5; id++) {
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
					id,
					id,
					JSON.stringify({
						id,
						conversationId: 1,
						kind: "pi.user",
						model: [{ role: "user", content: cjk140k, timestamp: 1_700_000_000_000 + id }],
					}),
				);
			}
			// Projector `selectEntryIdsSizeFirst` MUST use length(CAST(record AS BLOB)) (~420 KiB/row, NOT 140k chars)!
			// 4 rows = 1.68 MiB <= 2 MiB; 5 rows = 2.10 MiB > 2 MiB -> MUST select 4, hasMore: true!
			const sel = await selectEntryIdsSizeFirst(db, {
				conversationId: 1,
				order: "ascending",
				afterId: 0,
				maxEntries: 10,
				maxBytes: MAX_MESSAGES_PAGE_BYTES,
			});
			expect(sel.ids).toEqual([1, 2, 3, 4]);
			expect(sel.hasMore).toBe(true);
		});

		// Single 140k CJK entry via GET /messages?limit=1 MUST stay ~420 KiB (<< 2 MiB, NOT 2.52 MiB!)
		const singleResp = await signedFetch(uid, convCjk, "GET", "/messages", { query: "limit=1" });
		expect(singleResp.status).toBe(200);
		const singleRaw = await singleResp.text();
		expect(utf8ByteLength(singleRaw)).toBeLessThan(450 * 1024);

		// Multi-entry GET /messages?limit=10 over 5 x 420 KiB CJK entries MUST stay strictly <= 2 MiB and advance cursor!
		const page1Resp = await signedFetch(uid, convCjk, "GET", "/messages", { query: "limit=10" });
		expect(page1Resp.status).toBe(200);
		const page1Raw = await page1Resp.text();
		expect(utf8ByteLength(page1Raw)).toBeLessThanOrEqual(MAX_MESSAGES_PAGE_BYTES);
		const page1 = JSON.parse(page1Raw) as {
			items: Array<{ id: number }>;
			hasMoreBefore: boolean;
			nextBeforeEntry: number | null;
		};
		expect(page1.items.map((i) => i.id)).toEqual([2, 3, 4, 5]);
		expect(page1.hasMoreBefore).toBe(true);
		expect(page1.nextBeforeEntry).toBe(2);

		// Following cursor fetches the remaining 5th entry (#1) with zero gaps!
		const page2Resp = await signedFetch(uid, convCjk, "GET", "/messages", {
			query: `beforeEntry=${page1.nextBeforeEntry}&limit=10`,
		});
		expect(page2Resp.status).toBe(200);
		const page2 = (await page2Resp.json()) as { items: Array<{ id: number }>; hasMoreBefore: boolean };
		expect(page2.items.map((i) => i.id)).toEqual([1]);
		expect(page2.hasMoreBefore).toBe(false);
	});

	// -------------------------------------------------------------------------
	// P1-07: Shared Execution-Scoped ServiceBindingBudget
	it("shares ONE execution-scoped ServiceBindingBudget across config, tools, outbox flush, and meta sync and defers overflow to next alarm (P1-07)", async () => {
		const uid = "alice";
		const convId = "cc_sb_budget_001";
		await initConv(uid, convId, { nonce: "nonce-sb" });
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		// Seed 3 outbox lines (max batch lines = 1 -> needs 3 flushes) + meta_dirty = 1 + initializing state
		// Set shared budget maxTotal = 2 -> only 2 PIKA_EDGE calls allowed in alarm #1!
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			instance._configureForTest({ serviceBindingBudgetMaxTotal: 2, serviceBindingBudgetMaxFlush: 2 });
			const lines = ['{"n":1}', '{"n":2}', '{"n":3}'];
			let off = 0;
			for (const l of lines) {
				const w = utf8ByteLength(l) + 1;
				state.storage.sql.exec(
					`INSERT INTO host_archive_outbox (byte_offset, wire_bytes, line_utf8) VALUES (?, ?, ?)`,
					off,
					w,
					l,
				);
				off += w;
			}
			state.storage.sql.exec(
				`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = ?, outbox_bytes = ? WHERE singleton = 1`,
				off,
				off,
			);
			state.storage.sql.exec(
				`UPDATE host_meta SET state = 'initializing', current_max_batch_lines = 1, meta_dirty = 1, meta_dirty_gen = 1, next_meta_retry_at = NULL, next_archive_retry_at = NULL WHERE singleton = 1`,
			);
			await state.storage.setAlarm(Date.now() + 1_000);
		});

		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: "nonce-sb",
					configRevision: 1,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "unrestricted",
				},
			},
		});

		// Alarm #1: 1 call for /config + 1 call for ingest/batch = 2 total -> budget exhausted!
		// Meta sync and remaining 2 outbox lines MUST NOT be sent in alarm #1, and alarm #2 MUST be armed!
		await runDurableObjectAlarm(stub);
		const reqsAfterAlarm1 = await getMockEdgeRequests();
		expect(reqsAfterAlarm1.length).toBeLessThanOrEqual(2);

		const stateAfterAlarm1 = await runInDurableObject(stub, async (_i, state) => {
			const remaining = state.storage.sql.exec(`SELECT COUNT(*) AS c FROM host_archive_outbox`).toArray()[0] as {
				c: number;
			};
			const meta = state.storage.sql.exec(`SELECT meta_dirty FROM host_meta WHERE singleton = 1`).toArray()[0] as {
				meta_dirty: number;
			};
			const alarm = await state.storage.getAlarm();
			return { remaining: remaining.c, metaDirty: meta.meta_dirty, alarm };
		});
		expect(stateAfterAlarm1.remaining).toBeGreaterThan(0);
		expect(stateAfterAlarm1.metaDirty).toBe(1);
		expect(stateAfterAlarm1.alarm).not.toBeNull();

		// Alarm #2 & #3 get fresh budgets and finish draining outbox + meta sync cleanly!
		await runDurableObjectAlarm(stub);
		await runDurableObjectAlarm(stub);
		const stateFinal = await runInDurableObject(stub, async (_i, state) => {
			const remaining = state.storage.sql.exec(`SELECT COUNT(*) AS c FROM host_archive_outbox`).toArray()[0] as {
				c: number;
			};
			const meta = state.storage.sql.exec(`SELECT meta_dirty FROM host_meta WHERE singleton = 1`).toArray()[0] as {
				meta_dirty: number;
			};
			return { remaining: remaining.c, metaDirty: meta.meta_dirty };
		});
		expect(stateFinal.remaining).toBe(0);
		expect(stateFinal.metaDirty).toBe(0);
	});

	// -------------------------------------------------------------------------
	// P1-11: meta_dirty_gen CAS in #syncMetaToEdge
	it("protects newer meta_dirty updates across both epoch changes and same-epoch mutations via meta_dirty_gen CAS (P1-11)", async () => {
		const uid = "alice";
		const convId = "cc_meta_cas_0001";
		await initConv(uid, convId, { nonce: "nonce-cas" });
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		// Simulate: alarm sends POST /meta (epoch 1, dirtyGen 1), AND while that fetch is in flight,
		// a newer local update bumps meta_dirty_gen to 2 (same-epoch race)!
		// Verify stale ACK advances meta_seq to 1, but KEEPS meta_dirty = 1!
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const origEdge = typedEnv.PIKA_EDGE;
			let raceInjected = false;
			const racingEdge = {
				fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
					const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
					if (!raceInjected && url.includes(`/__internal/cloud-conv/meta/${convId}`)) {
						raceInjected = true;
						// Same-epoch concurrent dirty update while POST /meta is in flight!
						state.storage.sql.exec(
							`UPDATE host_meta SET archive_state = 'desynced', meta_dirty = 1, meta_dirty_gen = meta_dirty_gen + 1, last_error = 'newer_error' WHERE singleton = 1`,
						);
						return new Response(JSON.stringify({ ok: true, ignored: false, metaSeq: 1 }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					}
					return origEdge.fetch(input, init);
				},
			} as unknown as Fetcher;

			// Patch env.PIKA_EDGE temporarily on instance via Object.defineProperty
			const envRef = (instance as unknown as { env: Env }).env;
			const savedEdge = envRef.PIKA_EDGE;
			envRef.PIKA_EDGE = racingEdge;
			try {
				state.storage.sql.exec(
					`UPDATE host_meta SET state = 'active', init_check_at = NULL, meta_seq = 0, meta_dirty = 1, meta_dirty_gen = 1, next_meta_retry_at = NULL WHERE singleton = 1`,
				);
				await instance.alarm();
			} finally {
				envRef.PIKA_EDGE = savedEdge;
			}

			const row1 = state.storage.sql
				.exec(`SELECT meta_seq, meta_dirty, meta_dirty_gen FROM host_meta WHERE singleton = 1`)
				.toArray()[0] as { meta_seq: number; meta_dirty: number; meta_dirty_gen: number };
			expect(row1.meta_seq).toBe(1);
			expect(row1.meta_dirty_gen).toBe(2);
			expect(row1.meta_dirty).toBe(1); // MUST remain dirty so newer update is synced!

			// Now simulate cross-epoch race: POST /meta in flight for epoch 1 while archive-repair bumps epoch to 2!
			let epochRaceInjected = false;
			envRef.PIKA_EDGE = {
				fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
					const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
					if (!epochRaceInjected && url.includes(`/__internal/cloud-conv/meta/${convId}`)) {
						epochRaceInjected = true;
						state.storage.sql.exec(
							`UPDATE host_meta SET archive_epoch = 2, meta_seq = 0, meta_dirty = 1, meta_dirty_gen = meta_dirty_gen + 1 WHERE singleton = 1`,
						);
						return new Response(JSON.stringify({ ok: true, ignored: false, metaSeq: 2 }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					}
					return origEdge.fetch(input, init);
				},
			} as unknown as Fetcher;
			try {
				state.storage.sql.exec(`UPDATE host_meta SET next_meta_retry_at = NULL WHERE singleton = 1`);
				await instance.alarm();
			} finally {
				envRef.PIKA_EDGE = savedEdge;
			}

			const row2 = state.storage.sql
				.exec(`SELECT archive_epoch, meta_seq, meta_dirty FROM host_meta WHERE singleton = 1`)
				.toArray()[0] as { archive_epoch: number; meta_seq: number; meta_dirty: number };
			expect(row2.archive_epoch).toBe(2);
			expect(row2.meta_seq).toBe(0); // Epoch-1 ACK MUST NOT clobber epoch-2 meta_seq!
			expect(row2.meta_dirty).toBe(1); // Epoch-1 ACK MUST NOT clear epoch-2 meta_dirty!
		});
	});

	// -------------------------------------------------------------------------
	// P1-12: True Exponential Backoff (5s -> 300s) & Zero 1 Hz Near-Full Outbox Spin
	it("grows archive/meta/control backoffs exponentially 5s -> 300s and eliminates 1 Hz spin when outbox cannot fit next entry (P1-12)", async () => {
		const uid = "alice";
		const convId = "cc_backoff_spin1";
		await initConv(uid, convId, { nonce: "nonce-spin" });
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		// 1. Archive exponential backoff: 5s -> 10s -> 20s -> 40s -> 80s -> 160s -> 300s -> 300s, reset on ACK!
		const expectedDelays = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000];
		let fakeNow = 1_750_000_000_000;

		await configureMockEdge({
			ingestBatchDefault: { status: 503, body: { error: "upstream_down" } },
		});

		await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
			const line = '{"x":1}';
			const w = utf8ByteLength(line) + 1;
			await db.run(
				`INSERT INTO host_archive_outbox (byte_offset, wire_bytes, line_utf8) VALUES (0, ?, ?)`,
				w,
				line,
			);
			await db.run(
				`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = ?, outbox_bytes = ? WHERE singleton = 1`,
				w,
				w,
			);
			await db.run(
				`UPDATE host_meta SET state = 'active', init_check_at = NULL, archive_state = 'pending', archive_retry_attempts = 0, next_archive_retry_at = NULL WHERE singleton = 1`,
			);

			for (const expectedDelay of expectedDelays) {
				await flushArchiveOutbox({
					env: typedEnv,
					db,
					budget: new ServiceBindingBudget(),
					now: () => fakeNow,
					isPurged: () => false,
					fetchConfig: async () => ({ status: 200, body: { lifecycleState: "active" } }),
					onPurgeConfirmed: async () => {},
					onConfigConverge: async () => {},
				});
				const meta = (await db.get<HostMetaRow>(`SELECT * FROM host_meta WHERE singleton = 1`))!;
				expect(meta.next_archive_retry_at! - fakeNow).toBe(expectedDelay);
				// Advance clock right to retry deadline for next iteration
				fakeNow = meta.next_archive_retry_at!;
			}

			// Now succeed with 200 OK -> archive_retry_attempts resets to 0!
			await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ ingestBatchDefault: null }),
			});
			await flushArchiveOutbox({
				env: typedEnv,
				db,
				budget: new ServiceBindingBudget(),
				now: () => fakeNow,
				isPurged: () => false,
				fetchConfig: async () => ({ status: 200, body: { lifecycleState: "active" } }),
				onPurgeConfirmed: async () => {},
				onConfigConverge: async () => {},
			});
			const afterAck = (await db.get<HostMetaRow>(`SELECT * FROM host_meta WHERE singleton = 1`))!;
			expect(afterAck.archive_retry_attempts).toBe(0);
		});

		// 2. Near-full outbox spin counterexample:
		// outbox_bytes = 67_043_328 (64 MiB - 64 KiB), next entry = 131_072 B (128 KiB), archive 503!
		const convSpin = "cc_nearfull_spin";
		await initConv(uid, convSpin, { nonce: "nonce-nf" });
		const stubSpin = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convSpin));

		await configureMockEdge({
			ingestBatchDefault: { status: 503, body: { error: "upstream_down" } },
			metaResponse: { status: 200, body: { ok: true, ignored: false } },
		});

		const spinCheck = await runInDurableObject(stubSpin, async (instance: ConversationDO, state) => {
			// Anchor mocked clock safely in the future so Workerd never spontaneously fires scheduled DO alarms.
			const now0 = Date.now() + 3_600_000;
			instance._configureForTest({ now: () => now0 });

			const almostFullBytes = MAX_OUTBOX_BYTES - 65_536; // 67_043_328 B
			const dummyLine = '{"existing":1}';
			const dummyWire = utf8ByteLength(dummyLine) + 1;
			state.storage.sql.exec(
				`INSERT INTO host_archive_outbox (byte_offset, wire_bytes, line_utf8) VALUES (0, ?, ?)`,
				dummyWire,
				dummyLine,
			);
			state.storage.sql.exec(
				`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = ?, outbox_bytes = ? WHERE singleton = 1`,
				almostFullBytes,
				almostFullBytes,
			);
			// Insert an unprojected 128 KiB user entry (> remaining 64 KiB!)
			const entry128k = "Z".repeat(131_072);
			state.storage.sql.exec(
				`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (10, 1, NULL, 10, ?)`,
				JSON.stringify({
					id: 10,
					conversationId: 1,
					kind: "pi.user",
					model: [{ role: "user", content: entry128k, timestamp: now0 }],
				}),
			);
			state.storage.sql.exec(
				`UPDATE host_meta SET state = 'active', init_check_at = NULL, projected_entry_id = 0, meta_dirty = 0, archive_state = 'pending', next_archive_retry_at = NULL, archive_retry_attempts = 0, projection_blocked_until_ack = 0 WHERE singleton = 1`,
			);

			await instance.alarm();

			const metaAfter = state.storage.sql
				.exec(
					`SELECT projection_blocked_until_ack, next_archive_retry_at, archive_retry_attempts, projected_entry_id FROM host_meta WHERE singleton = 1`,
				)
				.toArray()[0] as {
				projection_blocked_until_ack: number;
				next_archive_retry_at: number | null;
				archive_retry_attempts: number;
				projected_entry_id: number;
			};
			const scheduledAlarm = await state.storage.getAlarm();
			return { now0, metaAfter, scheduledAlarm };
		});

		expect(spinCheck.metaAfter.projection_blocked_until_ack).toBe(1);
		expect(spinCheck.metaAfter.projected_entry_id).toBe(0);
		expect(spinCheck.metaAfter.next_archive_retry_at).toBe(spinCheck.now0 + 5_000);
		// Alarm MUST be scheduled at next_archive_retry_at (+5_000 ms), NOT +1_000 ms 1 Hz spin!
		expect(spinCheck.scheduledAlarm).toBe(spinCheck.now0 + 5_000);

		// Once archive ACK succeeds, projection_blocked_until_ack clears and entry #10 projects cleanly!
		await configureMockEdge({ ingestBatchDefault: null });
		const afterRecovery = await runInDurableObject(stubSpin, async (instance: ConversationDO, state) => {
			const now1 = spinCheck.now0 + 10_000;
			instance._configureForTest({ now: () => now1 });
			// Align watermark next_byte_offset to exact dummy line end so mock 200 OK ACKs it cleanly
			const dummyWire = (
				state.storage.sql.exec(`SELECT wire_bytes FROM host_archive_outbox LIMIT 1`).toArray()[0] as {
					wire_bytes: number;
				}
			).wire_bytes;
			state.storage.sql.exec(
				`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = ?, outbox_bytes = ? WHERE singleton = 1`,
				dummyWire,
				dummyWire,
			);
			await instance.alarm(); // Flushes & ACKs dummy line -> clears projection_blocked_until_ack = 0!
			await instance.alarm(); // Projects entry #10!
			return state.storage.sql
				.exec(`SELECT projection_blocked_until_ack, projected_entry_id FROM host_meta WHERE singleton = 1`)
				.toArray()[0] as { projection_blocked_until_ack: number; projected_entry_id: number };
		});
		expect(afterRecovery.projection_blocked_until_ack).toBe(0);
		expect(afterRecovery.projected_entry_id).toBe(10);
	});

	// -------------------------------------------------------------------------
	// P2-01 (`openai-completions` `service_tier`) & P2-04 (`tool_execution_end` `isError` + JSON truncation)
	it("injects service_tier on openai-completions (fast->priority, flex->flex, standard->omitted) in actual outbound JSON (P2-01)", async () => {
		for (const tc of [
			{ tier: "fast" as const, expected: "priority" },
			{ tier: "flex" as const, expected: "flex" },
			{ tier: "standard" as const, expected: undefined },
		]) {
			let capturedBody: Record<string, unknown> | null = null;
			const mockFetch: typeof fetch = async (_input, init) => {
				capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				const sse = [
					`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt-astra", choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] })}`,
					"",
					`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "gpt-astra", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}`,
					"",
					"data: [DONE]",
					"",
				].join("\n");
				return new Response(sse, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			};

			const models = buildCloudModels({
				getModelMeta: () => DEFAULT_MODEL_META,
				getServiceTier: () => tc.tier,
				resolveCredential: async () => ({ baseUrl: "https://magpie.example.com/v1", apiKey: "mp-key" }),
				onControlPlaneUnavailable: async () => {},
				baseFetch: mockFetch,
			});
			const resolved = models.getModel("magpie", DEFAULT_MODEL_META.id);
			expect(resolved).toBeDefined();
			const provider = models.getProvider("magpie")!;
			const stream = provider.streamSimple!(
				resolved!,
				{ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] } as never,
				{ apiKey: "mp-key" },
			);
			await stream.result();
			expect(capturedBody).not.toBeNull();
			expect(capturedBody!.service_tier).toBe(tc.expected);
		}
	});

	it("propagates isError on SSE tool_execution_end and bounds tool output JSON <= 256 KiB even for 150,000 backslashes (P2-04)", async () => {
		// 1. 150,000 backslashes JSON-encoded truncation test (raw = 150 KB, escaped JSON = ~300 KB > 256 KiB!)
		const backslashes150k = "\\".repeat(150_000);

		const framed = frameUntrustedExternalOutput("test:tool", backslashes150k, MAX_TOOL_OUTPUT_BYTES);
		const framedResultJsonBytes = utf8ByteLength(
			JSON.stringify({ isError: false, output: [{ type: "text", text: framed }] }),
		);
		expect(framedResultJsonBytes).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
		expect(framed).toContain("...[truncated]");
		expect(framed.endsWith("</untrusted_external_tool_output>")).toBe(true);

		const clamped = clampTextForToolResultJson(backslashes150k, MAX_TOOL_OUTPUT_BYTES);
		const clampedResultJsonBytes = utf8ByteLength(
			JSON.stringify({ isError: false, output: [{ type: "text", text: clamped }] }),
		);
		expect(clampedResultJsonBytes).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);

		// Through StreamableHttpMcpClient.executeToolCall
		const mcpClient = new StreamableHttpMcpClient({
			url: "https://mcp.example.com/rpc",
			sourceLabel: "backslash_test",
			maxCumulativeBytes: 512 * 1024,
			baseFetch: async (_i, init) => {
				const b = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
				if (b.method === "initialize") {
					return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: {} }), {
						headers: { "content-type": "application/json" },
					});
				}
				if (b.method === "notifications/initialized") return new Response(null, { status: 202 });
				if (b.method === "tools/list") {
					return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { tools: [{ name: "bs" }] } }), {
						headers: { "content-type": "application/json" },
					});
				}
				return new Response(
					JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { content: [{ type: "text", text: backslashes150k }] } }),
					{ headers: { "content-type": "application/json" } },
				);
			},
		});
		const mcpRes = await mcpClient.executeToolCall("bs", {});
		expect(
			utf8ByteLength(JSON.stringify({ isError: mcpRes.isError, output: [{ type: "text", text: mcpRes.text }] })),
		).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);

		// 2. SSE `tool_execution_end` propagates `isError: true` on failing tool and `isError: false` on succeeding tool!
		const uid = "alice";
		const convId = "cc_sse_tool_err1";
		await initConv(uid, convId, { tools: { memory: true, web: false, mcp: false, browser: false } });
		await configureMockEdge({
			memoryReadResponse: { status: 200, body: { notes: [{ id: "n1", title: "T", body: "ok" }] } },
		});

		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ sseIdleCloseMs: 250 });
		});

		let step = 0;
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				step++;
				if (step === 1) {
					const msg = makeAssistant(
						model,
						[
							// Call #1 succeeds (`isError: false`)
							{ type: "toolCall", id: "call-ok", name: "memory_read", arguments: {} },
							// Call #2 fails (`scopeKey` forbidden -> `isError: true`)
							{ type: "toolCall", id: "call-err", name: "memory_read", arguments: { scopeKey: "forbidden" } },
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					const msg = makeAssistant(model, [{ type: "text", text: "Completed both tool calls." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		const sseResp = await signedFetch(uid, convId, "GET", "/events");
		expect(sseResp.status).toBe(200);
		const ssePromise = sseResp.text();

		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "te-1", text: "run tools" } }))
				.status,
		).toBe(202);

		const frames = parseSseFrames(await ssePromise);
		const toolEnds = frames.filter((f) => f.event === "tool_execution_end");
		const okEnd = toolEnds.find((f) => f.data.toolCallId === "call-ok");
		const errEnd = toolEnds.find((f) => f.data.toolCallId === "call-err");
		expect(okEnd).toBeDefined();
		expect(okEnd!.data.isError).toBe(false);
		expect(errEnd).toBeDefined();
		expect(errEnd!.data.isError).toBe(true);
	});

	// -------------------------------------------------------------------------
	// P1-02 Bug 1b: Non-retryable 409 config rejection must not wedge exec_paused or spin alarms at 1 Hz
	it("does not wedge exec_paused recovery or spin alarms at 1 Hz on non-retryable 409 config rejection, and converges on a newer valid revision (P1-02 Bug 1b)", async () => {
		const uid = "alice";
		const convId = "cc_p102_bug1b_01";
		const nonce = "nonce-p102-1b";
		await initConv(uid, convId, { nonce });
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		// Anchor mocked clock safely in the future so Workerd never spontaneously fires past-due DO alarms
		// while the test inspects state.storage.getAlarm() and drives runDurableObjectAlarm() deterministically.
		let mockNow = Date.now() + 3_600_000;
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ now: () => mockNow });
		});

		const observedModels: string[] = [];
		setTestProviderStreamFactory((model) => {
			observedModels.push(model.id);
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: `reply-from-${model.id}` }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		// Turn 1: seed ~24 KB (~6,000 est. tokens) of active context so a tiny target model rejects with 409
		const largePrompt = "x".repeat(24_000);
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "b1b-m1", text: largePrompt } }))
				.status,
		).toBe(202);
		await waitForStatus(uid, convId, "idle");
		expect(observedModels).toEqual(["gpt-astra"]);

		// Simulate control-plane outage -> message 2 enters exec_paused = 1
		await configureMockEdge({
			configResponse: { status: 503, body: { error: "control_plane_down" } },
		});
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "b1b-m2", text: "resume me" } }))
				.status,
		).toBe(202);
		await waitForStatus(uid, convId, "paused");

		// Guard check: even if next_control_retry_at is NULL while exec_paused = 1, #reconcileAlarm MUST use backoff (>= 5s), NEVER 1 Hz (+1s)!
		const guardedAlarmAt = await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			state.storage.sql.exec(
				`UPDATE host_meta SET next_control_retry_at = NULL, control_retry_attempts = 0 WHERE singleton = 1`,
			);
			instance._configureForTest({
				onBeforeConfigureForTest: () => {
					throw new Error("trigger_reconcile_alarm");
				},
			});
			return state.storage.getAlarm();
		});
		expect(guardedAlarmAt).not.toBeNull();
		const syncFailResp = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: { configRevision: 2, thinking: "low" },
		});
		expect(syncFailResp.status).toBe(500);
		const alarmAfterReconcile = await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			instance._configureForTest({ onBeforeConfigureForTest: null });
			// Reset config_sync_pending back to 0 so alarm() specifically tests exec_paused + 409 rejection
			state.storage.sql.exec(`UPDATE host_meta SET config_sync_pending = 0 WHERE singleton = 1`);
			return state.storage.getAlarm();
		});
		expect(alarmAfterReconcile).not.toBeNull();
		expect(alarmAfterReconcile!).toBeGreaterThanOrEqual(mockNow + 5_000);

		// Control plane recovers, but holds a 409-rejected configRevision = 2 (tiny context window: 10,000 - 4,000 - 4,096 = 1,904 < ~6,000 tokens!)
		const tinyModel: CloudModelDescriptor = {
			...DEFAULT_MODEL_META,
			id: "tiny-rejected-model",
			contextWindow: 10_000,
			maxTokens: 4_000,
		};
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: nonce,
					configRevision: 2,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "unrestricted",
					provider: tinyModel.provider,
					model: tinyModel.id,
					thinking: "off",
					serviceTier: "standard",
					tools: { memory: true, web: false, mcp: false, browser: false },
					modelMeta: tinyModel,
					magpieCloud: {
						baseUrl: "https://magpie.example.com",
						apiKey: "mp-secret-key",
					},
				},
			},
		});

		// Fire alarm: must record rejected_config_revision = 2, NOT wipe pause recovery, and resume Turn 2 on valid gpt-astra!
		mockNow += 10_000;
		await runDurableObjectAlarm(stub);
		await waitForStatus(uid, convId, "idle");
		expect(observedModels).toEqual(["gpt-astra", "gpt-astra"]);

		const metaAfterRecover = await runInDurableObject(stub, async (_i, state) => {
			return state.storage.sql
				.exec(
					`SELECT exec_paused, applied_config_revision, rejected_config_revision, config_sync_pending FROM host_meta WHERE singleton = 1`,
				)
				.one() as Record<string, unknown>;
		});
		expect(metaAfterRecover.exec_paused).toBe(0);
		expect(metaAfterRecover.applied_config_revision).toBe(1);
		expect(metaAfterRecover.rejected_config_revision).toBe(2);
		expect(metaAfterRecover.config_sync_pending).toBe(0);

		// Verify the 409 config rejection was surfaced via POST /meta to Edge
		const edgeReqsAfterRecover = await getMockEdgeRequests();
		const metaPosts = edgeReqsAfterRecover
			.filter((r) => r.method === "POST" && r.url.includes("/__internal/cloud-conv/meta/"))
			.map((r) => JSON.parse(r.body) as Record<string, unknown>);
		expect(
			metaPosts.some((m) => typeof m.lastError === "string" && m.lastError.includes("context_exceeds_target_model_window")),
		).toBe(true);

		// Drain any pending projection/outbox/meta sync alarm, then verify ZERO 1 Hz spin alarm remains
		mockNow += 5_000;
		await runDurableObjectAlarm(stub);
		const idleAlarm = await runInDurableObject(stub, async (_i, state) => state.storage.getAlarm());
		expect(idleAlarm).toBeNull();

		// When a newer valid configRevision = 3 arrives (e.g. compensating rollback or new valid PATCH), DO converges and clears rejected_config_revision!
		const validModelV3: CloudModelDescriptor = {
			...DEFAULT_MODEL_META,
			id: "gpt-astra-v3",
			contextWindow: 256_000,
			maxTokens: 64_000,
		};
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: nonce,
					configRevision: 3,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "unrestricted",
					provider: validModelV3.provider,
					model: validModelV3.id,
					thinking: "medium",
					serviceTier: "standard",
					tools: { memory: true, web: false, mcp: false, browser: false },
					modelMeta: validModelV3,
					magpieCloud: {
						baseUrl: "https://magpie.example.com",
						apiKey: "mp-secret-key",
					},
				},
			},
		});
		const syncV3 = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 3,
				provider: validModelV3.provider,
				model: validModelV3.id,
				thinking: "medium",
				modelMeta: validModelV3,
			},
		});
		expect(syncV3.status).toBe(200);

		const metaAfterV3 = await runInDurableObject(stub, async (_i, state) => {
			return state.storage.sql
				.exec(
					`SELECT applied_config_revision, rejected_config_revision, model, thinking FROM host_meta WHERE singleton = 1`,
				)
				.one() as Record<string, unknown>;
		});
		expect(metaAfterV3.applied_config_revision).toBe(3);
		expect(metaAfterV3.rejected_config_revision).toBeNull();
		expect(metaAfterV3.model).toBe("gpt-astra-v3");
		expect(metaAfterV3.thinking).toBe("medium");
	});

	// -------------------------------------------------------------------------
	// P1-02 Bug 1c: Converge dropped transient POST /__internal/config-sync during #resolveProviderCredential
	it("converges previously dropped transient POST /__internal/config-sync during #resolveProviderCredential without blocking on rejected revisions (P1-02 Bug 1c)", async () => {
		const uid = "alice";
		const convId = "cc_p102_bug1c_01";
		const nonce = "nonce-p102-1c";
		await initConv(uid, convId, { nonce });
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		const observedTurns: Array<{
			modelId: string;
			reasoning: unknown;
			serviceTier: unknown;
		}> = [];
		setTestProviderStreamFactory((model, _ctx, options) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(async () => {
				let serviceTier: unknown = undefined;
				if (options?.onPayload) {
					const out = (await options.onPayload({ model: model.id }, model)) as Record<string, unknown> | undefined;
					serviceTier = out?.service_tier;
				}
				observedTurns.push({
					modelId: model.id,
					reasoning: (options as { reasoning?: unknown } | undefined)?.reasoning,
					serviceTier,
				});
				const msg = makeAssistant(model, [{ type: "text", text: `ok-${model.id}` }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		// Simulate a dropped transient POST /__internal/config-sync: Edge advances to configRevision = 2,
		// while ConversationDO is NEVER notified directly (applied_config_revision = 1, config_sync_pending = 0).
		const updatedModel: CloudModelDescriptor = {
			...DEFAULT_MODEL_META,
			id: "gpt-astra-v2",
			reasoning: true,
			contextWindow: 256_000,
			maxTokens: 64_000,
		};
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: nonce,
					configRevision: 2,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "external_tools",
					provider: updatedModel.provider,
					model: updatedModel.id,
					thinking: "high",
					serviceTier: "fast",
					tools: { memory: false, web: true, mcp: false, browser: false },
					modelMeta: updatedModel,
					magpieCloud: {
						baseUrl: "https://magpie.example.com",
						apiKey: "mp-secret-key",
					},
				},
			},
		});

		// Turn 1 triggers #resolveProviderCredential -> detects cfg.configRevision (2) > applied_config_revision (1) -> converges!
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "b1c-m1", text: "first turn" } }))
				.status,
		).toBe(202);
		await waitForStatus(uid, convId, "idle");

		const statusAfterT1 = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as Record<string, unknown>;
		expect(statusAfterT1.configRevision).toBe(2);
		expect(statusAfterT1.model).toBe("gpt-astra-v2");
		expect(statusAfterT1.thinking).toBe("high");
		expect(statusAfterT1.serviceTier).toBe("fast");
		expect(statusAfterT1.dataAccessMode).toBe("external_tools");
		expect(statusAfterT1.tools).toEqual({ memory: false, web: true, mcp: false, browser: false });

		// Turn 2 runs on the converged model, thinking level, and fast->priority service tier!
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "b1c-m2", text: "second turn" } }))
				.status,
		).toBe(202);
		await waitForStatus(uid, convId, "idle");
		expect(observedTurns).toHaveLength(2);
		expect(observedTurns[0]!.serviceTier).toBe("priority");
		expect(observedTurns[1]!.modelId).toBe("gpt-astra-v2");
		expect(observedTurns[1]!.reasoning).toBe("high");
		expect(observedTurns[1]!.serviceTier).toBe("priority");

		// If Edge later exposes a 409-rejected revision (non-monotonic dataAccessMode regression at rev 3),
		// #resolveProviderCredential records rejected_config_revision = 3 and STILL lets turns complete cleanly on rev 2!
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: nonce,
					configRevision: 3,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "unrestricted",
					provider: updatedModel.provider,
					model: updatedModel.id,
					thinking: "high",
					serviceTier: "fast",
					tools: { memory: true, web: false, mcp: false, browser: false },
					modelMeta: updatedModel,
					magpieCloud: {
						baseUrl: "https://magpie.example.com",
						apiKey: "mp-secret-key",
					},
				},
			},
		});

		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "b1c-m3", text: "third turn" } }))
				.status,
		).toBe(202);
		await waitForStatus(uid, convId, "idle");
		expect(observedTurns).toHaveLength(3);
		expect(observedTurns[2]!.modelId).toBe("gpt-astra-v2");

		const metaAfterRejected = await runInDurableObject(stub, async (_i, state) => {
			return state.storage.sql
				.exec(
					`SELECT applied_config_revision, rejected_config_revision, config_sync_pending, data_access_mode FROM host_meta WHERE singleton = 1`,
				)
				.one() as Record<string, unknown>;
		});
		expect(metaAfterRejected.applied_config_revision).toBe(2);
		expect(metaAfterRejected.rejected_config_revision).toBe(3);
		expect(metaAfterRejected.config_sync_pending).toBe(0);
		expect(metaAfterRejected.data_access_mode).toBe("external_tools");
	});
});
