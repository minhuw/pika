/**
 * Daemon-level `/api/node/relay/*` control: `AgentManager` names the calling session in the
 * daemon-injected `X-Pika-Session-Id` header, refuses Bot-controlled sessions in
 * `RelayV2Client.onHttp` before any fetch, and works at once after an owner takeover.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "@pika/protocol/protocol";
import { RelayV2Client } from "../src/relay.ts";
import { createDaemonTestEnv, REAL_AGENT_WORKER, tempHome, until, type DaemonTestEnv } from "./support.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

function createEnv(): DaemonTestEnv {
	const env = createDaemonTestEnv({
		agentOptions: { workerPath: join(import.meta.dirname, "fixtures", "relay-agent-worker.mjs") },
	});
	cleanups.push(() => env.cleanup());
	return env;
}

describe("daemon relay HTTP control", () => {
	it("names the session in the header, refuses Bot-controlled sessions before fetch, and allows takeover at once", async () => {
		const env = createEnv();
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		const fetched: Array<{ url: string; headers: Record<string, string> }> = [];
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => ({ url: "https://pika.example", credential: `pkn_${"a".repeat(43)}` }),
			getCatalog: () => [],
			deliverMessage: async () => {},
			fetchFn: (async (input, init) => {
				const headers: Record<string, string> = {};
				new Headers(init?.headers).forEach((value, key) => {
					headers[key] = value;
				});
				fetched.push({ url: String(input), headers });
				return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "content-type": "application/json" } });
			}) as typeof fetch,
		});
		cleanups.push(() => relay.stop());
		env.daemon.agents.setRelayBridge(relay.createWorkerBridge());
		const c = env.connect("admin");

		const triggerPath = join(env.workspace.dir, "relay-trigger");
		const resultPath = join(env.workspace.dir, "relay-result.json");
		process.env.PIKA_E2E_RELAY_TRIGGER = triggerPath;
		process.env.PIKA_E2E_RELAY_RESULT = resultPath;
		process.env.PIKA_E2E_RELAY_SCRIPT = "rooms";
		let agent: AgentInfo;
		try {
			agent = (
				await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name: "relay" })
			).agent;
		} finally {
			delete process.env.PIKA_E2E_RELAY_TRIGGER;
			delete process.env.PIKA_E2E_RELAY_RESULT;
			delete process.env.PIKA_E2E_RELAY_SCRIPT;
		}
		const runRooms = async (trigger: string): Promise<{ items?: unknown[]; error?: string }> => {
			rmSync(resultPath, { force: true });
			writeFileSync(triggerPath, trigger);
			await until(() => existsSync(resultPath), 10_000, `relay script ${trigger}`);
			return (JSON.parse(readFileSync(resultPath, "utf8")) as { rooms: { items?: unknown[]; error?: string } }).rooms;
		};

		const first = await runRooms("1");
		expect(first.error).toBeUndefined();
		expect(fetched).toHaveLength(1);
		expect(fetched[0]!.headers["x-pika-session-id"]).toBe(agent.sessionId);
		expect(fetched[0]!.headers).not.toHaveProperty("x-pika-controller-gen");

		env.daemon.agents.setCloudBinding(agent.agentId, {
			pairingId: "default:1",
			tenantId: "default",
			pairingGen: 1,
			sessionId: agent.sessionId,
			agentId: agent.agentId,
			controllerActor: "actor:bot:bot_1",
			botId: "bot_1",
			conversationId: "conv_1",
			controllerGeneration: 1,
			botEpoch: 1,
			issuingAdmissionId: "adm_1",
			trustClass: "owner_trusted",
			projectId: null,
			execFloor: "propose-only",
			allowedTools: ["relay_room"],
			allowedMemoryScopes: [],
		});
		const refused = await runRooms("2");
		expect(String(refused.error)).toContain("controlled by a Bot");
		expect(fetched).toHaveLength(1);

		env.daemon.agents.setCloudBinding(agent.agentId, undefined);
		const afterTakeover = await runRooms("3");
		expect(afterTakeover.error).toBeUndefined();
		expect(fetched).toHaveLength(2);
	});

	it("refuses forged relay.send control frames from a worker and forwards allowed frames bound to its session", async () => {
		const env = createEnv();
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		const sent: Record<string, unknown>[] = [];
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => ({ url: "https://pika.example", credential: `pkn_${"a".repeat(43)}` }),
			getCatalog: () => [],
			deliverMessage: async () => {},
			sendRaw: (frame) => {
				sent.push(frame);
				return true;
			},
		});
		cleanups.push(() => relay.stop());
		env.daemon.agents.setRelayBridge(relay.createWorkerBridge());
		const c = env.connect("admin");
		const triggerPath = join(env.workspace.dir, "forged-trigger");
		const resultPath = join(env.workspace.dir, "forged-result.json");
		process.env.PIKA_E2E_RELAY_TRIGGER = triggerPath;
		process.env.PIKA_E2E_RELAY_RESULT = resultPath;
		process.env.PIKA_E2E_RELAY_SCRIPT = "forged";
		let agent: AgentInfo;
		try {
			agent = (
				await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name: "forged" })
			).agent;
		} finally {
			delete process.env.PIKA_E2E_RELAY_TRIGGER;
			delete process.env.PIKA_E2E_RELAY_RESULT;
			delete process.env.PIKA_E2E_RELAY_SCRIPT;
		}
		writeFileSync(triggerPath, "1");
		await until(() => existsSync(resultPath), 10_000, "forged relay script");
		await until(() => sent.some((frame) => frame.type === "state"), 5_000, "allowed state frame forwarded");
		expect(sent.some((frame) => frame.type === "handoff")).toBe(false);
		const state = sent.find((frame) => frame.type === "state");
		expect(state).toEqual({ type: "state", state: "busy", fromSessionId: agent.sessionId });
	});

	it("gives no ack for a message to an Agent whose relay is off", async () => {
		const env = createDaemonTestEnv({
			server: null,
			config: { sandbox: { enabled: false } },
			agentOptions: { workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: false },
		});
		cleanups.push(() => env.cleanup());
		const previous = process.env.PI_RELAY_DISABLED;
		process.env.PI_RELAY_DISABLED = "1";
		try {
			const sent: Record<string, unknown>[] = [];
			const relay = new RelayV2Client({
				paths: env.home,
				getServer: () => undefined,
				getCatalog: () => env.daemon.agents.catalogRecords(),
				deliverMessage: async (message) => {
					const woke = await env.daemon.agents.wakeSession(message.toSessionId);
					if (!woke) throw new Error(`target session ${message.toSessionId} not found on node`);
				},
				sendRaw: (frame) => {
					sent.push(frame);
					return true;
				},
			});
			cleanups.push(() => relay.stop());
			env.daemon.agents.setRelayBridge(relay.createWorkerBridge());
			const c = env.connect("admin");
			const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
				profile: { kind: "coding", cwd: env.workspace.dir },
				name: "Relay Off",
				provider: "pika-host-faux",
				model: "test",
			});
			// Prove the real worker is up and answering prompts before asserting that relay stays off.
			await c.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "hello" } });
			await until(
				async () => {
					const { agents } = await c.request<{ agents: AgentInfo[] }>("agent.list", { includeArchived: true });
					return agents.find((candidate) => candidate.agentId === agent.agentId)?.completedTurn === 1;
				},
				20_000,
				"real worker answered prompt",
			);
			await relay.handleIncomingFrame({
				type: "message",
				toSessionId: agent.sessionId,
				messageId: "m-off",
				text: "hello",
			});
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(sent.filter((frame) => frame.type === "ack")).toEqual([]);
		} finally {
			if (previous === undefined) delete process.env.PI_RELAY_DISABLED;
			else process.env.PI_RELAY_DISABLED = previous;
		}
	}, 60_000);
});
