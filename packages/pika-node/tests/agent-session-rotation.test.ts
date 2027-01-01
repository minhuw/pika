import { afterEach, describe, expect, it } from "vitest";
import type { AgentInfo } from "@pika/protocol/protocol";
import { createDaemonTestEnv, until, type DaemonTestEnv } from "./support.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
});

function createEnv(): DaemonTestEnv {
	const env = createDaemonTestEnv();
	cleanups.push(() => env.cleanup());
	return env;
}

const info = async (c: ReturnType<DaemonTestEnv["connect"]>, agentId: string) =>
	(await c.request<{ agents: AgentInfo[] }>("agent.list", { includeArchived: true })).agents.find((agent) => agent.agentId === agentId)!;

describe("worker-reported session rotation", () => {
	it("ignores another agent's session id but accepts a new session id", async () => {
		const env = createEnv();
		const c = env.connect("admin");
		const spawn = async (name: string) =>
			(await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name })).agent;
		const a = await spawn("a");
		const b = await spawn("b");
		expect(a.sessionId).not.toBe(b.sessionId);

		await c.request("agent.command", { agentId: a.agentId, command: { type: "prompt", message: `ROTATE_SESSION ${b.sessionId}` } });
		await until(async () => (await info(c, a.agentId)).runState === "idle", 5_000, "a idle after rejected rotation");
		expect([(await info(c, a.agentId)).sessionId, (await info(c, b.agentId)).sessionId]).toEqual([a.sessionId, b.sessionId]);
		// The rejected id still resolves only to B.
		expect((await c.request<{ agent: AgentInfo }>("agent.resume", { sessionId: b.sessionId })).agent.agentId).toBe(b.agentId);

		const fresh = "sess_fresh_fork_123";
		await c.request("agent.command", { agentId: a.agentId, command: { type: "prompt", message: `ROTATE_SESSION ${fresh}` } });
		await until(async () => (await info(c, a.agentId)).sessionId === fresh, 5_000, "legitimate rotation accepted");
		expect((await info(c, b.agentId)).sessionId).toBe(b.sessionId);

		// Daemon-driven new_session/fork rotation to a fresh id stays accepted.
		await c.request("agent.command", { agentId: a.agentId, command: { type: "new_session" } });
		await until(async () => (await info(c, a.agentId)).sessionId !== fresh, 5_000, "new_session rotation");
		const afterNew = (await info(c, a.agentId)).sessionId;
		await c.request("agent.command", { agentId: a.agentId, command: { type: "fork", entryId: "e1" } });
		await until(async () => (await info(c, a.agentId)).sessionId !== afterNew, 5_000, "fork rotation");
		expect((await info(c, b.agentId)).sessionId).toBe(b.sessionId);
	});

	it("discards leaf and returned identity metadata from a rejected session report", async () => {
		const env = createEnv();
		const c = env.connect("admin");
		const spawn = async (name: string) =>
			(await c.request<{ agent: AgentInfo }>("agent.spawn", { profile: { kind: "coding", cwd: env.workspace.dir }, name })).agent;
		const a = await spawn("a");
		const b = await spawn("b");

		await c.request("agent.command", { agentId: a.agentId, command: { type: "prompt", message: "USAGE 1 0" } });
		await until(async () => (await info(c, a.agentId)).leafId !== null, 5_000, "a has a leaf");
		const before = await info(c, a.agentId);
		expect(before.leafId).toBeTruthy();

		const rejected = await c.request<{ response: { data?: Record<string, unknown> } }>("agent.command", {
			agentId: a.agentId,
			command: { type: "prompt", message: `ROTATE_SESSION ${b.sessionId}` },
		});
		const after = await info(c, a.agentId);
		expect([
			after.sessionId,
			after.leafId,
			rejected.response.data?.sessionId,
			rejected.response.data?.leafId,
		]).toEqual([a.sessionId, before.leafId, a.sessionId, before.leafId]);
		expect((await info(c, b.agentId)).sessionId).toBe(b.sessionId);
	});
});
