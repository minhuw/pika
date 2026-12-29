/**
 * RFC-016 Phase C security regression tests:
 * Bot-controlled Cloud Agents MUST NEVER load opt-in modules (`herder`, `arena`, `council` or
 * `./orchestration/skills`), even when BOTH `config.json` `optionalModules` AND
 * `process.env.PIKA_OPTIONAL_MODULES` enable all three AND `cloudControl.allowedTools` names them.
 * Meanwhile, Human-owned Agents with `optionalModules: ["herder", "arena", "council"]` DO load them.
 */
import { fork } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSlashCommand } from "@pika/protocol/protocol";
import type { WorkerInitMessage, WorkerToParentMessage } from "../src/agent-host.ts";
import { ensureDirs } from "../src/paths.ts";
import { createDaemonTestEnv, REAL_AGENT_WORKER, tempHome, tempWorkspace } from "./support.ts";

const OPT_IN_TOOLS = ["herder", "foreman_arena", "foreman_verdict", "council"] as const;
const OPT_IN_COMMANDS = ["herder", "herder-improve", "herder-simplify", "council"] as const;

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()!();
	}
});

async function bootRealWorker(options: {
	cwd: string;
	agentDir: string;
	sessionDir: string;
	nodeHome: string;
	cloudControl?: WorkerInitMessage["cloudControl"];
	optionalModules?: string[];
	envOptionalModules?: string;
}): Promise<{ tools: string[]; availableCommands: AgentSlashCommand[] }> {
	const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: options.agentDir, PIKA_AGENT_SESSION: "1" };
	if (options.envOptionalModules !== undefined) {
		env.PIKA_OPTIONAL_MODULES = options.envOptionalModules;
	} else {
		delete env.PIKA_OPTIONAL_MODULES;
	}
	const child = fork(REAL_AGENT_WORKER, [], {
		cwd: options.cwd,
		stdio: ["ignore", "ignore", "pipe", "ipc"],
		execArgv: [],
		env,
	});
	const stderrChunks: string[] = [];
	child.stderr?.on("data", (chunk) => stderrChunks.push(String(chunk)));

	const closeChild = async () => {
		if (child.exitCode !== null) return;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					/* exited */
				}
				resolve();
			}, 3_000);
			timer.unref();
			child.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
			try {
				if (child.connected) child.send({ type: "shutdown" });
				else child.kill("SIGTERM");
			} catch {
				child.kill("SIGKILL");
			}
		});
	};
	cleanups.push(closeChild);

	const init: WorkerInitMessage = {
		type: "init",
		agentId: `ag-${Math.random().toString(36).slice(2, 8)}`,
		sessionId: `sess-${Math.random().toString(36).slice(2, 8)}`,
		rootSessionId: `sess-root-${Math.random().toString(36).slice(2, 8)}`,
		cwd: options.cwd,
		agentDir: options.agentDir,
		sessionDir: options.sessionDir,
		sessionKind: "agent",
		provider: "pika-host-faux",
		model: "test",
		...(options.cloudControl ? { cloudControl: options.cloudControl } : {}),
		hostConfig: {
			disabled: true,
			nodeHome: options.nodeHome,
			agentDir: options.agentDir,
			sessionKind: "agent",
			...(options.optionalModules ? { optionalModules: options.optionalModules } : {}),
		},
		injectFauxProvider: true,
		skipAgentModules: false,
	};

	const ready = await new Promise<Extract<WorkerToParentMessage, { type: "ready" }>>((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new Error(`agent-host startup timed out\n${stderrChunks.join("")}`));
		}, 20_000);
		timer.unref();
		child.on("message", (msg: WorkerToParentMessage) => {
			if (msg.type === "ready") {
				clearTimeout(timer);
				resolve(msg);
			} else if (msg.type === "init_error") {
				clearTimeout(timer);
				reject(new Error(`agent-host init_error: ${msg.message}\n${stderrChunks.join("")}`));
			} else if (msg.type === "agent.http") {
				child.send({ type: "agent.http_reply", callId: msg.callId, response: { ok: false, status: 503, error: "disabled" } });
			} else if (msg.type === "fff.call") {
				child.send({ type: "fff.reply", callId: msg.callId, ok: false, error: "disabled" });
			} else if (msg.type === "relay.http") {
				child.send({ type: "relay.http_reply", callId: msg.callId, response: { ok: false, status: 503, error: "disabled" } });
			} else if (msg.type === "ingest.status") {
				child.send({ type: "ingest.status_reply", callId: msg.callId, status: { enabled: false, state: "disabled", pendingBytes: 0, trackedStreams: 0 } });
			}
		});
		child.once("exit", (code, signal) => {
			clearTimeout(timer);
			reject(new Error(`agent-host exited before ready (code=${code}, signal=${signal})\n${stderrChunks.join("")}`));
		});
		child.send(init);
	});

	await closeChild();
	return {
		tools: ready.tools,
		availableCommands: ready.availableCommands ?? [],
	};
}

describe("RFC-016 Phase C — optionalModules host guard on Bot-controlled Agents", () => {
	it("blocks herder/arena/council in real agent-host for Bot-controlled agents even with both hostConfig.optionalModules and PIKA_OPTIONAL_MODULES, while loading them for Human agents", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(home.cleanup, ws.cleanup);
		ensureDirs(home);

		// 1. Bot-controlled via botId + controllerActor ("actor:bot:bot_1"), with ALL bypass vectors armed:
		//    config.optionalModules + PIKA_OPTIONAL_MODULES env + allowedTools explicitly naming opt-in tools.
		const botById = await bootRealWorker({
			cwd: ws.dir,
			agentDir: home.agentDir,
			sessionDir: home.agentSessions,
			nodeHome: home.home,
			optionalModules: ["herder", "arena", "council"],
			envOptionalModules: "herder,arena,council",
			cloudControl: {
				pairingId: "pair-1",
				pairingGen: 1,
				sessionId: "sess-bot-1",
				agentId: "ag-bot-1",
				controllerActor: "actor:bot:bot_1",
				botId: "bot_1",
				conversationId: "conv-1",
				controllerGeneration: 1,
				botEpoch: 1,
				trustClass: "owner_trusted",
				projectId: "proj-1",
				execFloor: "full",
				allowedTools: ["read", "bash", ...OPT_IN_TOOLS],
				allowedMemoryScopes: [],
			},
		});
		const botTools = new Set(botById.tools);
		const botCmds = new Set(botById.availableCommands.map((c) => c.name));
		for (const tool of OPT_IN_TOOLS) {
			expect(botTools.has(tool), `Bot-controlled worker must not load tool ${tool}`).toBe(false);
		}
		for (const cmd of OPT_IN_COMMANDS) {
			expect(botCmds.has(cmd), `Bot-controlled worker must not register /${cmd}`).toBe(false);
		}

		// 2. Bot-controlled via controllerActor prefix alone (botId omitted) is also blocked.
		const botByActor = await bootRealWorker({
			cwd: ws.dir,
			agentDir: home.agentDir,
			sessionDir: home.agentSessions,
			nodeHome: home.home,
			optionalModules: ["herder", "arena", "council"],
			envOptionalModules: "herder,arena,council",
			cloudControl: {
				pairingId: "pair-1",
				pairingGen: 1,
				sessionId: "sess-bot-2",
				agentId: "ag-bot-2",
				controllerActor: "actor:bot:bot_2",
				controllerGeneration: 1,
				trustClass: "owner_trusted",
				projectId: "proj-1",
				execFloor: "propose-only",
				allowedTools: ["read", ...OPT_IN_TOOLS],
				allowedMemoryScopes: [],
			},
		});
		const botActorTools = new Set(botByActor.tools);
		const botActorCmds = new Set(botByActor.availableCommands.map((c) => c.name));
		for (const tool of OPT_IN_TOOLS) {
			expect(botActorTools.has(tool), `actor:bot:* worker must not load tool ${tool}`).toBe(false);
		}
		for (const cmd of OPT_IN_COMMANDS) {
			expect(botActorCmds.has(cmd), `actor:bot:* worker must not register /${cmd}`).toBe(false);
		}

		// 3. Human-owned Agent with optionalModules: ["herder", "arena", "council"] DOES load all opt-in tools & commands.
		const human = await bootRealWorker({
			cwd: ws.dir,
			agentDir: home.agentDir,
			sessionDir: home.agentSessions,
			nodeHome: home.home,
			optionalModules: ["herder", "arena", "council"],
		});
		const humanTools = new Set(human.tools);
		const humanCmds = new Set(human.availableCommands.map((c) => c.name));
		for (const tool of OPT_IN_TOOLS) {
			expect(humanTools.has(tool), `Human agent with optionalModules must load tool ${tool}`).toBe(true);
		}
		expect(humanCmds.has("herder")).toBe(true);
		expect(humanCmds.has("council")).toBe(true);
	}, 45_000);

	it("strips cfg.optionalModules in AgentManager (#spawnWorkerFor) for Bot-controlled sessions while passing it for Human agents", async () => {
		const prevEnv = process.env.PIKA_OPTIONAL_MODULES;
		process.env.PIKA_OPTIONAL_MODULES = "herder,arena,council";
		cleanups.push(() => {
			if (prevEnv === undefined) delete process.env.PIKA_OPTIONAL_MODULES;
			else process.env.PIKA_OPTIONAL_MODULES = prevEnv;
		});

		const workerDir = tempWorkspace();
		cleanups.push(workerDir.cleanup);
		const capturedInits: Array<{ agentId: string; optionalModules: unknown }> = [];
		const probeLog = join(workerDir.dir, "inits.jsonl");
		const probeWorker = join(workerDir.dir, "probe-worker.mjs");
		writeFileSync(
			probeWorker,
			`
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const send = (m, cb) => typeof process.send === "function" && process.connected ? process.send(m, undefined, undefined, cb) : cb?.();
process.on("message", (msg) => {
	if (msg.type === "init") {
		appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ agentId: msg.agentId, optionalModules: msg.hostConfig?.optionalModules ?? null }) + "\\n");
		const sf = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sf, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		send({ type: "ready", sessionId: msg.sessionId, sessionFile: sf, leafId: null, provider: "pika-host-faux", model: "test", tools: [], chdirDisabled: true });
	} else if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" }, () => process.exit(0));
	}
});
`,
			"utf8",
		);

		const env = createDaemonTestEnv({
			config: { optionalModules: ["herder", "arena", "council"] },
			agentOptions: { workerPath: probeWorker },
		});
		cleanups.push(() => env.cleanup());

		const botSpawn = await env.daemon.agents.spawnCloudControlled({
			cwd: env.workspace.dir,
			provider: "pika-host-faux",
			model: "test",
			cloud: {
				pairingId: "pair-1",
				pairingGen: 1,
				sessionId: "sess-cloud-bot",
				agentId: "ag-cloud-bot",
				controllerActor: "actor:bot:bot_9",
				botId: "bot_9",
				conversationId: "conv-9",
				controllerGeneration: 1,
				botEpoch: 1,
				trustClass: "owner_trusted",
				projectId: "proj-1",
				execFloor: "propose-only",
				allowedTools: ["read", ...OPT_IN_TOOLS],
				allowedMemoryScopes: [],
			},
		});

		const client = env.connect("admin");
		const humanSpawn = await client.request<{ agent: { agentId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
		});

		const { readFileSync } = await import("node:fs");
		for (const line of readFileSync(probeLog, "utf8").trim().split("\n")) {
			capturedInits.push(JSON.parse(line) as { agentId: string; optionalModules: unknown });
		}
		const botInit = capturedInits.find((e) => e.agentId === botSpawn.agent.agentId);
		const humanInit = capturedInits.find((e) => e.agentId === humanSpawn.agent.agentId);
		expect(botInit?.optionalModules).toBeNull();
		expect(humanInit?.optionalModules).toEqual(["herder", "arena", "council"]);
	});
});
