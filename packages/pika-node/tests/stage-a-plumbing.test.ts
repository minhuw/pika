/**
 * Stage A node plumbing: AgentInfo face slots (persisted, least-used per project), subagent counts
 * (orchestration bridge only, cleared on worker exit), compactAgentInfo lightweight telemetry, and
 * telemetry-summary persistence of recent/compactions/models.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { utf8Length, type AgentInfo } from "@pika/protocol/protocol";
import { computeSubagents } from "../src/agent-host.ts";
import { compactAgentInfo } from "../src/agent.ts";
import { openNodeDb } from "../src/node-db.ts";
import type { AgentHostContext } from "@pika/agent-modules/host-context";
import { createDaemonTestEnv, seedSessionRows, tempWorkspace, until } from "./support.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

const baseAgent = (overrides: Partial<AgentInfo> = {}): AgentInfo => ({
	agentId: "a1",
	sessionId: "sess-1",
	rootSessionId: "sess-1",
	cwd: "/work/repo",
	runState: "idle",
	archived: false,
	pinned: false,
	generation: 1,
	leafId: null,
	pendingRequests: [],
	...overrides,
});

describe("compactAgentInfo", () => {
	it("keeps lightweight recent/context/usage/compactions/models telemetry before dropping it wholesale", () => {
		const recent = [{ kind: "edit", what: "AgentRail.tsx", at: 1_000, n: 2 }];
		const models = ["claude-opus-5", "gpt-6"];
		const usage = { input: 100, output: 20, thinking: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 120 };
		const contextBreakdown = {
			window: 200_000,
			systemPrompt: 1,
			toolDefinitions: 1,
			userMessages: 1,
			assistantText: 1,
			toolCalls: 1,
			toolResults: 1,
			thinking: 1,
		};
		const info = baseAgent({
			telemetry: {
				turns: Array.from({ length: 20 }, (_, i) => ({
					id: `t${i}`,
					turnIndex: i,
					ttftMs: 0,
					thinkingMs: 0,
					outputMs: 0,
					toolMs: 0,
					toolCount: 0,
					detail: "D".repeat(2_000),
				})),
				recent,
				usage,
				contextBreakdown,
				compactions: 3,
				models,
			},
		});
		const maxBytes = 2_000;
		expect(utf8Length(JSON.stringify(info))).toBeGreaterThan(maxBytes);
		const compacted = compactAgentInfo(info, maxBytes);
		expect(utf8Length(JSON.stringify(compacted))).toBeLessThanOrEqual(maxBytes);
		expect(compacted.telemetry).toEqual({ recent, usage, contextBreakdown, compactions: 3, models });
		expect(compacted.telemetry?.turns).toBeUndefined();
	});

	it("falls back to dropping telemetry wholesale and preserves face/subagents", () => {
		const info = baseAgent({
			face: 7,
			subagents: 2,
			telemetry: { turns: [{ id: "t", turnIndex: 0, ttftMs: 0, thinkingMs: 0, outputMs: 0, toolMs: 0, toolCount: 0, detail: "x".repeat(500) }] },
			projectName: "P".repeat(400),
		});
		const compacted = compactAgentInfo(info, 400);
		expect(utf8Length(JSON.stringify(compacted))).toBeLessThanOrEqual(400);
		expect(compacted.telemetry).toBeUndefined();
		expect(compacted.face).toBe(7);
		expect(compacted.subagents).toBe(2);
	});
});

describe("computeSubagents", () => {
	it("reads only orchestrationBridge.countActive(sessionId), not activeDescendants or goal mode", () => {
		const host = {
			activeDescendants: { readTotal: () => 5 },
			sessionModes: { read: () => ["goal"] },
			orchestrationBridge: { countActive: vi.fn(() => 2) },
		} as unknown as AgentHostContext;
		expect(computeSubagents(host, "sess-1")).toBe(2);
		expect(host.orchestrationBridge!.countActive).toHaveBeenCalledWith("sess-1");
		const zero = { ...host, orchestrationBridge: { countActive: () => 0 } } as unknown as AgentHostContext;
		expect(computeSubagents(zero, "sess-1")).toBe(0);
		const missing = { ...host, orchestrationBridge: undefined } as unknown as AgentHostContext;
		expect(computeSubagents(missing, "sess-1")).toBe(0);
		const throwing = { ...host, orchestrationBridge: { countActive: () => { throw new Error("boom"); } } } as unknown as AgentHostContext;
		expect(computeSubagents(throwing, "sess-1")).toBe(0);
	});
});

describe("face slots and subagents through the daemon", () => {
	it("assigns least-used face slots per project, persists them across restart, and leaves older sessions without one", async () => {
		const env = createDaemonTestEnv();
		cleanups.push(() => env.cleanup());
		const other = tempWorkspace();
		cleanups.push(() => other.cleanup());
		const c = env.connect("admin");
		const spawn = async (cwd: string, name: string) =>
			(await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd }, name })).agent;
		const a = await spawn(env.workspace.dir, "a");
		const b = await spawn(env.workspace.dir, "b");
		const c2 = await spawn(env.workspace.dir, "c");
		const d = await spawn(other.dir, "d");
		expect([a.face, b.face, c2.face]).toEqual([0, 1, 2]);
		expect(d.face).toBe(0);

		await env.daemon.shutdown();
		env.restart();
		const listed = (await env.connect("admin").request<{ agents: AgentInfo[] }>("agent.list", {})).agents;
		expect(listed.find((agent) => agent.agentId === a.agentId)?.face).toBe(0);
		expect(listed.find((agent) => agent.agentId === b.agentId)?.face).toBe(1);
		expect(listed.find((agent) => agent.agentId === c2.agentId)?.face).toBe(2);
		expect(listed.find((agent) => agent.agentId === d.agentId)?.face).toBe(0);
	});

	it("omits face on older sessions and preserves persisted recent/compactions/models telemetry", async () => {
		const env = createDaemonTestEnv({
			beforeDaemon: (home, workspace) => {
				seedSessionRows(home, [
					{
						agentId: "legacy",
						cwd: workspace.dir,
						telemetrySummary: {
							telemetry: {
								recent: [{ kind: "edit", what: "AgentRail.tsx", at: 1_000, n: 2 }],
								compactions: 1,
								models: ["claude-opus-5", "gpt-6"],
							},
						},
					},
				]);
			},
		});
		cleanups.push(() => env.cleanup());
		const c = env.connect("admin");
		const legacy = (await c.request<{ agents: AgentInfo[] }>("agent.list", { includeArchived: true })).agents.find((a) => a.agentId === "legacy")!;
		expect(legacy.face).toBeUndefined();
		expect(legacy.telemetry).toMatchObject({
			recent: [{ kind: "edit", what: "AgentRail.tsx", at: 1_000, n: 2 }],
			compactions: 1,
			models: ["claude-opus-5", "gpt-6"],
		});
		const fresh = (await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "fresh",
		})).agent;
		expect(fresh.face).toBe(0);
	});

	it("publishes subagents from worker status, updates on change, and clears on worker exit", async () => {
		const env = createDaemonTestEnv();
		cleanups.push(() => env.cleanup());
		const worker = join(env.workspace.dir, "subagents-worker.mjs");
		writeFileSync(
			worker,
			`import { writeFileSync } from "node:fs";
import { join } from "node:path";
let leafId = null, sessionFile = "";
const send = (m, cb) => typeof process.send === "function" && process.connected ? process.send(m, undefined, undefined, cb) : cb?.();
process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "init") {
		sessionFile = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		send({ type: "ready", sessionId: msg.sessionId, sessionFile, leafId: null, provider: "mock", model: "mock-1", tools: [], chdirDisabled: true, subagents: 0 });
		return;
	}
	if (msg.type === "command") {
		const text = msg.command && msg.command.type === "prompt" ? msg.command.message : "";
		if (text === "go") send({ type: "status", runState: "idle", leafId, subagents: 2 });
		else if (text === "clear") send({ type: "status", runState: "idle", leafId, subagents: 0 });
		send({ type: "command_reply", reqId: msg.reqId, ok: true, data: {} });
		return;
	}
	if (msg.type === "hibernate" || msg.type === "shutdown") send({ type: "hibernating" }, () => process.exit(0));
});
`,
		);
		await env.daemon.shutdown();
		env.restart({ agentOptions: { workerPath: worker } });
		const c = env.connect("admin");
		const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "sub",
		});
		const listed = async () => (await c.request<{ agents: AgentInfo[] }>("agent.list", {})).agents.find((item) => item.agentId === agent.agentId)!;
		expect((await listed()).subagents).toBe(0);
		const status2 = c.inbox.waitFor(
			(m) => m.type === "agent.status" && (m.agent as AgentInfo).agentId === agent.agentId && (m.agent as AgentInfo).subagents === 2,
			5_000,
			"subagents=2 status",
		);
		await c.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "go" } });
		await status2;
		expect((await listed()).subagents).toBe(2);
		const status0 = c.inbox.waitFor(
			(m) => m.type === "agent.status" && (m.agent as AgentInfo).agentId === agent.agentId && (m.agent as AgentInfo).subagents === 0,
			5_000,
			"subagents=0 status",
		);
		await c.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "clear" } });
		await status0;
		expect((await listed()).subagents).toBe(0);
		await env.daemon.shutdown();
		env.restart({ agentOptions: { workerPath: worker } });
		expect((await env.connect("admin").request<{ agents: AgentInfo[] }>("agent.list", {})).agents.find((item) => item.agentId === agent.agentId)?.subagents).toBeUndefined();
	});
});

describe("Stage A blind review regressions", () => {
	it("strips live:true from persisted and reloaded telemetry after an unexpected worker crash", async () => {
		const env = createDaemonTestEnv();
		cleanups.push(() => env.cleanup());
		const worker = join(env.workspace.dir, "crash-worker.mjs");
		writeFileSync(
			worker,
			`import { writeFileSync } from "node:fs";
import { join } from "node:path";
const send = (m, cb) => typeof process.send === "function" && process.connected ? process.send(m, undefined, undefined, cb) : cb?.();
process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "init") {
		const sessionFile = join(msg.sessionDir, msg.sessionId + ".jsonl");
		writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd }) + "\\n");
		send({ type: "ready", sessionId: msg.sessionId, sessionFile, leafId: null, provider: "mock", model: "mock-1", tools: [], chdirDisabled: true });
		return;
	}
	if (msg.type === "command") {
		send({ type: "telemetry", telemetry: { recent: [{ kind: "run", what: "pnpm lint", at: 1000, live: true }], compactions: 2, models: ["mock-1", "mock-2"] } });
		send({ type: "command_reply", reqId: msg.reqId, ok: true, data: {} });
		setTimeout(() => process.exit(1), 20);
		return;
	}
	if (msg.type === "hibernate" || msg.type === "shutdown") send({ type: "hibernating" }, () => process.exit(0));
});
`,
		);
		await env.daemon.shutdown();
		env.restart({ agentOptions: { workerPath: worker } });
		const c = env.connect("admin");
		const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "crashy",
		});
		await c.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: "crash" } });
		const list = async () => (await env.connect("admin").request<{ agents: AgentInfo[] }>("agent.list", { includeArchived: true })).agents.find((a) => a.agentId === agent.agentId)!;
		await until(async () => (await list()).runState === "interrupted", 5_000, "worker crash interruption");
		const db = openNodeDb(env.home.db);
		try {
			const row = db.prepare("SELECT telemetry_summary_json FROM sessions WHERE agent_id = ?").get(agent.agentId) as { telemetry_summary_json?: string | null };
			expect(row.telemetry_summary_json).toBeTruthy();
			expect(row.telemetry_summary_json).not.toContain('"live":true');
			const persisted = JSON.parse(row.telemetry_summary_json!) as { telemetry?: { recent?: Array<{ live?: boolean; what?: string }>; compactions?: number; models?: string[] } };
			expect(persisted.telemetry?.recent?.[0]).toEqual({ kind: "run", what: "pnpm lint", at: 1_000 });
			expect(persisted.telemetry?.compactions).toBe(2);
			expect(persisted.telemetry?.models).toEqual(["mock-1", "mock-2"]);
		} finally {
			db.close();
		}
		const crashed = await list();
		expect(crashed.telemetry?.recent?.some((step) => step.live === true)).toBe(false);
		await env.daemon.shutdown();
		env.restart({ agentOptions: { workerPath: worker } });
		const reloaded = (await env.connect("admin").request<{ agents: AgentInfo[] }>("agent.list", { includeArchived: true })).agents.find((a) => a.agentId === agent.agentId)!;
		expect(reloaded.telemetry?.recent?.some((step) => step.live === true)).toBe(false);
		expect(reloaded.telemetry?.recent?.[0]).toMatchObject({ kind: "run", what: "pnpm lint" });
		expect(reloaded.telemetry?.compactions).toBe(2);
	});

	it("does not carry telemetry from one linked session to another on agent.resume", async () => {
		const env = createDaemonTestEnv({
			beforeDaemon: (home, workspace) => {
				const fileA = join(home.agentSessions, "sess-linked-a.jsonl");
				const fileB = join(home.agentSessions, "sess-linked-b.jsonl");
				writeFileSync(fileA, `${JSON.stringify({ type: "session", version: 3, id: "sess-linked-a", cwd: workspace.dir })}\n`);
				writeFileSync(fileB, `${JSON.stringify({ type: "session", version: 3, id: "sess-linked-b", cwd: workspace.dir })}\n`);
				seedSessionRows(home, [
					{
						agentId: "linked",
						sessionId: "sess-linked-a",
						sessionIds: ["sess-linked-a", "sess-linked-b"],
						sessionFile: fileA,
						cwd: workspace.dir,
						telemetrySummary: {
							telemetry: {
								recent: [{ kind: "edit", what: "a.ts", at: 1_000 }],
								compactions: 2,
								models: ["model-a"],
							},
						},
					},
				]);
				const db = openNodeDb(home.db);
				try {
					db.prepare("UPDATE session_index SET session_file = ? WHERE session_id = ?").run(fileB, "sess-linked-b");
				} finally {
					db.close();
				}
			},
		});
		cleanups.push(() => env.cleanup());
		const c = env.connect("admin");
		const before = (await c.request<{ agents: AgentInfo[] }>("agent.list", {})).agents.find((a) => a.agentId === "linked")!;
		expect(before.telemetry).toMatchObject({ compactions: 2, models: ["model-a"] });
		const { agent } = await c.request<{ agent: AgentInfo }>("agent.resume", { sessionId: "sess-linked-b" });
		expect(agent.sessionId).toBe("sess-linked-b");
		expect(agent.telemetry?.recent).toBeUndefined();
		expect(agent.telemetry?.compactions).toBeUndefined();
		expect(agent.telemetry?.models).toBeUndefined();
		await env.daemon.shutdown();
		env.restart();
		const after = (await env.connect("admin").request<{ agents: AgentInfo[] }>("agent.list", {})).agents.find((a) => a.agentId === "linked")!;
		expect(after.sessionId).toBe("sess-linked-b");
		expect(after.telemetry?.recent).toBeUndefined();
		expect(after.telemetry?.models).toBeUndefined();
	});

	it("updates telemetry.models when switching model on a hibernated agent and persists it", async () => {
		const env = createDaemonTestEnv({
			beforeDaemon: (home, workspace) => {
				seedSessionRows(home, [
					{
						agentId: "hib-model",
						cwd: workspace.dir,
						provider: "anthropic",
						model: "old-model",
						runState: "hibernated",
						telemetrySummary: {
							telemetry: {
								recent: [{ kind: "edit", what: "a.ts", at: 1_000 }],
								compactions: 1,
								models: ["old-model", "older-model"],
							},
						},
					},
				]);
			},
		});
		cleanups.push(() => env.cleanup());
		const c = env.connect("admin");
		const switched = await c.request<{ agent: AgentInfo }>("agent.command", {
			agentId: "hib-model",
			command: { type: "set_model", provider: "openai", modelId: "new-model" },
		});
		expect(switched.agent.model).toBe("new-model");
		expect(switched.agent.telemetry?.models).toEqual(["new-model", "old-model", "older-model"]);
		expect(switched.agent.telemetry?.recent).toEqual([{ kind: "edit", what: "a.ts", at: 1_000 }]);
		expect(switched.agent.telemetry?.compactions).toBe(1);
		await env.daemon.shutdown();
		env.restart();
		const persisted = (await env.connect("admin").request<{ agents: AgentInfo[] }>("agent.list", {})).agents.find((a) => a.agentId === "hib-model")!;
		expect(persisted.model).toBe("new-model");
		expect(persisted.telemetry?.models).toEqual(["new-model", "old-model", "older-model"]);
		const back = await env.connect("admin").request<{ agent: AgentInfo }>("agent.command", {
			agentId: "hib-model",
			command: { type: "set_model", provider: "anthropic", modelId: "old-model" },
		});
		expect(back.agent.telemetry?.models).toEqual(["old-model", "new-model", "older-model"]);
	});
});
