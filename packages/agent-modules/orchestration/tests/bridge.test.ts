import { afterEach, describe, expect, it } from "vitest";
import { getOrchestrationBridge, type OrchestrationStateSnapshot } from "../../orchestration-contract.ts";
import { readActiveDescendants } from "../../runtime-registry.ts";
import { OrchestrationKernel } from "../src/kernel.ts";
import { WorkerRuntime } from "../src/runtime.ts";
import { clearSwarmBoardsForTests, registerSwarmBoard } from "../src/swarm/board.ts";
import { registerSwarmMode } from "../src/swarm/mode.ts";
import { createMockPiHarness } from "./support/git-fixture.ts";

afterEach(() => {
	clearSwarmBoardsForTests();
});

describe("OrchestrationHostBridge & activeDescendants", () => {
	it("publishes snapshots, dispatches control commands, stops targets, and updates activeDescendants", async () => {
		const steered: string[] = [];
		const runtime = new WorkerRuntime({
			executor: async (ctx) => {
				ctx.onSession({
					id: `s-${ctx.workerId}`,
					session: {
						steer: async (msg: string) => {
							steered.push(msg);
						},
						abort: async () => {},
						dispose: () => {},
						extensionRunner: { hasHandlers: () => false },
					} as any,
				});
				return new Promise((resolve) => {
					ctx.signal.addEventListener("abort", () => resolve({ text: "", aborted: true, usage: { input: 0, output: 0 } }));
				});
			},
		});

		const kernel = new OrchestrationKernel(runtime);
		expect(getOrchestrationBridge()).toBe(kernel.bridge);

		const snapshots: OrchestrationStateSnapshot[] = [];
		const unsub = kernel.bridge.subscribe((snap) => snapshots.push(snap));

		const h = createMockPiHarness({ sessionId: "bridge-s1" });
		const isOn = registerSwarmMode(h.pi, kernel);
		registerSwarmBoard(h.pi, kernel, isOn);
		await h.emitLifecycle("session_start", { reason: "startup" });

		// Toggle swarm via dispatchCommand.
		const offRes = await kernel.bridge.dispatchCommand("bridge-s1", { action: "set_swarm", enabled: false });
		expect(offRes.ok).toBe(true);
		expect(offRes.snapshot?.swarmActive).toBe(false);

		const onRes = await kernel.bridge.dispatchCommand("bridge-s1", { action: "set_swarm", enabled: true });
		expect(onRes.ok).toBe(true);
		expect(onRes.snapshot?.swarmActive).toBe(true);

		// Spawn worker and verify active count + activeDescendants integration.
		const handle = runtime.spawn({
			ownerSessionId: "bridge-s1",
			kind: "swarm",
			role: "worker",
			prompt: "work",
			cwd: h.ctx.cwd,
			background: true,
		});
		expect(kernel.bridge.countActive("bridge-s1")).toBe(1);
		expect(readActiveDescendants()).toBeGreaterThanOrEqual(1);

		// Steer via bridge.
		const steerRes = await kernel.bridge.dispatchCommand("bridge-s1", {
			action: "worker_steer",
			workerId: handle.workerId,
			message: "adjust plan",
		});
		expect(steerRes.ok).toBe(true);
		expect(steered).toEqual(["adjust plan"]);

		// Stop via stopTarget (also supports legacy "subagent" kind).
		const stopRes = await kernel.bridge.stopTarget("bridge-s1", { kind: "subagent", subagentId: handle.workerId });
		expect(stopRes).toEqual({ ok: true, stopped: true });
		await handle.promise;
		expect(kernel.bridge.countActive("bridge-s1")).toBe(0);

		// Stopping an already stopped worker reports alreadyStopped.
		const again = await kernel.bridge.stopTarget("bridge-s1", { kind: "worker", workerId: handle.workerId });
		expect(again).toEqual({ ok: true, stopped: false, alreadyStopped: true });

		// Board clear prunes settled cards.
		await h.tools.get("board").execute("add-done", { action: "add", title: "Done item", status: "done" }, undefined, undefined, h.ctx);
		const clearRes = await kernel.bridge.dispatchCommand("bridge-s1", { action: "board_clear" });
		expect(clearRes.ok).toBe(true);
		expect(clearRes.snapshot?.board.cards.every((c) => c.status !== "done" && c.status !== "failed")).toBe(true);

		// Herder stop delegate wiring.
		let stoppedHerder: string | undefined;
		kernel.registerSessionHandlers("bridge-s1", {
			stopHerder: (runId, scope) => {
				stoppedHerder = `${runId}:${scope}`;
				return true;
			},
		});
		const herderRes = await kernel.bridge.dispatchCommand("bridge-s1", {
			action: "herder_stop",
			runId: "20261208-000000-1234",
			scope: "run",
		});
		expect(herderRes.ok).toBe(true);
		expect(stoppedHerder).toBe("20261208-000000-1234:run");

		expect(snapshots.length).toBeGreaterThan(0);
		unsub();
		await h.emitLifecycle("session_shutdown");
		await runtime.disposeSession("bridge-s1");
	});
});
