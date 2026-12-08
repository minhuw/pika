import { join } from "node:path";
import { Cron } from "croner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_FALLBACK, registerAgents, setFallbackSubagent } from "../src/agent-types.js";
import { MAX_TIMEOUT_MS, SubagentScheduler } from "../src/schedule.js";
import { ScheduleStore } from "../src/schedule-store.js";
import { createTempDirs, ctx as makeCtx, makeModelRegistry, makeScheduledJob } from "./helpers/suite-b-fixtures.js";

const DAY = 86_400_000;
const jobSpec = (o: Record<string, unknown> = {}) => ({
	name: "j1",
	description: "x",
	schedule: "1h",
	subagent_type: "worker",
	prompt: "p",
	...o,
});

function createHarness(temps: ReturnType<typeof createTempDirs>) {
	registerAgents(new Map());
	const store = new ScheduleStore(join(temps.dir(), "s.json"));
	const scheduler = new SubagentScheduler();
	const manager: any = {
		spawn: vi.fn(() => `agent-${Math.random().toString(36).slice(2, 10)}`),
		awaitStartup: vi.fn(async () => {}),
		getRecord: vi.fn(() => ({ promise: Promise.resolve("done") })),
	};
	const pi: any = { events: { emit: vi.fn() } };
	const ctx = makeCtx({ cwd: "/tmp", modelRegistry: makeModelRegistry([]), sessionManager: { getSessionId: () => "sess-1" } });
	scheduler.start(pi, ctx, manager, store);
	const byId = (id: string) => scheduler.list().find((j) => j.id === id);
	const expectEvent = (payload: Record<string, unknown>) =>
		expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining(payload));
	return { store, scheduler, manager, pi, ctx, byId, expectEvent };
}

describe("SubagentScheduler — static format parsers", () => {
	it("parseRelativeTime accepts +Ns/Nm/Nh/Nd and rejects invalid inputs", () => {
		const before = Date.now();
		const iso = SubagentScheduler.parseRelativeTime("+10s");
		expect(iso).not.toBeNull();
		const delta = new Date(iso!).getTime() - before;
		expect(delta).toBeGreaterThanOrEqual(9_000);
		expect(delta).toBeLessThanOrEqual(11_000);
		for (const ok of ["+5m", "+1h", "+2d"]) expect(SubagentScheduler.parseRelativeTime(ok)).not.toBeNull();
		for (const bad of ["10s", "+5x", "hello"]) expect(SubagentScheduler.parseRelativeTime(bad)).toBeNull();
	});

	it("parseInterval, validateCronExpression, and detectSchedule parse and validate schedules", () => {
		for (const [s, ms] of [
			["10s", 10_000],
			["5m", 300_000],
			["1h", 3_600_000],
			["2d", 172_800_000],
			["+5m", null],
			["5x", null],
			["five-minutes", null],
		] as const)
			expect(SubagentScheduler.parseInterval(s)).toBe(ms);

		for (const [expr, valid] of [
			["* * * * *", false],
			["0 0 9 * * 1", true],
			["0 0 9 * * *", true],
			["not-a-cron", false],
		] as const) {
			expect(SubagentScheduler.validateCronExpression(expr).valid).toBe(valid);
		}
		expect(SubagentScheduler.detectSchedule("+10m").type).toBe("once");
		expect(SubagentScheduler.detectSchedule("5m")).toMatchObject({ type: "interval", intervalMs: 300_000 });
		expect(SubagentScheduler.detectSchedule("0 0 9 * * 1").type).toBe("cron");
		const iso = "2099-01-01T00:00:00.000Z";
		expect(SubagentScheduler.detectSchedule(iso)).toMatchObject({ type: "once", normalized: iso });
		expect(() => SubagentScheduler.detectSchedule("garbage")).toThrow(/Invalid schedule/);
	});

	it("rejects non-positive (<= 0) intervals and relative durations", () => {
		for (const bad of ["+0s", "+0m", "+0h", "+0d", "+00s", "-5s", "+-5s", "0", "-10"])
			expect(SubagentScheduler.parseRelativeTime(bad)).toBeNull();
		for (const bad of ["0s", "0m", "0h", "0d", "00s", "-5s", "-1m", "0", "-10"]) expect(SubagentScheduler.parseInterval(bad)).toBeNull();
		for (const bad of ["0s", "0m", "0h", "0d", "+0s", "+0m", "0", "-5s", "-10"]) {
			expect(() => SubagentScheduler.detectSchedule(bad)).toThrow(/Invalid schedule/);
		}
	});

	it("validateCronExpression does not leak active Cron timers", () => {
		vi.useFakeTimers();
		const stopSpy = vi.spyOn(Cron.prototype, "stop");
		try {
			expect(vi.getTimerCount()).toBe(0);
			expect(SubagentScheduler.validateCronExpression("0 0 9 * * 1")).toEqual({ valid: true });
			expect(vi.getTimerCount()).toBe(0);
			expect(SubagentScheduler.validateCronExpression("* * * * * *")).toEqual({ valid: true });
			expect(vi.getTimerCount()).toBe(0);
			expect(SubagentScheduler.validateCronExpression("60 0 9 * * *").valid).toBe(false);
			expect(vi.getTimerCount()).toBe(0);
			expect(SubagentScheduler.detectSchedule("0 0 9 * * 1")).toEqual({ type: "cron", normalized: "0 0 9 * * 1" });
			expect(vi.getTimerCount()).toBe(0);
			expect(stopSpy).toHaveBeenCalledTimes(3);
		} finally {
			stopSpy.mockRestore();
			vi.useRealTimers();
		}
	});
});

describe("SubagentScheduler — lifecycle", () => {
	const temps = createTempDirs("scheduler-test-");
	let h: ReturnType<typeof createHarness>;

	beforeEach(() => {
		h = createHarness(temps);
	});
	afterEach(() => {
		h.scheduler.stop();
		temps.cleanup();
	});

	it("isActive() reports start/stop state", () => {
		expect(h.scheduler.isActive()).toBe(true);
		h.scheduler.stop();
		expect(h.scheduler.isActive()).toBe(false);
	});

	it("addJob persists, arms, emits added, and rejects duplicate names", () => {
		const job = h.scheduler.addJob(jobSpec({ description: "test", prompt: "hi" }));
		expect(job.scheduleType).toBe("interval");
		expect(h.scheduler.list()).toHaveLength(1);
		h.expectEvent({ type: "added" });
		expect(() => h.scheduler.addJob(jobSpec({ description: "y", schedule: "2h", prompt: "p2" }))).toThrow(/already exists/);
	});

	it("removeJob clears the job and emits removed", () => {
		const job = h.scheduler.addJob(jobSpec());
		expect(h.scheduler.removeJob(job.id)).toBe(true);
		expect(h.scheduler.list()).toEqual([]);
		h.expectEvent({ type: "removed", jobId: job.id });
	});

	it("updateJob({enabled: false}) unschedules but keeps the record", () => {
		const job = h.scheduler.addJob(jobSpec());
		h.scheduler.updateJob(job.id, { enabled: false });
		expect(h.scheduler.list()[0].enabled).toBe(false);
		expect(h.scheduler.getNextRun(job.id)).toBeUndefined();
	});

	it("getNextRun computes approximate future for fresh interval and pivots to lastRun", () => {
		const before = Date.now();
		const fresh = h.scheduler.addJob(jobSpec({ name: "fresh-interval" }));
		const next = h.scheduler.getNextRun(fresh.id);
		expect(next).toBeDefined();
		const delta = new Date(next!).getTime() - before;
		expect(delta).toBeGreaterThanOrEqual(3_600_000 - 1_000);
		expect(delta).toBeLessThanOrEqual(3_600_000 + 1_000);

		const ran = h.scheduler.addJob(jobSpec({ name: "ran-once" }));
		const lastRun = new Date(Date.now() - 30 * 60_000).toISOString();
		h.scheduler.updateJob(ran.id, { lastRun });
		expect(h.scheduler.getNextRun(ran.id)).toBe(new Date(new Date(lastRun).getTime() + 3_600_000).toISOString());
	});

	it("rejects past one-shot timestamps and non-positive intervals upfront without creating records", () => {
		const past = new Date(Date.now() - 60_000).toISOString();
		expect(() => h.scheduler.addJob(jobSpec({ name: "past", schedule: past }))).toThrow(/in the past/);
		for (const schedule of ["0s", "0m", "+0s", "0", "-5s"]) {
			expect(() => h.scheduler.addJob(jobSpec({ name: `bad-${schedule}`, schedule }))).toThrow(/Invalid schedule/);
		}
		expect(h.scheduler.list()).toEqual([]);
	});

	it("disables stale past one-shots and <= 0 intervals reloaded from disk", () => {
		const past = new Date(Date.now() - 60_000).toISOString();
		h.store.add(
			makeScheduledJob({ id: "reload-test", name: "reload", schedule: past, scheduleType: "once", intervalMs: undefined, createdAt: past }),
		);
		h.store.add(makeScheduledJob({ id: "zero-interval", name: "zero-interval", schedule: "0s", intervalMs: 0 }));
		h.store.add(makeScheduledJob({ id: "neg-interval", name: "neg-interval", schedule: "-5s", intervalMs: -5_000 }));
		h.scheduler.stop();
		h.scheduler.start(h.pi, h.ctx, h.manager, h.store);

		expect(h.byId("reload-test")).toMatchObject({ enabled: false, lastStatus: "error" });
		h.expectEvent({ type: "error", jobId: "reload-test", error: expect.stringMatching(/in the past/) });
		for (const id of ["zero-interval", "neg-interval"]) {
			expect(h.byId(id)).toMatchObject({ enabled: false, lastStatus: "error" });
			expect(h.scheduler.getNextRun(id)).toBeUndefined();
			h.expectEvent({ type: "error", jobId: id, error: expect.stringMatching(/Invalid interval/) });
		}
	});
});

describe("SubagentScheduler — fire path", () => {
	const temps = createTempDirs("scheduler-fire-");
	let h: ReturnType<typeof createHarness>;

	beforeEach(() => {
		vi.useFakeTimers();
		h = createHarness(temps);
	});

	afterEach(() => {
		h.scheduler.stop();
		vi.useRealTimers();
		setFallbackSubagent(undefined);
		registerAgents(new Map());
		temps.cleanup();
	});

	const lockStore = () =>
		vi.spyOn(h.store, "update").mockImplementation(() => {
			throw new Error("locked by live process 999");
		});

	it("interval jobs fire repeatedly via setInterval while disabled jobs do not fire", () => {
		h.scheduler.addJob(jobSpec({ name: "every-10s", schedule: "10s" }));
		const off = h.scheduler.addJob(jobSpec({ name: "off", schedule: "1s" }));
		h.scheduler.updateJob(off.id, { enabled: false });
		expect(h.manager.spawn).toHaveBeenCalledTimes(0);
		vi.advanceTimersByTime(10_000);
		expect(h.manager.spawn).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(20_000);
		expect(h.manager.spawn).toHaveBeenCalledTimes(3);
	});

	it("a throwing store emits errors at fire time, completion, and one-shot auto-disable without crashing", async () => {
		const j1 = h.scheduler.addJob(jobSpec({ name: "contended", schedule: "10s", subagent_type: "general-purpose" }));
		lockStore();
		vi.advanceTimersByTime(10_000);
		h.expectEvent({ type: "error", error: expect.stringContaining("locked by live process") });
		expect(h.manager.spawn).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(0);
		const j1Errors = h.pi.events.emit.mock.calls.filter(
			([ch, e]: [string, any]) => ch === "subagents:scheduled" && e.type === "error" && e.jobId === j1.id,
		);
		expect(j1Errors).toHaveLength(2);
	});

	it("a throwing store when a one-shot auto-disables emits an error and no update", () => {
		const job = h.scheduler.addJob(jobSpec({ name: "contended-once", schedule: "+1s", subagent_type: "general-purpose" }));
		lockStore();
		vi.advanceTimersByTime(2_000);
		expect(h.manager.spawn).toHaveBeenCalledTimes(1);
		h.expectEvent({ type: "error", jobId: job.id, error: expect.stringContaining("locked by live process") });
		expect(h.pi.events.emit).not.toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({ type: "updated" }));
	});

	it("refuses at fire time when agent type vanishes or stored job names a raw model", () => {
		registerAgents(new Map());
		setFallbackSubagent(NO_FALLBACK);
		const gone = h.scheduler.addJob(jobSpec({ name: "gone", schedule: "+1s", subagent_type: "deleted-since" }));
		vi.advanceTimersByTime(2_000);
		expect(h.manager.spawn).not.toHaveBeenCalled();
		expect(h.store.get(gone.id)?.lastStatus).toBe("error");
		h.expectEvent({ type: "error", error: expect.stringContaining("Unknown or disabled agent type") });

		setFallbackSubagent(undefined);
		const legacy = h.scheduler.addJob(jobSpec({ name: "legacy-model", schedule: "+1s", model: "openai/gpt-legacy" }));
		vi.advanceTimersByTime(2_000);
		expect(h.manager.spawn).not.toHaveBeenCalled();
		expect(h.byId(legacy.id)?.lastStatus).toBe("error");
		h.expectEvent({ type: "error", jobId: legacy.id, error: expect.stringContaining("Model overrides are unavailable") });
	});

	it("one-shot fires once, emits fired with agentId, and auto-disables", () => {
		const job = h.scheduler.addJob(jobSpec({ name: "fire-once", schedule: "+1s" }));
		vi.advanceTimersByTime(2_000);
		expect(h.manager.spawn).toHaveBeenCalledTimes(1);
		expect(h.byId(job.id)?.enabled).toBe(false);
		h.expectEvent({ type: "fired", name: "fire-once", agentId: expect.stringMatching(/^agent-/) });
		vi.advanceTimersByTime(60_000);
		expect(h.manager.spawn).toHaveBeenCalledTimes(1);
	});

	it("fire passes bypassQueue, invocation snapshot, and normalizes max_turns: 0", () => {
		h.scheduler.addJob(jobSpec({ name: "configured", schedule: "+1s", thinking: "high", max_turns: 12, isolated: true }));
		h.scheduler.addJob(jobSpec({ name: "unlimited", schedule: "+2s", max_turns: 0 }));
		vi.advanceTimersByTime(1_000);
		expect(h.manager.spawn.mock.calls[0][4]).toMatchObject({
			bypassQueue: true,
			isBackground: true,
			invocation: { thinking: "high", maxTurns: 12, isolated: true, runInBackground: true, isolation: undefined },
		});
		vi.advanceTimersByTime(1_000);
		expect(h.manager.spawn.mock.calls[1][4].invocation.maxTurns).toBeUndefined();
	});

	it("records lastStatus error when manager.spawn throws or awaitStartup rejects", async () => {
		h.manager.spawn.mockImplementationOnce(() => {
			throw new Error("no slots");
		});
		const boom = h.scheduler.addJob(jobSpec({ name: "boom", schedule: "+1s" }));
		vi.advanceTimersByTime(2_000);
		expect(h.byId(boom.id)?.lastStatus).toBe("error");
		h.expectEvent({ type: "error", jobId: boom.id, error: "no slots" });

		h.manager.awaitStartup.mockRejectedValueOnce(new Error('Cannot run with isolation: "worktree"'));
		const wt = h.scheduler.addJob(jobSpec({ name: "no-worktree", schedule: "+1s", isolation: "worktree" }));
		vi.advanceTimersByTime(2_000);
		await vi.advanceTimersByTimeAsync(0);
		expect(h.byId(wt.id)?.lastStatus).toBe("error");
	});

	describe("infers success vs error from record.status, not promise resolution", () => {
		it.each([
			["error", "error"],
			["completed", "success"],
			["aborted", "error"],
			["stopped", "error"],
		] as const)("terminal status %s -> lastStatus %s", async (terminalStatus, expectedStatus) => {
			const records = new Map<string, { status: string; promise: Promise<string>; resolve: () => void }>();
			h.manager.spawn.mockImplementation(() => {
				const id = `agent-${Math.random().toString(36).slice(2, 10)}`;
				let resolve!: () => void;
				const promise = new Promise<string>((r) => {
					resolve = () => r("");
				});
				records.set(id, { status: "running", promise, resolve });
				return id;
			});
			h.manager.getRecord.mockImplementation((id: string) => records.get(id));

			const job = h.scheduler.addJob(jobSpec({ name: `${terminalStatus}-job`, schedule: "+1s" }));
			vi.advanceTimersByTime(2_000);
			expect(h.manager.spawn).toHaveBeenCalledTimes(1);
			const rec = [...records.values()][0];
			rec.status = terminalStatus;
			rec.resolve();
			await vi.advanceTimersByTimeAsync(0);
			expect(h.byId(job.id)?.lastStatus).toBe(expectedStatus);
		});
	});

	describe("delays exceeding 32-bit signed setTimeout limit (> 2_147_483_647 ms)", () => {
		let spy: ReturnType<typeof vi.spyOn>;
		beforeEach(() => {
			spy = vi.spyOn(globalThis, "setTimeout");
		});
		afterEach(() => spy.mockRestore());

		const expectAllClamped = () => {
			for (const call of spy.mock.calls) {
				expect(call[1] as number).toBeGreaterThan(0);
				expect(call[1] as number).toBeLessThanOrEqual(MAX_TIMEOUT_MS);
			}
		};

		it("chains one-shot timers across MAX_TIMEOUT_MS hops instead of firing early", () => {
			const job = h.scheduler.addJob(jobSpec({ name: "far-once", schedule: "+30d" }));
			expect(spy).toHaveBeenCalledTimes(1);
			expect(spy.mock.calls[0][1]).toBe(MAX_TIMEOUT_MS);

			vi.advanceTimersByTime(1_000);
			expect(h.manager.spawn).not.toHaveBeenCalled();
			vi.advanceTimersByTime(MAX_TIMEOUT_MS - 1_000);
			expect(h.manager.spawn).not.toHaveBeenCalled();
			expect(spy).toHaveBeenCalledTimes(2);
			const remaining = 30 * DAY - MAX_TIMEOUT_MS;
			expect(spy.mock.calls[1][1]).toBe(remaining);

			vi.advanceTimersByTime(remaining - 1);
			expect(h.manager.spawn).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);
			expect(h.manager.spawn).toHaveBeenCalledTimes(1);
			expect(h.byId(job.id)?.enabled).toBe(false);
			expect(vi.getTimerCount()).toBe(0);
		});

		it("chains multi-hop one-shot delays (> 2 * MAX_TIMEOUT_MS)", () => {
			h.scheduler.addJob(jobSpec({ name: "very-far-once", schedule: "+60d" }));
			for (const step of [MAX_TIMEOUT_MS, MAX_TIMEOUT_MS, 60 * DAY - 2 * MAX_TIMEOUT_MS - 1]) {
				vi.advanceTimersByTime(step);
				expect(h.manager.spawn).not.toHaveBeenCalled();
			}
			vi.advanceTimersByTime(1);
			expect(h.manager.spawn).toHaveBeenCalledTimes(1);
			expectAllClamped();
		});

		it("cleanly cancels a chained one-shot mid-chain via removeJob and stop", () => {
			const jobA = h.scheduler.addJob(jobSpec({ name: "cancel-remove", schedule: "+30d" }));
			h.scheduler.addJob(jobSpec({ name: "cancel-stop", schedule: "+30d" }));
			vi.advanceTimersByTime(MAX_TIMEOUT_MS);
			expect(h.manager.spawn).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(2);

			h.scheduler.removeJob(jobA.id);
			expect(vi.getTimerCount()).toBe(1);
			h.scheduler.stop();
			expect(vi.getTimerCount()).toBe(0);
			vi.advanceTimersByTime(60 * DAY);
			expect(h.manager.spawn).not.toHaveBeenCalled();
		});

		it("chains repeating intervals exceeding MAX_TIMEOUT_MS without overflowing", () => {
			h.scheduler.addJob(jobSpec({ name: "monthly", schedule: "30d" }));
			vi.advanceTimersByTime(MAX_TIMEOUT_MS);
			expect(h.manager.spawn).not.toHaveBeenCalled();
			vi.advanceTimersByTime(30 * DAY - MAX_TIMEOUT_MS);
			expect(h.manager.spawn).toHaveBeenCalledTimes(1);

			vi.advanceTimersByTime(MAX_TIMEOUT_MS);
			expect(h.manager.spawn).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(30 * DAY - MAX_TIMEOUT_MS);
			expect(h.manager.spawn).toHaveBeenCalledTimes(2);
			expectAllClamped();

			h.scheduler.stop();
			expect(vi.getTimerCount()).toBe(0);
			vi.advanceTimersByTime(60 * DAY);
			expect(h.manager.spawn).toHaveBeenCalledTimes(2);
		});
	});
});

describe("SubagentScheduler — stopped state", () => {
	it("throws on mutation and returns [] from list() when not started", () => {
		const scheduler = new SubagentScheduler();
		expect(() => scheduler.addJob(jobSpec())).toThrow(/not started/);
		expect(scheduler.list()).toEqual([]);
	});
});
