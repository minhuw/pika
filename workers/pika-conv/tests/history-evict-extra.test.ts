import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/chord/sqlite";
import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { deriveDoName, signCloudConvHeaders } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import {
	evictedTo,
	evictNextSegment,
	HISTORY_DDL,
	type HistoryBucket,
	HistoryReader,
	HistoryUnavailableError,
	HistoryWriter,
	historyPass,
	historyPrefix,
	type Segment,
	segmentKey,
} from "../src/history.ts";
import { buildCanonicalExportBundle } from "../src/rescue.ts";
import { IncrementalSha256 } from "../src/sha256.ts";
import type { CloudModelDescriptor, Env } from "../src/types.ts";

const typedEnv = env as unknown as Env;
const PREFIX = historyPrefix("alice", "cc_extra");
const never = <T>() => new Promise<T>(() => {});
const sha = (bytes: Uint8Array) => new IncrementalSha256().update(bytes).digestHex();
const dbOf = (state: DurableObjectState) =>
	new DurableObjectSqliteDatabase(state.storage as unknown as ConstructorParameters<typeof DurableObjectSqliteDatabase>[0]);
const stubOf = async (convId: string) => typedEnv.CONVERSATION_DO.getByName(await deriveDoName("alice", convId));

class MapBucket implements HistoryBucket {
	m = new Map<string, Uint8Array>();
	onGet?: (key: string) => Promise<void> | void;
	answer?: { size: number } | null;

	async put(key: string, value: Uint8Array): Promise<{ size: number } | null> {
		if (this.answer !== undefined) return this.answer;
		this.m.set(key, value.slice());
		return { size: value.byteLength };
	}

	async get(key: string) {
		const v = this.m.get(key);
		await this.onGet?.(key);
		return v ? { arrayBuffer: async () => v.slice().buffer as ArrayBuffer } : null;
	}

	async list() {
		return { objects: [...this.m.keys()].map((key) => ({ key })), truncated: false };
	}

	async delete(keys: string[]) {
		for (const k of keys) this.m.delete(k);
	}
}

const textOf = (id: number, content: string) =>
	JSON.stringify({ id, conversationId: 1, kind: "pi.user", model: [{ role: "user", content, timestamp: 1_700_000_000_000 + id }] });

const insert = (db: SqliteExecutor, id: number, record: string, head: number | null = null) =>
	db.run(`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, ?, ?, ?)`, id, head, id, record);

/** The tables the history code and the export read, empty, with one finished task. */
async function emptyChat(db: SqliteDatabase): Promise<void> {
	await db.exec(`CREATE TABLE IF NOT EXISTS host_meta (
		singleton INTEGER PRIMARY KEY, sealed INTEGER NOT NULL DEFAULT 0, released INTEGER NOT NULL DEFAULT 0,
		history_evicted_to INTEGER NOT NULL DEFAULT 0, history_evicting INTEGER NOT NULL DEFAULT 0, history_put_at INTEGER) STRICT`);
	await db.exec(HISTORY_DDL);
	await db.exec(`CREATE TABLE IF NOT EXISTS pi_durable_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL) STRICT`);
	await db.exec(`CREATE TABLE IF NOT EXISTS pi_entries (
		id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL) STRICT`);
	await db.exec(`CREATE TABLE IF NOT EXISTS pi_tasks (id INTEGER PRIMARY KEY, status TEXT NOT NULL) STRICT`);
	await db.exec(`CREATE TABLE IF NOT EXISTS pi_conversations (id INTEGER PRIMARY KEY) STRICT`);
	for (const t of ["host_meta", "host_history_segments", "pi_durable_schema", "pi_entries", "pi_tasks", "pi_conversations"]) {
		await db.run(`DELETE FROM ${t}`);
	}
	await db.run(`INSERT INTO host_meta (singleton) VALUES (1)`);
	await db.run(`INSERT INTO pi_durable_schema (singleton, version) VALUES (1, 1)`);
	await db.run(`INSERT INTO pi_conversations (id) VALUES (1)`);
	await db.run(`INSERT INTO pi_tasks (id, status) VALUES (1, 'terminal')`);
}

/** Entries 2, 4, ... 24 in segments of three, the kept entry 50 and the marker 60. */
async function copiedChat(db: SqliteDatabase): Promise<{ bucket: MapBucket; segs: Segment[] }> {
	await emptyChat(db);
	for (let id = 2; id <= 24; id += 2) await insert(db, id, textOf(id, `entry-${id}-${"x".repeat(60)}`));
	await insert(db, 50, textOf(50, "kept"));
	await insert(db, 60, textOf(60, "marker"), 50);
	const bucket = new MapBucket();
	const writer = new HistoryWriter();
	while (typeof (await writer.copyNext(db, bucket, PREFIX, () => false, () => 1_000, 700)) !== "string");
	const segs = await db.all<Segment>(`SELECT * FROM host_history_segments ORDER BY last_id`);
	expect(segs.length).toBeGreaterThanOrEqual(3);
	return { bucket, segs };
}

const stateOf = async (db: SqliteDatabase) =>
	JSON.stringify([
		await db.all(`SELECT id, record FROM pi_entries ORDER BY id`),
		await db.all(`SELECT * FROM host_history_segments ORDER BY last_id`),
		await db.get(`SELECT * FROM host_meta`),
	]);

const outcome = async (r: Promise<Segment | "busy" | "none">) =>
	r.then(
		(s) => (typeof s === "string" ? s : `deleted ${s.first_id}-${s.last_id}`),
		(err: unknown) => `threw: ${err instanceof Error ? err.message : String(err)}`,
	);

/** The same database, but something else commits between the last call before a transaction and the transaction. */
function beforeTransaction(db: SqliteDatabase, commit: () => Promise<unknown>): SqliteDatabase {
	return new Proxy(db, {
		get(target, key) {
			if (key === "transaction") {
				return async (cb: Parameters<SqliteDatabase["transaction"]>[0]) => {
					await commit();
					return target.transaction(cb);
				};
			}
			const v = Reflect.get(target, key, target) as unknown;
			return typeof v === "function" ? v.bind(target) : v;
		},
	});
}

/** Runs the history time limits (5 s and 30 s) on a clock that only `sleep` moves. Other timers stay real. */
class VirtualTime {
	now = 1_000_000;
	#timers = new Map<number, { at: number; fn: () => void }>();
	#next = 1e9;
	readonly #set = globalThis.setTimeout;
	readonly #clear = globalThis.clearTimeout;

	install(): void {
		const g = globalThis as unknown as { setTimeout: unknown; clearTimeout: unknown };
		g.setTimeout = (fn: () => void, ms?: number, ...rest: unknown[]) => {
			if (ms !== 5_000 && ms !== 30_000) return (this.#set as unknown as (...a: unknown[]) => unknown)(fn, ms, ...rest);
			this.#timers.set(++this.#next, { at: this.now + ms, fn });
			return this.#next;
		};
		g.clearTimeout = (id: unknown) => {
			if (!this.#timers.delete(id as number)) (this.#clear as unknown as (id: unknown) => void)(id);
		};
	}

	uninstall(): void {
		globalThis.setTimeout = this.#set;
		globalThis.clearTimeout = this.#clear;
	}

	async sleep(ms: number): Promise<void> {
		await Promise.resolve(); // The caller sets its time limit right after it starts the request.
		const end = this.now + ms;
		for (const [id, t] of [...this.#timers].sort((a, b) => a[1].at - b[1].at)) {
			if (t.at > end || !this.#timers.delete(id)) continue;
			this.now = Math.max(this.now, t.at);
			t.fn();
		}
		this.now = end;
		await Promise.resolve();
	}
}

describe("History deletion: conditions the other tests do not hold", () => {
	it("decides on busy, the tasks and the rows inside the transaction", async () => {
		await runInDurableObject(await stubOf("cc_extra_inside"), async (_i, state) => {
			const db = dbOf(state);
			const run = async (change: () => Promise<unknown>, busy = () => false) => {
				const { bucket } = await copiedChat(db);
				return outcome(evictNextSegment(beforeTransaction(db, change), bucket, PREFIX, busy));
			};
			let sealing = false;
			expect(await run(async () => (sealing = true), () => sealing), "a seal arrives").toBe("busy");
			expect(await run(() => db.run(`UPDATE pi_tasks SET status = 'running'`)), "a task starts").toBe("busy");
			expect(await run(() => db.run(`UPDATE pi_entries SET record = replace(record, 'x', 'y') WHERE id = 4`)), "a row changes").toMatch(
				/not the rows/,
			);
			expect(await evictedTo(db)).toBe(0);
		});
	});

	it("deletes nothing when the GET does not answer in time", async () => {
		await runInDurableObject(await stubOf("cc_extra_late"), async (_i, state) => {
			const db = dbOf(state);
			const { bucket } = await copiedChat(db);
			const before = await stateOf(db);
			const time = new VirtualTime();
			bucket.onGet = () => time.sleep(6_000);
			time.install();
			try {
				expect(await outcome(evictNextSegment(db, bucket, PREFIX, () => false))).toMatch(/timed out/);
			} finally {
				time.uninstall();
			}
			expect(await stateOf(db)).toBe(before);
		});
	});

	it("keeps the cut entry, and a segment that does not join the border", async () => {
		await runInDurableObject(await stubOf("cc_extra_edges"), async (_i, state) => {
			const db = dbOf(state);
			{
				const { bucket, segs } = await copiedChat(db);
				await db.run(`UPDATE pi_entries SET head = ? WHERE id = 60`, segs[0]!.last_id);
				const before = await stateOf(db);
				expect(await outcome(evictNextSegment(db, bucket, PREFIX, () => false)), "last_id is the cut").toBe("busy");
				expect(await stateOf(db)).toBe(before);
			}
			{
				const { bucket } = await copiedChat(db);
				await db.run(`UPDATE host_history_segments SET after_id = 1 WHERE after_id = 0`);
				const before = await stateOf(db);
				expect(await outcome(evictNextSegment(db, bucket, PREFIX, () => false)), "after_id is not the border").toMatch(/not the rows/);
				expect(await stateOf(db)).toBe(before);
			}
		});
	});

	it("writes no ledger row when R2 stored nothing or another size", async () => {
		await runInDurableObject(await stubOf("cc_extra_size"), async (_i, state) => {
			const db = dbOf(state);
			const { bucket } = await copiedChat(db);
			await db.run(`DELETE FROM host_history_segments`);
			for (const answer of [null, { size: 1 }]) {
				bucket.answer = answer;
				await expect(new HistoryWriter().copyNext(db, bucket, PREFIX, () => false, () => 1_000, 700)).rejects.toThrow(/stored/);
				expect(await db.all(`SELECT * FROM host_history_segments`)).toEqual([]);
			}
		});
	});

	it("fails the export when a ledger row in the middle is lost, and never returns a shorter one", async () => {
		await runInDurableObject(await stubOf("cc_extra_gap"), async (_i, state) => {
			const db = dbOf(state);
			const { bucket, segs } = await copiedChat(db);
			while (typeof (await evictNextSegment(db, bucket, PREFIX, () => false)) !== "string");
			expect(await evictedTo(db)).toBe(segs.at(-1)!.last_id);
			await db.run(`DELETE FROM host_history_segments WHERE last_id = ?`, segs[1]!.last_id);
			await expect(buildCanonicalExportBundle(db, new HistoryReader(db, bucket, PREFIX))).rejects.toThrow(/no segment for entry/);
		});
	});

	it("deletes nothing below half of the limit, nor while a seal runs", async () => {
		const convId = "cc_extra_seal";
		const call = async (method: string, path: string, body?: unknown, scopeExtra?: string) =>
			SELF.fetch(`https://pika-conv.internal/u/alice/conversations/${convId}${path}`, {
				method,
				headers: {
					...(await signCloudConvHeaders(typedEnv, { dir: "e2c", uid: "alice", convId, method, relPath: path, scopeExtra })),
					"content-type": "application/json",
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
		const modelMeta: CloudModelDescriptor = {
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
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
		const init = { uid: "alice", conversationId: convId, initNonce: "n", sessionId: "s-extra", modelMeta };
		expect((await call("POST", "/__internal/init", init, "n")).status).toBe(200);

		const prefix = historyPrefix("alice", convId);
		const bucket = new MapBucket();
		const stub = await stubOf(convId);
		const border = () => runInDurableObject(stub, (_i, state) => evictedTo(dbOf(state)));
		const pass = () => runInDurableObject(stub, (instance: ConversationDO) => instance._historyPassForTest());
		const first = await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			for (let id = 1_002; id <= 1_024; id += 2) await insert(db, id, textOf(id, `entry-${id}-${"x".repeat(60)}`));
			await insert(db, 1_050, textOf(1_050, "kept"));
			await insert(db, 1_060, textOf(1_060, "marker"), 1_050);
			const writer = new HistoryWriter();
			while (typeof (await writer.copyNext(db, bucket, prefix, () => false, () => 1_000, 700)) !== "string");
			const s = await evictNextSegment(db, bucket, prefix, () => false);
			if (typeof s === "string") throw new Error(`nothing deleted: ${s}`);
			instance._configureForTest({ historyBucket: bucket, maxDbBytes: state.storage.sql.databaseSize * 3 });
			return s;
		});
		expect(await pass()).toBe("rest");
		expect(await border()).toBe(first.last_id);

		// The seal reads the first segment and does not get on until the pass below has answered.
		let sealReads = false;
		let hold = true;
		bucket.onGet = async (key) => {
			if (key !== segmentKey(prefix, first)) return;
			sealReads = true;
			while (hold) await new Promise((r) => setTimeout(r, 5));
		};
		await runInDurableObject(stub, (instance: ConversationDO) => instance._configureForTest({ maxDbBytes: 4 }));
		const seal = call("POST", "/__internal/seal");
		for (let i = 0; i < 200 && !sealReads; i++) await new Promise((r) => setTimeout(r, 10));
		expect(sealReads).toBe(true);
		const during = await pass();
		const borderDuring = await border();
		hold = false;
		expect((await seal).status).toBe(200);
		expect(during).toBe("busy");
		expect(borderDuring).toBe(first.last_id);
	});
});

// ---------------------------------------------------------------------------------------------------------------------

const SEEDS = Array.from({ length: 1_500 }, (_, i) => 7_001 + i * 13);

function random(seed: number) {
	let a = seed >>> 0;
	const next = () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
	return { int, chance: (p: number) => next() < p, pick: <T>(list: readonly T[]) => list[int(0, list.length - 1)]! };
}

const PIECES = ["plain ", '"quoted" ', "back\\slash ", "line\nbreak\r\n", "\u2028\u2029", "äöü ", "漢字", "🙂", "\ud800", "\u0000\u0001", '"}\n{"type":"pi_entry"'];
const TOTALS = {
	runs: 0,
	entries: 0,
	deleted: 0,
	passes: 0,
	crashes: 0,
	objectEvictions: 0,
	getFaults: 0,
	putFaults: 0,
	commitsDuringGet: 0,
	reads: 0,
	refusedReads: 0,
	coldDamage: 0,
	hotDamage: 0,
};

/** One short life of a chat. `committed` is the truth: every entry whose INSERT has committed, in order. */
async function run(seed: number, stub: Awaited<ReturnType<typeof stubOf>>, time: VirtualTime): Promise<void> {
	const r = random(seed);
	const log: string[] = [];
	const committed: { id: number; record: string }[] = [];
	let head = 0;
	let busy = false;
	let faults = 0;
	let calm = false;
	const objects = new Map<string, Uint8Array>();
	const openPuts: (() => void)[] = [];
	const texts = (list: { record: string }[]) => list.map((e) => e.record);

	const append = async (db: SqliteDatabase, newHead: number | null = null) => {
		const id = (committed.at(-1)?.id ?? 0) + r.int(1, 3);
		let content = "";
		for (let n = r.int(1, 8); n > 0; n--) content += r.pick(PIECES);
		if (r.chance(0.1)) content += "L".repeat(r.int(500, 2_500));
		const record = JSON.stringify({ id, conversationId: 1, kind: r.pick(["pi.user", "pi.assistant", "pi.custom"]), ...(newHead ? { head: newHead } : {}), details: { 7: content, a: [id / 7, null, true] }, model: [{ role: "user", content }] });
		await insert(db, id, record, newHead);
		committed.push({ id, record });
	};
	const compact = async (db: SqliteDatabase) => {
		const rows = await db.all<{ id: number }>(`SELECT id FROM pi_entries WHERE id >= ? ORDER BY id`, head);
		if (rows.length < 2) return;
		const next = r.pick(rows).id;
		await append(db, next);
		head = next;
	};

	for (let life = 0, lives = r.int(1, 4); life < lives; life++) {
		await runInDurableObject(stub, async (_i, state) => {
			const real = dbOf(state);
			if (life === 0) await emptyChat(real);
			busy = false;
			calm = false;

			// The object can stop at any statement and at any R2 call: nothing of this life runs after that.
			let fuse = Number.POSITIVE_INFINITY;
			let dead = false;
			let died!: () => void;
			const death = new Promise<"died">((resolve) => (died = () => resolve("died")));
			const burn = () => {
				if (!dead && --fuse < 0) {
					dead = true;
					TOTALS.crashes++;
					died();
				}
				return dead;
			};
			const alive = async () => void (burn() && (await never()));
			const wrap = (x: SqliteExecutor, inTx: boolean) => {
				const call = (name: "get" | "all" | "run" | "runCounted" | "exec") =>
					async (...args: unknown[]) => {
						if (inTx) {
							if (burn()) throw new Error("the object stopped inside the transaction");
						} else await alive();
						const out = await (x[name] as (...a: unknown[]) => Promise<unknown>).apply(x, args);
						if (!inTx) await alive();
						return out;
					};
				return { get: call("get"), all: call("all"), run: call("run"), runCounted: call("runCounted"), exec: call("exec") };
			};
			const db = {
				...wrap(real, false),
				transaction: async (cb: (tx: SqliteExecutor) => Promise<unknown>) => {
					await alive();
					if (!calm && r.chance(0.15)) await meanwhile();
					const out = await real.transaction((tx) => cb(wrap(tx, true) as unknown as SqliteExecutor)).catch(async (err: unknown) => {
						if (dead) await never();
						throw err;
					});
					await alive();
					return out;
				},
			} as unknown as SqliteDatabase;

			const bucket: HistoryBucket = {
				async put(key, value, options) {
					await alive();
					if (sha(value) !== options.sha256) throw new Error("checksum");
					const body = value.slice();
					const store = () => void objects.set(key, body);
					const how = calm ? "ok" : r.pick(["ok", "ok", "ok", "ok", "refused", "lost answer", "late", "null", "open"] as const);
					if (how !== "ok") {
						log.push(`put:${how}`);
						faults++;
						TOTALS.putFaults++;
					}
					if (how === "refused") throw new Error("R2 refused");
					if (how === "null") return null;
					if (how === "late") await time.sleep(31_000);
					if (how === "open") {
						openPuts.push(store);
						await time.sleep(31_000);
						return never();
					}
					store();
					await alive();
					if (how === "lost answer") throw new Error("the answer is lost");
					return { size: body.byteLength };
				},
				async get(key) {
					await alive();
					const stored = objects.get(key);
					if (!calm && r.chance(0.3)) {
						TOTALS.commitsDuringGet++;
						await meanwhile();
					}
					const how = calm ? "ok" : r.pick(["ok", "ok", "ok", "ok", "ok", "ok", "failed", "late", "late body", "body failed", "missing", "flipped", "short", "other"] as const);
					if (how !== "ok") {
						log.push(`get:${how}`);
						faults++;
						TOTALS.getFaults++;
					}
					if (how === "failed") throw new Error("R2 down");
					if (how === "late") await time.sleep(6_000);
					if (how === "missing" || !stored) return null;
					let body = stored.slice();
					if (how === "flipped") body[r.int(0, body.length - 1)]! ^= 1 << r.int(0, 7);
					if (how === "short") body = body.slice(0, r.int(0, body.length - 1));
					if (how === "other") body = r.pick([...objects.values()]).slice();
					await alive();
					return {
						arrayBuffer: async () => {
							if (how === "late body") await time.sleep(6_000);
							if (how === "body failed") throw new Error("connection lost");
							return body.buffer as ArrayBuffer;
						},
					};
				},
				list: () => never(),
				delete: () => never(),
			};

			/** What other requests do while a pass waits. */
			async function meanwhile(): Promise<void> {
				const what = r.pick(["append", "append", "compact", "task", "busy", "delete", "read"] as const);
				log.push(`(${what})`);
				if (what === "append") await append(real);
				else if (what === "compact") await compact(real);
				else if (what === "task") await real.run(`UPDATE pi_tasks SET status = ?`, r.pick(["terminal", "terminal", "running", "sleeping"]));
				else if (what === "busy") busy = r.chance(0.5);
				else {
					const was = calm;
					calm = true;
					try {
						if (what === "delete") await outcome(evictNextSegment(real, bucket, PREFIX, () => busy));
						else await read(real, new HistoryReader(real, bucket, PREFIX));
					} finally {
						calm = was;
					}
				}
			}

			/** Everything committed before the call comes back, in order and byte for byte, or the read throws. */
			async function read(from: SqliteDatabase, reader: HistoryReader): Promise<void> {
				TOTALS.reads++;
				const known = committed.length;
				const before = faults;
				const page = { limit: r.pick([1, 3, 7, 50]), maxBytes: r.pick([1, 600, 1 << 20]) };
				try {
					const how = r.pick(["export", "up", "down"] as const);
					if (how === "export") {
						const e = await buildCanonicalExportBundle(from, reader);
						const upTo = committed.filter((c) => c.id <= e.sealedEntryId);
						const want = upTo.map((c) => `{"type":"pi_entry","entry":${c.record}}\n`).join("");
						expect(upTo.length).toBeGreaterThanOrEqual(known);
						expect(e.ndjson).toBe(want);
						expect(e.sealedSha256).toBe(sha(new TextEncoder().encode(want)));
						expect(e.incomplete).toBe(false);
						return;
					}
					const got: EntryRecord[] = [];
					for (;;) {
						const at = got.length > 0 ? Number(got.at(-1)!.id) : undefined;
						const p = await reader.page(how === "up" ? { after: at ?? 0, ...page } : { before: at, ...page });
						got.push(...p.entries);
						if (!p.hasMore) break;
						expect(p.entries.length).toBeGreaterThan(0);
					}
					if (how === "down") got.reverse();
					expect(got.length).toBeGreaterThanOrEqual(known);
					expect(got.map((e) => JSON.stringify(e))).toEqual(texts(committed.slice(0, got.length)));
				} catch (err) {
					if (!(err instanceof HistoryUnavailableError) || faults === before) throw err;
					TOTALS.refusedReads++;
				}
			}

			const writer = new HistoryWriter();
			const reader = new HistoryReader(db, bucket, PREFIX);
			const size = () =>
				Number(state.storage.sql.exec(`SELECT COALESCE(SUM(octet_length(record)), 0) AS n FROM pi_entries`).one().n);

			for (let step = r.int(6, 20); step > 0 && !dead; step--) {
				const what = r.pick(["append", "append", "compact", "compact", "pass", "pass", "pass", "pass", "crash", "delete", "delete", "read", "damage", "wait"] as const);
				log.push(what);
				if (what === "append") for (let n = r.int(1, 8); n > 0; n--) await append(real);
				else if (what === "compact") await compact(real);
				else if (what === "pass" || what === "crash") {
					TOTALS.passes++;
					busy = r.chance(0.1);
					await real.run(`UPDATE pi_tasks SET status = ?`, r.chance(0.1) ? "running" : "terminal");
					if (what === "crash") fuse = r.int(0, 45);
					const high = r.pick([0, 500, 3_000]);
					const work = historyPass({
						db,
						bucket,
						prefix: PREFIX,
						writer,
						now: () => time.now,
						stopped: () => dead,
						maxSegments: r.int(1, 8),
						target: r.pick([1, 400, 1_500, 5_000]),
						size,
						high,
						low: Math.floor(high / 2),
						busy: () => busy,
					}).then(
						(x) => x,
						(err: unknown) => {
							if (!(err instanceof HistoryUnavailableError)) throw err;
							return `error ${err.message}`;
						},
					);
					const reading = r.chance(0.3) ? read(db, reader) : undefined;
					log.push(`=${await Promise.race([work, death])}`);
					await Promise.race([reading, death]);
					fuse = Number.POSITIVE_INFINITY;
				} else if (what === "delete") await outcome(evictNextSegment(db, bucket, PREFIX, () => busy));
				else if (what === "read") await read(db, reader);
				else if (what === "wait") {
					if (openPuts.length > 0 && r.chance(0.7)) openPuts.shift()!();
					await time.sleep(r.pick([1_000, 20_000, 70_000]));
				} else {
					const s = r.pick([...(await real.all<Segment>(`SELECT * FROM host_history_segments`)), undefined]);
					const body = s && objects.get(segmentKey(PREFIX, s));
					if (!s || !body) continue;
					const key = segmentKey(PREFIX, s);
					const bad = body.slice();
					bad[r.int(0, bad.length - 1)]! ^= 1;
					if (r.chance(0.5)) objects.set(key, bad);
					else objects.delete(key);
					// Without its rows an object is the only copy: an export must fail and not get shorter, and then the
					// object is put back. A copy whose rows are still there must stop the deletion, and may stay damaged.
					if (s.last_id > (await evictedTo(real))) {
						busy = false;
						await real.run(`UPDATE pi_tasks SET status = 'terminal'`);
						const border = await evictedTo(real);
						await outcome(evictNextSegment(real, bucket, PREFIX, () => false));
						expect(await evictedTo(real)).toBeLessThan(s.last_id);
						TOTALS.hotDamage += Number((await evictedTo(real)) === border);
						if (r.chance(0.8)) objects.set(key, body);
						continue;
					}
					TOTALS.coldDamage++;
					calm = true;
					await expect(buildCanonicalExportBundle(real, new HistoryReader(real, bucket, PREFIX))).rejects.toThrow(/missing|damaged/);
					calm = false;
					objects.set(key, body);
				}
			}
		}).catch((err: unknown) => {
			throw new Error(`seed ${seed}: ${err instanceof Error ? err.message : String(err)}\n${log.join(" ")}`);
		});
		await evictDurableObject(stub);
		TOTALS.objectEvictions++;
	}

	// A fresh object over the same database and bucket: every entry, in order, byte for byte, in every way to read.
	await runInDurableObject(stub, async (_i, state) => {
		const db = dbOf(state);
		const bucket = new MapBucket();
		bucket.m = objects;
		const at = `seed ${seed}: ${log.join(" ")}`;
		const want = committed.map((c) => `{"type":"pi_entry","entry":${c.record}}\n`).join("");
		expect((await buildCanonicalExportBundle(db, new HistoryReader(db, bucket, PREFIX))).ndjson, at).toBe(want);
		for (const up of [true, false]) {
			const got: EntryRecord[] = [];
			for (;;) {
				const last = got.length > 0 ? Number(got.at(-1)!.id) : undefined;
				const p = await new HistoryReader(db, bucket, PREFIX).page({ ...(up ? { after: last ?? 0 } : { before: last }), limit: 5, maxBytes: 1 << 20 });
				got.push(...p.entries);
				if (!p.hasMore || p.entries.length === 0) break;
			}
			expect((up ? got : got.reverse()).map((e) => JSON.stringify(e)), at).toEqual(texts(committed));
		}
		const border = await evictedTo(db);
		const rows = await db.all<{ record: string }>(`SELECT record FROM pi_entries ORDER BY id`);
		expect(texts(rows), at).toEqual(texts(committed.filter((c) => c.id > border)));
		const cold = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM host_history_segments WHERE last_id <= ?`, border);
		TOTALS.deleted += Number(cold!.n);
		TOTALS.entries += committed.length;
		TOTALS.runs++;
	});
}

describe("History deletion: random runs", () => {
	it("never loses, changes or reorders a committed entry", async () => {
		const stub = await stubOf("cc_extra_random");
		const time = new VirtualTime();
		time.install();
		try {
			for (const seed of SEEDS) await run(seed, stub, time);
		} finally {
			time.uninstall();
		}
		console.log(`random runs: ${JSON.stringify(TOTALS)}`);
		expect(TOTALS.runs).toBe(SEEDS.length);
		// The runs must really delete, stop and fail, or they prove nothing.
		expect(TOTALS.deleted).toBeGreaterThan(1_000);
		expect(TOTALS.crashes).toBeGreaterThan(300);
		expect(TOTALS.commitsDuringGet).toBeGreaterThan(300);
	}, 60_000);
});
