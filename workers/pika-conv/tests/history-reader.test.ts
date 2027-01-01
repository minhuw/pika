import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/chord/sqlite";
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
	HistoryReader,
	historyPrefix,
	type Segment,
	segmentKey,
} from "../src/history.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import {
	buildCanonicalExportBundle,
	computeCanonicalExportManifest,
	createCanonicalExportStream,
	encodeCanonicalExportEntryLine,
	normalizeEntryForWire,
	rescueReadEntriesPage,
} from "../src/rescue.ts";
import type { CloudModelDescriptor, Env } from "../src/types.ts";

const typedEnv = env as unknown as Env;
const ENCODER = new TextEncoder();

const MODEL_META: CloudModelDescriptor = {
	id: "gpt-hist",
	name: "GPT Hist",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
};

class Bucket implements HistoryBucket {
	m = new Map<string, Uint8Array>();
	puts = 0;
	gets = 0;
	lists = 0;
	onPut?: (when: "before" | "after") => Promise<void> | void;
	onGet?: () => Promise<void> | void;
	down = false;
	page = 2;

	clone(): Bucket {
		const b = new Bucket();
		b.m = new Map(this.m);
		return b;
	}

	async put(key: string, value: Uint8Array, opts: { sha256: string }): Promise<{ size: number } | null> {
		this.puts++;
		if (this.down) throw new Error("R2 down");
		if ((await sha256Hex(value)) !== opts.sha256) throw new Error("checksum");
		await this.onPut?.("before");
		this.m.set(key, value.slice());
		await this.onPut?.("after");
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
		this.lists++;
		if (this.down) throw new Error("R2 down");
		const keys = [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort();
		return { objects: keys.slice(0, this.page).map((key) => ({ key })), truncated: keys.length > this.page };
	}

	async delete(keys: string[]): Promise<void> {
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

async function initConv(uid: string, convId: string, nonce = "nonce-hist-1"): Promise<void> {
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
					model: "gpt-hist",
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

function useQuickReply(): void {
	setTestProviderStreamFactory((model: Model<Api>) => {
		const s = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const msg: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			};
			s.push({ type: "done", reason: "stop", message: msg });
			s.end(msg);
		});
		return s;
	});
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

/** Entries 1..24 plus the compaction cut at 25 and its marker at 30. */
const standardEntries = (): EntryRecord[] => {
	const list: EntryRecord[] = [];
	for (let id = 1; id <= 24; id++) list.push(entryRecord(id, `entry-${id}-${"x".repeat(60)}`));
	list.push(entryRecord(25, "kept tail entry"));
	list.push(entryRecord(30, "compaction marker"));
	return list;
};

async function seedEntries(db: SqliteExecutor, entries: EntryRecord[], cut = 25, marker = 30): Promise<void> {
	await db.run(`DELETE FROM pi_entries`);
	for (const entry of entries) {
		const head = Number(entry.id) === marker ? cut : null;
		await db.run(
			`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, ?, ?, ?)`,
			Number(entry.id),
			head,
			Number(entry.id),
			JSON.stringify(entry),
		);
	}
}

async function resetHistory(db: SqliteExecutor): Promise<void> {
	await db.run(`DELETE FROM pi_entries`);
	await db.run(`DELETE FROM host_history_segments`);
	await db.run(`UPDATE host_meta SET history_evicted_to = 0, history_evicting = 0, history_put_at = NULL WHERE singleton = 1`);
	await db.run(`DELETE FROM host_archive_outbox`);
	await db.run(`DELETE FROM host_staged_refs`);
	await db.run(`DELETE FROM host_entry_times`);
	await db.run(`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = 0, outbox_bytes = 0 WHERE singleton = 1`);
	await db.run(
		`UPDATE host_meta
		 SET projected_entry_id = 0, last_projected_pika_id = NULL, last_snapshot_hash = NULL,
		     folded_system_json = NULL, reset_system_after_compaction = 0, archive_state = 'ok',
		     repair_target_entry_id = NULL, repair_target_offset = NULL, repair_target_epoch = NULL,
		     repair_target_flush_gen = NULL, repair_target_project_failures = 0, last_error = NULL
		 WHERE singleton = 1`,
	);
}

/** Test-side segment writer: places the segments the reader will read. */
async function copyAll(db: SqliteDatabase, bucket: Bucket, prefix: string, target = 1024): Promise<number> {
	let n = 0;
	const overhead = `{"type":"pi_entry","entry":`.length + 2;
	for (;;) {
		const top = await db.get<{ id: number | null }>(`SELECT MAX(last_id) AS id FROM host_history_segments`);
		const after = top?.id ?? 0;
		const cut = await historyCut(db);
		const sizes = await db.all<{ id: number; n: number }>(
			`SELECT id, octet_length(record) AS n FROM pi_entries WHERE conversation_id = 1 AND id > ? AND id < ? ORDER BY id LIMIT 512`,
			after,
			cut,
		);
		if (sizes.length === 0) return n;
		let total = 0;
		let take = 0;
		while (take < sizes.length && (take === 0 || total + sizes[take]!.n + overhead <= target)) {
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
}

/** Simulates a committed deletion: removes the oldest segment's rows and moves the border with them. */
async function deleteOldest(db: SqliteDatabase, n = 1): Promise<number> {
	let deleted = 0;
	for (let i = 0; i < n; i++) {
		const border = await evictedTo(db);
		const s = await db.get<Segment>(
			`SELECT * FROM host_history_segments WHERE last_id > ? ORDER BY last_id LIMIT 1`,
			border,
		);
		if (!s) break;
		await db.transaction(async (tx) => {
			await tx.run(`DELETE FROM pi_entries WHERE id > ? AND id <= ?`, s.after_id, s.last_id);
			await tx.run(`UPDATE host_meta SET history_evicted_to = ? WHERE singleton = 1`, s.last_id);
		});
		deleted++;
	}
	return deleted;
}

function watched(db: SqliteDatabase, at: () => Promise<void>): SqliteDatabase {
	const wrap = (f: (...a: never[]) => Promise<unknown>) =>
		async (...a: never[]) => {
			await at();
			const r = await f.apply(db, a);
			await at();
			return r;
		};
	return new Proxy(db, {
		get: (o, p) => {
			if (p === "get" || p === "all" || p === "run" || p === "transaction") {
				return wrap((o as unknown as Record<string, (...a: never[]) => Promise<unknown>>)[p]!);
			}
			const v = (o as unknown as Record<string | symbol, unknown>)[p];
			return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(o) : v;
		},
	}) as SqliteDatabase;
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
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	const frame = buf.split("\n\n")[0] ?? "";
	let event = "";
	let data = "";
	for (const line of frame.split("\n")) {
		if (line.startsWith("event: ")) event = line.slice(7);
		else if (line.startsWith("data: ")) data += line.slice(6);
	}
	return { event, data: JSON.parse(data) as Record<string, unknown> };
}

describe("Old history reader (0.13.0)", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
		setTestProviderStreamFactory(null);
	});

	it("reads the same export bytes through rows and through segments placed by a helper, with 0, 1 and all segments deleted", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_01";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		await runInDurableObject(stub, async (_instance, state) => {
			const db = dbOf(state);
			await resetHistory(db);
			await seedEntries(db, standardEntries());
			const ref = await buildCanonicalExportBundle(db, new HistoryReader(db, undefined, prefix));
			expect(ref.sealedEntryCount).toBe(26);
			const refManifest = await computeCanonicalExportManifest(db, new HistoryReader(db, undefined, prefix));

			for (const deletions of [0, 1, 99]) {
				await resetHistory(db);
				await seedEntries(db, standardEntries());
				const bucket = new Bucket();
				const segments = await copyAll(db, bucket, prefix, 700);
				expect(segments).toBeGreaterThanOrEqual(2);
				const deleted = await deleteOldest(db, deletions);
				if (deletions === 99) expect(deleted).toBe(segments);

				const reader = new HistoryReader(db, bucket, prefix);
				const bundle = await buildCanonicalExportBundle(db, reader);
				expect(bundle.sealedSha256, `deletions=${deletions}`).toBe(ref.sealedSha256);
				expect(bundle.ndjson).toBe(ref.ndjson);
				expect(bundle.sealedEntryCount).toBe(ref.sealedEntryCount);
				expect(bundle.incomplete).toBe(false);

				const manifest = await computeCanonicalExportManifest(db, new HistoryReader(db, bucket, prefix));
				expect(manifest.sealedSha256).toBe(refManifest.sealedSha256);
				expect(manifest.sealedEntryId).toBe(refManifest.sealedEntryId);
				expect(manifest.sealedEntryCount).toBe(refManifest.sealedEntryCount);
				expect(manifest.incomplete).toBe(false);
			}
		});
	});

	it("gives the same bytes with a deletion at every await point in export, manifest and paging", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_02";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		await runInDurableObject(stub, async (_instance, state) => {
			const db = dbOf(state);
			await resetHistory(db);
			await seedEntries(db, standardEntries());
			const ids = (await db.all<{ id: number }>(`SELECT id FROM pi_entries ORDER BY id`)).map((r) => r.id);
			const ref = await buildCanonicalExportBundle(db, new HistoryReader(db, undefined, prefix));
			const refManifest = await computeCanonicalExportManifest(db, new HistoryReader(db, undefined, prefix));
			const refWire = new Map<number, string>();
			for (const entry of standardEntries()) {
				refWire.set(Number(entry.id), JSON.stringify(normalizeEntryForWire(entry)));
			}
			const expected = (order: number[]) => order.map((id) => `${id}:${refWire.get(id)}`);

			const walk = async (wdb: SqliteDatabase, b: Bucket, up: boolean, limit: number, start?: number) => {
				const got: string[] = [];
				let cursor = start;
				for (;;) {
					const p = await rescueReadEntriesPage(wdb, new HistoryReader(wdb, b, prefix), {
						...(up ? { afterId: cursor } : { beforeId: cursor }),
						limit,
						maxBytes: 2 << 20,
					});
					for (const item of p.entries) got.push(`${item.id}:${JSON.stringify(item)}`);
					if (!p.hasMore) return got;
					if (p.entries.length === 0) throw new Error("hasMore with an empty page");
					cursor = p.entries.at(-1)!.id;
				}
			};

			const everywhere = async (
				name: string,
				op: (watchedDb: SqliteDatabase, b: Bucket) => Promise<unknown>,
				check: (out: unknown) => void,
				counts: number[],
			) => {
				let points = 0;
				for (const n of counts) {
					for (let k = 0; ; k++) {
						await resetHistory(db);
						await seedEntries(db, standardEntries());
						const bucket = new Bucket();
						await copyAll(db, bucket, prefix, 700);
						let i = 0;
						let fired = false;
						const at = async () => {
							if (i++ === k) {
								fired = true;
								await deleteOldest(db, n);
							}
						};
						let out: unknown;
						let threw: unknown;
						try {
							out = await op(watched(db, at), bucket);
						} catch (err) {
							threw = err;
						}
						if (!fired) break;
						points++;
						if (threw) throw new Error(`${name}: threw ${String(threw)}`);
						check(out);
					}
				}
				expect(points, name).toBeGreaterThan(0);
			};

			await everywhere(
				"export",
				(wdb, b) => buildCanonicalExportBundle(wdb, new HistoryReader(wdb, b, prefix)),
				(out) => {
					const e = out as Awaited<ReturnType<typeof buildCanonicalExportBundle>>;
					expect(e.ndjson).toBe(ref.ndjson);
					expect(e.sealedSha256).toBe(ref.sealedSha256);
				},
				[1, 99],
			);

			await everywhere(
				"manifest",
				(wdb, b) => computeCanonicalExportManifest(wdb, new HistoryReader(wdb, b, prefix)),
				(out) => {
					const m = out as Awaited<ReturnType<typeof computeCanonicalExportManifest>>;
					expect(m.sealedSha256).toBe(refManifest.sealedSha256);
					expect(m.sealedEntryCount).toBe(refManifest.sealedEntryCount);
					expect(m.incomplete).toBe(false);
				},
				[1, 99],
			);

			for (const limit of [1, 7, 50]) {
				await everywhere(
					`pages down limit ${limit}`,
					(wdb, b) => walk(wdb, b, false, limit),
					(out) => expect(out).toEqual(expected([...ids].reverse())),
					limit === 1 ? [99] : [1, 99],
				);
				await everywhere(
					`pages up limit ${limit}`,
					(wdb, b) => walk(wdb, b, true, limit, 0),
					(out) => expect(out).toEqual(expected(ids)),
					limit === 1 ? [99] : [1, 99],
				);
			}
		});
	}, 60_000);

	it("reads every cursor in both directions with exact hasMore and at most one GET per page", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_03";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		await runInDurableObject(stub, async (_instance, state) => {
			const db = dbOf(state);
			const ids = standardEntries().map((e) => Number(e.id));
			for (const deletions of [0, 2, 99]) {
				await resetHistory(db);
				await seedEntries(db, standardEntries());
				const bucket = new Bucket();
				await copyAll(db, bucket, prefix, 700);
				await deleteOldest(db, deletions);
				const reader = new HistoryReader(db, bucket, prefix);
				let maxGets = 0;
				for (const limit of [1, 3, 50]) {
					for (const maxBytes of [1, 20000, 2 << 20]) {
						for (let c = 0; c <= ids.at(-1)! + 2; c++) {
							for (const up of [true, false]) {
								const before = bucket.gets;
								const p = await reader.page({
									...(up ? { after: c } : { before: c }),
									limit,
									maxBytes,
								});
								maxGets = Math.max(maxGets, bucket.gets - before);
								const want = up ? ids.filter((i) => i > c) : ids.filter((i) => i < c).reverse();
								expect(p.entries.map((e) => Number(e.id))).toEqual(want.slice(0, p.entries.length));
								expect(p.entries.length > 0).toBe(want.length > 0);
								expect(p.entries.length).toBeLessThanOrEqual(limit);
								expect(p.hasMore).toBe(want.length > p.entries.length);
							}
						}
					}
				}
				expect(maxGets).toBeLessThanOrEqual(1);
			}
		});
	}, 60_000);

	it("does not lose or duplicate an entry appended between the two reads of a page", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_04";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		await runInDurableObject(stub, async (_instance, state) => {
			const db = dbOf(state);
			const ids = standardEntries().map((e) => Number(e.id)).sort((a, b) => b - a);
			let points = 0;
			for (let k = 0; ; k++) {
				await resetHistory(db);
				await seedEntries(db, standardEntries());
				const bucket = new Bucket();
				await copyAll(db, bucket, prefix, 700);
				let nextId = 100_000;
				let i = 0;
				let fired = false;
				const wdb = watched(db, async () => {
					if (i++ === k) {
						fired = true;
						const id = nextId++;
						await db.run(
							`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, 1, ?)`,
							id,
							JSON.stringify(entryRecord(id, "late entry")),
						);
					}
				});
				const page = await rescueReadEntriesPage(wdb, new HistoryReader(wdb, bucket, prefix), {
					limit: 200,
					maxBytes: 2 << 20,
				});
				if (!fired) break;
				points++;
				expect(page.entries.filter((e) => e.id < 100_000).map((e) => e.id)).toEqual(ids);
				expect(page.hasMore).toBe(false);
			}
			expect(points).toBeGreaterThan(0);
		});
	});

	it("projects committed entries through the reader and gives the same lines with all old rows deleted first", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_05";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		const projectAll = async (count: number) => {
			for (let i = 0; i < count; i++) {
				await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
					scopeExtra: "1",
					body: { sessionId: `sess-${convId}`, archiveEpoch: 1 },
				});
			}
		};

		let refOutbox: unknown = [];
		let refProjected = 0;
		{
			await runInDurableObject(stub, async (_instance, state) => {
				const db = dbOf(state);
				await resetHistory(db);
				await seedEntries(db, standardEntries());
			});
			await projectAll(12);
			await runInDurableObject(stub, async (_instance, state) => {
				const db = dbOf(state);
				refOutbox = await db.all(`SELECT byte_offset, wire_bytes, line_utf8 FROM host_archive_outbox ORDER BY outbox_seq`);
				refProjected = (await db.get<{ projected_entry_id: number }>(`SELECT projected_entry_id FROM host_meta WHERE singleton = 1`))!.projected_entry_id;
			});
			expect(refProjected).toBe(30);
			expect((refOutbox as unknown[]).length).toBeGreaterThan(0);
		}

		const bucket = new Bucket();
		let segmentCount = 0;
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetHistory(db);
			await seedEntries(db, standardEntries());
			segmentCount = await copyAll(db, bucket, prefix, 700);
			expect(segmentCount).toBeGreaterThanOrEqual(2);
			await deleteOldest(db, 99);
			instance._configureForTest({ historyBucket: bucket });
		});
		await projectAll(12);
		await runInDurableObject(stub, async (_instance, state) => {
			const db = dbOf(state);
			const outbox = await db.all(`SELECT byte_offset, wire_bytes, line_utf8 FROM host_archive_outbox ORDER BY outbox_seq`);
			expect(outbox).toEqual(refOutbox);
			const meta = await db.get<{ projected_entry_id: number }>(`SELECT projected_entry_id FROM host_meta WHERE singleton = 1`);
			expect(meta?.projected_entry_id).toBe(30);
			// The reader keeps the last segment: one GET per segment, not one per four entries.
			expect(bucket.gets).toBeLessThanOrEqual(segmentCount);
		});
	});

	it("answers 503 for a failed GET in export pass 1 and paging, 409 for seal, breaks the pass 2 stream, and opens the newest page without R2", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_06";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetHistory(db);
			await seedEntries(db, standardEntries());
			await copyAll(db, bucket, prefix, 700);
			await deleteOldest(db, 99);
			instance._configureForTest({ historyBucket: bucket });
		});

		// The newest page needs no R2 and reports more below it.
		bucket.down = true;
		const newest = await signedFetch(uid, convId, "GET", "/messages", { query: "limit=2" });
		expect(newest.status).toBe(200);
		const newestJson = (await newest.json()) as { items: Array<{ id: number }>; hasMoreBefore: boolean };
		expect(newestJson.items.map((i) => i.id)).toEqual([25, 30]);
		expect(newestJson.hasMoreBefore).toBe(true);
		expect(bucket.gets).toBe(0);

		// Paging into the cold part fails loudly.
		const coldPage = await signedFetch(uid, convId, "GET", "/messages", { query: "beforeEntry=25&limit=2" });
		expect(coldPage.status).toBe(503);
		expect(await coldPage.json()).toMatchObject({ error: "history_unavailable" });

		// Export pass 1 fails before any headers.
		const exportFail = await signedFetch(uid, convId, "GET", "/export");
		expect(exportFail.status).toBe(503);
		expect(await exportFail.json()).toMatchObject({ error: "history_unavailable" });

		// Seal fails with 409 history_unavailable and leaves admission open: a new message is accepted.
		const sealFail = await signedFetch(uid, convId, "POST", "/__internal/seal");
		expect(sealFail.status).toBe(409);
		expect(await sealFail.json()).toMatchObject({ error: "history_unavailable" });
		useQuickReply();
		const afterFail = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "after-seal-fail", text: "hello" },
		});
		expect(afterFail.status).toBe(202);

		// Pass 2 breaks the stream.
		bucket.down = false;
		const okExport = await signedFetch(uid, convId, "GET", "/export");
		expect(okExport.status).toBe(200);
		bucket.down = true;
		await expect(okExport.text()).rejects.toThrow(/R2 down|GET failed/);
		bucket.down = false;

		// A missing object is loud too, never a shorter history.
		const firstSegment = await runInDurableObject(stub, async (_i, state) =>
			dbOf(state).get<Segment>(`SELECT * FROM host_history_segments ORDER BY last_id LIMIT 1`),
		);
		bucket.m.delete(segmentKey(prefix, firstSegment!));
		const missing = await signedFetch(uid, convId, "GET", "/export");
		expect(missing.status).toBe(503);
		expect(await missing.json()).toMatchObject({ error: "history_unavailable" });
	});

	it("backs off on a failed GET, outlives ten failed GETs, and fails the repair after eight missing segments", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_07";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		let clock = 1_000_000;

		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetHistory(db);
			await seedEntries(db, standardEntries());
			await copyAll(db, bucket, prefix, 700);
			await deleteOldest(db, 99);
			instance._configureForTest({ historyBucket: bucket, now: () => clock });
		});

		const repair = () =>
			signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
				scopeExtra: "1",
				body: { sessionId: `sess-${convId}`, archiveEpoch: 1 },
			});
		const meta = () =>
			runInDurableObject(stub, async (_i, state) => {
				const db = dbOf(state);
				const m = await db.get<{ repair_target_project_failures: number; projected_entry_id: number }>(
					`SELECT repair_target_project_failures, projected_entry_id FROM host_meta WHERE singleton = 1`,
				);
				const alarm = await state.storage.getAlarm();
				return { ...m!, alarm };
			});

		bucket.down = true;
		for (let i = 0; i < 10; i++) {
			const res = await repair();
			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({ error: "archive_repair_in_progress" });
		}
		let m = await meta();
		expect(m.repair_target_project_failures).toBe(0);
		expect(m.projected_entry_id).toBe(0);
		expect(m.alarm).not.toBeNull();
		expect(m.alarm!).toBeGreaterThanOrEqual(clock + 5_000);

		// The alarm respects the projector backoff: before the due time it makes no new GET.
		const getsBeforeAlarm = bucket.gets;
		const ran = await runDurableObjectAlarm(stub);
		expect(ran).toBe(true);
		expect(bucket.gets).toBe(getsBeforeAlarm);

		// A missing segment counts: eight failures end the repair visibly.
		bucket.down = false;
		const first = await runInDurableObject(stub, async (_i, state) =>
			dbOf(state).get<Segment>(`SELECT * FROM host_history_segments ORDER BY last_id LIMIT 1`),
		);
		bucket.m.delete(segmentKey(prefix, first!));
		let last: Response | undefined;
		for (let i = 0; i < 8; i++) last = await repair();
		expect(last!.status).toBe(409);
		expect(await last!.json()).toMatchObject({ error: "archive_repair_failed" });
		m = await meta();
		expect(m.repair_target_project_failures).toBeGreaterThanOrEqual(8);
	});

	it("gives an old 0.12.0 chat the ledger table and columns on the next open and keeps its export", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_08";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		let beforeSha = "";
		await runInDurableObject(stub, async (_instance, state) => {
			const db = dbOf(state);
			await resetHistory(db);
			await seedEntries(db, standardEntries());
			beforeSha = (await buildCanonicalExportBundle(db, new HistoryReader(db, undefined, prefix))).sealedSha256;
			// Simulate a 0.12.0 chat: no history table and no history columns.
			await db.exec(`DROP TABLE host_history_segments`);
			await db.exec(`ALTER TABLE host_meta DROP COLUMN history_evicted_to`);
			await db.exec(`ALTER TABLE host_meta DROP COLUMN history_evicting`);
			await db.exec(`ALTER TABLE host_meta DROP COLUMN history_put_at`);
		});

		// A fresh object (no schema-ensured cache) opens the chat: the ledger appears with defaults.
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ resetOpenHandlesForTest: true });
		});
		const repair = await signedFetch(uid, convId, "POST", "/__internal/archive-repair", {
			scopeExtra: "1",
			body: { sessionId: `sess-${convId}`, archiveEpoch: 1 },
		});
		expect(repair.status).toBe(409);

		await runInDurableObject(stub, async (_instance, state) => {
			const db = dbOf(state);
			const table = await db.get<{ name: string }>(
				`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_history_segments'`,
			);
			expect(table).toBeDefined();
			const cols = await db.all<{ name: string; dflt_value: string | null }>(`PRAGMA table_info(host_meta)`);
			const names = cols.map((c) => c.name);
			expect(names).toContain("history_evicted_to");
			expect(names).toContain("history_evicting");
			expect(names).toContain("history_put_at");
			const meta = await db.get<{ history_evicted_to: number; history_evicting: number; history_put_at: number | null }>(
				`SELECT history_evicted_to, history_evicting, history_put_at FROM host_meta WHERE singleton = 1`,
			);
			expect(meta).toEqual({ history_evicted_to: 0, history_evicting: 0, history_put_at: null });
			const after = await buildCanonicalExportBundle(db, new HistoryReader(db, undefined, prefix));
			expect(after.sealedSha256).toBe(beforeSha);
		});
	});

	it("reads the golden fixture bytes with quotes, line breaks, non-ASCII text and images, and fits target -1, target, +1 and one larger entry", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_09";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		const goldenLines = [
			'{"type":"pi_entry","entry":{"id":4,"conversationId":1,"kind":"pi.user","model":[{"role":"user","content":"Zażółć \\"gęślą\\" \\\\ jaźń\\n漢字 🙂\u2028\\u0000","timestamp":1767225600000}]}}',
			'{"type":"pi_entry","entry":{"id":11,"conversationId":1,"kind":"pi.tool-result","model":[{"role":"toolResult","toolCallId":"c1","content":[{"type":"text","text":"half \\ud83d and \\udc00"}]}]}}',
			'{"type":"pi_entry","entry":{"id":12,"conversationId":1,"kind":"x.keys","data":{"2":"two","10":"ten","b":1,"a":2,"-1":"no index","01":"no index"}}}',
			'{"type":"pi_entry","entry":{"id":13,"conversationId":1,"kind":"x.numbers","data":[0,0,1e+21,123456789012345680000,5e-324,0.1,9007199254740991,null,null]}}',
			'{"type":"pi_entry","entry":{"id":20,"conversationId":1,"kind":"pi.user","model":[{"role":"user","content":[{"type":"image","mimeType":"image/png","data":"iVBORw0KGgo="},{"type":"text","text":""}]}]}}',
		];
		const goldenBody = goldenLines.map((l) => `${l}\n`).join("");
		const goldenBytes = ENCODER.encode(goldenBody);
		const goldenSha = "89f4ce6abe8798aad1acceeac4f4f9734846efbc8994568cd2b6c85a9158f1d3";
		expect(goldenBytes.byteLength).toBe(886);
		expect(await sha256Hex(goldenBytes)).toBe(goldenSha);

		await runInDurableObject(stub, async (_instance, state) => {
			const db = dbOf(state);
			await resetHistory(db);
			const entries = [
				{ id: 4, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: 'Zażółć "gęślą" \\ jaźń\n漢字 🙂\u2028\u0000', timestamp: 1767225600000 }] },
				{ id: 11, conversationId: 1, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "half \ud83d and \udc00" }] }] },
				{ id: 12, conversationId: 1, kind: "x.keys", data: { b: 1, 10: "ten", 2: "two", a: 2, "-1": "no index", "01": "no index" } },
				{ id: 13, conversationId: 1, kind: "x.numbers", data: [-0, 0, 1e21, 123456789012345680000, 5e-324, 0.1, 9007199254740991, NaN, Infinity] },
				{ id: 20, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }, { type: "text", text: "" }] }], data: undefined },
				{ id: 30, conversationId: 1, kind: "pi.compaction", head: 30 },
			] as unknown as EntryRecord[];
			for (const e of entries) {
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, ?, ?, ?)`,
					Number(e.id),
					e.head !== undefined ? Number(e.head) : null,
					Number(e.id),
					JSON.stringify(e),
				);
			}
			const bucket = new Bucket();
			const segment: Segment = {
				last_id: 20,
				after_id: 0,
				first_id: 4,
				entry_count: 5,
				bytes: goldenBytes.byteLength,
				sha256: goldenSha,
			};
			await bucket.put(segmentKey(prefix, segment), goldenBytes, { sha256: goldenSha });
			await db.run(
				`INSERT INTO host_history_segments (last_id, after_id, first_id, entry_count, bytes, sha256) VALUES (?, ?, ?, ?, ?, ?)`,
				segment.last_id,
				segment.after_id,
				segment.first_id,
				segment.entry_count,
				segment.bytes,
				segment.sha256,
			);
			await deleteOldest(db, 1);

			const page = await new HistoryReader(db, bucket, prefix).page({ after: 0, limit: 9, maxBytes: 1e9 });
			expect(page.entries.map(encodeCanonicalExportEntryLine).join("")).toBe(goldenBody);
			expect(page.entries.map((e) => Number(e.id))).toEqual([4, 11, 12, 13, 20]);

			// Fitting on line bytes: target - 1, target, target + 1, and one entry larger than the target.
			const two = ENCODER.encode(`${goldenLines[0]}\n${goldenLines[1]}\n`).byteLength;
			const first = ENCODER.encode(`${goldenLines[0]}\n`).byteLength;
			const pairBody = ENCODER.encode(`${goldenLines[0]}\n${goldenLines[1]}\n`);
			const pair: Segment = {
				last_id: 11,
				after_id: 0,
				first_id: 4,
				entry_count: 2,
				bytes: two,
				sha256: await sha256Hex(pairBody),
			};
			await db.exec(`DELETE FROM host_history_segments`);
			await db.run(`UPDATE host_meta SET history_evicted_to = 0 WHERE singleton = 1`);
			await db.run(`DELETE FROM pi_entries WHERE id > 11`);
			await db.run(
				`INSERT INTO host_history_segments (last_id, after_id, first_id, entry_count, bytes, sha256) VALUES (?, ?, ?, ?, ?, ?)`,
				pair.last_id,
				pair.after_id,
				pair.first_id,
				pair.entry_count,
				pair.bytes,
				pair.sha256,
			);
			await db.run(`UPDATE host_meta SET history_evicted_to = 11 WHERE singleton = 1`);
			const b2 = new Bucket();
			await b2.put(segmentKey(prefix, pair), pairBody, { sha256: pair.sha256 });
			const r2 = new HistoryReader(db, b2, prefix);
			const took = async (maxBytes: number) =>
				(await r2.page({ after: 0, limit: 10, maxBytes })).entries.map((e) => Number(e.id));
			expect(await took(two - 1)).toEqual([4]);
			expect(await took(two)).toEqual([4, 11]);
			expect(await took(two + 1)).toEqual([4, 11]);
			expect(await took(1)).toEqual([4]);
			expect(first).toBeGreaterThan(1);
		});
	});

	it("reports a live-event gap when the client cursor is below the border even though the watch window holds every remaining row", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_10";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));

		await runInDurableObject(stub, async (_instance, state) => {
			for (let id = 1; id <= 30; id++) {
				state.storage.sql.exec(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
					id,
					id,
					JSON.stringify(entryRecord(id, `entry-${id}`)),
				);
			}
			state.storage.sql.exec(`DELETE FROM pi_entries WHERE id <= 22`);
			state.storage.sql.exec(`UPDATE host_meta SET history_evicted_to = 22 WHERE singleton = 1`);
		});
		// Refresh the DO's cached meta, which the live hub reads synchronously.
		expect((await signedFetch(uid, convId, "GET", "/status")).status).toBe(200);

		const below = await signedFetch(uid, convId, "GET", "/events", { query: "afterEntry=15" });
		expect(below.status).toBe(200);
		const gap = await readFirstSseFrame(below);
		expect(gap.event).toBe("snapshot");
		expect(gap.data.gapFromEntry).toBe(15);
		expect(gap.data.before).toBe(22);
		expect(gap.data.items).toEqual([]);

		const atBorder = await signedFetch(uid, convId, "GET", "/events", { query: "afterEntry=22" });
		const ok = await readFirstSseFrame(atBorder);
		expect(ok.data.gapFromEntry).toBeUndefined();
		expect((ok.data.items as Array<{ id: number }>).map((i) => i.id)).toEqual([23, 24, 25, 26, 27, 28, 29, 30]);
	});

	it("reads entries through the single reader in createCanonicalExportStream and never marks a corrupt row incomplete", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_11";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const doStub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(doStub, async (_instance, state) => {
			const db = dbOf(state);
			await resetHistory(db);
			await seedEntries(db, standardEntries());
			// A row that cannot be parsed fails the export instead of shortening it with incomplete=1.
			await db.run(`UPDATE pi_entries SET record = 'null' WHERE id = 5`);
			await expect(buildCanonicalExportBundle(db, new HistoryReader(db, undefined, prefix))).rejects.toThrow(/cannot be parsed/);
			const manifest = computeCanonicalExportManifest(db, new HistoryReader(db, undefined, prefix));
			await expect(manifest).rejects.toThrow(/cannot be parsed/);
			// The stream breaks too, never marking a shorter history as complete.
			const stream = createCanonicalExportStream(db, new HistoryReader(db, undefined, prefix), {
				maxEntryId: 30,
				inboxItems: [],
			});
			await expect(new Response(stream).text()).rejects.toThrow(/cannot be parsed/);
		});
	});
	it("errors on a lost ledger row at the newest page instead of hiding older history", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_12";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetHistory(db);
			await seedEntries(db, standardEntries());
			await copyAll(db, bucket, prefix, 700);
			await deleteOldest(db, 99);
			instance._configureForTest({ historyBucket: bucket });
		});

		// With the ledger intact, the newest page reports that older cold history exists.
		const ok = await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			return rescueReadEntriesPage(db, new HistoryReader(db, bucket, prefix), { limit: 2, maxBytes: 2 << 20 });
		});
		expect(ok.entries).toHaveLength(2);
		expect(ok.hasMore).toBe(true);

		// Losing the ledger is an error on the newest page, never hasMore: false.
		await runInDurableObject(stub, async (_i, state) => {
			await dbOf(state).run(`DELETE FROM host_history_segments`);
		});
		await expect(
			runInDurableObject(stub, async (_i, state) => {
				const db = dbOf(state);
				return rescueReadEntriesPage(db, new HistoryReader(db, bucket, prefix), { limit: 2, maxBytes: 2 << 20 });
			}),
		).rejects.toThrow(/no segment for entry/);
		const newest = await signedFetch(uid, convId, "GET", "/messages", { query: "limit=2" });
		expect(newest.status).toBe(503);
		expect(await newest.json()).toMatchObject({ error: "history_unavailable" });
	});

	it("rejects a damaged or shortened object through the real PIKA_HISTORY binding, and a late GET after 5 s", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_13";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const r2 = typedEnv.PIKA_HISTORY;
		expect(r2).toBeDefined();
		const keys: string[] = [];
		try {
			const body = ENCODER.encode(
				[entryRecord(1, "one"), entryRecord(2, "two")].map((e) => encodeCanonicalExportEntryLine(e)).join(""),
			);
			const sha = await sha256Hex(body);
			const s: Segment = { last_id: 2, after_id: 0, first_id: 1, entry_count: 2, bytes: body.byteLength, sha256: sha };
			const key = segmentKey(prefix, s);
			keys.push(key);
			await r2!.put(key, body);
			await runInDurableObject(stub, async (_i, state) => {
				const db = dbOf(state);
				await resetHistory(db);
				await db.run(
					`INSERT INTO host_history_segments (last_id, after_id, first_id, entry_count, bytes, sha256) VALUES (?, ?, ?, ?, ?, ?)`,
					s.last_id,
					s.after_id,
					s.first_id,
					s.entry_count,
					s.bytes,
					s.sha256,
				);
				await db.run(`UPDATE host_meta SET history_evicted_to = 2 WHERE singleton = 1`);
			});
			const read = () =>
				runInDurableObject(stub, async (_i, state) => {
					const db = dbOf(state);
					return new HistoryReader(db, r2!, prefix).page({ after: 0, limit: 5, maxBytes: 2 << 20 });
				});
			expect((await read()).entries.map((e) => Number(e.id))).toEqual([1, 2]);

			// Damaged: same length, different bytes -> SHA mismatch.
			const tampered = body.slice();
			tampered[5] = tampered[5]! ^ 1;
			await r2!.put(key, tampered);
			await expect(read()).rejects.toThrow(/damaged/);

			// Shortened: valid object with a matching sha/bytes, but the ledger says two entries.
			const shortBody = ENCODER.encode(encodeCanonicalExportEntryLine(entryRecord(1, "one")));
			const shortSha = await sha256Hex(shortBody);
			const shortSeg: Segment = {
				last_id: 2,
				after_id: 0,
				first_id: 1,
				entry_count: 2,
				bytes: shortBody.byteLength,
				sha256: shortSha,
			};
			const shortKey = segmentKey(prefix, shortSeg);
			keys.push(shortKey);
			await r2!.put(shortKey, shortBody);
			await runInDurableObject(stub, async (_i, state) => {
				await dbOf(state).run(
					`UPDATE host_history_segments SET sha256 = ?, bytes = ? WHERE last_id = 2`,
					shortSha,
					shortBody.byteLength,
				);
			});
			await expect(read()).rejects.toThrow(/damaged/);
		} finally {
			if (keys.length > 0) await r2!.delete(keys);
		}

		// Late: a GET that never answers is dropped by the 5 s limit.
		const hanging: HistoryBucket = {
			put: async () => null,
			get: () => new Promise(() => {}),
			list: async () => ({ objects: [], truncated: false }),
			delete: async () => {},
		};
		const started = Date.now();
		await expect(
			runInDurableObject(stub, async (_i, state) => {
				const db = dbOf(state);
				return new HistoryReader(db, hanging, prefix).page({ after: 0, limit: 5, maxBytes: 2 << 20 });
			}),
		).rejects.toThrow(/GET timed out/);
		expect(Date.now() - started).toBeGreaterThanOrEqual(4_500);
	}, 20_000);

	it("flushes the archive outbox and syncs meta even when the projection GET fails", async () => {
		const uid = "alice";
		const convId = "cc_hist_reader_14";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetHistory(db);
			await seedEntries(db, standardEntries());
			await copyAll(db, bucket, prefix, 700);
			await deleteOldest(db, 99);
			const line =
				'{"type":"custom","customType":"probe","id":"e_p","parentId":null,"timestamp":"2027-01-01T00:00:00.000Z","data":{}}';
			const bytes = ENCODER.encode(line).byteLength + 1;
			await db.run(
				`INSERT INTO host_archive_outbox (byte_offset, wire_bytes, line_utf8) VALUES (0, ?, ?)`,
				bytes,
				line,
			);
			await db.run(
				`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = ?, outbox_bytes = ? WHERE singleton = 1`,
				bytes,
				bytes,
			);
			instance._configureForTest({ historyBucket: bucket });
		});
		bucket.down = true;
		useQuickReply();
		const sent = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "kick-1", text: "hello" },
		});
		expect(sent.status).toBe(202);
		let urls: string[] = [];
		for (let i = 0; i < 100; i++) {
			const r = await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests");
			urls = ((await r.json()) as { requests: Array<{ url: string }> }).requests.map((x) => x.url);
			if (
				urls.some((u) => u.includes("/__internal/cloud-conv/meta/")) &&
				urls.some((u) => u.includes("/__internal/cloud-conv/ingest/batch"))
			) {
				break;
			}
			await new Promise((r) => setTimeout(r, 20));
		}
		expect(urls.some((u) => u.includes("/__internal/cloud-conv/meta/"))).toBe(true);
		expect(urls.some((u) => u.includes("/__internal/cloud-conv/ingest/batch"))).toBe(true);
		expect(bucket.gets).toBeGreaterThan(0);
	});
	it("opens an old 0.12.0 chat with GET /messages, GET /export and GET /events as the first request", async () => {
		const uid = "alice";
		for (const first of ["messages", "export", "events"] as const) {
			const convId = `cc_hist_old_${first}`;
			const prefix = historyPrefix(uid, convId);
			await initConv(uid, convId);
			const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
			let refSha = "";
			let refNdjson = "";
			let refIds: number[] = [];
			await runInDurableObject(stub, async (_instance, state) => {
				const db = dbOf(state);
				await resetHistory(db);
				await seedEntries(db, standardEntries());
				const bundle = await buildCanonicalExportBundle(db, new HistoryReader(db, undefined, prefix));
				refSha = bundle.sealedSha256;
				refNdjson = bundle.ndjson;
				refIds = standardEntries().map((e) => Number(e.id)).sort((a, b) => a - b);
				// Simulate a 0.12.0 chat: no history table and no history columns.
				await db.exec(`DROP TABLE host_history_segments`);
				await db.exec(`ALTER TABLE host_meta DROP COLUMN history_evicted_to`);
				await db.exec(`ALTER TABLE host_meta DROP COLUMN history_evicting`);
				await db.exec(`ALTER TABLE host_meta DROP COLUMN history_put_at`);
			});
			await runInDurableObject(stub, async (instance: ConversationDO) => {
				instance._configureForTest({ resetOpenHandlesForTest: true });
			});

			if (first === "messages") {
				const resp = await signedFetch(uid, convId, "GET", "/messages", { query: "limit=100" });
				expect(resp.status).toBe(200);
				const body = (await resp.json()) as { items: Array<{ id: number }> };
				expect(body.items.map((i) => i.id)).toEqual(refIds);
			} else if (first === "export") {
				const resp = await signedFetch(uid, convId, "GET", "/export");
				expect(resp.status).toBe(200);
				expect(resp.headers.get("X-Pika-Export-Sha256")).toBe(refSha);
				expect(await resp.text()).toBe(refNdjson);
			} else {
				const resp = await signedFetch(uid, convId, "GET", "/events");
				expect(resp.status).toBe(200);
				const frame = await readFirstSseFrame(resp);
				expect(frame.event).toBe("snapshot");
				expect(frame.data.lastEntryId).toBe(30);
				expect((frame.data.items as Array<{ id: number }>).length).toBeGreaterThan(0);
			}
		}
	});
});
