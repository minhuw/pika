/**
 * Which turns the node counts as finished (`completedTurn`), beside what a restart cut off (`interruptedByRestart`):
 * an open question, an abort and a cut-off are no finished turn, a turn that failed is one with `failedTurn`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fork } from "node:child_process";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "@pika/protocol/protocol";
import { openNodeDb } from "../src/node-db.ts";
import { relayFrom } from "./fixtures/relay-wake.ts";
import {
	createDaemonTestEnv, Inbox, innerClient, MOCK_AGENT_WORKER, REAL_AGENT_WORKER, ROOT, seedSessionRows, tempHome, until,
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

const list = async (c: InnerClient) => (await c.request<{ agents: AgentInfo[] }>("agent.list", { includeArchived: true })).agents;
const one = async (env: DaemonTestEnv, agentId: string) => (await list(env.connect("admin"))).find((agent) => agent.agentId === agentId)!;
const spawn = async (c: InnerClient, cwd: string, extra = {}) =>
	(await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd }, name: "a", ...extra })).agent.agentId;
const prompt = (c: InnerClient, agentId: string, message: string) => c.request("agent.command", { agentId, command: { type: "prompt", message } });
const cutOff = (agentId: string, cwd: string, extra = {}) => ({ agentId, name: agentId, sessionId: `sess_${agentId}`, cwd, runState: "running", ...extra });

describe("a turn that a restart cut off", () => {
	it("is not counted after a clean stop, nor by Dismiss; the turn after Continue counts once", async () => {
		const env = createEnv();
		const c = env.connect("admin");
		const [a, b] = [await spawn(c, env.workspace.dir), await spawn(c, env.workspace.dir)];
		for (const id of [a, b]) await prompt(c, id, "STAY_RUNNING");
		await env.daemon.shutdown();
		env.restart();
		for (const id of [a, b]) expect(await one(env, id)).toMatchObject({ runState: "interrupted", completedTurn: 0 });
		const again = env.connect("admin");
		await again.request("agent.dismiss_interruption", { agentId: a });
		expect(await one(env, a)).toMatchObject({ runState: "hibernated", completedTurn: 0 });
		await prompt(again, b, "TURN stop");
		await until(async () => (await one(env, b)).completedTurn === 1, 3_000, "the turn after Continue");
		expect((await one(env, b)).interruptedByRestart).toBeUndefined();
		await env.daemon.shutdown();
		env.restart();
		expect(await one(env, b)).toMatchObject({ runState: "hibernated", completedTurn: 1 });
	});

	it("is not counted when the worker reports idle on its way out", async () => {
		const env = createEnv();
		const file = join(env.workspace.dir, "worker.mjs");
		writeFileSync(file, readFileSync(MOCK_AGENT_WORKER, "utf8").replace('if (msg.type === "shutdown") {', 'if (msg.type === "shutdown") {\n\t\tsend({ type: "status", runState: "idle", leafId });'));
		await env.daemon.shutdown();
		env.restart({ agentOptions: { workerPath: file } });
		const c = env.connect("admin");
		const id = await spawn(c, env.workspace.dir);
		await prompt(c, id, "STAY_RUNNING");
		await env.daemon.shutdown();
		env.restart();
		expect(await one(env, id)).toMatchObject({ runState: "interrupted", completedTurn: 0 });
	});

	it("is not counted after a SIGKILL, and what had finished before stays counted", async () => {
		const env = createEnv();
		await env.daemon.shutdown();
		const child = fork(join(ROOT, "tests/fixtures/killable-daemon.ts"), [env.home.home, MOCK_AGENT_WORKER], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
		cleanups.push(() => void child.kill("SIGKILL"));
		const inbox = new Inbox();
		child.on("message", (message) => inbox.push(message as never));
		const c = innerClient(inbox, (message) => void child.send(message), () => {});
		const id = await spawn(c, env.workspace.dir);
		await prompt(c, id, "TURN stop");
		await prompt(c, id, "STAY_RUNNING");
		const gone = new Promise((resolve) => child.once("exit", resolve));
		child.kill("SIGKILL");
		await gone;
		env.restart();
		expect(await one(env, id)).toMatchObject({ runState: "interrupted", completedTurn: 1 });
	});

	it("comes back beside the turn that another agent asked for", async () => {
		const env = createEnv({ beforeDaemon: (home, workspace) => seedSessionRows(home, [cutOff("w", workspace.dir, { updatedAt: 1_000 })]) });
		const first = (await one(env, "w")).interruptedByRestart;
		await relayFrom(env.daemon)("sess_w", "TURN stop");
		await until(async () => (await one(env, "w")).completedTurn === 1, 5_000, "the turn");
		expect(await one(env, "w")).toMatchObject({ runState: "interrupted", interruptedByRestart: first, completedTurn: 1 });
		const { agent } = await env.connect("admin").request<{ agent: AgentInfo }>("agent.dismiss_interruption", { agentId: "w" });
		expect([agent.runState, agent.completedTurn, agent.interruptedByRestart]).toEqual(["idle", 1, undefined]);
	});
});

describe("a finished turn", () => {
	it("is not an open question: it counts once, at the end", async () => {
		const env = createEnv();
		const c = env.connect("admin");
		const id = await spawn(c, env.workspace.dir);
		await prompt(c, id, "TURN_ASKS q1");
		await until(async () => (await one(env, id)).runState === "waiting_input", 3_000, "the question");
		expect((await one(env, id)).completedTurn).toBe(0);
		await c.request("agent.respond", { agentId: id, requestId: "q1", response: { value: "this" } });
		await until(async () => (await one(env, id)).runState === "idle", 3_000, "the end");
		expect((await one(env, id)).completedTurn).toBe(1);
	});

	it("is not a dialog outside of a turn", async () => {
		const env = createEnv();
		const c = env.connect("admin");
		const id = await spawn(c, env.workspace.dir);
		await prompt(c, id, "TRIGGER_CONFIRM d1");
		await c.request("agent.respond", { agentId: id, requestId: "d1", response: { confirmed: true } });
		await until(async () => (await one(env, id)).runState === "idle", 3_000, "the end");
		expect((await one(env, id)).completedTurn).toBe(0);
	});

	it("is not one that the owner aborted; one that failed counts, with a fixed reason and none of the provider's words", async () => {
		const env = createEnv();
		const c = env.connect("admin");
		const id = await spawn(c, env.workspace.dir);
		await prompt(c, id, "TURN aborted");
		await prompt(c, id, "TURN stop");
		await until(async () => (await one(env, id)).completedTurn === 1, 3_000, "one turn");
		expect((await one(env, id)).failedTurn).toBeUndefined();
		await prompt(c, id, "TURN error 401 invalid api key SECRETWORD");
		const failed = { turn: 2, reason: "The model provider refused the request: the key is not valid.", kind: "auth" };
		await until(async () => (await one(env, id)).completedTurn === 2, 3_000, "the failed turn");
		expect((await one(env, id)).failedTurn).toEqual(failed);
		// It stays with a later turn, over a restart and beside an interruption: only the app knows whether it was read.
		await prompt(c, id, "TURN stop");
		await prompt(c, id, "STAY_RUNNING");
		await env.daemon.shutdown();
		env.restart();
		expect(await one(env, id)).toMatchObject({ runState: "interrupted", completedTurn: 3, failedTurn: failed });
		expect(readFileSync(env.home.db).includes("SECRETWORD")).toBe(false);
		await prompt(env.connect("admin"), id, "TURN error something odd at /Users/x");
		await until(async () => (await one(env, id)).completedTurn === 4, 3_000, "the odd one");
		expect((await one(env, id)).failedTurn).toEqual({ turn: 4 });
	});

	it("is told by the real worker: an error that is final, an abort, and a good one", async () => {
		const env = createEnv({ agentOptions: { workerPath: REAL_AGENT_WORKER, injectFauxProvider: true, skipAgentModules: true } });
		const c = env.connect("admin");
		const id = await spawn(c, env.workspace.dir, { provider: "pika-host-faux", model: "test" });
		const idle = () => until(async () => (await one(env, id)).runState === "idle", 15_000, "idle");
		await prompt(c, id, "__FAUX_ERROR__ 401 invalid api key");
		await until(async () => (await one(env, id)).completedTurn === 1, 15_000, "the failed turn");
		expect((await one(env, id)).failedTurn).toEqual({ turn: 1, reason: "The model provider refused the request: the key is not valid.", kind: "auth" });
		await prompt(c, id, "__FAUX_SLEEP__ 20000");
		await until(async () => (await one(env, id)).runState === "running", 5_000, "running");
		await c.request("agent.command", { agentId: id, command: { type: "abort" } });
		await idle();
		expect((await one(env, id)).completedTurn).toBe(1);
		await prompt(c, id, "hello");
		await until(async () => (await one(env, id)).completedTurn === 2, 15_000, "the good turn");
		expect((await one(env, id)).failedTurn).toEqual({ turn: 1, reason: "The model provider refused the request: the key is not valid.", kind: "auth" });
	}, 60_000);
});

describe("the count", () => {
	it("does not fall back when a conversation is resumed that is not loaded", async () => {
		const env = createEnv();
		const c = env.connect("admin");
		const id = await spawn(c, env.workspace.dir);
		await prompt(c, id, "hello");
		const { sessionId } = await one(env, id);
		await prompt(c, id, "TURN error 401 invalid api key");
		await until(async () => (await one(env, id)).completedTurn !== 0, 3_000, "a turn");
		const before = await one(env, id);
		// Newer ones fill the catalog, so that this one is not loaded.
		await env.daemon.shutdown();
		seedSessionRows(env.home, [{ agentId: "newer", cwd: env.workspace.dir, updatedAt: Date.now() + 60_000 }]);
		env.restart({ agentOptions: { maxCatalogAgents: 1 } });
		expect((await list(env.connect("admin"))).map((agent) => agent.agentId)).toEqual(["newer"]);
		await env.daemon.shutdown();
		env.restart({ agentOptions: { maxCatalogAgents: 1 } });
		await env.connect("admin").request("agent.delete", { sessionId: "sess_newer" });
		const { agent } = await env.connect("admin").request<{ agent: AgentInfo }>("agent.resume", { sessionId });
		expect(agent.agentId).toBe(id);
		expect(agent.completedTurn).toBe(before.completedTurn);
		expect(agent.failedTurn).toEqual(before.failedTurn);
	});

	it("and the notice get their columns in either order, and an older build writes beside them", () => {
		for (const present of [[], ["activity_json"], ["completed_turn"]]) {
			const home = tempHome();
			cleanups.push(() => home.cleanup());
			const old = openNodeDb(home.db);
			for (const column of ["activity_json", "completed_turn"]) if (!present.includes(column)) old.exec(`ALTER TABLE sessions DROP COLUMN ${column}`);
			old.close();
			seedSessionRows(home, [{ agentId: "a", cwd: "/tmp" }]);
			const db = new DatabaseSync(home.db);
			db.prepare("UPDATE sessions SET completed_turn = 7, activity_json = '{\"generation\":1,\"background\":true}' WHERE agent_id = 'a'").run();
			// An older build names its own columns only, when it changes a row and when it adds one.
			const own = "agent_id, session_id, root_session_id, session_ids_json, kind, cwd, real_cwd, run_state, created_at, updated_at";
			for (const id of ["a", "b"]) {
				db.prepare(`INSERT INTO sessions (${own}) VALUES (?, ?, ?, '[]', 'agent', '/tmp', '/tmp', 'hibernated', 1, 1) ON CONFLICT(agent_id) DO UPDATE SET run_state = 'idle'`).run(id, `s_${id}`, `s_${id}`);
			}
			expect(db.prepare("SELECT agent_id, completed_turn, activity_json FROM sessions ORDER BY agent_id").all()).toEqual([
				{ agent_id: "a", completed_turn: 7, activity_json: '{"generation":1,"background":true}' },
				{ agent_id: "b", completed_turn: 0, activity_json: null },
			]);
			expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
			db.close();
		}
	});
});
