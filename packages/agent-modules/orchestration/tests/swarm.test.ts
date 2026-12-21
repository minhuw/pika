import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentHostContext } from "../../host-context.ts";
import { OrchestrationKernel } from "../src/kernel.ts";
import { WorkerRuntime } from "../src/runtime.ts";
import { clearSwarmBoardsForTests, getBoard, registerSwarmBoard } from "../src/swarm/board.ts";
import { registerSwarmCoach } from "../src/swarm/coach.ts";
import { registerSwarmMode } from "../src/swarm/mode.ts";
import { SESSION_LINK_TYPE } from "../src/types.ts";
import { registerWorkerTool } from "../src/worker-tool.ts";
import { createMockPiHarness } from "./support/git-fixture.ts";

const tempDirs: string[] = [];
const makeTempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "orch-swarm-"));
	tempDirs.push(dir);
	return dir;
};

afterEach(() => {
	clearSwarmBoardsForTests();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	vi.useRealTimers();
});

describe("Swarm mode, board, coach & WorkerRuntime direct integration", () => {
	it("pins swarm base on first run, publishes session mode and kernel snapshot, and links workers directly", async () => {
		const dir = makeTempDir();
		const resolvers = new Map<string, (text: string) => void>();
		const runtime = new WorkerRuntime({
			executor: async (ctx) => {
				const text = await new Promise<string>((resolve) => {
					resolvers.set(ctx.workerId, resolve);
					ctx.signal.addEventListener("abort", () => resolve(""));
				});
				return { text, aborted: ctx.signal.aborted, usage: { input: 1, output: 1 } };
			},
		});
		const host = createAgentHostContext();
		const kernel = new OrchestrationKernel(runtime, host);
		const h = createMockPiHarness({ sessionId: "swarm-s1", cwd: dir });
		const isOn = registerSwarmMode(h.pi, kernel);
		registerSwarmBoard(h.pi, kernel, isOn);
		registerSwarmCoach(h.pi, kernel, isOn, { stallMs: 1000, checkMs: 500 });
		registerWorkerTool(h.pi, kernel, isOn);

		await h.emitLifecycle("session_start", { reason: "startup" });
		expect(host.sessionModes.has("swarm-s1", "swarm")).toBe(true);
		expect(kernel.getSnapshot("swarm-s1")?.swarmActive).toBe(true);

		const sections: Record<string, string> = {};
		await h.emitLifecycle("before_agent_start", { systemPromptOptions: { sections } });
		expect(sections.swarm).toContain("Swarm mode");
		expect(host.childSessionHooks.list().some((hook) => hook.name === "swarm-board")).toBe(true);

		// Add a todo card then spawn a background worker linked to it.
		const boardTool = h.tools.get("board");
		const workerTool = h.tools.get("worker");
		const added = await boardTool.execute("c-add", { action: "add", title: "Implement parser" }, undefined, undefined, h.ctx);
		expect(added.content[0].text).toContain("Added c1");

		const spawned = await workerTool.execute(
			"w-spawn",
			{ action: "spawn", role: "worker", prompt: "write parser", description: "Parser", background: true, cardId: "c1" },
			undefined,
			undefined,
			h.ctx,
		);
		const wid = spawned.details.workerId as string;
		expect(getBoard("swarm-s1")?.cards.find((c) => c.id === "c1")).toMatchObject({
			status: "doing",
			workerId: wid,
			agent: "worker",
		});
		// Kernel snapshot stays synchronized with canonical `workerId`.
		expect(kernel.getSnapshot("swarm-s1")?.board.cards[0]).toMatchObject({
			id: "c1",
			workerId: wid,
			status: "doing",
		});

		// Dropping the card directly stops the linked worker (zero EventBus RPC).
		const dropped = await boardTool.execute("c-drop", { action: "drop", id: "c1" }, undefined, undefined, h.ctx);
		expect(dropped.content[0].text).toContain(`stopped worker ${wid}`);
		expect(runtime.getWorker(wid)?.status).toBe("stopped");

		// Mid-session `/swarm off` appends custom entry and sends hidden off message without altering pinned section.
		await h.commands.get("swarm").handler("off", h.ctx);
		expect(host.sessionModes.has("swarm-s1", "swarm")).toBe(false);
		const nextTurn = await h.emitLifecycle("before_agent_start", { systemPromptOptions: { sections: {} } });
		expect(nextTurn.some((r) => r?.message?.customType === "swarm" && r.message.content.includes("Swarm mode is off"))).toBe(true);

		await h.emitLifecycle("session_shutdown");
		await runtime.disposeSession("swarm-s1");
	});

	it("enforces restricted child-worker permissions on board tool and triggers coach alerts on blocked cards", async () => {
		const dir = makeTempDir();
		const runtime = new WorkerRuntime({
			executor: async (ctx) =>
				new Promise((resolve) => {
					ctx.signal.addEventListener("abort", () => resolve({ text: "", aborted: true, usage: { input: 0, output: 0 } }));
				}),
		});
		const host = createAgentHostContext();
		const kernel = new OrchestrationKernel(runtime, host);
		const parent = createMockPiHarness({ sessionId: "coord-1", cwd: dir });
		const isOn = registerSwarmMode(parent.pi, kernel);
		registerSwarmBoard(parent.pi, kernel, isOn);
		registerSwarmCoach(parent.pi, kernel, isOn);

		await parent.emitLifecycle("session_start", { reason: "startup" });
		await parent.emitLifecycle("before_agent_start", { systemPromptOptions: { sections: {} } });

		const handle = runtime.spawn({
			ownerSessionId: "coord-1",
			kind: "swarm",
			role: "worker",
			prompt: "do work",
			description: "Child task",
			cwd: dir,
			background: true,
		});

		// Boot child session with swarm-board child hook.
		const childHook = host.childSessionHooks.list().find((hook) => hook.name === "swarm-board")!;
		const child = createMockPiHarness({
			sessionId: "child-sess-1",
			cwd: dir,
			entries: [
				{
					type: "custom",
					id: "link-1",
					customType: SESSION_LINK_TYPE,
					data: { kind: "subagent", parentSessionId: "coord-1", agentId: handle.workerId, agentType: "worker", description: "Child task" },
				} as any,
			],
		});
		childHook.extensionFactory(child.pi);
		await child.emitLifecycle("session_start", { reason: "startup" });

		const childBoard = child.tools.get("board");
		expect(childBoard).toBeDefined();

		// Child can list, add todo, and mark own card blocked.
		const listed = await childBoard.execute("1", { action: "list" }, undefined, undefined, child.ctx);
		expect(listed.content[0].text).toContain("Your card: c1");

		await childBoard.execute("2", { action: "add", title: "Follow up test" }, undefined, undefined, child.ctx);
		expect(getBoard("coord-1")?.cards.find((c) => c.title === "Follow up test")?.status).toBe("todo");

		// Child CANNOT settle its own card to done or add non-todo cards or drop cards.
		await expect(childBoard.execute("3", { action: "update", status: "done", note: "finished" }, undefined, undefined, child.ctx)).rejects.toThrow(/doing or blocked/);
		await expect(childBoard.execute("4", { action: "add", title: "Bad", status: "doing" }, undefined, undefined, child.ctx)).rejects.toThrow(/only add todo/);
		await expect(childBoard.execute("5", { action: "drop", id: "c1" }, undefined, undefined, child.ctx)).rejects.toThrow(/coordinator-only/);

		// Child marks own card blocked -> coach steers coordinator AND worker status becomes blocked.
		await childBoard.execute("6", { action: "update", status: "blocked", note: "Need schema decision" }, undefined, undefined, child.ctx);
		expect(runtime.getWorker(handle.workerId)?.status).toBe("blocked");
		expect(parent.sentMessages.some((m) => m.message.customType === "swarm-coach" && m.message.content.includes("Need schema decision"))).toBe(true);

		// Steering the worker resumes its blocked card back to doing!
		await runtime.steer(handle.workerId, "Use v2 schema");
		expect(getBoard("coord-1")?.cards.find((c) => c.id === "c1")?.status).toBe("doing");

		runtime.stop(handle.workerId);
		await handle.promise;
		await parent.emitLifecycle("session_shutdown");
		await runtime.disposeSession("coord-1");
	});

	it("short-circuits non-lifecycle worker updates before calling isOn(ctx) and caches coordinator/swarm state per session", async () => {
		const dir = makeTempDir();
		let emitToolUpdate!: (tool: string | undefined) => void;
		let finish!: () => void;
		const runtime = new WorkerRuntime({
			executor: async (ctx) => {
				emitToolUpdate = (tool) => ctx.onActiveTool(tool);
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
				return { text: "ok", usage: { input: 1, output: 1 } };
			},
		});
		const host = createAgentHostContext();
		const kernel = new OrchestrationKernel(runtime, host);
		const h = createMockPiHarness({ sessionId: "swarm-cache-1", cwd: dir });
		const getEntriesSpy = vi.spyOn(h.ctx.sessionManager, "getEntries");
		const getBranchSpy = vi.spyOn(h.ctx.sessionManager, "getBranch");

		let isOnCalls = 0;
		const rawIsOn = registerSwarmMode(h.pi, kernel);
		const countedIsOn = (ctx: any) => {
			isOnCalls++;
			return rawIsOn(ctx);
		};
		registerSwarmBoard(h.pi, kernel, countedIsOn);
		await h.emitLifecycle("session_start", { reason: "startup" });

		// Repeated isOn(ctx) calls hit the per-session cache without scanning entries/branch.
		getEntriesSpy.mockClear();
		getBranchSpy.mockClear();
		for (let i = 0; i < 10; i++) {
			expect(rawIsOn(h.ctx)).toBe(true);
		}
		expect(getEntriesSpy).not.toHaveBeenCalled();
		expect(getBranchSpy).not.toHaveBeenCalled();

		// Toggling swarm off updates the cache immediately.
		await h.commands.get("swarm").handler("off", h.ctx);
		getEntriesSpy.mockClear();
		getBranchSpy.mockClear();
		expect(rawIsOn(h.ctx)).toBe(false);
		expect(getEntriesSpy).not.toHaveBeenCalled();
		expect(getBranchSpy).not.toHaveBeenCalled();

		// Worker "updated" events must short-circuit BEFORE calling isOn(ctx) in board.ts.
		const handle = runtime.spawn({
			ownerSessionId: "swarm-cache-1",
			kind: "agent",
			role: "worker",
			prompt: "work",
			cwd: dir,
			background: true,
		});
		isOnCalls = 0;
		for (let i = 0; i < 15; i++) {
			emitToolUpdate(`tool-${i}`);
		}
		expect(isOnCalls).toBe(0);

		finish();
		await handle.promise;
		await h.emitLifecycle("session_shutdown");
		await runtime.disposeSession("swarm-cache-1");
	});
});
