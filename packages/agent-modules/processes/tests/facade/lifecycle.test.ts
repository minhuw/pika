import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerProcesses } from "../../src/extension.ts";
import { CHANGED } from "../../src/footer.ts";
import { COALESCE_MS } from "../../src/notify.ts";
import { MANAGER_KEY, sharedState, withUserStop } from "../../src/state.ts";
import type { ManagerOptions } from "../../src/types.ts";
import { createBus, createCtx, createPi, FakeManager, info, resetShared, withFakeTimers } from "./fakes.ts";

let created: FakeManager[];
let exitHooks: (() => void)[];
beforeEach(() => {
	resetShared();
	[created, exitHooks] = [[], []];
	vi.spyOn(process, "on").mockImplementation(((ev: string, l: () => void) => { if (ev === "exit") exitHooks.push(l); return process; }) as typeof process.on);
});
afterEach(() => vi.restoreAllMocks());

const create = (o: ManagerOptions) => { const m = new FakeManager(o); created.push(m); return m; };
const instance = (bus = createBus()) => { const pi = createPi(bus); registerProcesses(pi.api, create); return pi; };
const fire = (pi: ReturnType<typeof instance>, ev: "start" | "shutdown", reason: string, sid: string, extra?: Record<string, unknown>) => pi.fire(`session_${ev}`, { reason }, createCtx(sid, extra));

describe("manager lifecycle", () => {
	it("creates one manager on the first session start, with the agent dir and the shell", async () => {
		const pi = instance();
		expect(created).toHaveLength(0);
		await fire(pi, "start", "startup", "a");
		expect([created.length, created[0]!.options!.stateDir, exitHooks.length]).toEqual([1, join(getAgentDir(), "processes"), 1]);
		expect(created[0]!.options!.shell.shell).toMatch(/sh$/);
		exitHooks[0]!();
		expect(created[0]!.killed).toBe(1);
	});
	it("survives reload, /new, and resume, and stops on the replacing session's quit", async () => {
		let pi = instance();
		await fire(pi, "start", "startup", "a");
		for (const r of ["reload", "new", "resume", "fork"]) { await fire(pi, "shutdown", r, "a"); pi = instance(); await fire(pi, "start", r, r === "reload" ? "a" : `after-${r}`); }
		expect([created.length, created[0]!.shutdowns, created[0]!.listeners.size]).toEqual([1, 0, 1]);
		await fire(pi, "shutdown", "quit", "after-fork");
		expect([created[0]!.shutdowns, sharedState().manager, exitHooks.length]).toEqual([1, undefined, 1]);
	});
	it("reuses the pre-1a875da state and attributes requested exits across reload", async () =>
		withFakeTimers(async () => {
			const [manager, user, agent] = [new FakeManager(), { by: "user" as const, session: "session-a" }, { by: "agent" as const, session: "session-a" }];
			const [requested, waits, reportedReady] = [new Map<string, { by: "user" | "agent"; session: string }>([["p_1", user]]), new Map([["w_1", "session-a"]]), new Set(["p_1:3100"])];
			const legacy = { manager, root: Symbol("old root"), handoff: true, exitHookInstalled: true, requested, waits, reportedReady };
			(globalThis as Record<symbol, unknown>)[MANAGER_KEY] = legacy;
			const pi = instance();
			await fire(pi, "start", "reload", "session-a");
			const exit = () => manager.emit({ type: "exit", requested: true, tail: [], process: info({ status: "stopped" }) });
			exit();
			vi.advanceTimersByTime(COALESCE_MS);
			expect(pi.sent).toEqual([expect.objectContaining({ message: expect.objectContaining({ content: "[process dev] stopped by the user" }), options: { deliverAs: "steer", triggerTurn: false } })]);
			const state = sharedState();
			expect([state, state.manager, created.length, exitHooks.length, state.waits, waits.get("w_1"), state.reportedReady, reportedReady.has("p_1:3100"), requested.get("p_1")]).toEqual([legacy, manager, 0, 0, waits, "session-a", reportedReady, true, user]);
			requested.delete("p_1"); exit();
			requested.set("p_1", agent); exit();
			vi.advanceTimersByTime(COALESCE_MS);
			expect(pi.sent).toHaveLength(1);
			await withUserStop("p_1", async () => { exit(); expect(requested.get("p_1")).toBe(agent); requested.delete("p_1"); expect(legacy.requested.get("p_1")?.by).toBe("user"); });
			vi.advanceTimersByTime(COALESCE_MS);
			expect([pi.sent.length, pi.sent[1]!.options.triggerTurn, legacy.requested.get("p_1")]).toEqual([2, false, undefined]);
			await fire(pi, "shutdown", "quit", "session-a");
			expect(manager.shutdowns).toBe(1);
		}),
	);
	it("a child session's quit neither stops the manager nor the parent's subscription", async () => {
		const [parent, child, opts] = [instance(), instance(), { mode: "print", hasUI: false }];
		await fire(parent, "start", "startup", "parent");
		await fire(child, "start", "startup", "child", opts);
		expect([created.length, created[0]!.listeners.size]).toEqual([1, 2]);
		sharedState().waits.set("w_child", "child");
		sharedState().waits.set("w_parent", "parent");
		await fire(child, "shutdown", "quit", "child", opts);
		expect([created[0]!.shutdowns, created[0]!.listeners.size, created[0]!.cancelled, [...sharedState().waits.keys()]]).toEqual([0, 1, ["w_child"], ["w_parent"]]);
		await fire(parent, "shutdown", "quit", "parent");
		expect(created[0]!.shutdowns).toBe(1);
	});
	it("a child starting while the root is replaced does not take over", async () => {
		const [parent, child, replaced] = [instance(), instance(), instance()];
		await fire(parent, "start", "startup", "parent");
		await fire(parent, "shutdown", "new", "parent");
		await fire(child, "start", "startup", "child", { mode: "print" });
		await fire(child, "shutdown", "quit", "child", { mode: "print" });
		expect(created[0]!.shutdowns).toBe(0);
		await fire(replaced, "start", "new", "next");
		await fire(replaced, "shutdown", "quit", "next");
		expect(created[0]!.shutdowns).toBe(1);
	});
	it("routes manager events to the session's notifier and footer while subscribed", async () =>
		withFakeTimers(async () => {
			const bus = createBus();
			const pi = instance(bus);
			await fire(pi, "start", "startup", "a");
			const [manager, changes] = [created[0]!, () => bus.emits.filter((e) => e.channel === CHANGED).length];
			const before = changes();
			manager.emit({ type: "changed", process: info({ owner: "a" }) });
			expect(changes()).toBe(before + 1);
			manager.emit({ type: "exit", requested: false, tail: [], process: info({ owner: "a", status: "exited", exitCode: 2, endedAt: 2_000 }) });
			await vi.advanceTimersByTimeAsync(300);
			expect([pi.sent.length, pi.sent[0]!.options.triggerTurn]).toEqual([1, true]);
			await fire(pi, "shutdown", "reload", "a");
			manager.emit({ type: "changed", process: info() });
			expect(changes()).toBe(before + 1);
		}),
	);
	it("tools fail loudly before any session started a manager", async () => {
		await expect(instance().tools.get("process_list")!.execute("call", {}, undefined, undefined, createCtx("a"))).rejects.toThrow(/not running/);
	});
	it("registers the tools, /ps, and the bash guard", () => {
		const pi = instance();
		expect([[...pi.tools.keys()].sort(), [...pi.commands.keys()], pi.handlers.has("tool_call")]).toEqual([["bash", "process_list", "process_logs", "process_restart", "process_start", "process_stop", "process_wait"], ["ps"], true]);
	});
});
