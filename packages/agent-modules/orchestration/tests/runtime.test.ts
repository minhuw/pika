import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadRoles, resolveRole, setRoleModelOverride } from "../src/roles.ts";
import { WorkerRuntime } from "../src/runtime.ts";
import type { ExecuteSessionContext } from "../src/types.ts";
import { createMockPiHarness } from "./support/git-fixture.ts";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

afterEach(() => {
	for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
	vi.useRealTimers();
});

describe("roles & per-role model overrides", () => {
	it("loads built-in roles, aliases recon -> explorer, and layers project .agents/*.md overrides", () => {
		const agentDir = makeTempDir("orch-agent-");
		const projectDir = makeTempDir("orch-proj-");
		mkdirSync(join(projectDir, ".agents"), { recursive: true });
		writeFileSync(
			join(projectDir, ".agents", "specialist.md"),
			[
				"---",
				"name: specialist",
				"description: Custom project specialist",
				"tools: read, grep",
				"model: openai/gpt-test",
				"thinking: medium",
				"---",
				"Inspect carefully.",
			].join("\n"),
		);

		const roles = loadRoles({ cwd: projectDir, agentDir });
		expect(roles.has("worker")).toBe(true);
		expect(roles.has("explorer")).toBe(true);
		expect(roles.has("verifier")).toBe(true);
		expect(roles.has("tester")).toBe(true);
		expect(roles.has("curator")).toBe(true);
		expect(roles.has("resolver")).toBe(true);
		expect(roles.has("council-caspar")).toBe(true);
		expect(roles.has("council-melchior")).toBe(true);
		expect(roles.has("council-balthasar")).toBe(true);
		expect(resolveRole(roles, "recon")?.name).toBe("explorer");

		const spec = resolveRole(roles, "specialist");
		expect(spec).toMatchObject({
			name: "specialist",
			write: false,
			tools: ["read", "grep"],
			model: "openai/gpt-test",
			thinking: "medium",
			prompt: "Inspect carefully.",
		});

		const updated = setRoleModelOverride("worker", "anthropic/claude-test", agentDir);
		expect(updated.worker).toBe("anthropic/claude-test");
		expect(() => setRoleModelOverride("council-caspar", "openai/other", agentDir)).toThrow(/not permitted/);
		const reset = setRoleModelOverride("worker", "reset", agentDir);
		expect(reset.worker).toBeUndefined();
	});
});

describe("WorkerRuntime", () => {
	it("executes foreground & background workers, emits notifications on turn end, and supports resume with fresh executionId", async () => {
		vi.useFakeTimers();
		const agentDir = makeTempDir("orch-rt-");
		const h = createMockPiHarness({ sessionId: "sess-1" });
		const steers: string[] = [];
		const resolvers = new Map<string, (text: string) => void>();

		const runtime = new WorkerRuntime({
			executor: async (ctx: ExecuteSessionContext) => {
				ctx.onSession({
					id: `child-${ctx.workerId}`,
					session: {
						steer: async (msg: string) => {
							steers.push(`${ctx.workerId}:${msg}`);
						},
						abort: async () => {},
						dispose: () => {},
						extensionRunner: { hasHandlers: () => false },
					} as any,
				});
				ctx.onActiveTool("read");
				ctx.onToolUse();
				const text = await new Promise<string>((resolve) => {
					resolvers.set(ctx.executionId, resolve);
				});
				ctx.onActiveTool(undefined);
				return { text, usage: { input: 10, output: 5, cost: 0.01 }, sessionId: `child-${ctx.workerId}` };
			},
		});

		const detach = runtime.attachSessionChannel("sess-1", h.pi);
		runtime.onParentAgentStart("sess-1");

		const bg = runtime.spawn({
			ownerSessionId: "sess-1",
			kind: "agent",
			role: "worker",
			prompt: "first pass",
			description: "First task",
			cwd: agentDir,
			agentDir,
			background: true,
			notifyParent: true,
			retainSession: true,
		});

		expect(runtime.getWorker(bg.workerId)?.status).toBe("running");
		expect(runtime.getWorker(bg.workerId)?.activeTool).toBe("read");
		expect(runtime.countActive("sess-1")).toBe(1);

		await runtime.steer(bg.workerId, "focus on tests");
		expect(steers).toEqual([`${bg.workerId}:focus on tests`]);

		resolvers.get(bg.executionId)!("done pass 1");
		const res1 = await bg.promise;
		expect(res1.status).toBe("done");
		expect(res1.output).toBe("done pass 1");
		expect(runtime.countActive("sess-1")).toBe(0);

		runtime.onParentTurnEnd("sess-1", "toolUse");
		expect(h.sentMessages).toHaveLength(1);
		expect(h.sentMessages[0]!.message.customType).toBe("subagent-notification");
		expect(h.sentMessages[0]!.message.details).toMatchObject({
			id: bg.workerId,
			executionId: bg.executionId,
			status: "done",
			totalCost: 0.01,
		});

		const resumed = runtime.resume(bg.workerId, "second pass", { background: true, notifyParent: true });
		expect(resumed.executionId).not.toBe(bg.executionId);
		resolvers.get(resumed.executionId)!("done pass 2");
		const res2 = await resumed.promise;
		expect(res2.output).toBe("done pass 2");
		runtime.onParentTurnEnd("sess-1", "toolUse");
		expect(h.sentMessages).toHaveLength(2);
		expect(h.sentMessages[1]!.message.details.executionId).toBe(resumed.executionId);

		detach();
		await runtime.disposeSession("sess-1");
	});

	it("enforces nesting depth guard and cascades stop across descendant workers", async () => {
		const agentDir = makeTempDir("orch-nest-");
		const abortedIds: string[] = [];
		const runtime = new WorkerRuntime({
			maxDepth: 1,
			executor: async (ctx) =>
				new Promise((resolve) => {
					ctx.signal.addEventListener("abort", () => {
						abortedIds.push(ctx.workerId);
						resolve({ text: "", aborted: true, usage: { input: 0, output: 0 } });
					});
				}),
		});

		const parent = runtime.spawn({
			ownerSessionId: "sess-nest",
			kind: "agent",
			role: "worker",
			prompt: "root",
			cwd: agentDir,
			agentDir,
			background: true,
		});
		const child = runtime.spawn({
			ownerSessionId: "sess-nest",
			parentWorkerId: parent.workerId,
			kind: "agent",
			role: "explorer",
			prompt: "nested",
			cwd: agentDir,
			agentDir,
			background: true,
		});

		expect(() =>
			runtime.spawn({
				ownerSessionId: "sess-nest",
				parentWorkerId: child.workerId,
				kind: "agent",
				role: "explorer",
				prompt: "too deep",
				cwd: agentDir,
				agentDir,
				background: true,
			}),
		).toThrow(/depth limit exceeded/i);

		const stopped = runtime.stop(parent.workerId, "cancel tree");
		expect(stopped).toEqual([parent.workerId, child.workerId]);
		const [r1, r2] = await Promise.all([parent.promise, child.promise]);
		expect([r1.status, r2.status]).toEqual(["stopped", "stopped"]);
		expect(abortedIds.sort()).toEqual([parent.workerId, child.workerId].sort());
		await runtime.disposeSession("sess-nest");
	});
});
