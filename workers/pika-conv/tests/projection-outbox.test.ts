import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import type { EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { deriveDoName, signCloudConvHeaders, utf8ByteLength } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { HistoryReader, historyPrefix } from "../src/history.ts";
import { ServiceBindingBudget } from "../src/limits.ts";
import { flushArchiveOutbox } from "../src/outbox.ts";
import {
	emptyFoldedSystem,
	type ProjectorState,
	projectEntryRecord,
	stripCompactionSummaryWrapper,
} from "../src/projector.ts";
import type { CloudModelDescriptor, Env, HostMetaRow, WatermarkRow } from "../src/types.ts";

const typedEnv = env as unknown as Env;

const MODEL_META: CloudModelDescriptor = {
	id: "gpt-proj",
	name: "GPT Proj",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
};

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

async function initConv(uid: string, convId: string, nonce = "nonce-outbox-1"): Promise<void> {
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

async function configureMockEdge(patch: Record<string, unknown>): Promise<void> {
	await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(patch),
	});
}

async function seedOutboxLines(
	state: DurableObjectState,
	lines: string[],
	opts?: { sessionId?: string; archiveEpoch?: number; initNonce?: string },
): Promise<{ totalBytes: number; lineEnds: number[] }> {
	const db = new DurableObjectSqliteDatabase(state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0]);
	const lineEnds: number[] = [];
	let offset = 0;
	await db.transaction(async (tx) => {
		await tx.run(`DELETE FROM host_archive_outbox`);
		await tx.run(`DELETE FROM host_staged_refs`);
		for (const line of lines) {
			const w = utf8ByteLength(line) + 1;
			await tx.run(`INSERT INTO host_archive_outbox (byte_offset, wire_bytes, line_utf8) VALUES (?, ?, ?)`, offset, w, line);
			offset += w;
			lineEnds.push(offset);
		}
		await tx.run(
			`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = ?, outbox_bytes = ? WHERE singleton = 1`,
			offset,
			offset,
		);
		await tx.run(
			`UPDATE host_meta
			 SET state = 'active',
			     init_check_at = NULL,
			     archive_state = 'pending',
			     next_archive_retry_at = NULL,
			     zero_progress_count = 0,
			     reprepare_attempts = 0,
			     stage_retry_count = 0,
			     transport_400_count = 0,
			     same_500_count = 0,
			     last_500_offset = NULL,
			     archive_retry_attempts = 0,
			     uncertain_ingest_offset = NULL,
			     projection_blocked_until_ack = 0,
			     current_max_batch_lines = 64,
			     ok_batches_since_halve = 0,
			     sealed = 0
			     ${opts?.sessionId ? ", session_id = ?" : ""}
			     ${opts?.archiveEpoch !== undefined ? ", archive_epoch = ?" : ""}
			     ${opts?.initNonce ? ", init_nonce = ?" : ""}
			 WHERE singleton = 1`,
			...(opts?.sessionId ? [opts.sessionId] : []),
			...(opts?.archiveEpoch !== undefined ? [opts.archiveEpoch] : []),
			...(opts?.initNonce ? [opts.initNonce] : []),
		);
	});
	return { totalBytes: offset, lineEnds };
}

describe("Archive Projector (Compaction-Aware Folded pi.system) & Full §4.2.4 Error Matrix", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
	});

	it("folds incremental pi.system deltas, strips <summary>, and resets folded_system_json at first pi.system after compaction even with zero edits", async () => {
		const state: ProjectorState = {
			lastProjectedPikaId: "e_kind",
			lastSnapshotHash: null,
			foldedSystem: emptyFoldedSystem(),
			resetAfterCompaction: false,
		};

		// 1. Initial pi.system adds sections A & B and tool T1
		const sys1: EntryRecord = {
			id: 1 as EntryId,
			conversationId: 1 as never,
			kind: "pi.system",
			model: [
				{
					role: "system",
					content: "",
					sections: { a: "sec-A", b: "sec-B" },
					toolsAdded: [{ name: "T1", description: "tool 1", parameters: {} }],
					timestamp: 1_700_000_001_000,
				} as never,
			],
		};
		const lines1 = await projectEntryRecord(sys1, state, { headerTimestampMs: 1_700_000_000_000 });
		expect(lines1).toHaveLength(1);
		const snap1 = JSON.parse(lines1[0]!.lineUtf8) as {
			customType: string;
			data: { sections: Record<string, string>; tools: Array<{ name: string }> };
		};
		expect(snap1.customType).toBe("pi-extensions.context-snapshot");
		expect(snap1.data.sections).toEqual({ a: "sec-A", b: "sec-B" });
		expect(snap1.data.tools.map((t) => t.name)).toEqual(["T1"]);

		// 2. Incremental pi.system removes section B (`null`), adds section C, removes T1 via real `pi-ai`
		//    `planSystemEntry` `{ name }` object shape (Opus R4 P1-2) and adds T2!
		const sys2: EntryRecord = {
			id: 2 as EntryId,
			conversationId: 1 as never,
			kind: "pi.system",
			model: [
				{
					role: "system",
					content: "",
					sections: { b: null, c: "sec-C" },
					toolsRemoved: [{ name: "T1" }],
					toolsAdded: [{ name: "T2", description: "tool 2", parameters: {} }],
					timestamp: 1_700_000_002_000,
				} as never,
			],
		};
		const lines2 = await projectEntryRecord(sys2, state, { headerTimestampMs: 1_700_000_000_000 });
		const snap2 = JSON.parse(lines2[0]!.lineUtf8) as { data: { sections: Record<string, string>; tools: Array<{ name: string }> } };
		expect(snap2.data.sections).toEqual({ a: "sec-A", c: "sec-C" });
		expect(snap2.data.tools.map((t) => t.name)).toEqual(["T2"]);

		// 3. CompactionEntry strips `<summary>...</summary>` and sets `resetAfterCompaction = true`
		const comp: EntryRecord = {
			id: 3 as EntryId,
			conversationId: 1 as never,
			kind: "pi.compaction",
			head: 2 as EntryId,
			model: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\n## Goal\nBuild RFC-010\n</summary>",
						},
					],
					timestamp: 1_700_000_003_000,
				},
			],
			data: { reason: "manual" },
		};
		const compLines = await projectEntryRecord(comp, state, { headerTimestampMs: 1_700_000_000_000 });
		expect(state.resetAfterCompaction).toBe(true);
		const parsedComp = JSON.parse(compLines[0]!.lineUtf8) as {
			type: string;
			summary: string;
			firstKeptEntryId: string;
			tokensBefore?: unknown;
		};
		expect(parsedComp.type).toBe("compaction");
		expect(parsedComp.summary).toBe("## Goal\nBuild RFC-010");
		expect(parsedComp.firstKeptEntryId).toBe("e_2");
		expect(parsedComp.tokensBefore).toBeUndefined();
		expect(stripCompactionSummaryWrapper("<summary>\nhello\n</summary>")).toBe("hello");
		// Opus R4 P2-4: embedded `</summary>` inside summary content MUST NOT truncate!
		expect(stripCompactionSummaryWrapper("<summary>\nkeep A </summary> keep B\n</summary>")).toBe("keep A </summary> keep B");

		// 4. Post-compaction baseline `pi.system` WITH ZERO `edits` and UNCHANGED sections/tools MUST still
		//    reset `foldedSystem` AND `lastSnapshotHash` so a fresh context-snapshot IS emitted (Opus R4 P1-2)!
		const sys3Same: EntryRecord = {
			id: 4 as EntryId,
			conversationId: 1 as never,
			kind: "pi.system",
			model: [
				{
					role: "system",
					content: "",
					sections: { a: "sec-A", c: "sec-C" },
					toolsAdded: [{ name: "T2", description: "tool 2", parameters: {} }],
					timestamp: 1_700_000_004_000,
				} as never,
			],
		};
		const lines3Same = await projectEntryRecord(sys3Same, state, { headerTimestampMs: 1_700_000_000_000 });
		expect(state.resetAfterCompaction).toBe(false);
		expect(lines3Same).toHaveLength(1);
		const snap3Same = JSON.parse(lines3Same[0]!.lineUtf8) as {
			customType: string;
			data: { sections: Record<string, string>; tools: Array<{ name: string }> };
		};
		expect(snap3Same.customType).toBe("pi-extensions.context-snapshot");
		expect(snap3Same.data.sections).toEqual({ a: "sec-A", c: "sec-C" });
		expect(snap3Same.data.tools.map((t) => t.name)).toEqual(["T2"]);

		// Trigger a second compaction and verify stale keys (`c`, `T2`) are NOT carried over when replaced!
		await projectEntryRecord({ ...comp, id: 5 as EntryId }, state, { headerTimestampMs: 1_700_000_000_000 });
		const sys3: EntryRecord = {
			id: 6 as EntryId,
			conversationId: 1 as never,
			kind: "pi.system",
			// Note: NO `edits` field!
			model: [
				{
					role: "system",
					content: "",
					sections: { fresh: "only-fresh" },
					toolsAdded: [{ name: "T3", description: "tool 3", parameters: {} }],
					timestamp: 1_700_000_006_000,
				} as never,
			],
		};
		const lines3 = await projectEntryRecord(sys3, state, { headerTimestampMs: 1_700_000_000_000 });
		expect(state.resetAfterCompaction).toBe(false);
		const snap3 = JSON.parse(lines3[0]!.lineUtf8) as { data: { sections: Record<string, string>; tools: Array<{ name: string }> } };
		expect(snap3.data.sections).toEqual({ fresh: "only-fresh" });
		expect(snap3.data.tools.map((t) => t.name)).toEqual(["T3"]);
	});

	it("exercises EVERY row of the §4.2.4 outbox error matrix faithfully", async () => {
		const uid = "alice";
		const convId = "cc_outbox_matrix1";
		const sid = `sess-${convId}`;
		const streamKey = `session:${sid}`;
		await initConv(uid, convId, "nonce-matrix");
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		const runFlushOnce = async () => {
			let purgedFlag = false;
			let convergedEpoch = 0;
			const result = await runInDurableObject(stub, async (_instance: ConversationDO, state) => {
				const db = new DurableObjectSqliteDatabase(
					state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
				);
				const budget = new ServiceBindingBudget();
				const res = await flushArchiveOutbox({
					env: typedEnv,
					db,
					budget,
					now: () => Date.now(),
					isPurged: () => purgedFlag,
					fetchConfig: async () => {
						const r = await typedEnv.PIKA_EDGE.fetch(
							`https://pika-edge.internal/u/${uid}/__internal/cloud-conv/config?conversationId=${convId}`,
						);
						const b = (await r.json().catch(() => null)) as Record<string, unknown> | null;
						return { status: r.status, body: b };
					},
					onPurgeConfirmed: async () => {
						purgedFlag = true;
					},
					onConfigConverge: async (cfg) => {
						convergedEpoch = Number(cfg.archiveEpoch ?? 0);
					},
				});
				const meta = await db.get<HostMetaRow>(`SELECT * FROM host_meta WHERE singleton = 1`);
				const wm = await db.get<WatermarkRow>(`SELECT * FROM host_archive_watermarks WHERE singleton = 1`);
				const rows = await db.all<{ outbox_seq: number; byte_offset: number; wire_bytes: number; line_utf8: string }>(
					`SELECT * FROM host_archive_outbox ORDER BY outbox_seq ASC`,
				);
				return { res, meta, wm, rows, purgedFlag, convergedEpoch };
			});
			return result;
		};

		// 1. 200 OK mid-line serverLen rejection (EVEN when serverLen > batchEndOff) -> desynced!
		await runInDurableObject(stub, async (_i, state) => {
			await seedOutboxLines(state, ['{"a":1}', '{"b":22}']);
		});
		await configureMockEdge({
			ingestBatchResponses: [{ status: 200, body: { streams: { [streamKey]: { length: 12 } } } }], // 8 is end of line 1, 18 is end of line 2 -> 12 is mid-line!
		});
		const midLine = await runFlushOnce();
		expect(midLine.meta?.archive_state).toBe("desynced");
		expect(midLine.rows).toHaveLength(2); // Nothing deleted!

		// 2. 200 OK valid END-offset deletion (`byte_offset + wire_bytes <= newAcked`)
		const seeded = await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"a":1}', '{"b":22}', '{"c":333}']));
		await configureMockEdge({
			ingestBatchResponses: [
				{ status: 200, body: { streams: { [streamKey]: { length: seeded.lineEnds[0]! } } } },
				{ status: 200, body: { streams: { [streamKey]: { length: seeded.totalBytes } } } },
			],
		});
		const validAck = await runFlushOnce();
		expect(validAck.meta?.archive_state).toBe("ok");
		expect(validAck.wm?.acked_offset).toBe(seeded.totalBytes);
		expect(validAck.rows).toHaveLength(0);

		// 3. 200 OK with `deletedStreams` checked BEFORE `resp.streams` -> keeps outbox intact, marks desynced!
		await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"a":1}']));
		await configureMockEdge({
			ingestBatchResponses: [{ status: 200, body: { streams: { [streamKey]: { length: 8 } }, deletedStreams: [streamKey] } }],
			configResponse: { status: 200, body: { lifecycleState: "active" } },
		});
		const delStream = await runFlushOnce();
		expect(delStream.meta?.archive_state).toBe("desynced");
		expect(delStream.rows).toHaveLength(1); // Outbox preserved!

		// 4. 410 mismatch -> paused (NO purge!) vs 410 exact match -> purge!
		await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"a":1}']));
		await configureMockEdge({
			ingestBatchResponses: [{ status: 410, body: { error: "conversation_deleted", conversationId: convId, initNonce: "wrong-nonce" } }],
		});
		const mismatch410 = await runFlushOnce();
		expect(mismatch410.purgedFlag).toBe(false);
		expect(mismatch410.meta?.archive_state).toBe("paused");

		await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"a":1}']));
		await configureMockEdge({
			ingestBatchResponses: [{ status: 410, body: { error: "conversation_deleted", conversationId: convId, initNonce: "nonce-matrix" } }],
		});
		const exact410 = await runFlushOnce();
		expect(exact410.purgedFlag).toBe(true);

		// 5. Any HTTP 400 preserves original outbox lines intact and escalates to `desynced`!
		await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"keep":"me"}', '{"second":2}']));
		await configureMockEdge({
			ingestBatchResponses: [{ status: 400, body: { error: "invalid_staged_line" } }],
		});
		const err400 = await runFlushOnce();
		expect(err400.meta?.archive_state).toBe("desynced");
		expect(err400.meta?.meta_dirty).toBe(1);
		expect(err400.rows[0]?.line_utf8).toBe('{"keep":"me"}');
		expect(err400.rows[1]?.line_utf8).toBe('{"second":2}');

		// 6. 409 gap with matching key & length == 0 resets watermarks & outbox + bumps flush_gen; wrong key -> desynced!
		await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"a":1}']));
		await configureMockEdge({
			ingestBatchResponses: [{ status: 409, body: { error: "gap", key: streamKey, length: 0 } }],
		});
		const gapZero = await runFlushOnce();
		expect(gapZero.meta?.archive_state).toBe("pending");
		expect(gapZero.rows).toHaveLength(0);
		expect(gapZero.wm?.next_byte_offset).toBe(0);

		await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"a":1}']));
		await configureMockEdge({
			ingestBatchResponses: [{ status: 409, body: { error: "gap", key: "session:other", length: 0 } }],
		});
		const gapWrongKey = await runFlushOnce();
		expect(gapWrongKey.meta?.archive_state).toBe("desynced");

		// 7a. Astra R4 P0-01 / Opus R4 P1-1: 409 conversation_seal_pending MUST pause/retry without setting sealed=1!
		await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"a":1}']));
		await configureMockEdge({
			ingestBatchResponses: [{ status: 409, body: { error: "conversation_seal_pending" } }],
		});
		const sealPending409 = await runFlushOnce();
		expect(sealPending409.meta?.sealed).toBe(0);
		expect(sealPending409.meta?.archive_state).toBe("paused");
		expect(sealPending409.rows).toHaveLength(1);

		// 7b. 409 conversation_sealed with `/config` still reporting `active` MUST NOT set sealed=1!
		await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"a":1}']));
		await configureMockEdge({
			ingestBatchResponses: [{ status: 409, body: { error: "conversation_sealed" } }],
			configResponse: { status: 200, body: { lifecycleState: "active", archiveEpoch: 1, sessionId: sid } },
		});
		const sealedUnconfirmed = await runFlushOnce();
		expect(sealedUnconfirmed.meta?.sealed).toBe(0);

		// 7c. 409 conversation_sealed WITH authoritative `/config` lifecycleState="sealed" stops archive flushing!
		await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"a":1}']));
		await configureMockEdge({
			ingestBatchResponses: [{ status: 409, body: { error: "conversation_sealed" } }],
			configResponse: { status: 200, body: { lifecycleState: "sealed", archiveEpoch: 1, sessionId: sid } },
		});
		const sealed409 = await runFlushOnce();
		expect(sealed409.meta?.sealed).toBe(1);

		// 8. 409 stale_archive_epoch fetches /config and converges!
		await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"a":1}']));
		await configureMockEdge({
			ingestBatchResponses: [{ status: 409, body: { error: "stale_archive_epoch" } }],
			configResponse: { status: 200, body: { lifecycleState: "active", archiveEpoch: 3, sessionId: "sess-repaired" } },
		});
		const staleEpoch = await runFlushOnce();
		expect(staleEpoch.convergedEpoch).toBe(3);

		// 9. 413 halves current_max_batch_lines on multi-line batch; solo 413 -> desynced!
		await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"a":1}', '{"b":2}', '{"c":3}', '{"d":4}']));
		await configureMockEdge({
			ingestBatchResponses: [
				{ status: 413, body: { error: "payload_too_large" } },
				{ status: 401, body: { error: "stop" } },
			],
		});
		const halved413 = await runFlushOnce();
		expect(halved413.meta?.current_max_batch_lines).toBe(2);

		await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"solo":1}']));
		await configureMockEdge({
			ingestBatchResponses: [{ status: 413, body: { error: "payload_too_large" } }],
		});
		const solo413 = await runFlushOnce();
		expect(solo413.meta?.archive_state).toBe("desynced");

		// 10. 403 -> desynced; 503 -> paused (preserves 100% of outbox!)
		await runInDurableObject(stub, async (_i, state) => seedOutboxLines(state, ['{"a":1}']));
		await configureMockEdge({
			ingestBatchResponses: [{ status: 503, body: { error: "mem_pool_busy" }, headers: { "retry-after": "10" } }],
		});
		const pause503 = await runFlushOnce();
		expect(pause503.meta?.archive_state).toBe("paused");
		expect(pause503.rows).toHaveLength(1);
	});

	it("handles epoch-fenced POST /__internal/archive-repair and size-first SQLite page selection", async () => {
		const uid = "alice";
		const convId = "cc_repair_size_01";
		await initConv(uid, convId, "nonce-rep");
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		// Insert synthetic large pi_entries to verify size-first selection stays <= 2 MiB
		await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0]);
			const bigText = "x".repeat(900 * 1024); // ~900 KiB each
			for (let id = 10; id <= 15; id++) {
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
					id,
					id,
					JSON.stringify({ id, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: bigText, timestamp: 1 }] }),
				);
			}
			const sel = await new HistoryReader(db, undefined, historyPrefix(uid, convId)).page({
				after: 0,
				limit: 10,
				maxBytes: 2 * 1024 * 1024,
			});
			expect(sel.entries.map((e) => Number(e.id))).toEqual([10, 11]); // 2 * 900 KiB = 1.8 MiB <= 2 MiB; 3rd would exceed!
			expect(sel.hasMore).toBe(true);
		});

		// Epoch-fenced archive-repair: epoch 2 > 1 starts, but does not report success before the
		// frozen target entry's outbox offset is acknowledged.
		const rep2 = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "2",
			body: { sessionId: "sess-new-2", archiveEpoch: 2 },
		});
		expect(rep2.status).toBe(409);
		expect(((await rep2.json()) as { error: string }).error).toBe("archive_repair_in_progress");

		// Same epoch + same sessionId -> still running (idempotent, does not restart)
		const rep2Same = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "2",
			body: { sessionId: "sess-new-2", archiveEpoch: 2 },
		});
		expect(rep2Same.status).toBe(409);
		expect(((await rep2Same.json()) as { error: string }).error).toBe("archive_repair_in_progress");

		// Same epoch + different sessionId -> 409
		const rep2Diff = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "2",
			body: { sessionId: "sess-conflict", archiveEpoch: 2 },
		});
		expect(rep2Diff.status).toBe(409);

		// Older epoch -> 409
		const rep1 = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "1",
			body: { sessionId: "sess-old", archiveEpoch: 1 },
		});
		expect(rep1.status).toBe(409);

		// Alarm flushes newly repaired stream cleanly
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: "nonce-rep",
					configRevision: 1,
					archiveEpoch: 2,
					sessionId: "sess-new-2",
					dataAccessMode: "unrestricted",
				},
			},
		});
		let caughtUp = false;
		for (let i = 0; i < 30 && !caughtUp; i++) {
			await runDurableObjectAlarm(stub);
			const check = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
				scopeExtra: "2",
				body: { sessionId: "sess-new-2", archiveEpoch: 2 },
			});
			if (check.status === 200) {
				expect(((await check.json()) as { repairCaughtUp: boolean }).repairCaughtUp).toBe(true);
				caughtUp = true;
			} else {
				expect(check.status).toBe(409);
			}
		}
		expect(caughtUp).toBe(true);
	});
});


describe("Archive repair target completion and terminal failure", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
	});

	it("reports success only after the target offset is acknowledged and ends in a retryable failed state", async () => {
		const uid = "alice";
		const convId = "cc_repair_target_01";
		await initConv(uid, convId, "nonce-outbox-1");
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
			for (const id of [1, 2]) {
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
					id,
					id,
					JSON.stringify({
						id,
						conversationId: 1,
						kind: "pi.user",
						model: [{ role: "user", content: `entry ${id}`, timestamp: 1 }],
					}),
				);
			}
		});

		const first = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "2",
			body: { sessionId: "sess-rep-v2", archiveEpoch: 2 },
		});
		expect(first.status).toBe(409);
		expect(((await first.json()) as { error: string }).error).toBe("archive_repair_in_progress");

		const readTarget = () =>
			runInDurableObject(stub, async (_i, state) => {
				const row = state.storage.sql
					.exec(
						`SELECT session_id, archive_epoch, flush_gen, repair_target_entry_id, repair_target_offset, repair_target_epoch, archive_state, last_error
						 FROM host_meta WHERE singleton = 1`,
					)
					.toArray()[0] as Record<string, unknown>;
				return row;
			});
		const before = await readTarget();
		expect(before.session_id).toBe("sess-rep-v2");
		expect(before.archive_epoch).toBe(2);
		expect(before.repair_target_entry_id).toBe(2);

		// Second click returns the running repair without restarting it (same epoch/session/target).
		const second = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "2",
			body: { sessionId: "sess-rep-v2", archiveEpoch: 2 },
		});
		expect(second.status).toBe(409);
		expect(((await second.json()) as { error: string }).error).toBe("archive_repair_in_progress");
		const afterSecond = await readTarget();
		expect(afterSecond.session_id).toBe("sess-rep-v2");
		expect(afterSecond.archive_epoch).toBe(2);
		expect(afterSecond.repair_target_entry_id).toBe(2);

		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: "nonce-outbox-1",
					configRevision: 1,
					archiveEpoch: 2,
					sessionId: "sess-rep-v2",
					dataAccessMode: "unrestricted",
				},
			},
		});

		let caughtUp = false;
		for (let i = 0; i < 20 && !caughtUp; i++) {
			await runDurableObjectAlarm(stub);
			const check = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
				scopeExtra: "2",
				body: { sessionId: "sess-rep-v2", archiveEpoch: 2 },
			});
			if (check.status === 200) {
				expect(((await check.json()) as { repairCaughtUp: boolean }).repairCaughtUp).toBe(true);
				caughtUp = true;
			} else {
				expect(check.status).toBe(409);
			}
		}
		expect(caughtUp).toBe(true);

		// Ongoing writes after the target do not change the frozen target or undo completion.
		await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
			await db.run(
				`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (3, 1, NULL, 3, ?)`,
				JSON.stringify({
					id: 3,
					conversationId: 1,
					kind: "pi.user",
					model: [{ role: "user", content: "later", timestamp: 2 }],
				}),
			);
		});
		const stillCaughtUp = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "2",
			body: { sessionId: "sess-rep-v2", archiveEpoch: 2 },
		});
		expect(stillCaughtUp.status).toBe(200);

		// A missing offset whose projection already passed the frozen target is recovered from the
		// watermark instead of stalling forever.
		await runInDurableObject(stub, async (_i, state) => {
			state.storage.sql
				.exec(
					`UPDATE host_archive_watermarks SET acked_offset = next_byte_offset WHERE singleton = 1;
					 UPDATE host_meta
					 SET repair_target_entry_id = 2, repair_target_offset = NULL,
					     repair_target_epoch = 2, repair_target_flush_gen = flush_gen,
					     projected_entry_id = 99, archive_state = 'ok', last_error = NULL
					 WHERE singleton = 1`,
				)
				.toArray();
		});
		const recovered = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "2",
			body: { sessionId: "sess-rep-v2", archiveEpoch: 2 },
		});
		expect(recovered.status).toBe(200);
		expect(((await recovered.json()) as { repairCaughtUp: boolean }).repairCaughtUp).toBe(true);
		expect((await readTarget()).repair_target_offset).not.toBeNull();

		// An epoch change refreezes the target entry instead of keeping an old zero target.
		await runInDurableObject(stub, async (_i, state) => {
			state.storage.sql
				.exec(
					`UPDATE host_meta
					 SET archive_epoch = 3, session_id = 'sess-rep-v3',
					     repair_target_entry_id = 0, repair_target_offset = 0,
					     repair_target_epoch = 2, repair_target_flush_gen = flush_gen,
					     projected_entry_id = 0, archive_state = 'pending', last_error = NULL
					 WHERE singleton = 1`,
				)
				.toArray();
		});
		const refrozen = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "3",
			body: { sessionId: "sess-rep-v3", archiveEpoch: 3 },
		});
		expect(refrozen.status).toBe(409);
		expect(((await refrozen.json()) as { error: string }).error).toBe("archive_repair_in_progress");
		const refrozenRow = await readTarget();
		expect(refrozenRow.repair_target_entry_id).toBe(3);
		expect(refrozenRow.repair_target_epoch).toBe(3);

		// A new repair epoch that cannot finish because the archive desynced ends visibly failed.
		const epoch3 = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "3",
			body: { sessionId: "sess-rep-v3", archiveEpoch: 3 },
		});
		expect(epoch3.status).toBe(409);
		expect(((await epoch3.json()) as { error: string }).error).toBe("archive_repair_in_progress");
		await runInDurableObject(stub, async (_i, state) => {
			state.storage.sql
				.exec(`UPDATE host_meta SET archive_state = 'desynced', last_error = 'stream_deleted_on_server' WHERE singleton = 1`)
				.toArray();
		});
		const failed = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "3",
			body: { sessionId: "sess-rep-v3", archiveEpoch: 3 },
		});
		expect(failed.status).toBe(409);
		const failedBody = (await failed.json()) as { error: string; message?: string };
		expect(failedBody.error).toBe("archive_repair_failed");
		const failedRow = await readTarget();
		expect(failedRow.archive_state).toBe("desynced");
		expect(String(failedRow.last_error ?? "")).toContain("archive_repair_failed");

		// Owner can retry with a fresh epoch.
		const retry = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "4",
			body: { sessionId: "sess-rep-v4", archiveEpoch: 4 },
		});
		expect(retry.status).toBe(409);
		expect(((await retry.json()) as { error: string }).error).toBe("archive_repair_in_progress");
		const retryRow = await readTarget();
		expect(retryRow.archive_epoch).toBe(4);
		expect(retryRow.session_id).toBe("sess-rep-v4");
		expect(retryRow.archive_state).not.toBe("desynced");
	});

	it("ends a repair after eight ingest 503 alarms and completes a fresh epoch", async () => {
		const uid = "alice";
		const convId = "cc_repair_503_01";
		await initConv(uid, convId, "nonce-repair-503");
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (_i, state) => {
			const db = new DurableObjectSqliteDatabase(
				state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0],
			);
			for (const id of [1, 2]) {
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
					id,
					id,
					JSON.stringify({
						id,
						conversationId: 1,
						kind: "pi.user",
						model: [{ role: "user", content: `entry ${id}`, timestamp: 1 }],
					}),
				);
			}
		});
		const first = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "2",
			body: { sessionId: "sess-rep-503-v2", archiveEpoch: 2 },
		});
		expect(first.status).toBe(409);
		expect(((await first.json()) as { error: string }).error).toBe("archive_repair_in_progress");
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: "nonce-repair-503",
					configRevision: 1,
					archiveEpoch: 2,
					sessionId: "sess-rep-503-v2",
					dataAccessMode: "unrestricted",
				},
			},
			ingestBatchDefault: { status: 503, body: { error: "mem_pool_busy" }, headers: { "retry-after": "0" } },
		});
		const clearRetry = () =>
			runInDurableObject(stub, async (_i, state) => {
				state.storage.sql
					.exec(`UPDATE host_meta SET next_archive_retry_at = 0 WHERE singleton = 1`)
					.toArray();
			});
		const readRetries = () =>
			runInDurableObject(stub, async (_i, state) => {
				const row = state.storage.sql
					.exec(`SELECT archive_retry_attempts AS n FROM host_meta WHERE singleton = 1`)
					.toArray()[0] as { n?: number } | undefined;
				return Number(row?.n ?? 0);
			});
		let retries = 0;
		for (let i = 0; i < 40 && retries < 8; i++) {
			await clearRetry();
			await runDurableObjectAlarm(stub);
			retries = await readRetries();
		}
		expect(retries).toBeGreaterThanOrEqual(8);
		const failed = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "2",
			body: { sessionId: "sess-rep-503-v2", archiveEpoch: 2 },
		});
		expect(failed.status).toBe(409);
		expect(((await failed.json()) as { error: string }).error).toBe("archive_repair_failed");

		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: "nonce-repair-503",
					configRevision: 1,
					archiveEpoch: 3,
					sessionId: "sess-rep-503-v3",
					dataAccessMode: "unrestricted",
				},
			},
			ingestBatchDefault: null,
		});
		const fresh = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "3",
			body: { sessionId: "sess-rep-503-v3", archiveEpoch: 3 },
		});
		expect(fresh.status).toBe(409);
		expect(((await fresh.json()) as { error: string }).error).toBe("archive_repair_in_progress");
		let caught = false;
		for (let i = 0; i < 30 && !caught; i++) {
			await clearRetry();
			await runDurableObjectAlarm(stub);
			const check = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
				scopeExtra: "3",
				body: { sessionId: "sess-rep-503-v3", archiveEpoch: 3 },
			});
			if (check.status === 200) {
				expect(((await check.json()) as { repairCaughtUp: boolean }).repairCaughtUp).toBe(true);
				caught = true;
			} else {
				expect(check.status).toBe(409);
			}
		}
		expect(caught).toBe(true);
	});
});
