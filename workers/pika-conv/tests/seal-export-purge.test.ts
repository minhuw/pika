import { env, runInDurableObject, SELF } from "cloudflare:test";
import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveDoName, sha256Hex, signCloudConvHeaders } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { HistoryReader, historyPrefix } from "../src/history.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import { buildCanonicalExportBundle, rescueReadInbox, SchemaSkewError } from "../src/rescue.ts";
import type { CloudModelDescriptor, Env } from "../src/types.ts";

const typedEnv = env as unknown as Env;

const MODEL_META: CloudModelDescriptor = {
	id: "gpt-seal",
	name: "GPT Seal",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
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
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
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
	opts?: { body?: unknown; scopeExtra?: string },
): Promise<Response> {
	const headers = await signCloudConvHeaders(typedEnv, {
		dir: "e2c",
		uid,
		convId,
		method,
		relPath: actionPath,
		scopeExtra: opts?.scopeExtra,
	});
	return SELF.fetch(`https://pika-conv.internal/u/${encodeURIComponent(uid)}/conversations/${convId}${actionPath}`, {
		method,
		headers: {
			...headers,
			...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
		},
		...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
	});
}

async function initConv(uid: string, convId: string, nonce = "nonce-seal-1"): Promise<void> {
	await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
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
					provider: "magpie",
					model: "gpt-seal",
					tools: { memory: true, web: false, mcp: false, browser: false },
					modelMeta: MODEL_META,
					magpieCloud: { baseUrl: "https://magpie.example.com/v1", apiKey: "k" },
				},
			},
		}),
	});
	const r = await signedFetch(uid, convId, "POST", "/__internal/init", {
		scopeExtra: nonce,
		body: {
			uid,
			conversationId: convId,
			initNonce: nonce,
			sessionId: `sess-${convId}`,
			modelMeta: MODEL_META,
		},
	});
	expect(r.status).toBe(200);
}

describe("Lossless Seal, Export, SQLITE_FULL Base+Delta Rescue, and Bounded Purge", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
		setTestProviderStreamFactory(null);
	});

	afterEach(() => {
		setTestProviderStreamFactory(null);
	});

	it("seals an empty conversation with sealedEntryId = 0 and deterministic SHA-256", async () => {
		const uid = "alice";
		const convId = "cc_seal_empty_01";
		await initConv(uid, convId);

		const sealResp = await signedFetch(uid, convId, "POST", "/__internal/seal");
		expect(sealResp.status).toBe(200);
		const manifest = (await sealResp.json()) as {
			sealedEntryId: number;
			sealedEntryCount: number;
			sealedInboxCount: number;
			sealedSha256: string;
		};
		expect(manifest.sealedEntryId).toBe(0);
		expect(manifest.sealedEntryCount).toBe(0);
		expect(manifest.sealedInboxCount).toBe(0);
		expect(manifest.sealedSha256).toBe(await sha256Hex(""));

		const expResp = await signedFetch(uid, convId, "GET", "/export");
		expect(expResp.status).toBe(200);
		expect(expResp.headers.get("X-Pika-Export-Sealed-Entry-Id")).toBe("0");
		expect(expResp.headers.get("X-Pika-Export-Count")).toBe("0");
		expect(expResp.headers.get("X-Pika-Export-Sha256")).toBe(manifest.sealedSha256);
		expect(expResp.headers.get("X-Pika-Export-Incomplete")).toBeNull();
		expect(await expResp.text()).toBe("");
	});

	it("seals a running conversation preserving all 8 queued pi.inbox items, blocks post-seal writes, and exports exact NDJSON+SHA256", async () => {
		const uid = "alice";
		const convId = "cc_seal_lossless1";

		let streamReady!: () => void;
		const readyPromise = new Promise<void>((r) => {
			streamReady = r;
		});

		setTestProviderStreamFactory((model, _ctx, opts) => {
			const s = createAssistantMessageEventStream();
			streamReady();
			const onAbort = () => {
				const msg = makeAssistant(model, "partial before seal", "aborted");
				s.push({ type: "error", reason: "aborted", error: msg });
				s.end(msg);
			};
			if (opts?.signal?.aborted) onAbort();
			else opts?.signal?.addEventListener("abort", onAbort, { once: true });
			return s;
		});

		await initConv(uid, convId);

		// Submit active message + 8 queued messages
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "active-0", text: "active prompt" } }))
				.status,
		).toBe(202);
		await readyPromise;

		for (let i = 1; i <= 8; i++) {
			const r = await signedFetch(uid, convId, "POST", "/messages", {
				body: {
					requestId: `pending-${i}`,
					text: `preserved queued payload #${i}`,
					mode: i % 2 === 0 ? "steer" : "followUp",
				},
			});
			expect(r.status).toBe(202);
		}

		// Execute lossless seal
		const sealResp = await signedFetch(uid, convId, "POST", "/__internal/seal");
		expect(sealResp.status).toBe(200);
		const manifest = (await sealResp.json()) as {
			sealedEntryId: number;
			sealedEntryCount: number;
			sealedInboxCount: number;
			sealedSha256: string;
		};
		expect(manifest.sealedEntryId).toBeGreaterThan(0);
		expect(manifest.sealedEntryCount).toBeGreaterThanOrEqual(1);
		expect(manifest.sealedInboxCount).toBe(8);

		// Post-seal POST /messages MUST be rejected atomically with 409 conversation_sealed!
		const postAfterSeal = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "after-seal", text: "must reject" },
		});
		expect(postAfterSeal.status).toBe(409);
		expect((await postAfterSeal.json()) as { error: string }).toMatchObject({ error: "conversation_sealed" });

		// Post-seal alarm is cleanly cancelled (no projection/archive/control spin!)
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (_instance: ConversationDO, state) => {
			expect(await state.storage.getAlarm()).toBeNull();
		});

		// Export matches manifest verbatim including all 8 `cloud_pending_inbox` trailers!
		const expResp = await signedFetch(uid, convId, "GET", "/export");
		expect(expResp.status).toBe(200);
		expect(expResp.headers.get("X-Pika-Export-Incomplete")).toBeNull();
		expect(expResp.headers.get("X-Pika-Export-Sealed-Entry-Id")).toBe(String(manifest.sealedEntryId));
		expect(expResp.headers.get("X-Pika-Export-Count")).toBe(
			String(manifest.sealedEntryCount + manifest.sealedInboxCount),
		);
		expect(expResp.headers.get("X-Pika-Export-Sha256")).toBe(manifest.sealedSha256);

		const ndjson = await expResp.text();
		expect(await sha256Hex(ndjson)).toBe(manifest.sealedSha256);
		const parsedLines = ndjson
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { type: string; content?: string });
		const pendingTrailers = parsedLines.filter((l) => l.type === "cloud_pending_inbox");
		expect(pendingTrailers.length).toBe(8);
		for (let i = 1; i <= 8; i++) {
			expect(pendingTrailers.some((p) => p.content === `preserved queued payload #${i}`)).toBe(true);
		}
	});

	it("reconstructs pi.inbox base+deltas read-only under SQLITE_FULL rescue, emits Incomplete on corruption, and rejects newer schema skew", async () => {
		const uid = "alice";
		const convId = "cc_rescue_delta_1";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		await runInDurableObject(stub, async (_instance: ConversationDO, state) => {
			const db = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);

			// Inject a base revision + delta revision for pi.inbox directly in pi_document_revisions
			const docRow = await db.get<{ id: number }>(
				`SELECT id FROM pi_documents WHERE kind = 'pi.inbox' AND scope_kind = 'conversation' AND owner_id = 1`,
			);
			expect(docRow).toBeDefined();
			const docId = docRow!.id;
			const maxRev = await db.get<{ m: number }>(`SELECT COALESCE(MAX(seq), 0) AS m FROM pi_document_revisions WHERE document_id = ?`, docId);
			const baseSeq = (maxRev?.m ?? 0) + 10;
			await db.run(
				`INSERT INTO pi_document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, 'base', 1, ?)`,
				docId,
				baseSeq,
				JSON.stringify({ items: [{ id: 101, mode: "followUp", content: "base-msg", onAbort: "keep" }] }),
			);
			await db.run(
				`INSERT INTO pi_document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, 'delta', 1, ?)`,
				docId,
				baseSeq + 1,
				JSON.stringify([["p", ["items"], 1, 0, [{ id: 102, mode: "steer", content: "delta-msg", onAbort: "keep" }]]]),
			);

			const rescued = await rescueReadInbox(db, 1);
			expect(rescued.incomplete).toBe(false);
			expect(rescued.items.length).toBe(2);
			expect((rescued.items[0] as { content: string }).content).toBe("base-msg");
			expect((rescued.items[1] as { content: string }).content).toBe("delta-msg");

			// Now simulate version boundary corruption -> incomplete = true -> X-Pika-Export-Incomplete: 1!
			await db.run(
				`INSERT INTO pi_document_revisions (document_id, seq, kind, version, content) VALUES (?, ?, 'delta', 99, '[]')`,
				docId,
				baseSeq + 2,
			);
			const history = new HistoryReader(db, undefined, historyPrefix(uid, convId));
			const broken = await buildCanonicalExportBundle(db, history);
			expect(broken.incomplete).toBe(true);

			// Simulate newer SQLite schema version skew -> SchemaSkewError!
			await db.run(`UPDATE pi_durable_schema SET version = 99 WHERE singleton = 1`);
			await expect(buildCanonicalExportBundle(db, history)).rejects.toBeInstanceOf(SchemaSkewError);
		});

		// Even with broken schema skew, POST /__internal/purge MUST succeed cleanly via deleteAll()!
		const purgeResp = await signedFetch(uid, convId, "POST", "/__internal/purge");
		expect(purgeResp.status).toBe(200);

		// Idempotent second purge on empty DO returns 200 OK
		const purgeAgain = await signedFetch(uid, convId, "POST", "/__internal/purge");
		expect(purgeAgain.status).toBe(200);

		// Status after purge is 404 and zero tables remain
		expect((await signedFetch(uid, convId, "GET", "/status")).status).toBe(404);
		await runInDurableObject(stub, async (_instance: ConversationDO, state) => {
			const tables = state.storage.sql
				.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
				.toArray();
			expect(tables.length).toBe(0);
			expect(await state.storage.getAlarm()).toBeNull();
		});
	});
});


describe("Seal barrier reconciliation status", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
		setTestProviderStreamFactory(null);
	});

	it("counts a seal that is queued behind another lifecycle operation as in progress on /status", async () => {
		const uid = "alice";
		const convId = "cc_seal_queued_status";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		let releaseRepair!: () => void;
		const repairGate = new Promise<void>((resolve) => {
			releaseRepair = resolve;
		});
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({
				onBeforeArchiveRepairForTest: async () => {
					await repairGate;
				},
			});
		});

		const repairPromise = signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "2",
			body: { sessionId: `sess-${convId}-v2`, archiveEpoch: 2 },
		});
		// Give the repair request a moment to enter the lifecycle queue and block.
		await new Promise((r) => setTimeout(r, 30));

		const sealPromise = signedFetch(uid, convId, "POST", "/__internal/seal");
		let sawQueued = false;
		for (let i = 0; i < 60; i++) {
			const mid = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
				sealed: boolean;
				sealInProgress: boolean;
				sealQueued: boolean;
			};
			if (mid.sealInProgress === true && mid.sealQueued === true && mid.sealed === false) {
				sawQueued = true;
				break;
			}
			await new Promise((r) => setTimeout(r, 15));
		}
		expect(sawQueued).toBe(true);

		releaseRepair();
		await repairPromise;
		const sealRes = await sealPromise;
		expect(sealRes.status).toBe(200);
		const post = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			sealed: boolean;
			sealInProgress: boolean;
			sealQueued: boolean;
		};
		expect(post.sealed).toBe(true);
		expect(post.sealInProgress).toBe(false);
		expect(post.sealQueued).toBe(false);
	});
});


describe("Seal attempt expiry", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
	});

	it("refuses a seal request whose attempt expiry has passed and still seals before it", async () => {
		const uid = "alice";
		const convId = "cc_seal_expired_attempt";
		await initConv(uid, convId);
		const expired = await signedFetch(uid, convId, "POST", "/__internal/seal", {
			body: { sealAttemptId: "attempt_old", sealExpiresAtMs: Date.now() - 1_000 },
		});
		expect(expired.status).toBe(409);
		expect(((await expired.json()) as { error: string }).error).toBe("seal_attempt_expired");
		const status = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as { sealed: boolean };
		expect(status.sealed).toBe(false);

		const ok = await signedFetch(uid, convId, "POST", "/__internal/seal", {
			body: { sealAttemptId: "attempt_new", sealExpiresAtMs: Date.now() + 30_000 },
		});
		expect(ok.status).toBe(200);
	});
});
