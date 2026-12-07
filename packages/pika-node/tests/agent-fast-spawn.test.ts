/**
 * Phase 4 Wave 4A tests:
 * - 1-RTT `agent.fast_spawn` (`autoAttach + initialPrompt + deferHydration + clientNonce + selfdrive`)
 *   for both `agent.spawn` and `conversation.spawn` (and N-1 blocking spawn compatibility)
 * - Queued deferred spawn (`runState: "queued"`) + async failure events (`extension_error` + `host_exit(lostRun: true)` + `runState: "interrupted"`)
 * - Non-blocking `conversation.updateTools` + `toolsUpdatePromise` ordering (non-recycle `memory` toggle & recycle `web` toggle)
 *   and non-blocking `agent.archive` eviction + `resume` serialization
 * - `agent.atomic_config` (`set_model.thinking` + `serviceTier`) on both live workers and hibernated fast-path
 * - Persisted `pika.approval_resolution` JSONL custom entry across reload/attach & hibernation + `availableCommands` on `agent.status`
 * - `COMPATIBILITY.md` §1.4 `agents.json` / `conversations.json` load -> modify -> save rollback write-back safety
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	CAPABILITIES,
	parseNodeMessage,
	PROTOCOL_VERSION,
	type AgentAttachEntry,
	type AgentInfo,
	type AgentSlashCommand,
	type ConversationTools,
	type NodeMessage,
	type Results,
} from "@pika/protocol/protocol";
import {
	APPROVAL_RESOLUTION_CUSTOM_TYPE,
	buildApprovalResolutionEntryData,
} from "../src/agent-host.ts";
import { Daemon, type Peer } from "../src/daemon.ts";
import { ensureDirs } from "../src/paths.ts";
import { saveConfig } from "../src/store.ts";
import { Inbox, innerClient, ROOT, tempHome, tempWorkspace, until, type InnerClient } from "./support.ts";

const REAL_WORKER = join(ROOT, "src", "agent-host.ts");
const MOCK_WORKER = join(ROOT, "tests", "fixtures", "mock-agent-host.mjs");

interface TestEnv {
	home: ReturnType<typeof tempHome>;
	workspace: ReturnType<typeof tempWorkspace>;
	daemon: Daemon;
	connect(role?: "admin" | "member", name?: string): InnerClient;
	cleanup(): Promise<void>;
}

const activeEnvs: TestEnv[] = [];

afterEach(async () => {
	while (activeEnvs.length > 0) {
		await activeEnvs.pop()!.cleanup();
	}
});

function createEnv(
	options: {
		maxHostWorkers?: number;
		idleHibernateMs?: number;
		memoryProvider?: () => { free: number; total: number };
		workerPath?: string;
		injectFauxProvider?: boolean;
		skipAgentModules?: boolean;
	} = {},
): TestEnv {
	const home = tempHome();
	const workspace = tempWorkspace();
	ensureDirs(home);
	saveConfig(home, {
		version: 1,
		roots: [workspace.dir],
		server: { url: "https://pika.example", credential: `pkn_${"a".repeat(43)}` },
	});

	const daemon = new Daemon({
		paths: home,
		account: { home: workspace.dir, user: "tester", shell: "/bin/sh" },
		agentOptions: {
			workerPath: options.workerPath ?? MOCK_WORKER,
			...(options.maxHostWorkers !== undefined ? { maxHostWorkers: options.maxHostWorkers } : {}),
			...(options.idleHibernateMs !== undefined ? { idleHibernateMs: options.idleHibernateMs } : {}),
			...(options.memoryProvider ? { memoryProvider: options.memoryProvider } : {}),
			...(options.injectFauxProvider !== undefined ? { injectFauxProvider: options.injectFauxProvider } : {}),
			...(options.skipAgentModules !== undefined ? { skipAgentModules: options.skipAgentModules } : {}),
		},
	});

	let peerSeq = 0;
	const connect = (role: "admin" | "member" = "admin", name = `peer-${++peerSeq}`): InnerClient => {
		const inbox = new Inbox();
		let closed = false;
		const peer: Peer = {
			name,
			channelId: `ch-${peerSeq}`,
			clientFingerprint: `${peerSeq}`.padStart(64, "b"),
			role,
			get closed() {
				return closed;
			},
			send(message: NodeMessage) {
				if (closed) return;
				const parsed = parseNodeMessage(message);
				if (!parsed.ok) {
					throw new Error(`daemon emitted invalid ${message.type}: ${JSON.stringify(message).slice(0, 400)}`);
				}
				inbox.push(message as NodeMessage & Record<string, unknown>);
			},
			buffered: () => 0,
		};
		daemon.addPeer(peer);
		return innerClient(
			inbox,
			(msg) => daemon.handle(peer, msg),
			() => {
				if (closed) return;
				closed = true;
				daemon.removePeer(peer);
			},
		);
	};

	const env: TestEnv = {
		home,
		workspace,
		daemon,
		connect,
		async cleanup() {
			await daemon.shutdown();
			home.cleanup();
			workspace.cleanup();
		},
	};
	activeEnvs.push(env);
	return env;
}

function writeTempWorker(dir: string, filename: string, body: string): string {
	const file = join(dir, filename);
	writeFileSync(file, body, "utf8");
	return file;
}

describe("Phase 4 agent.fast_spawn, atomic_config, non-blocking maintenance, and approval persistence", () => {
	it("advertises Phase 4 capabilities under PROTOCOL_VERSION = 1 and collapses agent.spawn & conversation.spawn into 1 RTT", async () => {
		const env = createEnv({
			workerPath: REAL_WORKER,
			injectFauxProvider: true,
			skipAgentModules: true,
		});
		const c1 = env.connect("admin", "creator");
		const c2 = env.connect("admin", "observer");

		const welcome = c1.inbox.messages.find((m) => m.type === "welcome") as
			| { protocolVersion?: number; capabilities?: string[] }
			| undefined;
		expect(welcome?.protocolVersion).toBe(PROTOCOL_VERSION);
		expect(PROTOCOL_VERSION).toBe(1);
		expect(welcome?.capabilities).toEqual([...CAPABILITIES]);
		expect(welcome?.capabilities).toContain("agent.fast_spawn");
		expect(welcome?.capabilities).toContain("agent.prewarm");
		expect(welcome?.capabilities).toContain("agent.atomic_config");

		// 1. Coding agent fast-spawn (autoAttach + initialPrompt + deferHydration + clientNonce)
		const t0 = performance.now();
		const spawnRes = await c1.request<Results["agent.spawn"]>("agent.spawn", {
			cwd: env.workspace.dir,
			name: "Fast Coding Thread",
			provider: "pika-host-faux",
			model: "test",
			clientNonce: "nonce-fast-code-1",
			autoAttach: true,
			initialPrompt: { message: "hello fast spawn" },
			deferHydration: true,
		});
		const spawnElapsedMs = performance.now() - t0;
		// Immediate deferred reply without waiting for cold worker boot
		expect(spawnElapsedMs).toBeLessThan(350);
		expect(spawnRes.clientNonce).toBe("nonce-fast-code-1");
		expect(spawnRes.attached).toBe(true);
		expect(spawnRes.promptAccepted).toBe(true);
		expect(spawnRes.agent.kind).toBe("agent");

		// Observer peer receives `agent.created` with `clientNonce`; creator does NOT get redundant self-echo.
		const observerCreated = await c2.inbox.waitFor(
			(m) => m.type === "agent.created" && (m.agent as AgentInfo).agentId === spawnRes.agent.agentId,
			5_000,
			"observer agent.created",
		);
		expect(observerCreated.clientNonce).toBe("nonce-fast-code-1");

		// Creator is already attached -> receives `agent.status` with `availableCommands` on ready AND live turn events!
		const statusWithCommands = await c1.inbox.waitFor(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === spawnRes.agent.agentId &&
				Array.isArray(m.availableCommands) &&
				(m.availableCommands as AgentSlashCommand[]).length > 0,
			15_000,
			"availableCommands on ready agent.status",
		);
		expect((statusWithCommands.availableCommands as AgentSlashCommand[]).some((cmd) => cmd.name === "compact")).toBe(true);

		await c1.inbox.waitFor(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === spawnRes.agent.agentId &&
				(m.event as Record<string, unknown>).type === "agent_end",
			15_000,
			"initial prompt agent_end",
		);

		// Verify creator never got a redundant `agent.created` self-echo when clientNonce was supplied.
		const creatorSelfEcho = c1.inbox.messages.filter(
			(m) => m.type === "agent.created" && (m.agent as AgentInfo).agentId === spawnRes.agent.agentId,
		);
		expect(creatorSelfEcho).toHaveLength(0);

		// Verify persisted JSONL contains both initial user prompt and assistant reply.
		const attached = await c1.request<{ entries: AgentAttachEntry[] }>("agent.attach", {
			agentId: spawnRes.agent.agentId,
		});
		const messages = attached.entries
			.filter((e): e is Record<string, unknown> & { id: string; type: string } => !("oversized" in e) && e.type === "message")
			.map((e) => e.message as { role?: string; content?: unknown });
		expect(messages.some((m) => m.role === "user")).toBe(true);
		expect(messages.some((m) => m.role === "assistant")).toBe(true);

		// 2. Conversation fast-spawn (1 RTT)
		const convRes = await c1.request<Results["conversation.spawn"]>("conversation.spawn", {
			name: "Fast Conv",
			provider: "pika-host-faux",
			model: "test",
			clientNonce: "nonce-fast-conv-1",
			autoAttach: true,
			initialPrompt: { message: "hello fast conversation" },
			deferHydration: true,
		});
		expect(convRes.clientNonce).toBe("nonce-fast-conv-1");
		expect(convRes.attached).toBe(true);
		expect(convRes.promptAccepted).toBe(true);
		expect(convRes.agent.kind).toBe("conversation");

		const convObserverCreated = await c2.inbox.waitFor(
			(m) => m.type === "agent.created" && (m.agent as AgentInfo).agentId === convRes.agent.agentId,
			5_000,
			"observer conversation agent.created",
		);
		expect(convObserverCreated.clientNonce).toBe("nonce-fast-conv-1");

		await c1.inbox.waitFor(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === convRes.agent.agentId &&
				(m.event as Record<string, unknown>).type === "agent_end",
			15_000,
			"conversation initial prompt agent_end",
		);

		// 3. Legacy N-1 spawn omitting deferHydration & clientNonce still blocks until ready and emits self-echo `agent.created`.
		const legacyRes = await c1.request<Results["agent.spawn"]>("agent.spawn", {
			cwd: env.workspace.dir,
			name: "Legacy Blocking",
			provider: "pika-host-faux",
			model: "test",
		});
		expect(legacyRes.agent.pid).toBeTypeOf("number");
		expect(legacyRes.clientNonce).toBeUndefined();
		expect(legacyRes.attached).toBeUndefined();
		expect(legacyRes.promptAccepted).toBeUndefined();
		await c1.inbox.waitFor(
			(m) => m.type === "agent.created" && (m.agent as AgentInfo).agentId === legacyRes.agent.agentId,
			5_000,
			"legacy self-echo agent.created",
		);
	}, 30_000);

	it("delivers initialSelfdrive + initialPrompt in 1 RTT on real agent-host with full runtime modules", async () => {
		const env = createEnv({
			workerPath: REAL_WORKER,
			injectFauxProvider: true,
			skipAgentModules: false,
		});
		const c = env.connect("admin");

		const res = await c.request<Results["agent.spawn"]>("agent.spawn", {
			cwd: env.workspace.dir,
			name: "Fast Selfdrive",
			provider: "pika-host-faux",
			model: "test",
			clientNonce: "nonce-sd-1",
			autoAttach: true,
			selfdrive: true,
			initialPrompt: { message: "check status" },
			deferHydration: true,
		});
		expect(res.attached).toBe(true);
		expect(res.promptAccepted).toBe(true);

		// `/selfdrive` inside the worker opens its confirm dialog directly on the already-attached peer.
		const confirmStatus = await c.inbox.waitFor(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === res.agent.agentId &&
				(m.agent as AgentInfo).pendingRequests.some((r) => r.method === "confirm"),
			15_000,
			"selfdrive confirm request",
		);
		const confirmReq = (confirmStatus.agent as AgentInfo).pendingRequests.find((r) => r.method === "confirm")!;
		expect(confirmReq).toBeDefined();

		await c.request("agent.respond", {
			agentId: res.agent.agentId,
			requestId: confirmReq.id,
			response: { confirmed: false },
		});
		await c.inbox.waitFor(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === res.agent.agentId &&
				(m.event as Record<string, unknown>).type === "agent_end",
			15_000,
			"initial prompt completed",
		);
	}, 30_000);

	it("queues deferred fast-spawn when pool is full and emits extension_error + host_exit(lostRun: true) on async failures", async () => {
		const workerDir = tempWorkspace();
		try {
			// Custom worker supporting slow ready, initialPrompt execution, and deterministic init/prompt failures.
			const customWorker = writeTempWorker(
				workerDir.dir,
				"fast-spawn-worker.mjs",
				`
import { writeFileSync } from "node:fs";
import { join } from "node:path";

let init = null;
let sessionFile = "";

function send(msg, cb) {
	if (typeof process.send === "function" && process.connected) {
		process.send(msg, undefined, undefined, cb);
	} else if (cb) {
		cb();
	}
}

process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "init") {
		init = msg;
		if (msg.name === "FAIL_INIT") {
			send({ type: "init_error", message: "simulated boot failure" }, () => process.exit(1));
			return;
		}
		sessionFile = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		send({
			type: "ready",
			sessionId: msg.sessionId,
			sessionFile,
			leafId: null,
			provider: "mock",
			model: "mock-1",
			tools: [],
			chdirDisabled: true,
		});
		if (msg.initialPrompt) {
			if (msg.initialPrompt.message === "FAIL_PROMPT") {
				setTimeout(() => {
					send({ type: "initial_prompt_error", message: "simulated initial prompt failure" }, () => process.exit(1));
				}, 25);
				return;
			}
			setTimeout(() => {
				send({ type: "status", runState: "running", leafId: null });
				send({ type: "event", event: { type: "turn_end", agentId: msg.agentId, text: msg.initialPrompt.message }, leafId: null });
				send({ type: "status", runState: "idle", leafId: null });
				send({ type: "initial_prompt_done" });
			}, 25);
		}
		return;
	}
	if (msg.type === "command") {
		if (msg.command.type === "prompt" && msg.command.message === "STAY_RUNNING") {
			send({ type: "status", runState: "running", leafId: null });
			send({ type: "command_reply", reqId: msg.reqId, ok: true, data: {} });
			return;
		}
		send({ type: "command_reply", reqId: msg.reqId, ok: true, data: {} });
		return;
	}
	if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" }, () => process.exit(0));
	}
});
`,
			);

			const env = createEnv({ maxHostWorkers: 1, workerPath: customWorker });
			const c = env.connect("admin");

			// 1. Fill the single worker slot with a running worker so it cannot be evicted.
			const { agent: blocker } = await c.request<Results["agent.spawn"]>("agent.spawn", {
				cwd: env.workspace.dir,
				name: "Blocker",
			});
			await c.request("agent.command", {
				agentId: blocker.agentId,
				command: { type: "prompt", message: "STAY_RUNNING" },
			});
			await c.inbox.waitFor(
				(m) => m.type === "agent.status" && (m.agent as AgentInfo).agentId === blocker.agentId && (m.agent as AgentInfo).runState === "running",
			);

			// 2. Deferred fast-spawn queues FIFO cleanly without throwing `busy_queued`.
			const queuedRes = await c.request<Results["agent.spawn"]>("agent.spawn", {
				cwd: env.workspace.dir,
				name: "Queued Fast",
				clientNonce: "nonce-queued-1",
				autoAttach: true,
				initialPrompt: { message: "deliver after slot frees" },
				deferHydration: true,
			});
			expect(queuedRes.agent.runState).toBe("queued");
			expect(queuedRes.attached).toBe(true);
			expect(queuedRes.promptAccepted).toBe(true);
			expect(env.daemon.agents.queuedCount).toBe(1);

			// Free the slot -> queued fast-spawn hydrates and runs initialPrompt automatically!
			await c.request("agent.stop", { agentId: blocker.agentId, signal: "SIGKILL" });
			const delivered = await c.inbox.waitFor(
				(m) =>
					m.type === "agent.event" &&
					m.agentId === queuedRes.agent.agentId &&
					(m.event as Record<string, unknown>).type === "turn_end",
				10_000,
				"queued initial prompt delivered",
			);
			expect((delivered.event as Record<string, unknown>).text).toBe("deliver after slot frees");
			await c.request("agent.stop", { agentId: queuedRes.agent.agentId, signal: "SIGKILL" });
			await until(() => env.daemon.agents.liveCount === 0, 5_000, "pool empty");

			// 3. Async init failure emits `extension_error` + single `host_exit(lostRun: true)` + `agent.status(interrupted)`.
			const failInitRes = await c.request<Results["agent.spawn"]>("agent.spawn", {
				cwd: env.workspace.dir,
				name: "FAIL_INIT",
				clientNonce: "nonce-fail-init",
				autoAttach: true,
				initialPrompt: { message: "will fail during init" },
				deferHydration: true,
			});
			const initExtErr = await c.inbox.waitFor(
				(m) =>
					m.type === "agent.event" &&
					m.agentId === failInitRes.agent.agentId &&
					(m.event as Record<string, unknown>).type === "extension_error",
				5_000,
				"init extension_error",
			);
			expect(String((initExtErr.event as Record<string, unknown>).error)).toContain("simulated boot failure");
			const initHostExit = await c.inbox.waitFor(
				(m) =>
					m.type === "agent.event" &&
					m.agentId === failInitRes.agent.agentId &&
					(m.event as Record<string, unknown>).type === "host_exit",
				5_000,
				"init host_exit",
			);
			expect((initHostExit.event as Record<string, unknown>).lostRun).toBe(true);
			await c.inbox.waitFor(
				(m) =>
					m.type === "agent.status" &&
					(m.agent as AgentInfo).agentId === failInitRes.agent.agentId &&
					(m.agent as AgentInfo).runState === "interrupted",
				5_000,
				"init interrupted status",
			);
			await new Promise((r) => setTimeout(r, 80));
			const initHostExits = c.inbox.messages.filter(
				(m) =>
					m.type === "agent.event" &&
					m.agentId === failInitRes.agent.agentId &&
					(m.event as Record<string, unknown>).type === "host_exit",
			);
			expect(initHostExits).toHaveLength(1);

			// 4. Async initialPrompt failure after `ready` emits `extension_error` + `host_exit(lostRun: true)` + `agent.status(interrupted)`.
			const failPromptRes = await c.request<Results["agent.spawn"]>("agent.spawn", {
				cwd: env.workspace.dir,
				name: "Fail Prompt",
				clientNonce: "nonce-fail-prompt",
				autoAttach: true,
				initialPrompt: { message: "FAIL_PROMPT" },
				deferHydration: true,
			});
			const promptExtErr = await c.inbox.waitFor(
				(m) =>
					m.type === "agent.event" &&
					m.agentId === failPromptRes.agent.agentId &&
					(m.event as Record<string, unknown>).type === "extension_error",
				5_000,
				"prompt extension_error",
			);
			expect(String((promptExtErr.event as Record<string, unknown>).error)).toContain("simulated initial prompt failure");
			const promptHostExit = await c.inbox.waitFor(
				(m) =>
					m.type === "agent.event" &&
					m.agentId === failPromptRes.agent.agentId &&
					(m.event as Record<string, unknown>).type === "host_exit",
				5_000,
				"prompt host_exit",
			);
			expect((promptHostExit.event as Record<string, unknown>).lostRun).toBe(true);
			await c.inbox.waitFor(
				(m) =>
					m.type === "agent.status" &&
					(m.agent as AgentInfo).agentId === failPromptRes.agent.agentId &&
					(m.agent as AgentInfo).runState === "interrupted",
				5_000,
				"prompt interrupted status",
			);
		} finally {
			workerDir.cleanup();
		}
	}, 25_000);

	it("returns immediately from non-blocking updateConversationTools & archive while serializing command() via toolsUpdatePromise", async () => {
		const workerDir = tempWorkspace();
		try {
			// Worker with 180ms IPC latency on `conversation.update_tools` and `hibernate` so non-blocking timing is unmistakable.
			const delayedWorker = writeTempWorker(
				workerDir.dir,
				"delayed-maintenance-worker.mjs",
				`
import { writeFileSync } from "node:fs";
import { join } from "node:path";

let init = null;
let loadedTools = null;
let activeTools = null;
let sessionFile = "";

function send(msg, cb) {
	if (typeof process.send === "function" && process.connected) {
		process.send(msg, undefined, undefined, cb);
	} else if (cb) {
		cb();
	}
}

process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "init") {
		init = msg;
		loadedTools = msg.conversationTools ? { ...msg.conversationTools } : null;
		activeTools = msg.conversationTools ? { ...msg.conversationTools } : null;
		sessionFile = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		send({
			type: "ready",
			sessionId: msg.sessionId,
			sessionFile,
			leafId: null,
			provider: "mock",
			model: "mock-1",
			tools: [],
			chdirDisabled: true,
		});
		return;
	}
	if (msg.type === "conversation.update_tools") {
		setTimeout(() => {
			activeTools = { ...msg.conversationTools };
			const needsRecycle =
				Boolean(loadedTools) &&
				(Boolean(loadedTools.browser) !== Boolean(activeTools.browser) ||
					Boolean(loadedTools.mcp) !== Boolean(activeTools.mcp) ||
					Boolean(loadedTools.web) !== Boolean(activeTools.web));
			send({ type: "conversation.update_tools_reply", reqId: msg.reqId, ok: true, needsRecycle });
		}, 180);
		return;
	}
	if (msg.type === "command") {
		send({
			type: "command_reply",
			reqId: msg.reqId,
			ok: true,
			data: { activeTools, loadedTools, pid: process.pid },
		});
		return;
	}
	if (msg.type === "hibernate" || msg.type === "shutdown") {
		setTimeout(() => {
			send({ type: "hibernating" }, () => process.exit(0));
		}, 180);
	}
});
`,
			);

			const env = createEnv({ workerPath: delayedWorker });
			const c = env.connect("admin");

			const { agent: conv } = await c.request<Results["conversation.spawn"]>("conversation.spawn", {
				name: "Non-Blocking Conv",
			});
			const pid1 = conv.pid!;

			// 1. Non-recycle `memory` toggle returns immediately (< 80ms despite 180ms worker IPC),
			//    yet an immediate `agent.command` awaits `toolsUpdatePromise` and sees `memory: false`!
			const t0 = performance.now();
			const updatedMem = await c.request<{ agent: AgentInfo }>("conversation.updateTools", {
				agentId: conv.agentId,
				conversationTools: { browser: false, mcp: false, memory: false, web: false },
			});
			const memElapsed = performance.now() - t0;
			expect(memElapsed).toBeLessThan(120);
			expect(updatedMem.agent.conversationTools?.memory).toBe(false);

			const cmdAfterMem = await c.request<{ response: { data: { activeTools: ConversationTools; pid: number } } }>(
				"agent.command",
				{
					agentId: conv.agentId,
					command: { type: "prompt", message: "CHECK_TOOLS" },
				},
			);
			expect(cmdAfterMem.response.data.activeTools.memory).toBe(false);
			expect(cmdAfterMem.response.data.pid).toBe(pid1);

			// 2. Recycle toggle (`web: true`) also returns immediately (< 120ms despite 180ms IPC + 180ms eviction + reboot),
			//    yet an immediate `agent.command` awaits `toolsUpdatePromise` + `recyclePromise` and runs on the recycled worker!
			const t1 = performance.now();
			const updatedWeb = await c.request<{ agent: AgentInfo }>("conversation.updateTools", {
				agentId: conv.agentId,
				conversationTools: { browser: false, mcp: false, memory: false, web: true },
			});
			const webElapsed = performance.now() - t1;
			expect(webElapsed).toBeLessThan(120);
			expect(updatedWeb.agent.conversationTools?.web).toBe(true);

			const cmdAfterWeb = await c.request<{ response: { data: { activeTools: ConversationTools; loadedTools: ConversationTools; pid: number } } }>(
				"agent.command",
				{
					agentId: conv.agentId,
					command: { type: "prompt", message: "CHECK_TOOLS" },
				},
			);
			expect(cmdAfterWeb.response.data.loadedTools.web).toBe(true);
			expect(cmdAfterWeb.response.data.activeTools.web).toBe(true);
			expect(cmdAfterWeb.response.data.pid).not.toBe(pid1);

			// 3. Non-blocking `archive` replies immediately (< 120ms despite 180ms hibernate exit),
			//    persists `archived: true`, evicts in the background, and serializes cleanly with `agent.resume`.
			const t2 = performance.now();
			const archived = await c.request<{ agent: AgentInfo }>("agent.archive", {
				agentId: conv.agentId,
				archived: true,
			});
			const archElapsed = performance.now() - t2;
			expect(archElapsed).toBeLessThan(120);
			expect(archived.agent.archived).toBe(true);
			const savedConvs = JSON.parse(readFileSync(env.home.conversations, "utf8")) as {
				conversations: Array<{ agentId: string; archived: boolean }>;
			};
			expect(savedConvs.conversations.find((item) => item.agentId === conv.agentId)?.archived).toBe(true);

			// Background eviction completes cleanly to 0 live workers.
			await until(() => env.daemon.agents.liveCount === 0, 5_000, "background archive eviction finished");

			// Archive -> immediate resume while eviction is in flight also serializes cleanly.
			const resumed1 = await c.request<{ agent: AgentInfo }>("agent.resume", { sessionId: conv.sessionId });
			expect(resumed1.agent.archived).toBe(false);
			expect(resumed1.agent.pid).toBeTypeOf("number");
			const pidBeforeFastArchive = resumed1.agent.pid!;

			await c.request("agent.archive", { agentId: conv.agentId, archived: true });
			const resumed2 = await c.request<{ agent: AgentInfo }>("agent.resume", { sessionId: conv.sessionId });
			expect(resumed2.agent.archived).toBe(false);
			expect(resumed2.agent.pid).toBeTypeOf("number");
			expect(resumed2.agent.pid).not.toBe(pidBeforeFastArchive);
		} finally {
			workerDir.cleanup();
		}
	}, 25_000);

	it("supports atomic set_model.thinking + serviceTier on live workers and hibernated fast-path without hydrating", async () => {
		const env = createEnv({
			workerPath: REAL_WORKER,
			injectFauxProvider: true,
			skipAgentModules: true,
			idleHibernateMs: 350,
		});
		const c = env.connect("admin");

		const { agent } = await c.request<Results["agent.spawn"]>("agent.spawn", {
			cwd: env.workspace.dir,
			name: "Atomic Config",
			provider: "pika-host-faux",
			model: "test",
			thinking: "low",
		});

		// 1. Live worker atomic switch: model + thinking + serviceTier in 1 RPC.
		const liveRes = await c.request<{ response: { command: string; data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: {
				type: "set_model",
				provider: "pika-host-faux",
				modelId: "test",
				thinking: "high",
				serviceTier: "fast",
			},
		});
		expect(liveRes.response.data).toMatchObject({
			provider: "pika-host-faux",
			model: "test",
			thinking: "high",
			serviceTier: "fast",
		});
		const liveListed = await c.request<{ agents: AgentInfo[] }>("agent.list", {});
		const liveAgent = liveListed.agents.find((a) => a.agentId === agent.agentId)!;
		expect(liveAgent.thinking).toBe("high");
		expect(liveAgent.serviceTier).toBe("fast");

		// 2. Wait for hibernation -> atomic switch on hibernated fast-path must NOT boot a worker.
		await until(() => env.daemon.agents.liveCount === 0, 10_000, "hibernated");

		const hibRes = await c.request<{ response: { command: string; data?: Record<string, unknown> } }>("agent.command", {
			agentId: agent.agentId,
			command: {
				type: "set_model",
				provider: "pika-host-faux",
				modelId: "test",
				thinking: "medium",
				serviceTier: "flex",
			},
		});
		expect(hibRes.response.data).toMatchObject({
			provider: "pika-host-faux",
			model: "test",
			thinking: "medium",
			serviceTier: "flex",
		});
		expect(env.daemon.agents.liveCount).toBe(0);

		// 3. Subsequent wake preserves the atomically configured model, thinking, and serviceTier.
		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "wake after atomic config" },
		});
		await c.inbox.waitFor(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				(m.agent as AgentInfo).runState === "idle" &&
				(m.agent as AgentInfo).thinking === "medium" &&
				(m.agent as AgentInfo).serviceTier === "flex",
			15_000,
			"woken with atomic config",
		);
	}, 30_000);

	it("persists pika.approval_resolution custom entries across reloads/hibernation and formats all UI methods", async () => {
		// 1. Unit check across structured UI methods
		const diffEntry = buildApprovalResolutionEntryData(
			{
				id: "req-diff-1",
				method: "diff_review",
				title: "Review src/app.ts",
				payload: { path: "src/app.ts", before: "a", after: "b", tool: "edit" },
				createdAt: 1000,
			},
			{ choice: "apply", note: "looks good" },
			2000,
		);
		expect(diffEntry).toEqual({
			v: 1,
			requestId: "req-diff-1",
			method: "diff_review",
			title: "Review src/app.ts",
			path: "src/app.ts",
			tool: "edit",
			outcome: {
				tone: "positive",
				decisionLabel: "Applied",
				summary: "src/app.ts",
				note: "looks good",
			},
			resolvedAt: 2000,
		});

		const pickerEntry = buildApprovalResolutionEntryData(
			{
				id: "req-fp-1",
				method: "findings_picker",
				title: "Select findings",
				payload: {
					findings: [
						{ id: "1", title: "A", summary: "s1" },
						{ id: "2", title: "B", summary: "s2" },
					],
				},
				createdAt: 1000,
			},
			{ selected: ["1"], note: "only #1" },
			2001,
		);
		expect(pickerEntry.outcome).toEqual({
			tone: "positive",
			decisionLabel: "Submitted",
			summary: "1 of 2 selected",
			note: "only #1",
		});

		const cancelEntry = buildApprovalResolutionEntryData(
			{ id: "req-c-1", method: "confirm", title: "Proceed?", message: "Dangerous op", createdAt: 1000 },
			{ cancelled: true },
			2002,
		);
		expect(cancelEntry.outcome).toEqual({
			tone: "neutral",
			decisionLabel: "Cancelled",
			summary: "Dangerous op",
		});

		// 2. Real agent-host persistence across reload, hibernation, and fresh `agent.attach`
		const env = createEnv({
			workerPath: REAL_WORKER,
			injectFauxProvider: true,
			skipAgentModules: true,
			idleHibernateMs: 350,
		});
		mkdirSync(join(env.workspace.dir, ".agents", "skills"), { recursive: true });
		const c = env.connect("admin");

		const { agent } = await c.request<Results["agent.spawn"]>("agent.spawn", {
			cwd: env.workspace.dir,
			name: "Approval Persist",
			provider: "pika-host-faux",
			model: "test",
			autoAttach: true,
		});

		const approvalWait = c.inbox.next(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				(m.agent as AgentInfo).pendingRequests.some((r) => r.method === "confirm" && r.title === "Trust project resources?"),
			10_000,
			"trust confirm request",
		);
		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "prompt", message: "hello with approval" },
		});
		const confirmReq = ((await approvalWait).agent as AgentInfo).pendingRequests.find((r) => r.title === "Trust project resources?")!;

		const entryAppendedWait = c.inbox.next(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === agent.agentId &&
				(m.event as Record<string, unknown>).type === "entry_appended" &&
				((m.event as { entry?: { customType?: string } }).entry?.customType === APPROVAL_RESOLUTION_CUSTOM_TYPE),
			10_000,
			"pika.approval_resolution entry_appended",
		);
		const trustReloadCmdsWait = c.inbox.next(
			(m) =>
				m.type === "agent.status" &&
				(m.agent as AgentInfo).agentId === agent.agentId &&
				Array.isArray(m.availableCommands),
			10_000,
			"availableCommands on trust reload status",
		);
		const turnEndWait = c.inbox.next(
			(m) =>
				m.type === "agent.event" &&
				m.agentId === agent.agentId &&
				(m.event as Record<string, unknown>).type === "agent_end",
			15_000,
			"turn end after approval",
		);

		await c.request("agent.respond", {
			agentId: agent.agentId,
			requestId: confirmReq.id,
			response: { confirmed: true },
		});

		const appended = await entryAppendedWait;
		const appendedEntry = (appended.event as { entry: Record<string, unknown> }).entry;
		expect(appendedEntry.type).toBe("custom");
		expect(appendedEntry.customType).toBe("pika.approval_resolution");
		expect(appendedEntry.data).toMatchObject({
			v: 1,
			requestId: confirmReq.id,
			method: "confirm",
			title: "Trust project resources?",
			outcome: {
				tone: "positive",
				decisionLabel: "Approved",
			},
		});

		await trustReloadCmdsWait;
		await turnEndWait;

		// Wait for hibernation -> fresh `agent.attach` reads from JSONL on disk and preserves the approval record!
		await until(() => env.daemon.agents.liveCount === 0, 10_000, "hibernated after approval");
		const reattached = await c.request<{ entries: AgentAttachEntry[] }>("agent.attach", {
			agentId: agent.agentId,
		});
		const persistedApproval = reattached.entries.find(
			(e) => !("oversized" in e) && e.type === "custom" && e.customType === "pika.approval_resolution",
		) as Record<string, unknown> | undefined;
		expect(persistedApproval).toBeDefined();
		expect(persistedApproval?.data).toMatchObject({
			v: 1,
			requestId: confirmReq.id,
			method: "confirm",
			title: "Trust project resources?",
			outcome: { tone: "positive", decisionLabel: "Approved" },
		});
	}, 30_000);

	it("preserves agents.json & conversations.json version: 1 schema and unknown future fields across load -> modify -> save", async () => {
		const home = tempHome();
		const workspace = tempWorkspace();
		ensureDirs(home);
		saveConfig(home, { version: 1, roots: [workspace.dir] });

		const now = Date.now();
		writeFileSync(
			home.agents,
			`${JSON.stringify(
				{
					version: 1,
					futureTopFlag: "preserve-agents-top",
					agents: [
						{
							agentId: "a_rb_1",
							sessionId: "sess_rb_1",
							rootSessionId: "sess_rb_1",
							kind: "agent",
							cwd: workspace.dir,
							realCwd: workspace.dir,
							archived: false,
							pinned: false,
							generation: 1,
							leafId: null,
							createdAt: now,
							updatedAt: now,
							runState: "hibernated",
							futureRecordField: { keep: "agent-extra" },
						},
					],
				},
				null,
				2,
			)}\n`,
			{ mode: 0o600 },
		);
		writeFileSync(
			home.conversations,
			`${JSON.stringify(
				{
					version: 1,
					futureConvTop: "preserve-convs-top",
					conversations: [
						{
							agentId: "c_rb_1",
							sessionId: "sess_conv_rb_1",
							rootSessionId: "sess_conv_rb_1",
							kind: "conversation",
							cwd: join(home.conversationsDir, "sess_conv_rb_1"),
							realCwd: join(home.conversationsDir, "sess_conv_rb_1"),
							archived: false,
							pinned: false,
							generation: 1,
							leafId: null,
							conversationTools: { browser: false, mcp: false, memory: true, web: false },
							createdAt: now,
							updatedAt: now,
							runState: "hibernated",
							futureConvField: ["keep-conv-extra"],
						},
					],
				},
				null,
				2,
			)}\n`,
			{ mode: 0o600 },
		);

		const daemon = new Daemon({
			paths: home,
			account: { home: workspace.dir, user: "tester", shell: "/bin/sh" },
			agentOptions: { workerPath: MOCK_WORKER },
		});
		try {
			// Exercise Phase 4 write-back paths: atomic set_model.thinking on hibernated agent,
			// non-blocking updateConversationTools, non-blocking archive, and deferred fast-spawn.
			await daemon.agents.command("a_rb_1", {
				type: "set_model",
				provider: "openai",
				modelId: "gpt-5",
				thinking: "high",
				serviceTier: "fast",
			});
			await daemon.agents.updateConversationTools("c_rb_1", {
				browser: false,
				mcp: false,
				memory: false,
				web: true,
			});
			await daemon.agents.archive({ agentId: "a_rb_1", archived: true, pinned: true });
			await daemon.agents.spawn(undefined, {
				cwd: workspace.dir,
				name: "Fast Spawn Schema Check",
				clientNonce: "nonce-schema-1",
				deferHydration: true,
			});

			expect(existsSync(home.agents)).toBe(true);
			const savedAgents = JSON.parse(readFileSync(home.agents, "utf8")) as Record<string, unknown> & {
				version: number;
				agents: Array<Record<string, unknown>>;
			};
			expect(savedAgents.version).toBe(1);
			expect(savedAgents.futureTopFlag).toBe("preserve-agents-top");
			const recA = savedAgents.agents.find((a) => a.agentId === "a_rb_1")!;
			expect(recA.archived).toBe(true);
			expect(recA.pinned).toBe(true);
			expect(recA.thinking).toBe("high");
			expect(recA.serviceTier).toBe("fast");
			expect(recA.futureRecordField).toEqual({ keep: "agent-extra" });
			// Ensure no transient fast-spawn/prewarm fields leak into agents.json!
			for (const rec of savedAgents.agents) {
				expect("clientNonce" in rec).toBe(false);
				expect("prewarmedOnly" in rec).toBe(false);
				expect("deferHydration" in rec).toBe(false);
				expect("initialPrompt" in rec).toBe(false);
			}

			const savedConvs = JSON.parse(readFileSync(home.conversations, "utf8")) as Record<string, unknown> & {
				version: number;
				conversations: Array<Record<string, unknown>>;
			};
			expect(savedConvs.version).toBe(1);
			expect(savedConvs.futureConvTop).toBe("preserve-convs-top");
			const recC = savedConvs.conversations.find((c) => c.agentId === "c_rb_1")!;
			expect(recC.conversationTools).toEqual({ browser: false, mcp: false, memory: false, web: true });
			expect(recC.futureConvField).toEqual(["keep-conv-extra"]);
		} finally {
			await daemon.shutdown();
			home.cleanup();
			workspace.cleanup();
		}
	}, 20_000);
});
