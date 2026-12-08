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
import {
	isAgentAttachResult,
	isAgentInfo,
	isAgentSlashCommand,
	isOrchestrationStateSnapshot,
	LIMITS,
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
	getOrCreateSessionModesRegistry,
	normalizeAgentSessionName,
	probeHeadlessBuiltins,
	readSessionModes,
	resolveAgentModulePaths,
	resolveEnabledOptionalModules,
	SessionEntrySyncer,
	toWireSessionEntry,
} from "../src/agent-host.ts";
import { ensureDirs } from "../src/paths.ts";
import { loadConfig } from "../src/store.ts";
import {
	createDaemonTestEnv,
	REAL_AGENT_WORKER as REAL_WORKER,
	tempHome,
	tempWorkspace,
	until,
	writeJsonl,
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
			const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.workspace.dir, name: "IPC Check" });
			const { response } = await c.request<{ response: { data: Record<string, unknown> } }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: "CHECK_ENV_ISOLATION" },
			});
			expect(response.data.hasAmbientToken).toBe(false);
			expect(response.data.hasAmbientUrl).toBe(false);
			expect(response.data.piCodingAgentDir).toBe(env.home.agentDir);
			expect(response.data.ipcTokenPresent).toBe(true);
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

		const { agent: a } = await c.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.workspace.dir, name: "Session A" });
		const { agent: b } = await c.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.workspace.dir, name: "Session B" });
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
			const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.workspace.dir, name: `W-${i + 1}` });
			await c.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "STAY_RUNNING" } });
			spawned.push(agent);
		}
		expect(env.daemon.agents.liveCount).toBe(32);

		// 33rd concurrent hydration must return `busy_queued` and enter FIFO queue
		const err33 = await c.requestError("agent.spawn", { cwd: env.workspace.dir, name: "W-33" });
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
		const { agent: idleOld } = await mc.request<{ agent: AgentInfo }>("agent.spawn", { cwd: memEnv.workspace.dir, name: "OldIdle" });
		expect(memEnv.daemon.agents.liveCount).toBe(1);
		lowRam = true;
		// Even with lowRam, evicting oldest warm-idle unpinned worker happens before rejecting with busy_queued
		const memErr = await mc.requestError("agent.spawn", { cwd: memEnv.workspace.dir, name: "NewUnderPressure" });
		expect(memErr.code).toBe("busy_queued");
		const listed = await mc.request<{ agents: AgentInfo[] }>("agent.list");
		expect(listed.agents.find((a) => a.agentId === idleOld.agentId)?.runState).toBe("hibernated");
	}, 45_000);

	it("returns oversized stubs (> 256 KiB) in attach/entries and streams a 2 MiB entry via <= 512 KiB entry_read chunks", async () => {
		const env = createEnv();
		const c = env.connect("admin");
		const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.workspace.dir, name: "BigEntry" });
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
		const { agent: root } = await c.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.workspace.dir, name: "Root" });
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
		const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", { cwd: env.workspace.dir, name: "Sleeper" });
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

		// Agents catalog persists on disk
		const saved = JSON.parse(readFileSync(env.home.agents, "utf8")) as { version: number; agents: { agentId: string }[] };
		expect(saved.version).toBe(1);
		expect(saved.agents.some((a) => a.agentId === agent.agentId)).toBe(true);
	});

	it("extracts contextUsage, reads Symbol.for('pi-extensions.session-modes'), and collects normalized availableCommands", () => {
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

		// 2. readSessionModes (registry shape { modes: Map<string, Set<string>>, listeners })
		const shared: Record<PropertyKey, unknown> = {};
		const reg = getOrCreateSessionModesRegistry(shared);
		reg.modes.set("sess-1", new Set(["swarm", "selfdrive", "swarm", "  ", "bad\nmode"]));
		reg.modes.set("sess-2", new Set(["goal"]));
		expect(readSessionModes("sess-1", shared)).toEqual(["selfdrive", "swarm"]);
		expect(readSessionModes("sess-2", shared)).toEqual(["goal"]);
		expect(readSessionModes("sess-missing", shared)).toEqual([]);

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
			cwd: env.workspace.dir,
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
		expect(commandNames.has("selfdrive")).toBe(true);
		expect(commandNames.has("goal")).toBe(true);
		expect(commandNames.has("swarm")).toBe(true);
		expect(commandNames.has("workspace")).toBe(true);
		expect(commandNames.has("council")).toBe(false);
		expect(commandNames.has("benchmark")).toBe(false);
		expect(commandNames.has("autoresearch")).toBe(false);
		expect(commandNames.has("soul")).toBe(false);
		expect((attached.availableCommands ?? []).every((cmd) => !cmd.name.startsWith("/"))).toBe(true);

		// 2. Non-turn extension slash commands (`/goal status`, `/workspace`) execute cleanly without getting stuck running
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

		const wsReply = await c.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "/workspace" },
		});
		expect(wsReply.response.data?.disposition).toBe("handled");
		await c.inbox.waitFor(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === agent.agentId &&
				(m.event as Record<string, unknown>).type === "notify" &&
				String((m.event as Record<string, unknown>).message).toLowerCase().includes("workspace"),
			5_000,
			"/workspace notify",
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

		// 4. Headless `/selfdrive` command opens confirm UI without RPC timeout, publishes `selfdrive` mode on confirm, and clears on `/selfdrive off`
		const confirmWait = nextStatus(c, agent.agentId, (a) => a.pendingRequests.some((r) => r.method === "confirm"), "selfdrive confirm request");
		const sdReply = await c.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "/selfdrive" },
		});
		expect(sdReply.response.data?.disposition).toBe("waiting_ui");
		const confirmStatus = await confirmWait;
		const confirmReq = (confirmStatus.agent as AgentInfo).pendingRequests.find((r) => r.method === "confirm")!;
		const sdOnWait = nextStatus(c, agent.agentId, (a) => (a.sessionModes ?? []).includes("selfdrive"), "selfdrive mode active");
		await c.request("agent.respond", {
			agentId: agent.agentId,
			requestId: confirmReq.id,
			response: { confirmed: true },
		});
		const afterSelfdriveOn = await sdOnWait;
		expect((afterSelfdriveOn.agent as AgentInfo).sessionModes).toContain("selfdrive");

		const sdOffWait = nextStatus(c, agent.agentId, (a) => !(a.sessionModes ?? []).includes("selfdrive") && a.runState === "idle", "selfdrive mode off");
		await c.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "/selfdrive off" } });
		const afterSelfdriveOff = await sdOffWait;
		expect((afterSelfdriveOff.agent as AgentInfo).sessionModes ?? []).not.toContain("selfdrive");

		// 5. Normal turns update live contextUsage, then set_thinking_level + set_model + compact + new_session + /new emit live status updates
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
			cwd: env.workspace.dir,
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
			cwd: env.workspace.dir,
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

	it("backfills missing agent and conversation names from local JSONL session_info on catalog load without waking workers", async () => {
		const env = createEnv({
			beforeDaemon(home, workspace) {
				const agentSessionFile = join(home.agentSessions, "sess_agent_bf.jsonl");
				writeJsonl(agentSessionFile, [
					{ type: "session", version: 3, id: "sess_agent_bf", timestamp: "2026-01-01T00:00:00.000Z", cwd: workspace.dir },
					{ type: "session_info", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", name: "Fix agent-host title sync" },
				]);
				const convDir = join(home.conversationsDir, "sess_conv_bf");
				mkdirSync(convDir, { recursive: true });
				const convSessionFile = join(convDir, "sess_conv_bf.jsonl");
				writeJsonl(convSessionFile, [
					{ type: "session", version: 3, id: "sess_conv_bf", timestamp: "2026-01-01T00:00:00.000Z", cwd: convDir },
					{ type: "session_info", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", name: "Critique infrastructure benchmark methodology" },
				]);

				const baseRec = { archived: false, pinned: false, generation: 1, leafId: "e1", createdAt: 1000, runState: "hibernated" };
				writeFileSync(
					home.agents,
					JSON.stringify({
						version: 1,
						agents: [{ ...baseRec, agentId: "a1111111111111111", sessionId: "sess_agent_bf", rootSessionId: "sess_agent_bf", sessionIds: ["sess_agent_bf"], kind: "agent", cwd: workspace.dir, realCwd: workspace.dir, sessionFile: agentSessionFile, updatedAt: 2000 }],
					}),
					"utf8",
				);
				writeFileSync(
					home.conversations,
					JSON.stringify({
						version: 1,
						conversations: [{ ...baseRec, agentId: "a2222222222222222", sessionId: "sess_conv_bf", rootSessionId: "sess_conv_bf", sessionIds: ["sess_conv_bf"], kind: "conversation", cwd: convDir, realCwd: convDir, sessionFile: convSessionFile, updatedAt: 3000 }],
					}),
					"utf8",
				);
			},
		});

		expect(env.daemon.agents.liveCount).toBe(0);
		const c = env.connect("admin", "backfill-peer");
		const { agents } = await c.request<{ agents: AgentInfo[] }>("agent.list", {});
		const ag = agents.find((item) => item.agentId === "a1111111111111111");
		const conv = agents.find((item) => item.agentId === "a2222222222222222");
		expect(ag?.name).toBe("Fix agent-host title sync");
		expect(conv?.name).toBe("Critique infrastructure benchmark methodology");
		expect(env.daemon.agents.liveCount).toBe(0);

		// Backfilled names must be persisted back to disk so future loads need no scan.
		const savedAgents = JSON.parse(readFileSync(env.home.agents, "utf8")) as { agents: Array<{ agentId: string; name?: string }> };
		const savedConvs = JSON.parse(readFileSync(env.home.conversations, "utf8")) as { conversations: Array<{ agentId: string; name?: string }> };
		expect(savedAgents.agents[0]?.name).toBe("Fix agent-host title sync");
		expect(savedConvs.conversations[0]?.name).toBe("Critique infrastructure benchmark methodology");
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
			cwd: env.workspace.dir,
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

		const persisted = JSON.parse(readFileSync(env.home.agents, "utf8")) as { agents: Array<{ agentId: string; name?: string; sessionFile?: string }> };
		const savedRec = persisted.agents.find((a) => a.agentId === agent.agentId);
		expect(savedRec?.name).toBe(updated.name);
		expect(savedRec?.sessionFile).toBeTruthy();

		const countSessionInfo = () =>
			readFileSync(savedRec!.sessionFile!, "utf8")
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

				const baseSwarmRec = { kind: "agent", cwd: workspace.dir, realCwd: workspace.dir, archived: false, pinned: false, generation: 1, createdAt: 1000, updatedAt: 3000, runState: "hibernated" };
				writeFileSync(
					home.agents,
					JSON.stringify({
						version: 1,
						agents: [
							{ ...baseSwarmRec, agentId: "a3333333333333333", sessionId: "sess_swarm_active", rootSessionId: "sess_swarm_active", sessionIds: ["sess_swarm_active"], name: "Swarm active session", leafId: "e3", sessionFile: activeFile },
							{ ...baseSwarmRec, agentId: "a4444444444444444", sessionId: "sess_swarm_off", rootSessionId: "sess_swarm_off", sessionIds: ["sess_swarm_off"], name: "Swarm disabled session", leafId: "o2", sessionFile: disabledFile },
						],
					}),
					"utf8",
				);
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

		// 4. Typed `set_selfdrive` opens confirm dialog without RPC timeout and clears cleanly on `enabled: false`.
		const confirmWait = nextStatus(
			c,
			"a3333333333333333",
			(a) => a.pendingRequests.some((r) => r.method === "confirm"),
			"typed set_selfdrive confirm request",
		);
		const sdEnableReply = await c.request<{ response: { command: string; data?: Record<string, unknown> } }>("agent.command", {
			agentId: "a3333333333333333",
			command: { type: "orchestration", action: "set_selfdrive", enabled: true },
		});
		expect(sdEnableReply.response.command).toBe("orchestration");
		expect(sdEnableReply.response.data?.disposition).toBe("waiting_ui");
		const confirmStatus = await confirmWait;
		const confirmReq = (confirmStatus.agent as AgentInfo).pendingRequests.find((r) => r.method === "confirm")!;

		const sdOnStatus = nextStatus(
			c,
			"a3333333333333333",
			(a) => (a.sessionModes ?? []).includes("selfdrive"),
			"selfdrive enabled via typed command",
		);
		await c.request("agent.respond", {
			agentId: "a3333333333333333",
			requestId: confirmReq.id,
			response: { confirmed: true },
		});
		await sdOnStatus;

		const sdOffStatus = nextStatus(
			c,
			"a3333333333333333",
			(a) => !(a.sessionModes ?? []).includes("selfdrive") && a.runState === "idle",
			"selfdrive disabled via typed command",
		);
		const sdDisableReply = await c.request<{ response: { command: string; data?: Record<string, unknown> } }>("agent.command", {
			agentId: "a3333333333333333",
			command: { type: "orchestration", action: "set_selfdrive", enabled: false },
		});
		expect(sdDisableReply.response.data?.action).toBe("set_selfdrive");
		expect(sdDisableReply.response.data?.enabled).toBe(false);
		await sdOffStatus;

		// 5. Unknown worker stop via typed command returns a clean error; Conversation rejects orchestration commands cleanly.
		const missingWorkerErr = await c.requestError("agent.command", {
			agentId: "a3333333333333333",
			command: { type: "orchestration", action: "worker_stop", workerId: "w-does-not-exist" },
		});
		expect(missingWorkerErr.code).toBe("not_found");

		const { agent: conv } = await c.request<{ agent: AgentInfo }>("conversation.spawn", {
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
});
