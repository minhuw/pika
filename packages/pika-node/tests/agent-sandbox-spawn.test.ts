/**
 * Regression suite for explicit `agent.spawn` `sandbox` policy (Defect #1, RFC-013):
 * 1. Node default Off + `agent.spawn({ ..., sandbox: true })` -> effective sandbox On with
 *    session override source (`"user"`) immediately on spawn AND after daemon restart / re-hydration
 *    (both before and after the first persisted turn flushes the JSONL file).
 * 2. Node default On + `agent.spawn({ ..., sandbox: false })` -> effective sandbox Off with
 *    session override source (`"user"`) immediately on spawn AND after daemon restart / re-hydration.
 * 3. Omitted `sandbox` (`undefined`) -> inherits node default (`"config"` or `"default"`), leaving
 *    SQLite `sandbox_enabled` / `sandbox_pending_override` NULL.
 * 4. Non-bypassable Bot `execFloor` (`"read-only"` / `"propose-only"`) locks ignore `sandbox: false`
 *    at spawn AND override any prior `sandbox: false` when assigned to a Bot, refusing `set_sandbox`.
 */
import { existsSync } from "node:fs";
import { type AgentInfo, type AgentSandboxState, isAgentInfo } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon } from "../src/daemon.ts";
import { openNodeDb } from "../src/node-db.ts";
import { ensureDirs, type Paths, SANDBOX_PLATFORM_SUPPORTED } from "../src/paths.ts";
import { loadConfig, saveConfig } from "../src/store.ts";
import { connectDaemonPeer, REAL_AGENT_WORKER, tempHome, tempWorkspace, until } from "./support.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

function readSessionSandboxRow(
	dbPath: string,
	agentId: string,
): { sandbox_enabled: number | null; sandbox_pending_override: number | null } {
	const db = openNodeDb(dbPath);
	try {
		const row = db.prepare("SELECT sandbox_enabled, sandbox_pending_override FROM sessions WHERE agent_id = ?").get(agentId) as
			| { sandbox_enabled: number | null; sandbox_pending_override: number | null }
			| undefined;
		if (!row) throw new Error(`missing session row for ${agentId}`);
		return row;
	} finally {
		db.close();
	}
}

function startRealDaemon(home: Paths, sandboxDefault?: boolean) {
	ensureDirs(home);
	const cfg = loadConfig(home);
	if (sandboxDefault === undefined) {
		delete cfg.sandbox;
	} else {
		cfg.sandbox = { enabled: sandboxDefault };
	}
	saveConfig(home, cfg);

	const daemon = new Daemon({
		paths: home,
		agentOptions: {
			workerPath: REAL_AGENT_WORKER,
			injectFauxProvider: true,
			skipAgentModules: false,
		},
		modelsOptions: { env: {} },
	});
	const { client } = connectDaemonPeer(daemon);
	return {
		daemon,
		client,
		stop: async () => {
			client.close();
			await daemon.shutdown();
		},
	};
}

describe("agent.spawn explicit sandbox policy", () => {
	it("applies explicit sandbox: true when node default is Off immediately and across restart/re-hydration (before & after first turn)", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});

		const run1 = startRealDaemon(home, false);
		cleanups.push(() => run1.stop());

		// Also verify deferHydration path reflects explicit override immediately before worker finishes ready.
		const deferred = await run1.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
			sandbox: true,
			deferHydration: true,
		});
		expect(isAgentInfo(deferred.agent)).toBe(true);
		expect(deferred.agent.sandbox).toMatchObject({ enabled: true, source: "user" });
		await until(
			() => run1.daemon.agents.workerDiagnostics().some((w) => w.agentId === deferred.agent.agentId),
			15_000,
			"deferred worker ready",
		);

		// Synchronous spawn with node default Off + explicit sandbox: true
		const spawned = await run1.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
			sandbox: true,
		});
		const agentId = spawned.agent.agentId;
		expect(isAgentInfo(spawned.agent)).toBe(true);
		expect(spawned.agent.sandbox).toMatchObject({ enabled: true, source: "user" });

		// Live worker sandbox_status agrees
		const liveStatus = await run1.client.request<{ response: { data: { status: AgentSandboxState } }; agent: AgentInfo }>("agent.command", {
			agentId,
			command: { type: "sandbox_status" },
		});
		expect(liveStatus.response.data.status).toMatchObject({ enabled: true, source: "user" });
		expect(liveStatus.agent.sandbox).toMatchObject({ enabled: true, source: "user" });

		// Persisted in node.sqlite BEFORE any turn has written the JSONL file
		expect(readSessionSandboxRow(home.db, agentId)).toEqual({ sandbox_enabled: 1, sandbox_pending_override: 1 });

		// Restart daemon #1 -> #2 BEFORE any turn (JSONL file does not exist on disk yet)
		await run1.stop();
		const run2 = startRealDaemon(home, false);
		cleanups.push(() => run2.stop());

		// While hibernated after restart, agent.list and sandbox_status preserve explicit On (`source: "user"`)
		const listedAfterRestart1 = await run2.client.request<{ agents: AgentInfo[] }>("agent.list");
		const hibernated = listedAfterRestart1.agents.find((a) => a.agentId === agentId)!;
		expect(hibernated.sandbox).toMatchObject({ enabled: true, source: "user" });

		const hibernatedStatus = await run2.client.request<{ response: { data: { status: AgentSandboxState } } }>("agent.command", {
			agentId,
			command: { type: "sandbox_status" },
		});
		expect(hibernatedStatus.response.data.status).toMatchObject({ enabled: true, source: "user" });

		// Re-hydrate the session by running a faux turn -> flushes JSONL (with `pika.sandbox` entry) to disk
		await run2.client.request("agent.attach", { agentId });
		await run2.client.request("agent.command", { agentId, command: { type: "prompt", message: "hello" } });
		await run2.client.inbox.waitFor(
			(m) => m.type === "agent.event" && (m.event as { type?: string }).type === "agent_end",
			15_000,
			"agent_end",
		);
		await until(() => run2.daemon.agents.catalogRecords().find((r) => r.agentId === agentId)?.runState === "idle", 10_000, "agent idle");

		const rehydratedStatus = await run2.client.request<{ response: { data: { status: AgentSandboxState } }; agent: AgentInfo }>(
			"agent.command",
			{
				agentId,
				command: { type: "sandbox_status" },
			},
		);
		expect(rehydratedStatus.response.data.status).toMatchObject({ enabled: true, source: "user" });
		expect(rehydratedStatus.agent.sandbox).toMatchObject({ enabled: true, source: "user" });
		expect(rehydratedStatus.agent.sessionFile && existsSync(rehydratedStatus.agent.sessionFile)).toBe(true);

		// Once JSONL is flushed to disk, pending override clears while `sandbox_enabled` stays persisted.
		expect(readSessionSandboxRow(home.db, agentId)).toEqual({ sandbox_enabled: 1, sandbox_pending_override: null });

		// Restart daemon #2 -> #3 AFTER first turn and wake again via sandbox_allow / prewarm
		await run2.stop();
		const run3 = startRealDaemon(home, false);
		cleanups.push(() => run3.stop());

		const listedAfterRestart2 = await run3.client.request<{ agents: AgentInfo[] }>("agent.list");
		expect(listedAfterRestart2.agents.find((a) => a.agentId === agentId)?.sandbox).toMatchObject({ enabled: true, source: "user" });

		await run3.client.request("agent.command", { agentId, command: { type: "prompt", message: "second turn" } });
		const afterSecondWake = await run3.client.request<{ response: { data: { status: AgentSandboxState } }; agent: AgentInfo }>(
			"agent.command",
			{
				agentId,
				command: { type: "sandbox_status" },
			},
		);
		expect(afterSecondWake.response.data.status).toMatchObject({ enabled: true, source: "user" });
		expect(afterSecondWake.agent.sandbox).toMatchObject({ enabled: true, source: "user" });
	}, 45_000);

	it("applies explicit sandbox: false when node default is On immediately and across restart/re-hydration", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});

		const run1 = startRealDaemon(home, true);
		cleanups.push(() => run1.stop());

		const spawned = await run1.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
			sandbox: false,
		});
		const agentId = spawned.agent.agentId;
		expect(isAgentInfo(spawned.agent)).toBe(true);
		expect(spawned.agent.sandbox).toMatchObject({ enabled: false, source: "user" });

		const liveStatus = await run1.client.request<{ response: { data: { status: AgentSandboxState } }; agent: AgentInfo }>("agent.command", {
			agentId,
			command: { type: "sandbox_status" },
		});
		expect(liveStatus.response.data.status).toMatchObject({ enabled: false, source: "user" });
		expect(liveStatus.agent.sandbox).toMatchObject({ enabled: false, source: "user" });
		expect(readSessionSandboxRow(home.db, agentId)).toEqual({ sandbox_enabled: 0, sandbox_pending_override: 0 });

		// Restart daemon while node default is still On
		await run1.stop();
		const run2 = startRealDaemon(home, true);
		cleanups.push(() => run2.stop());

		const listed = await run2.client.request<{ agents: AgentInfo[] }>("agent.list");
		expect(listed.agents.find((a) => a.agentId === agentId)?.sandbox).toMatchObject({ enabled: false, source: "user" });

		// Re-hydrate via a turn and confirm worker still runs with explicit Off (`source: "user"`)
		await run2.client.request("agent.attach", { agentId });
		await run2.client.request("agent.command", { agentId, command: { type: "prompt", message: "hello off" } });
		await run2.client.inbox.waitFor(
			(m) => m.type === "agent.event" && (m.event as { type?: string }).type === "agent_end",
			15_000,
			"agent_end",
		);

		const afterWake = await run2.client.request<{ response: { data: { status: AgentSandboxState } }; agent: AgentInfo }>("agent.command", {
			agentId,
			command: { type: "sandbox_status" },
		});
		expect(afterWake.response.data.status).toMatchObject({ enabled: false, source: "user" });
		expect(afterWake.agent.sandbox).toMatchObject({ enabled: false, source: "user" });

		// Toggling live via `set_sandbox` updates `agent.sandbox` immediately and persists across restart
		const toggled = await run2.client.request<{ response: { data: Record<string, unknown> }; agent: AgentInfo }>("agent.command", {
			agentId,
			command: { type: "set_sandbox", enabled: true },
		});
		expect(toggled.agent.sandbox).toMatchObject({ enabled: true, source: "user" });
		expect(readSessionSandboxRow(home.db, agentId).sandbox_enabled).toBe(1);

		await run2.stop();
		const run3 = startRealDaemon(home, false);
		cleanups.push(() => run3.stop());
		const listed3 = await run3.client.request<{ agents: AgentInfo[] }>("agent.list");
		expect(listed3.agents.find((a) => a.agentId === agentId)?.sandbox).toMatchObject({ enabled: true, source: "user" });
	}, 45_000);

	it("inherits node/platform default with no session override when sandbox is omitted", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});

		// 1. Platform default (no config.sandbox)
		const runPlatform = startRealDaemon(home, undefined);
		cleanups.push(() => runPlatform.stop());
		const platSpawned = await runPlatform.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
		});
		expect(platSpawned.agent.sandbox).toMatchObject({
			enabled: SANDBOX_PLATFORM_SUPPORTED,
			source: "default",
		});
		expect(readSessionSandboxRow(home.db, platSpawned.agent.agentId)).toEqual({
			sandbox_enabled: null,
			sandbox_pending_override: null,
		});
		await runPlatform.stop();

		// 2. Node config default Off (omitted sandbox inherits config Off, no session override persisted)
		const runOff = startRealDaemon(home, false);
		cleanups.push(() => runOff.stop());
		const offSpawned = await runOff.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
		});
		expect(offSpawned.agent.sandbox).toMatchObject({ enabled: false, source: "config" });
		expect(readSessionSandboxRow(home.db, offSpawned.agent.agentId)).toEqual({
			sandbox_enabled: null,
			sandbox_pending_override: null,
		});

		// The earlier platform-default session (now hibernated with NULL override) also inherits updated node config!
		const listedOff = await runOff.client.request<{ agents: AgentInfo[] }>("agent.list");
		expect(listedOff.agents.find((a) => a.agentId === platSpawned.agent.agentId)?.sandbox).toMatchObject({
			enabled: false,
			source: "config",
		});
		await runOff.stop();

		// 3. Node config default On (hibernated session without override inherits On)
		const runOn = startRealDaemon(home, true);
		cleanups.push(() => runOn.stop());
		const listedOn = await runOn.client.request<{ agents: AgentInfo[] }>("agent.list");
		expect(listedOn.agents.find((a) => a.agentId === offSpawned.agent.agentId)?.sandbox).toMatchObject({
			enabled: true,
			source: "config",
		});
	}, 45_000);

	it("preserves non-bypassable Bot execFloor locks when sandbox: false is passed at spawn or before Bot assignment", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});

		const run = startRealDaemon(home, false);
		cleanups.push(() => run.stop());

		// Case 1: Cloud-controlled Bot spawn with `execFloor: "propose-only"` and `sandbox: false`
		const botSpawned = await run.daemon.agents.spawnCloudControlled({
			cwd: ws.dir,
			sandbox: false,
			cloud: {
				pairingId: "t1:1",
				pairingGen: 1,
				sessionId: "",
				agentId: "",
				controllerActor: "actor:bot:bot_locked",
				botId: "bot_locked",
				conversationId: "conv_locked",
				controllerGeneration: 1,
				botEpoch: 1,
				trustClass: "owner_trusted",
				projectId: null,
				execFloor: "propose-only",
				allowedTools: ["read", "bash"],
				allowedMemoryScopes: [],
			},
		});
		expect(botSpawned.agent.sandbox).toMatchObject({
			enabled: true,
			source: "exec_floor",
			locked: true,
		});
		expect(readSessionSandboxRow(home.db, botSpawned.agent.agentId)).toEqual({
			sandbox_enabled: null,
			sandbox_pending_override: null,
		});

		const botStatus = await run.client.request<{ response: { data: { status: AgentSandboxState } }; agent: AgentInfo }>("agent.command", {
			agentId: botSpawned.agent.agentId,
			command: { type: "sandbox_status" },
		});
		expect(botStatus.response.data.status).toMatchObject({
			enabled: true,
			source: "exec_floor",
			locked: true,
		});

		const errDisable = await run.client.requestError("agent.command", {
			agentId: botSpawned.agent.agentId,
			command: { type: "set_sandbox", enabled: false },
		});
		expect(errDisable.code).toBe("forbidden");

		// Case 2: Read-only Bot spawn with `sandbox: false` is likewise non-bypassable
		const roSpawned = await run.daemon.agents.spawnCloudControlled({
			cwd: ws.dir,
			sandbox: false,
			cloud: {
				pairingId: "t1:1",
				pairingGen: 1,
				sessionId: "",
				agentId: "",
				controllerActor: "actor:bot:bot_ro",
				botId: "bot_ro",
				conversationId: "conv_ro",
				controllerGeneration: 1,
				botEpoch: 1,
				trustClass: "untrusted_external",
				projectId: null,
				execFloor: "read-only",
				allowedTools: ["read"],
				allowedMemoryScopes: [],
			},
		});
		expect(roSpawned.agent.sandbox).toMatchObject({
			enabled: true,
			source: "exec_floor",
			locked: true,
		});

		// Case 3: Human spawns with explicit `sandbox: false`, then session is assigned to a Bot with `execFloor: "propose-only"`
		const humanOff = await run.client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
			sandbox: false,
		});
		expect(humanOff.agent.sandbox).toMatchObject({ enabled: false, source: "user" });

		run.daemon.agents.setCloudBinding(humanOff.agent.agentId, {
			pairingId: "t1:1",
			pairingGen: 1,
			sessionId: humanOff.agent.sessionId,
			agentId: humanOff.agent.agentId,
			controllerActor: "actor:bot:bot_assigned",
			botId: "bot_assigned",
			conversationId: "conv_assigned",
			controllerGeneration: 1,
			botEpoch: 1,
			trustClass: "owner_trusted",
			projectId: null,
			execFloor: "propose-only",
			allowedTools: ["read", "bash"],
			allowedMemoryScopes: [],
		});
		await run.daemon.agents.restartWorkerForCloud(humanOff.agent.agentId);

		const assignedStatus = await run.client.request<{ response: { data: { status: AgentSandboxState } }; agent: AgentInfo }>(
			"agent.command",
			{
				agentId: humanOff.agent.agentId,
				command: { type: "sandbox_status" },
			},
		);
		expect(assignedStatus.agent.sandbox).toMatchObject({
			enabled: true,
			source: "exec_floor",
			locked: true,
		});
		expect(assignedStatus.response.data.status).toMatchObject({
			enabled: true,
			source: "exec_floor",
			locked: true,
		});
		const errAssignedDisable = await run.client.requestError("agent.command", {
			agentId: humanOff.agent.agentId,
			command: { type: "set_sandbox", enabled: false },
		});
		expect(errAssignedDisable.code).toBe("forbidden");
	}, 45_000);
});
