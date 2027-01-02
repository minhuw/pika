import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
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
	HistoryReader,
	type HistoryBucket,
	HistoryWriter,
	historyPass,
	historyPrefix,
	segmentKey,
	type Segment,
} from "../src/history.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import { buildCanonicalExportBundle, encodeCanonicalExportEntryLine } from "../src/rescue.ts";
import type { CloudModelDescriptor, Env } from "../src/types.ts";

const typedEnv = env as unknown as Env;
const ENCODER = new TextEncoder();

const MODEL_META: CloudModelDescriptor = {
	id: "gpt-copy",
	name: "GPT Copy",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 32_000,
};

class Bucket implements HistoryBucket {
	m = new Map<string, Uint8Array>();
	puts = 0;
	gets = 0;
	down = false;
	hangFirstPut = false;
	hangAfterStore = false;
	beforeStore?: () => Promise<void> | void;
	onPut?: (when: "before" | "after") => Promise<void> | void;
	deleteBatches: number[] = [];

	async put(key: string, value: Uint8Array, opts: { sha256: string }) {
		this.puts++;
		if (this.down) throw new Error("R2 down");
		if ((await sha256Hex(value)) !== opts.sha256) throw new Error("checksum");
		await this.onPut?.("before");
		if (this.hangFirstPut && this.puts === 1) {
			// Never settles; the object is not stored by this call.
			return await new Promise<{ size: number } | null>(() => {});
		}
		await this.beforeStore?.();
		this.m.set(key, value.slice());
		await this.onPut?.("after");
		if (this.hangAfterStore && this.puts === 1) {
			// The object is stored, but the answer never settles.
			return await new Promise<{ size: number } | null>(() => {});
		}
		return { size: value.byteLength };
	}

	async get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null> {
		this.gets++;
		if (this.down) throw new Error("R2 down");
		const v = this.m.get(key);
		return v ? { arrayBuffer: async () => v.slice().buffer as ArrayBuffer } : null;
	}

	async list({ prefix, limit }: { prefix: string; cursor?: string; limit?: number }) {
		if (this.down) throw new Error("R2 down");
		const keys = [...this.m.keys()].filter((k) => k.startsWith(prefix)).sort();
		const take = keys.slice(0, limit ?? keys.length);
		return { objects: take.map((key) => ({ key })), truncated: take.length < keys.length };
	}

	async delete(keys: string[]) {
		if (this.down) throw new Error("R2 down");
		this.deleteBatches.push(keys.length);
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

async function initConv(
	uid: string,
	convId: string,
	opts?: { nonce?: string; ownerKind?: string; botId?: string },
): Promise<void> {
	const nonce = opts?.nonce ?? "nonce-copy-1";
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
					model: "gpt-copy",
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
			...(opts?.ownerKind ? { ownerKind: opts.ownerKind } : {}),
			...(opts?.botId ? { botId: opts.botId } : {}),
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

const standardEntries = (): EntryRecord[] => {
	const list: EntryRecord[] = [];
	for (let id = 1; id <= 24; id++) list.push(entryRecord(id, `entry-${id}-${"x".repeat(60)}`));
	list.push(entryRecord(25, "kept tail entry"));
	list.push(entryRecord(30, "compaction marker"));
	return list;
};

async function seedEntries(
	db: SqliteDatabase,
	entries: EntryRecord[],
	cut = 25,
	marker = 30,
	offset = 0,
): Promise<void> {
	await db.run(`DELETE FROM pi_entries`);
	for (const entry of entries) {
		const id = Number(entry.id) + offset;
		const head = Number(entry.id) === marker ? cut + offset : null;
		const shifted = { ...entry, id, conversationId: 1 } as unknown as EntryRecord;
		await db.run(
			`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, ?, ?, ?)`,
			id,
			head,
			id,
			JSON.stringify(shifted),
		);
	}
}

async function resetCopyState(db: SqliteDatabase): Promise<void> {
	await db.run(`DELETE FROM pi_entries`);
	await db.run(`DELETE FROM host_history_segments`);
	await db.run(
		`UPDATE host_meta
		 SET history_evicted_to = 0, history_evicting = 0, history_put_at = NULL, projected_entry_id = 0
		 WHERE singleton = 1`,
	);
	await db.run(`DELETE FROM host_archive_outbox`);
	await db.run(`UPDATE host_archive_watermarks SET acked_offset = 0, next_byte_offset = 0, outbox_bytes = 0 WHERE singleton = 1`);
}

function quickReply(model: Model<Api>): ReturnType<typeof createAssistantMessageEventStream> {
	const s = createAssistantMessageEventStream();
	const finish = () => {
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
	};
	setTimeout(finish, 5);
	return s;
}

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> {
	const start = Date.now();
	for (;;) {
		if (await predicate()) return;
		if (Date.now() - start > timeoutMs) throw new Error("condition timed out");
		await new Promise((r) => setTimeout(r, 10));
	}
}

function useCompactingProvider(replyChars: number): void {
	setTestProviderStreamFactory((model, ctx) => {
		const s = createAssistantMessageEventStream();
		const summarizing = ctx.messages.some(
			(m) =>
				m.role === "system" &&
				typeof m.content === "string" &&
				m.content.includes("context summarization assistant"),
		);
		const text = summarizing ? "## Summary\nEarlier work." : `reply ${"a".repeat(replyChars)}`;
		const finish = () => {
			const msg: AssistantMessage = {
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
			s.push({ type: "done", reason: "stop", message: msg });
			s.end(msg);
		};
		setTimeout(finish, 5);
		return s;
	});
}

async function newestEntryId(uid: string, convId: string): Promise<number> {
	const r = await signedFetch(uid, convId, "GET", "/messages", { query: "limit=1" });
	const body = (await r.json()) as { items: Array<{ id: number }> };
	return body.items[0]?.id ?? 0;
}

async function sendTurn(uid: string, convId: string, requestId: string, text: string): Promise<void> {
	const before = await newestEntryId(uid, convId);
	const r = await signedFetch(uid, convId, "POST", "/messages", { body: { requestId, text } });
	expect(r.status).toBe(202);
	await waitFor(async () => (await newestEntryId(uid, convId)) > before && (await statusJson(uid, convId)).status === "idle", 15_000);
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

async function statusJson(uid: string, convId: string): Promise<{ status: string; sealed: boolean }> {
	const r = await signedFetch(uid, convId, "GET", "/status");
	return (await r.json()) as { status: string; sealed: boolean };
}

describe("Old history copy and purge (0.13.0)", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
		setTestProviderStreamFactory(null);
	});

	it("writes the golden bytes, fits target -1 / = / +1 / one larger entry, and never clears history_put_at", async () => {
		const uid = "alice";
		const convId = "cc_copy_golden";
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

		await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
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
			const writer = new HistoryWriter();
			const s = await writer.copyNext(db, bucket, prefix, () => false, () => 1000, 4096);
			expect(typeof s === "object").toBe(true);
			if (typeof s === "string") throw new Error("expected segment");
			expect(s).toMatchObject({ first_id: 4, last_id: 20, entry_count: 5, bytes: 886, sha256: goldenSha });
			expect(Buffer.from(bucket.m.get(segmentKey(prefix, s))!).toString()).toBe(goldenBody);
			const meta = await db.get<{ history_put_at: number | null }>(`SELECT history_put_at FROM host_meta WHERE singleton = 1`);
			expect(meta?.history_put_at).toBe(1000);
			const page = await new HistoryReader(db, bucket, prefix).page({ after: 0, limit: 9, maxBytes: 1e9 });
			expect(page.entries.slice(0, 5).map(encodeCanonicalExportEntryLine).join("")).toBe(goldenBody);

			// Target -1 / = / +1 / one larger entry.
			const two = ENCODER.encode(`${goldenLines[0]}\n${goldenLines[1]}\n`).byteLength;
			const first = ENCODER.encode(`${goldenLines[0]}\n`).byteLength;
			const took = async (target: number) => {
				await db.run(`DELETE FROM host_history_segments`);
				await db.run(`UPDATE host_meta SET history_put_at = NULL WHERE singleton = 1`);
				await db.run(`DELETE FROM pi_entries`);
				for (const e of entries.slice(0, 2)) {
					await db.run(
						`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
						Number(e.id),
						Number(e.id),
						JSON.stringify(e),
					);
				}
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (30, 1, 30, 30, '{"id":30,"conversationId":1,"kind":"pi.compaction"}')`,
				);
				const seg = await new HistoryWriter().copyNext(db, new Bucket(), prefix, () => false, () => 1000, target);
				if (typeof seg === "string") throw new Error("expected segment");
				return [seg.entry_count, seg.bytes];
			};
			expect(await took(two - 1)).toEqual([1, first]);
			expect(await took(two)).toEqual([2, two]);
			expect(await took(two + 1)).toEqual([2, two]);
			expect(await took(1)).toEqual([1, first]);
			expect(goldenBytes.byteLength).toBe(886);
		});
	});

	it("a lost answer leaves one object and no ledger row, and the retry writes the same key and one row", async () => {
		const uid = "alice";
		const convId = "cc_copy_lost";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			const bucket = new Bucket();
			let lost = true;
			bucket.onPut = (when) => {
				if (when === "after" && lost) {
					lost = false;
					throw new Error("answer lost");
				}
			};
			const writer = new HistoryWriter();
			await expect(writer.copyNext(db, bucket, prefix, () => false, () => 1000, 700)).rejects.toThrow(/answer lost/);
			expect(bucket.m.size).toBe(1);
			expect((await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM host_history_segments`))!.n).toBe(0);
			const firstKey = [...bucket.m.keys()][0]!;
			const meta1 = await db.get<{ history_put_at: number | null }>(`SELECT history_put_at FROM host_meta WHERE singleton = 1`);
			expect(meta1?.history_put_at).toBe(1000);
			const seg = await writer.copyNext(db, bucket, prefix, () => false, () => 2000, 700);
			expect(typeof seg).toBe("object");
			expect(bucket.m.size).toBe(1);
			expect([...bucket.m.keys()][0]).toBe(firstKey);
			expect((await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM host_history_segments`))!.n).toBe(1);
			const meta2 = await db.get<{ history_put_at: number | null }>(`SELECT history_put_at FROM host_meta WHERE singleton = 1`);
			expect(meta2?.history_put_at).toBe(2000);
		});
	});

	it("copies at most maxSegments per pass, then rests, and the reader serves the copied segments", async () => {
		const uid = "alice";
		const convId = "cc_copy_pass";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			const ref = await buildCanonicalExportBundle(db, new HistoryReader(db, undefined, prefix));
			const writer = new HistoryWriter();
			const pass = () =>
				historyPass({
					db,
					bucket,
					prefix,
					writer,
					now: () => 1000,
					stopped: () => false,
					maxSegments: 2,
					target: 700,
				});
			expect(await pass()).toBe("again");
			let result = "again";
			for (let i = 0; i < 20 && result === "again"; i++) result = await pass();
			expect(result).toBe("rest");
			const rows = await db.all<{ last_id: number }>(`SELECT last_id FROM host_history_segments ORDER BY last_id`);
			expect(rows.length).toBeGreaterThan(2);
			expect(await evictedTo(db)).toBe(0);
			const meta = await db.get<{ history_put_at: number | null }>(`SELECT history_put_at FROM host_meta WHERE singleton = 1`);
			expect(meta?.history_put_at).toBe(1000);
			const bundle = await buildCanonicalExportBundle(db, new HistoryReader(db, bucket, prefix));
			expect(bundle.sealedSha256).toBe(ref.sealedSha256);
			expect(bundle.ndjson).toBe(ref.ndjson);
		});
	});

	it("a hanging PUT blocks no turn, alarm, seal, or release", async () => {
		const uid = "alice";

		// Turn, alarm, seal.
		const conv = "cc_copy_hang_01";
		await initConv(uid, conv);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, conv));
		const bucket = new Bucket();
		bucket.hangFirstPut = true;
		let clock = 1_000_000;
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries(), 25, 30, 100);
			instance._configureForTest({
				now: () => clock,
				historyBucket: bucket,
				historyTargetBytes: 700,
				historyPutTimeoutMs: 50,
			});
		});
		expect(await runInDurableObject(stub, async (instance: ConversationDO) => instance._historyPassForTest())).toBe("error");
		expect(bucket.puts).toBe(1);

		const alarmStart = Date.now();
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(Date.now() - alarmStart).toBeLessThan(1_000);

		setTestProviderStreamFactory(quickReply);
		const sent = await signedFetch(uid, conv, "POST", "/messages", { body: { requestId: "hang-1", text: "hello" } });
		expect(sent.status).toBe(202);
		let idle = false;
		for (let i = 0; i < 100 && !idle; i++) {
			idle = (await statusJson(uid, conv)).status === "idle";
			if (!idle) await new Promise((r) => setTimeout(r, 15));
		}
		expect(idle).toBe(true);
		setTestProviderStreamFactory(null);

		const seal = await signedFetch(uid, conv, "POST", "/__internal/seal");
		expect(seal.status).toBe(200);

		// Release a bot_automated conversation while its PUT hangs.
		const convBot = "cc_copy_hang_02";
		await initConv(uid, convBot, { ownerKind: "bot_automated", botId: "bot_1" });
		const stubBot = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convBot));
		const bucketBot = new Bucket();
		bucketBot.hangFirstPut = true;
		await runInDurableObject(stubBot, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			await db.run(`UPDATE host_meta SET projected_entry_id = 30 WHERE singleton = 1`);
			instance._configureForTest({
				now: () => clock,
				historyBucket: bucketBot,
				historyTargetBytes: 700,
				historyPutTimeoutMs: 50,
			});
		});
		expect(await runInDurableObject(stubBot, async (instance: ConversationDO) => instance._historyPassForTest())).toBe("error");
		const release = await signedFetch(uid, convBot, "POST", "/__internal/release");
		expect(release.status).toBe(200);
	});

	it("starts no second PUT for 60 seconds, then copies and purges even if the first PUT never settles", async () => {
		const uid = "alice";
		const convId = "cc_copy_60s";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		bucket.hangFirstPut = true;
		bucket.m.set("u/alice/cc/cc_other/keep", new Uint8Array(1));
		let clock = 1_000_000;
		let refSha = "";
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			refSha = (await buildCanonicalExportBundle(db, new HistoryReader(db, undefined, prefix))).sealedSha256;
			instance._configureForTest({
				now: () => clock,
				historyBucket: bucket,
				historyTargetBytes: 700,
				historyPutTimeoutMs: 50,
				historyMaxSegments: 8,
			});
		});
		const pass = () => runInDurableObject(stub, async (instance: ConversationDO) => instance._historyPassForTest());
		expect(await pass()).toBe("error");
		expect(bucket.puts).toBe(1);

		clock += 1_000;
		expect(await pass()).toBe("busy");
		clock += 1_000;
		expect(await pass()).toBe("busy");
		expect(bucket.puts).toBe(1);

		clock = 1_000_000 + 60_000;
		let result: string | undefined = "again";
		for (let i = 0; i < 20 && result !== "rest"; i++) result = await pass();
		expect(result).toBe("rest");
		expect(bucket.puts).toBeGreaterThanOrEqual(2);
		const segCount = await runInDurableObject(stub, async (_i, state) =>
			Number((await dbOf(state).get<{ n: number }>(`SELECT COUNT(*) AS n FROM host_history_segments`))!.n),
		);
		expect(segCount).toBeGreaterThan(0);
		await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			const bundle = await buildCanonicalExportBundle(db, new HistoryReader(db, bucket, prefix));
			expect(bundle.sealedSha256).toBe(refSha);
		});

		clock += 61_000;
		const purge = await signedFetch(uid, convId, "POST", "/__internal/purge");
		expect(purge.status).toBe(200);
		expect([...bucket.m.keys()].filter((k) => k.startsWith(prefix))).toEqual([]);
		expect(bucket.m.has("u/alice/cc/cc_other/keep")).toBe(true);
		expect((await signedFetch(uid, convId, "GET", "/status")).status).toBe(404);
	});

	it("purges without a binding if nothing was copied, and after an R2 failure, a restart, or a halted init", async () => {
		const uid = "alice";

		// Never copied, no binding.
		const convNone = "cc_purge_none";
		await initConv(uid, convNone);
		const stubNone = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convNone));
		await runInDurableObject(stubNone, async (instance: ConversationDO) => {
			instance._configureForTest({ historyBucket: null });
		});
		expect((await signedFetch(uid, convNone, "POST", "/__internal/purge")).status).toBe(200);
		expect((await signedFetch(uid, convNone, "GET", "/status")).status).toBe(404);

		// Halted init: tables exist, no host_meta row.
		const convHalt = "cc_purge_halt";
		await initConv(uid, convHalt);
		const stubHalt = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convHalt));
		await runInDurableObject(stubHalt, async (instance: ConversationDO, state) => {
			instance._configureForTest({ historyBucket: null });
			await dbOf(state).run(`DELETE FROM host_meta`);
		});
		expect((await signedFetch(uid, convHalt, "POST", "/__internal/purge")).status).toBe(200);
		expect((await signedFetch(uid, convHalt, "GET", "/status")).status).toBe(404);

		// Recent history_put_at fails before listing; R2 failure keeps the database; retry succeeds.
		const convFail = "cc_purge_fail";
		const prefixFail = historyPrefix(uid, convFail);
		await initConv(uid, convFail);
		const stubFail = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convFail));
		const bucketFail = new Bucket();
		bucketFail.m.set("u/alice/cc/cc_other/keep", new Uint8Array(1));
		let clock = 1_000_000;
		await runInDurableObject(stubFail, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			instance._configureForTest({ now: () => clock, historyBucket: bucketFail, historyTargetBytes: 700 });
		});
		expect(await runInDurableObject(stubFail, async (instance: ConversationDO) => instance._historyPassForTest())).not.toBe("error");
		clock += 1_000;
		expect((await signedFetch(uid, convFail, "POST", "/__internal/purge")).status).toBe(503);
		expect((await signedFetch(uid, convFail, "GET", "/status")).status).toBe(200);
		clock = 1_000_000 + 61_000;
		bucketFail.down = true;
		expect((await signedFetch(uid, convFail, "POST", "/__internal/purge")).status).toBe(503);
		expect((await signedFetch(uid, convFail, "GET", "/status")).status).toBe(200);
		bucketFail.down = false;
		expect((await signedFetch(uid, convFail, "POST", "/__internal/purge")).status).toBe(200);
		expect([...bucketFail.m.keys()].filter((k) => k.startsWith(prefixFail))).toEqual([]);
		expect(bucketFail.m.has("u/alice/cc/cc_other/keep")).toBe(true);
		expect((await signedFetch(uid, convFail, "GET", "/status")).status).toBe(404);

		// Restart between copy and purge.
		const convRestart = "cc_purge_restart";
		const prefixRestart = historyPrefix(uid, convRestart);
		await initConv(uid, convRestart);
		const stubRestart = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convRestart));
		const bucketRestart = new Bucket();
		let clockRestart = 2_000_000;
		await runInDurableObject(stubRestart, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			instance._configureForTest({ now: () => clockRestart, historyBucket: bucketRestart, historyTargetBytes: 700 });
		});
		await runInDurableObject(stubRestart, async (instance: ConversationDO) => instance._historyPassForTest());
		await runInDurableObject(stubRestart, async (instance: ConversationDO) => {
			instance._configureForTest({ resetOpenHandlesForTest: true });
		});
		clockRestart += 61_000;
		expect((await signedFetch(uid, convRestart, "POST", "/__internal/purge")).status).toBe(200);
		expect([...bucketRestart.m.keys()].filter((k) => k.startsWith(prefixRestart))).toEqual([]);
		expect((await signedFetch(uid, convRestart, "GET", "/status")).status).toBe(404);

		// Internal caller without headers: alarm sees 410 conversation_deleted and purges by reading host_meta.
		const convInternal = "cc_purge_internal";
		const prefixInternal = historyPrefix(uid, convInternal);
		const nonce = "nonce-internal-purge";
		await initConv(uid, convInternal, { nonce });
		const stubInternal = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convInternal));
		const bucketInternal = new Bucket();
		let clockInternal = 3_000_000;
		await runInDurableObject(stubInternal, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			instance._configureForTest({ now: () => clockInternal, historyBucket: bucketInternal, historyTargetBytes: 700 });
		});
		await runInDurableObject(stubInternal, async (instance: ConversationDO) => instance._historyPassForTest());
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				configResponse: {
					status: 410,
					body: { error: "conversation_deleted", conversationId: convInternal, initNonce: nonce },
				},
			}),
		});
		clockInternal += 61_000;
		await runInDurableObject(stubInternal, async (instance: ConversationDO) => {
			await instance._reconcileAlarmForTest();
		});
		await runDurableObjectAlarm(stubInternal);
		expect([...bucketInternal.m.keys()].filter((k) => k.startsWith(prefixInternal))).toEqual([]);
		expect((await signedFetch(uid, convInternal, "GET", "/status")).status).toBe(404);
	});
	it("starts a pass on the open of an unsealed chat", async () => {
		const uid = "alice";
		const convId = "cc_copy_open_trigger";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			instance._configureForTest({ historyBucket: bucket, historyTargetBytes: 700, now: () => 1000 });
		});
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ resetOpenHandlesForTest: true });
		});
		expect(bucket.puts).toBe(0);
		const events = await signedFetch(uid, convId, "GET", "/events");
		expect(events.status).toBe(200);
		await readFirstSseFrame(events);
		await waitFor(() => bucket.puts > 0);
		expect(bucket.puts).toBeGreaterThan(0);
	});

	it("starts a pass when the commit observer sees an entry with a head", async () => {
		const uid = "alice";
		const convId = "cc_copy_head_trigger";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		let clock = Date.now();
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			instance._configureForTest({ historyBucket: bucket, historyTargetBytes: 700, now: () => clock });
		});
		useCompactingProvider(30_000);
		for (let i = 0; i < 4; i++) await sendTurn(uid, convId, `head-${i}`, `turn ${i}`);
		expect(bucket.puts).toBe(0);
		const before = await newestEntryId(uid, convId);
		const compact = await signedFetch(uid, convId, "POST", "/commands", { body: { type: "compact" } });
		expect(compact.status).toBe(202);
		await waitFor(async () => (await newestEntryId(uid, convId)) > before && (await statusJson(uid, convId)).status === "idle", 15_000);
		await waitFor(() => bucket.puts > 0, 10_000);
		expect(bucket.puts).toBeGreaterThan(0);
		setTestProviderStreamFactory(null);
	});

	it("starts a pass from the alarm when it is due", async () => {
		const uid = "alice";
		const convId = "cc_copy_alarm_trigger";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		let clock = 1_000_000;
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			instance._configureForTest({
				now: () => clock,
				historyBucket: bucket,
				historyTargetBytes: 700,
				historyMaxSegments: 1,
			});
		});
		expect(await runInDurableObject(stub, async (instance: ConversationDO) => instance._historyPassForTest())).toBe("again");
		const putsAfterFirst = bucket.puts;
		expect(putsAfterFirst).toBe(1);
		clock += 5_000;
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			await instance._reconcileAlarmForTest();
		});
		await runDurableObjectAlarm(stub);
		await waitFor(() => bucket.puts > putsAfterFirst);
		expect(bucket.puts).toBeGreaterThan(putsAfterFirst);
	});

	it("writes no ledger row when an object was stored before an eviction, and copies again after the cut moves on", async () => {
		const uid = "alice";
		const convId = "cc_copy_evict_cut";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			const bucket = new Bucket();
			let lost = true;
			bucket.onPut = (when) => {
				if (when === "after" && lost) {
					lost = false;
					throw new Error("answer lost");
				}
			};
			await expect(new HistoryWriter().copyNext(db, bucket, prefix, () => false, () => 1000, 1 << 20)).rejects.toThrow(/answer lost/);
			expect(bucket.m.size).toBe(1);
			expect((await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM host_history_segments`))!.n).toBe(0);

			// The cut moves on while the stored object has no ledger row.
			for (let id = 31; id <= 35; id++) {
				await db.run(
					`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (?, 1, NULL, ?, ?)`,
					id,
					id,
					JSON.stringify(entryRecord(id, `new-${id}-${"n".repeat(100)}`)),
				);
			}
			await db.run(
				`INSERT INTO pi_entries (id, conversation_id, head, commit_seq, record) VALUES (40, 1, 35, 40, ?)`,
				JSON.stringify(entryRecord(40, "new marker")),
			);
			const ref = await buildCanonicalExportBundle(db, new HistoryReader(db, undefined, prefix));
			const seg = await new HistoryWriter().copyNext(db, bucket, prefix, () => false, () => 2000, 1 << 20);
			expect(typeof seg).toBe("object");
			if (typeof seg === "string") throw new Error("expected segment");
			expect(seg.after_id).toBe(0);
			expect(seg.last_id).toBeLessThan(35);
			const rows = await db.all<Segment>(`SELECT * FROM host_history_segments ORDER BY last_id`);
			expect(rows).toHaveLength(1);
			expect(bucket.m.size).toBe(2);
			await db.run(`DELETE FROM pi_entries WHERE id <= ?`, seg.last_id);
			await db.run(`UPDATE host_meta SET history_evicted_to = ? WHERE singleton = 1`, seg.last_id);
			const bundle = await buildCanonicalExportBundle(db, new HistoryReader(db, bucket, prefix));
			expect(bundle.ndjson).toBe(ref.ndjson);
		});
	});

	it("writes no ledger row for a PUT that succeeds after its timeout, and the retry sends the segment again", async () => {
		const uid = "alice";
		const convId = "cc_copy_late_put";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (_i, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			const bucket = new Bucket();
			let release!: () => void;
			bucket.beforeStore = () => new Promise<void>((r) => { release = r; });
			const writer = new HistoryWriter();
			await expect(writer.copyNext(db, bucket, prefix, () => false, () => 1000, 700, 50)).rejects.toThrow(/timed out/);
			expect(bucket.m.size).toBe(0);
			expect((await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM host_history_segments`))!.n).toBe(0);
			release();
			await waitFor(() => bucket.m.size === 1);
			await new Promise((r) => setTimeout(r, 20));
			expect(bucket.m.size).toBe(1);
			expect((await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM host_history_segments`))!.n).toBe(0);
			const key = [...bucket.m.keys()][0]!;
			bucket.beforeStore = undefined;
			const seg = await writer.copyNext(db, bucket, prefix, () => false, () => 2000, 700);
			expect(typeof seg).toBe("object");
			expect(bucket.m.size).toBe(1);
			expect([...bucket.m.keys()][0]).toBe(key);
			expect((await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM host_history_segments`))!.n).toBe(1);
		});
	});

	it("purges while a PUT is open, and a second purge after a failed one does not start copying again", async () => {
		const uid = "alice";

		// Purge while our PUT is open: refused until 60 s after history_put_at, then removes the stored object.
		const convOpen = "cc_copy_purge_put";
		const prefixOpen = historyPrefix(uid, convOpen);
		await initConv(uid, convOpen);
		const stubOpen = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convOpen));
		const bucketOpen = new Bucket();
		bucketOpen.hangAfterStore = true;
		let clockOpen = 1_000_000;
		await runInDurableObject(stubOpen, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			instance._configureForTest({
				now: () => clockOpen,
				historyBucket: bucketOpen,
				historyTargetBytes: 700,
				historyPutTimeoutMs: 50,
			});
		});
		expect(await runInDurableObject(stubOpen, async (instance: ConversationDO) => instance._historyPassForTest())).toBe("error");
		expect(bucketOpen.m.size).toBe(1);
		clockOpen += 1_000;
		expect((await signedFetch(uid, convOpen, "POST", "/__internal/purge")).status).toBe(503);
		expect((await signedFetch(uid, convOpen, "GET", "/status")).status).toBe(200);
		clockOpen = 1_000_000 + 61_000;
		expect((await signedFetch(uid, convOpen, "POST", "/__internal/purge")).status).toBe(200);
		expect([...bucketOpen.m.keys()].filter((k) => k.startsWith(prefixOpen))).toEqual([]);
		expect((await signedFetch(uid, convOpen, "GET", "/status")).status).toBe(404);

		// A failed purge halts new copies in that object; the retry purge succeeds.
		const convFail = "cc_copy_purge_fail";
		const prefixFail = historyPrefix(uid, convFail);
		await initConv(uid, convFail);
		const stubFail = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convFail));
		const bucketFail = new Bucket();
		let clockFail = 2_000_000;
		await runInDurableObject(stubFail, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			instance._configureForTest({
				now: () => clockFail,
				historyBucket: bucketFail,
				historyTargetBytes: 700,
				historyMaxSegments: 1,
			});
		});
		expect(await runInDurableObject(stubFail, async (instance: ConversationDO) => instance._historyPassForTest())).toBe("again");
		expect(bucketFail.puts).toBe(1);
		bucketFail.down = true;
		clockFail += 61_000;
		expect((await signedFetch(uid, convFail, "POST", "/__internal/purge")).status).toBe(503);
		expect((await signedFetch(uid, convFail, "GET", "/status")).status).toBe(200);
		bucketFail.down = false;
		const putsAfterFail = bucketFail.puts;
		const rowsAfterFail = await runInDurableObject(stubFail, async (_i, state) =>
			Number((await dbOf(state).get<{ n: number }>(`SELECT COUNT(*) AS n FROM host_history_segments`))!.n),
		);
		await runInDurableObject(stubFail, async (instance: ConversationDO) => {
			await instance._reconcileAlarmForTest();
		});
		clockFail += 10_000;
		await runDurableObjectAlarm(stubFail);
		const events = await signedFetch(uid, convFail, "GET", "/events");
		expect(events.status).toBe(200);
		await readFirstSseFrame(events);
		await new Promise((r) => setTimeout(r, 150));
		expect(bucketFail.puts).toBe(putsAfterFail);
		expect(
			await runInDurableObject(stubFail, async (_i, state) =>
				Number((await dbOf(state).get<{ n: number }>(`SELECT COUNT(*) AS n FROM host_history_segments`))!.n),
			),
		).toBe(rowsAfterFail);
		expect((await signedFetch(uid, convFail, "POST", "/__internal/purge")).status).toBe(200);
		expect([...bucketFail.m.keys()].filter((k) => k.startsWith(prefixFail))).toEqual([]);
		expect((await signedFetch(uid, convFail, "GET", "/status")).status).toBe(404);
	});

	it("deletes more than 1,000 objects in one purge", async () => {
		const uid = "alice";
		const convId = "cc_copy_purge_1000";
		const prefix = historyPrefix(uid, convId);
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		for (let i = 0; i < 1005; i++) bucket.m.set(`${prefix}${String(i).padStart(12, "0")}`, new Uint8Array([i & 255]));
		bucket.m.set("u/alice/cc/cc_other/keep", new Uint8Array([1]));
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			await dbOf(state).run(`UPDATE host_meta SET history_put_at = 1 WHERE singleton = 1`);
			instance._configureForTest({ now: () => 1_000_000, historyBucket: bucket });
		});
		expect((await signedFetch(uid, convId, "POST", "/__internal/purge")).status).toBe(200);
		expect([...bucket.m.keys()].filter((k) => k.startsWith(prefix))).toEqual([]);
		expect(bucket.m.has("u/alice/cc/cc_other/keep")).toBe(true);
		expect(Math.max(...bucket.deleteBatches)).toBeLessThanOrEqual(1_000);
		expect(bucket.deleteBatches.reduce((a, b) => a + b, 0)).toBe(1005);
		expect((await signedFetch(uid, convId, "GET", "/status")).status).toBe(404);
	});

	it("rests after five copy failures until the next open, and an alarm after an eviction does not count as an open", async () => {
		const uid = "alice";
		const convId = "cc_copy_rest";
		await initConv(uid, convId);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		const bucket = new Bucket();
		bucket.down = true;
		let clock = 3_000_000;
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			const db = dbOf(state);
			await resetCopyState(db);
			await seedEntries(db, standardEntries());
			instance._configureForTest({
				now: () => clock,
				historyBucket: bucket,
				historyTargetBytes: 700,
			});
		});
		for (let i = 0; i < 5; i++) {
			expect(await runInDurableObject(stub, async (instance: ConversationDO) => instance._historyPassForTest())).toBe("error");
		}
		const failures = () =>
			runInDurableObject(stub, async (_i, state) =>
				Number(
					(await dbOf(state).get<{ history_failures: number }>(`SELECT history_failures FROM host_meta WHERE singleton = 1`))!
						.history_failures,
				),
			);
		expect(await failures()).toBe(5);

		// Evict the object: the alarm opens it but must not reset the rest or copy.
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ resetOpenHandlesForTest: true });
		});
		bucket.down = false;
		const putsBefore = bucket.puts;
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			await instance._reconcileAlarmForTest();
		});
		clock += 10_000;
		await runDurableObjectAlarm(stub);
		await new Promise((r) => setTimeout(r, 100));
		expect(bucket.puts).toBe(putsBefore);
		expect(await failures()).toBe(5);

		// The next real open resets the rest and copies.
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ resetOpenHandlesForTest: true });
		});
		const events = await signedFetch(uid, convId, "GET", "/events");
		expect(events.status).toBe(200);
		await readFirstSseFrame(events);
		await waitFor(() => bucket.puts > putsBefore);
		expect(bucket.puts).toBeGreaterThan(putsBefore);
		expect(await failures()).toBe(0);
	});
});
