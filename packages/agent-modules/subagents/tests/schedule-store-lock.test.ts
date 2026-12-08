import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, releaseLock, ScheduleStore } from "../src/schedule-store.js";
import * as fx from "../test/helpers/suite-b-fixtures.js";

const storeUrl = new URL("../src/schedule-store.ts", import.meta.url).href;
const temps = fx.createTempDirs("schedule-store-lock-test-");
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid!;

function runChildScript(script: string, args: string[]): Promise<{ code: number; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--experimental-strip-types", "-e", script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (chunk: Buffer) => void (stderr += chunk.toString("utf8")));
		child.on("error", reject);
		child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
	});
}

const workerScript = (prefix: string, updateFirst = false) => `
const [filePath, workerIdx] = process.argv.slice(1);
const { ScheduleStore } = await import(${JSON.stringify(storeUrl)});
const store = new ScheduleStore(filePath), idx = Number(workerIdx);
for (let i = 0; i < 3; i += 1) {
	const id = \`${prefix}w\${idx}-j\${i}\`;
	store.add({ id, name: id, description: "w", schedule: "5m", scheduleType: "interval", intervalMs: 300000, subagent_type: "worker", prompt: "run", enabled: true, createdAt: new Date().toISOString(), runCount: 0 });
}
${updateFirst ? `store.update(\`w\${idx}-j0\`, { runCount: idx + 1, lastStatus: "success" });` : ""}`;

async function runWorkers(script: string, file: string, count = 6) {
	const results = await Promise.all(Array.from({ length: count }, (_, idx) => runChildScript(script, [file, String(idx)])));
	for (const res of results) expect(res.code, res.stderr).toBe(0);
}

describe("ScheduleStore lock hardening", () => {
	let tmp: string;
	beforeEach(() => void (tmp = temps.dir()));
	afterEach(() => void temps.cleanup());
	const expectCleanDir = (name: string) => expect(readdirSync(tmp).sort()).toEqual([".gitignore", name]);

	it("writes unique owner tokens, verifies ownership on release, and never throws on missing locks", () => {
		const lockPath = join(tmp, "s.json.lock");
		const token1 = acquireLock(lockPath);
		try {
			const payload = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number; token: string; ts: number };
			expect(payload).toMatchObject({ pid: process.pid, token: token1 });
			expect(Number.isFinite(payload.ts)).toBe(true);
		} finally {
			releaseLock(lockPath, token1);
		}
		expect(existsSync(lockPath)).toBe(false);

		const token2 = acquireLock(lockPath);
		expect(token2).not.toBe(token1);
		const cases = [
			{ pid: process.ppid, token: "other-owner-token", ts: Date.now() },
			{ pid: process.pid, token: "different-same-pid-token", ts: Date.now() },
		];
		for (const replacement of cases) {
			const raw = JSON.stringify(replacement);
			writeFileSync(lockPath, raw, "utf8");
			expect(() => releaseLock(lockPath, token2)).not.toThrow();
			expect(existsSync(lockPath)).toBe(true);
			expect(readFileSync(lockPath, "utf8")).toBe(raw);
		}
		expect(() => releaseLock(lockPath, "different-same-pid-token")).not.toThrow();
		expect(existsSync(lockPath)).toBe(false);
		expect(() => releaseLock(lockPath, "already-gone")).not.toThrow();
	});

	it("recovers aged live-PID locks and dead-PID locks via atomic rename without leaving stale claim files", () => {
		const file = join(tmp, "s.json");
		const lockPath = `${file}.lock`;
		writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), token: "dead-token", ts: Date.now() }), "utf8");
		const store = new ScheduleStore(file);
		store.add(fx.makeScheduledJob({ id: "after-dead" }));
		expect(store.list().map((j) => j.id)).toEqual(["after-dead"]);
		expectCleanDir("s.json");

		const holder = spawn("sleep", ["30"]);
		try {
			writeFileSync(lockPath, JSON.stringify({ pid: holder.pid, token: "aged-live-token", ts: Date.now() - 60_000 }), "utf8");
			const token = acquireLock(lockPath, { staleMs: 1_000, maxWaitMs: 500 });
			try {
				expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid, token });
			} finally {
				releaseLock(lockPath, token);
			}
			expectCleanDir("s.json");
		} finally {
			holder.kill();
		}
	});

	it("recovers a contended stale lock atomically across processes without deleting any freshly acquired lock", async () => {
		const file = join(tmp, "contended.json");
		writeFileSync(`${file}.lock`, JSON.stringify({ pid: deadPid(), token: "contended-stale", ts: Date.now() - 60_000 }), "utf8");
		await runWorkers(workerScript("stale-"), file);
		const expected = Array.from({ length: 6 }, (_, idx) => [0, 1, 2].map((i) => `stale-w${idx}-j${i}`))
			.flat()
			.sort();
		expect(
			new ScheduleStore(file)
				.list()
				.map((j) => j.id)
				.sort(),
		).toEqual(expected);
		expectCleanDir("contended.json");
	});

	it("preserves all jobs and updates across concurrent cross-process ScheduleStore mutations without orphan lock files", async () => {
		const file = join(tmp, "concurrent.json");
		await runWorkers(workerScript("", true), file);
		const byId = new Map(new ScheduleStore(file).list().map((job) => [job.id, job]));
		expect(byId.size).toBe(18);
		for (let idx = 0; idx < 6; idx++) {
			for (let i = 0; i < 3; i++) expect(byId.has(`w${idx}-j${i}`), `w${idx}-j${i}`).toBe(true);
			expect(byId.get(`w${idx}-j0`)).toMatchObject({ runCount: idx + 1, lastStatus: "success" });
		}
		expectCleanDir("concurrent.json");
	});
});
