import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentHostContext } from "../../host-context.ts";
import { OrchestrationKernel } from "../src/kernel.ts";
import { WorkerRuntime } from "../src/runtime.ts";
import { clearSwarmBoardsForTests, getBoard, registerSwarmBoard } from "../src/swarm/board.ts";
import { registerSwarmMode } from "../src/swarm/mode.ts";
import { SESSION_LINK_TYPE } from "../src/types.ts";
import { createMockPiHarness } from "./support/git-fixture.ts";

const tempDirs: string[] = [];
const makeTempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "orch-board-"));
	tempDirs.push(dir);
	return dir;
};

afterEach(() => {
	clearSwarmBoardsForTests();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	vi.useRealTimers();
});

const swarmOffEntry = { type: "custom", id: "e-swarm-off", customType: "swarm", data: { active: false } } as any;
const swarmOnEntry = { type: "custom", id: "e-swarm-on", customType: "swarm", data: { active: true } } as any;

describe("session board tool", () => {
	it("lets a solo Agent with Swarm and Foreman off add, transition, drop, and prune cards without auto-creating cards", async () => {
		const dir = makeTempDir();
		const runtime = new WorkerRuntime({
			executor: async (ctx) => ({ text: "ad hoc done", aborted: ctx.signal.aborted, usage: { input: 1, output: 1 } }),
		});
		const host = createAgentHostContext();
		const kernel = new OrchestrationKernel(runtime, host);
		const h = createMockPiHarness({ sessionId: "solo-board-1", cwd: dir, entries: [swarmOffEntry] });
		const isOn = registerSwarmMode(h.pi, kernel);
		registerSwarmBoard(h.pi, kernel, isOn);
		await h.emitLifecycle("session_start", { reason: "startup" });
		expect(isOn(h.ctx)).toBe(false);

		const boardTool = h.tools.get("board");
		expect(boardTool).toBeDefined();
		expect(getBoard("solo-board-1")).toBeUndefined();

		// A solo Agent's ad-hoc worker spawn must not auto-create a board card while Swarm/Foreman is off.
		const handle = runtime.spawn({
			ownerSessionId: "solo-board-1",
			kind: "agent",
			role: "worker",
			prompt: "ad hoc work",
			description: "Ad hoc",
			cwd: dir,
			background: true,
		});
		await handle.promise;
		await Promise.resolve();
		expect(getBoard("solo-board-1")).toBeUndefined();

		const listed = await boardTool.execute("b1", { action: "list" }, undefined, undefined, h.ctx);
		expect(listed.content[0].text).toContain("no cards");

		const added = await boardTool.execute("b2", { action: "add", title: "Write spec" }, undefined, undefined, h.ctx);
		expect(added.content[0].text).toContain("Added c1");
		expect(getBoard("solo-board-1")?.cards).toMatchObject([{ id: "c1", title: "Write spec", status: "todo" }]);

		await boardTool.execute("b3", { action: "update", id: "c1", status: "doing" }, undefined, undefined, h.ctx);
		expect(getBoard("solo-board-1")?.cards.find((c) => c.id === "c1")?.status).toBe("doing");

		await boardTool.execute(
			"b4",
			{ action: "update", id: "c1", status: "blocked", note: "Waiting on review" },
			undefined,
			undefined,
			h.ctx,
		);
		expect(getBoard("solo-board-1")?.cards.find((c) => c.id === "c1")).toMatchObject({
			status: "blocked",
			note: "Waiting on review",
		});

		await boardTool.execute("b5", { action: "update", id: "c1", status: "done" }, undefined, undefined, h.ctx);
		expect(getBoard("solo-board-1")?.cards.find((c) => c.id === "c1")?.status).toBe("done");

		const added2 = await boardTool.execute("b6", { action: "add", title: "Drop me" }, undefined, undefined, h.ctx);
		expect(added2.content[0].text).toContain("Added c2");
		const dropped = await boardTool.execute("b7", { action: "drop", id: "c2" }, undefined, undefined, h.ctx);
		expect(dropped.content[0].text).toContain("Dropped c2");
		expect(getBoard("solo-board-1")?.cards.find((c) => c.id === "c2")?.status).toBe("dropped");

		const cleared = await boardTool.execute("b8", { action: "prune" }, undefined, undefined, h.ctx);
		expect(cleared.content[0].text).toContain("Pruned 2 settled card(s).");
		expect(getBoard("solo-board-1")?.cards).toEqual([]);

		// Tool completion flushes the canonical session entry so hibernated replay restores the solo board.
		await h.emitLifecycle("tool_execution_end", { toolName: "board" });
		expect(h.entries.some((entry) => entry.type === "custom" && entry.customType === "swarm-board")).toBe(true);

		await h.emitLifecycle("session_shutdown");
		await runtime.disposeSession("solo-board-1");
	});

	it("keeps automatic worker card creation while Swarm mode is on", async () => {
		const dir = makeTempDir();
		const runtime = new WorkerRuntime({
			executor: async (ctx) =>
				new Promise((resolve) => {
					ctx.signal.addEventListener("abort", () => resolve({ text: "", aborted: true, usage: { input: 0, output: 0 } }));
				}),
		});
		const host = createAgentHostContext();
		const kernel = new OrchestrationKernel(runtime, host);
		const h = createMockPiHarness({ sessionId: "swarm-board-1", cwd: dir, entries: [swarmOnEntry] });
		const isOn = registerSwarmMode(h.pi, kernel);
		registerSwarmBoard(h.pi, kernel, isOn);
		await h.emitLifecycle("session_start", { reason: "startup" });
		expect(isOn(h.ctx)).toBe(true);

		const handle = runtime.spawn({
			ownerSessionId: "swarm-board-1",
			kind: "swarm",
			role: "worker",
			prompt: "work",
			description: "Auto task",
			cwd: dir,
			background: true,
		});
		expect(getBoard("swarm-board-1")?.cards).toMatchObject([
			{ id: "c1", title: "Auto task", status: "doing", workerId: handle.workerId, agent: "worker" },
		]);

		runtime.stop(handle.workerId, "test cleanup");
		await handle.promise;
		await h.emitLifecycle("session_shutdown");
		await runtime.disposeSession("swarm-board-1");
	});

	it("blocks an unassigned child worker under a solo parent from claiming, updating, or reopening unlinked parent cards by ID", async () => {
		const dir = makeTempDir();
		const runtime = new WorkerRuntime({
			executor: async (ctx) =>
				new Promise((resolve) => {
					ctx.signal.addEventListener("abort", () => resolve({ text: "", aborted: true, usage: { input: 0, output: 0 } }));
				}),
		});
		const host = createAgentHostContext();
		const kernel = new OrchestrationKernel(runtime, host);
		const parent = createMockPiHarness({ sessionId: "solo-parent-1", cwd: dir, entries: [swarmOffEntry] });
		const isOn = registerSwarmMode(parent.pi, kernel);
		registerSwarmBoard(parent.pi, kernel, isOn);
		await parent.emitLifecycle("session_start", { reason: "startup" });
		expect(isOn(parent.ctx)).toBe(false);

		const parentBoard = parent.tools.get("board");
		await parentBoard.execute("p1", { action: "add", title: "Parent card" }, undefined, undefined, parent.ctx);
		expect(getBoard("solo-parent-1")?.cards).toMatchObject([{ id: "c1", title: "Parent card", status: "todo" }]);

		const childHook = host.childSessionHooks.list().find((hook) => hook.name === "swarm-board");
		expect(childHook).toBeDefined();

		const handle = runtime.spawn({
			ownerSessionId: "solo-parent-1",
			kind: "agent",
			role: "worker",
			prompt: "child work",
			description: "Solo child",
			cwd: dir,
			background: true,
		});
		const child = createMockPiHarness({
			sessionId: "solo-child-1",
			cwd: dir,
			entries: [
				{
					type: "custom",
					id: "link-solo-child",
					customType: SESSION_LINK_TYPE,
					data: {
						kind: "subagent",
						parentSessionId: "solo-parent-1",
						agentId: handle.workerId,
						agentType: "worker",
						description: "Solo child",
					},
				} as any,
			],
		});
		childHook!.extensionFactory(child.pi);
		await child.emitLifecycle("session_start", { reason: "startup" });
		const childBoard = child.tools.get("board");
		expect(childBoard).toBeDefined();

		// Unassigned child cannot claim or update an unlinked parent card by ID.
		await expect(
			childBoard.execute("c1", { action: "update", id: "c1", status: "doing", note: "claiming" }, undefined, undefined, child.ctx),
		).rejects.toThrow(/not assigned to worker|only the coordinator/i);
		expect(getBoard("solo-parent-1")?.cards.find((c) => c.id === "c1")).toMatchObject({
			status: "todo",
			title: "Parent card",
		});
		expect(getBoard("solo-parent-1")?.cards.find((c) => c.id === "c1")?.workerId).toBeUndefined();
		expect(getBoard("solo-parent-1")?.cards.find((c) => c.id === "c1")?.note).toBeUndefined();

		// Settled parent card cannot be reopened by ID either.
		await parentBoard.execute("p2", { action: "update", id: "c1", status: "done" }, undefined, undefined, parent.ctx);
		await expect(
			childBoard.execute("c2", { action: "update", id: "c1", status: "doing" }, undefined, undefined, child.ctx),
		).rejects.toThrow(/not assigned to worker|only the coordinator/i);
		expect(getBoard("solo-parent-1")?.cards.find((c) => c.id === "c1")).toMatchObject({ status: "done" });
		expect(getBoard("solo-parent-1")?.cards.find((c) => c.id === "c1")?.workerId).toBeUndefined();

		// The child can still create and update its own card without touching the parent card.
		await childBoard.execute("c3", { action: "update", status: "doing", note: "own work" }, undefined, undefined, child.ctx);
		expect(getBoard("solo-parent-1")?.cards.find((c) => c.workerId === handle.workerId)).toMatchObject({
			id: "c2",
			status: "doing",
			note: "own work",
			createdBy: handle.workerId,
		});
		expect(getBoard("solo-parent-1")?.cards.find((c) => c.id === "c1")).toMatchObject({ status: "done" });

		runtime.stop(handle.workerId, "test cleanup");
		await handle.promise;
		await child.emitLifecycle("session_shutdown");
		await parent.emitLifecycle("session_shutdown");
		await runtime.disposeSession("solo-parent-1");
	});
});
