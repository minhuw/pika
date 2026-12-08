import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubagentScheduler } from "../src/schedule.js";
import { ScheduleStore } from "../src/schedule-store.js";
import { showSchedulesMenu } from "../src/ui/schedule-menu.js";
import { createTempDirs } from "./helpers/suite-b-fixtures.js";

describe("showSchedulesMenu", () => {
	const temps = createTempDirs("pi-schedmenu-");
	let scheduler: SubagentScheduler;

	beforeEach(() => {
		const dir = temps.dir();
		scheduler = new SubagentScheduler();
		scheduler.start(
			{ events: { emit: vi.fn() } } as any,
			{ cwd: dir } as any,
			{ spawn: vi.fn(), getRecord: vi.fn() } as any,
			new ScheduleStore(join(dir, "jobs.json")),
		);
	});
	afterEach(() => {
		scheduler.stop();
		temps.cleanup();
	});

	const addJob = (name: string) =>
		scheduler.addJob({ name, description: name, schedule: "0 0 9 * * 1", subagent_type: "worker", prompt: "go" });
	const ids = () => scheduler.list().map((j) => j.id);

	async function openMenu(opts: { pick?: (labels: string[]) => string | undefined; confirm?: boolean } = {}, sched = scheduler) {
		const notify = vi.fn();
		const select = vi.fn(async (_t: string, labels: string[]) => opts.pick?.(labels));
		const confirm = vi.fn(async (_t: string, _m?: string) => opts.confirm ?? true);
		await showSchedulesMenu({ ui: { select, confirm, notify } } as any, sched);
		return { select, confirm, notify };
	}

	it("warns when inactive and notifies when empty without opening a picker", async () => {
		const inactive = await openMenu({}, new SubagentScheduler());
		expect(inactive.select).not.toHaveBeenCalled();
		expect(inactive.notify).toHaveBeenCalledWith(expect.stringContaining("not active"), "warning");

		const empty = await openMenu();
		expect(empty.select).not.toHaveBeenCalled();
		expect(empty.notify).toHaveBeenCalledWith("No scheduled jobs.", "info");
	});

	it("cancels the selected job", async () => {
		const a = addJob("alpha job");
		const b = addJob("beta job");
		await openMenu({ pick: (l) => l[1] });
		expect(ids()).toEqual([a.id]);
		expect(ids()).not.toContain(b.id);
	});

	describe("rows that format identically after truncation", () => {
		const NAME_A = "review the auth module A";
		const NAME_B = "review the auth module B";

		it("gives distinct labels and shows the selected job's untruncated name in confirm dialog", async () => {
			addJob(NAME_A);
			addJob(NAME_B);
			const { select } = await openMenu({ pick: () => undefined });
			const labels = select.mock.calls[0][1] as string[];
			expect(new Set(labels).size).toBe(labels.length);

			const { confirm } = await openMenu({ pick: (l) => l[1] });
			expect(confirm.mock.calls[0][0]).toContain(NAME_B);
			expect(confirm.mock.calls[0][0]).not.toContain(NAME_A);
		});

		it.each([
			["second row", 1, 0],
			["first row", 0, 1],
		] as const)("picking %s cancels only that job", async (_label, pickIdx, survivorIdx) => {
			const jobs = [addJob(NAME_A), addJob(NAME_B)];
			await openMenu({ pick: (l) => l[pickIdx] });
			expect(ids()).toEqual([jobs[survivorIdx].id]);
			expect(ids()).not.toContain(jobs[pickIdx].id);
		});

		it("cancels the right job past the single-digit boundary", async () => {
			const jobs = Array.from({ length: 11 }, (_, i) => addJob(`review the auth module ${i}`));
			await openMenu({ pick: (l) => l[10] });
			expect(ids()).toHaveLength(10);
			expect(ids()).not.toContain(jobs[10].id);
		});
	});

	it.each([
		["unknown label", ["alpha job"], () => "something else entirely", true],
		["escaped picker", ["alpha job", "beta job"], () => undefined, true],
		["declined confirm", ["alpha job"], (l: string[]) => l[0], false],
	] as const)("leaves jobs intact on %s", async (_label, names, pick, confirmVal) => {
		for (const n of names) addJob(n);
		const { confirm, notify } = await openMenu({ pick, confirm: confirmVal });
		expect(scheduler.list()).toHaveLength(names.length);
		if (confirmVal) expect(confirm).not.toHaveBeenCalled();
		else expect(notify).not.toHaveBeenCalledWith(expect.stringContaining("Cancelled"), "info");
	});
});
