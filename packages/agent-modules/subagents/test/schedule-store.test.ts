import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveStorePath, ScheduleStore } from "../src/schedule-store.js";
import { createTempDirs, makeScheduledJob as makeJob } from "./helpers/suite-b-fixtures.js";

describe("ScheduleStore", () => {
	const temps = createTempDirs("schedule-store-test-");
	let tmp: string;
	let file: string;
	let store: ScheduleStore;

	beforeEach(() => {
		tmp = temps.dir();
		file = join(tmp, "s.json");
		store = new ScheduleStore(file);
	});
	afterEach(() => temps.cleanup());

	it("resolveStorePath produces session-scoped path under .pi/subagent-schedules/", () => {
		expect(resolveStorePath("/repo", "abc123")).toBe("/repo/.pi/subagent-schedules/abc123.json");
	});

	it("CRUD round-trips add, list, update, remove, hasName, and atomic writes", () => {
		expect(store.list()).toEqual([]);
		expect(store.update("nonexistent", { name: "x" })).toBeUndefined();
		expect(store.list()).toEqual([]);

		const job = makeJob({ name: "before" });
		store.add(job);
		expect(existsSync(file)).toBe(true);
		expect(existsSync(`${file}.tmp`)).toBe(false);
		expect(store.list()).toEqual([job]);
		expect(new ScheduleStore(file).list()).toEqual([job]);

		expect(store.update(job.id, { name: "alpha", runCount: 3 })).toMatchObject({ id: job.id, name: "alpha", runCount: 3 });
		expect(new ScheduleStore(file).list()[0]).toMatchObject({ name: "alpha", runCount: 3 });
		expect(store.hasName("alpha")).toBe(true);
		expect(store.hasName("alpha", job.id)).toBe(false);
		expect(store.hasName("beta")).toBe(false);

		expect(store.remove(job.id)).toBe(true);
		expect(store.list()).toEqual([]);
		expect(store.remove(job.id)).toBe(false);
	});

	it("self-heals from a corrupt JSON file on next mutation", () => {
		writeFileSync(file, "{ this is not valid JSON");
		const s = new ScheduleStore(file);
		expect(s.list()).toEqual([]);
		s.add(makeJob({ id: "fresh" }));
		const data = JSON.parse(readFileSync(file, "utf-8"));
		expect(data).toMatchObject({ version: 1, jobs: [expect.objectContaining({ id: "fresh" })] });
	});

	it("recovers from dead-PID and same-PID locks and releases locks between mutations", () => {
		const lockFile = `${file}.lock`;
		writeFileSync(lockFile, "999999999");
		expect(() => store.add(makeJob({ id: "a" }))).not.toThrow();
		expect(existsSync(lockFile)).toBe(false);
		store.add(makeJob({ id: "b" }));
		const ids = store.list().map((j) => j.id);
		expect(ids.sort()).toEqual(["a", "b"]);

		writeFileSync(lockFile, String(process.pid));
		const started = performance.now();
		store.add(makeJob({ id: "c" }));
		expect(performance.now() - started).toBeLessThan(1000);
		expect(store.list()).toHaveLength(3);
	});

	it("fails fast on live foreign lock, invalid PID lock, and unreadable lock", () => {
		const lockFile = `${file}.lock`;
		const holder = spawn("sleep", ["30"]);
		writeFileSync(lockFile, String(holder.pid));
		try {
			expect(() => new ScheduleStore(file).add(makeJob())).toThrow(/locked by live process/);
		} finally {
			holder.kill();
		}

		for (const content of ["", "garbage"]) {
			writeFileSync(lockFile, content);
			expect(() => store.add(makeJob())).toThrow(/no valid PID/);
		}

		writeFileSync(lockFile, String(process.pid));
		chmodSync(lockFile, 0o000);
		try {
			expect(() => new ScheduleStore(file).add(makeJob())).toThrow(/unreadable/);
		} finally {
			chmodSync(lockFile, 0o644);
		}
		expect(existsSync(lockFile)).toBe(true);
	});

	it("lazily creates backing dir with .gitignore only on real mutations and preserves existing .gitignore", () => {
		const dir = join(tmp, ".pi", "subagent-schedules");
		const nested = new ScheduleStore(join(dir, "sess.json"));
		expect(nested.list()).toEqual([]);
		expect(nested.update("nonexistent", { name: "x" })).toBeUndefined();
		expect(nested.remove("nonexistent")).toBe(false);
		expect(existsSync(dir)).toBe(false);

		nested.add(makeJob());
		expect(existsSync(dir)).toBe(true);
		expect(existsSync(join(dir, "sess.json"))).toBe(true);
		expect(readFileSync(join(dir, ".gitignore"), "utf-8")).toBe("*\n");
		expect(existsSync(join(tmp, ".gitignore"))).toBe(false);

		const dir2 = join(tmp, "custom", ".pi", "subagent-schedules");
		mkdirSync(dir2, { recursive: true });
		writeFileSync(join(dir2, ".gitignore"), "*.json\n");
		new ScheduleStore(join(dir2, "sess.json")).add(makeJob());
		expect(readFileSync(join(dir2, ".gitignore"), "utf-8")).toBe("*.json\n");
	});

	it("deleteFileIfEmpty unlinks file only when no jobs remain", () => {
		const job = makeJob();
		store.add(job);
		store.deleteFileIfEmpty();
		expect(existsSync(file)).toBe(true);
		store.remove(job.id);
		store.deleteFileIfEmpty();
		expect(existsSync(file)).toBe(false);
	});
});
