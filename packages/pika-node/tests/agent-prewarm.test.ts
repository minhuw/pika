/**
 * Phase 4 Wave 4A tests for silent typing-triggered `agent.prewarm` (Locked Decision #1):
 * - State guards (`already_warm`, `hydrating`, `skipped_state` for archived/running/interrupted, `not_found`)
 * - Strict 3-condition headroom guard (`skipped_headroom` on slot cap, memory < max(3 GiB, 20%), concurrent cold-fork cap >= 2)
 *   with ZERO eviction, ZERO FIFO queueing, and NEVER throwing `busy_queued`
 * - 2-stage idle timer (`initialIdleHibernateMs` = 2 min -> promoted permanently to `idleHibernateMs` = 15 min on first real `agent.command`)
 * - Mid-wake `agent.command` joins the exact same `session.hydrating` promise (zero duplicate fork!)
 * - Prewarm-only crash/exit hygiene: boot failure or SIGKILL before any command reverts silently to `hibernated` (zero `host_exit`, zero `"interrupted"`)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseNodeMessage, type AgentInfo, type NodeMessage, type Results } from "@pika/protocol/protocol";
import { Daemon, type Peer } from "../src/daemon.ts";
import { ensureDirs } from "../src/paths.ts";
import { saveConfig } from "../src/store.ts";
import { Inbox, innerClient, ROOT, tempHome, tempWorkspace, until, type InnerClient } from "./support.ts";

const REAL_WORKER = join(ROOT, "src", "agent-host.ts");
const MOCK_WORKER = join(ROOT, "tests", "fixtures", "mock-agent-host.mjs");
const GiB = 1024 * 1024 * 1024;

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
		prewarmIdleHibernateMs?: number;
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
			memoryProvider: options.memoryProvider ?? (() => ({ free: 8 * GiB, total: 16 * GiB })),
			...(options.maxHostWorkers !== undefined ? { maxHostWorkers: options.maxHostWorkers } : {}),
			...(options.idleHibernateMs !== undefined ? { idleHibernateMs: options.idleHibernateMs } : {}),
			...(options.prewarmIdleHibernateMs !== undefined ? { prewarmIdleHibernateMs: options.prewarmIdleHibernateMs } : {}),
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
			clientFingerprint: `${peerSeq}`.padStart(64, "c"),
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

function seedHibernatedAgents(
	home: ReturnType<typeof tempHome>,
	cwd: string,
	specs: Array<{ agentId: string; runState?: string; archived?: boolean; name?: string }>,
): void {
	const now = Date.now();
	const agents = specs.map((spec) => ({
		agentId: spec.agentId,
		sessionId: `sess_${spec.agentId}`,
		rootSessionId: `sess_${spec.agentId}`,
		kind: "agent",
		cwd,
		realCwd: cwd,
		...(spec.name ? { name: spec.name } : {}),
		archived: Boolean(spec.archived),
		pinned: false,
		generation: 1,
		leafId: null,
		createdAt: now,
		updatedAt: now,
		runState: spec.runState ?? "hibernated",
	}));
	writeFileSync(home.agents, `${JSON.stringify({ version: 1, agents }, null, 2)}\n`, { mode: 0o600 });
}

describe("Phase 4 silent typing-triggered agent.prewarm (Locked Decision #1)", () => {
	it("enforces headroom guard (slot cap, memory >= max(3 GiB, 20%), concurrent fork cap < 2) with zero eviction and zero queue", async () => {
		const workerDir = tempWorkspace();
		try {
			// Worker with 250ms startup delay so concurrent cold-fork cap (`hydratingCount < 2`) is deterministically observable.
			const slowBootWorker = writeTempWorker(
				workerDir.dir,
				"slow-boot-worker.mjs",
				`
import { writeFileSync } from "node:fs";
import { join } from "node:path";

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
		sessionFile = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		setTimeout(() => {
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
		}, 250);
		return;
	}
	if (msg.type === "command") {
		send({ type: "command_reply", reqId: msg.reqId, ok: true, data: { pid: process.pid } });
		return;
	}
	if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" }, () => process.exit(0));
	}
});
`,
			);

			let freeBytes = 8 * GiB;
			const totalBytes = 16 * GiB; // 20% = 3.2 GiB > 3 GiB
			const home = tempHome();
			const workspace = tempWorkspace();
			ensureDirs(home);
			saveConfig(home, { version: 1, roots: [workspace.dir] });
			seedHibernatedAgents(home, workspace.dir, [
				{ agentId: "hib_1", name: "Hib 1" },
				{ agentId: "hib_2", name: "Hib 2" },
				{ agentId: "hib_3", name: "Hib 3" },
				{ agentId: "hib_4", name: "Hib 4" },
				{ agentId: "hib_arch", name: "Archived", archived: true },
				{ agentId: "hib_err", name: "Interrupted", runState: "interrupted" },
			]);

			const daemon = new Daemon({
				paths: home,
				account: { home: workspace.dir, user: "tester", shell: "/bin/sh" },
				agentOptions: {
					workerPath: slowBootWorker,
					maxHostWorkers: 4, // slotCap = max(1, 4 - min(4, 1)) = 3 (keeps 1 slot free)
					memoryProvider: () => ({ free: freeBytes, total: totalBytes }),
				},
			});
			const inbox = new Inbox();
			let closed = false;
			const peer: Peer = {
				name: "prewarm-peer",
				role: "member", // member role must be allowed!
				get closed() {
					return closed;
				},
				send(message: NodeMessage) {
					if (closed) return;
					const parsed = parseNodeMessage(message);
					if (!parsed.ok) throw new Error(`invalid ${message.type}`);
					inbox.push(message as NodeMessage & Record<string, unknown>);
				},
				buffered: () => 0,
			};
			daemon.addPeer(peer);
			const c = innerClient(
				inbox,
				(msg) => daemon.handle(peer, msg),
				() => {
					closed = true;
					daemon.removePeer(peer);
				},
			);

			try {
				// 1. Unknown agent -> not_found; archived & interrupted -> skipped_state.
				const notFound = await c.requestError("agent.prewarm", { agentId: "does_not_exist" });
				expect(notFound.code).toBe("not_found");

				expect(await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "hib_arch" })).toEqual({
					status: "skipped_state",
					agentId: "hib_arch",
				});
				expect(await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "hib_err" })).toEqual({
					status: "skipped_state",
					agentId: "hib_err",
				});

				// 2. Memory headroom guard: 2.8 GiB < max(3 GiB, 0.20 * 16 GiB = 3.2 GiB) -> skipped_headroom (even though > normal 2 GiB floor).
				freeBytes = Math.floor(2.8 * GiB);
				expect(await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "hib_1" })).toEqual({
					status: "skipped_headroom",
					agentId: "hib_1",
				});
				expect(daemon.agents.liveCount).toBe(0);
				expect(daemon.agents.queuedCount).toBe(0);

				// 3. Restore healthy memory (8 GiB): test concurrent cold-fork cap (`hydratingCount < 2`).
				freeBytes = 8 * GiB;
				const p1 = await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "hib_1" });
				expect(p1).toEqual({ status: "hydrating", agentId: "hib_1" });
				// Calling prewarm again on the same hydrating agent returns "hydrating" (idempotent).
				expect(await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "hib_1" })).toEqual({
					status: "hydrating",
					agentId: "hib_1",
				});
				const p2 = await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "hib_2" });
				expect(p2).toEqual({ status: "hydrating", agentId: "hib_2" });
				expect(daemon.agents.hydratingCount).toBe(2);

				// 3rd concurrent cold fork MUST be skipped_headroom (cap < 2), never queued!
				const p3DuringFork = await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "hib_3" });
				expect(p3DuringFork).toEqual({ status: "skipped_headroom", agentId: "hib_3" });
				expect(daemon.agents.queuedCount).toBe(0);

				// Wait for hib_1 & hib_2 to finish booting -> already_warm!
				await until(() => daemon.agents.liveCount === 2 && daemon.agents.hydratingCount === 0, 5_000, "2 prewarmed ready");
				expect(await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "hib_1" })).toEqual({
					status: "already_warm",
					agentId: "hib_1",
				});

				// Now hib_3 can prewarm (liveCount becomes 3 === slotCap).
				expect(await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "hib_3" })).toEqual({
					status: "hydrating",
					agentId: "hib_3",
				});
				await until(() => daemon.agents.liveCount === 3 && daemon.agents.hydratingCount === 0, 5_000, "3rd prewarmed ready");

				// 4. Slot headroom guard: liveCount === 3 === slotCap (maxHostWorkers=4, keeps 1 free slot).
				//    Prewarm on hib_4 MUST return skipped_headroom, MUST NOT evict hib_1/2/3, and MUST NOT queue!
				expect(await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "hib_4" })).toEqual({
					status: "skipped_headroom",
					agentId: "hib_4",
				});
				expect(daemon.agents.liveCount).toBe(3);
				expect(daemon.agents.queuedCount).toBe(0);
			} finally {
				await daemon.shutdown();
				home.cleanup();
				workspace.cleanup();
			}
		} finally {
			workerDir.cleanup();
		}
	}, 20_000);

	it("uses 2-stage idle timer on real agent-host (short prewarm decay -> permanent steady idle promotion on first command)", async () => {
		const env = createEnv({
			workerPath: REAL_WORKER,
			injectFauxProvider: true,
			skipAgentModules: true,
			prewarmIdleHibernateMs: 300,
			idleHibernateMs: 4_000,
		});
		const c = env.connect("admin");

		// Spawn and hibernate an agent first (via archive + unarchive to hibernate deterministically without waiting 4s).
		const { agent } = await c.request<Results["agent.spawn"]>("agent.spawn", {
			cwd: env.workspace.dir,
			name: "TwoStage Timer",
			provider: "pika-host-faux",
			model: "test",
		});
		await c.request("agent.attach", { agentId: agent.agentId });
		await c.request("agent.archive", { agentId: agent.agentId, archived: true });
		await until(() => env.daemon.agents.liveCount === 0, 10_000, "initial worker evicted");
		await c.request("agent.archive", { agentId: agent.agentId, archived: false });

		// 1. Abandoned prewarm auto-hibernates on the short `prewarmIdleHibernateMs` (300ms) with zero host_exit!
		const prewarm1 = await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: agent.agentId });
		expect(prewarm1).toEqual({ status: "hydrating", agentId: agent.agentId });
		await until(() => env.daemon.agents.liveCount === 1 && env.daemon.agents.hydratingCount === 0, 15_000, "prewarm1 warm");

		const tWarm = performance.now();
		await until(() => env.daemon.agents.liveCount === 0, 5_000, "abandoned prewarm re-hibernated");
		const decayMs = performance.now() - tWarm;
		expect(decayMs).toBeLessThan(2_500);
		expect(
			c.inbox.messages.filter((m) => m.type === "agent.event" && (m.event as Record<string, unknown>).type === "host_exit"),
		).toHaveLength(0);

		// 2. Promoted prewarm: receiving a real `agent.command` switches timer permanently to `idleHibernateMs` (4000ms)!
		const prewarm2 = await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: agent.agentId });
		expect(prewarm2).toEqual({ status: "hydrating", agentId: agent.agentId });
		await until(() => env.daemon.agents.liveCount === 1 && env.daemon.agents.hydratingCount === 0, 15_000, "prewarm2 warm");

		await c.request("agent.command", {
			agentId: agent.agentId,
			command: { type: "set_thinking_level", level: "high" },
		});

		// Wait > 3x `prewarmIdleHibernateMs` (1000ms) -> worker MUST still be alive (promoted to 4000ms timer)!
		await new Promise((r) => setTimeout(r, 1_000));
		expect(env.daemon.agents.liveCount).toBe(1);
	}, 30_000);

	it("joins the exact same session.hydrating promise on mid-wake command (zero duplicate fork)", async () => {
		const workerDir = tempWorkspace();
		try {
			const forkLog = join(workerDir.dir, "forks.log");
			const countingWorker = writeTempWorker(
				workerDir.dir,
				"counting-prewarm-worker.mjs",
				`
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
		appendFileSync(${JSON.stringify(forkLog)}, String(process.pid) + "\\n");
		sessionFile = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		setTimeout(() => {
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
		}, 220);
		return;
	}
	if (msg.type === "command") {
		send({ type: "command_reply", reqId: msg.reqId, ok: true, data: { pid: process.pid, message: msg.command.message } });
		return;
	}
	if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" }, () => process.exit(0));
	}
});
`,
			);

			const home = tempHome();
			const workspace = tempWorkspace();
			ensureDirs(home);
			saveConfig(home, { version: 1, roots: [workspace.dir] });
			seedHibernatedAgents(home, workspace.dir, [{ agentId: "midwake_1", name: "MidWake" }]);

			const daemon = new Daemon({
				paths: home,
				account: { home: workspace.dir, user: "tester", shell: "/bin/sh" },
				agentOptions: {
					workerPath: countingWorker,
					memoryProvider: () => ({ free: 8 * GiB, total: 16 * GiB }),
				},
			});
			const inbox = new Inbox();
			const peer: Peer = {
				name: "midwake-peer",
				role: "admin",
				closed: false,
				send: (m) => inbox.push(m as NodeMessage & Record<string, unknown>),
				buffered: () => 0,
			};
			daemon.addPeer(peer);
			const c = innerClient(inbox, (m) => daemon.handle(peer, m), () => daemon.removePeer(peer));

			try {
				const t0 = performance.now();
				const pw = await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "midwake_1" });
				expect(pw).toEqual({ status: "hydrating", agentId: "midwake_1" });
				expect(performance.now() - t0).toBeLessThan(100);

				// Wait briefly so the fork is in flight, then submit a command mid-wake!
				await new Promise((r) => setTimeout(r, 30));
				const reply = await c.request<{ response: { data: { pid: number; message: string } } }>("agent.command", {
					agentId: "midwake_1",
					command: { type: "prompt", message: "mid-wake submit" },
				});
				expect(reply.response.data.message).toBe("mid-wake submit");
				expect(existsSync(forkLog)).toBe(true);
				const pids = readFileSync(forkLog, "utf8").trim().split("\n").filter(Boolean);
				expect(pids).toHaveLength(1);
				expect(Number(pids[0])).toBe(reply.response.data.pid);
			} finally {
				await daemon.shutdown();
				home.cleanup();
				workspace.cleanup();
			}
		} finally {
			workerDir.cleanup();
		}
	}, 15_000);

	it("silently reverts prewarm-only boot crash or SIGKILL to hibernated without host_exit, while crashing normally after command promotion", async () => {
		const workerDir = tempWorkspace();
		try {
			const crashableWorker = writeTempWorker(
				workerDir.dir,
				"prewarm-crash-worker.mjs",
				`
import { writeFileSync } from "node:fs";
import { join } from "node:path";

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
		if (msg.name === "CRASH_ON_BOOT") {
			send({ type: "init_error", message: "prewarm boot boom" }, () => process.exit(1));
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
		return;
	}
	if (msg.type === "command") {
		send({ type: "command_reply", reqId: msg.reqId, ok: true, data: { promoted: true } });
		return;
	}
	if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" }, () => process.exit(0));
	}
});
`,
			);

			const home = tempHome();
			const workspace = tempWorkspace();
			ensureDirs(home);
			saveConfig(home, { version: 1, roots: [workspace.dir] });
			seedHibernatedAgents(home, workspace.dir, [
				{ agentId: "pw_boot_crash", name: "CRASH_ON_BOOT" },
				{ agentId: "pw_sigkill", name: "PrewarmKill" },
			]);

			const daemon = new Daemon({
				paths: home,
				account: { home: workspace.dir, user: "tester", shell: "/bin/sh" },
				agentOptions: {
					workerPath: crashableWorker,
					memoryProvider: () => ({ free: 8 * GiB, total: 16 * GiB }),
				},
			});
			const inbox = new Inbox();
			const peer: Peer = {
				name: "hygiene-peer",
				role: "admin",
				closed: false,
				send: (m) => inbox.push(m as NodeMessage & Record<string, unknown>),
				buffered: () => 0,
			};
			daemon.addPeer(peer);
			const c = innerClient(inbox, (m) => daemon.handle(peer, m), () => daemon.removePeer(peer));

			try {
				await c.request("agent.attach", { agentId: "pw_boot_crash" });
				await c.request("agent.attach", { agentId: "pw_sigkill" });

				// Case A: Prewarm-only worker crashes during boot -> silently reverts to `hibernated`, zero `host_exit`.
				expect(await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "pw_boot_crash" })).toEqual({
					status: "hydrating",
					agentId: "pw_boot_crash",
				});
				await until(() => daemon.agents.hydratingCount === 0 && daemon.agents.liveCount === 0, 5_000, "boot crash settled");
				const afterBootCrash = (await c.request<{ agents: AgentInfo[] }>("agent.list", {})).agents.find(
					(a) => a.agentId === "pw_boot_crash",
				)!;
				expect(afterBootCrash.runState).toBe("hibernated");
				expect(afterBootCrash.exited).toBeUndefined();
				expect(
					c.inbox.messages.filter(
						(m) => m.type === "agent.event" && m.agentId === "pw_boot_crash" && (m.event as Record<string, unknown>).type === "host_exit",
					),
				).toHaveLength(0);

				// Case B: Prewarm-only worker boots cleanly then receives SIGKILL before any command -> silently reverts to `hibernated`, zero `host_exit`.
				expect(await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "pw_sigkill" })).toEqual({
					status: "hydrating",
					agentId: "pw_sigkill",
				});
				await until(() => daemon.agents.liveCount === 1 && daemon.agents.hydratingCount === 0, 5_000, "pw_sigkill warm");
				const warmBeforeKill = (await c.request<{ agents: AgentInfo[] }>("agent.list", {})).agents.find(
					(a) => a.agentId === "pw_sigkill",
				)!;
				expect(warmBeforeKill.pid).toBeTypeOf("number");
				process.kill(warmBeforeKill.pid!, "SIGKILL");
				await until(() => daemon.agents.liveCount === 0, 5_000, "pw_sigkill exited");

				const afterPrewarmKill = (await c.request<{ agents: AgentInfo[] }>("agent.list", {})).agents.find(
					(a) => a.agentId === "pw_sigkill",
				)!;
				expect(afterPrewarmKill.runState).toBe("hibernated");
				expect(afterPrewarmKill.exited).toBeUndefined();
				expect(
					c.inbox.messages.filter(
						(m) => m.type === "agent.event" && m.agentId === "pw_sigkill" && (m.event as Record<string, unknown>).type === "host_exit",
					),
				).toHaveLength(0);

				// Case C: Prewarm -> promoted by real `agent.command` -> SIGKILL now emits `host_exit` and `runState: "interrupted"`!
				expect(await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "pw_sigkill" })).toEqual({
					status: "hydrating",
					agentId: "pw_sigkill",
				});
				await until(() => daemon.agents.liveCount === 1 && daemon.agents.hydratingCount === 0, 5_000, "pw_sigkill warm again");
				await c.request("agent.command", {
					agentId: "pw_sigkill",
					command: { type: "prompt", message: "promote me" },
				});
				const promotedInfo = (await c.request<{ agents: AgentInfo[] }>("agent.list", {})).agents.find(
					(a) => a.agentId === "pw_sigkill",
				)!;
				process.kill(promotedInfo.pid!, "SIGKILL");
				await c.inbox.waitFor(
					(m) => m.type === "agent.event" && m.agentId === "pw_sigkill" && (m.event as Record<string, unknown>).type === "host_exit",
					5_000,
					"promoted host_exit",
				);
				const afterPromotedKill = (await c.request<{ agents: AgentInfo[] }>("agent.list", {})).agents.find(
					(a) => a.agentId === "pw_sigkill",
				)!;
				expect(afterPromotedKill.runState).toBe("interrupted");
			} finally {
				await daemon.shutdown();
				home.cleanup();
				workspace.cleanup();
			}
		} finally {
			workerDir.cleanup();
		}
	}, 20_000);
});
