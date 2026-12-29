/**
 * What a restart of the daemon says about the agents it cut off: running or waiting for the owner becomes
 * `interrupted` with when and what, finished stays `hibernated`, and an open tool call is never run again by itself.
 */
import { fork } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "@pika/protocol/protocol";
import { openToolCalls, toolsLine, waitingLine } from "../src/cut-off.ts";
import { openNodeDb } from "../src/node-db.ts";
import { relayFrom } from "./fixtures/relay-wake.ts";
import {
	createDaemonTestEnv, Inbox, innerClient, MOCK_AGENT_WORKER, REAL_AGENT_WORKER, ROOT, seedSessionRows, tempHome, until, writeJsonl,
	type DaemonTestEnv, type InnerClient,
} from "./support.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

function createEnv(options: Parameters<typeof createDaemonTestEnv>[0] = {}): DaemonTestEnv {
	const env = createDaemonTestEnv({
		...options,
		agentOptions: { memoryProvider: () => ({ free: 8 * 1024 ** 3, total: 16 * 1024 ** 3 }), ...options.agentOptions },
	});
	cleanups.push(() => env.cleanup());
	return env;
}

async function spawnAgent(c: InnerClient, cwd: string, name: string, prompt?: string): Promise<AgentInfo> {
	const { agent } = await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd }, name });
	if (prompt) await c.request("agent.command", { agentId: agent.agentId, command: { type: "prompt", message: prompt } });
	return agent;
}

const listed = async (c: InnerClient): Promise<Record<string, AgentInfo>> => {
	const { agents } = await c.request<{ agents: AgentInfo[] }>("agent.list", { includeArchived: true });
	return Object.fromEntries(agents.map((agent) => [agent.name ?? agent.agentId, agent]));
};
const states = (agents: Record<string, AgentInfo>) => Object.fromEntries(Object.entries(agents).map(([name, agent]) => [name, agent.runState]));

/** One running, one with an open tool call that waits for a yes, one finished. */
async function spawnThree(c: InnerClient, cwd: string): Promise<void> {
	await spawnAgent(c, cwd, "running", "STAY_RUNNING");
	await spawnAgent(c, cwd, "waiting", "HANG_WITH_TOOL_CALL tc-1");
	await spawnAgent(c, cwd, "finished", "hello");
}
const CUT_OFF = { running: "interrupted", waiting: "interrupted", finished: "hibernated" };

const lines = (agents: Record<string, AgentInfo>) =>
	Object.fromEntries(Object.entries(agents).map(([name, agent]) => [name, agent.interruptedByRestart?.doing]));
const CUT_OFF_LINES = { running: "Working on an answer", waiting: "Waiting for your approval: Approve tool", finished: undefined };

/** A turn whose last step is a tool call without a result. */
const openCall = (sessionId: string, cwd: string, command: string) => [
	{ type: "session", version: 3, id: sessionId, timestamp: "2026-12-01T10:00:00.000Z", cwd },
	{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-01T10:00:01.000Z", message: { role: "user", content: "go", timestamp: 1 } },
	{
		type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-01T10:00:02.000Z",
		message: {
			role: "assistant", content: [{ type: "toolCall", id: "tc-open", name: "bash", arguments: { command } }], timestamp: 2,
			api: "pika-host-faux-api", provider: "pika-host-faux", model: "test", stopReason: "toolUse",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		},
	},
];

describe("agents cut off by a restart of the daemon", () => {
	it("are interrupted after a clean stop, with when and what, and nothing left to answer", async () => {
		const env = createEnv();
		const before = env.connect("admin");
		await spawnThree(before, env.workspace.dir);
		const stoppedAt = Date.now();
		await env.daemon.shutdown();
		// The page hears it before the connection goes, and never that the task sleeps.
		const told = before.inbox.messages.filter((m) => m.type === "agent.status").map((m) => m.agent as AgentInfo);
		expect(told.filter((agent) => agent.name === "running").at(-1)?.runState).toBe("interrupted");

		env.restart();
		const c = env.connect("admin");
		const agents = await listed(c);
		expect(states(agents)).toEqual(CUT_OFF);
		expect(lines(agents)).toEqual(CUT_OFF_LINES);
		expect(agents.running!.interruptedByRestart!.at).toBeGreaterThanOrEqual(stoppedAt);
		expect(agents.waiting!.pendingRequests).toEqual([]);
		const late = await c.requestError("agent.respond", { agentId: agents.waiting!.agentId, requestId: "pending-before-crash", response: { confirmed: true } });
		expect(late.code).toBe("not_found");

		// The same interruption after one more restart: one alert is enough.
		await env.daemon.shutdown();
		env.restart();
		expect((await listed(env.connect("admin"))).running!.interruptedByRestart).toEqual(agents.running!.interruptedByRestart);
	});

	it("are interrupted after a SIGKILL of the daemon", async () => {
		const env = createEnv();
		await env.daemon.shutdown();
		const child = fork(join(ROOT, "tests/fixtures/killable-daemon.ts"), [env.home.home, MOCK_AGENT_WORKER], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
		cleanups.push(() => void child.kill("SIGKILL"));
		const inbox = new Inbox();
		child.on("message", (message) => inbox.push(message as never));
		await spawnThree(innerClient(inbox, (message) => void child.send(message), () => {}), env.workspace.dir);
		const gone = new Promise((resolve) => child.once("exit", resolve));
		child.kill("SIGKILL");
		await gone;
		const goneAt = Date.now();
		env.restart();
		const agents = await listed(env.connect("admin"));
		expect(states(agents)).toEqual(CUT_OFF);
		expect(lines(agents)).toEqual(CUT_OFF_LINES);
		expect(agents.waiting!.pendingRequests).toEqual([]);
		expect(agents.running!.interruptedByRestart!.at).toBeLessThanOrEqual(goneAt);
		// Nothing is written on load (a second daemon may only look), so a second start must read the same time.
		env.restart();
		expect((await listed(env.connect("admin"))).running!.interruptedByRestart).toEqual(agents.running!.interruptedByRestart);
	});

	it("also when they were queued, asked a question, or only had work in the background", async () => {
		const env = createEnv({
			beforeDaemon: (home, workspace) => seedSessionRows(home, [
				...["queued", "waiting_input", "idle", "interrupted"].map((runState) => ({ agentId: runState, name: runState, cwd: workspace.dir, runState })),
			]),
		});
		expect(lines(await listed(env.connect("admin")))).toEqual({
			queued: "Waiting for its turn to start", waiting_input: "Waiting for your answer", idle: undefined, interrupted: undefined,
		});
		const c = env.connect("admin");
		await spawnAgent(c, env.workspace.dir, "background", "SET_DESCENDANTS 2");
		await env.daemon.shutdown();
		env.restart();
		const { background } = await listed(env.connect("admin"));
		expect([background!.runState, background!.interruptedByRestart?.doing]).toEqual(["interrupted", "Working in the background"]);
	});

	it("cleanly skips legacy v1 kind='bot' session rows on startup without crashing", async () => {
		const env = createEnv({
			beforeDaemon: (home, workspace) => seedSessionRows(home, [
				{
					agentId: "legacy-bot-schedule",
					name: "legacy-bot-schedule",
					kind: "bot",
					botId: "bot-1",
					botTriggerKind: "schedule",
					botPermissionMode: "read-only",
					cwd: workspace.dir,
					runState: "running",
				},
				{
					agentId: "legacy-bot-chat",
					name: "legacy-bot-chat",
					kind: "bot",
					botId: "bot-1",
					botTriggerKind: "chat",
					botPermissionMode: "read-only",
					cwd: workspace.dir,
					runState: "running",
				},
				{
					agentId: "real-agent",
					name: "real-agent",
					kind: "agent",
					cwd: workspace.dir,
					runState: "running",
				},
			]),
		});
		expect(states(await listed(env.connect("admin")))).toEqual({ "real-agent": "interrupted" });
	});

	it("never runs an open tool call again: typing leaves it interrupted, and Continue goes on after it", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		const file = join(home.agentSessions, "sess_open.jsonl");
		const env = createEnv({
			home,
			beforeDaemon: (_home, workspace) => {
				writeJsonl(file, openCall("sess_open", workspace.dir, `touch ${join(workspace.dir, "ran-again")}`));
				utimesSync(file, new Date(5_000_000), new Date(5_000_000));
				seedSessionRows(home, [{
					agentId: "open", name: "open", sessionId: "sess_open", sessionFile: file, leafId: "a1", cwd: workspace.dir,
					provider: "pika-host-faux", model: "test", runState: "running", createdAt: 1_000, updatedAt: 1_000,
				}]);
			},
			agentOptions: { workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: true },
		});
		const c = env.connect("admin");
		const { open } = await listed(c);
		expect(open).toMatchObject({ runState: "interrupted", interruptedByRestart: { at: 5_000_000, doing: "Running bash" } });
		expect(await c.request("agent.prewarm", { agentId: "open" })).toMatchObject({ status: "skipped_state" });
		await c.request("agent.attach", { agentId: "open" });
		expect(env.daemon.agents.liveCount).toBe(0);
		expect(statSync(file).mtimeMs).toBe(5_000_000);

		// A message of another agent starts a worker: the call gets an error as its result, and the notice stays.
		await env.daemon.agents.wakeSession("sess_open");
		expect(env.daemon.agents.liveCount).toBe(1);
		expect((await listed(c)).open).toMatchObject({ runState: "interrupted", interruptedByRestart: { at: 5_000_000, doing: "Running bash" } });
		expect(existsSync(join(env.workspace.dir, "ran-again"))).toBe(false);

		await c.request("agent.command", { agentId: "open", command: { type: "prompt", message: "Continue" } });
		await until(async () => (await listed(c)).open!.runState === "idle" && readFileSync(file, "utf8").includes("faux reply"), 20_000, "the answer");
		expect((await listed(c)).open!.interruptedByRestart).toBeUndefined();
		const messages = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((entry) => entry.type === "message").map((entry) => entry.message).filter((m) => m.role !== "system");
		expect(messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "toolResult", "user", "assistant"]);
		expect(messages[2]).toMatchObject({ toolCallId: "tc-open", isError: true });
		expect(existsSync(join(env.workspace.dir, "ran-again"))).toBe(false);
	}, 40_000);

	it("survives a rollback: an older build keeps the column, and what it changed makes the note stale", async () => {
		const env = createEnv();
		await spawnThree(env.connect("admin"), env.workspace.dir);
		await env.daemon.shutdown();
		const db = openNodeDb(env.home.db);
		// What v0.9.1 writes when one continues an agent: it names its own columns only, and its worker then crashes.
		db.prepare("UPDATE sessions SET run_state = 'interrupted', generation = generation + 2 WHERE name = 'running'").run();
		// And when it renames one that it shows as interrupted.
		db.prepare("UPDATE sessions SET updated_at = updated_at + 1 WHERE name = 'waiting'").run();
		db.close();
		env.restart();
		const agents = await listed(env.connect("admin"));
		expect(states(agents)).toEqual(CUT_OFF);
		expect(lines(agents)).toEqual({ ...CUT_OFF_LINES, running: undefined });
	});

	it("adds the column to the database of an older build", () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		const old = openNodeDb(home.db);
		old.exec("ALTER TABLE sessions DROP COLUMN activity_json");
		old.close();
		const db = openNodeDb(home.db);
		expect(db.prepare("SELECT name FROM pragma_table_info('sessions') WHERE name = 'activity_json'").all()).toHaveLength(1);
		expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
		db.close();
	});
});

describe("the notice of an interruption", () => {
	const HOUR = 3_600_000;
	const at = Date.now() - 5 * HOUR;
	const envWith = (...names: string[]) => createEnv({
		beforeDaemon: (home, workspace) => seedSessionRows(home, names.map((name) => ({
			agentId: name, name, sessionId: `sess_${name}`, cwd: workspace.dir, runState: "waiting_approval", createdAt: at, updatedAt: at,
		}))),
	});
	const one = async (env: DaemonTestEnv, name = "a"): Promise<AgentInfo> => (await listed(env.connect("admin")))[name]!;
	const NOTICE = { runState: "interrupted", interruptedByRestart: { at, doing: "Waiting for your approval" } };
	const seen = async (env: DaemonTestEnv, state: string) => until(async () => (await one(env)).runState === state, 5_000, state);

	it("comes back after another agent woke it: at rest, asleep, after a stop and a crash of the worker", async () => {
		const env = envWith("a");
		expect(await one(env)).toMatchObject(NOTICE);
		const first = (await one(env)).interruptedByRestart;
		const relay = relayFrom(env.daemon);

		await relay("sess_a", "STAY_RUNNING");
		await seen(env, "running");
		expect((await one(env)).interruptedByRestart).toBeUndefined();
		await relay("sess_a", "TRIGGER_CONFIRM ask-1");
		await seen(env, "waiting_approval");
		const c = env.connect("admin");
		await c.request("agent.respond", { agentId: "a", requestId: "ask-1", response: { confirmed: true } });
		await seen(env, "interrupted");
		expect((await one(env)).interruptedByRestart).toEqual(first);
		expect((await c.request<{ runState: string }>("agent.attach", { agentId: "a" })).runState).toBe("interrupted");

		await env.daemon.agents.hibernateWorker("a");
		expect(env.daemon.agents.liveCount).toBe(0);
		expect((await one(env)).interruptedByRestart).toEqual(first);
		await env.daemon.shutdown();
		env.restart();
		expect((await one(env)).interruptedByRestart).toEqual(first);

		await relayFrom(env.daemon)("sess_a", "STAY_RUNNING");
		await seen(env, "running");
		process.kill((await one(env)).pid!, "SIGKILL");
		await seen(env, "interrupted");
		expect((await one(env)).interruptedByRestart).toEqual(first);
		env.restart();
		expect((await one(env)).interruptedByRestart).toEqual(first);
	});

	it("is a new one when a clean stop cuts off the work that the other agent asked for", async () => {
		const env = envWith("a", "b");
		const first = (await one(env)).interruptedByRestart!;
		await relayFrom(env.daemon)("sess_a", "STAY_RUNNING");
		await seen(env, "running");
		await env.daemon.shutdown();
		env.restart();
		const again = (await one(env)).interruptedByRestart!;
		expect(again.at).toBeGreaterThan(first.at);
		expect(again.doing).toBe("Working on an answer");
		expect(again.restart!.id).not.toBe(first.restart!.id);
		expect((await one(env, "b")).interruptedByRestart).toEqual(first);
	});

	it("is the old one or a new one after a SIGKILL, by whether the agent worked", async () => {
		const env = envWith("a", "b");
		const first = (await one(env)).interruptedByRestart!;
		await env.daemon.shutdown();
		const child = fork(join(ROOT, "tests/fixtures/killable-daemon.ts"), [env.home.home, MOCK_AGENT_WORKER], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
		cleanups.push(() => void child.kill("SIGKILL"));
		const inbox = new Inbox();
		child.on("message", (message) => inbox.push(message as never));
		const c = innerClient(inbox, (message) => void child.send(message), () => {});
		child.send({ type: "test.relay", sessionId: "sess_a", text: "STAY_RUNNING" });
		child.send({ type: "test.relay", sessionId: "sess_b", text: "hello" });
		await until(async () => {
			const agents = await listed(c);
			return agents.a!.runState === "running" && agents.b!.pid !== undefined && agents.b!.leafId !== null;
		}, 8_000, "the woken agents");
		expect((await listed(c)).b!.interruptedByRestart).toEqual(first);
		const gone = new Promise((resolve) => child.once("exit", resolve));
		child.kill("SIGKILL");
		await gone;
		env.restart();
		const again = (await one(env)).interruptedByRestart!;
		expect(again.at).toBeGreaterThan(first.at);
		expect(again.restart!.id).not.toBe(first.restart!.id);
		expect((await one(env, "b")).interruptedByRestart).toEqual(first);
	});

	it("ends with what the owner writes, not with a setting, a stop, a resume or a prompt that did not arrive", async () => {
		const env = envWith("a", "b", "c");
		const c = env.connect("admin");
		const first = (await one(env)).interruptedByRestart;
		await c.request("agent.command", { agentId: "a", command: { type: "set_thinking_level", level: "high" } });
		await c.request("agent.command", { agentId: "a", command: { type: "abort" } });
		await c.request("agent.resume", { sessionId: "sess_a" });
		expect((await one(env)).interruptedByRestart).toEqual(first);
		for (const [agentId, command] of [
			["a", { type: "prompt", message: "Continue" }], ["b", { type: "steer", message: "go on" }], ["c", { type: "follow_up", message: "go on" }],
		] as const) {
			await c.request("agent.command", { agentId, command });
			expect((await one(env, agentId)).interruptedByRestart).toBeUndefined();
			expect((await one(env, agentId)).runState).toBe("idle");
		}
		await env.daemon.shutdown();
		env.restart();
		expect(states(await listed(env.connect("admin")))).toEqual({ a: "hibernated", b: "hibernated", c: "hibernated" });
	});

	it("ends with a new session once that has begun, not with a fork or compact", async () => {
		const env = envWith("a");
		const c = env.connect("admin");
		const first = (await one(env)).interruptedByRestart;
		for (const command of [{ type: "new_session", parentSession: "REFUSED_BY_AN_EXTENSION" }, { type: "compact" }, { type: "fork", entryId: "e1" }]) {
			await c.request("agent.command", { agentId: "a", command });
			expect((await one(env)).interruptedByRestart).toEqual(first);
		}
		const { agent } = await c.request<{ agent: AgentInfo }>("agent.command", { agentId: "a", command: { type: "new_session" } });
		expect([agent.runState, agent.interruptedByRestart]).toEqual(["idle", undefined]);
		await until(() => (c.inbox.messages.filter((m) => m.type === "agent.status").at(-1)!.agent as AgentInfo).runState === "idle", 2_000, "the other windows");
		env.restart();
		expect(await one(env)).toMatchObject({ runState: "hibernated" });
		expect((await one(env)).interruptedByRestart).toBeUndefined();
	});

	it("stays when the prompt of the owner could not be given to a worker", async () => {
		const env = createEnv({
			beforeDaemon: (home, workspace) => seedSessionRows(home, [{ agentId: "a", name: "a", cwd: workspace.dir, runState: "running", updatedAt: at }]),
			agentOptions: { workerPath: "/nonexistent/worker.mjs" },
		});
		const c = env.connect("admin");
		const first = (await one(env)).interruptedByRestart;
		await c.requestError("agent.command", { agentId: "a", command: { type: "prompt", message: "Continue" } });
		expect(await one(env)).toMatchObject({ runState: "interrupted", interruptedByRestart: first });
	});

	it("goes with Dismiss: no worker starts, other windows see it, and it stays gone", async () => {
		const env = envWith("a");
		const other = env.connect("member");
		const c = env.connect("member");
		const { agent } = await c.request<{ agent: AgentInfo }>("agent.dismiss_interruption", { agentId: "a" });
		expect(agent.runState).toBe("hibernated");
		expect(agent.interruptedByRestart).toBeUndefined();
		expect(env.daemon.agents.liveCount).toBe(0);
		expect((other.inbox.messages.filter((m) => m.type === "agent.status").at(-1)!.agent as AgentInfo).runState).toBe("hibernated");
		// A second window that dismisses it, too, is no error.
		await other.request("agent.dismiss_interruption", { agentId: "a" });
		await env.daemon.shutdown();
		env.restart();
		expect(await one(env)).toMatchObject({ runState: "hibernated" });
		expect((await one(env)).interruptedByRestart).toBeUndefined();
	});

	it("names its restart and how many agents that cut off, the same for each and after one more start", async () => {
		const env = envWith("a", "b", "c", "d");
		const agents = Object.values(await listed(env.connect("admin")));
		const restarts = agents.map((agent) => agent.interruptedByRestart!.restart!);
		expect(restarts[0]!.agents).toBe(4);
		for (const restart of restarts) expect(restart).toEqual(restarts[0]);
		// As after a second SIGKILL: what the owner was told is on the disk.
		env.restart();
		expect((await one(env, "d")).interruptedByRestart!.restart).toEqual(restarts[0]);
	});
});

describe("the line that says what an agent was doing", () => {
	it("names the open tools only, also behind a half written last line and in a long file", () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		const file = join(home.home, "s.jsonl");
		const call = (id: string, name: string) => ({ type: "toolCall", id, name, arguments: { command: "echo SECRET" } });
		const long = { type: "message", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(2 * 1024 * 1024) }] } };
		const calls = { type: "message", message: { role: "assistant", content: [call("1", "read"), call("2", "bash"), call("3", "edit")] } };
		const result = { type: "message", message: { role: "toolResult", toolCallId: "1" } };
		writeJsonl(file, [long, calls, result]);
		appendFileSync(file, '{"type":"mess');
		expect(openToolCalls(file)).toEqual(["bash", "edit"]);
		expect(toolsLine(openToolCalls(file))).toBe("Running bash and 1 more");
		writeJsonl(file, [calls, { type: "message", message: { role: "user", content: "next" } }]);
		expect(toolsLine(openToolCalls(file))).toBeUndefined();
	});

	it("keeps a title to one short line without secrets", () => {
		const ask = (title: string) => waitingLine({ id: "r", method: "input", title, createdAt: 1 });
		expect(ask("Use token=abcdefgh12345\nfor \x1b[31mthis?")).toBe("Waiting for your answer: Use token=[REDACTED] for this?");
		expect(ask("y".repeat(500))).toHaveLength("Waiting for your answer: ".length + 120);
	});
});
