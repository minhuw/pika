import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import type { ConversationId, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { deriveDoName, sha256Hex, signCloudConvHeaders } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import {
	evictNextSegment,
	evictedTo,
	HISTORY_DDL,
	HistoryWriter,
	historyPass,
	historyPrefix,
	segmentKey,
	type HistoryBucket,
	type Segment,
} from "../src/history.ts";
import type { CloudModelDescriptor, Env } from "../src/types.ts";

const typedEnv = env as unknown as Env;

class Bucket implements HistoryBucket {
	m = new Map<string, Uint8Array>();
	gets = 0;
	puts = 0;
	down = false;
	listCalls = 0;
	failListAt?: number;
	onGet?: () => Promise<void> | void;

	clone(): Bucket {
		const b = new Bucket();
		b.m = new Map(this.m);
		return b;
	}

	async put(key: string, value: Uint8Array, opts: { sha256: string }) {
		this.puts++;
		if (this.down) throw new Error("R2 down");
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

	async list({ prefix, limit }: { prefix: string; cursor?: string; limit?: number }) {
		this.listCalls++;
		if (this.down) throw new Error("R2 down");
		if (this.failListAt === this.listCalls) throw new Error("LIST failed");
		const keys = [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort();
		const take = keys.slice(0, limit ?? keys.length);
		return { objects: take.map((key) => ({ key })), truncated: take.length < keys.length };
	}

	async delete(keys: string[]) {
		if (this.down) throw new Error("R2 down");
		for (const k of keys) this.m.delete(k);
	}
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

async function setupMinimal(db: SqliteDatabase): Promise<void> {
	await db.exec(`CREATE TABLE IF NOT EXISTS host_meta (
		singleton INTEGER PRIMARY KEY,
		sealed INTEGER NOT NULL DEFAULT 0,
		released INTEGER NOT NULL DEFAULT 0,
		history_evicted_to INTEGER NOT NULL DEFAULT 0,
		history_evicting INTEGER NOT NULL DEFAULT 0,
		history_put_at INTEGER
	) STRICT`);
	await db.exec(HISTORY_DDL);
	await db.exec(`CREATE TABLE IF NOT EXISTS pi_entries (
		id INTEGER PRIMARY KEY,
		conversation_id INTEGER NOT NULL,
		head INTEGER,
		commit_seq INTEGER NOT NULL,
		record TEXT NOT NULL
	) STRICT`);
	await db.exec(`CREATE TABLE IF NOT EXISTS pi_tasks (
		id INTEGER PRIMARY KEY,
		conversation_id INTEGER NOT NULL,
		kind TEXT NOT NULL,
		status TEXT NOT NULL,
		background INTEGER NOT NULL DEFAULT 0
	) STRICT`);
	await db.exec(`CREATE TABLE IF NOT EXISTS pi_conversations (id INTEGER PRIMARY KEY, record TEXT NOT NULL) STRICT`);
}

const evictEntries = (): EntryRecord[] => {
	const list: EntryRecord[] = [];
	for (let id = 2; id <= 48; id += 2) list.push(entryRecord(id, `entry-${id}-${"x".repeat(60)}`));
	list.push(entryRecord(50, "kept tail entry"));
	list.push(entryRecord(60, "compaction marker"));
	return list;
};

async function resetBase(db: SqliteDatabase, entries: EntryRecord[], cut = 50, marker = 60): Promise<void> {
	await db.run(`DELETE FROM host_history_segments`);
	await db.run(`DELETE FROM pi_entries`);
	await db.run(`DELETE FROM pi_tasks`);
	await db.run(`DELETE FROM pi_conversations`);
	await db.run(`DELETE FROM host_meta`);
	await db.run(`INSERT INTO host_meta (singleton, sealed, released, history_evicted_to, history_evicting, history_put_at) VALUES (1, 0, 0, 0, 0, NULL)`);
	await db.run(`INSERT INTO pi_conversations (id, record) VALUES (1, '{}')`);
	await db.run(`INSERT INTO pi_tasks (id, conversation_id, kind, status, background) VALUES (1, 1, 'pi.generation', 'terminal', 0)`);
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

async function copyAll(db: SqliteDatabase, bucket: Bucket, prefix: string, target = 800): Promise<number> {
	const writer = new HistoryWriter();
	let n = 0;
	for (;;) {
		const r = await writer.copyNext(db, bucket, prefix, () => false, () => 1000, target);
		if (typeof r === "string") return n;
		n++;
	}
}

async function stateOf(db: SqliteDatabase): Promise<string> {
	const records = await db.all(`SELECT id, record FROM pi_entries ORDER BY id`);
	const meta = await db.get(`SELECT history_evicted_to, history_evicting FROM host_meta WHERE singleton = 1`);
	const segs = await db.all(`SELECT * FROM host_history_segments ORDER BY last_id`);
	return JSON.stringify({ records, meta, segs });
}

async function signedFetch(
	uid: string,
	convId: string,
	method: string,
	actionPath: string,
	opts?: { body?: unknown; query?: string; scopeExtra?: string },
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
			headers: { ...headers, ...(opts?.body !== undefined ? { "content-type": "application/json" } : {}) },
			...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
		},
	);
}

const EVICT_MODEL_META: CloudModelDescriptor = {
	id: "faux",
	name: "Faux",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
};

async function initConv(uid: string, convId: string, nonce = "nonce-evict-1"): Promise<void> {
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
					model: "faux",
					tools: { memory: true, web: false, mcp: false, browser: false },
					modelMeta: EVICT_MODEL_META,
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
			modelMeta: EVICT_MODEL_META,
		},
	});
	expect(r.status).toBe(200);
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

describe("Verified history deletion (§6) and eviction marks", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
	});

	it("deletes only a segment whose stored rows match its object byte for byte", async () => {
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName("alice", "cc_evict_rows"));
		await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			await setupMinimal(db);
			const prefix = historyPrefix("alice", "cc_evict_rows");
			const base = async (): Promise<{ bucket: Bucket; segs: Segment[] }> => {
				await resetBase(db, evictEntries());
				const bucket = new Bucket();
				await copyAll(db, bucket, prefix);
				const segs = await db.all<Segment>(`SELECT * FROM host_history_segments ORDER BY last_id`);
				expect(segs.length).toBeGreaterThanOrEqual(2);
				return { bucket, segs };
			};
			const run = async (
				name: string,
				want: RegExp,
				break_?: (db: SqliteDatabase, bucket: Bucket, segs: Segment[]) => Promise<void>,
				opts?: { busy?: () => boolean; at?: (db: SqliteDatabase, bucket: Bucket) => Promise<void> },
			) => {
				const { bucket, segs } = await base();
				const [s1] = segs;
				await break_?.(db, bucket, segs);
				const before = await stateOf(db);
				const at = opts?.at;
				if (at) bucket.onGet = () => at(db, bucket);
				let r: Segment | "busy" | "none" | string;
				try {
					r = await evictNextSegment(db, bucket, prefix, opts?.busy ?? (() => false));
				} catch (err) {
					r = `threw: ${err instanceof Error ? err.message : String(err)}`;
				}
				const text = typeof r === "string" ? r : `evicted ${r.first_id}-${r.last_id}`;
				expect(text, name).toMatch(want);
				if (at) {
					// The race hook changed the database itself; only the answer is asserted.
				} else if (typeof r === "string") {
					expect(await stateOf(db), name).toBe(before);
				} else {
					const records = await db.all<{ id: number }>(`SELECT id FROM pi_entries ORDER BY id`);
					expect(records.length, name).toBe(evictEntries().length - s1.entry_count);
					expect(await evictedTo(db), name).toBe(s1.last_id);
					expect(records[0]!.id, name).toBe(segs[1]!.first_id);
				}
			};
			const mid = 4;
			await run("good segment", /^evicted/);
			await run("changed row, same id and length", /^threw.*not the rows/, async (d) => {
				await d.run(`UPDATE pi_entries SET record = replace(record, 'x', 'y') WHERE id = ?`, mid);
			});
			await run("missing row", /^threw.*not the rows/, async (d) => {
				await d.run(`DELETE FROM pi_entries WHERE id = ?`, mid);
			});
			await run("extra row inside the range", /^threw.*not the rows/, async (d) => {
				await d.run(`INSERT INTO pi_entries (id, conversation_id, commit_seq, record) VALUES (5, 1, 5, '{"id":5}')`);
			});
			await run("entry with a lower id committed after the copy", /^threw.*not the rows/, async (d) => {
				await d.run(`INSERT INTO pi_entries (id, conversation_id, commit_seq, record) VALUES (3, 1, 3, '{"id":3}')`);
			});
			await run("extra row below the first", /^threw.*not the rows/, async (d) => {
				await d.run(`INSERT INTO pi_entries (id, conversation_id, commit_seq, record) VALUES (1, 1, 1, '{"id":1}')`);
			});
			await run("ledger: wrong sha", /^threw.*missing/, async (d, _b, segs) => {
				await d.run(`UPDATE host_history_segments SET sha256 = ? WHERE last_id = ?`, "0".repeat(64), segs[0]!.last_id);
			});
			await run("ledger: count off by one", /^threw.*wrong count/, async (d, _b, segs) => {
				await d.run(`UPDATE host_history_segments SET entry_count = entry_count + 1 WHERE last_id = ?`, segs[0]!.last_id);
			});
			await run("ledger: last_id one entry too high, object under that key", /^threw.*not the rows/, async (d, b, segs) => {
				const next = segs[1]!.first_id;
				const [s1] = segs;
				await d.run(`UPDATE host_history_segments SET last_id = ? WHERE last_id = ?`, next, s1!.last_id);
				b.m.set(segmentKey(prefix, { ...s1!, last_id: next }), b.m.get(segmentKey(prefix, s1!))!);
			});
			await run("ledger: the other segment's bytes with their own valid hash", /^threw.*not the rows/, async (d, b, segs) => {
				const [s1, s2] = segs;
				const body = b.m.get(segmentKey(prefix, s2!))!;
				const bad = { ...s1!, sha256: await sha256Hex(body), bytes: body.length, entry_count: s2!.entry_count };
				await d.run(
					`UPDATE host_history_segments SET sha256 = ?, bytes = ?, entry_count = ? WHERE last_id = ?`,
					bad.sha256,
					bad.bytes,
					bad.entry_count,
					s1!.last_id,
				);
				b.m.set(segmentKey(prefix, bad), body);
			});
			await run("ledger: first row lost", /^threw.*not the rows/, async (d, _b, segs) => {
				await d.run(`DELETE FROM host_history_segments WHERE last_id = ?`, segs[0]!.last_id);
			});
			{
				const { bucket, segs } = await base();
				await evictNextSegment(db, bucket, prefix, () => false);
				await db.run(`DELETE FROM host_history_segments WHERE last_id = ?`, segs[1]!.last_id);
				const before = await stateOf(db);
				let m = "";
				await evictNextSegment(db, bucket, prefix, () => false).catch((e: unknown) => {
					m = e instanceof Error ? e.message : String(e);
				});
				expect(m, "ledger: middle row lost").toMatch(/not the rows/);
				expect(await stateOf(db)).toBe(before);
			}
			await run("object missing", /^threw.*missing/, async (_d, b, segs) => {
				b.m.delete(segmentKey(prefix, segs[0]!));
			});
			await run("object damaged", /^threw.*damaged/, async (_d, b, segs) => {
				const key = segmentKey(prefix, segs[0]!);
				const v = b.m.get(key)!.slice();
				v[500] = v[500]! ^ 1;
				b.m.set(key, v);
			});
			await run("R2 down", /^threw.*R2 down/, async (_d, b) => {
				b.down = true;
			});
			await run("second conversation", /^threw.*more than one/, async (d) => {
				await d.run(`INSERT INTO pi_conversations (id, record) VALUES (999, '{}')`);
			});

			// A failing statement after the DELETE rolls everything back.
			{
				const { bucket } = await base();
				await db.exec(
					`CREATE TRIGGER crash_before_border BEFORE UPDATE OF history_evicted_to ON host_meta BEGIN SELECT RAISE(ABORT, 'crash at commit'); END`,
				);
				const before = await stateOf(db);
				let m = "";
				await evictNextSegment(db, bucket, prefix, () => false).catch((e: unknown) => {
					m = e instanceof Error ? e.message : String(e);
				});
				expect(m).toContain("crash at commit");
				expect(await stateOf(db)).toBe(before);
				await db.exec(`DROP TRIGGER crash_before_border`);
				expect(await stateOf(db)).toBe(before);
			}
		});
	});

	it("answers busy when a task is live, the chat is sealed or released, a seal waits, the cut is missing, or another deletion wins", async () => {
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName("alice", "cc_evict_busy"));
		await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			await setupMinimal(db);
			const prefix = historyPrefix("alice", "cc_evict_busy");
			const base = async (): Promise<{ bucket: Bucket; segs: Segment[] }> => {
				await resetBase(db, evictEntries());
				const bucket = new Bucket();
				await copyAll(db, bucket, prefix);
				const segs = await db.all<Segment>(`SELECT * FROM host_history_segments ORDER BY last_id`);
				return { bucket, segs };
			};
			const expectBusy = async (
				name: string,
				break_?: (db: SqliteDatabase, bucket: Bucket, segs: Segment[]) => Promise<void>,
				opts?: { busy?: () => boolean; at?: (db: SqliteDatabase, bucket: Bucket) => Promise<void> },
			) => {
				const { bucket, segs } = await base();
				await break_?.(db, bucket, segs);
				const at = opts?.at;
				if (at) bucket.onGet = () => at(db, bucket);
				const r = await evictNextSegment(db, bucket, prefix, opts?.busy ?? (() => false));
				expect(typeof r === "string" ? r : "evicted", name).toBe("busy");
			};
			await expectBusy("sleeping task", async (d) => {
				await d.run(`UPDATE pi_tasks SET status = 'sleeping' WHERE id = 1`);
			});
			await expectBusy("background task", async (d) => {
				await d.run(`UPDATE pi_tasks SET status = 'running', background = 1 WHERE id = 1`);
			});
			await expectBusy("sealed", async (d) => {
				await d.run(`UPDATE host_meta SET sealed = 1 WHERE singleton = 1`);
			});
			await expectBusy("released", async (d) => {
				await d.run(`UPDATE host_meta SET released = 1 WHERE singleton = 1`);
			});
			await expectBusy("seal waits or object purged", undefined, { busy: () => true });
			await expectBusy("no compaction marker", async (d) => {
				await d.run(`UPDATE pi_entries SET head = NULL`);
			});
			await expectBusy("kept entry of the marker is gone", async (d) => {
				await d.run(`DELETE FROM pi_entries WHERE id = 50`);
			});

			// The same conditions when they become true while the object is being read.
			await expectBusy("task starts during the GET", undefined, {
				at: async (d) => {
					await d.run(`UPDATE pi_tasks SET status = 'running' WHERE id = 1`);
				},
			});
			await expectBusy("sealed during the GET", undefined, {
				at: async (d) => {
					await d.run(`UPDATE host_meta SET sealed = 1 WHERE singleton = 1`);
				},
			});
			{
				const { bucket, segs } = await base();
				const mid = segs[0]!.first_id + 2;
				bucket.onGet = async () => {
					await db.run(`UPDATE pi_entries SET record = replace(record, 'x', 'y') WHERE id = ?`, mid);
				};
				let m = "";
				await evictNextSegment(db, bucket, prefix, () => false).catch((e: unknown) => {
					m = e instanceof Error ? e.message : String(e);
				});
				expect(m).toMatch(/not the rows/);
			}
			{
				const { bucket } = await base();
				let once = false;
				bucket.onGet = async () => {
					if (!once) {
						once = true;
						await evictNextSegment(db, bucket.clone(), prefix, () => false);
					}
				};
				expect(await evictNextSegment(db, bucket, prefix, () => false)).toBe("busy");
			}
		});
	});

	it("sets history_evicting at the high mark, keeps it across restarts, clears at the low mark, and does not spin when nothing is left", async () => {
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName("alice", "cc_evict_marks"));
		await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			await setupMinimal(db);
			const prefix = historyPrefix("alice", "cc_evict_marks");
			const sql = state.storage.sql as unknown as { databaseSize: number };
			const size = () => sql.databaseSize;
			const entries = (): EntryRecord[] => {
				const list: EntryRecord[] = [];
				for (let id = 2; id <= 32; id += 2) list.push(entryRecord(id, `big-${id}-${"z".repeat(10_000)}`));
				list.push(entryRecord(50, "kept tail entry"));
				list.push(entryRecord(60, "compaction marker"));
				return list;
			};
			const setup = async () => {
				await resetBase(db, entries(), 50, 60);
				const bucket = new Bucket();
				const writer = new HistoryWriter();
				for (;;) {
					const r = await writer.copyNext(db, bucket, prefix, () => false, () => 1000, 30_000);
					if (typeof r === "string") break;
				}
				return bucket;
			};
			const pass = (bucket: Bucket, opts: { high: number; low: number; maxSegments?: number; busy?: () => boolean }) =>
				historyPass({
					db,
					bucket,
					prefix,
					writer: new HistoryWriter(),
					now: () => 2000,
					stopped: () => false,
					maxSegments: opts.maxSegments ?? 1,
					target: 30_000,
					size,
					high: opts.high,
					low: opts.low,
					busy: opts.busy ?? (() => false),
				});
			const mark = async () =>
				Number((await db.get<{ history_evicting: number }>(`SELECT history_evicting FROM host_meta WHERE singleton = 1`))!.history_evicting);

			// Goes on below the high mark over several passes (each reads the stored mark), then clears at the low mark.
			{
				const bucket = await setup();
				const s0 = size();
				const high = s0;
				const low = s0 - 70_000;
				let result = "again";
				let passes = 0;
				let sawBelowHighWithMark = false;
				while (passes < 20) {
					result = await pass(bucket, { high, low, maxSegments: 1 });
					passes++;
					if (result === "again" && size() < high && size() > low && (await mark()) === 1) sawBelowHighWithMark = true;
					if (result === "rest") break;
				}
				expect(result).toBe("rest");
				expect(size()).toBeLessThanOrEqual(low);
				expect(await mark()).toBe(0);
				expect(sawBelowHighWithMark).toBe(true);
				const border = await evictedTo(db);
				expect(border).toBeGreaterThan(0);

				// Between the marks nothing is deleted.
				const mid = Math.floor((high + low) / 2);
				const pad = Math.max(100, mid - size() - 300);
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (100, 1, NULL, 100, ?)`,
					JSON.stringify(entryRecord(100, "p".repeat(pad))),
				);
				expect(size()).toBeGreaterThan(low);
				expect(size()).toBeLessThan(high);
				expect(await pass(bucket, { high, low, maxSegments: 1 })).toBe("rest");
				expect(await evictedTo(db)).toBe(border);
			}

			// Above the high mark with nothing left to delete: rest, keeps the mark, does not spin.
			{
				const bucket = await setup();
				const high = size();
				const low = 0;
				let result = "again";
				let passes = 0;
				while (result === "again" && passes < 20) {
					result = await pass(bucket, { high, low, maxSegments: 2 });
					passes++;
				}
				const segs = await db.all<Segment>(`SELECT * FROM host_history_segments ORDER BY last_id`);
				expect(result).toBe("rest");
				expect(await mark()).toBe(1);
				expect(await evictedTo(db)).toBe(segs.at(-1)!.last_id);
				const gets = bucket.gets;
				const puts = bucket.puts;
				expect(await pass(bucket, { high, low, maxSegments: 2 })).toBe("rest");
				expect(bucket.gets).toBe(gets);
				expect(bucket.puts).toBe(puts);

				// The next compaction lets the kept mark go on.
				const borderBefore = await evictedTo(db);
				for (let id = 100; id <= 110; id += 2) {
					await db.run(
						`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
						id,
						id,
						JSON.stringify(entryRecord(id, `new-${id}-${"n".repeat(100)}`)),
					);
				}
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (120, 1, 110, 120, ?)`,
					JSON.stringify(entryRecord(120, "new marker")),
				);
				const writer = new HistoryWriter();
				for (;;) {
					const r = await writer.copyNext(db, bucket, prefix, () => false, () => 2000, 30_000);
					if (typeof r === "string") break;
				}
				expect(await pass(bucket, { high: high * 100, low: 0, maxSegments: 20 })).toBe("rest");
				expect(await evictedTo(db)).toBeGreaterThan(borderBefore);
			}

			// busy and R2 down
			{
				const bucket = await setup();
				const high = size();
				const low = 0;
				expect(await pass(bucket, { high, low, maxSegments: 2, busy: () => true })).toBe("busy");
				expect(await evictedTo(db)).toBe(0);
				expect((await db.all(`SELECT * FROM host_history_segments`)).length).toBeGreaterThan(0);
				const countBefore = (await db.all(`SELECT id FROM pi_entries ORDER BY id`)).length;
				bucket.down = true;
				let m = "";
				await pass(bucket, { high, low, maxSegments: 2 }).catch((e: unknown) => {
					m = e instanceof Error ? e.message : String(e);
				});
				bucket.down = false;
				expect(m).toMatch(/R2 down/);
				expect(await evictedTo(db)).toBe(0);
				expect((await db.all(`SELECT id FROM pi_entries ORDER BY id`)).length).toBe(countBefore);
			}
		});
	}, 60_000);

	it("keeps the low mark across a restart and continues deleting only after a real open", async () => {
		const uid = "alice";
		const convId = "cc_evict_restart";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		let clock = Date.now();
		let low = 0;
		let high = 0;
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			const sql = state.storage.sql as unknown as { databaseSize: number };
			await db.run(`DELETE FROM host_history_segments`);
			await db.run(`DELETE FROM pi_entries`);
			for (let id = 102; id <= 162; id += 2) {
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
					id,
					id,
					JSON.stringify(entryRecord(id, `big-${id}-${"w".repeat(10_000)}`)),
				);
			}
			await db.run(
				`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (170, 1, NULL, 170, ?)`,
				JSON.stringify(entryRecord(170, "kept")),
			);
			await db.run(
				`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (180, 1, 170, 180, ?)`,
				JSON.stringify(entryRecord(180, "marker")),
			);
			const s0 = sql.databaseSize;
			high = s0;
			low = s0 - 100_000;
			instance._configureForTest({
				now: () => clock,
				maxDbBytes: high * 2,
				historyBucket: bucket,
				historyTargetBytes: 30_000,
				historyMaxSegments: 2,
			});
		});
		// First pass copies and deletes two segments, leaving the mark set and the size between the marks.
		expect(await runInDurableObject(stub, async (instance: ConversationDO) => instance._historyPassForTest())).toBe("again");
		const mid = await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			const sql = state.storage.sql as unknown as { databaseSize: number };
			return {
				size: sql.databaseSize,
				border: await evictedTo(db),
				mark: Number((await db.get<{ history_evicting: number }>(`SELECT history_evicting FROM host_meta WHERE singleton = 1`))!.history_evicting),
			};
		});
		expect(mid.mark).toBe(1);
		expect(mid.border).toBeGreaterThan(0);
		expect(mid.size).toBeLessThanOrEqual(high);
		expect(mid.size).toBeGreaterThan(low);

		// Evict the object: an alarm opens it but does not go on by itself (no new copy starts).
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ resetOpenHandlesForTest: true });
		});
		const putsBeforeAlarm = bucket.puts;
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			await instance._reconcileAlarmForTest();
		});
		clock += 10_000;
		await runDurableObjectAlarm(stub);
		await new Promise((r) => setTimeout(r, 100));
		expect(bucket.puts).toBe(putsBeforeAlarm);

		// Another fresh object opened by a real request continues the deletion; run until it rests at the low mark.
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ resetOpenHandlesForTest: true });
		});
		const events = await signedFetch(uid, convId, "GET", "/events");
		expect(events.status).toBe(200);
		await readFirstSseFrame(events);
		for (let i = 0; i < 100 && bucket.puts === putsBeforeAlarm; i++) await new Promise((r) => setTimeout(r, 10));
		expect(bucket.puts).toBeGreaterThan(putsBeforeAlarm);
		let result: string | undefined = "again";
		for (let i = 0; i < 30 && result !== "rest"; i++) {
			result = await runInDurableObject(stub, async (instance: ConversationDO) => instance._historyPassForTest());
		}
		expect(result).toBe("rest");
		const end = await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			const sql = state.storage.sql as unknown as { databaseSize: number };
			return {
				size: sql.databaseSize,
				border: await evictedTo(db),
				mark: Number((await db.get<{ history_evicting: number }>(`SELECT history_evicting FROM host_meta WHERE singleton = 1`))!.history_evicting),
			};
		});
		expect(end.size).toBeLessThanOrEqual(low);
		expect(end.mark).toBe(0);
		expect(end.border).toBeGreaterThan(mid.border);
	});

	it("reports meta once after a deletion pass so capacity follows the live size", async () => {
		const uid = "alice";
		const convId = "cc_evict_meta";
		const prefix = historyPrefix(uid, convId);
		const MODEL_META: CloudModelDescriptor = {
			id: "faux",
			name: "Faux",
			api: "openai-completions",
			provider: "magpie",
			baseUrl: "https://magpie.example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		};
		const nonce = "nonce-evict-meta";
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
						model: "faux",
						tools: { memory: true, web: false, mcp: false, browser: false },
						modelMeta: MODEL_META,
						magpieCloud: { baseUrl: "https://magpie.example.com/v1", apiKey: "k" },
					},
				},
			}),
		});
		const init = await signedFetch(uid, convId, "POST", "/__internal/init", {
			scopeExtra: nonce,
			body: {
				uid,
				conversationId: convId,
				initNonce: nonce,
				sessionId: `sess-${convId}`,
				modelMeta: MODEL_META,
			},
		});
		expect(init.status).toBe(200);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		let clock = Date.now();
		let maxDbBytes = 0;
		let beforeSize = 0;
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			const sql = state.storage.sql as unknown as { databaseSize: number };
			await db.run(`DELETE FROM host_history_segments`);
			await db.run(`DELETE FROM pi_entries`);
			for (let id = 2; id <= 62; id += 2) {
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, ?, ?, ?)`,
					id,
					id === 80 ? 70 : null,
					id,
					JSON.stringify(entryRecord(id, `cold-${id}-${"q".repeat(10_000)}`)),
				);
			}
			await db.run(
				`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (70, 1, NULL, 70, ?)`,
				JSON.stringify(entryRecord(70, "kept")),
			);
			await db.run(
				`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (80, 1, 70, 80, ?)`,
				JSON.stringify(entryRecord(80, "marker")),
			);
			const writer = new HistoryWriter();
			for (;;) {
				const r = await writer.copyNext(db, bucket, prefix, () => false, () => clock, 30_000);
				if (typeof r === "string") break;
			}
			beforeSize = sql.databaseSize;
			maxDbBytes = Math.floor(beforeSize * 1.8);
			instance._configureForTest({
				now: () => clock,
				maxDbBytes,
				historyBucket: bucket,
				historyTargetBytes: 30_000,
				historyMaxSegments: 40,
			});
		});
		const requestsBefore = (
			(await (await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests")).json()) as {
				requests: Array<{ url: string }>;
			}
		).requests.filter((r) => r.url.includes("/__internal/cloud-conv/meta/")).length;
		const result = await runInDurableObject(stub, async (instance: ConversationDO) => instance._historyPassForTest());
		expect(result).toBe("rest");
		let metaRequests: Array<{ url: string; body: string }> = [];
		for (let i = 0; i < 100; i++) {
			const all = (
				(await (await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests")).json()) as {
					requests: Array<{ url: string; body: string }>;
				}
			).requests.filter((r) => r.url.includes("/__internal/cloud-conv/meta/"));
			metaRequests = all.slice(requestsBefore);
			if (metaRequests.length > 0) break;
			await new Promise((r) => setTimeout(r, 20));
		}
		expect(metaRequests.length).toBe(1);
		const after = await runInDurableObject(stub, async (_i, state) => {
			const sql = state.storage.sql as unknown as { databaseSize: number };
			return { size: sql.databaseSize };
		});
		expect(after.size).toBeLessThanOrEqual(Math.floor(maxDbBytes / 4));
		expect(Number(JSON.parse(metaRequests[0]!.body).storageBytes)).toBe(after.size);
		expect(after.size).toBeLessThan(beforeSize);
	});
	it("does not delete rows after a failed purge removed the objects, and a fresh object fails read-back and keeps them", async () => {
		const uid = "alice";
		const convId = "cc_evict_purge_race";
		const prefix = historyPrefix(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		bucket.failListAt = 2;
		let clock = 1_000_000;
		let maxDbBytes = 0;
		let rowCount = 0;
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			const sql = state.storage.sql as unknown as { databaseSize: number };
			await setupMinimal(db);
			await db.exec(`ALTER TABLE host_meta ADD COLUMN uid TEXT`);
			await db.exec(`ALTER TABLE host_meta ADD COLUMN conversation_id TEXT`);
			await resetBase(db, evictEntries(), 50, 60);
			await db.run(`UPDATE host_meta SET uid = ?, conversation_id = ? WHERE singleton = 1`, uid, convId);
			await copyAll(db, bucket, prefix, 700);
			rowCount = (await db.all(`SELECT id FROM pi_entries`)).length;
			clock += 61_000;
			maxDbBytes = sql.databaseSize * 2;
			instance._configureForTest({
				now: () => clock,
				historyBucket: bucket,
				historyTargetBytes: 700,
				maxDbBytes,
			});
		});
		let releaseGet!: () => void;
		let markStarted!: () => void;
		const getStarted = new Promise<void>((r) => {
			markStarted = r;
		});
		const getRelease = new Promise<void>((r) => {
			releaseGet = r;
		});
		let blocked = false;
		bucket.onGet = async () => {
			if (!blocked) {
				blocked = true;
				markStarted();
				await getRelease;
			}
		};
		// The pass starts in the background; its read-back GET stays open while purge waits and then runs.
		await runInDurableObject(stub, async (instance: ConversationDO) => instance._kickHistoryForTest());
		await getStarted;
		const purge = await signedFetch(uid, convId, "POST", "/__internal/purge");
		expect(purge.status).toBe(503);
		await purge.text();
		expect([...bucket.m.keys()].filter((k) => k.startsWith(prefix))).toEqual([]);
		releaseGet();
		await runInDurableObject(stub, async (instance: ConversationDO) => instance._historyPassResultForTest());
		const afterFail = await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			return {
				rows: (await db.all(`SELECT id FROM pi_entries`)).length,
				border: await evictedTo(db),
				segments: (await db.all(`SELECT * FROM host_history_segments`)).length,
			};
		});
		expect(afterFail.rows).toBe(rowCount);
		expect(afterFail.border).toBe(0);
		expect(afterFail.segments).toBeGreaterThan(0);

		// A fresh object has no in-memory halt, but the ledger still names objects that are gone.
		await evictDurableObject(stub);
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({
				now: () => clock,
				historyBucket: bucket,
				historyTargetBytes: 700,
				maxDbBytes,
			});
		});
		expect(await runInDurableObject(stub, async (instance: ConversationDO) => instance._historyPassForTest())).toBe("error");
		const afterFresh = await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			return {
				rows: (await db.all(`SELECT id FROM pi_entries`)).length,
				border: await evictedTo(db),
			};
		});
		expect(afterFresh.rows).toBe(rowCount);
		expect(afterFresh.border).toBe(0);
	}, 20_000);

	it("reports capacity when a pass deletes a segment and then fails", async () => {
		const uid = "alice";
		const convId = "cc_evict_partial_meta";
		const prefix = historyPrefix(uid, convId);
		const MODEL_META: CloudModelDescriptor = {
			id: "faux",
			name: "Faux",
			api: "openai-completions",
			provider: "magpie",
			baseUrl: "https://magpie.example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		};
		const nonce = "nonce-evict-partial";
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
						model: "faux",
						tools: { memory: true, web: false, mcp: false, browser: false },
						modelMeta: MODEL_META,
						magpieCloud: { baseUrl: "https://magpie.example.com/v1", apiKey: "k" },
					},
				},
			}),
		});
		const init = await signedFetch(uid, convId, "POST", "/__internal/init", {
			scopeExtra: nonce,
			body: {
				uid,
				conversationId: convId,
				initNonce: nonce,
				sessionId: `sess-${convId}`,
				modelMeta: MODEL_META,
			},
		});
		expect(init.status).toBe(200);
		await init.text();
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		let clock = Date.now();
		let beforeSize = 0;
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			const sql = state.storage.sql as unknown as { databaseSize: number };
			await db.run(`DELETE FROM host_history_segments`);
			await db.run(`DELETE FROM pi_entries`);
			for (let id = 2; id <= 62; id += 2) {
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, ?, ?, ?)`,
					id,
					id === 80 ? 70 : null,
					id,
					JSON.stringify(entryRecord(id, `cold-${id}-${"q".repeat(10_000)}`)),
				);
			}
			await db.run(
				`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (70, 1, NULL, 70, ?)`,
				JSON.stringify(entryRecord(70, "kept")),
			);
			await db.run(
				`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (80, 1, 70, 80, ?)`,
				JSON.stringify(entryRecord(80, "marker")),
			);
			const writer = new HistoryWriter();
			for (;;) {
				const r = await writer.copyNext(db, bucket, prefix, () => false, () => clock, 30_000);
				if (typeof r === "string") break;
			}
			beforeSize = sql.databaseSize;
			instance._configureForTest({
				now: () => clock,
				maxDbBytes: Math.floor(beforeSize * 1.8),
				historyBucket: bucket,
				historyTargetBytes: 30_000,
				historyMaxSegments: 40,
			});
		});
		const requestsBefore = (
			(await (await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests")).json()) as {
				requests: Array<{ url: string }>;
			}
		).requests.filter((r) => r.url.includes("/__internal/cloud-conv/meta/")).length;
		let gets = 0;
		bucket.onGet = () => {
			gets++;
			if (gets >= 2) throw new Error("R2 down");
		};
		expect(await runInDurableObject(stub, async (instance: ConversationDO) => instance._historyPassForTest())).toBe("error");
		const state = await runInDurableObject(stub, async (_i, s) => {
			const db = dbOf(s);
			const sql = s.storage.sql as unknown as { databaseSize: number };
			return { size: sql.databaseSize, border: await evictedTo(db) };
		});
		expect(state.border).toBeGreaterThan(0);
		expect(state.size).toBeLessThan(beforeSize);
		let metaRequests: Array<{ body: string }> = [];
		for (let i = 0; i < 100; i++) {
			const all = (
				(await (await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests")).json()) as {
					requests: Array<{ url: string; body: string }>;
				}
			).requests.filter((r) => r.url.includes("/__internal/cloud-conv/meta/"));
			metaRequests = all.slice(requestsBefore);
			if (metaRequests.length > 0) break;
			await new Promise((r) => setTimeout(r, 20));
		}
		expect(metaRequests.length).toBe(1);
		expect(Number(JSON.parse(metaRequests[0]!.body).storageBytes)).toBe(state.size);
	});
});
