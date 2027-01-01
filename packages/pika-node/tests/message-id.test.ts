/**
 * "Same id twice, one effect" tests for `pika-node`:
 * - `welcome.capabilities` advertises `"message-id"`
 * - `prompt`, `steer`, `follow_up` with optional ASCII `messageId`
 * - `agent.spawn` with `initialPrompt.messageId` (with/without `agentId`, deferred hydration)
 * - Concurrent duplicate while first request is in flight (reserves on arrival before waking worker)
 * - Persistence across daemon restart + 64-entry FIFO cap per agent + cleanup on `agent.delete`
 * - Legacy client omitting `messageId` unchanged
 * - Local-agent comment batch delivery through Relay (`RelayV2Client` + `RelayDedupeLog`)
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	MESSAGE_ID_CAPABILITY,
	type AgentCommandResponse,
	type AgentInfo,
	type AgentSpawnResult,
} from "@pika/protocol/protocol";
import { MAX_REMEMBERED_MESSAGE_IDS } from "../src/agent.ts";
import { openNodeDb } from "../src/node-db.ts";
import { RelayV2Client } from "../src/relay.ts";
import { createDaemonTestEnv, ROOT, tempHome, until, type DaemonTestEnv } from "./support.ts";

const COUNTING_WORKER = join(ROOT, "tests", "fixtures", "counting-agent-host.mjs");

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

function createEnv(options: Parameters<typeof createDaemonTestEnv>[0] = {}): DaemonTestEnv {
	const env = createDaemonTestEnv({
		...options,
		agentOptions: {
			workerPath: COUNTING_WORKER,
			memoryProvider: () => ({ free: 8 * 1024 ** 3, total: 16 * 1024 ** 3 }),
			...options.agentOptions,
		},
	});
	cleanups.push(() => env.cleanup());
	return env;
}

interface RecordedCall {
	seq: number;
	kind: string;
	message: string;
	messageId: string | null;
}

function readCalls(env: DaemonTestEnv): RecordedCall[] {
	const file = join(env.home.agentSessions, "calls.jsonl");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as RecordedCall);
}

describe("pika-node idempotent messageId", () => {
	it("advertises message-id in welcome.capabilities", () => {
		const env = createEnv();
		expect(env.daemon.welcome().capabilities).toContain(MESSAGE_ID_CAPABILITY);
	});

	it("executes prompt, steer, and follow_up at most once for the same messageId", async () => {
		const env = createEnv();
		const c = env.connect("admin");
		const { agent } = await c.request<AgentSpawnResult>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "worker",
		});

		for (const type of ["prompt", "steer", "follow_up"] as const) {
			const messageId = `msg-${type}-1`;
			const first = await c.request<{ response: AgentCommandResponse; agent?: AgentInfo }>("agent.command", {
				agentId: agent.agentId,
				command: { type, message: `hello ${type}`, messageId },
			});
			const second = await c.request<{ response: AgentCommandResponse; agent?: AgentInfo }>("agent.command", {
				agentId: agent.agentId,
				command: { type, message: `hello ${type}`, messageId },
			});
			expect(second.response).toEqual(first.response);
		}

		const calls = readCalls(env);
		expect(calls.map((x) => [x.kind, x.messageId])).toEqual([
			["prompt", "msg-prompt-1"],
			["steer", "msg-steer-1"],
			["follow_up", "msg-follow_up-1"],
		]);
	});

	it("deduplicates concurrent in-flight command with the same messageId before waking worker twice", async () => {
		const env = createEnv();
		const c = env.connect("admin");
		const { agent } = await c.request<AgentSpawnResult>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
		});

		const [first, second, third] = await Promise.all([
			c.request<{ response: AgentCommandResponse }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: "DELAY:150 slow prompt", messageId: "inflight-1" },
			}),
			c.request<{ response: AgentCommandResponse }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: "DELAY:150 slow prompt", messageId: "inflight-1" },
			}),
			c.request<{ response: AgentCommandResponse }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "follow_up", message: "DELAY:150 slow prompt", messageId: "inflight-1" },
			}),
		]);

		expect(second.response).toEqual(first.response);
		expect(third.response).toEqual(first.response);
		expect(readCalls(env)).toHaveLength(1);
	});

	it("deduplicates agent.spawn with initialPrompt.messageId (concurrent, repeat, cross-command, and deferred)", async () => {
		const env = createEnv();
		const c = env.connect("admin");

		// 1. Concurrent duplicate agent.spawn with explicit agentId + initialPrompt.messageId
		const [sp1, sp2] = await Promise.all([
			c.request<AgentSpawnResult>("agent.spawn", {
				agentId: "agent_spawn_1",
				profile: { kind: "coding", cwd: env.workspace.dir },
				autoAttach: true,
				clientNonce: "nonce-1",
				initialPrompt: { message: "DELAY:150 hello start", messageId: "start-id-1" },
			}),
			c.request<AgentSpawnResult>("agent.spawn", {
				agentId: "agent_spawn_1",
				profile: { kind: "coding", cwd: env.workspace.dir },
				autoAttach: true,
				clientNonce: "nonce-1",
				initialPrompt: { message: "DELAY:150 hello start", messageId: "start-id-1" },
			}),
		]);
		expect(sp1.agent.agentId).toBe("agent_spawn_1");
		expect(sp2.agent.agentId).toBe("agent_spawn_1");
		expect(sp1.promptAccepted).toBe(true);
		expect(sp2.promptAccepted).toBe(true);

		// 2. Subsequent duplicate agent.spawn returns promptAccepted without conflict
		const sp3 = await c.request<AgentSpawnResult>("agent.spawn", {
			agentId: "agent_spawn_1",
			profile: { kind: "coding", cwd: env.workspace.dir },
			initialPrompt: { message: "DELAY:150 hello start", messageId: "start-id-1" },
		});
		expect(sp3.agent.agentId).toBe("agent_spawn_1");
		expect(sp3.promptAccepted).toBe(true);

		// 3. Subsequent agent.command with the same initialPrompt.messageId acts once (same 64-id list)
		const cmdDup = await c.request<{ response: AgentCommandResponse }>("agent.command", {
			agentId: "agent_spawn_1",
			command: { type: "prompt", message: "DELAY:150 hello start", messageId: "start-id-1" },
		});
		expect(cmdDup.response.command).toBe("prompt");

		// 4. Duplicate agent.spawn with DIFFERENT messageId on the same agentId still returns conflict
		const conflict = await c.requestError("agent.spawn", {
			agentId: "agent_spawn_1",
			profile: { kind: "coding", cwd: env.workspace.dir },
			initialPrompt: { message: "different", messageId: "other-id" },
		});
		expect(conflict.code).toBe("conflict");

		// 5. Duplicate agent.spawn WITHOUT agentId matches by initialPrompt.messageId
		const noId1 = await c.request<AgentSpawnResult>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			initialPrompt: { message: "start without agentId", messageId: "start-no-agent-id" },
		});
		const noId2 = await c.request<AgentSpawnResult>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			initialPrompt: { message: "start without agentId", messageId: "start-no-agent-id" },
		});
		expect(noId2.agent.agentId).toBe(noId1.agent.agentId);
		expect(noId2.promptAccepted).toBe(true);

		// 6. Deferred hydration spawn with initialPrompt.messageId persists immediately
		const def1 = await c.request<AgentSpawnResult>("agent.spawn", {
			agentId: "agent_deferred_1",
			profile: { kind: "coding", cwd: env.workspace.dir },
			deferHydration: true,
			initialPrompt: { message: "deferred hello", messageId: "start-deferred-1" },
		});
		const def2 = await c.request<AgentSpawnResult>("agent.spawn", {
			agentId: "agent_deferred_1",
			profile: { kind: "coding", cwd: env.workspace.dir },
			deferHydration: true,
			initialPrompt: { message: "deferred hello", messageId: "start-deferred-1" },
		});
		expect(def2.agent.agentId).toBe(def1.agent.agentId);
		expect(def2.promptAccepted).toBe(true);

		// Wait for deferred worker to flush its single initialPrompt call
		await until(() => readCalls(env).some((x) => x.messageId === "start-deferred-1"), 5_000, "deferred initialPrompt flushed");
		const calls = readCalls(env);
		expect(calls.filter((x) => x.messageId === "start-id-1")).toHaveLength(1);
		expect(calls.filter((x) => x.messageId === "start-no-agent-id")).toHaveLength(1);
		expect(calls.filter((x) => x.messageId === "start-deferred-1")).toHaveLength(1);
	});

	it("releases reservation on failure so retrying with the same messageId can succeed", async () => {
		const env = createEnv();
		const c = env.connect("admin");

		// Failed spawn releases reservation
		const spawnErr = await c.requestError("agent.spawn", {
			agentId: "retry_agent",
			profile: { kind: "coding", cwd: env.workspace.dir },
			initialPrompt: { message: "INIT_FAIL", messageId: "retry-spawn-id" },
		});
		expect(spawnErr.code).toBe("io");

		const spawned = await c.request<AgentSpawnResult>("agent.spawn", {
			agentId: "retry_agent",
			profile: { kind: "coding", cwd: env.workspace.dir },
			initialPrompt: { message: "now succeeds", messageId: "retry-spawn-id" },
		});
		expect(spawned.agent.agentId).toBe("retry_agent");
		expect(spawned.promptAccepted).toBe(true);

		// Failed command releases reservation
		const cmdErr = await c.requestError("agent.command", {
			agentId: "retry_agent",
			command: { type: "prompt", message: "FAIL_CMD", messageId: "retry-cmd-id" },
		});
		expect(cmdErr.code).toBe("io");

		const ok = await c.request<{ response: AgentCommandResponse }>("agent.command", {
			agentId: "retry_agent",
			command: { type: "prompt", message: "good prompt", messageId: "retry-cmd-id" },
		});
		expect(ok.response.command).toBe("prompt");
		expect(readCalls(env).filter((x) => x.messageId === "retry-cmd-id")).toHaveLength(1);
	});

	it("persists the last 64 messageIds per agent across daemon restart and deletes them with the agent", async () => {
		const env = createEnv();
		const c1 = env.connect("admin");
		const { agent } = await c1.request<AgentSpawnResult>("agent.spawn", {
			agentId: "ring_agent",
			profile: { kind: "coding", cwd: env.workspace.dir },
		});

		const firstAnswers = new Map<string, AgentCommandResponse>();
		for (let i = 1; i <= MAX_REMEMBERED_MESSAGE_IDS + 1; i += 1) {
			const messageId = `ring-${i}`;
			const res = await c1.request<{ response: AgentCommandResponse }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: `msg ${i}`, messageId },
			});
			firstAnswers.set(messageId, res.response);
		}
		expect(readCalls(env)).toHaveLength(MAX_REMEMBERED_MESSAGE_IDS + 1);

		// Restart daemon: agent is now hibernated on disk
		await env.daemon.shutdown();
		env.restart();
		const c2 = env.connect("admin");

		// IDs #2..#65 are remembered and return exact saved answers WITHOUT waking a worker!
		for (const id of ["ring-2", `ring-${MAX_REMEMBERED_MESSAGE_IDS + 1}`]) {
			const replay = await c2.request<{ response: AgentCommandResponse }>("agent.command", {
				agentId: agent.agentId,
				command: { type: "prompt", message: "replayed", messageId: id },
			});
			expect(replay.response).toEqual(firstAnswers.get(id));
		}
		expect(env.daemon.agents.liveCount).toBe(0);
		expect(readCalls(env)).toHaveLength(MAX_REMEMBERED_MESSAGE_IDS + 1);

		// ID #1 was evicted past the 64-entry cap, so sending ring-1 now executes cleanly
		const evicted = await c2.request<{ response: AgentCommandResponse }>("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "after eviction", messageId: "ring-1" },
		});
		expect(evicted.response.command).toBe("prompt");
		expect(readCalls(env)).toHaveLength(MAX_REMEMBERED_MESSAGE_IDS + 2);

		// Deleting the agent removes its catalog row (and remembered messageIds) from node.sqlite
		await c2.request("agent.delete", { sessionId: agent.sessionId });
		const db = openNodeDb(env.home.db);
		try {
			const row = db.prepare("SELECT message_ids_json FROM sessions WHERE agent_id = ?").get(agent.agentId);
			expect(row).toBeUndefined();
		} finally {
			db.close();
		}
	});

	it("preserves legacy behavior when messageId is omitted", async () => {
		const env = createEnv();
		const c = env.connect("admin");
		const { agent } = await c.request<AgentSpawnResult>("agent.spawn", {
			agentId: "legacy_agent",
			profile: { kind: "coding", cwd: env.workspace.dir },
		});

		// Duplicate agentId spawn without messageId still fails with conflict
		const conflict = await c.requestError("agent.spawn", {
			agentId: "legacy_agent",
			profile: { kind: "coding", cwd: env.workspace.dir },
		});
		expect(conflict.code).toBe("conflict");

		// Identical prompts without messageId still execute twice
		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "repeat me" },
		});
		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "repeat me" },
		});
		expect(readCalls(env)).toHaveLength(2);
	});

	it("deduplicates local-agent comment batches delivered through Relay across restarts", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		const delivered: string[] = [];
		const acked: string[] = [];

		const makeRelay = () => {
			const relay = new RelayV2Client({
				paths: home,
				getServer: () => undefined,
				getCatalog: () => [],
				deliverMessage: async (msg) => {
					delivered.push(`${msg.toSessionId}:${msg.messageId}`);
				},
				sendRaw: (frame) => {
					if (frame.type === "ack") acked.push(`${String(frame.sessionId)}:${String(frame.messageId)}`);
					return true;
				},
			});
			const bridge = relay.createWorkerBridge();
			relay.onTransportOpen();
			bridge.onConnect("a1", "sess-local-1", "h-1", {}, () => {}, () => {});
			return { relay, bridge };
		};

		const r1 = makeRelay();
		const batchFrame = {
			type: "message",
			toSessionId: "sess-local-1",
			id: "bat_01JQCOMMENTBATCH",
			messageId: "bat_01JQCOMMENTBATCH",
			from: { kind: "web" },
			text: '{"event":"document.comments","batchId":"bat_01JQCOMMENTBATCH"}',
		};
		await r1.relay.handleIncomingFrame(batchFrame);
		await r1.relay.handleIncomingFrame(batchFrame);
		expect(acked).toEqual([]);
		r1.bridge.onSend("h-1", { type: "ack", id: "bat_01JQCOMMENTBATCH" });
		await r1.relay.handleIncomingFrame(batchFrame);
		r1.relay.stop();

		// Restart Relay controller against the same node.sqlite and redeliver the same batch ID
		const r2 = makeRelay();
		await r2.relay.handleIncomingFrame(batchFrame);
		r2.relay.stop();

		expect(delivered).toEqual(["sess-local-1:bat_01JQCOMMENTBATCH"]);
		expect(acked).toEqual([
			"sess-local-1:bat_01JQCOMMENTBATCH",
			"sess-local-1:bat_01JQCOMMENTBATCH",
			"sess-local-1:bat_01JQCOMMENTBATCH",
		]);
	});
});
