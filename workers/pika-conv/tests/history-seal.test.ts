import { env, runInDurableObject, SELF } from "cloudflare:test";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { ConversationId, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { deriveDoName, sha256Hex, signCloudConvHeaders } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import {
	evictedTo,
	historyCut,
	type HistoryBucket,
	historyPrefix,
	type Segment,
	segmentKey,
} from "../src/history.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import { encodeCanonicalExportEntryLine } from "../src/rescue.ts";
import type { CloudModelDescriptor, Env } from "../src/types.ts";

const typedEnv = env as unknown as Env;
const ENCODER = new TextEncoder();

const MODEL_META: CloudModelDescriptor = {
	id: "gpt-seal-h",
	name: "GPT Seal H",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
};

function makeAssistant(model: Model<Api>, text: string): AssistantMessage {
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
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

class Bucket implements HistoryBucket {
	m = new Map<string, Uint8Array>();
	gets = 0;
	down = false;
	onGet?: () => Promise<void> | void;

	async put(key: string, value: Uint8Array, opts: { sha256: string }) {
		if ((await sha256Hex(value)) !== opts.sha256) throw new Error("checksum");
		this.m.set(key, value.slice());
		return { size: value.byteLength };
	}

	async get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null> {
		this.gets++;
		if (this.down) throw new Error("R2 down");
		const v = this.m.get(key);
		await this.onGet?.();
		return v ? { arrayBuffer: async () => v.slice().buffer as ArrayBuffer } : null;
	}

	async list({ prefix }: { prefix: string; cursor?: string }) {
		const keys = [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort();
		return { objects: keys.map((key) => ({ key })), truncated: false };
	}

	async delete(keys: string[]) {
		for (const k of keys) this.m.delete(k);
	}
}

async function signedFetch(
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
	return SELF.fetch(
		`https://pika-conv.internal/u/${encodeURIComponent(uid)}/conversations/${convId}${actionPath}${opts?.query ? `?${opts.query}` : ""}`,
		{
			method,
			headers: {
				...headers,
				...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
			},
			...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
		},
	);
}

async function initConv(uid: string, convId: string, nonce = "nonce-seal-h1"): Promise<void> {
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
					model: "gpt-seal-h",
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

const dbOf = (state: DurableObjectState) =>
	new DurableObjectSqliteDatabase(state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0]);

function entryRecord(id: number, content: string): EntryRecord {
	return {
		id: id as EntryId,
		conversationId: 1 as ConversationId,
		kind: "pi.user",
		model: [{ role: "user", content, timestamp: 1_700_000_000_000 + id }],
	};
}

async function seedColdHistory(db: SqliteDatabase, prefix: string, bucket: Bucket): Promise<number> {
	await db.run(`DELETE FROM pi_entries`);
	for (let id = 1; id <= 9; id++) {
		await db.run(
			`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
			id,
			id,
			JSON.stringify(entryRecord(id, `old-${id}-${"x".repeat(120)}`)),
		);
	}
	await db.run(
		`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (10, 1, NULL, 10, ?)`,
		JSON.stringify(entryRecord(10, "kept tail")),
	);
	await db.run(
		`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (15, 1, 10, 15, ?)`,
		JSON.stringify(entryRecord(15, "compaction marker")),
	);
	const overhead = `{"type":"pi_entry","entry":`.length + 2;
	let n = 0;
	for (;;) {
		const top = await db.get<{ id: number | null }>(`SELECT MAX(last_id) AS id FROM host_history_segments`);
		const after = top?.id ?? 0;
		const cut = await historyCut(db);
		const sizes = await db.all<{ id: number; n: number }>(
			`SELECT id, octet_length(record) AS n FROM pi_entries WHERE conversation_id = 1 AND id > ? AND id < ? ORDER BY id`,
			after,
			cut,
		);
		if (sizes.length === 0) break;
		let total = 0;
		let take = 0;
		while (take < sizes.length && (take === 0 || total + sizes[take]!.n + overhead <= 600)) {
			total += sizes[take]!.n + overhead;
			take++;
		}
		const last = sizes[take - 1]!.id;
		const rows = await db.all<{ record: string }>(
			`SELECT record FROM pi_entries WHERE conversation_id = 1 AND id > ? AND id <= ? ORDER BY id`,
			after,
			last,
		);
		const body = ENCODER.encode(rows.map((r) => encodeCanonicalExportEntryLine(JSON.parse(r.record) as EntryRecord)).join(""));
		const sha256 = await sha256Hex(body);
		const s: Segment = {
			last_id: last,
			after_id: after,
			first_id: sizes[0]!.id,
			entry_count: rows.length,
			bytes: body.byteLength,
			sha256,
		};
		await bucket.put(segmentKey(prefix, s), body, { sha256 });
		await db.run(
			`INSERT INTO host_history_segments (last_id, after_id, first_id, entry_count, bytes, sha256) VALUES (?, ?, ?, ?, ?, ?)`,
			s.last_id,
			s.after_id,
			s.first_id,
			s.entry_count,
			s.bytes,
			s.sha256,
		);
		n++;
	}
	let border = await evictedTo(db);
	for (;;) {
		const s = await db.get<Segment>(`SELECT * FROM host_history_segments WHERE last_id > ? ORDER BY last_id LIMIT 1`, border);
		if (!s) break;
		await db.transaction(async (tx) => {
			await tx.run(`DELETE FROM pi_entries WHERE id > ? AND id <= ?`, s.after_id, s.last_id);
			await tx.run(`UPDATE host_meta SET history_evicted_to = ? WHERE singleton = 1`, s.last_id);
		});
		border = s.last_id;
	}
	return n;
}

async function statusOf(uid: string, convId: string): Promise<{ status: string; sealed: boolean; sealInProgress: boolean }> {
	const r = await signedFetch(uid, convId, "GET", "/status");
	return (await r.json()) as { status: string; sealed: boolean; sealInProgress: boolean };
}

/** A provider stream that settles only after the test releases it, polling from a DO-context timer. */
function useAbortDelayedStream(onStarted: () => void): { release: () => void } {
	let release = false;
	setTestProviderStreamFactory((model, _ctx, opts) => {
		const s = createAssistantMessageEventStream();
		onStarted();
		opts?.signal?.addEventListener("abort", () => {
			// The timer is created inside ConversationDO's own I/O context.
			const finish = () => {
				if (!release) {
					setTimeout(finish, 5);
					return;
				}
				const msg = makeAssistant(model, "aborted");
				s.push({ type: "error", reason: "aborted", error: msg });
				s.end(msg);
			};
			setTimeout(finish, 5);
		});
		return s;
	});
	return {
		release: () => {
			release = true;
		},
	};
}

async function waitForSealInProgress(uid: string, convId: string): Promise<void> {
	for (let i = 0; i < 80; i++) {
		const st = await statusOf(uid, convId);
		if (st.sealInProgress && !st.sealed) return;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error("seal did not become in progress");
}

describe("Seal bound, expiry, and repair behind a seal (0.13.0)", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
		setTestProviderStreamFactory(null);
	});

	it("answers 409 seal_history_too_large at 1,001 cold segments while the task still runs and the approval stays open", async () => {
		const uid = "alice";
		const convId = "cc_seal_bound_01";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		const nowMs = Date.now();
		await runInDurableObject(stub, async (_instance, state) => {
			const db = dbOf(state);
			await db.run(
				`INSERT INTO host_approvals (
					approval_id, intent_key, tool_name, normalized_args_json, frozen_policy_target_json,
					target_summary, replay_safety, bot_epoch, state, expires_at,
					external_receipt, exec_recovery, proj_rev, proj_dirty, last_result_json, created_at, updated_at
				) VALUES ('apr_bound', 'intent_bound', 'agent_spawn', '{}', '{"toolName":"agent_spawn"}', 'Spawn', 'safe', 1, 'open', ?, 0, 0, 1, 0, NULL, ?, ?)`,
				nowMs + 60_000,
				nowMs,
				nowMs,
			);
			await db.transaction(async (tx) => {
				for (let i = 1; i <= 1001; i++) {
					await tx.run(
						`INSERT INTO host_history_segments (last_id, after_id, first_id, entry_count, bytes, sha256) VALUES (?, ?, ?, 1, 1, ?)`,
						i * 10,
						(i - 1) * 10,
						(i - 1) * 10 + 1,
						"0".repeat(64),
					);
				}
				await tx.run(`UPDATE host_meta SET history_evicted_to = ? WHERE singleton = 1`, 1001 * 10);
			});
		});

		let started!: () => void;
		const turnStarted = new Promise<void>((r) => {
			started = r;
		});
		let releaseTurn = false;
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			started();
			const finish = () => {
				if (!releaseTurn) {
					setTimeout(finish, 5);
					return;
				}
				const msg = makeAssistant(model, "late");
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			};
			setTimeout(finish, 5);
			return s;
		});
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "bound-1", text: "keep running" } })).status,
		).toBe(202);
		await turnStarted;

		const seal = await signedFetch(uid, convId, "POST", "/__internal/seal");
		expect(seal.status).toBe(409);
		expect(await seal.json()).toMatchObject({
			error: "seal_history_too_large",
			coldSegments: 1001,
			limit: 1000,
		});

		const status = await statusOf(uid, convId);
		expect(status.sealed).toBe(false);
		expect(status.status).toBe("running");
		const withApprovals = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as {
			pendingApprovalsCount: number;
		};
		expect(withApprovals.pendingApprovalsCount).toBe(1);

		// Let the turn finish cleanly.
		releaseTurn = true;
		for (let i = 0; i < 100; i++) {
			if ((await statusOf(uid, convId)).status === "idle") break;
			await new Promise((r) => setTimeout(r, 10));
		}
		setTestProviderStreamFactory(null);

		// The bound is strictly above 1,000: 1,000 cold segments pass it and fail only on the missing object.
		const convBound = "cc_seal_bound_02";
		await initConv(uid, convBound);
		const stubBound = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convBound));
		await runInDurableObject(stubBound, async (_instance, state) => {
			const db = dbOf(state);
			await db.run(
				`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (20001, 1, NULL, 20001, ?)`,
				JSON.stringify(entryRecord(20001, "above the border")),
			);
			await db.transaction(async (tx) => {
				for (let i = 1; i <= 1000; i++) {
					await tx.run(
						`INSERT INTO host_history_segments (last_id, after_id, first_id, entry_count, bytes, sha256) VALUES (?, ?, ?, 1, 1, ?)`,
						i * 10,
						(i - 1) * 10,
						(i - 1) * 10 + 1,
						"0".repeat(64),
					);
				}
				await tx.run(`UPDATE host_meta SET history_evicted_to = ? WHERE singleton = 1`, 1000 * 10);
			});
		});
		const below = await signedFetch(uid, convBound, "POST", "/__internal/seal");
		expect(below.status).toBe(409);
		expect(await below.json()).toMatchObject({ error: "history_unavailable" });
	});

	it("opens admission again after a failed GET during seal and lets a waiting purge run", async () => {
		const uid = "alice";

		// Admission is open again after a failed GET: a new message is accepted.
		const convAdm = "cc_seal_getfail_01";
		const prefixAdm = historyPrefix(uid, convAdm);
		await initConv(uid, convAdm);
		const stubAdm = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convAdm));
		const bucketAdm = new Bucket();
		await runInDurableObject(stubAdm, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await seedColdHistory(db, prefixAdm, bucketAdm);
			instance._configureForTest({ historyBucket: bucketAdm });
		});
		bucketAdm.down = true;
		const failed = await signedFetch(uid, convAdm, "POST", "/__internal/seal");
		expect(failed.status).toBe(409);
		expect(await failed.json()).toMatchObject({ error: "history_unavailable" });
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			const finish = () => {
				const msg = makeAssistant(model, "ok");
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			};
			setTimeout(finish, 5);
			return s;
		});
		expect(
			(await signedFetch(uid, convAdm, "POST", "/messages", { body: { requestId: "after-fail", text: "hello" } })).status,
		).toBe(202);
		expect((await statusOf(uid, convAdm)).sealInProgress).toBe(false);
		setTestProviderStreamFactory(null);

		// A purge queued behind a seal that fails on a GET runs once the seal finishes.
		const convPurge = "cc_seal_getfail_02";
		const prefixPurge = historyPrefix(uid, convPurge);
		await initConv(uid, convPurge);
		const stubPurge = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convPurge));
		const bucketPurge = new Bucket();
		await runInDurableObject(stubPurge, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await seedColdHistory(db, prefixPurge, bucketPurge);
			instance._configureForTest({ historyBucket: bucketPurge });
		});
		bucketPurge.down = true;
		let started!: () => void;
		const turnStarted = new Promise<void>((r) => {
			started = r;
		});
		const streamGate = useAbortDelayedStream(started);
		expect(
			(await signedFetch(uid, convPurge, "POST", "/messages", { body: { requestId: "purge-1", text: "hold seal" } })).status,
		).toBe(202);
		await turnStarted;
		const sealPromise = signedFetch(uid, convPurge, "POST", "/__internal/seal");
		await waitForSealInProgress(uid, convPurge);
		const purgePromise = signedFetch(uid, convPurge, "POST", "/__internal/purge");
		streamGate.release();
		const seal = await sealPromise;
		expect(seal.status).toBe(409);
		expect(await seal.json()).toMatchObject({ error: "history_unavailable" });
		const purge = await purgePromise;
		expect(purge.status).toBe(200);
		expect((await signedFetch(uid, convPurge, "GET", "/status")).status).toBe(404);
		setTestProviderStreamFactory(null);
	});

	it("answers 409 seal_attempt_expired after slow GETs, opens admission again, and lets a waiting purge run", async () => {
		const uid = "alice";

		// A GET that takes the clock past sealExpiresAtMs answers seal_attempt_expired and opens admission.
		const convAdm = "cc_seal_expire_01";
		const prefixAdm = historyPrefix(uid, convAdm);
		await initConv(uid, convAdm);
		const doAdm = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convAdm));
		const bucketAdm = new Bucket();
		let clock = 1_000_000;
		bucketAdm.onGet = () => {
			clock += 500;
		};
		await runInDurableObject(doAdm, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await seedColdHistory(db, prefixAdm, bucketAdm);
			instance._configureForTest({ now: () => clock, historyBucket: bucketAdm });
		});
		const expired = await signedFetch(uid, convAdm, "POST", "/__internal/seal", {
			body: { sealExpiresAtMs: clock + 100 },
		});
		expect(expired.status).toBe(409);
		expect(await expired.json()).toMatchObject({ error: "seal_attempt_expired" });
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			const finish = () => {
				const msg = makeAssistant(model, "ok");
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			};
			setTimeout(finish, 5);
			return s;
		});
		expect(
			(await signedFetch(uid, convAdm, "POST", "/messages", { body: { requestId: "after-expiry", text: "hello" } })).status,
		).toBe(202);
		expect((await statusOf(uid, convAdm)).sealInProgress).toBe(false);
		setTestProviderStreamFactory(null);

		// A purge queued behind a seal that expires on a slow GET runs once the seal finishes.
		const convPurge = "cc_seal_expire_02";
		const prefixPurge = historyPrefix(uid, convPurge);
		await initConv(uid, convPurge);
		const doPurge = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convPurge));
		const bucketPurge = new Bucket();
		let clockPurge = 2_000_000;
		bucketPurge.onGet = () => {
			clockPurge += 500;
		};
		await runInDurableObject(doPurge, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await seedColdHistory(db, prefixPurge, bucketPurge);
			instance._configureForTest({ now: () => clockPurge, historyBucket: bucketPurge });
		});
		let started!: () => void;
		const turnStarted = new Promise<void>((r) => {
			started = r;
		});
		const streamGate = useAbortDelayedStream(started);
		expect(
			(await signedFetch(uid, convPurge, "POST", "/messages", { body: { requestId: "purge-exp", text: "hold seal" } })).status,
		).toBe(202);
		await turnStarted;
		const sealPromise = signedFetch(uid, convPurge, "POST", "/__internal/seal", {
			body: { sealExpiresAtMs: clockPurge + 100 },
		});
		await waitForSealInProgress(uid, convPurge);
		const purgePromise = signedFetch(uid, convPurge, "POST", "/__internal/purge");
		streamGate.release();
		const seal = await sealPromise;
		expect(seal.status).toBe(409);
		expect(await seal.json()).toMatchObject({ error: "seal_attempt_expired" });
		const purge = await purgePromise;
		expect(purge.status).toBe(200);
		expect((await signedFetch(uid, convPurge, "GET", "/status")).status).toBe(404);
		setTestProviderStreamFactory(null);
	});

	it("answers archive repair in progress while a seal is running instead of queueing and counting failures", async () => {
		const uid = "alice";
		const convId = "cc_repair_behind_seal";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await db.run(`DELETE FROM pi_entries`);
			for (let id = 1; id <= 5; id++) {
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
					id,
					id,
					JSON.stringify(entryRecord(id, `entry-${id}`)),
				);
			}
			await db.run(`UPDATE host_meta SET projected_entry_id = 0 WHERE singleton = 1`);
			instance._configureForTest({ historyBucket: new Bucket() });
		});

		let started!: () => void;
		const turnStarted = new Promise<void>((r) => {
			started = r;
		});
		const streamGate = useAbortDelayedStream(started);
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "repair-1", text: "hold seal" } })).status,
		).toBe(202);
		await turnStarted;
		let sealDone = false;
		const sealPromise = signedFetch(uid, convId, "POST", "/__internal/seal").then((r) => {
			sealDone = true;
			return r;
		});
		await waitForSealInProgress(uid, convId);

		const repair = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "1",
			body: { sessionId: `sess-${convId}`, archiveEpoch: 1 },
		});
		expect(repair.status).toBe(409);
		expect(await repair.json()).toMatchObject({ error: "archive_repair_in_progress" });
		expect(sealDone).toBe(false);

		streamGate.release();
		const seal = await sealPromise;
		expect(seal.status).toBe(200);
		const repairAfter = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "1",
			body: { sessionId: `sess-${convId}`, archiveEpoch: 1 },
		});
		expect(repairAfter.status).toBe(409);
		setTestProviderStreamFactory(null);
	});
});
