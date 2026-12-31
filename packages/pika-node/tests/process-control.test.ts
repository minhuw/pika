/**
 * Capability-gated direct process control (`agent.process`) + live child-session resume guard regressions.
 *
 * 1. `"process-control"` capability advertisement and strict request validation (oversized tailBytes,
 *    unknown actions, invalid ids).
 * 2. Real process `logs` tail: bounded UTF-8, redacted CLI/env secrets, ANSI stripped, no host `logPath`.
 * 3. Real process `stop`: `withUserStop` notice, clean exit, immediate `processes_state`, idempotent repeat.
 * 4. Real process `restart`: updates `processes_state` with a new PID.
 * 5. Cross-agent and prior-rotated-session isolation rejects foreign process ids.
 * 6. Bot-controlled agent refuses `stop`/`restart` without owner takeover while `logs` stays safe.
 * 7. `agent.resume` refuses resuming a child session while it is actively running inside its live parent.
 */
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	isAgentProcessControlResult,
	PROCESS_CONTROL_CAPABILITY,
	type AgentEventPayload,
	type AgentInfo,
	type AgentProcessControlResult,
	type AgentProcessesStateEvent,
} from "@pika/protocol/protocol";
import { createAgentHostContext } from "@pika/agent-modules/host-context";
import {
	computeProcessOwners,
	liveChildSessionIdsFor,
	sanitizeProcessControlError,
} from "../src/agent-host.ts";
import { upsertAgentController } from "../src/cloud-agent.ts";
import { openNodeDb } from "../src/node-db.ts";
import {
	createDaemonTestEnv,
	MOCK_AGENT_WORKER,
	REAL_AGENT_WORKER,
	seedSessionRows,
	until,
	type DaemonTestEnv,
	type InnerClient,
} from "./support.ts";

const activeEnvs: DaemonTestEnv[] = [];

afterEach(async () => {
	while (activeEnvs.length > 0) await activeEnvs.pop()!.cleanup().catch(() => {});
});

function makeEnv(options: Parameters<typeof createDaemonTestEnv>[0] = {}): DaemonTestEnv {
	const env = createDaemonTestEnv(options);
	activeEnvs.push(env);
	return env;
}

const realWorkerEnv = () =>
	makeEnv({
		server: null,
		config: { sandbox: { enabled: false } },
		agentOptions: { workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: false },
	});

const processStatesFor = (client: InnerClient, agentId: string): AgentProcessesStateEvent[] =>
	client.inbox.messages
		.filter(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === agentId &&
				(m.event as { type?: string }).type === "processes_state",
		)
		.map((m) => m.event as AgentProcessesStateEvent);

function latestProcessRow(
	client: InnerClient,
	agentId: string,
	name: string,
): Record<string, unknown> | undefined {
	const events = processStatesFor(client, agentId);
	for (let index = events.length - 1; index >= 0; index--) {
		const row = events[index]!.processes.find(
			(entry) => entry && typeof entry === "object" && (entry as { name?: unknown }).name === name,
		);
		if (row) return row as Record<string, unknown>;
	}
	return undefined;
}

async function waitForProcessRow(
	client: InnerClient,
	agentId: string,
	name: string,
	predicate: (row: Record<string, unknown>) => boolean,
	label: string,
	timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
	let found: Record<string, unknown> | undefined;
	await until(
		() => {
			const row = latestProcessRow(client, agentId, name);
			if (row && predicate(row)) {
				found = row;
				return true;
			}
			return false;
		},
		timeoutMs,
		label,
	);
	return found!;
}

function processEventTexts(client: InnerClient, agentId: string): string[] {
	const out: string[] = [];
	for (const message of client.inbox.messages) {
		if (message.type !== "agent.event" || message.agentId !== agentId) continue;
		const event = message.event as {
			type?: string;
			entry?: { type?: string; customType?: string; content?: unknown };
		};
		if (event.type !== "entry_appended") continue;
		const entry = event.entry;
		if (entry?.type !== "custom_message" || entry.customType !== "process-event") continue;
		const content = entry.content;
		if (typeof content === "string") out.push(content);
		else if (Array.isArray(content)) {
			out.push(
				content
					.map((block) => (block && typeof block === "object" ? String((block as { text?: unknown }).text ?? "") : ""))
					.join(""),
			);
		}
	}
	return out;
}

/** Sends a prompt to a real `agent-host` worker and returns the assistant's final text. */
async function promptAndCollect(client: InnerClient, agentId: string, message: string, timeoutMs = 25_000): Promise<string> {
	const before = client.inbox.messages.length;
	const waitDone = client.inbox.next(
		(m) => m.type === "agent.event" && m.agentId === agentId && (m.event as { type?: string }).type === "agent_end",
		timeoutMs,
		`agent_end for ${message.slice(0, 60)}`,
	);
	await client.request("agent.command", { agentId, command: { type: "prompt", message } });
	await waitDone;
	let lastText = "";
	for (const m of client.inbox.messages.slice(before)) {
		if (m.type !== "agent.event" || m.agentId !== agentId) continue;
		const ev = m.event as Record<string, unknown>;
		if (ev.type !== "entry_appended") continue;
		const entry = ev.entry as { type?: string; message?: unknown } | undefined;
		if (entry?.type !== "message") continue;
		const msg = entry.message as { role?: string; content?: Array<{ type?: string; text?: string }> } | undefined;
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		const text = msg.content
			.filter((b) => b.type === "text" && typeof b.text === "string")
			.map((b) => b.text)
			.join("");
		if (text) lastText = text;
	}
	return lastText;
}

async function spawnAgent(client: InnerClient, env: DaemonTestEnv, name: string): Promise<AgentInfo> {
	const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
		profile: { kind: "coding", cwd: env.workspace.dir },
		name,
	});
	await client.request("agent.attach", { agentId: agent.agentId });
	return agent;
}

async function startService(
	client: InnerClient,
	agentId: string,
	name: string,
	command = `node -e "console.log('READY'); setInterval(()=>{}, 1000)"`,
): Promise<Record<string, unknown>> {
	await promptAndCollect(
		client,
		agentId,
		`__FAUX_CALL_TOOL__ process_start ${JSON.stringify({
			name,
			kind: "service",
			command,
			ready: { pattern: "READY" },
		})}`,
	);
	return waitForProcessRow(
		client,
		agentId,
		name,
		(row) => row.status === "ready" && typeof row.pid === "number",
		`${name} ready`,
	);
}

describe("agent.process capability & validation", () => {
	it("advertises process-control and rejects invalid requests at the protocol boundary", async () => {
		expect(PROCESS_CONTROL_CAPABILITY).toBe("process-control");
		const env = makeEnv({ server: null, agentOptions: { workerPath: MOCK_AGENT_WORKER } });
		const peer = env.connectPeer("admin");
		expect(peer.welcome.capabilities).toContain(PROCESS_CONTROL_CAPABILITY);
		const client = peer.client;

		for (const params of [
			{ agentId: "a1", processId: "p_1", action: "kill" },
			{ agentId: "a1", processId: "p_1", action: "logs", tailBytes: 65_537 },
			{ agentId: "a1", processId: "", action: "stop" },
			{ agentId: "a1", processId: "bad\nid", action: "stop" },
		]) {
			const error = await client.requestError("agent.process", params);
			expect(error.code).toBe("invalid");
		}
	});

	it("scopes process ownership to live child sessions only and drops finished children", () => {
		const host = createAgentHostContext();
		let live = ["child_live"];
		host.orchestrationBridge = {
			getSnapshot: () => undefined,
			subscribe: () => () => {},
			dispatchCommand: async () => ({ ok: false }),
			stopTarget: async () => ({ ok: false, stopped: false }),
			countActive: () => live.length,
			liveChildSessionIds: () => live,
		};
		expect([...computeProcessOwners(host, "root")!].sort()).toEqual(["child_live", "root"]);
		expect(liveChildSessionIdsFor(host, "root")).toEqual(["child_live"]);
		live = [];
		expect([...computeProcessOwners(host, "root")!]).toEqual(["root"]);
		expect(liveChildSessionIdsFor(host, "root")).toEqual([]);

		// Snapshot fallback keeps only active workers (finished child sessions are dropped).
		host.orchestrationBridge = {
			getSnapshot: () => ({
				version: 1,
				sessionId: "root",
				updatedAt: Date.now(),
				swarmActive: false,
				board: { version: 1, cards: [] },
				workers: [
					{ id: "w1", kind: "swarm", role: "worker", status: "running", sessionId: "child_active" },
					{ id: "w2", kind: "swarm", role: "worker", status: "done", sessionId: "child_finished" },
				],
				herderRuns: [],
				councils: [],
			}),
			subscribe: () => () => {},
			dispatchCommand: async () => ({ ok: false }),
			stopTarget: async () => ({ ok: false, stopped: false }),
			countActive: () => 1,
		};
		expect(liveChildSessionIdsFor(host, "root")).toEqual(["child_active"]);
		expect([...computeProcessOwners(host, "root")!].sort()).toEqual(["child_active", "root"]);
	});
});

describe("agent.process real process control", () => {
	it("returns a bounded redacted UTF-8 log tail with no host logPath", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const agent = await spawnAgent(client, env, "Process Control Logs");
		const command =
			`node -e 'console.log("\\x1b[31mRED\\x1b[0m --password flagpass123 DB_PASSWORD=dbpass123"); ` +
			`for (let i = 0; i < 60; i++) console.log("line-" + i + " " + "x".repeat(600)); ` +
			`console.log("héllo 🚀 tail-marker --password flagpass123 DB_PASSWORD=dbpass123")'`;
		await promptAndCollect(
			client,
			agent.agentId,
			`__FAUX_CALL_TOOL__ process_start ${JSON.stringify({ name: "log-task", kind: "task", command })}`,
		);
		const row = await waitForProcessRow(
			client,
			agent.agentId,
			"log-task",
			(entry) => entry.status === "exited",
			"log-task exited",
		);
		const processId = String(row.id);

		const result = await client.request<AgentProcessControlResult>("agent.process", {
			agentId: agent.agentId,
			processId,
			action: "logs",
		});
		expect(result.ok).toBe(true);
		expect(isAgentProcessControlResult(result)).toBe(true);
		expect(result.process?.id).toBe(processId);
		const serialized = JSON.stringify(result);
		expect(serialized).not.toContain("logPath");
		expect(serialized).not.toContain("sandboxKey");
		expect("logPath" in (result.process as Record<string, unknown>)).toBe(false);
		const logs = result.logs ?? "";
		expect(Buffer.byteLength(logs, "utf8")).toBeLessThanOrEqual(16_384);
		expect(result.truncated).toBe(true);
		expect(logs).toContain("héllo 🚀 tail-marker");
		expect(logs).toContain("--password [REDACTED]");
		expect(logs).toContain("DB_PASSWORD=[REDACTED]");
		expect(logs).not.toContain("flagpass123");
		expect(logs).not.toContain("dbpass123");
		expect(logs).not.toContain("\u001b[");
		expect(logs).not.toContain("\uFFFD");
		expect(logs).toBe(Buffer.from(logs, "utf8").toString("utf8"));

		const small = await client.request<AgentProcessControlResult>("agent.process", {
			agentId: agent.agentId,
			processId,
			action: "logs",
			tailBytes: 256,
		});
		expect(small.ok).toBe(true);
		expect(Buffer.byteLength(small.logs ?? "", "utf8")).toBeLessThanOrEqual(256);
		expect(small.truncated).toBe(true);
		expect(small.logs).toContain("tail-marker");
		expect(small.logs).not.toContain("flagpass123");
	}, 90_000);

	it("stops through withUserStop, updates processes_state immediately, and is safe to repeat", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const agent = await spawnAgent(client, env, "Process Control Stop");
		const ready = await startService(client, agent.agentId, "stop-svc");
		const processId = String(ready.id);
		const pid = Number(ready.pid);

		const [first, second] = await Promise.all([
			client.request<AgentProcessControlResult>("agent.process", {
				agentId: agent.agentId,
				processId,
				action: "stop",
			}),
			client.request<AgentProcessControlResult>("agent.process", {
				agentId: agent.agentId,
				processId,
				action: "stop",
			}),
		]);
		for (const result of [first, second]) {
			expect(result.ok).toBe(true);
			expect(isAgentProcessControlResult(result)).toBe(true);
			expect(result.process?.id).toBe(processId);
			expect(result.process?.status).toBe("stopped");
		}
		await waitForProcessRow(
			client,
			agent.agentId,
			"stop-svc",
			(row) => row.status === "stopped",
			"stop-svc stopped processes_state",
		);
		await until(
			() => processEventTexts(client, agent.agentId).some((text) => text.includes("stopped by the user")),
			10_000,
			"process-event stopped by the user",
		);
		await until(
			() => {
				try {
					process.kill(pid, 0);
					return false;
				} catch (error) {
					return (error as NodeJS.ErrnoException).code === "ESRCH";
				}
			},
			5_000,
			"stopped process pid gone",
		);

		const repeat = await client.request<AgentProcessControlResult>("agent.process", {
			agentId: agent.agentId,
			processId,
			action: "stop",
		});
		expect(repeat.ok).toBe(true);
		expect(repeat.process?.status).toBe("stopped");
	}, 90_000);

	it("restarts a real process and updates processes_state with the new PID", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const agent = await spawnAgent(client, env, "Process Control Restart");
		const ready = await startService(client, agent.agentId, "restart-svc");
		const processId = String(ready.id);
		const oldPid = Number(ready.pid);

		const result = await client.request<AgentProcessControlResult>("agent.process", {
			agentId: agent.agentId,
			processId,
			action: "restart",
		});
		expect(result.ok).toBe(true);
		expect(isAgentProcessControlResult(result)).toBe(true);
		expect(result.process?.id).toBe(processId);
		expect(typeof result.process?.pid).toBe("number");
		const newPid = Number(result.process?.pid);
		expect(newPid).toBeGreaterThan(0);
		expect(newPid).not.toBe(oldPid);
		expect(result.process?.restarts).toBe(1);

		await waitForProcessRow(
			client,
			agent.agentId,
			"restart-svc",
			(row) => row.status === "ready" && Number(row.pid) === newPid,
			"restart-svc ready with new pid",
		);
		await until(
			() => {
				try {
					process.kill(oldPid, 0);
					return false;
				} catch (error) {
					return (error as NodeJS.ErrnoException).code === "ESRCH";
				}
			},
			5_000,
			"old process pid gone after restart",
		);
	}, 90_000);

	it("rejects controlling another agent's or a prior rotated session's process", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const agentA = await spawnAgent(client, env, "Process Control A");
		const agentB = await spawnAgent(client, env, "Process Control B");
		const rowA = await startService(client, agentA.agentId, "a-svc");
		const rowB = await startService(client, agentB.agentId, "b-svc");
		const processA = String(rowA.id);
		const processB = String(rowB.id);

		for (const action of ["stop", "restart", "logs"] as const) {
			const crossA = await client.requestError("agent.process", {
				agentId: agentA.agentId,
				processId: processB,
				action,
			});
			expect(crossA.code).toBe("not_found");
			const crossB = await client.requestError("agent.process", {
				agentId: agentB.agentId,
				processId: processA,
				action,
			});
			expect(crossB.code).toBe("not_found");
		}
		expect(latestProcessRow(client, agentB.agentId, "b-svc")?.status).toBe("ready");

		const oldRow = await startService(client, agentA.agentId, "old-svc");
		const oldProcessId = String(oldRow.id);
		const rotated = await client.request<{ response: { data?: { sessionId?: string } } }>("agent.command", {
			agentId: agentA.agentId,
			command: { type: "prompt", message: "/new" },
		});
		expect(rotated.response.data?.sessionId).toBeTruthy();
		expect(rotated.response.data?.sessionId).not.toBe(agentA.sessionId);

		for (const action of ["stop", "restart", "logs"] as const) {
			const stale = await client.requestError("agent.process", {
				agentId: agentA.agentId,
				processId: oldProcessId,
				action,
			});
			expect(stale.code).toBe("not_found");
		}
	}, 120_000);

	it("redacts CLI/env secrets and strips host logPath from process control errors", async () => {
		const env = realWorkerEnv();
		const client = env.connect("admin");
		const agent = await spawnAgent(client, env, "Process Control Errors");
		const logTaskCommand = `node -e "console.log('LOG-OK')"`;
		await promptAndCollect(
			client,
			agent.agentId,
			`__FAUX_CALL_TOOL__ process_start ${JSON.stringify({ name: "missing-log", kind: "task", command: logTaskCommand })}`,
		);
		const logRow = await waitForProcessRow(
			client,
			agent.agentId,
			"missing-log",
			(row) => row.status === "exited",
			"missing-log exited",
		);
		const logTaskId = String(logRow.id);
		const processesDir = join(env.home.agentDir, "processes");
		const relativeFiles = readdirSync(processesDir, { recursive: true, encoding: "utf8" });
		const logRel = relativeFiles.find(
			(entry) => entry === `${logTaskId}.log` || entry.endsWith(`/${logTaskId}.log`) || entry.endsWith(`\\${logTaskId}.log`),
		);
		expect(logRel).toBeTruthy();
		const logPath = join(processesDir, logRel!);
		rmSync(logPath, { force: true });
		const logsError = await client.requestError("agent.process", {
			agentId: agent.agentId,
			processId: logTaskId,
			action: "logs",
		});
		expect(logsError.code).toBe("io");
		expect(logsError.message).not.toContain(logPath);
		expect(logsError.message).not.toContain(`${logTaskId}.log`);
		expect(logsError.message).toContain("[log]");

		const direct = sanitizeProcessControlError(
			`Failed to start "tool --password flagpass123 DB_PASSWORD=dbpass123" at ${logPath}: boom`,
			new Set([logPath]),
		);
		expect(direct).toContain("--password [REDACTED]");
		expect(direct).toContain("DB_PASSWORD=[REDACTED]");
		expect(direct).not.toContain("flagpass123");
		expect(direct).not.toContain("dbpass123");
		expect(direct).not.toContain(logPath);
		expect(direct).toContain("[log]");
	}, 90_000);
});

describe("agent.process bot-controlled guard", () => {
	it("refuses stop/restart without owner takeover while allowing read-only logs", async () => {
		const env = makeEnv({
			server: null,
			agentOptions: { workerPath: MOCK_AGENT_WORKER },
			beforeDaemon: (home, workspace) => {
				seedSessionRows(home, [
					{ agentId: "bot_agent", sessionId: "sess_bot", cwd: workspace.dir, name: "Bot Agent" },
				]);
				const db = openNodeDb(home.db);
				try {
					upsertAgentController(db, {
						sessionId: "sess_bot",
						agentId: "bot_agent",
						pairingGen: 1,
						controllerActor: "actor:bot:bot_1",
						botId: "bot_1",
						conversationId: "conv-1",
						controllerGeneration: 1,
						botEpoch: 1,
						trustClass: "owner_trusted",
						projectId: "proj-1",
						execFloor: "propose-only",
						allowedTools: ["read", "write", "bash"],
						allowedMemoryScopes: [],
					});
				} finally {
					db.close();
				}
			},
		});
		const client = env.connect("admin");
		// `abort` is allowed for a bot-controlled agent and hydrates its live worker.
		await client.request("agent.command", { agentId: "bot_agent", command: { type: "abort" } });

		for (const action of ["stop", "restart"] as const) {
			const error = await client.requestError("agent.process", {
				agentId: "bot_agent",
				processId: "p_mock",
				action,
			});
			expect(error.code).toBe("controller_active_takeover_required");
			expect(error.message).toContain(`Bot-controlled agent refuses process ${action}`);
		}
		const logs = await client.request<AgentProcessControlResult>("agent.process", {
			agentId: "bot_agent",
			processId: "p_mock",
			action: "logs",
		});
		expect(logs.ok).toBe(true);
		expect(isAgentProcessControlResult(logs)).toBe(true);
		expect(logs.logs).toBe("mock logs");
	});
});

describe("agent.resume live child-session guard", () => {
	it("refuses resuming a child session while it is actively running inside its live parent", async () => {
		const env = makeEnv({ server: null, agentOptions: { workerPath: MOCK_AGENT_WORKER } });
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Child Resume Parent",
		});
		await client.request("agent.attach", { agentId: agent.agentId });
		const childSessionId = "sess_child_running";
		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: `EMIT_ACTIVE_CHILD ${childSessionId} running` },
		});
		await until(
			() =>
				client.inbox.messages.some(
					(m) =>
						m.type === "agent.event" &&
						m.agentId === agent.agentId &&
						(m.event as AgentEventPayload).type === "orchestration_state",
				),
			10_000,
			"active child orchestration_state",
		);

		const refused = await client.requestError("agent.resume", { sessionId: childSessionId });
		expect(refused.code).toBe("busy");
		expect(refused.message).toBe("Cannot resume a subagent session while it is still running inside its parent agent.");

		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: `EMIT_ACTIVE_CHILD ${childSessionId} done` },
		});
		const resumed = await client.request<{ agent: AgentInfo }>("agent.resume", { sessionId: childSessionId });
		expect(resumed.agent.sessionId).toBe(childSessionId);
		expect(resumed.agent.agentId).not.toBe(agent.agentId);
	});

	it("blocks resuming a live Arena child session while running and allows it after completion/exit", async () => {
		const env = makeEnv({ server: null, agentOptions: { workerPath: MOCK_AGENT_WORKER } });
		const client = env.connect("admin");
		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Arena Resume Parent",
		});
		await client.request("agent.attach", { agentId: agent.agentId });
		const arenaSessionId = "sess_arena_child_live";
		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: `SET_LIVE_CHILDREN ${arenaSessionId} running` },
		});
		const refused = await client.requestError("agent.resume", { sessionId: arenaSessionId });
		expect(refused.code).toBe("busy");
		expect(refused.message).toBe("Cannot resume a subagent session while it is still running inside its parent agent.");

		await client.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: `SET_LIVE_CHILDREN ${arenaSessionId} done` },
		});
		const resumed = await client.request<{ agent: AgentInfo }>("agent.resume", { sessionId: arenaSessionId });
		expect(resumed.agent.sessionId).toBe(arenaSessionId);
	});
});
