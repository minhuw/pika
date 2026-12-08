import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAgents } from "../src/agent-types.js";
import { SubagentScheduler } from "../src/schedule.js";
import { ScheduleStore } from "../src/schedule-store.js";
import { createTempDirs, ctx, deferred, makePi, waitFor } from "./helpers/suite-b-fixtures.js";

function makeFaithfulManager(initialStatus = "completed") {
	const records = new Map<string, { status: string; promise: Promise<string> }>();
	return {
		spawn: vi.fn(() => {
			const id = `agent-${Math.random().toString(36).slice(2, 10)}`;
			const d = deferred<string>();
			records.set(id, { status: initialStatus, promise: d.promise });
			queueMicrotask(() => d.resolve(""));
			return id;
		}),
		awaitStartup: vi.fn(async () => {}),
		getRecord: vi.fn((id: string) => records.get(id)),
	} as any;
}

const wait = async (pred: () => boolean, ms = 1500) => expect(await waitFor(pred, ms, 5)).toBe(true);
const futureIso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

describe("SubagentScheduler — end-to-end with real timers", () => {
	const tmp = createTempDirs("schedule-e2e-");
	let dir: string;
	let store: ScheduleStore;
	let scheduler: SubagentScheduler;

	beforeEach(() => {
		registerAgents(new Map());
		dir = tmp.dir();
		store = new ScheduleStore(join(dir, "schedules.json"));
		scheduler = new SubagentScheduler();
	});
	afterEach(() => {
		scheduler.stop();
		tmp.cleanup();
	});

	function start(status = "completed") {
		const manager = makeFaithfulManager(status);
		const { pi } = makePi();
		const modelRegistry = { find: vi.fn(), getAll: () => [], getAvailable: () => [] };
		scheduler.start(pi, ctx({ cwd: "/tmp", modelRegistry, sessionManager: { getSessionId: () => "sess-e2e" } }), manager, store);
		return { manager, pi };
	}

	const addJob = (name: string, schedule: string, prompt = "x", description = "x") =>
		scheduler.addJob({ name, description, schedule, subagent_type: "worker", prompt });
	const findJob = (id: string) => scheduler.list().find((j) => j.id === id);

	it("one-shot job: real setTimeout fires, agent runs, store reflects success", async () => {
		const { manager } = start("completed");
		const job = addJob("e2e-once", futureIso(100), "hello", "test");
		expect(job.scheduleType).toBe("once");

		await wait(() => manager.spawn.mock.calls.length === 1);
		await wait(() => findJob(job.id)?.lastStatus === "success");

		const final = findJob(job.id)!;
		expect(final.lastStatus).toBe("success");
		expect(final.runCount).toBe(1);
		expect(final.enabled).toBe(false);
		expect(final.lastRun).toBeDefined();
	});

	it("one-shot job that errors: store records lastStatus error (regression — bug #1)", async () => {
		const { manager } = start("error");
		const job = addJob("e2e-fail", futureIso(100), "fail", "test");

		await wait(() => manager.spawn.mock.calls.length === 1);
		await wait(() => findJob(job.id)?.lastStatus !== "running");

		expect(findJob(job.id)?.lastStatus).toBe("error");
		expect(findJob(job.id)?.runCount).toBe(1);
	});

	it("interval job: fires repeatedly, runCount grows", async () => {
		const { manager } = start("completed");
		const job = addJob("e2e-interval", "100s", "tick", "test");
		scheduler.updateJob(job.id, { intervalMs: 100, schedule: "100ms" });

		await wait(() => manager.spawn.mock.calls.length >= 3, 2000);

		const final = findJob(job.id)!;
		expect(final.runCount).toBeGreaterThanOrEqual(3);
		expect(final.lastStatus).toBe("success");
		expect(final.enabled).toBe(true);
		scheduler.removeJob(job.id);
	});

	it("persistence: schedules survive re-instantiating the store on the same file", async () => {
		start("completed");
		const job = addJob("persistent", futureIso(60_000));

		scheduler.stop();
		const reloaded = new ScheduleStore(join(dir, "schedules.json")).list();
		expect(reloaded).toHaveLength(1);
		expect(reloaded[0].id).toBe(job.id);
		expect(reloaded[0].name).toBe("persistent");
	});

	it("on-disk file shape: version=1 plus jobs array", async () => {
		start("completed");
		addJob("shape-test", "1h");

		const onDisk = JSON.parse(readFileSync(join(dir, "schedules.json"), "utf-8"));
		expect(onDisk.version).toBe(1);
		expect(onDisk.jobs).toHaveLength(1);
		expect(onDisk.jobs[0]).toMatchObject({ name: "shape-test", schedule: "1h", scheduleType: "interval", enabled: true, runCount: 0 });
	});

	it("subagents:scheduled events fire across the lifecycle", async () => {
		const { manager, pi } = start("completed");
		const job = addJob("events", futureIso(100));

		await wait(() => manager.spawn.mock.calls.length === 1);
		const eventTypes = () => pi.events.emit.mock.calls.filter((c: any[]) => c[0] === "subagents:scheduled").map((c: any[]) => c[1].type);

		expect(eventTypes()).toContain("added");
		expect(eventTypes()).toContain("fired");
		scheduler.removeJob(job.id);
		expect(eventTypes()).toContain("removed");
	});
});
