import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupJoinManager } from "../src/group-join.js";
import type { AgentRecord } from "../src/types.js";
import { makeAgentRecord } from "./helpers/suite-a-fixtures.js";

describe("GroupJoinManager", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("passes unregistered agents, holds until complete, delivers partial=false, and ignores late completions", () => {
		const deliver = vi.fn();
		const mgr = new GroupJoinManager(deliver, 30_000);
		expect(mgr.onAgentComplete(makeAgentRecord("u"))).toBe("pass");
		expect(deliver).not.toHaveBeenCalled();
		expect(mgr.isGrouped("u")).toBe(false);

		mgr.registerGroup("g", ["a", "b"]);
		expect(mgr.isGrouped("a")).toBe(true);
		expect(mgr.onAgentComplete(makeAgentRecord("a", { result: "A" }))).toBe("held");
		vi.advanceTimersByTime(29_999);
		expect(deliver).not.toHaveBeenCalled();

		expect(mgr.onAgentComplete(makeAgentRecord("b", { result: "B" }))).toBe("delivered");
		expect(deliver).toHaveBeenCalledTimes(1);
		expect(deliver.mock.calls[0][0].map((r: AgentRecord) => r.id).sort()).toEqual(["a", "b"]);
		expect(deliver.mock.calls[0][1]).toBe(false);
		expect([mgr.isGrouped("a"), mgr.isGrouped("b")]).toEqual([false, false]);

		expect(mgr.onAgentComplete(makeAgentRecord("a"))).toBe("pass");
		expect(deliver).toHaveBeenCalledTimes(1);
	});

	it("delivers partial=true on timeout, uses 15s straggler timeout, and delivers complete straggler batch with partial=false", () => {
		const d1 = vi.fn();
		const m1 = new GroupJoinManager(d1, 30_000);
		m1.registerGroup("g", ["a", "b", "c"]);
		m1.onAgentComplete(makeAgentRecord("a"));
		vi.advanceTimersByTime(30_000);
		expect(d1).toHaveBeenCalledTimes(1);
		expect(d1.mock.calls[0][0].map((r: AgentRecord) => r.id)).toEqual(["a"]);
		expect(d1.mock.calls[0][1]).toBe(true);
		expect([m1.isGrouped("a"), m1.isGrouped("b"), m1.isGrouped("c")]).toEqual([false, true, true]);

		m1.onAgentComplete(makeAgentRecord("b"));
		vi.advanceTimersByTime(14_999);
		expect(d1).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(1);
		expect(d1).toHaveBeenCalledTimes(2);
		expect(d1.mock.calls[1][0].map((r: AgentRecord) => r.id)).toEqual(["b"]);
		expect(d1.mock.calls[1][1]).toBe(true);
		expect(m1.isGrouped("c")).toBe(true);

		const d2 = vi.fn();
		const m2 = new GroupJoinManager(d2, 30_000);
		m2.registerGroup("g", ["a", "b", "c"]);
		m2.onAgentComplete(makeAgentRecord("a"));
		vi.advanceTimersByTime(30_000);
		expect(d2).toHaveBeenCalledTimes(1);
		m2.onAgentComplete(makeAgentRecord("b"));
		expect(m2.onAgentComplete(makeAgentRecord("c"))).toBe("delivered");
		expect(d2).toHaveBeenCalledTimes(2);
		expect(d2.mock.calls[1][0].map((r: AgentRecord) => r.id).sort()).toEqual(["b", "c"]);
		expect(d2.mock.calls[1][1]).toBe(false);
	});

	it("scopes by executionId, snapshots captured data before timeout, and clears timers on dispose()", () => {
		const d1 = vi.fn();
		const m1 = new GroupJoinManager(d1);
		m1.registerGroup("g", [
			{ id: "a", executionId: "one" },
			{ id: "b", executionId: "b1" },
		]);
		expect(m1.onAgentComplete(makeAgentRecord("a", { executionId: "one" }))).toBe("held");
		expect(m1.onAgentComplete(makeAgentRecord("a", { executionId: "one" }))).toBe("held");
		expect(m1.onAgentComplete(makeAgentRecord("a", { executionId: "two" }))).toBe("pass");
		m1.onAgentComplete(makeAgentRecord("b", { executionId: "b1" }));
		expect(d1.mock.calls[0][0].map((r: AgentRecord) => r.executionId)).toEqual(["one", "b1"]);

		const d2 = vi.fn();
		const m2 = new GroupJoinManager(d2, 30_000, (r) => ({ id: r.id, executionId: r.executionId, result: r.result }));
		m2.registerGroup("g", ["a", "b"]);
		const rec = makeAgentRecord("a", { result: "first" });
		m2.onAgentComplete(rec);
		rec.executionId = "new-run";
		rec.result = "second";
		vi.advanceTimersByTime(30_000);
		expect(d2).toHaveBeenCalledExactlyOnceWith([{ id: "a", executionId: undefined, result: "first" }], true);

		const d3 = vi.fn();
		const m3 = new GroupJoinManager(d3, 30_000);
		m3.registerGroup("g", ["a", "b"]);
		m3.onAgentComplete(makeAgentRecord("a"));
		m3.dispose();
		vi.advanceTimersByTime(60_000);
		expect(d3).not.toHaveBeenCalled();
		expect([m3.isGrouped("a"), m3.isGrouped("b")]).toEqual([false, false]);
	});
});
