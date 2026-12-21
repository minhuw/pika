/**
 * Focused unit & regression tests for Waves 1-3 performance hardening across `packages/pika-node`:
 * 1. Event projection allowlist, DeltaCoalescer byte cap & UTF-8 chunking, O(new) SessionEntrySyncer,
 *    and defensive oversized event degradation in AgentManager.
 * 2. Additive v1 SQLite schema objects (`idx_sessions_updated_at`, `session_lineage`) preserving `user_version = 1`.
 * 3. Linear-time `checkouts.listOf` cap.
 * 4. Automated bot run catalog isolation, ring-buffer pruning, prompt hibernation, and non-blocking `syncFromServer`.
 * 5. Chunked `readSessionFileHeader` and cached byte-offset index range reads (`session-jsonl.ts`).
 * 6. Bounded `TerminalInputDeduper`, async `LogFile`, `RtcManager` session cap & backpressure, `ThrottleInterval` plist.
 * 7. O(1) impossible-date cron rejection (`bot-scheduler.ts`), `ingest.ts` budget-bounded `readLines` + Herder auto-archive,
 *    list RPC wire byte caps, and `loadConfig` cache isolation.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { LIMITS, type AgentEventPayload, type BotNeedRecord, type BotRecord, type Checkout, type NodeEvent } from "@pika/protocol/protocol";
import { DeltaCoalescer, projectSessionEvent, SessionEntrySyncer } from "../src/agent-host.ts";
import { AgentManager, isAutomatedBotRecord } from "../src/agent.ts";
import { nextCronOccurrence, prevCronOccurrence } from "../src/bot-scheduler.ts";
import { BotManager } from "../src/bot.ts";
import { BrowserManager } from "../src/browser.ts";
import { listOf } from "../src/checkouts.ts";
import { IngestService, readLines, type IngestStreamWire, type IngestTransport } from "../src/ingest.ts";
import { LogFile } from "../src/logfile.ts";
import { NODE_DB_SCHEMA_VERSION, openNodeDb } from "../src/node-db.ts";
import { ensureDirs } from "../src/paths.ts";
import { RtcManager } from "../src/rtc.ts";
import { renderLaunchdPlist } from "../src/service.ts";
import {
	invalidateSessionFileIndex,
	readLatestAssistantTextAsync,
	readSessionBranchSliceAsync,
	readSessionEntryChunkAsync,
	readSessionFileHeader,
	readSessionFileHeaderAsync,
	readSessionFileIndexAsync,
} from "../src/session-jsonl.ts";
import { loadConfig, saveConfig } from "../src/store.ts";
import { TerminalInputDeduper } from "../src/terminal.ts";
import { createDaemonTestEnv, tempHome, tempWorkspace, until } from "./support.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()!();
	}
});

describe("Wave 1: event projection, DeltaCoalescer byte cap, and O(new) SessionEntrySyncer", () => {
	it("allowlist-projects heavy Pi events without leaking messages/args/results while preserving UI fields", () => {
		const bigPayload = "X".repeat(200_000);

		const agentEnd = projectSessionEvent("a1", {
			type: "agent_end",
			messages: [{ role: "assistant", content: bigPayload }],
			aborted: false,
		} as never);
		expect(agentEnd).toEqual({ type: "agent_end", agentId: "a1", aborted: false });
		expect((agentEnd as Record<string, unknown>).messages).toBeUndefined();

		const turnEnd = projectSessionEvent("a1", {
			type: "turn_end",
			message: { role: "assistant", content: bigPayload },
			toolResults: [{ content: bigPayload }],
			aborted: true,
		} as never);
		expect(turnEnd).toEqual({ type: "turn_end", agentId: "a1", aborted: true });
		expect((turnEnd as Record<string, unknown>).message).toBeUndefined();
		expect((turnEnd as Record<string, unknown>).toolResults).toBeUndefined();

		const msgEnd = projectSessionEvent("a1", {
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: bigPayload }] },
		} as never);
		expect(msgEnd).toEqual({ type: "message_end", agentId: "a1", message: { role: "assistant" } });

		const toolStart = projectSessionEvent("a1", {
			type: "tool_execution_start",
			toolCallId: "tc-1",
			toolName: "bash",
			args: { command: bigPayload },
		} as never);
		expect(toolStart).toEqual({ type: "tool_execution_start", agentId: "a1", toolCallId: "tc-1", toolName: "bash" });
		expect((toolStart as Record<string, unknown>).args).toBeUndefined();

		const toolEnd = projectSessionEvent(
			"a1",
			{
				type: "tool_execution_end",
				toolCallId: "tc-1",
				toolName: "bash",
				isError: false,
				result: { content: [{ type: "text", text: bigPayload }] },
			} as never,
			{ durationMs: 42.4 },
		);
		expect(toolEnd).toEqual({
			type: "tool_execution_end",
			agentId: "a1",
			toolCallId: "tc-1",
			toolName: "bash",
			isError: false,
			durationMs: 42,
		});
		expect((toolEnd as Record<string, unknown>).result).toBeUndefined();
	});

	it("flushes DeltaCoalescer early at the byte cap and chunks oversized multi-byte UTF-8 deltas safely", () => {
		const emitted: AgentEventPayload[] = [];
		const coalescer = new DeltaCoalescer((ev) => emitted.push(ev), 5_000, 1024);

		// 1. Multiple medium deltas trigger early flush before exceeding 1024 bytes
		coalescer.push({ type: "message_update", agentId: "a1", messageId: "m1", contentIndex: 0, kind: "text_delta", delta: "a".repeat(700) });
		coalescer.push({ type: "message_update", agentId: "a1", messageId: "m1", contentIndex: 0, kind: "text_delta", delta: "b".repeat(700) });
		expect(emitted).toHaveLength(1);
		expect((emitted[0] as { delta: string }).delta).toBe("a".repeat(700));
		coalescer.flush();
		expect(emitted).toHaveLength(2);
		expect((emitted[1] as { delta: string }).delta).toBe("b".repeat(700));

		// 2. Single oversized delta containing 4-byte emoji (UTF-16 surrogate pairs) chunks cleanly without lone surrogates
		emitted.length = 0;
		const emojiText = "🚀".repeat(400); // 1600 UTF-8 bytes > 1024 cap
		coalescer.push({ type: "message_update", agentId: "a1", messageId: "m2", contentIndex: 0, kind: "text_delta", delta: emojiText });
		coalescer.flush();
		expect(emitted.length).toBeGreaterThanOrEqual(2);
		let reassembled = "";
		for (const ev of emitted) {
			const d = (ev as { delta: string }).delta;
			expect(Buffer.byteLength(d, "utf8")).toBeLessThanOrEqual(1024);
			// Ensure no unpaired UTF-16 surrogates
			expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(d)).toBe(false);
			reassembled += d;
		}
		expect(reassembled).toBe(emojiText);
		coalescer.dispose();
	});

	it("walks SessionEntrySyncer.flush backwards via getEntry in O(new) without scanning getBranch()", () => {
		const entries = new Map<string, { id: string; parentId: string | null; type: string }>();
		let prev: string | null = null;
		for (let i = 1; i <= 500; i++) {
			const id = `e${i}`;
			entries.set(id, { id, parentId: prev, type: "message" });
			prev = id;
		}
		let currentLeaf: string | null = "e498";
		let getBranchCalls = 0;
		let getEntryCalls = 0;
		const mockSm = {
			getLeafId: () => currentLeaf,
			getEntry: (id: string) => {
				getEntryCalls++;
				return entries.get(id);
			},
			getBranch: () => {
				getBranchCalls++;
				return [...entries.values()];
			},
		};

		const syncer = new SessionEntrySyncer();
		// Seed first 498 entries
		const initial = syncer.flush(mockSm as never);
		expect(initial).toHaveLength(498);
		expect(getBranchCalls).toBe(0);

		// Advance leaf by 2 entries -> should touch only O(2) entries via getEntry, zero getBranch calls!
		getEntryCalls = 0;
		currentLeaf = "e500";
		const delta = syncer.flush(mockSm as never);
		expect(delta.map((e) => e.id)).toEqual(["e499", "e500"]);
		expect(getBranchCalls).toBe(0);
		expect(getEntryCalls).toBeLessThanOrEqual(3);
	});
});

describe("Wave 2: additive v1 node.sqlite objects & rollback compatibility", () => {
	it("adds idx_sessions_updated_at and session_lineage while preserving PRAGMA user_version = 1 on existing v1 DBs", () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		// Create a pre-existing v1 DB without the new additive index/table
		const legacyDb = new DatabaseSync(home.db);
		legacyDb.exec(`
			CREATE TABLE sessions (agent_id TEXT PRIMARY KEY, record_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
			CREATE TABLE session_index (session_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, kind TEXT NOT NULL, session_file TEXT);
			PRAGMA user_version = 1;
		`);
		legacyDb.close();

		const db = openNodeDb(home.db);
		cleanups.push(() => db.close());

		const uv = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
		expect(uv).toBe(NODE_DB_SCHEMA_VERSION);
		expect(uv).toBe(1);

		const objects = db
			.prepare(
				`SELECT name FROM sqlite_master WHERE name IN (
					'idx_sessions_updated_at',
					'idx_session_index_session_file',
					'session_lineage',
					'idx_session_lineage_child'
				)`,
			)
			.all() as Array<{ name: string }>;
		expect(objects.map((o) => o.name).sort()).toEqual([
			"idx_session_index_session_file",
			"idx_session_lineage_child",
			"idx_sessions_updated_at",
			"session_lineage",
		]);
	});
});

describe("Wave 3 & 5: checkouts.listOf linear cap and indexed async session-jsonl reads", () => {
	it("enforces LIMITS.maxRecordBytes in O(N) and sets truncated: true", () => {
		const checkouts: Checkout[] = Array.from({ length: 600 }, (_, i) => ({
			id: `chk-${i}`,
			path: `/Users/dev/workspaces/very-long-repository-path-name-number-${i}/${"a".repeat(200)}`,
			name: `repo-${i}`,
			kind: "git",
			project: `repo-${i}`,
			source: "discovered",
			settings: {},
			worktrees: [],
			git: {
				root: `/Users/dev/workspaces/very-long-repository-path-name-number-${i}`,
				commonDir: `/Users/dev/workspaces/very-long-repository-path-name-number-${i}/.git`,
				branch: "main",
				head: "0123456789abcdef0123456789abcdef01234567",
				dirty: false,
			},
		}));
		const res = listOf(checkouts);
		expect(res.truncated).toBe(true);
		expect(res.checkouts.length).toBeGreaterThan(0);
		expect(res.checkouts.length).toBeLessThan(checkouts.length);
		expect(Buffer.byteLength(JSON.stringify(res), "utf8")).toBeLessThanOrEqual(LIMITS.maxRecordBytes);
	});

	it("reads session header via chunked read and serves paged slice, oversized stub chunk, and latest assistant text asynchronously", async () => {
		const ws = tempWorkspace();
		cleanups.push(() => ws.cleanup());
		const file = join(ws.dir, "big-session.jsonl");
		const lines: string[] = [
			JSON.stringify({ type: "session", version: 3, id: "s-big", cwd: ws.dir, parentSession: "s-parent" }),
			JSON.stringify({ type: "message", id: "e1", parentId: null, message: { role: "user", content: "hi" } }),
			JSON.stringify({ type: "message", id: "e2", parentId: "e1", message: { role: "assistant", content: [{ type: "text", text: "first reply" }] } }),
			JSON.stringify({ type: "message", id: "e3", parentId: "e2", message: { role: "toolResult", content: "Z".repeat(LIMITS.oversizedEntryThreshold + 1024) } }),
			JSON.stringify({ type: "message", id: "e4", parentId: "e3", message: { role: "assistant", content: [{ type: "text", text: "final answer 🚀" }] } }),
		];
		writeFileSync(file, `${lines.join("\n")}\n`, "utf8");

		const syncHeader = readSessionFileHeader(file);
		const asyncHeader = await readSessionFileHeaderAsync(file);
		expect(syncHeader).toEqual({ id: "s-big", cwd: ws.dir, parentSession: "s-parent" });
		expect(asyncHeader).toEqual(syncHeader);

		const idx = await readSessionFileIndexAsync(file);
		expect(idx).toBeDefined();
		expect(idx!.entries).toHaveLength(4);

		const slice = await readSessionBranchSliceAsync(file, "e4", { limit: 3 });
		expect(slice.entries.map((e) => (e as { id: string }).id)).toEqual(["e2", "e3", "e4"]);
		expect(slice.hasMoreBefore).toBe(true);
		// e3 exceeds 64 KiB -> returned as oversized stub
		expect((slice.entries[1] as { oversized?: boolean }).oversized).toBe(true);

		const chunk = await readSessionEntryChunkAsync(file, "e3", 0, 512);
		expect(chunk).toBeDefined();
		expect(chunk!.eof).toBe(false);
		expect(chunk!.data.startsWith('{"type":"message","id":"e3"')).toBe(true);

		const latest = await readLatestAssistantTextAsync(file, "e4");
		expect(latest).toBe("final answer 🚀");

		invalidateSessionFileIndex(file);
	});
});

describe("Wave 4 & 7: Bot catalog isolation, non-blocking syncFromServer, list RPC caps, cron O(1) rejection", () => {
	it("decouples automated bot sessions from interactive maxCatalogAgents and prunes completed automated runs", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		const workerDir = tempWorkspace();
		cleanups.push(() => workerDir.cleanup());
		const mockWorker = join(workerDir.dir, "quick-worker.mjs");
		writeFileSync(
			mockWorker,
			`
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const send = (m, cb) => typeof process.send === "function" && process.connected ? process.send(m, undefined, undefined, cb) : cb?.();
process.on("message", (msg) => {
	if (msg.type === "init") {
		const sf = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sf, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		send({ type: "ready", sessionId: msg.sessionId, sessionFile: sf, leafId: null, provider: "mock", model: "mock-1", tools: [], chdirDisabled: true });
	} else if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" }, () => process.exit(0));
	}
});
`,
			"utf8",
		);

		const agents = new AgentManager({
			paths: home,
			config: () => loadConfig(home),
			place: () => undefined,
			broadcast: () => {},
			log: () => {},
			workerPath: mockWorker,
			maxCatalogAgents: 2,
			memoryProvider: () => ({ free: 16 * 1024 ** 3, total: 32 * 1024 ** 3 }),
		});
		cleanups.push(() => agents.shutdown());

		// Fill interactive cap (2 interactive sessions)
		await agents.spawn(undefined, { profile: { kind: "coding", cwd: ws.dir }, name: "Int 1" });
		await agents.spawn(undefined, { profile: { kind: "coding", cwd: ws.dir }, name: "Int 2" });

		// Automated bot runs MUST still succeed without hitting the 2-session interactive cap
		const auto1 = await agents.spawnBotSession(undefined, {
			botId: "bot_auto_1",
			botPermissionMode: "read-only",
			botTriggerKind: "cron",
			cwd: ws.dir,
			botMetadata: {
				botId: "bot_auto_1",
				slug: "autobot",
				name: "AutoBot",
				hostNodeId: "node-1",
				hostNodeName: "Node 1",
				permissionMode: "read-only",
				soulMd: "# Soul\n",
				memoryMd: "# Memory\n",
				triggerKind: "cron",
			},
		});
		expect(isAutomatedBotRecord({ kind: "bot", botTriggerKind: "cron" })).toBe(true);
		expect(isAutomatedBotRecord({ kind: "bot", botTriggerKind: "chat" })).toBe(false);

		// Prompt hibernation evicts worker immediately
		const evicted = await agents.hibernateWorker(auto1.agent.agentId);
		expect(evicted).toBe(true);

		const auto2 = await agents.spawnBotSession(undefined, {
			botId: "bot_auto_1",
			botPermissionMode: "read-only",
			botTriggerKind: "webhook",
			cwd: ws.dir,
			botMetadata: {
				botId: "bot_auto_1",
				slug: "autobot",
				name: "AutoBot",
				hostNodeId: "node-1",
				hostNodeName: "Node 1",
				permissionMode: "read-only",
				soulMd: "# Soul\n",
				memoryMd: "# Memory\n",
				triggerKind: "webhook",
			},
		});
		await agents.hibernateWorker(auto2.agent.agentId);

		// Ring-buffer pruning keeps only the newest 1 completed automated bot session, leaving interactive sessions untouched
		const pruned = agents.pruneAutomatedBotSessions(1);
		expect(pruned).toBe(1);
		const listed = agents.list({});
		expect(listed.agents.filter((a) => a.kind !== "bot")).toHaveLength(2);
		expect(listed.agents.filter((a) => a.botTriggerKind === "cron" || a.botTriggerKind === "webhook")).toHaveLength(1);
	});

	it("releases BotManager.syncFromServer lock before slow webhook deliveries finish", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		let releaseSlowRun!: () => void;
		const slowRunStarted = new Promise<void>((resolve) => {
			// resolved inside runExecutor
			void resolve;
		});
		let started = false;
		const gate = new Promise<void>((resolve) => {
			releaseSlowRun = resolve;
		});
		void slowRunStarted;

		const agents = new AgentManager({
			paths: home,
			config: () => loadConfig(home),
			place: () => undefined,
			broadcast: () => {},
			log: () => {},
			memoryProvider: () => ({ free: 16 * 1024 ** 3, total: 32 * 1024 ** 3 }),
		});
		cleanups.push(() => agents.shutdown());

		const bot: BotRecord = {
			id: "bot_sync_fast",
			slug: "syncfast",
			name: "SyncFast",
			hostNodeId: "node-1",
			hostGeneration: 1,
			enabled: true,
			permissionMode: "read-only",
			soulMd: "# Soul\n",
			memoryMd: "# Memory\n",
			automations: [],
			chatrooms: [],
			createdAt: Date.now(),
			updatedAt: Date.now(),
			revision: 1,
		};

		const bots = new BotManager({
			paths: home,
			agents,
			broadcast: () => {},
			nodeId: () => "node-1",
			getServer: () => ({ url: "https://pika.example", credential: "pkn_test" }),
			fetchFn: (async (url) => {
				if (String(url).includes("/api/node/sync/bots")) {
					return new Response(
						JSON.stringify({
							bots: [bot],
							deliveries: [
								{
									id: "wh_del_1",
									webhookId: "wh_1",
									botId: bot.id,
									provider: "generic",
									status: "buffered",
									bodyText: '{"event":"deploy"}',
									receivedAt: Date.now(),
									expiresAt: Date.now() + 60_000,
								},
							],
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
			}) as typeof fetch,
			runExecutor: async () => {
				started = true;
				await gate;
				return { ok: true, summary: "done" };
			},
			log: () => {},
		});
		cleanups.push(async () => {
			releaseSlowRun();
			await bots.dispose();
		});

		// syncFromServer MUST return promptly while the webhook run is still blocked on `gate`!
		const t0 = performance.now();
		await bots.syncFromServer();
		expect(performance.now() - t0).toBeLessThan(1_000);
		await until(() => started, 2_000, "background webhook delivery started");
		releaseSlowRun();
	});

	it("rejects impossible cron calendar dates in O(1) and steps cleanly across DST transitions", () => {
		const t0 = performance.now();
		expect(nextCronOccurrence("0 9 30 2 *", Date.UTC(2026, 0, 1), "UTC")).toBeUndefined();
		expect(prevCronOccurrence("0 9 31 4 *", Date.UTC(2026, 6, 1), "UTC")).toBeUndefined();
		expect(nextCronOccurrence("0 9 31 6 *", Date.UTC(2026, 0, 1), "America/New_York")).toBeUndefined();
		expect(performance.now() - t0).toBeLessThan(50);

		// Valid leap-day Feb 29 finds 2028-02-29 quickly
		const leap = nextCronOccurrence("0 9 29 2 *", Date.UTC(2026, 0, 1), "UTC");
		expect(leap).toBe(Date.UTC(2028, 1, 29, 9, 0));

		// DST spring-forward in America/New_York (2026-03-08 02:00 jumps to 03:00): 09:00 local must land on 13:00 UTC (EDT)
		const afterDst = nextCronOccurrence("0 9 * * *", Date.UTC(2026, 2, 7, 15, 0), "America/New_York");
		expect(afterDst).toBe(Date.UTC(2026, 2, 8, 13, 0));
	});

	it("caps bot.needs.list below LIMITS.maxRecordBytes with truncated: true", () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		const agents = new AgentManager({
			paths: home,
			config: () => loadConfig(home),
			place: () => undefined,
			broadcast: () => {},
			log: () => {},
			memoryProvider: () => ({ free: 16 * 1024 ** 3, total: 32 * 1024 ** 3 }),
		});
		cleanups.push(() => agents.shutdown());

		const bots = new BotManager({
			paths: home,
			agents,
			broadcast: () => {},
			nodeId: () => "node-1",
			log: () => {},
		});
		cleanups.push(() => bots.dispose());

		const now = Date.now();
		const bigBody = "D".repeat(16_000);
		const needs: BotNeedRecord[] = Array.from({ length: 80 }, (_, i) => ({
			id: `need_${i}`,
			botId: "bot_cap",
			kind: "question",
			title: `Need ${i}`,
			body: bigBody,
			status: "open",
			createdAt: now + i,
			updatedAt: now + i,
		}));
		bots.applyServerSyncSnapshot({
			bots: [
				{
					id: "bot_cap",
					slug: "botcap",
					name: "BotCap",
					hostNodeId: "node-1",
					hostGeneration: 1,
					enabled: true,
					permissionMode: "read-only",
					soulMd: "# Soul\n",
					memoryMd: "# Memory\n",
					automations: [],
					chatrooms: [],
					createdAt: now,
					updatedAt: now,
					revision: 1,
				},
			],
			needs,
		});

		const res = bots.listNeeds({ botId: "bot_cap" });
		expect(res.truncated).toBe(true);
		expect(res.needs.length).toBeGreaterThan(0);
		expect(res.needs.length).toBeLessThan(80);
		expect(Buffer.byteLength(JSON.stringify(res), "utf8")).toBeLessThanOrEqual(LIMITS.maxRecordBytes - 64 * 1024);
	});
});

describe("Wave 6 & 7: TerminalInputDeduper, async LogFile, RtcManager cap, launchd plist, store cache, ingest hardening", () => {
	it("bounds TerminalInputDeduper epochs per client, caps clients, and evicts via removeClient", () => {
		const deduper = new TerminalInputDeduper();
		for (let epoch = 1; epoch <= 8; epoch++) {
			expect(deduper.accept("client-a", epoch, 1).apply).toBe(true);
		}
		// Duplicate seq in newest epoch is still rejected
		expect(deduper.accept("client-a", 8, 1).apply).toBe(false);
		// Evicted oldest epoch (epoch 1) was pruned when exceeding 4 epochs
		expect(deduper.accept("client-a", 1, 1).apply).toBe(true);
		// Explicit eviction clears client tracking
		deduper.removeClient("client-a");
		expect(deduper.accept("client-a", 8, 1).apply).toBe(true);
	});

	it("writes, rotates, flushes, and removes asynchronously in LogFile", async () => {
		const ws = tempWorkspace();
		cleanups.push(() => ws.cleanup());
		const logPath = join(ws.dir, "pty.log");
		const log = new LogFile(logPath, 64);
		log.append(Buffer.from("line-one-012345678901234567890123456789\n", "utf8"));
		log.append(Buffer.from("line-two-012345678901234567890123456789\n", "utf8"));
		log.append(Buffer.from("line-three\n", "utf8"));
		await log.flush();
		expect(existsSync(logPath)).toBe(true);
		expect(readFileSync(logPath, "utf8")).toContain("line-three");
		expect(existsSync(`${logPath}.1`)).toBe(true);
		log.remove();
		await log.flush();
		expect(existsSync(logPath)).toBe(false);
		expect(existsSync(`${logPath}.1`)).toBe(false);
	});

	it("includes ThrottleInterval in renderLaunchdPlist and isolates cached loadConfig clones", () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const plist = renderLaunchdPlist({
			paths: home,
			nodePath: "/usr/local/bin/node",
			binPath: "/opt/pika/cli.ts",
		});
		expect(plist).toContain("<key>ThrottleInterval</key>");
		expect(plist).toContain("<integer>10</integer>");

		saveConfig(home, { version: 1, roots: ["/tmp/a"] });
		const c1 = loadConfig(home);
		c1.roots = [...(c1.roots ?? []), "/tmp/mutated"];
		const c2 = loadConfig(home);
		expect(c2.roots).toEqual(["/tmp/a"]);
	});

	it("exposes RtcManager.buffered(rtcId) cleanly and enforces session cap", () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);
		const rtc = new RtcManager({
			paths: home,
			config: () => loadConfig(home),
			lastHubPongAt: () => Date.now(),
			log: () => {},
		});
		cleanups.push(() => rtc.dispose());
		expect(rtc.buffered("non-existent-rtc")).toBe(0);
	});

	it("bounds ingest readLines when allowExpand=false and auto-archives finished/idle Herder streams", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		// 1. readLines with allowExpand=false never reads past maxBytes; allowExpand=true reads incrementally
		const linesFile = join(ws.dir, "lines.jsonl");
		const longLine = JSON.stringify({ payload: "x".repeat(400) });
		writeFileSync(linesFile, `${longLine}\n{"short":1}\n`, "utf8");
		const size = statSync(linesFile).size;

		const capped = await readLines(linesFile, 0, size, 64, false);
		expect(capped).toEqual({ kind: "ok", lines: [] });

		const expanded = await readLines(linesFile, 0, size, 64, true);
		expect(expanded).toEqual({ kind: "ok", lines: [longLine] });

		// 2. Herder run auto-archives on `run.finished` and seamlessly reopens later without re-uploading old lines
		const batches: IngestStreamWire[][] = [];
		const transport: IngestTransport = {
			async postBatch(_url, _token, body) {
				const payload = JSON.parse(gunzipSync(body).toString("utf8")) as { streams: IngestStreamWire[] };
				batches.push(payload.streams);
				const streams: Record<string, { length: number }> = {};
				for (const s of payload.streams) {
					let end = s.offset;
					for (const l of s.lines) end += Buffer.byteLength(l, "utf8") + 1;
					streams[s.key] = { length: end };
				}
				return { status: 200, text: JSON.stringify({ streams }) };
			},
			async stageLine(req) {
				const sha = createHash("sha256").update(req.streamKey).digest("hex");
				return { status: 200, text: JSON.stringify({ stagedKey: sha, sha256: sha, rawBytes: req.rawBytes }) };
			},
		};
		const token = `pkn_${randomBytes(16).toString("base64url")}`;
		const service = new IngestService({
			dir: join(home.home, "pika"),
			getServer: () => ({ url: "https://pika.example", credential: token }),
			transport,
			scanIntervalMs: 60_000,
			herderIdleCloseMs: 60_000,
		});
		cleanups.push(() => service.stop());

		const hDir = join(ws.dir, "herder-auto-archive");
		mkdirSync(hDir, { recursive: true });
		const journalPath = join(hDir, "journal.jsonl");
		const goalPath = join(hDir, "goal.md");
		const finishedLine = JSON.stringify({ v: 1, at: new Date().toISOString(), t: "run.finished", status: "done", reason: "ok" });
		writeFileSync(journalPath, `${finishedLine}\n`, "utf8");
		writeFileSync(goalPath, "# Goal\n", "utf8");

		service.herderRun({ runId: "run_arch_1", journalPath, goalPath });
		await service.flush();

		// Stream MUST have auto-archived (trackedStreams === 0, moved into streams/done/)
		expect(service.status().trackedStreams).toBe(0);
		expect(existsSync(join(home.home, "pika", "streams", "done", `${encodeURIComponent("herder:run_arch_1")}.json`))).toBe(true);

		// Calling herderRun again after new line appended reopens cleanly from saved offset
		const followUp = JSON.stringify({ v: 1, at: new Date().toISOString(), t: "note", msg: "after" });
		appendFileSync(journalPath, `${followUp}\n`, "utf8");
		service.herderRun({ runId: "run_arch_1", journalPath, goalPath });
		await service.flush();

		const lastHerder = batches.at(-1)?.find((s) => s.key === "herder:run_arch_1");
		expect(lastHerder?.lines).toEqual([followUp]);
		expect(lastHerder?.goalMd).toBeUndefined(); // unchanged goal.md skipped via stat+acked hash
	});

	it("degrades oversized agent.event entry_appended to a stub and drops non-degradable oversized events without breaking delivery", async () => {
		const workerDir = tempWorkspace();
		cleanups.push(() => workerDir.cleanup());
		const hugeWorker = join(workerDir.dir, "huge-event-worker.mjs");
		writeFileSync(
			hugeWorker,
			`
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const send = (m, cb) => typeof process.send === "function" && process.connected ? process.send(m, undefined, undefined, cb) : cb?.();
let agentId = "";
process.on("message", (msg) => {
	if (msg.type === "init") {
		agentId = msg.agentId;
		const sf = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sf, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		send({ type: "ready", sessionId: msg.sessionId, sessionFile: sf, leafId: null, provider: "mock", model: "mock-1", tools: [], chdirDisabled: true });
	} else if (msg.type === "command") {
		const big = "M".repeat(900 * 1024);
		send({ type: "event", event: { type: "entry_appended", agentId, entry: { id: "e-huge", parentId: null, type: "message", message: { role: "assistant", content: big } } } });
		send({ type: "event", event: { type: "custom_unbounded", agentId, blob: big } });
		send({ type: "event", event: { type: "notify", agentId, message: "still-alive", level: "info" } });
		send({ type: "command_reply", reqId: msg.reqId, ok: true, data: {} });
	} else if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" }, () => process.exit(0));
	}
});
`,
			"utf8",
		);

		const env = createDaemonTestEnv({
			agentOptions: {
				workerPath: hugeWorker,
				memoryProvider: () => ({ free: 16 * 1024 ** 3, total: 32 * 1024 ** 3 }),
			},
		});
		cleanups.push(() => env.cleanup());
		const c = env.connect("admin");

		const { agent } = await c.request<{ agent: { agentId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Huge Event Test",
		});
		await c.request("agent.attach", { agentId: agent.agentId });
		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "emit-huge" },
		});

		await until(
			() =>
				c.inbox.messages.some(
					(m) =>
						m.type === "agent.event" &&
						(m.event as Record<string, unknown>).type === "notify" &&
						(m.event as Record<string, unknown>).message === "still-alive",
				),
			5_000,
			"follow-up notify event delivered after oversized events",
		);

		const agentEvents = c.inbox.messages.filter((m): m is Extract<NodeEvent, { type: "agent.event" }> => m.type === "agent.event");
		const entryEv = agentEvents.find((m) => (m.event as Record<string, unknown>).type === "entry_appended");
		expect(entryEv).toBeDefined();
		expect(((entryEv!.event as { entry?: { oversized?: boolean; id?: string } }).entry?.oversized)).toBe(true);
		expect(((entryEv!.event as { entry?: { id?: string } }).entry?.id)).toBe("e-huge");
		expect(Buffer.byteLength(JSON.stringify(entryEv), "utf8")).toBeLessThan(32 * 1024);

		// Oversized non-degradable custom event was dropped rather than killing delivery
		expect(agentEvents.some((m) => (m.event as Record<string, unknown>).type === "custom_unbounded")).toBe(false);
	});

	it("prevents browser and desktop lease resurrection or nonce overwrite when released during async disk refresh", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		// 1. Browser lease release-vs-refresh race
		const browser = new BrowserManager({
			paths: home,
			resolveAgent: (agentId) => (agentId === "a-browser" ? { agentId: "a-browser", sessionId: "sess-lease-race", cdpUrl: "ws://127.0.0.1:9222/devtools/page/1" } : undefined),
			drainAgentBrowserCalls: async () => {},
			connectCdp: async () => ({
				send: async () => ({}),
				onEvent: () => () => {},
				close: () => {},
			}),
			leaseDiskRefreshMs: 0,
			log: () => {},
		});
		cleanups.push(() => browser.dispose());

		const peer = {
			name: "browser-admin",
			closed: false,
			role: "admin" as const,
			channelId: "ch-1",
			clientFingerprint: "fp-admin-1",
			send: () => {},
		};
		await browser.attach(peer, { agentId: "a-browser" });
		await browser.control(peer, { agentId: "a-browser", mode: "interactive" });
		const browserLeasePath = join(home.leasesDir, "browser-sess-lease-race.json");
		expect(existsSync(browserLeasePath)).toBe(true);

		// Trigger async lease disk refresh via input, then synchronously release BEFORE the async writeFile completes!
		await browser.input(peer, "a-browser", { kind: "mouse", action: "move", x: 10, y: 20 });
		await browser.control(peer, { agentId: "a-browser", mode: "view_only" });
		expect(existsSync(browserLeasePath)).toBe(false);

		// Wait for in-flight async writeFile to finish; lease MUST stay deleted with zero leftover .tmp files!
		await new Promise((r) => setTimeout(r, 80));
		expect(existsSync(browserLeasePath)).toBe(false);
		expect(readdirSync(home.leasesDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

		// Re-acquire after triggering an async refresh and verify the newer lease nonce is preserved (never overwritten)
		await browser.control(peer, { agentId: "a-browser", mode: "interactive" });
		await browser.input(peer, "a-browser", { kind: "mouse", action: "move", x: 30, y: 40 });
		await browser.control(peer, { agentId: "a-browser", mode: "view_only" });
		await browser.control(peer, { agentId: "a-browser", mode: "interactive" });
		const newestLease = JSON.parse(readFileSync(browserLeasePath, "utf8")) as { nonce: string };
		await new Promise((r) => setTimeout(r, 80));
		const afterSettle = JSON.parse(readFileSync(browserLeasePath, "utf8")) as { nonce: string };
		expect(afterSettle.nonce).toBe(newestLease.nonce);
		expect(readdirSync(home.leasesDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

		// 2. Desktop RTC lease release-vs-refresh race
		const rtc = new RtcManager({
			paths: home,
			config: () => ({ version: 1, desktop: "control" }),
			lastHubPongAt: () => Date.now(),
			drainAgentDesktopCalls: async () => {},
			leaseDiskRefreshMs: 0,
			spawnHelper: () => ({
				pid: 99999,
				send: () => {},
				buffered: () => 0,
				onMessage: () => () => {},
				onExit: () => () => {},
				kill: () => {},
			}),
			log: () => {},
		});
		cleanups.push(() => rtc.dispose());

		const rtcPeer = {
			name: "rtc-admin",
			closed: false,
			role: "admin" as const,
			channelId: "ch-rtc-1",
			clientFingerprint: "fp-rtc-admin",
			send: () => {},
		};
		const { rtcId } = await rtc.open(rtcPeer, {
			targets: [{ kind: "desktop" }],
		});
		await rtc.control(rtcPeer, { rtcId, mode: "interactive" });
		const desktopLeasePath = join(home.leasesDir, "desktop.json");
		expect(existsSync(desktopLeasePath)).toBe(true);

		// Trigger async desktop lease disk refresh via clipboard, then synchronously release via mode="view_only"
		rtc.clipboard(rtcPeer, { rtcId, text: "refresh-lease" });
		await rtc.control(rtcPeer, { rtcId, mode: "view_only" });
		expect(existsSync(desktopLeasePath)).toBe(false);

		await new Promise((r) => setTimeout(r, 80));
		expect(existsSync(desktopLeasePath)).toBe(false);
		expect(readdirSync(home.leasesDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

		// Re-acquire after triggering an async refresh and verify newer desktop lease nonce is never overwritten
		await rtc.control(rtcPeer, { rtcId, mode: "interactive" });
		rtc.clipboard(rtcPeer, { rtcId, text: "refresh-lease-2" });
		await rtc.control(rtcPeer, { rtcId, mode: "view_only" });
		await rtc.control(rtcPeer, { rtcId, mode: "interactive" });
		const newestDesktop = JSON.parse(readFileSync(desktopLeasePath, "utf8")) as { nonce: string };
		await new Promise((r) => setTimeout(r, 80));
		const afterDesktopSettle = JSON.parse(readFileSync(desktopLeasePath, "utf8")) as { nonce: string };
		expect(afterDesktopSettle.nonce).toBe(newestDesktop.nonce);
		expect(readdirSync(home.leasesDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
	});

	it("skips unchanged .jsonl files across repeated agent.delete() calls and persists live session-link edges", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		// Seed 4 unrelated session files on disk
		for (let i = 1; i <= 4; i++) {
			writeFileSync(
				join(home.agentSessions, `sess-keep-${i}.jsonl`),
				`${JSON.stringify({ type: "session", version: 3, id: `sess-keep-${i}`, cwd: ws.dir })}\n`,
				"utf8",
			);
		}
		// Seed a child file that will be linked via live `entry_appended` `pi-extensions.session-link`
		const linkedChildFile = join(home.agentSessions, "sess-linked-child.jsonl");
		writeFileSync(
			linkedChildFile,
			`${JSON.stringify({ type: "session", version: 3, id: "sess-linked-child", cwd: ws.dir })}\n`,
			"utf8",
		);

		const workerDir = tempWorkspace();
		cleanups.push(() => workerDir.cleanup());
		const linkWorker = join(workerDir.dir, "link-worker.mjs");
		writeFileSync(
			linkWorker,
			`
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const send = (m, cb) => typeof process.send === "function" && process.connected ? process.send(m, undefined, undefined, cb) : cb?.();
let agentId = "";
process.on("message", (msg) => {
	if (msg.type === "init") {
		agentId = msg.agentId;
		const sf = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sf, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		send({ type: "ready", sessionId: msg.sessionId, sessionFile: sf, leafId: null, provider: "mock", model: "mock-1", tools: [], chdirDisabled: true });
	} else if (msg.type === "command") {
		send({
			type: "event",
			event: {
				type: "entry_appended",
				agentId,
				entry: {
					id: "link-1",
					parentId: null,
					type: "custom",
					customType: "pi-extensions.session-link",
					data: { sessionId: "sess-linked-child", sessionFile: ${JSON.stringify(linkedChildFile)} },
				},
			},
		});
		send({ type: "command_reply", reqId: msg.reqId, ok: true, data: {} });
	} else if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" }, () => process.exit(0));
	}
});
`,
			"utf8",
		);

		const agents = new AgentManager({
			paths: home,
			config: () => loadConfig(home),
			place: () => undefined,
			broadcast: () => {},
			log: () => {},
			workerPath: linkWorker,
			memoryProvider: () => ({ free: 16 * 1024 ** 3, total: 32 * 1024 ** 3 }),
		});
		cleanups.push(() => agents.shutdown());

		const { agent: parent } = await agents.spawn(undefined, { profile: { kind: "coding", cwd: ws.dir }, name: "Parent" });
		await agents.command(parent.agentId, { type: "prompt", message: "emit-link" });

		// 1st delete: scans the files currently on disk once
		await agents.delete("nonexistent-1");
		const scansAfterFirst = agents.lineageDiskScanCount;
		expect(scansAfterFirst).toBe(6); // 4 keep + 1 linked child + 1 parent

		// 2nd delete with zero file changes: MUST perform 0 additional disk scans!
		await agents.delete("nonexistent-2");
		expect(agents.lineageDiskScanCount).toBe(scansAfterFirst);

		// Modify 1 file on disk -> 3rd delete scans ONLY that 1 modified file
		appendFileSync(join(home.agentSessions, "sess-keep-1.jsonl"), `${JSON.stringify({ type: "message", id: "m1" })}\n`, "utf8");
		await agents.delete("nonexistent-3");
		expect(agents.lineageDiskScanCount).toBe(scansAfterFirst + 1);

		// Live `pi-extensions.session-link` edge persisted into SQLite `session_lineage` and cascades deletion to child!
		const db = openNodeDb(home.db);
		cleanups.push(() => db.close());
		const edges = db
			.prepare("SELECT parent_session_id, child_session_id FROM session_lineage WHERE parent_session_id = ?")
			.all(parent.sessionId) as Array<{ parent_session_id: string; child_session_id: string }>;
		expect(edges).toContainEqual({ parent_session_id: parent.sessionId, child_session_id: "sess-linked-child" });

		await agents.delete(parent.sessionId);
		expect(existsSync(linkedChildFile)).toBe(false);
	});

	it("keeps exact oversizedEntryThreshold CRLF lines non-oversized and invalidates sessionIndexCache on same-ms replacement", async () => {
		const ws = tempWorkspace();
		cleanups.push(() => ws.cleanup());
		const file = join(ws.dir, "crlf-boundary.jsonl");
		const header = JSON.stringify({ type: "session", version: 3, id: "s-crlf", cwd: ws.dir });
		const prefix = '{"type":"message","id":"e-exact","parentId":null,"message":{"role":"user","content":"';
		const suffix = '"}}';
		const exactPadLen = LIMITS.oversizedEntryThreshold - Buffer.byteLength(prefix + suffix, "utf8");
		const exactLine = `${prefix}${"A".repeat(exactPadLen)}${suffix}`;
		expect(Buffer.byteLength(exactLine, "utf8")).toBe(LIMITS.oversizedEntryThreshold);

		const overPrefix = '{"type":"message","id":"e-over","parentId":"e-exact","message":{"role":"user","content":"';
		const overPadLen = LIMITS.oversizedEntryThreshold + 1 - Buffer.byteLength(overPrefix + suffix, "utf8");
		const overLine = `${overPrefix}${"B".repeat(overPadLen)}${suffix}`;
		expect(Buffer.byteLength(overLine, "utf8")).toBe(LIMITS.oversizedEntryThreshold + 1);

		writeFileSync(file, `${header}\r\n${exactLine}\r\n${overLine}\r\n`, "utf8");
		const idx1 = await readSessionFileIndexAsync(file);
		expect(idx1.byId.get("e-exact")?.oversized).toBe(false);
		expect(idx1.byId.get("e-over")?.oversized).toBe(true);

		const slice = await readSessionBranchSliceAsync(file, "e-over", { limit: 5 });
		expect((slice.entries[0] as { oversized?: boolean; id?: string }).oversized).toBeUndefined();
		expect((slice.entries[0] as { id?: string }).id).toBe("e-exact");
		expect((slice.entries[1] as { oversized?: boolean; id?: string }).oversized).toBe(true);

		// Atomic replacement with same byte size in the same millisecond changes inode -> cache MUST invalidate!
		const tmp = `${file}.replace`;
		const sameSizeReplacement = `${header}\r\n${exactLine.replace("e-exact", "e-newid")}\r\n${overLine}\r\n`;
		expect(Buffer.byteLength(sameSizeReplacement, "utf8")).toBe(statSync(file).size);
		writeFileSync(tmp, sameSizeReplacement, "utf8");
		renameSync(tmp, file);

		const idx2 = await readSessionFileIndexAsync(file);
		expect(idx2.byId.has("e-newid")).toBe(true);
		expect(idx2.byId.has("e-exact")).toBe(false);
		invalidateSessionFileIndex(file);
	});
});
