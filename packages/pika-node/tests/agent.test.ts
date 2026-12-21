/**
 * Comprehensive RFC-004 Phase 2 & RFC-007 §3.4 tests for the per-root-session `agent-host` pool:
 * - Pure-headless SDK built-ins (`mcp`, `codemode`, `tool_search`) under `noExtensions: true, noThemes: true`,
 *   `process.chdir.disabled === true`, and `./pika/index.ts` strictly last
 * - IPC-only `host-config` (never leaks `PIKA_TOKEN` into child `process.env`) & `--max-old-space-size`
 * - `SIGKILL` `host_exit` isolation (session B unaffected, `pendingRequests` cleared, trailing `toolCall`
 *   repaired with synthetic interrupted `toolResult` on resume and never auto-replayed)
 * - `33`rd concurrent hydration FIFO queue (`busy_queued`) + low-RAM eviction of oldest warm-idle unpinned worker
 * - `2 MiB` oversized `SessionEntry` stub in `agent.attach` / `agent.entries` + `<= 512 KiB` chunked `agent.entry_read`
 * - `33 ms` delta coalescing barrier flush before `message_end` / `entry_appended` / `turn_end` / `extension_ui_request` / `host_exit`
 * - `agent.archive`, header-verified `agent.resume` (`origin_unavailable`), and recursive `agent.delete` + offline `pending_node_deletes`
 * - Clean `idleHibernateMs` hibernation (`runState: "hibernated"`, no `host_exit` crash)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentHostContext } from "@pika/agent-modules/host-context";
import {
	isAgentAttachResult,
	isAgentInfo,
	isAgentSlashCommand,
	isOrchestrationStateSnapshot,
	LIMITS,
	parseNodeMessage,
	producerJsonBudgetForFrame,
	utf8Length,
	type AgentAttachEntry,
	type AgentInfo,
	type AgentSlashCommand,
	type OrchestrationStateSnapshot,
	type OversizedSessionEntryStub,
} from "@pika/protocol/protocol";
import { readSessionNameFromFile } from "../src/agent.ts";
import {
	collectAvailableCommands,
	DeltaCoalescer,
	extractContextUsage,
	normalizeAgentSessionName,
	probeHeadlessBuiltins,
	resolveAgentModulePaths,
	resolveEnabledOptionalModules,
	SessionEntrySyncer,
	toWireSessionEntry,
} from "../src/agent-host.ts";
import { ensureDirs } from "../src/paths.ts";
import { NODE_DB_SCHEMA_VERSION, openNodeDb } from "../src/node-db.ts";
import { loadConfig } from "../src/store.ts";
import {
	createDaemonTestEnv,
	makeMockEventPeer,
	readSessionRows,
	REAL_AGENT_WORKER as REAL_WORKER,
	ROOT,
	seedSessionRows,
	tempHome,
	tempWorkspace,
	until,
	writeJsonl,
	writeMockWorkerScript,
	type DaemonTestEnv,
	type InnerClient,
} from "./support.ts";

const activeEnvs: DaemonTestEnv[] = [];

afterEach(async () => {
	while (activeEnvs.length > 0) await activeEnvs.pop()!.cleanup();
});

const nextStatus = (
	c: InnerClient,
	agentId: string,
	pred: (agent: AgentInfo) => boolean,
	label: string,
	timeoutMs = 5_000,
) => c.inbox.next((m) => m.type === "agent.status" && (m.agent as AgentInfo).agentId === agentId && pred(m.agent as AgentInfo), timeoutMs, label);

function createEnv(
	options: {
		maxHostWorkers?: number;
		idleHibernateMs?: number;
		memoryProvider?: () => { free: number; total: number };
		hostWorkerMaxOldSpaceMb?: number;
		optionalModules?: string[];
		workerPath?: string;
		injectFauxProvider?: boolean;
		skipAgentModules?: boolean;
		beforeDaemon?: (home: ReturnType<typeof tempHome>, workspace: ReturnType<typeof tempWorkspace>) => void;
	} = {},
): DaemonTestEnv {
	const { hostWorkerMaxOldSpaceMb, optionalModules, beforeDaemon, ...agentOptions } = options;
	const env = createDaemonTestEnv({
		config: {
			...(hostWorkerMaxOldSpaceMb ? { hostWorkerMaxOldSpaceMb } : {}),
			...(optionalModules ? { optionalModules } : {}),
		},
		...(beforeDaemon ? { beforeDaemon } : {}),
		agentOptions,
	});
	activeEnvs.push(env);
	return env;
}

describe("RFC-004 Phase 2 & RFC-007 §3.4 per-root-session agent-host", () => {
	it("explicitly loads mcp, codemode, and tool_search under noExtensions: true and keeps ./pika/index.ts last", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		try {
			ensureDirs(home);
			const builtins = await probeHeadlessBuiltins(ws.dir, home.agentDir);
			expect(builtins.some((name) => name.includes("mcp") || name === "/mcp")).toBe(true);
			expect(builtins.some((name) => name.includes("codemode"))).toBe(true);
			expect(builtins.some((name) => name.includes("tool_search"))).toBe(true);

			const resolved = resolveAgentModulePaths();
			expect(resolved.extensionPaths.some((p) => p.endsWith(join("orchestration", "council.ts")))).toBe(false);
			expect(resolved.extensionPaths.at(-1)?.endsWith(join("pika", "index.ts"))).toBe(true);

			const resolvedWithCouncil = resolveAgentModulePaths(["council"]);
			expect(resolvedWithCouncil.extensionPaths.at(-2)?.endsWith(join("orchestration", "council.ts"))).toBe(true);
			expect(resolvedWithCouncil.extensionPaths.at(-1)?.endsWith(join("pika", "index.ts"))).toBe(true);

			expect(resolveEnabledOptionalModules(["council", "  "], { PIKA_OPTIONAL_MODULES: "council, extra " })).toEqual([
				"council",
				"extra",
			]);
		} finally {
			home.cleanup();
			ws.cleanup();
		}
	});

	it("passes host-config strictly over IPC (never ambient PIKA_TOKEN), roots PI_CODING_AGENT_DIR under node home, sets --max-old-space-size, and disables process.chdir", async () => {
		const prevToken = process.env.PIKA_TOKEN;
		process.env.PIKA_TOKEN = "pkn_ambient_leak_should_be_stripped";
		try {
			const env = createEnv({ hostWorkerMaxOldSpaceMb: 1536, optionalModules: ["council"] });
			expect(loadConfig(env.home)?.optionalModules).toEqual(["council"]);
			const c = env.connect("admin");
			const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name: "IPC Check" });
			const { response } = await c.request<{ response: { data: Record<string, unknown> } }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: "CHECK_ENV_ISOLATION" },
			});
			expect(response.data.hasAmbientToken).toBe(false);
			expect(response.data.hasAmbientUrl).toBe(false);
			expect(response.data.piCodingAgentDir).toBe(env.home.agentDir);
			// Wave 2 invariant: zero `pkn_` credentials in agent-host workers!
			expect(response.data.ipcTokenPresent).toBe(false);
			expect(response.data.ipcAgentDir).toBe(env.home.agentDir);
			expect(response.data.ipcOptionalModules).toEqual(["council"]);
			expect(response.data.chdirDisabled).toBe(true);
			expect(response.data.execArgv).toContain("--max-old-space-size=1536");
		} finally {
			if (prevToken === undefined) delete process.env.PIKA_TOKEN;
			else process.env.PIKA_TOKEN = prevToken;
		}
	});

	it("isolates SIGKILL host_exit to session A (session B unaffected, pendingRequests cleared, trailing toolCall repaired without replay)", async () => {
		const env = createEnv();
		const c = env.connect("admin");

		const { agent: a } = await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name: "Session A" });
		const { agent: b } = await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name: "Session B" });
		expect(a.pid).toBeDefined();
		expect(b.pid).toBeDefined();
		expect(a.pid).not.toBe(b.pid);

		await c.request("agent.attach", { agentId: a.agentId });
		await c.request("agent.attach", { agentId: b.agentId });

		// Put session A in-flight with a trailing toolCall + pending UI request
		await c.request("agent.command", { agentId: a.agentId, command: { type: "prompt", message: "HANG_WITH_TOOL_CALL tc-danger-1" } });
		await c.inbox.waitFor(
			(m) =>
				m.type === "agent.status" && (m.agent as AgentInfo).agentId === a.agentId && (m.agent as AgentInfo).pendingRequests.length === 1,
		);

		// SIGKILL session A's worker directly
		process.kill(a.pid!, "SIGKILL");

		const hostExit = await c.inbox.waitFor(
			(m) => m.type === "agent.event" && m.agentId === a.agentId && (m.event as Record<string, unknown>).type === "host_exit",
		);
		expect(hostExit.event).toMatchObject({
			type: "host_exit",
			agentId: a.agentId,
			signal: "SIGKILL",
			lostRun: true,
		});

		const statusAfterCrash = await c.inbox.waitFor(
			(m) => m.type === "agent.status" && (m.agent as AgentInfo).agentId === a.agentId && (m.agent as AgentInfo).runState === "interrupted",
		);
		expect((statusAfterCrash.agent as AgentInfo).pendingRequests).toEqual([]);

		// Session B continues completely uninterrupted
		const bReply = await c.request<{ response: { command: string } }>("agent.command", {
			agentId: b.agentId,
			command: { type: "prompt", message: "still alive?" },
		});
		expect(bReply.response.command).toBe("prompt");

		// Resuming session A appends a synthetic interrupted toolResult for tc-danger-1 (never auto-replaying)
		await c.request("agent.resume", { sessionId: a.sessionId });
		const attachedA = await c.request<{ entries: AgentAttachEntry[] }>("agent.attach", { agentId: a.agentId });
		const syntheticResult = attachedA.entries.find((e) => {
			if ("oversized" in e) return false;
			const msg = e.message as Record<string, unknown> | undefined;
			return msg?.role === "toolResult" && msg?.toolCallId === "tc-danger-1" && msg?.isError === true;
		});
		expect(syntheticResult).toBeDefined();
	}, 20_000);

	it("enforces MAX_HOST_WORKERS = 32 with FIFO queueing (33rd returns busy_queued) and evicts warm-idle workers under low RAM", async () => {
		const env = createEnv({ maxHostWorkers: 32 });
		const c = env.connect("admin");

		// Spawn 32 pinned/busy workers so none can be evicted
		const spawned: AgentInfo[] = [];
		for (let i = 0; i < 32; i++) {
			const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name: `W-${i + 1}` });
			await c.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "STAY_RUNNING" } });
			spawned.push(agent);
		}
		expect(env.daemon.agents.liveCount).toBe(32);

		// 33rd concurrent hydration must return `busy_queued` and enter FIFO queue
		const err33 = await c.requestError("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name: "W-33" });
		expect(err33.code).toBe("busy_queued");
		expect(env.daemon.agents.queuedCount).toBe(1);

		// Stopping worker #1 opens a slot and drains the 33rd worker from the FIFO queue automatically
		await c.request("agent.stop", { agentId: spawned[0]!.agentId, signal: "SIGKILL" });
		await until(() => env.daemon.agents.queuedCount === 0 && env.daemon.agents.liveCount === 32, 10_000, "33rd queued worker hydrated");

		// Low-RAM envelope test: evicts oldest warm-idle unpinned worker when free RAM < max(2 GiB, 10% total)
		let lowRam = false;
		const memEnv = createEnv({
			maxHostWorkers: 4,
			memoryProvider: () => (lowRam ? { free: 512 * 1024 * 1024, total: 16 * 1024 ** 3 } : { free: 8 * 1024 ** 3, total: 16 * 1024 ** 3 }),
		});
		const mc = memEnv.connect("admin");
		const { agent: idleOld } = await mc.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: memEnv.workspace.dir }, name: "OldIdle" });
		expect(memEnv.daemon.agents.liveCount).toBe(1);
		lowRam = true;
		// Even with lowRam, evicting oldest warm-idle unpinned worker happens before rejecting with busy_queued
		const memErr = await mc.requestError("agent.spawn", { profile: { kind: "coding", cwd: memEnv.workspace.dir }, name: "NewUnderPressure" });
		expect(memErr.code).toBe("busy_queued");
		const listed = await mc.request<{ agents: AgentInfo[] }>("agent.list");
		expect(listed.agents.find((a) => a.agentId === idleOld.agentId)?.runState).toBe("hibernated");
	}, 45_000);

	it("returns oversized stubs (> 256 KiB) in attach/entries and streams a 2 MiB entry via <= 512 KiB entry_read chunks", async () => {
		const env = createEnv();
		const c = env.connect("admin");
		const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name: "BigEntry" });
		await c.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "first normal message" } });
		await c.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "WRITE_OVERSIZED_2MIB" } });

		const attached = await c.request<{
			entries: AgentAttachEntry[];
			leafId: string | null;
			hasMoreBefore: boolean;
			resync: boolean;
		}>("agent.attach", { agentId: agent.agentId, limit: 10 });
		expect(attached.resync).toBe(false);
		const stub = attached.entries.find((e): e is OversizedSessionEntryStub => "oversized" in e && e.oversized === true);
		expect(stub).toBeDefined();
		expect(stub!.id).toBe("entry-2mib");
		expect(stub!.byteLength).toBeGreaterThan(2 * 1024 * 1024);

		// Oversized length (> 512 KiB) must be rejected
		const tooBig = await c.requestError("agent.entry_read", {
			agentId: agent.agentId,
			entryId: stub!.id,
			offset: 0,
			length: LIMITS.maxEntryReadBytes + 1,
		});
		expect(tooBig.code).toBe("invalid");

		// Stream entire 2 MiB entry in <= 512 KiB chunks
		let offset = 0;
		let assembled = "";
		let chunks = 0;
		while (true) {
			const res = await c.request<{
				entryId: string;
				offset: number;
				byteLength: number;
				data: string;
				eof: boolean;
			}>("agent.entry_read", {
				agentId: agent.agentId,
				entryId: stub!.id,
				offset,
				length: LIMITS.maxEntryReadBytes,
			});
			expect(Buffer.byteLength(res.data, "utf8")).toBeLessThanOrEqual(LIMITS.maxEntryReadBytes);
			assembled += res.data;
			offset += Buffer.byteLength(res.data, "utf8");
			chunks++;
			if (res.eof) break;
		}
		expect(chunks).toBeGreaterThanOrEqual(4);
		const reconstructed = JSON.parse(assembled) as { id: string; message: { content: { text: string }[] } };
		expect(reconstructed.id).toBe("entry-2mib");
		expect(reconstructed.message.content[0]!.text.length).toBe(2 * 1024 * 1024);

		// Unknown afterEntryId triggers resync: true
		const resynced = await c.request<{ resync: boolean; entries: AgentAttachEntry[] }>("agent.attach", {
			agentId: agent.agentId,
			afterEntryId: "nonexistent-branch-id",
		});
		expect(resynced.resync).toBe(true);

		// Upward pagination via agent.entries
		const page = await c.request<{ entries: AgentAttachEntry[]; hasMoreBefore: boolean }>("agent.entries", {
			agentId: agent.agentId,
			beforeEntryId: "entry-2mib",
			limit: 1,
		});
		expect(page.entries.length).toBe(1);
		expect(page.hasMoreBefore).toBe(true);
	});

	it("coalesces deltas over 33 ms and flushes synchronously before lifecycle barriers (never echoing full message)", async () => {
		const emitted: Record<string, unknown>[] = [];
		const coalescer = new DeltaCoalescer((ev) => emitted.push(ev as unknown as Record<string, unknown>), 33);

		coalescer.push({ type: "message_update", agentId: "a1", messageId: "m1", contentIndex: 0, kind: "text_delta", delta: "Hel" });
		coalescer.push({ type: "message_update", agentId: "a1", messageId: "m1", contentIndex: 0, kind: "text_delta", delta: "lo " });
		coalescer.push({ type: "message_update", agentId: "a1", messageId: "m1", contentIndex: 0, kind: "text_delta", delta: "world" });
		expect(emitted.length).toBe(0);

		// Barrier event MUST flush buffered deltas synchronously BEFORE itself
		coalescer.push({ type: "turn_end", agentId: "a1" });
		expect(emitted.length).toBe(2);
		expect(emitted[0]).toEqual({
			type: "message_update",
			agentId: "a1",
			messageId: "m1",
			contentIndex: 0,
			kind: "text_delta",
			delta: "Hello world",
		});
		expect("message" in emitted[0]!).toBe(false);
		expect(emitted[1]).toEqual({ type: "turn_end", agentId: "a1" });
		expect(coalescer.rawSdkDeltas).toBe(3);
		expect(coalescer.coalescedWsFrames).toBe(1);

		// Bash delta barrier flush before extension_ui_request
		coalescer.push({ type: "bash_execution_update", agentId: "a1", toolCallId: "t1", delta: "line1\n", stream: "stdout" });
		coalescer.push({ type: "bash_execution_update", agentId: "a1", toolCallId: "t1", delta: "line2\n", stream: "stdout" });
		coalescer.push({
			type: "extension_ui_request",
			agentId: "a1",
			request: { id: "r1", method: "confirm", title: "Ok?", message: "Confirm", createdAt: Date.now() },
		});
		expect(emitted[2]).toMatchObject({ type: "bash_execution_update", delta: "line1\nline2\n" });
		expect(emitted[3]).toMatchObject({ type: "extension_ui_request" });
		coalescer.dispose();
	});

	it("returns origin_unavailable on missing or header-mismatched agent.resume, and drains offline pending_node_deletes recursively", async () => {
		const env = createEnv();
		const c = env.connect("admin");

		// Missing session -> origin_unavailable (never creates blank file)
		const missingErr = await c.requestError("agent.resume", { sessionId: "sess_does_not_exist" });
		expect(missingErr.code).toBe("origin_unavailable");

		// Mismatched header id -> origin_unavailable
		const badFile = join(env.home.agentSessions, "sess_mismatched.jsonl");
		writeFileSync(badFile, `${JSON.stringify({ type: "session", version: 3, id: "sess_other", cwd: env.workspace.dir })}\n`);
		const mismatchErr = await c.requestError("agent.resume", { sessionId: "sess_mismatched" });
		expect(mismatchErr.code).toBe("origin_unavailable");

		// Create root session + linked child session + spool cursor file
		const { agent: root } = await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name: "Root" });
		expect(root.sessionFile && existsSync(root.sessionFile)).toBe(true);

		const childId = "sess_child_1";
		const childFile = join(env.home.agentSessions, `${childId}.jsonl`);
		writeFileSync(
			childFile,
			`${JSON.stringify({ type: "session", version: 3, id: childId, parentSession: root.sessionFile, cwd: env.workspace.dir })}\n`,
		);
		const spoolFile = join(env.home.spoolDir, `${root.sessionId}.cursor.json`);
		writeFileSync(spoolFile, '{"offset":10}\n');

		// Archive unloads worker while preserving JSONL
		const archived = await c.request<{ agent: AgentInfo }>("agent.archive", { agentId: root.agentId, archived: true });
		expect(archived.agent.archived).toBe(true);
		expect(existsSync(root.sessionFile!)).toBe(true);

		// Valid resume succeeds and re-hydrates
		const resumed = await c.request<{ agent: AgentInfo }>("agent.resume", { sessionId: root.sessionId });
		expect(resumed.agent.archived).toBe(false);
		expect(resumed.agent.pid).toBeDefined();

		// Offline pending_node_deletes drains recursively: kills worker, purges spool cursor, unlinks root + child JSONL
		const results = await env.daemon.agents.drainPendingDeletes([root.sessionId]);
		expect(results[0]).toMatchObject({ sessionId: root.sessionId, deleted: true });
		expect(results[0]!.deletedFiles).toBe(2);
		expect(existsSync(root.sessionFile!)).toBe(false);
		expect(existsSync(childFile)).toBe(false);
		expect(existsSync(spoolFile)).toBe(false);
		expect(env.daemon.agents.count).toBe(0);

		// Second delete is idempotent
		const again = await env.daemon.agents.delete(root.sessionId);
		expect(again.deleted).toBe(true);
		expect(again.deletedFiles).toBe(0);
	});

	it("cleanly hibernates idle workers without emitting host_exit crash", async () => {
		const env = createEnv({ idleHibernateMs: 120 });
		const c = env.connect("admin");
		const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name: "Sleeper" });
		await c.request("agent.attach", { agentId: agent.agentId });

		await c.inbox.waitFor(
			(m) =>
				m.type === "agent.status" && (m.agent as AgentInfo).agentId === agent.agentId && (m.agent as AgentInfo).runState === "hibernated",
			5_000,
			"hibernated status",
		);
		expect(env.daemon.agents.liveCount).toBe(0);
		const crashes = c.inbox.messages.filter((m) => m.type === "agent.event" && (m.event as Record<string, unknown>).type === "host_exit");
		expect(crashes.length).toBe(0);

		// Agents catalog persists in node.sqlite
		const db = openNodeDb(env.home.db);
		try {
			const uv = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
			expect(uv).toBe(NODE_DB_SCHEMA_VERSION);
		} finally {
			db.close();
		}
		const saved = readSessionRows(env.home);
		expect(saved.some((a) => a.agent_id === agent.agentId)).toBe(true);
	});

	it("extracts contextUsage, tracks host.sessionModes, and collects normalized availableCommands", () => {
		// 1. extractContextUsage
		expect(extractContextUsage(undefined)).toBeUndefined();
		expect(extractContextUsage({ getContextUsage: () => undefined })).toBeUndefined();
		expect(extractContextUsage({ getContextUsage: () => ({ tokens: null, contextWindow: 200_000, percent: null }) })).toBeUndefined();
		expect(extractContextUsage({ getContextUsage: () => ({ tokens: 100, contextWindow: 0, percent: null }) })).toBeUndefined();
		expect(extractContextUsage({ getContextUsage: () => ({ tokens: 42_120, contextWindow: 200_000, percent: 21.06 }) })).toEqual({
			tokens: 42_120,
			contextWindow: 200_000,
			percent: 21,
		});
		// Overflow percent clamps to 100
		expect(extractContextUsage({ getContextUsage: () => ({ tokens: 250_000, contextWindow: 200_000, percent: 125 }) })).toEqual({
			tokens: 250_000,
			contextWindow: 200_000,
			percent: 100,
		});

		// 2. Typed AgentHostContext sessionModes store (zero Symbol.for global slots)
		const host = createAgentHostContext();
		host.sessionModes.set("sess-1", "swarm", true);
		host.sessionModes.set("sess-1", "selfdrive", true);
		host.sessionModes.set("sess-1", "swarm", true);
		host.sessionModes.set("sess-1", "  ", true);
		host.sessionModes.set("sess-1", "bad\nmode", true);
		host.sessionModes.set("sess-2", "goal", true);
		expect(host.sessionModes.read("sess-1")).toEqual(["selfdrive", "swarm"]);
		expect(host.sessionModes.read("sess-2")).toEqual(["goal"]);
		expect(host.sessionModes.read("sess-missing")).toEqual([]);

		// 3. collectAvailableCommands (strips leading '/', deduplicates, includes builtins, bounds sensibly)
		const cmds = collectAvailableCommands(
			{
				extensionRunner: {
					getRegisteredCommands: () => [
						{ invocationName: "/selfdrive", description: "Self-driving\nmode" },
						{ invocationName: "goal", description: "Track a goal" },
						{ invocationName: "selfdrive", description: "Duplicate ignored" },
						{ invocationName: "bad name with spaces", description: "Skipped" },
					],
				},
				promptTemplates: [
					{ name: "/review", description: "Code review template" },
					{ name: "goal", description: "Collides with extension" },
				],
				resourceLoader: {
					getSkills: () => ({
						skills: [
							{ name: "find-skills", description: "Find skills" },
							{ name: "skill:already-prefixed", description: "Already prefixed" },
						],
					}),
				},
			},
			64,
		);
		expect(cmds.every((c) => isAgentSlashCommand(c))).toBe(true);
		expect(cmds.map((c) => [c.name, c.source])).toEqual([
			["compact", "builtin"],
			["goal", "extension"],
			["new", "builtin"],
			["review", "prompt"],
			["selfdrive", "extension"],
			["skill:already-prefixed", "skill"],
			["skill:find-skills", "skill"],
		]);
		expect(cmds.find((c) => c.name === "selfdrive")?.description).toBe("Self-driving mode");

		// Bounded limit prioritizes builtins & extension commands over large skill lists
		const bounded = collectAvailableCommands(
			{
				extensionRunner: { getRegisteredCommands: () => [{ invocationName: "selfdrive" }] },
				resourceLoader: {
					getSkills: () => ({ skills: Array.from({ length: 20 }, (_, i) => ({ name: `aaa-${i}` })) }),
				},
			},
			4,
		);
		expect(bounded.length).toBe(4);
		expect(bounded.map((c) => c.name)).toContain("compact");
		expect(bounded.map((c) => c.name)).toContain("new");
		expect(bounded.map((c) => c.name)).toContain("selfdrive");
	});

	it("runs real headless agent-host with availableCommands, live contextUsage, live sessionModes, and extension slash commands", async () => {
		const env = createEnv({
			workerPath: REAL_WORKER,
			injectFauxProvider: true,
			skipAgentModules: false,
		});
		const c = env.connect("admin");

		const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Real Headless Harness",
		});
		expect(agent.provider).toBe("pika-host-faux");
		expect(agent.model).toBe("test");
		expect(agent.contextUsage).toBeDefined();
		expect(agent.contextUsage?.contextWindow).toBe(128_000);
		expect(Array.isArray(agent.sessionModes)).toBe(true);

		// 1. agent.attach exposes normalized registered extension commands + core built-ins
		const attached = await c.request<{
			availableCommands?: AgentSlashCommand[];
			agent: AgentInfo;
		}>("agent.attach", { agentId: agent.agentId });
		expect(isAgentAttachResult(attached)).toBe(true);
		const commandNames = new Set((attached.availableCommands ?? []).map((cmd) => cmd.name));
		expect(commandNames.has("compact")).toBe(true);
		expect(commandNames.has("new")).toBe(true);
		expect(commandNames.has("selfdrive")).toBe(false);
		expect(commandNames.has("goal")).toBe(true);
		expect(commandNames.has("swarm")).toBe(true);
		expect(commandNames.has("scratch")).toBe(true);
		expect(commandNames.has("workspace")).toBe(false);
		expect(commandNames.has("council")).toBe(false);
		expect(commandNames.has("benchmark")).toBe(false);
		expect(commandNames.has("autoresearch")).toBe(false);
		expect(commandNames.has("soul")).toBe(false);
		expect((attached.availableCommands ?? []).every((cmd) => !cmd.name.startsWith("/"))).toBe(true);

		// 2. Non-turn extension slash commands (`/goal status`, `/scratch`) execute cleanly without getting stuck running
		const goalReply = await c.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "/goal status" },
		});
		expect(goalReply.response.data?.disposition).toBe("handled");
		await c.inbox.waitFor(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === agent.agentId &&
				(m.event as Record<string, unknown>).type === "notify" &&
				String((m.event as Record<string, unknown>).message).toLowerCase().includes("goal"),
			5_000,
			"/goal status notify",
		);

		const scratchReply = await c.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "/scratch" },
		});
		expect(scratchReply.response.data?.disposition).toBe("handled");
		await c.inbox.waitFor(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === agent.agentId &&
				(m.event as Record<string, unknown>).type === "notify" &&
				String((m.event as Record<string, unknown>).message).toLowerCase().includes("scratch"),
			5_000,
			"/scratch notify",
		);

		// 3. Live sessionModes updates via /swarm off -> /swarm on
		const swarmOffWait = nextStatus(c, agent.agentId, (a) => !(a.sessionModes ?? []).includes("swarm") && a.runState === "idle", "swarm mode off status");
		await c.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "/swarm off" } });
		const afterSwarmOff = await swarmOffWait;
		expect((afterSwarmOff.agent as AgentInfo).sessionModes ?? []).not.toContain("swarm");

		const swarmOnWait = nextStatus(c, agent.agentId, (a) => (a.sessionModes ?? []).includes("swarm") && a.runState === "idle", "swarm mode on status");
		await c.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "/swarm on" } });
		const afterSwarmOn = await swarmOnWait;
		expect((afterSwarmOn.agent as AgentInfo).sessionModes).toContain("swarm");

		// 4. Normal turns update live contextUsage, then set_thinking_level + set_model + compact + new_session + /new emit live status updates
		const turn1Wait = nextStatus(c, agent.agentId, (a) => a.runState === "idle" && (a.contextUsage?.tokens ?? 0) > 0, "contextUsage populated after turn 1", 10_000);
		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: `turn one context ${"alpha beta gamma delta ".repeat(5_000)}` },
		});
		await turn1Wait;

		const turn2Wait = nextStatus(c, agent.agentId, (a) => a.runState === "idle", "turn 2 idle", 10_000);
		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: `turn two context ${"epsilon zeta eta theta ".repeat(4_000)}` },
		});
		await turn2Wait;

		const thinkingWait = nextStatus(c, agent.agentId, (a) => a.thinking === "high", "thinking level updated after set_thinking_level");
		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "set_thinking_level", level: "high" },
		});
		const afterThinking = await thinkingWait;
		expect((afterThinking.agent as AgentInfo).thinking).toBe("high");

		const modelWait = nextStatus(c, agent.agentId, (a) => a.model === "test-small" && a.contextUsage?.contextWindow === 32_000, "contextWindow updated after set_model");
		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "set_model", provider: "pika-host-faux", modelId: "test-small" },
		});
		const afterModel = await modelWait;
		expect((afterModel.agent as AgentInfo).contextUsage?.contextWindow).toBe(32_000);

		const compactStatusWait = nextStatus(c, agent.agentId, (a) => a.contextUsage === undefined, "status emitted after compact (post-compaction contextUsage cleared)", 10_000);
		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "compact", customInstructions: "keep key facts" },
		});
		const afterCompact = await compactStatusWait;
		expect((afterCompact.agent as AgentInfo).contextUsage).toBeUndefined();

		const prevSessionId = (afterCompact.agent as AgentInfo).sessionId;
		const newSessionWait = nextStatus(c, agent.agentId, (a) => a.sessionId !== prevSessionId, "status emitted after new_session");
		await c.request("agent.command", { agentId: agent.agentId, command: { type: "new_session" } });
		const afterNew = await newSessionWait;
		const sessionIdAfterNewCmd = (afterNew.agent as AgentInfo).sessionId;
		expect(sessionIdAfterNewCmd).not.toBe(prevSessionId);

		// Built-in `/new` slash command via prompt also creates a fresh session and emits status
		const slashNewWait = nextStatus(c, agent.agentId, (a) => a.sessionId !== sessionIdAfterNewCmd, "status emitted after /new slash command");
		const slashNewReply = await c.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "/new" },
		});
		expect(slashNewReply.response.data?.handledCommand).toBe("new");
		const afterSlashNew = await slashNewWait;
		expect((afterSlashNew.agent as AgentInfo).sessionId).not.toBe(sessionIdAfterNewCmd);
	}, 30_000);

	it("SessionEntrySyncer emits new branch entries once in order and stubs oversized entries > 256 KiB", () => {
		const e1 = { id: "e1", parentId: null, type: "model_change", timestamp: "2026-12-06T00:00:00Z" };
		const e2 = { id: "e2", parentId: "e1", type: "message", message: { role: "user", content: "hi" } };
		const huge = {
			id: "e3",
			parentId: "e2",
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "x".repeat(LIMITS.oversizedEntryThreshold + 1024) }] },
		};
		const branch: unknown[] = [e1];
		const sm = {
			getLeafId: () => (branch.at(-1) as { id?: string } | undefined)?.id ?? null,
			getBranch: () => [...branch] as never,
		};
		const syncer = new SessionEntrySyncer(sm.getBranch(), sm.getLeafId());
		expect(syncer.flush(sm)).toEqual([]);

		branch.push(e2, huge);
		const flushed = syncer.flush(sm);
		expect(flushed).toHaveLength(2);
		expect(flushed[0]).toMatchObject({ id: "e2", type: "message" });
		const stub = flushed[1] as OversizedSessionEntryStub;
		expect(stub.id).toBe("e3");
		expect(stub.oversized).toBe(true);
		expect(stub.byteLength).toBeGreaterThan(LIMITS.oversizedEntryThreshold);
		expect(syncer.flush(sm)).toEqual([]);
		expect(toWireSessionEntry(e2 as never)).toMatchObject({ id: "e2", type: "message" });
	});

	it("real agent-host emits entry_appended for user & assistant messages before agent_end and switches hibernated model/thinking without hydrating", async () => {
		const env = createEnv({
			workerPath: REAL_WORKER,
			skipAgentModules: true,
			injectFauxProvider: true,
			idleHibernateMs: 350,
		});
		const c = env.connect("admin", "live-stream-peer");

		const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "live-stream-test",
			provider: "pika-host-faux",
			model: "test",
			thinking: "low",
		});

		const initialAttach = await c.request<{ entries: AgentAttachEntry[]; leafId: string | null }>("agent.attach", {
			agentId: agent.agentId,
		});
		const seenIds = new Set(initialAttach.entries.map((e: AgentAttachEntry) => e.id));

		const appendedDuringTurn: Array<{ id: string; parentId: string | null; type: string; role?: string }> = [];
		let sawAgentEndBeforeAssistant = false;
		let sawAssistantEntry = false;
		const turnIdle = new Promise<AgentInfo>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("timed out waiting for live turn")), 15_000);
			const orig = c.inbox.push.bind(c.inbox);
			c.inbox.push = (msg) => {
				if (msg.type === "agent.event" && msg.agentId === agent.agentId) {
					const ev = msg.event as Record<string, unknown>;
					if (ev.type === "entry_appended" && ev.entry && typeof ev.entry === "object") {
						const rec = ev.entry as { id?: string; parentId?: string | null; type?: string; message?: { role?: string } };
						if (typeof rec.id === "string" && typeof rec.type === "string") {
							const role = rec.type === "message" ? rec.message?.role : undefined;
							appendedDuringTurn.push({
								id: rec.id,
								parentId: typeof rec.parentId === "string" ? rec.parentId : null,
								type: rec.type,
								...(role ? { role } : {}),
							});
							if (role === "assistant") sawAssistantEntry = true;
						}
					} else if (ev.type === "agent_end" && !sawAssistantEntry) {
						sawAgentEndBeforeAssistant = true;
					}
				}
				if (
					msg.type === "agent.status" &&
					(msg.agent as AgentInfo).agentId === agent.agentId &&
					(msg.agent as AgentInfo).runState === "idle" &&
					sawAssistantEntry
				) {
					clearTimeout(timer);
					c.inbox.push = orig;
					resolve(msg.agent as AgentInfo);
				}
				orig(msg);
			};
		});

		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "hello live transcript" },
		});
		const settledAgent = await turnIdle;

		expect(sawAgentEndBeforeAssistant).toBe(false);
		expect(appendedDuringTurn.some((e) => e.role === "user")).toBe(true);
		expect(appendedDuringTurn.some((e) => e.role === "assistant")).toBe(true);
		// Every appended entry must chain strictly from an already-seen entry (no skipped parent gaps).
		for (const item of appendedDuringTurn) {
			if (item.parentId !== null) {
				expect(seenIds.has(item.parentId)).toBe(true);
			}
			seenIds.add(item.id);
		}
		expect(settledAgent.leafId).toBe(appendedDuringTurn.at(-1)?.id);

		// Re-attaching with the last streamed entry ID must report 0 missed entries and no resync.
		const reattach = await c.request<{ entries: AgentAttachEntry[]; resync: boolean }>("agent.attach", {
			agentId: agent.agentId,
			afterEntryId: appendedDuringTurn.at(-1)!.id,
		});
		expect(reattach.entries).toEqual([]);
		expect(reattach.resync).toBe(false);

		// Wait for idle hibernation (0 live workers).
		await until(() => env.daemon.agents.liveCount === 0, 10_000, "agent hibernated");

		// Switching model and thinking while hibernated must complete instantly WITHOUT hydrating a worker.
		const hibModelRes = await c.request<{ response: { command: string; data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "set_model", provider: "pika-host-faux", modelId: "test-small", serviceTier: "fast" },
		});
		expect(hibModelRes.response.data).toMatchObject({ provider: "pika-host-faux", model: "test-small", serviceTier: "fast" });
		expect(env.daemon.agents.liveCount).toBe(0);

		const hibThinkingRes = await c.request<{ response: { command: string; data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "set_thinking_level", level: "high" },
		});
		expect(hibThinkingRes.response.data).toMatchObject({ thinking: "high" });
		expect(env.daemon.agents.liveCount).toBe(0);

		// Sending a prompt wakes the hibernated worker with the updated model and thinking level applied.
		const wakeIdle = c.inbox.next(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				(m.agent as AgentInfo).runState === "idle" &&
				(m.agent as AgentInfo).model === "test-small",
			15_000,
			"woken agent settled with updated model",
		);
		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "wake after hibernated model switch" },
		});
		const woken = (await wakeIdle).agent as AgentInfo;
		expect(woken.model).toBe("test-small");
		expect(woken.serviceTier).toBe("fast");
		expect(env.daemon.agents.liveCount).toBe(1);
	}, 30_000);

	it("real agent-host spawns without startup timeout in projects with .agents/skills and defers trust confirmation to first prompt", async () => {
		const env = createEnv({
			workerPath: REAL_WORKER,
			skipAgentModules: true,
			injectFauxProvider: true,
		});
		// Presence of `.agents/skills` triggers `hasTrustRequiringProjectResources(cwd) === true`.
		mkdirSync(join(env.workspace.dir, ".agents", "skills"), { recursive: true });
		const c = env.connect("admin", "trust-peer");

		// Must NOT deadlock/time out during `agent.spawn` before any client can attach.
		const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "trust-project-test",
			provider: "pika-host-faux",
			model: "test",
		});
		expect(agent.runState).toBe("idle");

		await c.request("agent.attach", { agentId: agent.agentId });

		const approvalWait = c.inbox.next(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				(m.agent as AgentInfo).pendingRequests.some((r) => r.method === "confirm" && r.title === "Trust project resources?"),
			10_000,
			"trust project confirm card",
		);
		const promptRes = await c.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "hello trusted workspace" },
		});
		expect(promptRes.response.data?.disposition).toBe("waiting_ui");

		const approvalStatus = await approvalWait;
		const trustReq = (approvalStatus.agent as AgentInfo).pendingRequests.find((r) => r.title === "Trust project resources?")!;
		expect(trustReq).toBeDefined();

		const turnDone = c.inbox.next(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === agent.agentId &&
				(m.event as { type?: string }).type === "agent_end",
			15_000,
			"prompt completed after approving project trust",
		);
		await c.request("agent.respond", {
			agentId: agent.agentId,
			requestId: trustReq.id,
			response: { confirmed: true },
		});
		await turnDone;

		const trustFile = join(env.home.agentDir, "trust.json");
		expect(existsSync(trustFile)).toBe(true);
		const trustJson = JSON.parse(readFileSync(trustFile, "utf8")) as Record<string, boolean>;
		expect(Object.values(trustJson)).toContain(true);
	}, 30_000);

	it("sanitizes session_info names to satisfy protocol AgentInfo label bounds and reads latest JSONL session_info", () => {
		const dirty = `Dirty\nName\t\x1b[31m-${"z".repeat(200)}`;
		const cleaned = normalizeAgentSessionName(dirty);
		expect(cleaned).toBeDefined();
		expect(cleaned!.length).toBeLessThanOrEqual(LIMITS.maxAgentName);
		expect(cleaned!.startsWith("Dirty Name -zzz")).toBe(true);
		expect(
			isAgentInfo({
				agentId: "a1234567890abcdef",
				sessionId: "sess_1",
				rootSessionId: "sess_1",
				cwd: "/tmp/project",
				name: cleaned,
				runState: "idle",
				archived: false,
				pinned: false,
				generation: 1,
				leafId: null,
				pendingRequests: [],
			}),
		).toBe(true);

		// Surrogate pair right at the 120-code-unit boundary must never split into a lone high surrogate.
		const withEmoji = `${"a".repeat(LIMITS.maxAgentName - 1)}😀tail`;
		const emojiClamped = normalizeAgentSessionName(withEmoji);
		expect(emojiClamped).toBe("a".repeat(LIMITS.maxAgentName - 1));
		expect(normalizeAgentSessionName("   \r\n\t  ")).toBeUndefined();

		const home = tempHome();
		ensureDirs(home);
		const file = join(home.agentSessions, "session-name-parse.jsonl");
		writeFileSync(
			file,
			[
				JSON.stringify({ type: "session", version: 3, id: "sess_parse", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" }),
				JSON.stringify({ type: "session_info", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", name: "First title" }),
				"{not valid json",
				JSON.stringify({ type: "session_info", id: "e2", parentId: "e1", timestamp: "2026-01-01T00:00:02.000Z", name: "Refined\nTitle" }),
			].join("\n") + "\n",
			"utf8",
		);
		expect(readSessionNameFromFile(file)).toBe("Refined Title");

		// Explicit empty session_info clears the title, matching Pi SessionManager.getSessionName().
		writeJsonl(file, [
			{ type: "session_info", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", name: "First title" },
			{ type: "session_info", id: "e2", parentId: "e1", timestamp: "2026-01-01T00:00:02.000Z", name: "" },
		]);
		expect(readSessionNameFromFile(file)).toBeUndefined();
		home.cleanup();
	});

	it("propagates live model-summarized session_info names from real agent-host + session-name to AgentInfo, catalog, and wake cycles without duplicate session_info", async () => {
		const env = createEnv({
			workerPath: REAL_WORKER,
			skipAgentModules: false,
			injectFauxProvider: true,
			idleHibernateMs: 2_500,
		});
		const c = env.connect("admin", "session-name-peer");

		// Spawn an unnamed agent so `session-name` summarizes it after the first completed run.
		const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			provider: "pika-host-faux",
			model: "test",
		});
		expect(agent.name).toBeUndefined();

		const namedStatus = c.inbox.next(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				typeof (m.agent as AgentInfo).name === "string" &&
				((m.agent as AgentInfo).name ?? "").length > 0,
			15_000,
			"agent.status with model-summarized session name",
		);

		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "Summarize how agent-host propagates session titles" },
		});

		const updated = (await namedStatus).agent as AgentInfo;
		expect(updated.name).toBeTruthy();
		expect(isAgentInfo(updated)).toBe(true);

		const { agents } = await c.request<{ agents: AgentInfo[] }>("agent.list", {});
		expect(agents.find((a) => a.agentId === agent.agentId)?.name).toBe(updated.name);

		const savedRec = readSessionRows(env.home).find((a) => a.agent_id === agent.agentId);
		expect(savedRec?.name).toBe(updated.name);
		expect(savedRec?.session_file).toBeTruthy();

		const countSessionInfo = () =>
			readFileSync(String(savedRec!.session_file!), "utf8")
				.split("\n")
				.filter((line) => {
					if (!line.trim()) return false;
					try {
						return (JSON.parse(line) as { type?: string }).type === "session_info";
					} catch {
						return false;
					}
				}).length;
		const beforeWakeCount = countSessionInfo();
		expect(beforeWakeCount).toBe(1);

		// Hibernate and wake the worker: must preserve the name WITHOUT appending a duplicate `session_info` line.
		await until(() => env.daemon.agents.liveCount === 0, 10_000, "named agent hibernated");
		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "Follow-up after hibernation" },
		});
		await until(() => env.daemon.agents.liveCount === 1, 10_000, "named agent woken");
		expect(countSessionInfo()).toBe(1);
		const afterWakeList = await c.request<{ agents: AgentInfo[] }>("agent.list", {});
		expect(afterWakeList.agents.find((a) => a.agentId === agent.agentId)?.name).toBe(updated.name);
	}, 35_000);

	it("restores persisted swarm mode on hibernated attach at 0 live workers and emits live orchestration_state updates across typed orchestration commands and hibernation", async () => {
		const env = createEnv({
			workerPath: REAL_WORKER,
			skipAgentModules: false,
			injectFauxProvider: true,
			idleHibernateMs: 2_500,
			beforeDaemon(home, workspace) {
				const sessDir = join(home.agentSessions, "swarm-test");
				mkdirSync(sessDir, { recursive: true });
				const activeFile = join(sessDir, "swarm-active.jsonl");
				const disabledFile = join(sessDir, "swarm-off.jsonl");

				writeJsonl(activeFile, [
					{ type: "session", version: 3, id: "sess_swarm_active", timestamp: "2026-12-08T00:00:00.000Z", cwd: workspace.dir },
					{ type: "message", id: "e1", parentId: null, timestamp: "2026-12-08T00:00:01.000Z", message: { role: "user", content: "start swarm" } },
					{ type: "custom", id: "e2", parentId: "e1", timestamp: "2026-12-08T00:00:02.000Z", customType: "swarm", data: { base: true } },
					{
						type: "custom",
						id: "e3",
						parentId: "e2",
						timestamp: "2026-12-08T00:00:03.000Z",
						customType: "swarm-board",
						data: {
							version: 1,
							sessionId: "sess_swarm_active",
							updatedAt: 1765152003000,
							cards: [
								{
									id: "c1",
									title: "Audit token contrast",
									status: "blocked",
									agent: "auditor",
									note: "Needs border token confirmation",
									createdBy: "coordinator",
									updatedBy: "auditor",
									createdAt: 1765152001000,
									updatedAt: 1765152003000,
								},
								{
									id: "c2",
									title: "Clean legacy shadows",
									status: "done",
									agent: "builder",
									createdBy: "coordinator",
									updatedBy: "builder",
									createdAt: 1765152000000,
									updatedAt: 1765152002000,
								},
							],
						},
					},
				]);

				writeJsonl(disabledFile, [
					{ type: "session", version: 3, id: "sess_swarm_off", timestamp: "2026-12-08T00:00:00.000Z", cwd: workspace.dir },
					{ type: "custom", id: "o1", parentId: null, timestamp: "2026-12-08T00:00:01.000Z", customType: "swarm", data: { base: true } },
					{ type: "custom", id: "o2", parentId: "o1", timestamp: "2026-12-08T00:00:02.000Z", customType: "swarm", data: { active: false } },
				]);

				seedSessionRows(home, [
					{
						agentId: "a3333333333333333",
						sessionId: "sess_swarm_active",
						rootSessionId: "sess_swarm_active",
						sessionIds: ["sess_swarm_active"],
						kind: "agent",
						cwd: workspace.dir,
						realCwd: workspace.dir,
						name: "Swarm active session",
						leafId: "e3",
						sessionFile: activeFile,
						createdAt: 1000,
						updatedAt: 3000,
					},
					{
						agentId: "a4444444444444444",
						sessionId: "sess_swarm_off",
						rootSessionId: "sess_swarm_off",
						sessionIds: ["sess_swarm_off"],
						kind: "agent",
						cwd: workspace.dir,
						realCwd: workspace.dir,
						name: "Swarm disabled session",
						leafId: "o2",
						sessionFile: disabledFile,
						createdAt: 1000,
						updatedAt: 3000,
					},
				]);
			},
		});

		const c = env.connect("admin", "swarm-peer");

		// 1. Zero-wake hibernated attach restores persisted `swarm` mode and returns the persisted `swarm-board` entry.
		expect(env.daemon.agents.liveCount).toBe(0);
		const attachedActive = await c.request<{ agent: AgentInfo; entries: Array<{ customType?: string }> }>("agent.attach", {
			agentId: "a3333333333333333",
		});
		expect(env.daemon.agents.liveCount).toBe(0);
		expect(attachedActive.agent.sessionModes).toEqual(["swarm"]);
		expect(attachedActive.entries.some((e) => e.customType === "swarm-board")).toBe(true);

		const attachedOff = await c.request<{ agent: AgentInfo }>("agent.attach", {
			agentId: "a4444444444444444",
		});
		expect(env.daemon.agents.liveCount).toBe(0);
		expect(attachedOff.agent.sessionModes ?? []).not.toContain("swarm");

		// 2. Wake the active swarm session via typed `board_clear` -> real `agent-host` emits canonical `orchestration_state` with settled `c2` removed.
		const prunedSnapshotEvent = c.inbox.next(
			(m) => {
				if (m.type !== "agent.event" || m.agentId !== "a3333333333333333") return false;
				const ev = m.event as { type?: string; snapshot?: OrchestrationStateSnapshot };
				return (
					ev.type === "orchestration_state" &&
					ev.snapshot?.swarmActive === true &&
					ev.snapshot.board.cards.length === 1 &&
					ev.snapshot.board.cards[0]?.id === "c1"
				);
			},
			15_000,
			"live orchestration_state after typed board_clear",
		);

		const clearReply = await c.request<{ response: { command: string; data?: Record<string, unknown> } }>("agent.command", {
			agentId: "a3333333333333333",
			command: { type: "orchestration", action: "board_clear" },
		});
		expect(clearReply.response.command).toBe("orchestration");
		expect(clearReply.response.data?.action).toBe("board_clear");

		const snapMsg = await prunedSnapshotEvent;
		const snapPayload = (snapMsg.event as { snapshot: OrchestrationStateSnapshot }).snapshot;
		expect(isOrchestrationStateSnapshot(snapPayload)).toBe(true);
		expect(snapPayload.board.cards).toHaveLength(1);
		expect(snapPayload.board.cards[0]?.status).toBe("blocked");

		// 3. Typed `set_swarm` toggles swarmActive on `orchestration_state` and updates `sessionModes`.
		const swarmOffSnap = c.inbox.next(
			(m) => {
				if (m.type !== "agent.event" || m.agentId !== "a3333333333333333") return false;
				const ev = m.event as { type?: string; snapshot?: OrchestrationStateSnapshot };
				return ev.type === "orchestration_state" && ev.snapshot?.swarmActive === false;
			},
			10_000,
			"orchestration_state swarmActive=false",
		);
		const swarmOffStatus = nextStatus(
			c,
			"a3333333333333333",
			(a) => !(a.sessionModes ?? []).includes("swarm"),
			"sessionModes cleared swarm",
		);
		await c.request("agent.command", {
			agentId: "a3333333333333333",
			command: { type: "orchestration", action: "set_swarm", enabled: false },
		});
		await Promise.all([swarmOffSnap, swarmOffStatus]);

		const swarmOnSnap = c.inbox.next(
			(m) => {
				if (m.type !== "agent.event" || m.agentId !== "a3333333333333333") return false;
				const ev = m.event as { type?: string; snapshot?: OrchestrationStateSnapshot };
				return ev.type === "orchestration_state" && ev.snapshot?.swarmActive === true;
			},
			10_000,
			"orchestration_state swarmActive=true",
		);
		const swarmOnStatus = nextStatus(
			c,
			"a3333333333333333",
			(a) => (a.sessionModes ?? []).includes("swarm"),
			"sessionModes restored swarm",
		);
		await c.request("agent.command", {
			agentId: "a3333333333333333",
			command: { type: "orchestration", action: "set_swarm", enabled: true },
		});
		await Promise.all([swarmOnSnap, swarmOnStatus]);

		// 4. Retired `set_selfdrive` command is rejected cleanly by protocol validation without disconnecting or crashing.
		const sdErr = await c.requestError("agent.command", {
			agentId: "a3333333333333333",
			command: { type: "orchestration", action: "set_selfdrive", enabled: true },
		});
		expect(sdErr.code).toBe("invalid");

		// 5. Unknown worker stop via typed command returns a clean error; Conversation rejects orchestration commands cleanly.
		const missingWorkerErr = await c.requestError("agent.command", {
			agentId: "a3333333333333333",
			command: { type: "orchestration", action: "worker_stop", workerId: "w-does-not-exist" },
		});
		expect(missingWorkerErr.code).toBe("not_found");

		const { agent: conv } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "conversation" },
			name: "No Orchestration Conv",
		});
		const convErr = await c.requestError("agent.command", {
			agentId: conv.agentId,
			command: { type: "orchestration", action: "set_swarm", enabled: true },
		});
		expect(convErr.code).toBe("unsupported");

		// 6. Session rebind (`new_session`) on `a4444444444444444` emits a fresh `orchestration_state` for the new sessionId.
		const reboundSnapWait = c.inbox.next(
			(m) => {
				if (m.type !== "agent.event" || m.agentId !== "a4444444444444444") return false;
				const ev = m.event as { type?: string; snapshot?: OrchestrationStateSnapshot };
				return ev.type === "orchestration_state" && ev.snapshot?.sessionId !== "sess_swarm_off";
			},
			15_000,
			"orchestration_state emitted on new_session rebind",
		);
		await c.request("agent.command", {
			agentId: "a4444444444444444",
			command: { type: "new_session" },
		});
		const reboundSnapMsg = await reboundSnapWait;
		expect(isOrchestrationStateSnapshot((reboundSnapMsg.event as { snapshot: OrchestrationStateSnapshot }).snapshot)).toBe(true);

		// Verify zero legacy UI events (`swarm_board`, `subagents_telemetry`, `herder_run`, `council_state`) were emitted.
		const legacyEvents = c.inbox.messages.filter((m) => {
			if (m.type !== "agent.event") return false;
			const t = (m.event as { type?: string }).type;
			return t === "swarm_board" || t === "subagents_telemetry" || t === "herder_run" || t === "council_state";
		});
		expect(legacyEvents).toEqual([]);

		// 7. Clean hibernation preserves persistent `"swarm"` in `sessionModes`.
		await until(() => env.daemon.agents.liveCount === 0, 10_000, "swarm agent hibernated cleanly");
		const afterHibernate = await c.request<{ agents: AgentInfo[] }>("agent.list", {});
		const hibernatedSwarm = afterHibernate.agents.find((a) => a.agentId === "a3333333333333333");
		expect(hibernatedSwarm?.runState).toBe("hibernated");
		expect(hibernatedSwarm?.sessionModes).toEqual(["swarm"]);
	}, 45_000);

	it("forwards optional spawn language to worker hostConfig.defaultLanguage for coding and conversation sessions", async () => {
		const env = createEnv({ idleHibernateMs: 500 });
		const c = env.connect("admin", "lang-peer");

		const { agent: coding } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			language: " 简体中文 ",
		});
		const codingState = await c.request<{ response: { data?: { hostConfigDefaultLanguage?: string | null } } }>("agent.command", {
			agentId: coding.agentId,
			command: { type: "prompt", message: "CHECK_CONVERSATION_STATE" },
		});
		expect(codingState.response.data?.hostConfigDefaultLanguage).toBe("简体中文");

		// Wait for hibernation before any real conversation turn, then wake and confirm defaultLanguage is still forwarded.
		await until(() => env.daemon.agents.liveCount === 0, 5_000, "coding worker hibernated");
		const wokenState = await c.request<{ response: { data?: { hostConfigDefaultLanguage?: string | null } } }>("agent.command", {
			agentId: coding.agentId,
			command: { type: "prompt", message: "CHECK_CONVERSATION_STATE" },
		});
		expect(wokenState.response.data?.hostConfigDefaultLanguage).toBe("简体中文");

		const { agent: autoConv } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "conversation" },
		});
		const autoState = await c.request<{ response: { data?: { hostConfigDefaultLanguage?: string | null } } }>("agent.command", {
			agentId: autoConv.agentId,
			command: { type: "prompt", message: "CHECK_CONVERSATION_STATE" },
		});
		expect(autoState.response.data?.hostConfigDefaultLanguage).toBeNull();
	}, 15_000);

	it("streams a 1.5 MiB JSON-dense entry byte-exact from real AgentManager.entryRead through real web executeReadAgentEntry within 700 KiB", async () => {
		const budget = producerJsonBudgetForFrame();
		// Build a 1.5 MiB JSONL entry packed with quotes, backslashes, newlines, control chars,
		// and multi-byte UTF-8 (emoji + CJK) so JSON-escaping inflates a 512 KiB slice well past 700 KiB.
		const pattern = String.raw`{"k":"v\"\\n\t","c":"` + "\x01\x02\n" + `😀中文"}`;
		const repeatCount = Math.ceil((1_550_000) / Buffer.byteLength(pattern, "utf8"));
		const denseText = pattern.repeat(repeatCount);
		const entryObj = {
			type: "message",
			id: "entry-dense-1500k",
			parentId: null,
			timestamp: "2026-12-21T00:00:01.000Z",
			message: { role: "toolResult", content: [{ type: "text", text: denseText }] },
		};
		const expectedLine = JSON.stringify(entryObj);
		const expectedBytes = Buffer.byteLength(expectedLine, "utf8");
		expect(expectedBytes).toBeGreaterThan(1_500_000);

		const env = createEnv({
			beforeDaemon(home, workspace) {
				const sessDir = join(home.agentSessions, "dense-entry");
				mkdirSync(sessDir, { recursive: true });
				const file = join(sessDir, "sess-dense.jsonl");
				writeJsonl(file, [
					{ type: "session", version: 3, id: "sess_dense", timestamp: "2026-12-21T00:00:00.000Z", cwd: workspace.dir },
					entryObj,
				]);
				seedSessionRows(home, [
					{
						agentId: "adense11111111111",
						sessionId: "sess_dense",
						rootSessionId: "sess_dense",
						sessionIds: ["sess_dense"],
						kind: "agent",
						cwd: workspace.dir,
						realCwd: workspace.dir,
						name: "Dense Entry",
						leafId: "entry-dense-1500k",
						sessionFile: file,
					},
				]);
			},
		});

		// Import the real web `executeReadAgentEntry` implementation directly and wire it to real `AgentManager.entryRead`.
		const webCommandsPath = join(ROOT, "..", "..", "apps", "web", "src", "nodes", "client", "agent-commands.ts");
		const { executeReadAgentEntry } = (await import(webCommandsPath)) as {
			executeReadAgentEntry: (
				ctx: Record<string, unknown>,
				node: string,
				agentId: string,
				entryId: string,
				chunkSize?: number,
			) => Promise<string>;
		};

		const replySizes: number[] = [];
		const offsets: number[] = [];
		const reportedByteLengths: number[] = [];
		const threads = new Map<string, Record<string, unknown>>();
		const recorded: Array<{ node: string; agentId: string; entryId: string; text: string }> = [];
		const fakeEntry = {
			agentThreads: threads,
			threadLru: new Set<string>(),
			activeAgentAttachments: new Set<string>(["adense11111111111"]),
		};
		const ctx = {
			getEntry: () => fakeEntry,
			ask: async (_node: string, type: string, params: { agentId: string; entryId: string; offset: number; length: number }) => {
				expect(type).toBe("agent.entry_read");
				offsets.push(params.offset);
				const res = await env.daemon.agents.entryRead(params);
				reportedByteLengths.push(res.byteLength);
				const wireFrame = JSON.stringify({ type: "reply", id: "r".repeat(64), result: res });
				const wireBytes = utf8Length(wireFrame);
				replySizes.push(wireBytes);
				expect(wireBytes).toBeLessThanOrEqual(budget);
				return res;
			},
			recordLoadedEntry: (node: string, agentId: string, entryId: string, text: string) => {
				recorded.push({ node, agentId, entryId, text });
			},
			emit: () => {},
		};

		const reconstructed = await executeReadAgentEntry(ctx, "n1", "adense11111111111", "entry-dense-1500k");
		expect(reconstructed).toBe(expectedLine);
		expect(Buffer.byteLength(reconstructed, "utf8")).toBe(expectedBytes);
		// Multiple shrunk chunks were required due to JSON-escaping expansion, while `byteLength` remained total entry bytes.
		expect(replySizes.length).toBeGreaterThanOrEqual(4);
		expect(offsets[0]).toBe(0);
		expect(offsets[1]!).toBeGreaterThan(0);
		expect(offsets[1]!).toBeLessThan(LIMITS.maxEntryReadBytes);
		expect(reportedByteLengths.every((n) => n === expectedBytes)).toBe(true);
		expect(recorded).toHaveLength(1);
		expect(recorded[0]!.text).toBe(expectedLine);
	}, 20_000);

	it("budgets agent.attach & agent.entries to <= 700 KiB, returns resync+hasMoreBefore on afterEntryId overflow, and avoids ghost attachments on failure", async () => {
		const budget = producerJsonBudgetForFrame();
		const chunkText = (tag: string) => `${tag}-${"A".repeat(190 * 1024)}`;
		const env = createEnv({
			beforeDaemon(home, workspace) {
				const sessDir = join(home.agentSessions, "attach-budget");
				mkdirSync(sessDir, { recursive: true });
				const file = join(sessDir, "sess-budget.jsonl");
				writeJsonl(file, [
					{ type: "session", version: 3, id: "sess_budget", timestamp: "2026-12-21T00:00:00.000Z", cwd: workspace.dir },
					{ type: "message", id: "e0", parentId: null, message: { role: "user", content: "start" } },
					{ type: "message", id: "e1", parentId: "e0", message: { role: "assistant", content: [{ type: "text", text: chunkText("E1") }] } },
					{ type: "message", id: "e2", parentId: "e1", message: { role: "assistant", content: [{ type: "text", text: chunkText("E2") }] } },
					{ type: "message", id: "e3", parentId: "e2", message: { role: "assistant", content: [{ type: "text", text: chunkText("E3") }] } },
					{ type: "message", id: "e4", parentId: "e3", message: { role: "assistant", content: [{ type: "text", text: chunkText("E4") }] } },
					{ type: "message", id: "e5", parentId: "e4", message: { role: "user", content: "tail" } },
				]);
				seedSessionRows(home, [
					{
						agentId: "abudget1111111111",
						sessionId: "sess_budget",
						rootSessionId: "sess_budget",
						sessionIds: ["sess_budget"],
						kind: "agent",
						cwd: workspace.dir,
						realCwd: workspace.dir,
						name: "Attach Budget",
						leafId: "e5",
						sessionFile: file,
					},
				]);
			},
		});
		const c = env.connect("admin", "attach-budget-peer");

		// 1. Initial attach: 4 x 190 KiB + e5 exceeds 700 KiB -> stops cleanly with newest contiguous tail & hasMoreBefore: true.
		const initial = await c.request<{
			entries: AgentAttachEntry[];
			hasMoreBefore: boolean;
			resync: boolean;
		}>("agent.attach", { agentId: "abudget1111111111", limit: 20 });
		expect(isAgentAttachResult(initial)).toBe(true);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r".repeat(64), result: initial }))).toBeLessThanOrEqual(budget);
		expect(initial.entries.map((e) => e.id)).toEqual(["e2", "e3", "e4", "e5"]);
		expect(initial.hasMoreBefore).toBe(true);
		expect(initial.resync).toBe(false);

		// 2. afterEntryId delta overflow (4 x 190 KiB after e0): MUST set BOTH resync: true AND hasMoreBefore: true (no transcript hole!).
		const deltaOverflow = await c.request<{
			entries: AgentAttachEntry[];
			hasMoreBefore: boolean;
			resync: boolean;
		}>("agent.attach", { agentId: "abudget1111111111", afterEntryId: "e0", limit: 20 });
		expect(isAgentAttachResult(deltaOverflow)).toBe(true);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r".repeat(64), result: deltaOverflow }))).toBeLessThanOrEqual(budget);
		expect(deltaOverflow.entries.map((e) => e.id)).toEqual(["e2", "e3", "e4", "e5"]);
		expect(deltaOverflow.resync).toBe(true);
		expect(deltaOverflow.hasMoreBefore).toBe(true);

		// 3. beforeEntryId pagination hitting 700 KiB across 4 x 190 KiB entries: stops at newest 3 with hasMoreBefore: true.
		const page1 = await c.request<{ entries: AgentAttachEntry[]; hasMoreBefore: boolean }>("agent.entries", {
			agentId: "abudget1111111111",
			beforeEntryId: "e5",
			limit: 20,
		});
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r".repeat(64), result: page1 }))).toBeLessThanOrEqual(budget);
		expect(page1.entries.map((e) => e.id)).toEqual(["e2", "e3", "e4"]);
		expect(page1.hasMoreBefore).toBe(true);

		const page2 = await c.request<{ entries: AgentAttachEntry[]; hasMoreBefore: boolean }>("agent.entries", {
			agentId: "abudget1111111111",
			beforeEntryId: "e2",
			limit: 20,
		});
		expect(page2.entries.map((e) => e.id)).toEqual(["e0", "e1"]);
		expect(page2.hasMoreBefore).toBe(false);

		// 4. Oversized pendingRequests (> 700 KiB) fails attach with too_large and NEVER leaves a ghost attachment.
		const ws = tempWorkspace();
		try {
			const workerPath = writeMockWorkerScript(ws.dir, "huge-ui-worker.mjs", {
				onCommandBody: `
					if (msg.command.message === "BIG_UI_300K") {
						const req = {
							id: "req-300k",
							method: "diff_review",
							title: "Large diff",
							createdAt: Date.now(),
							payload: { path: "a.ts", before: "b".repeat(150_000), after: "a".repeat(150_000) },
						};
						send({ type: "ui_request", request: req });
						send({ type: "command_reply", reqId: msg.reqId, ok: true, data: {} });
						return;
					}
					if (msg.command.message === "HUGE_UI_800K") {
						for (let i = 0; i < 3; i++) {
							send({
								type: "ui_request",
								request: {
									id: "req-huge-" + i,
									method: "diff_review",
									title: "Huge diff " + i,
									createdAt: Date.now() + i,
									payload: { path: "f" + i + ".ts", before: "x".repeat(140_000), after: "y".repeat(140_000) },
								},
							});
						}
						send({ type: "command_reply", reqId: msg.reqId, ok: true, data: {} });
						return;
					}
					if (msg.command.message.startsWith("EMIT_PING ")) {
						const aid = msg.command.message.slice("EMIT_PING ".length);
						send({ type: "event", event: { type: "turn_end", agentId: aid }, leafId: null });
						send({ type: "command_reply", reqId: msg.reqId, ok: true, data: {} });
						return;
					}
					send({ type: "command_reply", reqId: msg.reqId, ok: true, data: {} });
				`,
			});
			const uiEnv = createEnv({ workerPath });
			const uiClient = uiEnv.connect("admin", "ui-peer");

			// 300 KiB pendingRequests (would have been 600 KiB duplicated) fits cleanly inside 700 KiB budget.
			const { agent: a300 } = await uiClient.request<{ agent: AgentInfo }>("agent.spawn", {
				profile: { kind: "coding", cwd: uiEnv.workspace.dir },
				name: "UI300K",
			});
			await uiClient.request("agent.command", { agentId: a300.agentId, command: { type: "prompt", message: "BIG_UI_300K" } });
			await until(
				() => (uiEnv.daemon.agents.list().agents.find((a) => a.agentId === a300.agentId)?.pendingRequests.length ?? 0) === 1,
				5_000,
				"300k ui_request registered",
			);
			const peer300 = makeMockEventPeer({ name: "p300" });
			const attach300 = await uiEnv.daemon.agents.attach(peer300, { agentId: a300.agentId });
			expect(attach300.pendingRequests).toHaveLength(1);
			expect(utf8Length(JSON.stringify({ type: "reply", id: "r".repeat(64), result: attach300 }))).toBeLessThanOrEqual(budget);

			// > 700 KiB pendingRequests rejects attach with too_large AND does NOT attach `ghostPeer`.
			const { agent: a800 } = await uiClient.request<{ agent: AgentInfo }>("agent.spawn", {
				profile: { kind: "coding", cwd: uiEnv.workspace.dir },
				name: "UI800K",
			});
			await uiClient.request("agent.command", { agentId: a800.agentId, command: { type: "prompt", message: "HUGE_UI_800K" } });
			const ghostPeer = makeMockEventPeer({ name: "ghost-peer" });
			await expect(uiEnv.daemon.agents.attach(ghostPeer, { agentId: a800.agentId })).rejects.toMatchObject({ code: "too_large" });

			// Emit a live event and assert `ghostPeer` receives NOTHING (proving no ghost attachment was leaked).
			await uiClient.request("agent.command", { agentId: a800.agentId, command: { type: "prompt", message: `EMIT_PING ${a800.agentId}` } });
			await new Promise((r) => setTimeout(r, 100));
			expect(ghostPeer.events).toEqual([]);
		} finally {
			ws.cleanup();
		}
	}, 25_000);

	it("caps agent.list at <= 700 KiB, prioritizes live/non-archived agents ahead of archived catalog entries, and compacts oversized single records", async () => {
		const budget = producerJsonBudgetForFrame();
		const bigTelemetry = {
			telemetry: {
				turns: Array.from({ length: 20 }, (_, i) => ({
					id: `turn-${i}`,
					turnIndex: i,
					ttftMs: 50,
					thinkingMs: 100,
					outputMs: 200,
					toolMs: 300,
					toolCount: 3,
					detail: "D".repeat(700),
				})),
			},
		};
		const env = createEnv({
			beforeDaemon(home, workspace) {
				const rows = [];
				// 55 archived catalog agents with MUCH newer updatedAt timestamps (~16 KiB each => > 880 KiB total).
				for (let i = 0; i < 55; i++) {
					rows.push({
						agentId: `aarch${String(i).padStart(12, "0")}`,
						sessionId: `sess_arch_${i}`,
						rootSessionId: `sess_arch_${i}`,
						sessionIds: [`sess_arch_${i}`],
						kind: "agent" as const,
						cwd: workspace.dir,
						realCwd: workspace.dir,
						name: `Archived-${i}`,
						archived: true,
						runState: "hibernated",
						telemetrySummary: bigTelemetry,
						createdAt: 10_000 + i,
						updatedAt: 9_000_000 + i,
					});
				}
				// 2 hibernated non-archived agents with medium updatedAt.
				for (let i = 0; i < 2; i++) {
					rows.push({
						agentId: `ahib${String(i).padStart(13, "0")}`,
						sessionId: `sess_hib_${i}`,
						rootSessionId: `sess_hib_${i}`,
						sessionIds: [`sess_hib_${i}`],
						kind: "agent" as const,
						cwd: workspace.dir,
						realCwd: workspace.dir,
						name: `Hibernated-${i}`,
						archived: false,
						runState: "hibernated",
						createdAt: 2_000 + i,
						updatedAt: 2_000_000 + i,
					});
				}
				seedSessionRows(home, rows);
			},
		});
		const c = env.connect("admin", "list-budget-peer");

		// Spawn 2 live active agents (updatedAt is smaller than the archived agents' 9_000_000+, or even if newer,
		// test explicitly forces older updatedAt via seeded live non-archived + real spawned worker).
		const { agent: live1 } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "LiveWorker1",
		});

		const listed = await c.request<{ agents: AgentInfo[]; truncated?: boolean }>("agent.list", { includeArchived: true });
		const wireBytes = utf8Length(JSON.stringify({ type: "reply", id: "r".repeat(64), result: listed }));
		expect(wireBytes).toBeLessThanOrEqual(budget);
		expect(listed.truncated).toBe(true);

		// Live active agent MUST come first, followed by non-archived hibernated agents, strictly ahead of archived entries.
		expect(listed.agents[0]?.agentId).toBe(live1.agentId);
		const hibIndexes = [
			listed.agents.findIndex((a) => a.agentId === "ahib0000000000000"),
			listed.agents.findIndex((a) => a.agentId === "ahib0000000000001"),
		];
		const firstArchivedIdx = listed.agents.findIndex((a) => a.archived);
		expect(hibIndexes[0]).toBeGreaterThan(0);
		expect(hibIndexes[1]).toBeGreaterThan(0);
		expect(firstArchivedIdx).toBeGreaterThan(Math.max(...hibIndexes));

		// Single oversized agent record (> 760 KiB via huge pendingRequests) MUST be compacted to stay <= 700 KiB.
		const ws = tempWorkspace();
		try {
			const workerPath = writeMockWorkerScript(ws.dir, "oversized-list-record.mjs", {
				onCommandBody: `
					for (let i = 0; i < 3; i++) {
						send({
							type: "ui_request",
							request: {
								id: "list-huge-" + i,
								method: "diff_review",
								title: "Diff " + i,
								createdAt: Date.now() + i,
								payload: { path: "d" + i + ".ts", before: "b".repeat(140_000), after: "a".repeat(140_000) },
							},
						});
					}
					send({ type: "command_reply", reqId: msg.reqId, ok: true, data: {} });
				`,
			});
			const singleEnv = createEnv({ workerPath });
			const sc = singleEnv.connect("admin", "single-huge-peer");
			const { agent: huge } = await sc.request<{ agent: AgentInfo }>("agent.spawn", {
				profile: { kind: "coding", cwd: singleEnv.workspace.dir },
				name: "HugeSingleRecord",
			});
			await sc.request("agent.command", { agentId: huge.agentId, command: { type: "prompt", message: "BLOAT" } });
			await until(() => {
				const raw = singleEnv.daemon.agents.list();
				return raw.agents.length === 1 && utf8Length(JSON.stringify(raw)) > 100_000;
			}, 5_000, "oversized record registered");
			const singleList = await sc.request<{ agents: AgentInfo[]; truncated?: boolean }>("agent.list", {});
			expect(singleList.agents).toHaveLength(1);
			expect(isAgentInfo(singleList.agents[0])).toBe(true);
			expect(utf8Length(JSON.stringify({ type: "reply", id: "r".repeat(64), result: singleList }))).toBeLessThanOrEqual(budget);
		} finally {
			ws.cleanup();
		}
	}, 25_000);

	it("enforces 700 KiB cap on agent.event and keeps seq strictly contiguous with zero sequence gaps", async () => {
		const budget = producerJsonBudgetForFrame();
		const ws = tempWorkspace();
		try {
			const workerPath = writeMockWorkerScript(ws.dir, "oversized-event-worker.mjs", {
				onCommandBody: `
					const aid = msg.command.message;
					send({
						type: "event",
						event: { type: "message_update", agentId: aid, messageId: "m1", contentIndex: 0, kind: "text_delta", delta: "ok-1" },
						leafId: "e-seq-1",
					});
					// 720 KiB custom event (> 700 KiB new cap, < 768 KiB old cap) -> compact event_truncated marker carrying seq.
					send({
						type: "event",
						event: { type: "custom_oversized_blob", agentId: aid, blob: "Z".repeat(720 * 1024) },
						leafId: "e-seq-2",
					});
					// 750 KiB message_update -> truncated message_update carrying seq.
					send({
						type: "event",
						event: { type: "message_update", agentId: aid, messageId: "m1", contentIndex: 0, kind: "text_delta", delta: "M".repeat(750 * 1024) },
						leafId: "e-seq-2",
					});
					// 750 KiB entry_appended -> OversizedSessionEntryStub carrying seq.
					send({
						type: "event",
						event: {
							type: "entry_appended",
							agentId: aid,
							entry: { id: "e-big-ev", type: "message", parentId: "e-seq-1", message: { role: "assistant", content: [{ type: "text", text: "E".repeat(750 * 1024) }] } },
						},
						leafId: "e-big-ev",
					});
					send({
						type: "event",
						event: { type: "turn_end", agentId: aid },
						leafId: "e-big-ev",
					});
					send({ type: "command_reply", reqId: msg.reqId, ok: true, data: {} });
				`,
			});
			const env = createEnv({ workerPath });
			const c = env.connect("admin", "event-seq-peer");
			const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
				profile: { kind: "coding", cwd: env.workspace.dir },
				name: "EventCap",
				autoAttach: true,
			});

			const turnEndWait = c.inbox.next(
				(m) => m.type === "agent.event" && m.agentId === agent.agentId && (m.event as { type?: string }).type === "turn_end",
				10_000,
				"turn_end after oversized events",
			);
			await c.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: agent.agentId } });
			await turnEndWait;

			const events = c.inbox.messages.filter((m) => m.type === "agent.event" && m.agentId === agent.agentId);
			expect(events).toHaveLength(5);
			const seqs = events.map((m) => m.seq as number);
			expect(seqs).toEqual([1, 2, 3, 4, 5]);

			for (const frame of events) {
				expect(parseNodeMessage(frame).ok).toBe(true);
				expect(utf8Length(JSON.stringify(frame))).toBeLessThanOrEqual(budget);
			}
			expect(events[1]!.event).toMatchObject({
				type: "event_truncated",
				agentId: agent.agentId,
				originalType: "custom_oversized_blob",
				resync: true,
				leafId: "e-seq-2",
			});
			expect((events[2]!.event as { type: string; delta: string }).type).toBe("message_update");
			expect((events[2]!.event as { delta: string }).delta.length).toBeLessThan(40_000);
			expect((events[3]!.event as { type: string; entry: OversizedSessionEntryStub }).entry).toMatchObject({
				id: "e-big-ev",
				oversized: true,
			});
		} finally {
			ws.cleanup();
		}
	}, 20_000);
});
