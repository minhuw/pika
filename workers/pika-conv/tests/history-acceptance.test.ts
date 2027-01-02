import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { beforeEach, describe, expect, it } from "vitest";
import { deriveDoName, sha256Hex, signCloudConvHeaders } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import type { HistoryBucket } from "../src/history.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import type { CloudModelDescriptor, Env } from "../src/types.ts";
import { CHAT_0_12_0_ENTRY_COUNT, CHAT_0_12_0_GZIP_BASE64, CHAT_0_12_0_SHA256 } from "./fixtures/chat-0.12.0.ts";

const typedEnv = env as unknown as Env;
const UID = "alice";
const CONV = "cc_accept_01";
const PREFIX = `u/${UID}/cc/${CONV}/`;

const MODEL_META: CloudModelDescriptor = {
	id: "faux",
	name: "Faux",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 32_000,
};

interface FixtureTable {
	name: string;
	sql: string;
	columns?: string[];
	rows?: unknown[][];
}
interface Fixture {
	exportSha256: string;
	sealedEntryCount: number;
	tables: FixtureTable[];
}

async function loadFixture(): Promise<Fixture> {
	const bin = atob(CHAT_0_12_0_GZIP_BASE64);
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	const stream = new Response(bytes).body!.pipeThrough(new DecompressionStream("gzip"));
	return JSON.parse(await new Response(stream).text()) as Fixture;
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
			headers: {
				...headers,
				...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
			},
			...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
		},
	);
}

async function statusOf(): Promise<{ status: string; sealed: boolean }> {
	const r = await signedFetch(UID, CONV, "GET", "/status");
	return (await r.json()) as { status: string; sealed: boolean };
}

async function newestEntryId(): Promise<number> {
	const r = await signedFetch(UID, CONV, "GET", "/messages", { query: "limit=1" });
	expect(r.status).toBe(200);
	const body = (await r.json()) as { items: Array<{ id: number }> };
	return body.items[0]?.id ?? 0;
}

async function waitIdle(timeoutMs = 15_000): Promise<void> {
	const start = Date.now();
	for (;;) {
		if ((await statusOf()).status === "idle") return;
		if (Date.now() - start > timeoutMs) throw new Error("conversation did not become idle");
		await new Promise((r) => setTimeout(r, 15));
	}
}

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

let replyChars = 12;
function useProvider(): void {
	setTestProviderStreamFactory((model, ctx) => {
		const s = createAssistantMessageEventStream();
		const summarizing = ctx.messages.some(
			(m) =>
				m.role === "system" &&
				typeof m.content === "string" &&
				m.content.includes("context summarization assistant"),
		);
		const text = summarizing ? "## Summary\nEarlier work summarized." : `reply ${"a".repeat(replyChars)}`;
		const finish = () => {
			const msg = makeAssistant(model, text);
			s.push({ type: "done", reason: "stop", message: msg });
			s.end(msg);
		};
		setTimeout(finish, 5);
		return s;
	});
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

function entryIdsFromExport(ndjson: string): number[] {
	const ids: number[] = [];
	for (const line of ndjson.split("\n")) {
		if (!line) continue;
		const parsed = JSON.parse(line) as { type?: string; entry?: { id?: number } };
		if (parsed.type === "pi_entry" && typeof parsed.entry?.id === "number") ids.push(parsed.entry.id);
	}
	return ids;
}

describe("Old conversation history acceptance in workerd with local R2 (§13)", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
		setTestProviderStreamFactory(null);
		replyChars = 12;
	});

	it("copies, verifies, deletes, survives a fresh object, repairs, and purges", async () => {
		const r2 = typedEnv.PIKA_HISTORY;
		expect(r2).toBeDefined();
		const fixture = await loadFixture();
		expect(fixture.exportSha256).toBe(CHAT_0_12_0_SHA256);
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(UID, CONV));
		const extraKey = "u/alice/cc/cc_other/keep";

		// 1. Load the 0.12.0 dump and open the chat. The export has the stored SHA-256.
		await runInDurableObject(stub, async (_instance, state) => {
			const sql = state.storage.sql as unknown as {
				exec(q: string, ...a: unknown[]): { toArray(): unknown[] };
				databaseSize: number;
			};
			for (const t of fixture.tables) if (t.columns) sql.exec(t.sql);
			for (const t of fixture.tables) {
				if (!t.columns || !t.rows) continue;
				const cols = t.columns.map((c) => `"${c}"`).join(",");
				const ph = t.columns.map(() => "?").join(",");
				for (const row of t.rows) {
					sql.exec(
						`INSERT INTO "${t.name}" (${cols}) VALUES (${ph})`,
						...row.map((v) =>
							v && typeof v === "object" && "b64" in (v as object)
								? Uint8Array.from(atob((v as { b64: string }).b64), (c) => c.charCodeAt(0))
								: v,
						),
					);
				}
			}
			for (const t of fixture.tables) if (!t.columns) sql.exec(t.sql);
			sql.exec(
				`UPDATE host_meta
				 SET conversation_id = ?, session_id = 's1', model_meta_json = ?, provider = 'magpie', model = 'faux',
				     thinking = 'off', service_tier = 'standard', state = 'active', init_completed = 1, init_check_at = NULL,
				     config_revision = 1, applied_config_revision = 1
				 WHERE singleton = 1`,
				CONV,
				JSON.stringify(MODEL_META),
			);
		});
		const openMessages = await signedFetch(UID, CONV, "GET", "/messages", { query: "limit=1" });
		expect(openMessages.status).toBe(200);
		await openMessages.text();
		const openExport = await signedFetch(UID, CONV, "GET", "/export");
		expect(openExport.status).toBe(200);
		expect(openExport.headers.get("X-Pika-Export-Sha256")).toBe(CHAT_0_12_0_SHA256);
		expect(openExport.headers.get("X-Pika-Export-Count")).toBe(String(CHAT_0_12_0_ENTRY_COUNT));
		expect(await sha256Hex(await openExport.text())).toBe(CHAT_0_12_0_SHA256);

		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				configResponse: {
					status: 200,
					body: {
						conversationId: CONV,
						lifecycleState: "active",
						initNonce: "n",
						configRevision: 1,
						archiveEpoch: 1,
						sessionId: "s1",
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

		// 2. Set a small limit and a small segment size. Run one turn and a real compaction.
		const s0 = await runInDurableObject(stub, async (_i, state) =>
			(state.storage.sql as unknown as { databaseSize: number }).databaseSize,
		);
		const maxDbBytes = Math.floor(s0 * 2) - 8192;
		let clock = Date.now();
		const failGetBucket: HistoryBucket = {
			put: (key, value, opts) => r2!.put(key, value, opts),
			get: async () => {
				throw new Error("R2 down");
			},
			list: async (opts) => {
				const page = await r2!.list({ prefix: opts.prefix, limit: opts.limit, cursor: opts.cursor });
				return {
					objects: page.objects.map((o) => ({ key: o.key })),
					truncated: page.truncated,
					...(page.truncated && page.cursor ? { cursor: page.cursor } : {}),
				};
			},
			delete: (keys) => r2!.delete(keys),
		};
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({
				now: () => clock,
				maxDbBytes,
				historyTargetBytes: 32 * 1024,
				historyBucket: failGetBucket,
			});
		});
		useProvider();
		const turn = await signedFetch(UID, CONV, "POST", "/messages", {
			body: { requestId: "acc-turn-1", text: "after the dump" },
		});
		expect(turn.status).toBe(202);
		await turn.text();
		await waitIdle();
		const maxAfterTurn = await newestEntryId();
		const compact = await signedFetch(UID, CONV, "POST", "/commands", { body: { type: "compact" } });
		expect(compact.status).toBe(202);
		await compact.text();
		for (let i = 0; i < 300; i++) {
			if ((await newestEntryId()) > maxAfterTurn && (await statusOf()).status === "idle") break;
			await new Promise((r) => setTimeout(r, 20));
		}
		const afterCompact = await runInDurableObject(stub, async (_i, state) => {
			const sql = state.storage.sql as unknown as { exec(q: string, ...a: unknown[]): { toArray(): unknown[] } };
			const cut = (
				sql
					.exec(
						`SELECT kept.id AS cut
						 FROM (SELECT id, head FROM pi_entries WHERE conversation_id = 1 AND head IS NOT NULL ORDER BY id DESC LIMIT 1) marker
						 JOIN pi_entries kept ON kept.id = marker.head AND kept.conversation_id = 1 AND kept.id <= marker.id`,
					)
					.toArray()[0] as { cut: number } | undefined
			)?.cut ?? 0;
			const cold = Number(
				(
					sql
						.exec(`SELECT COUNT(*) AS n FROM pi_entries WHERE conversation_id = 1 AND id < ?`, cut)
						.toArray()[0] as { n: number }
				).n,
			);
			return { cut, cold };
		});
		expect(afterCompact.cut).toBeGreaterThan(0);
		expect(afterCompact.cold).toBeGreaterThan(0);
		const refExport = await signedFetch(UID, CONV, "GET", "/export");
		expect(refExport.status).toBe(200);
		const refSha = refExport.headers.get("X-Pika-Export-Sha256")!;
		const refNdjson = await refExport.text();
		expect(await sha256Hex(refNdjson)).toBe(refSha);

		// Repair the archive from zero before any deletion, so step 7 can compare against a fault-free run.
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				ingestBatchDefault: { status: 503, body: { error: "mem_pool_busy" }, headers: { "retry-after": "10" } },
			}),
		});
		const repairFromZero = async (epoch: number): Promise<string[]> => {
			const res = await signedFetch(UID, CONV, "POST", "/__internal/archive-repair", {
				scopeExtra: String(epoch),
				body: { sessionId: "s1", archiveEpoch: epoch },
			});
			expect(res.status).toBe(409);
			await res.text();
			let projected = 0;
			let maxId = 0;
			for (let i = 0; i < 300; i++) {
				const state = await runInDurableObject(stub, async (_i, s) => {
					const sql = s.storage.sql as unknown as { exec(q: string, ...a: unknown[]): { toArray(): unknown[] } };
					return {
						projected: Number(
							(sql.exec(`SELECT projected_entry_id AS n FROM host_meta WHERE singleton = 1`).toArray()[0] as { n: number }).n,
						),
						maxId: Number((sql.exec(`SELECT MAX(id) AS n FROM pi_entries`).toArray()[0] as { n: number }).n),
					};
				});
				projected = state.projected;
				maxId = state.maxId;
				if (projected >= maxId) break;
				const next = await signedFetch(UID, CONV, "POST", "/__internal/archive-repair", {
					scopeExtra: String(epoch),
					body: { sessionId: "s1", archiveEpoch: epoch },
				});
				expect(next.status).toBe(409);
				await next.text();
			}
			expect(projected).toBe(maxId);
			return runInDurableObject(stub, async (_i, s) => {
				const sql = s.storage.sql as unknown as { exec(q: string, ...a: unknown[]): { toArray(): unknown[] } };
				return sql.exec(`SELECT line_utf8 FROM host_archive_outbox ORDER BY outbox_seq`).toArray().map((r) => String((r as { line_utf8: string }).line_utf8));
			});
		};
		const repairLinesBefore = await repairFromZero(2);
		expect(repairLinesBefore.length).toBeGreaterThan(0);
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ingestBatchDefault: null }),
		});

		// 3. Uploads succeed and the read-back fails: ledger rows exist, no entry is gone, border is 0.
		const readbackFail = await runInDurableObject(stub, async (instance: ConversationDO) =>
			instance._historyPassForTest(),
		);
		expect(readbackFail).toBe("error");
		const afterFail = await runInDurableObject(stub, async (_i, state) => {
			const sql = state.storage.sql as unknown as { exec(q: string, ...a: unknown[]): { toArray(): unknown[] } };
			const segments = Number((sql.exec(`SELECT COUNT(*) AS n FROM host_history_segments`).toArray()[0] as { n: number }).n);
			const border = Number(
				(sql.exec(`SELECT history_evicted_to AS n FROM host_meta WHERE singleton = 1`).toArray()[0] as { n: number }).n,
			);
			return { segments, border };
		});
		expect(afterFail.segments).toBeGreaterThan(0);
		expect(afterFail.border).toBe(0);
		expect(await (await signedFetch(UID, CONV, "GET", "/export")).text()).toBe(refNdjson);
		const uploaded = await r2!.list({ prefix: PREFIX });
		expect(uploaded.objects.length).toBeGreaterThan(0);

		// 4. Let the read-back work. Run the alarm until it rests: size at low mark, export equals reference.
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ historyBucket: "env" });
		});
		let lastResult: string | undefined;
		for (let i = 0; i < 60; i++) {
			clock += 10_000;
			await runInDurableObject(stub, async (instance: ConversationDO) => {
				await instance._reconcileAlarmForTest();
			});
			await runDurableObjectAlarm(stub);
			lastResult = await runInDurableObject(stub, async (instance: ConversationDO) =>
				instance._historyPassForTest(),
			);
			if (lastResult === "rest") break;
		}
		expect(lastResult).toBe("rest");
		const afterRest = await runInDurableObject(stub, async (_i, state) => {
			const sql = state.storage.sql as unknown as { exec(q: string, ...a: unknown[]): { toArray(): unknown[] }; databaseSize: number };
			const border = Number(
				(sql.exec(`SELECT history_evicted_to AS n FROM host_meta WHERE singleton = 1`).toArray()[0] as { n: number }).n,
			);
			return { border, size: sql.databaseSize };
		});
		expect(afterRest.border).toBeGreaterThan(0);
		expect(afterRest.size).toBeLessThanOrEqual(Math.floor(maxDbBytes / 4));
		const afterDeleteExport = await signedFetch(UID, CONV, "GET", "/export");
		expect(afterDeleteExport.status).toBe(200);
		expect(afterDeleteExport.headers.get("X-Pika-Export-Sha256")).toBe(refSha);
		expect(await afterDeleteExport.text()).toBe(refNdjson);

		// 5. evictDurableObject: fresh object over the same database and bucket.
		await evictDurableObject(stub);
		const expectedIds = entryIdsFromExport(refNdjson);
		const expectedDesc = [...expectedIds].reverse();
		const got: number[] = [];
		let before: number | undefined;
		for (let i = 0; i < 100; i++) {
			const query = before === undefined ? "limit=7" : `beforeEntry=${before}&limit=7`;
			const pageRes = await signedFetch(UID, CONV, "GET", "/messages", { query });
			expect(pageRes.status).toBe(200);
			const page = (await pageRes.json()) as {
				items: Array<{ id: number }>;
				hasMoreBefore: boolean;
				nextBeforeEntry: number | null;
			};
			got.push(...page.items.map((x) => x.id).reverse());
			if (!page.hasMoreBefore) break;
			expect(page.nextBeforeEntry).not.toBeNull();
			before = page.nextBeforeEntry!;
		}
		expect(got).toEqual(expectedDesc);
		expect(new Set(got).size).toBe(expectedDesc.length);

		const borderAfterEvict = await runInDurableObject(stub, async (_i, state) => {
			const sql = state.storage.sql as unknown as { exec(q: string, ...a: unknown[]): { toArray(): unknown[] } };
			return Number(
				(sql.exec(`SELECT history_evicted_to AS n FROM host_meta WHERE singleton = 1`).toArray()[0] as { n: number }).n,
			);
		});
		const oldCursor = expectedIds[0]!;
		const sseGap = await signedFetch(UID, CONV, "GET", "/events", { query: `afterEntry=${oldCursor}` });
		expect(sseGap.status).toBe(200);
		const gap = await readFirstSseFrame(sseGap);
		expect(gap.event).toBe("snapshot");
		expect(gap.data.gapFromEntry).toBe(oldCursor);
		expect(Number(gap.data.before)).toBeGreaterThanOrEqual(borderAfterEvict);
		expect(Number(gap.data.before)).toBeGreaterThan(oldCursor);
		expect(gap.data.items).toEqual([]);
		const recentCursor = expectedIds.at(-2)!;
		const sseLive = await signedFetch(UID, CONV, "GET", "/events", { query: `afterEntry=${recentCursor}` });
		const live = await readFirstSseFrame(sseLive);
		expect(live.data.gapFromEntry).toBeUndefined();
		const liveIds = (live.data.items as Array<{ id: number }>).map((x) => x.id);
		expect(new Set(liveIds).size).toBe(liveIds.length);
		expect(liveIds).toEqual(expectedIds.filter((id) => id > recentCursor));
		const beforeReplay = await newestEntryId();
		const replay = await signedFetch(UID, CONV, "POST", "/messages", {
			body: { requestId: "acc-turn-1", text: "after the dump" },
		});
		expect(replay.status).toBe(202);
		expect(await replay.json()).toMatchObject({ deduplicated: true });
		expect(await newestEntryId()).toBe(beforeReplay);

		// 6. Continue, compact and delete again. The export begins with the reference.
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({
				now: () => clock,
				maxDbBytes,
				historyTargetBytes: 32 * 1024,
			});
		});
		replyChars = 40_000;
		useProvider();
		for (let i = 0; i < 18; i++) {
			const res = await signedFetch(UID, CONV, "POST", "/messages", {
				body: { requestId: `acc-more-${i}`, text: `more ${i}` },
			});
			expect(res.status).toBe(202);
			await res.text();
			await waitIdle();
		}
		const maxBeforeSecondCompact = await newestEntryId();
		const compact2 = await signedFetch(UID, CONV, "POST", "/commands", { body: { type: "compact" } });
		expect(compact2.status).toBe(202);
		await compact2.text();
		for (let i = 0; i < 300; i++) {
			if ((await newestEntryId()) > maxBeforeSecondCompact && (await statusOf()).status === "idle") break;
			await new Promise((r) => setTimeout(r, 20));
		}
		for (let i = 0; i < 60; i++) {
			clock += 10_000;
			await runInDurableObject(stub, async (instance: ConversationDO) => {
				await instance._reconcileAlarmForTest();
			});
			await runDurableObjectAlarm(stub);
			lastResult = await runInDurableObject(stub, async (instance: ConversationDO) =>
				instance._historyPassForTest(),
			);
			if (lastResult === "rest") break;
		}
		expect(lastResult).toBe("rest");
		const border2 = await runInDurableObject(stub, async (_i, state) => {
			const sql = state.storage.sql as unknown as { exec(q: string, ...a: unknown[]): { toArray(): unknown[] }; databaseSize: number };
			return {
				border: Number(
					(sql.exec(`SELECT history_evicted_to AS n FROM host_meta WHERE singleton = 1`).toArray()[0] as { n: number }).n,
				),
				size: sql.databaseSize,
			};
		});
		expect(border2.border).toBeGreaterThan(borderAfterEvict);
		expect(border2.size).toBeLessThanOrEqual(Math.floor(maxDbBytes / 4));
		const export2Res = await signedFetch(UID, CONV, "GET", "/export");
		expect(export2Res.status).toBe(200);
		const export2 = await export2Res.text();
		expect(export2.startsWith(refNdjson)).toBe(true);
		expect(await sha256HexEquals(export2, export2Res.headers.get("X-Pika-Export-Sha256")!)).toBe(true);

		// 7. Repair the archive from zero again. The lines begin with the ones repaired before deletion.
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				ingestBatchDefault: { status: 503, body: { error: "mem_pool_busy" }, headers: { "retry-after": "10" } },
			}),
		});
		const repairLinesAfter = await repairFromZero(3);
		expect(repairLinesAfter.length).toBeGreaterThan(repairLinesBefore.length);
		expect(repairLinesAfter.slice(0, repairLinesBefore.length)).toEqual(repairLinesBefore);

		// 8. Delete the chat. Its prefix is empty. Another chat's object is still there.
		await r2!.put(extraKey, new Uint8Array([1, 2, 3]));
		clock += 120_000;
		const purge = await signedFetch(UID, CONV, "POST", "/__internal/purge");
		expect(purge.status).toBe(200);
		await purge.text();
		const left = await r2!.list({ prefix: PREFIX });
		expect(left.objects).toEqual([]);
		expect(await r2!.head(extraKey)).not.toBeNull();
		expect((await signedFetch(UID, CONV, "GET", "/status")).status).toBe(404);
		await r2!.delete([extraKey]);
	}, 120_000);
});

async function sha256HexEquals(text: string, expected: string): Promise<boolean> {
	return (await sha256Hex(text)) === expected;
}
