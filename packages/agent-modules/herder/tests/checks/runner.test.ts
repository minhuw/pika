import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { killAllChecks, runCheck, runChecks, summarizeOutput } from "../../src/checks/runner.ts";
import { CHECK_ERROR_LINES, CHECK_TAIL_LINES } from "../../src/config.ts";
import type { CheckSpec, OutputStore } from "../../src/types.ts";
import { useTempDirs } from "../support/git-fixture.ts";
import { tempOutputs, until } from "../support/helpers.ts";

const makeTemp = useTempDirs("herder-checks-");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const spec = (command: string, timeoutMs = 5_000, id = "c"): CheckSpec => ({ id, command, timeoutMs, integrate: false });
const waitDead = (pidFile: string) => until(() => !alive(Number(readFileSync(pidFile, "utf8"))), 2_000);
const waitPid = (pidFile: string) => until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", 2_000);

let dir = "", outputs: OutputStore;
const options = () => ({ cwd: dir, commit: "abc123", outputs });
beforeEach(() => { dir = makeTemp(); outputs = tempOutputs(dir); });

describe("runCheck", () => {
	it("passes on exit 0, fails on non-zero, inherits env, ignores stdin, and reports missing cwd", async () => {
		const ok = await runCheck(spec("echo out; echo err >&2; pwd"), options());
		expect(ok).toMatchObject({ id: "c", commit: "abc123", exitCode: 0, timedOut: false, passed: true });
		expect(ok.logRef).toMatch(/^outputs\/[0-9a-f]{64}\.txt$/);
		const log = outputs.read(ok.logRef);
		expect(log).toContain("out\n");
		expect(log).toContain("err\n");
		expect(log).toContain(`${realpathSync(dir)}\n`);
		expect(ok.tail).toBe(summarizeOutput(log));
		expect(ok.durationMs).toBeGreaterThanOrEqual(0);

		expect(await runCheck(spec("echo 'test failed: x'; exit 3"), options())).toMatchObject({ exitCode: 3, timedOut: false, passed: false, tail: "test failed: x" });

		process.env.HERDER_CHECK_TEST = "inherited";
		try { expect((await runCheck(spec('test "$HERDER_CHECK_TEST" = inherited'), options())).passed).toBe(true); }
		finally { delete process.env.HERDER_CHECK_TEST; }

		expect(await runCheck(spec("cat; echo done", 2_000), options())).toMatchObject({ passed: true, tail: "done" });

		const missing = join(dir, "missing");
		const miss = await runCheck(spec("true"), { ...options(), cwd: missing });
		expect(miss).toMatchObject({ exitCode: null, timedOut: false, passed: false });
		expect(outputs.read(miss.logRef)).toBe(`check directory ${missing} does not exist\n`);
	});

	it("times out, kills SIGTERM-ignoring children, and kills background children holding or detaching pipes", async () => {
		const t0 = performance.now();
		const timed = await runCheck(spec("echo starting; sleep 30", 300), options());
		expect(timed).toMatchObject({ exitCode: null, timedOut: true, passed: false, tail: "starting" });
		expect(timed.durationMs).toBeGreaterThanOrEqual(250);
		expect(performance.now() - t0).toBeLessThan(3_000);

		const p1 = join(dir, "c1.pid");
		expect((await runCheck(spec(`sh -c 'trap "" TERM; sleep 30' & echo $! > "${p1}"; wait`, 300), options())).timedOut).toBe(true);
		expect(Number(readFileSync(p1, "utf8"))).toBeGreaterThan(0);
		await waitDead(p1);

		for (const [name, cmd, timeoutMs, tail] of [
			["pipe-holder", `sleep 30 & echo $! > "PID"; echo leader done`, 10_000, "leader done"],
			["pipe-grace", `sleep 30 & echo $! > "PID"; echo leader done`, 100, "leader done"],
			["detached", `sleep 30 >/dev/null 2>&1 & echo $! > "PID"`, 5_000, ""],
		] as const) {
			const pf = join(dir, `${name}.pid`), s0 = performance.now();
			const res = await runCheck(spec(cmd.replace("PID", pf), timeoutMs), options());
			expect(performance.now() - s0).toBeLessThan(3_000);
			expect(res).toMatchObject({ exitCode: 0, timedOut: false, passed: true, tail });
			await waitDead(pf);
		}
	});

	it("kills process groups on abort, killAllChecks, and host process exit", async () => {
		const pAbort = join(dir, "abort.pid"), ac = new AbortController(), reason = new Error("stopped");
		const pendingAbort = runCheck(spec(`sleep 30 & echo $! > "${pAbort}"; wait`, 10_000), { ...options(), signal: ac.signal });
		await waitPid(pAbort);
		ac.abort(reason);
		await expect(pendingAbort).rejects.toBe(reason);
		await waitDead(pAbort);
		await expect(runCheck(spec("true"), { ...options(), signal: ac.signal })).rejects.toBe(reason);

		const pKill = join(dir, "kill.pid");
		const pendingKill = runCheck(spec(`sleep 30 & echo $! > "${pKill}"; wait`, 30_000), options());
		await waitPid(pKill);
		killAllChecks();
		expect(await pendingKill).toMatchObject({ exitCode: null, timedOut: false, passed: false });
		await waitDead(pKill);

		const pExit = join(dir, "exit.pid"), runnerPath = resolve(import.meta.dirname, "../../src/checks/runner.ts");
		const script = `import { existsSync, readFileSync } from "node:fs";
const { runCheck } = await import(${JSON.stringify(runnerPath)});
runCheck({ id: "c", command: ${JSON.stringify(`sleep 30 & echo $! > "${pExit}"; wait`)}, timeoutMs: 30000, integrate: false }, { cwd: ${JSON.stringify(dir)}, commit: "x", outputs: { put: () => "r", read: () => "" } });
const poll = () => existsSync(${JSON.stringify(pExit)}) && readFileSync(${JSON.stringify(pExit)}, "utf8").trim() ? process.exit(0) : setTimeout(poll, 20);
poll();`;
		const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
		expect(child).toMatchObject({ stderr: "", status: 0 });
		await waitDead(pExit);
	});

	it("caps captured output with omission marker and stores content-addressed logs", async () => {
		const cmd = `printf 'HEAD error\\n'; i=0; while [ $i -lt 2000 ]; do echo "line $i"; i=$((i+1)); done; printf 'last line\\n'`;
		const res = await runCheck(spec(cmd), { ...options(), outputLimits: { headBytes: 64, tailBytes: 256 } });
		expect(res.passed).toBe(true);
		const log = outputs.read(res.logRef);
		expect(log.startsWith("HEAD error\n")).toBe(true);
		expect(log.endsWith("line 1999\nlast line\n")).toBe(true);
		const omitted = /\n… (\d+) bytes omitted …\n/.exec(log);
		expect(omitted).not.toBeNull();
		const total = "HEAD error\n".length + Array.from({ length: 2000 }, (_, i) => `line ${i}\n`.length).reduce((a, b) => a + b, 0) + "last line\n".length;
		expect(Number(omitted?.[1])).toBe(total - 64 - 256);
		expect(log.length).toBe(64 + 256 + omitted![0].length);
		expect(res.tail).toBe(summarizeOutput(log));
		expect(res.tail.split("\n")).toContain("HEAD error");

		const d2 = makeTemp(), out2 = tempOutputs(d2), opts2 = { cwd: d2, commit: "abc123", outputs: out2 };
		const [a, b, c] = [await runCheck(spec("printf 'same\\n'"), opts2), await runCheck(spec("printf 'same\\n'; exit 1", 5_000, "other"), opts2), await runCheck(spec("printf 'different\\n'"), opts2)];
		expect(a.logRef).toBe(b.logRef);
		expect(c.logRef).not.toBe(a.logRef);
		expect(a.logRef).toBe(`outputs/${createHash("sha256").update("same\n").digest("hex")}.txt`);
		expect(readdirSync(join(d2, "outputs")).sort()).toEqual([a.logRef, c.logRef].map((r) => r.slice("outputs/".length)).sort());
	});
});

describe("runChecks & summarizeOutput", () => {
	it("runs every check in order without short-circuiting", async () => {
		const order = join(dir, "order");
		const results = await runChecks([
			spec(`echo a >> "${order}"; exit 1`, 5_000, "a"), spec(`echo b >> "${order}"`, 5_000, "b"),
			spec(`echo c >> "${order}"; sleep 30`, 200, "c"), spec(`echo d >> "${order}"`, 5_000, "d"),
		], options());
		expect(results.map((r) => [r.id, r.passed, r.timedOut])).toEqual([["a", false, false], ["b", true, false], ["c", false, true], ["d", true, false]]);
		expect(readFileSync(order, "utf8")).toBe("a\nb\nc\nd\n");
	});

	it("summarizes short, tailed, error-bearing, huge, and long-line outputs deterministically", () => {
		const lines = (n: number, f = (i: number) => `line ${i}`) => Array.from({ length: n }, (_, i) => f(i));
		expect([summarizeOutput(""), summarizeOutput("a\nb\n"), summarizeOutput("a\r\nb\r\n"), summarizeOutput("\n\nx")]).toEqual(["", "a\nb", "a\nb", "\n\nx"]);
		const l100 = lines(100);
		expect(summarizeOutput(`${l100.join("\n")}\n`)).toBe(["… 60 lines omitted", ...l100.slice(60)].join("\n"));
		expect(summarizeOutput(lines(41).join("\n"))).toBe(["… 1 line omitted", ...lines(41).slice(1)].join("\n"));
		expect(summarizeOutput(lines(CHECK_TAIL_LINES).join("\n"))).toBe(lines(CHECK_TAIL_LINES).join("\n"));

		const l200 = lines(200, (i) => (i === 5 ? "Error: first" : i === 7 ? "build FAILED" : i === 190 ? "error in tail" : `line ${i}`));
		expect(summarizeOutput(l200.join("\r\n"))).toBe(["… 5 lines omitted", "Error: first", "… 1 line omitted", "build FAILED", "… 152 lines omitted", ...l200.slice(160)].join("\n"));
		const many = lines(100, (i) => (i < 60 ? `error ${i}` : `ok ${i}`));
		expect(summarizeOutput(many.join("\n")).split("\n")).toEqual([...many.slice(0, CHECK_ERROR_LINES), "… 40 lines omitted", ...many.slice(60)]);

		const big = `${lines(500_000, (i) => (i % 50_000 === 0 ? `fail ${i}` : `x ${i}`)).join("\n")}\n`;
		const t0 = performance.now(), summary = summarizeOutput(big);
		expect(performance.now() - t0).toBeLessThan(1_000);
		expect(summary).toBe(summarizeOutput(big));
		const kept = summary.split("\n");
		expect(kept.filter((l) => l.startsWith("fail"))).toEqual(lines(10, (i) => `fail ${i * 50_000}`));
		expect(kept.slice(-CHECK_TAIL_LINES)).toEqual(lines(500_000).slice(-CHECK_TAIL_LINES).map((l) => l.replace("line", "x")));

		const clipped = summarizeOutput(`${"y".repeat(100_000)}\nend`);
		expect(clipped.length).toBeLessThan(2_100);
		expect(clipped.endsWith("\nend")).toBe(true);
	});
});
