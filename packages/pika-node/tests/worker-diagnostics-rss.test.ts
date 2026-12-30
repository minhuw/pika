/**
 * Regression suite for live worker RSS reporting in `node.diagnostics` (Defect #9):
 * - Real `agent-host` workers report non-zero `rssBytes` and `heapUsedBytes` immediately on
 *   `ready` AND refresh live stats over IPC `stats.query` during `node.diagnostics`.
 * - If a live worker does not answer IPC `stats.query` (e.g., wedged/stalled event loop or
 *   older/custom worker), `node.diagnostics` stays bounded by a tight timeout and falls back
 *   to POSIX OS RSS sampling by PID (`sampleProcessRssBytes`) so live workers never report `0 B`.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentInfo, NodeDiagnosticsResult } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon } from "../src/daemon.ts";
import { sampleProcessRssBytes } from "../src/diagnostics.ts";
import { ensureDirs } from "../src/paths.ts";
import { connectDaemonPeer, REAL_AGENT_WORKER, tempHome, tempWorkspace } from "./support.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

function writeSilentStatsWorker(dir: string): string {
	const script = join(dir, "silent-stats-worker.mjs");
	writeFileSync(
		script,
		`
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const send = (m, cb) =>
	typeof process.send === "function" && process.connected ? process.send(m, undefined, undefined, cb) : cb?.();

process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "init") {
		const sf = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sf, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		// Deliberately omit rssBytes/heapUsedBytes on ready AND ignore stats.query to simulate a wedged worker.
		send({
			type: "ready",
			sessionId: msg.sessionId,
			sessionFile: sf,
			leafId: null,
			provider: "mock",
			model: "mock-1",
			tools: [],
			chdirDisabled: true,
		});
		return;
	}
	if (msg.type === "stats.query") {
		// Intentionally never reply to test bounded timeout + OS PID RSS fallback.
		return;
	}
	if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" }, () => process.exit(0));
	}
});
`,
		"utf8",
	);
	return script;
}

function writeStatsQueryOnlyWorker(dir: string): string {
	const script = join(dir, "stats-query-only-worker.mjs");
	writeFileSync(
		script,
		`
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const send = (m, cb) =>
	typeof process.send === "function" && process.connected ? process.send(m, undefined, undefined, cb) : cb?.();

process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "init") {
		const sf = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sf, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		// Omit rssBytes on ready so non-zero RSS/heap MUST come from stats.query -> stats.reply.
		send({
			type: "ready",
			sessionId: msg.sessionId,
			sessionFile: sf,
			leafId: null,
			provider: "mock",
			model: "mock-1",
			tools: [],
			chdirDisabled: true,
		});
		return;
	}
	if (msg.type === "stats.query") {
		const mem = process.memoryUsage();
		send({
			type: "stats.reply",
			reqId: msg.reqId,
			rssBytes: mem.rss,
			heapUsedBytes: mem.heapUsed,
			rawSdkDeltas: 0,
			coalescedWsFrames: 0,
			activeOneShotProcesses: 0,
			activeServiceProcesses: 0,
		});
		return;
	}
	if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" }, () => process.exit(0));
	}
});
`,
		"utf8",
	);
	return script;
}

describe("node.diagnostics live worker RSS reporting", () => {
	it("collects live non-zero RSS and heap bytes from real agent-host workers", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		const daemon = new Daemon({
			paths: home,
			agentOptions: {
				workerPath: REAL_AGENT_WORKER,
				injectFauxProvider: true,
				skipAgentModules: true,
			},
			modelsOptions: { env: {} },
		});
		cleanups.push(() => daemon.shutdown());

		const { client } = connectDaemonPeer(daemon);
		cleanups.push(() => client.close());

		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
		});
		expect(agent.pid).toBeGreaterThan(0);

		// Synchronous workerDiagnostics() is already populated on `ready`
		const immediate = daemon.agents.workerDiagnostics().find((w) => w.agentId === agent.agentId);
		expect(immediate).toBeDefined();
		expect(immediate!.pid).toBe(agent.pid);
		expect(immediate!.rssBytes).toBeGreaterThan(0);
		expect(immediate!.heapUsedBytes).toBeGreaterThan(0);

		// Full `node.diagnostics` RPC refreshes live worker stats over IPC and returns valid non-zero RSS
		const diag = await client.request<NodeDiagnosticsResult>("node.diagnostics", { includeLogs: false });
		expect(diag.daemonRssBytes).toBeGreaterThan(0);
		const workerDiag = diag.workers.find((w) => w.agentId === agent.agentId);
		expect(workerDiag).toBeDefined();
		expect(workerDiag!.pid).toBe(agent.pid);
		expect(workerDiag!.rssBytes).toBeGreaterThan(0);
		expect(workerDiag!.heapUsedBytes).toBeGreaterThan(0);
	}, 30_000);

	it("refreshes zero-initialized worker RSS and heap via IPC stats.query during node.diagnostics", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		const workerDir = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
			workerDir.cleanup();
		});
		ensureDirs(home);

		const daemon = new Daemon({
			paths: home,
			agentOptions: {
				workerPath: writeStatsQueryOnlyWorker(workerDir.dir),
				skipAgentModules: true,
			},
			modelsOptions: { env: {} },
		});
		cleanups.push(() => daemon.shutdown());

		const { client } = connectDaemonPeer(daemon);
		cleanups.push(() => client.close());

		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
		});
		expect(daemon.agents.workerDiagnostics().find((w) => w.agentId === agent.agentId)?.rssBytes).toBe(0);

		const diag = await client.request<NodeDiagnosticsResult>("node.diagnostics", { includeLogs: false });
		const workerDiag = diag.workers.find((w) => w.agentId === agent.agentId);
		expect(workerDiag).toBeDefined();
		expect(workerDiag!.pid).toBe(agent.pid);
		expect(workerDiag!.rssBytes).toBeGreaterThan(0);
		expect(workerDiag!.heapUsedBytes).toBeGreaterThan(0);
	}, 20_000);

	it("samples OS RSS safely by PID and recovers non-zero RSS within a bounded timeout when a worker ignores stats.query", async () => {
		if (process.platform === "darwin" || process.platform === "linux") {
			const sampled = await sampleProcessRssBytes(new Set([process.pid, 999_999_999, -1, 0]));
			expect(sampled.get(process.pid)).toBeGreaterThan(0);
			expect(sampled.has(999_999_999)).toBe(false);
			expect(sampled.has(-1)).toBe(false);
			expect(sampled.has(0)).toBe(false);
		}

		const home = tempHome();
		const ws = tempWorkspace();
		const workerDir = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
			workerDir.cleanup();
		});
		ensureDirs(home);

		const daemon = new Daemon({
			paths: home,
			agentOptions: {
				workerPath: writeSilentStatsWorker(workerDir.dir),
				skipAgentModules: true,
			},
			modelsOptions: { env: {} },
		});
		cleanups.push(() => daemon.shutdown());

		const { client } = connectDaemonPeer(daemon);
		cleanups.push(() => client.close());

		const { agent } = await client.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: ws.dir },
		});
		expect(agent.pid).toBeGreaterThan(0);
		// Before diagnostics refresh, our silent worker omitted ready rssBytes so it starts at 0.
		expect(daemon.agents.workerDiagnostics().find((w) => w.agentId === agent.agentId)?.rssBytes).toBe(0);

		const startedAt = Date.now();
		const diag = await client.request<NodeDiagnosticsResult>("node.diagnostics", { includeLogs: false });
		const elapsedMs = Date.now() - startedAt;

		expect(diag.daemonRssBytes).toBeGreaterThan(0);
		// Tight timeout guarantees an unresponsive worker never stalls diagnostics.
		expect(elapsedMs).toBeLessThan(3_000);
		const workerDiag = diag.workers.find((w) => w.agentId === agent.agentId);
		expect(workerDiag).toBeDefined();
		expect(workerDiag!.pid).toBe(agent.pid);
		if (process.platform === "darwin" || process.platform === "linux") {
			expect(workerDiag!.rssBytes).toBeGreaterThan(0);
		}
	}, 20_000);
});
