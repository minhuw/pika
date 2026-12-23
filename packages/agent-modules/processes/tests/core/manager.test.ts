import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { groupAlive, pidAlive } from "../../src/core/group.ts";
import { createProcessManager, createProcessManagerForTest } from "../../src/manager.ts";
import { isLiveStatus, type ProcessEvent, type ProcessInfo, type ProcessManager } from "../../src/types.ts";
import { NODE, SH, sleep, until, useCleanups } from "../facade/fakes.ts";

const { add: onCleanup, tempDir, attach, realManager: setup } = useCleanups();
const gone = (pid: number, ms = 3000) => until(() => !pidAlive(pid), ms);
const countCmd = (n: number) => `i=1; while [ $i -le ${n} ]; do echo "line $i"; i=$((i+1)); done`;
const modeOf = (p: string) => fs.statSync(p).mode & 0o777;
const liveOf = (m: ProcessManager) => m.list().filter((p) => isLiveStatus(p.status));

function setupForTest() {
	const cwd = tempDir();
	const { manager, relaunchWithoutStop } = createProcessManagerForTest({ stateDir: path.join(cwd, "state"), shell: SH });
	return { ...attach(manager, cwd), relaunchWithoutStop };
}
const writeScript = (dir: string, name: string, body: string, exec = true) => { const f = path.join(dir, name); fs.writeFileSync(f, `${body}\n`); return `${exec ? "exec " : ""}${NODE} ${JSON.stringify(f)}`; };
async function freePort(): Promise<number> {
	const srv = net.createServer();
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	const { port } = srv.address() as net.AddressInfo;
	await new Promise((r) => srv.close(r));
	return port;
}
const serverScript = (dir: string) =>
	writeScript(dir, "server.cjs", 'const [p,d,pr]=process.argv.slice(2);setTimeout(()=>require("node:http").createServer((_,r)=>r.end("ok")).listen(Number(p),"127.0.0.1",()=>{if(pr)console.log("  Local:   \\x1b[36mhttp://127.0.0.1:"+p+"/\\x1b[0m")}),Number(d));', false);
const writeChildWorker = (cwd: string, name: string, runsFile: string, opts: { slowTerm?: boolean; ready?: boolean } = {}) =>
	writeScript(
		cwd, name,
		`const fs=require("node:fs"),{spawn}=require("node:child_process"),child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});
fs.appendFileSync(${JSON.stringify(runsFile)},process.pid+","+child.pid+"\\n");
${opts.slowTerm ? 'process.on("SIGTERM",()=>setTimeout(()=>{try{child.kill("SIGKILL")}catch{}process.exit(0)},200));' : ""}${opts.ready === false ? "" : 'console.log("ready "+process.pid);'}setInterval(()=>{},1000);`,
	);
const readPidPairs = (file: string): Array<[number, number]> =>
	fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(",").map(Number) as [number, number]) : [];
function killRecordedPids(file: string): void {
	if (!fs.existsSync(file)) return;
	for (const raw of fs.readFileSync(file, "utf8").split(/[\n,]+/)) {
		const pid = Number(raw.trim());
		if (Number.isInteger(pid) && pid > 0) { try { process.kill(-pid, "SIGKILL"); } catch {} try { process.kill(pid, "SIGKILL"); } catch {} }
	}
}
function captureRejections(): unknown[] {
	const list: unknown[] = [];
	const onRej = (r: unknown) => list.push(r);
	process.on("unhandledRejection", onRej);
	onCleanup(() => { process.off("unhandledRejection", onRej); });
	return list;
}
function watchdogAlive(pgid: number): boolean {
	const marker = `processes-watchdog ${process.pid} ${pgid}`;
	return execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8" }).split("\n").some((l) => { const t = l.trim(), sp = t.indexOf(" "); return sp > 0 && Number(t.slice(0, sp)) !== process.pid && t.includes(marker); });
}
function trackActiveTimeouts() {
	const active = new Set<ReturnType<typeof setTimeout>>();
	const [realSet, realClear] = [globalThis.setTimeout, globalThis.clearTimeout];
	const setSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
		let h!: ReturnType<typeof setTimeout>;
		h = realSet((...a: unknown[]) => { active.delete(h); cb(...a); }, ms, ...args);
		active.add(h);
		return h;
	}) as typeof setTimeout);
	const clearSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((h?: ReturnType<typeof setTimeout>) => { if (h !== undefined) active.delete(h); return realClear(h); }) as typeof clearTimeout);
	const restore = () => { setSpy.mockRestore(); clearSpy.mockRestore(); };
	onCleanup(restore);
	return { active, restore };
}
function shutdownOnStart(manager: ProcessManager, match: (p: ProcessInfo) => boolean = () => true) {
	const state: { pid?: number; promise?: Promise<void> } = {};
	manager.subscribe((e) => { if (e.type === "changed" && e.process.status === "starting" && match(e.process) && !state.promise) { state.pid = e.process.pid; state.promise = manager.shutdown(); } });
	return state;
}
async function startWorker(s: ReturnType<typeof setup>, file: string, opts: { slowTerm?: boolean; ready?: boolean; timeoutSeconds?: number } = {}) {
	const runsFile = path.join(s.cwd, `${file}.runs`);
	s.onAfterShutdown(() => killRecordedPids(runsFile));
	const cmd = writeChildWorker(s.cwd, file, runsFile, opts);
	if (opts.ready === false) return { runsFile, cmd, first: undefined as unknown as ProcessInfo };
	const { process: first } = await s.start(cmd, { name: "srv", ready: { pattern: "^ready \\d+$", ...(opts.timeoutSeconds ? { timeoutSeconds: opts.timeoutSeconds } : {}) } });
	await s.next("ready", 5000, (e) => e.process.pid === first.pid);
	return { runsFile, cmd, first };
}
function expectActiveReady(info: ProcessInfo, expected: Partial<ProcessInfo>) {
	expect(info).toMatchObject({ status: "ready", ...expected });
	expect([info.exitCode, info.signal, info.endedAt]).toEqual([undefined, undefined, undefined]);
}
const assertPairsDead = (runsFile: string) => { for (const [p, c] of readPidPairs(runsFile)) expect([groupAlive(p), pidAlive(p), groupAlive(c), pidAlive(c)]).toEqual([false, false, false, false]); };

describe("lifecycle", () => {
	it("records the exit code and emits one exit event with the tail", async () => {
		const { task, events, next } = setup();
		expect((await task("echo hello; sleep 0.3; exit 7")).status).toBe("running");
		expect(await next("exit")).toMatchObject({ requested: false, tail: ["hello"], process: { status: "exited", exitCode: 7 } });
		await sleep(200);
		expect(events.filter((e) => e.type === "exit")).toHaveLength(1);
	});
	it("shows an immediate exit in the start result", async () => { expect(await setup().task("exit 3")).toMatchObject({ status: "exited", exitCode: 3 }); });
	it("throws a clear error when the cwd does not exist", async () => {
		const { manager, start, cwd } = setup();
		await expect(start("true", { cwd: path.join(cwd, "missing") })).rejects.toThrow(/Failed to start "true" in .*missing/);
		expect(manager.list()).toEqual([]);
	});
	it("escalates to SIGKILL for a group that traps TERM and kills grandchildren", async () => {
		const { manager, task, next } = setup();
		const info = await task("trap '' TERM; sleep 30 & echo $!; wait");
		await until(() => manager.get(info.id).logBytes > 0);
		const grandchild = Number((await manager.logs(info.id)).lines[0]);
		expect(pidAlive(grandchild)).toBe(true);
		expect(await manager.stop(info.id, 300)).toMatchObject({ outcome: "killed", process: { status: "stopped" } });
		expect([await gone(grandchild), (await next("exit")).requested, (await manager.stop(info.id)).outcome]).toEqual([true, true, "already"]);
	});
	it("kills leftover group members when the shell exits on its own", async () => {
		const { manager, task, next } = setup();
		const info = await task("sleep 30 >/dev/null 2>&1 & echo $!");
		await next("exit");
		expect(await gone(Number((await manager.logs(info.id)).lines[0]))).toBe(true);
	});
	it("restarts with the same id, a separator, and restarts + 1", async () => {
		const { manager, start, events, next } = setup();
		const { process: first } = await start("echo run; sleep 30", { name: "srv", ready: { pattern: "^run$" } });
		await next("ready");
		const second = await manager.restart("srv");
		expect([second.id, second.name, second.restarts, second.pid !== first.pid]).toEqual([first.id, "srv", 1, true]);
		await next("ready", 5000, (e) => e.process.restarts === 1);
		expect([(await manager.logs("srv")).lines, events.filter((e) => e.type === "exit").map((e) => e.type === "exit" && e.requested)]).toEqual([["run", "--- restart 1 ---", "run"], [true]]);
	});
	it("serializes concurrent restart() calls on the same record without leaking intermediate processes", async () => {
		const s = setup();
		const { manager, events, next } = s;
		const { runsFile, first } = await startWorker(s, "worker.cjs");
		const [r1, r2, r3] = await Promise.all([manager.restart(first.id), manager.restart("srv"), manager.restart(first.id)]);
		await next("ready", 5000, (e) => e.process.restarts === 3 && e.process.pid === r3.pid);
		const [allPids, recorded] = [[first.pid!, r1.pid!, r2.pid!, r3.pid!], readPidPairs(runsFile)];
		const idxs = recorded.map(([pid]) => allPids.indexOf(pid));
		expect([[r1.id, r2.id, r3.id], [r1.restarts, r2.restarts, r3.restarts], new Set(allPids).size, recorded.length >= 2 && recorded.length <= 4, recorded[0]![0], recorded.at(-1)![0], idxs.every((idx, i) => idx >= 0 && (i === 0 || idx > idxs[i - 1]!))]).toEqual([
			[first.id, first.id, first.id], [1, 2, 3], 4, true, first.pid, r3.pid, true,
		]);
		for (const pid of [first.pid!, r1.pid!, r2.pid!]) expect([await gone(pid), groupAlive(pid)]).toEqual([true, false]);
		for (const [p, c] of recorded.slice(0, -1)) expect([await gone(p), await gone(c)]).toEqual([true, true]);
		const finalChild = recorded.at(-1)![1];
		await sleep(250);
		expect([pidAlive(r3.pid!), pidAlive(finalChild)]).toEqual([true, true]);
		expectActiveReady(manager.get(first.id), { id: first.id, name: "srv", pid: r3.pid, restarts: 3 });

		const exits = events.filter((e): e is Extract<ProcessEvent, { type: "exit" }> => e.type === "exit");
		const lines = (await manager.logs("srv")).lines;
		expect([exits.length, exits.every((e) => e.requested), lines]).toEqual([3, true, [
			`ready ${first.pid}`, "--- restart 1 ---", ...(lines.includes(`ready ${r1.pid}`) ? [`ready ${r1.pid}`] : []),
			"--- restart 2 ---", ...(lines.includes(`ready ${r2.pid}`) ? [`ready ${r2.pid}`] : []), "--- restart 3 ---", `ready ${r3.pid}`,
		]]);
		const readyPids = new Set(events.filter((e): e is Extract<ProcessEvent, { type: "ready" }> => e.type === "ready").map((e) => e.process.pid));
		const parents = recorded.map(([pid]) => pid);
		expect([readyPids.has(first.pid), readyPids.has(r3.pid)]).toEqual([true, true]);
		for (const pid of [r1.pid!, r2.pid!]) { if (readyPids.has(pid)) expect(lines).toContain(`ready ${pid}`); if (lines.includes(`ready ${pid}`)) expect(parents).toContain(pid); }
		await manager.shutdown();
		expect([await gone(r3.pid!), await gone(finalChild)]).toEqual([true, true]);
	});
	it("recovers per-record restart serialization after a failed restart", async () => {
		const { manager, task } = setup();
		await expect(manager.restart("missing")).rejects.toThrow(/Unknown process/);
		const first = await task("sleep 30", { name: "srv" });
		await manager.stop(first.id, 300);
		const blocker = await task("sleep 30", { name: "srv" });
		await expect(manager.restart(first.id)).rejects.toThrow(/Another live process/);
		await manager.stop(blocker.id, 300);
		const restarted = await manager.restart(first.id);
		expect([restarted.id, restarted.name, restarted.status, restarted.restarts, pidAlive(restarted.pid!)]).toEqual([first.id, "srv", "running", 1, true]);
	});
	it.each(["after-relaunch", "mid-track"] as const)("ignores a stale run (%s) without corrupting or killing the replacement", async (phase) => {
		const { cwd, manager, start, relaunchWithoutStop, events, next } = setupForTest();
		const holderFile = path.join(cwd, "holder.pid");
		onCleanup(() => killRecordedPids(holderFile));
		const body = phase === "after-relaunch"
			? 'process.on("SIGUSR1",()=>{console.log("ERROR stale-boom");process.exit(9)});process.on("SIGUSR2",()=>console.log("alive "+process.pid));console.log("ready "+process.pid);setInterval(()=>{},1000);'
			: `const fs=require("node:fs"),{spawn}=require("node:child_process");process.on("SIGUSR1",()=>{const h=spawn(process.execPath,["-e","setTimeout(()=>process.exit(0),400)"],{stdio:["ignore",1,2]});fs.writeFileSync(${JSON.stringify(holderFile)},String(h.pid));process.exit(7)});console.log("ready "+process.pid);setInterval(()=>{},1000);`;
		const { process: first } = await start(writeScript(cwd, `${phase}.cjs`, body), { name: "srv", ready: { pattern: "^ready \\d+$" }, ...(phase === "after-relaunch" ? { errorPattern: "^ERROR" } : {}) });
		onCleanup(() => { if (first.pid !== undefined) try { process.kill(-first.pid, "SIGKILL"); } catch {} });
		await next("ready", 5000, (e) => e.process.pid === first.pid);

		let second: ProcessInfo;
		let waitId: string | undefined;
		let before = events.length;
		if (phase === "after-relaunch") {
			second = await relaunchWithoutStop(first.id);
			expect(second.pid).not.toBe(first.pid);
			await next("ready", 5000, (e) => e.process.pid === second.pid);
			waitId = manager.wait(first.id, { until: "exit" });
			before = events.length;
			process.kill(first.pid!, "SIGUSR1");
			expect(await gone(first.pid!)).toBe(true);
		} else {
			process.kill(first.pid!, "SIGUSR1");
			expect(await gone(first.pid!)).toBe(true);
			const holderPid = Number(fs.readFileSync(holderFile, "utf8").trim());
			second = await relaunchWithoutStop(first.id);
			await next("ready", 5000, (e) => e.process.pid === second.pid);
			expect(await gone(holderPid)).toBe(true);
		}
		await sleep(300);
		expect([pidAlive(second.pid!), events.slice(before).filter((e) => e.type === "exit" || e.type === "error_output" || e.type === "wait_done")]).toEqual([true, []]);
		expectActiveReady(manager.get(first.id), { id: first.id, pid: second.pid });
		if (phase === "after-relaunch") {
			process.kill(second.pid!, "SIGUSR2");
			let lines: string[] = [];
			for (const dl = Date.now() + 2000; Date.now() < dl && !(lines = (await manager.logs(first.id)).lines).includes(`alive ${second.pid}`); ) await sleep(25);
			expect(lines).toContain(`alive ${second.pid}`);
		}
		expect((await manager.stop(first.id, 500)).process).toMatchObject({ id: first.id, pid: second.pid, status: "stopped" });
		expect(await gone(second.pid!)).toBe(true);
		if (waitId) expect([(await next("wait_done", 3000, (e) => e.waitId === waitId)).outcome, events.filter((e) => e.type === "exit").length]).toEqual(["satisfied", 1]);
	});
	it("clear removes finished records and their logs", async () => {
		const { manager, task } = setup();
		const done = await task("echo x");
		await task("sleep 30");
		await sleep(300);
		expect([manager.clear(), fs.existsSync(done.logPath), manager.list().map((i) => i.status)]).toEqual([1, false, ["running"]]);
	});
	it("FIFO-evicts exited process records along with primary and rotated logs while keeping live processes", async () => {
		const { manager, task, next } = setup({ maxExited: 2, maxLogBytes: 120 });
		const liveProc = await task("sleep 30", { name: "keeper" });
		const finished: ProcessInfo[] = [];
		for (let i = 1; i <= 4; i++) {
			const proc = await task(countCmd(30), { name: `job-${i}` });
			await next("exit", 5000, (e) => e.process.id === proc.id);
			finished.push(proc);
		}
		// Only the 2 newest exited records plus the live process remain.
		const remainingNames = manager.list().map((p) => p.name);
		expect(remainingNames).toEqual(["keeper", "job-3", "job-4"]);
		for (const evicted of finished.slice(0, 2)) {
			expect(fs.existsSync(evicted.logPath)).toBe(false);
			expect(fs.existsSync(`${evicted.logPath}.1`)).toBe(false);
			expect(() => manager.get(evicted.id)).toThrow(/Unknown process/);
		}
		for (const kept of finished.slice(2)) {
			expect(fs.existsSync(kept.logPath)).toBe(true);
			expect(fs.existsSync(`${kept.logPath}.1`)).toBe(true);
		}
		expect(manager.get(liveProc.id).status).toBe("running");
	});
	it("skips spawning a watchdog for attached processes until detached, then reaps it on stop", async () => {
		const { manager, start } = setup();
		const { process: attached } = await start("sleep 30", { ready: false, attached: true, reuse: false });
		await sleep(100);
		expect(watchdogAlive(attached.pid!)).toBe(false);

		const detached = manager.detach(attached.id);
		expect(detached.attached).toBe(false);
		expect(await until(() => watchdogAlive(attached.pid!), 1500, 25)).toBe(true);

		await manager.stop(attached.id, 300);
		expect(await until(() => !watchdogAlive(attached.pid!), 1500, 25)).toBe(true);
	});
	it("caps detected local URLs at LIMITS.maxUrls and short-circuits further URL scanning", async () => {
		const { manager, task, events, next } = setup();
		const lines = Array.from({ length: 10 }, (_, i) => `echo "http://127.0.0.1:${5000 + i}/"`).join("; ");
		const info = await task(lines);
		await next("exit", 5000, (e) => e.process.id === info.id);
		const final = manager.get(info.id);
		expect(final.urls).toEqual([
			"http://127.0.0.1:5000/",
			"http://127.0.0.1:5001/",
			"http://127.0.0.1:5002/",
			"http://127.0.0.1:5003/",
			"http://127.0.0.1:5004/",
		]);
		const urlChangedEvents = events.filter((e) => e.type === "changed" && e.process.id === info.id && e.process.urls.length > 0 && e.process.status === "running");
		expect(urlChangedEvents.length).toBeLessThanOrEqual(5);
	});
});

describe("readiness", () => {
	it.each(["pattern", "port+url", "auto-url"] as const)("becomes ready via %s", async (mode) => {
		const { start, next, cwd } = setup();
		if (mode === "pattern") {
			await start("sleep 0.2; printf '\\033[32mListening\\033[0m on 9\\n'; sleep 30", { ready: { pattern: "^Listening on \\d+$" } });
			expect(await next("ready")).toMatchObject({ via: "pattern", process: { status: "ready" } });
		} else {
			const port = await freePort(), url = `http://127.0.0.1:${port}/`;
			await start(`${serverScript(cwd)} ${port} ${mode === "port+url" ? "300" : "200 print"}`, mode === "port+url" ? { ready: { port, url } } : {});
			const ready = await next("ready");
			if (mode === "port+url") { expect(["port", "url"]).toContain(ready.via); expect(ready.process.readyAt).toBeGreaterThan(ready.process.startedAt); }
			else expect(ready).toMatchObject({ via: "auto-url", process: { urls: [url] } });
		}
	});
	it("emits ready_timeout once and keeps the process running", async () => {
		const { manager, start, events, next } = setup();
		const { process: info } = await start("echo booting; sleep 30", { ready: { pattern: "never", timeoutSeconds: 0.3 } });
		expect((await next("ready_timeout")).tail).toEqual(["booting"]);
		await sleep(400);
		expect([events.filter((e) => e.type === "ready_timeout").length, manager.get(info.id).status]).toEqual([1, "starting"]);
	});
	it("rejects a timeout above Node's timer limit without starting a process", async () => {
		const { manager, start, events } = setup();
		await expect(start("sleep 30", { ready: { timeoutSeconds: 3_600_000 } })).rejects.toThrow("ready.timeoutSeconds is in seconds and must be at most 2147483.647, got 3600000.");
		expect(events).toEqual([]);
		expect(manager.list()).toEqual([]);
	});
});

it("rate-limits error output with a suppressed count", async () => {
	const { task, next } = setup({ errorCooldownMs: 400 });
	await task('i=1; while [ $i -le 15 ]; do echo "ERROR $i"; echo ok; i=$((i+1)); done; sleep 30', { errorPattern: "^ERROR" });
	const first = await next("error_output");
	expect(first).toMatchObject({ lines: ["ERROR 1"], suppressed: 0 });
	expect(await next("error_output", 2000, (e) => e !== first)).toMatchObject({ lines: Array.from({ length: 10 }, (_, i) => `ERROR ${i + 2}`), suppressed: 4 });
});

describe("logs", () => {
	it("reads the tail, filters, and follows a cursor", async () => {
		const { manager, task, next } = setup();
		const info = await task(countCmd(100));
		await next("exit");
		expect([(await manager.logs(info.id, { tail: 3 })).lines, (await manager.logs(info.id, { filter: "^line 9\\d$" })).lines.length, manager.get(info.id).logBytes]).toEqual([["line 98", "line 99", "line 100"], 10, fs.statSync(info.logPath).size]);
		await expect(manager.logs(info.id, { filter: "[" })).rejects.toThrow(/not a valid regular expression/);
		expect(await manager.logs(info.id, { cursor: 0, maxBytes: 20 })).toMatchObject({ lines: ["line 1", "line 2"], more: true, truncated: false });
	});
	it("rotates large output and reports truncation for stale cursors", async () => {
		const { manager, task, next } = setup({ maxLogBytes: 500 });
		const info = await task(countCmd(200));
		await next("exit");
		const [bytes, read] = [manager.get(info.id).logBytes, await manager.logs(info.id, { cursor: 0 })];
		expect([bytes, fs.existsSync(`${info.logPath}.1`), read.truncated, read.nextCursor, read.lines.at(-1)]).toEqual([Array.from({ length: 200 }, (_, i) => `line ${i + 1}\n`).join("").length, true, true, bytes, "line 200"]);
	});
	it("writes logs under a run dir with an owner marker and sweeps dead old runs", async () => {
		const stateDir = path.join(tempDir(), "state");
		const dirs = ["99999999-1", "99999999-2", `${process.pid}-1`].map((d) => path.join(stateDir, d));
		for (const d of dirs) fs.mkdirSync(d, { recursive: true });
		const old = new Date(Date.now() - 8 * 86_400_000);
		for (const d of [dirs[0]!, dirs[2]!]) fs.utimesSync(d, old, old);
		const { task } = setup({}, stateDir);
		expect(dirs.map((d) => fs.existsSync(d))).toEqual([false, true, true]);
		const info = await task("true", { owner: "t" });
		expect(JSON.parse(fs.readFileSync(path.join(path.dirname(info.logPath), "owner.json"), "utf8")).pid).toBe(process.pid);
	});
	it("enforces 0700 on stateDir and runDir and 0600 on owner.json and log files", async () => {
		const [fresh, stateDir] = [path.join(tempDir(), "fresh-state"), path.join(tempDir(), "state")];
		setup({}, fresh);
		fs.mkdirSync(stateDir, { recursive: true, mode: 0o755 });
		fs.chmodSync(stateDir, 0o755);
		const { task, next } = setup({ maxLogBytes: 200 }, stateDir);
		const quiet = await task("true", { owner: "t" });
		await next("exit", 5000, (e) => e.process.id === quiet.id);
		const noisy = await task(countCmd(60), { owner: "t" });
		await next("exit", 5000, (e) => e.process.id === noisy.id);
		const runDir = path.dirname(quiet.logPath);
		expect([fresh, stateDir, runDir, path.join(runDir, "owner.json"), quiet.logPath, noisy.logPath, `${noisy.logPath}.1`].map(modeOf)).toEqual([0o700, 0o700, 0o700, 0o600, 0o600, 0o600, 0o600]);
	});
});

describe("names and limits", () => {
	it("reuses a live process with the same name, command, and cwd and rejects a clash", async () => {
		const { start } = setup();
		const first = await start("sleep 30", { name: "srv", ready: false });
		expect(await start("sleep 30", { name: "srv", ready: false })).toMatchObject({ reused: true, process: { id: first.process.id } });
		await expect(start("sleep 31", { name: "srv", ready: false })).rejects.toThrow(/already running/);
	});
	it("derives unique default names from the first command word", async () => {
		const { task } = setup();
		expect([(await task("FOO=1 /bin/sleep 30")).name, (await task("sleep 31")).name]).toEqual(["sleep", "sleep-2"]);
	});
	it("enforces maxLive", async () => {
		const { task } = setup({ maxLive: 2 });
		await task("sleep 30");
		await task("sleep 31");
		await expect(task("sleep 32")).rejects.toThrow(/limit reached \(2\)/);
	});
});

describe("attached runs", () => {
	const attached = { ready: false, reuse: false, attached: true } as const;

	it("starts more attached runs than the limit without blocking other starts", async () => {
		const { manager, start } = setup();
		const pending = Array.from({ length: 17 }, () => start("sleep 30", attached));
		await start("sleep 31", { ready: false });
		await Promise.all(pending);
		await start("sleep 32", { ready: false });
		expect(manager.list().filter((info) => info.status === "running")).toHaveLength(19);
	});

	it("starts at the limit and counts a run once detached, even beyond the limit", async () => {
		const { manager, start } = setup({ maxLive: 1 });
		await start("sleep 30", { ready: false });
		const { process: run } = await start("sleep 31", attached);
		expect(manager.detach(run.id)).toMatchObject({ attached: false, status: "running" });
		expect(manager.list().map((info) => info.status)).toEqual(["running", "running"]);
		await manager.stop("sleep");
		await expect(start("sleep 32", { ready: false })).rejects.toThrow(/limit reached \(1\)/);
		await manager.stop(run.id);
		await start("sleep 32", { ready: false });
	});

	it("is never reused by a start with the same command and cwd until detached", async () => {
		const { manager, start } = setup();
		const pending = start("sleep 30", attached);
		const other = await start("sleep 30", { ready: false, owner: "other" });
		const { process: run } = await pending;
		await manager.stop(other.process.id);
		const own = await start("sleep 30", { ready: false });
		for (const { process: info, reused } of [other, own]) {
			expect(reused).toBe(false);
			expect(info.pid).not.toBe(run.pid);
		}
		expect(manager.get(run.id)).toMatchObject({ attached: true, status: "running" });
		await manager.stop(own.process.id);
		manager.detach(run.id);
		expect(await start("sleep 30", { ready: false })).toMatchObject({ reused: true, process: { id: run.id } });
	});

	it("keeps its name taken", async () => {
		const { start } = setup();
		await start("sleep 30", attached);
		await expect(start("sleep 30", { ready: false, name: "sleep" })).rejects.toThrow(/Another live process \(p_[0-9a-f]+\) is named "sleep"/);
	});

	it("is no longer attached after a restart, which ends the call waiting for it", async () => {
		const { manager, start } = setup({ maxLive: 1 });
		const { process: run } = await start("sleep 30", attached);
		expect(await manager.restart(run.id)).toMatchObject({ attached: false, status: "running" });
		await expect(start("sleep 31", { ready: false })).rejects.toThrow(/limit reached \(1\)/);
	});

	it("is stopped by shutdown", async () => {
		const { manager, start } = setup();
		const { process: run } = await start("sleep 30", attached);
		await manager.shutdown();
		expect(manager.get(run.id).status).toBe("stopped");
		expect(groupAlive(run.pid!)).toBe(false);
	});
});

describe("wait", () => {
	it.each([["ready", "sleep 0.3; echo up; sleep 30", { ready: { pattern: "up" } }], ["exit", "sleep 0.3", { ready: false }]] as const)(
		"is satisfied by %s, including when already met",
		async (untilKind, cmd, opts) => {
			const { manager, start, next } = setup();
			const { process: info } = await start(cmd, opts);
			const first = manager.wait(info.id, { until: untilKind });
			expect((await next("wait_done", 3000, (e) => e.waitId === first)).outcome).toBe("satisfied");
			const second = manager.wait(info.id, { until: untilKind });
			expect((await next("wait_done", 500, (e) => e.waitId === second)).outcome).toBe("satisfied");
			if (untilKind === "exit") expect(() => manager.wait(info.id, { until: "ready" })).toThrow(/readiness disabled/);
		},
	);
	it("matches only new lines and reports the matching line", async () => {
		const { manager, task, next } = setup();
		const info = await task("echo done-early; sleep 0.4; echo build done; sleep 30");
		const id = manager.wait(info.id, { until: "match", pattern: "done" });
		expect(await next("wait_done", 3000, (e) => e.waitId === id)).toMatchObject({ outcome: "satisfied", line: "build done" });
	});
	it("times out, reports exited, and can be cancelled", async () => {
		const { manager, task, events, next } = setup();
		const info = await task("sleep 0.5");
		const [timeout, exited, cancelled] = [manager.wait(info.id, { until: "match", pattern: "x", timeoutSeconds: 0.1 }), manager.wait(info.id, { until: "match", pattern: "x" }), manager.wait(info.id, { until: "exit" })];
		expect([manager.cancelWait(cancelled), manager.cancelWait(cancelled), (await next("wait_done", 2000, (e) => e.waitId === timeout)).outcome, (await next("wait_done", 3000, (e) => e.waitId === exited)).outcome]).toEqual([true, false, "timeout", "exited"]);
		await sleep(100);
		expect(events.some((e) => e.type === "wait_done" && e.waitId === cancelled)).toBe(false);
	});
	it("rejects a timeout above Node's timer limit without leaving a wait behind", async () => {
		const { manager, start, events } = setup();
		const { process: info } = await start("sleep 30", { ready: false });
		expect(() => manager.wait(info.id, { until: "exit", timeoutSeconds: 3_600_000 })).toThrow("timeoutSeconds is in seconds and must be at most 2147483.647, got 3600000.");
		expect(manager.get(info.id).status).toBe("running");
		// The exit would satisfy any wait that was registered.
		await manager.stop(info.id);
		expect(events.filter((event) => event.type === "wait_done")).toEqual([]);
	});
});

it("killAllSync SIGKILLs every live group", async () => {
	const { manager, task } = setup();
	const info = await task("sleep 30");
	manager.killAllSync();
	expect(await gone(info.pid!)).toBe(true);
	await sleep(200);
	expect(manager.get(info.id)).toMatchObject({ status: "exited", signal: "SIGKILL" });
});

describe("error isolation", () => {
	it("isolates throwing subscribers so later listeners and exit tracking complete without unhandled rejections", async () => {
		const [rejections, cwd] = [captureRejections(), tempDir()];
		const manager = createProcessManager({ stateDir: path.join(cwd, "state"), shell: SH });
		let thrown = 0;
		manager.subscribe(() => { thrown++; throw new Error("subscriber failure"); });
		const { task, next } = attach(manager, cwd);
		const info = await task("echo hello; sleep 0.2; exit 0");
		const waitId = manager.wait(info.id, { until: "exit" });
		expect(await next("exit")).toMatchObject({ process: { id: info.id, status: "exited", exitCode: 0 }, tail: ["hello"] });
		expect([(await next("wait_done", 5000, (e) => e.waitId === waitId)).outcome, thrown > 0]).toEqual(["satisfied", true]);
		expect(manager.get(info.id)).toMatchObject({ status: "exited", exitCode: 0 });
		await sleep(50);
		expect(rejections).toEqual([]);
	});
	it("isolates track() errors during exit handling without unhandled rejections and lets stop() settle", async () => {
		const rejections = captureRejections();
		const { manager, task, next } = setup();
		const natural = await task("echo before-unlink; sleep 0.3; exit 0");
		await until(() => manager.get(natural.id).logBytes > 0);
		fs.unlinkSync(natural.logPath);
		const waitId = manager.wait(natural.id, { until: "exit" });
		expect(await next("exit", 5000, (e) => e.process.id === natural.id)).toMatchObject({ process: { status: "exited", exitCode: 0 }, tail: [] });
		expect([(await next("wait_done", 5000, (e) => e.waitId === waitId)).outcome, (await manager.stop(natural.id)).outcome]).toEqual(["satisfied", "already"]);
		const stopped = await task("echo gone-before-stop; sleep 30");
		await until(() => manager.get(stopped.id).logBytes > 0);
		fs.unlinkSync(stopped.logPath);
		expect((await manager.stop(stopped.id, 300)).process.status).toBe("stopped");
		await sleep(50);
		expect(rejections).toEqual([]);
	});
	it("ignores ENOENT races during startup sweep for vanishing run dirs and files", async () => {
		const stateDir = path.join(tempDir(), "state");
		const dirs = [1, 2, 3, 4, 5].map((n) => path.join(stateDir, `99999999-${n}`));
		const [danglingDir, statDir, readdirDir, fileDir, freshDir] = dirs;
		for (const d of dirs) fs.mkdirSync(d, { recursive: true });
		const [old, danglingOwner, vanishingFile] = [new Date(Date.now() - 8 * 86_400_000), path.join(danglingDir!, "owner.json"), path.join(fileDir!, "owner.json")];
		fs.writeFileSync(danglingOwner, "{}\n");
		fs.symlinkSync(path.join(stateDir, "missing-target"), path.join(danglingDir!, "dangling.log"));
		fs.writeFileSync(vanishingFile, "{}\n");
		for (const t of [danglingOwner, danglingDir!, statDir!, readdirDir!, vanishingFile, fileDir!]) fs.utimesSync(t, old, old);
		const spyVanish = (method: "statSync" | "readdirSync", hook: (fp: string) => void) => {
			const orig = fs[method];
			const spy = vi.spyOn(fs, method).mockImplementation(((t: fs.PathLike, ...a: unknown[]) => { hook(String(t)); return Reflect.apply(orig, fs, [t, ...a]); }) as never);
			onCleanup(() => spy.mockRestore());
		};
		spyVanish("statSync", (fp) => { if (fp === statDir && fs.existsSync(statDir)) fs.rmSync(statDir, { recursive: true, force: true }); else if (fp === vanishingFile && fs.existsSync(vanishingFile)) fs.unlinkSync(vanishingFile); });
		spyVanish("readdirSync", (fp) => { if (fp === readdirDir && fs.existsSync(readdirDir)) fs.rmSync(readdirDir, { recursive: true, force: true }); });
		const { task } = setup({}, stateDir);
		expect([danglingDir!, statDir!, readdirDir!, fileDir!, freshDir!].map((d) => fs.existsSync(d))).toEqual([false, false, false, false, true]);
		expect((await task("true")).status).toBe("exited");
	});
});

describe("shutdown concurrency", () => {
	it("rejects start() and restart() once shutdown() has begun and after it completes", async () => {
		const { manager, start, task, cwd } = setup();
		const command = writeScript(cwd, "slow-term.cjs", 'process.on("SIGTERM",()=>setTimeout(()=>process.exit(0),250));console.log("up");setInterval(()=>{},1000);');
		const { process: info } = await start(command, { name: "slow", ready: { pattern: "^up$" } });
		const shuttingDown = manager.shutdown();
		for (const call of [task("sleep 30"), task(command, { name: "slow" }), manager.restart(info.id)]) await expect(call).rejects.toThrow(/shutting down/i);
		await shuttingDown;
		for (const call of [task("sleep 30"), manager.restart(info.id)]) await expect(call).rejects.toThrow(/shutting down/i);
		expect([groupAlive(info.pid!), liveOf(manager)]).toEqual([false, []]);
	});
	it("aborts concurrent restart() calls racing with shutdown() while stopping without leaving live children", async () => {
		const s = setup();
		const { runsFile, first } = await startWorker(s, "slow-restart.cjs", { slowTerm: true });
		await Promise.all([s.manager.shutdown(), expect(s.manager.restart(first.id)).rejects.toThrow(/shutting down/i), expect(s.manager.restart(first.id)).rejects.toThrow(/shutting down/i)]);
		await sleep(250);
		const recorded = readPidPairs(runsFile);
		expect([recorded.length, liveOf(s.manager)]).toEqual([1, []]);
		for (const [p, c] of recorded) expect([groupAlive(p), pidAlive(c), await until(() => !watchdogAlive(p), 1000)]).toEqual([false, false, true]);
	});
	it("terminates a replacement child if restart() races with shutdown() mid-launch and drains live()", async () => {
		const s = setup();
		const { runsFile, first } = await startWorker(s, "launch-restart.cjs", { timeoutSeconds: 0.25 });
		const [before, race] = [s.events.length, shutdownOnStart(s.manager, (p) => p.restarts === 1)];
		await expect(s.manager.restart(first.id)).rejects.toThrow(/shutting down/i);
		await race.promise!;
		expect([race.pid !== undefined && race.pid !== first.pid, groupAlive(race.pid!), await until(() => !watchdogAlive(race.pid!), 1000), liveOf(s.manager)]).toEqual([true, false, true, []]);
		assertPairsDead(runsFile);
		await sleep(350);
		expect(s.events.slice(before).filter((e) => e.type === "ready_timeout")).toEqual([]);
	});
	it("terminates a child spawned by concurrent start() racing with shutdown() with no orphan group, watchdog, or leaked timers", async () => {
		// Window 1: shutdown() before child "spawn".
		{
			const cwd = tempDir();
			const [pidsFile, gcFile] = [path.join(cwd, "prespawn.pids"), path.join(cwd, "prespawn.grandchildren")];
			onCleanup(() => { killRecordedPids(pidsFile); killRecordedPids(gcFile); });
			const { manager, events } = attach(createProcessManager({ stateDir: path.join(cwd, "state"), shell: { shell: "/bin/sh", args: ["-c", 'echo $$ >> "$1"; exec /bin/sh -c "$2"', "wrapper", pidsFile] } }), cwd);
			const timeouts = trackActiveTimeouts();
			await Promise.all([manager.shutdown(), expect(manager.start({ command: `sleep 30 & echo $! >> ${JSON.stringify(gcFile)}; wait`, cwd, owner: "test", ready: { pattern: "never", timeoutSeconds: 0.2 } })).rejects.toThrow(/shutting down/i)]);
			expect([timeouts.active.size, manager.list(), events]).toEqual([0, [], []]);
			timeouts.restore();
			await sleep(250);
			for (const file of [pidsFile, gcFile]) {
				if (!fs.existsSync(file)) continue;
				for (const raw of fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean)) expect([groupAlive(Number(raw)), pidAlive(Number(raw)), watchdogAlive(Number(raw))]).toEqual([false, false, false]);
			}
		}
		// Window 2: shutdown() right after "spawn" attaches run, watchdog, readiness timer, and port probe.
		{
			const s = setup();
			const { runsFile, cmd } = await startWorker(s, "postspawn.cjs", { ready: false });
			const [unusedPort, race, timeouts] = [await freePort(), shutdownOnStart(s.manager), trackActiveTimeouts()];
			await expect(s.start(cmd, { ready: { pattern: "never", port: unusedPort, timeoutSeconds: 0.2 } })).rejects.toThrow(/shutting down/i);
			await race.promise!;
			expect(timeouts.active.size).toBe(0);
			timeouts.restore();
			expect([race.pid !== undefined, groupAlive(race.pid!), await until(() => !watchdogAlive(race.pid!), 1000), s.manager.list()]).toEqual([true, false, true, []]);
			assertPairsDead(runsFile);
			await sleep(300);
			expect(s.events.filter((e) => e.type === "ready_timeout")).toEqual([]);
		}
	});
});

export type { ProcessManager };
