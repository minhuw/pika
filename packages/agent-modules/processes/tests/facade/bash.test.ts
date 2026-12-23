import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { registerBash, type BashTiming } from "../../src/bash.ts";
import type { ProcessEvent, ProcessInfo, ProcessManager } from "../../src/types.ts";
import { createCtx, createPi, FakeManager, NODE, sleep, useCleanups } from "./fakes.ts";

const { realManager } = useCleanups();
const text = (r: { content: { type: string; text?: string }[] }) => r.content.map((p) => p.text ?? "").join("");
const exitEv = (p: ProcessInfo, exitCode: number): ProcessEvent => ({ type: "exit", process: { ...p, status: "exited", exitCode }, requested: false, tail: [] });
const inputEv = (source: string) => ({ type: "input", text: "hi", source, streamingBehavior: "steer" });

function bindBash(manager: ProcessManager, cwd: string, timing: Partial<BashTiming> = {}, child = false) {
	const pi = createPi();
	registerBash(pi.api, () => manager, () => child, { promoteAfterMs: 60_000, urlSettleMs: 200, inputMinRunMs: 0, ...timing });
	const ctx = { ...createCtx("session-a", { cwd }), sessionManager: { getSessionId: () => "session-a", getSessionFile: () => undefined, getEntries: () => [] } };
	return { pi, ctx, bash: (params: { command: string; timeout?: number }, signal?: AbortSignal) => pi.tools.get("bash")!.execute("call-1", params, signal, undefined, ctx) };
}
const setup = (timing: Partial<BashTiming> = {}, child = false) => { const m = realManager({}, undefined, "processes-bash-"); return { ...m, ...bindBash(m.manager, m.cwd, timing, child) }; };
const setupFake = () => { const fake = new FakeManager(); return { fake, ...bindBash(fake, process.cwd(), { urlSettleMs: 50 }) }; };
function removeOnExit(manager: ProcessManager, mode: "clear" | "discard") {
	let count = 0;
	manager.subscribe((e) => { if (e.type === "exit") count += mode === "clear" ? manager.clear() : (manager.discard(e.process.id), 1); });
	return () => count;
}

describe("bash override", () => {
	it.each([
		["runs in foreground and leaves no record", "echo hi; echo err >&2", false, 0, ["hi", "err"]],
		["reports a nonzero exit as an error", "echo out; exit 3", true, 3, ["Command exited with code 3"]],
	] as const)("%s", async (_name, command, isError, exitCode, snippets) => {
		const { manager, bash } = setup();
		const res = await bash({ command });
		expect([Boolean(res.isError), res.structuredContent.exit_code, manager.list(), snippets.every((s) => text(res).includes(s))]).toEqual([isError, exitCode, [], true]);
	});
	it("kills the command on an explicit timeout", async () => {
		const { manager, bash } = setup({ promoteAfterMs: 100 });
		await expect(bash({ command: "sleep 30", timeout: 1 })).rejects.toThrow("Command timed out after 1 seconds");
		expect(manager.list()).toEqual([]);
	});
	it("rejects a timeout above Node's timer limit without starting a process", async () => {
		const { manager, events, bash } = setup();
		await expect(bash({ command: "sleep 30", timeout: 3_600_000 })).rejects.toThrow("timeout is in seconds and must be at most 2147483.647, got 3600000.");
		expect(events).toEqual([]);
		expect(manager.list()).toEqual([]);
	});
	it("runs a command with the largest allowed timeout", async () => {
		const { bash } = setup();
		const result = await bash({ command: "sleep 0.4; echo done", timeout: 2_147_483.647 });
		expect(text(result)).toContain("done");
		expect(result.structuredContent.exit_code).toBe(0);
	});
	it("kills the process group on abort", async () => {
		const { manager, cwd, bash } = setup();
		const ctrl = new AbortController();
		const pending = bash({ command: `sleep 30 & echo $! > ${cwd}/child; wait` }, ctrl.signal);
		await sleep(400);
		const child = Number(fs.readFileSync(path.join(cwd, "child"), "utf8"));
		ctrl.abort();
		await expect(pending).rejects.toThrow("Command aborted");
		expect(() => process.kill(child, 0)).toThrow();
		expect(manager.list()).toEqual([]);
	});
	it("moves a command without a timeout to the background after promoteAfterMs", async () => {
		const { manager, events, bash } = setup({ promoteAfterMs: 300 });
		const res = await bash({ command: "echo started; sleep 1; echo done" });
		const [proc] = manager.list();
		expect(text(res)).toMatch(/started[\s\S]*moved to the background as process echo \(p_[0-9a-f]+\) because it was still running after 0s/);
		expect([res.isError, res.structuredContent.exit_code, res.structuredContent.process_id]).toEqual([false, undefined, proc!.id]);
		expect(proc).toMatchObject({ attached: false, status: "running", owner: "session-a" });
		await sleep(1200);
		expect(events.find((e) => e.type === "exit")?.process).toMatchObject({ id: proc!.id, attached: false, exitCode: 0 });
	});
	it("keeps a child session's command in the foreground past promoteAfterMs and returns its exit code", async () => {
		const { manager, events, bash } = setup({ promoteAfterMs: 100 }, true);
		const result = await bash({ command: "echo started; sleep 1; echo done; exit 3" });
		expect(text(result)).toContain("done");
		expect(text(result)).not.toContain("moved to the background");
		expect(result.isError).toBe(true);
		expect(result.structuredContent.exit_code).toBe(3);
		expect(events.find((event) => event.type === "exit")?.process).toMatchObject({ attached: true, exitCode: 3 });
		expect(manager.list()).toEqual([]);
	});
	it("kills a child session's command on an explicit timeout", async () => {
		const { manager, bash } = setup({ promoteAfterMs: 100 }, true);
		await expect(bash({ command: "echo started; sleep 30", timeout: 1 })).rejects.toThrow("Command timed out after 1 seconds");
		expect(manager.list()).toEqual([]);
	});
	it("never promotes a command that starts with sleep", async () => {
		const res = await setup({ promoteAfterMs: 100 }).bash({ command: "sleep 0.5; echo woke" });
		expect([text(res).includes("woke"), res.structuredContent.exit_code]).toEqual([true, 0]);
	});
	it.each([["top-level", false], ["child", true]] as const)("moves a %s session's server to the background once it prints a local URL and stays up", async (_kind, child) => {
		const { manager, bash } = setup({}, child);
		const res = await bash({ command: `${NODE} -e 'require("http").createServer((q,r)=>r.end("ok")).listen(0,"127.0.0.1",function(){console.log("Local: http://127.0.0.1:"+this.address().port+"/")})'` });
		expect(text(res)).toMatch(/because it printed http:\/\/127\.0\.0\.1:\d+\/ and kept running/);
		const [proc] = manager.list();
		expect(proc).toMatchObject({ attached: false, status: "running" });
		expect(await (await fetch(proc!.urls[0]!)).text()).toBe("ok");
	});
	it.each([["top-level", false], ["child", true]] as const)("moves a %s session's running commands to the background when the user sends a message", async (_kind, child) => {
		const { pi, ctx, manager, bash } = setup({}, child);
		const pending = bash({ command: "sleep 30" });
		await sleep(300);
		expect(await pi.fire("input", inputEv("extension"), ctx)).toEqual([{ action: "continue" }]);
		await sleep(100);
		expect(manager.list()[0]).toMatchObject({ attached: true });
		await pi.fire("input", inputEv("interactive"), ctx);
		expect(text(await pending)).toContain("because the user sent a new message");
		expect(manager.list()[0]).toMatchObject({ attached: false, status: "running" });
	});
	it.each([["clear", "fast-ok", "fast-fail", "echo fast-ok", "echo fast-fail; exit 4", 4], ["discard", null, "late-exit", null, "sleep 0.25; echo late-exit; exit 5", 5]] as const)(
		"settles cleanly when processes.%s() removes a record on exit before finished()",
		async (remover, okText, failText, okCmd, failCmd, code) => {
			const { manager, bash } = setup();
			const removed = removeOnExit(manager, remover);
			if (okCmd) { const ok = await bash({ command: okCmd }); expect([text(ok).includes(okText!), ok.structuredContent.exit_code, removed()]).toEqual([true, 0, 1]); }
			const failed = await bash({ command: failCmd });
			expect([failed.isError, text(failed).includes(failText), text(failed).includes(`Command exited with code ${code}`), removed(), manager.list()]).toEqual([true, true, true, okCmd ? 2 : 1, []]);
		},
	);
	it.each([["abort", "clear", undefined, "Command aborted"], ["timeout", "discard", 1, "Command timed out after 1 seconds"]] as const)(
		"rejects with %s error when processes.%s() races with stopWith() cleanup",
		async (kind, remover, timeout, expectedError) => {
			const { manager, bash } = setup(timeout ? { promoteAfterMs: 100 } : {});
			const removed = removeOnExit(manager, remover);
			if (kind === "abort") {
				const ctrl = new AbortController();
				const pending = bash({ command: "sleep 30" }, ctrl.signal);
				while (manager.list().length === 0) await sleep(20);
				ctrl.abort();
				await expect(pending).rejects.toThrow(expectedError);
			} else await expect(bash({ command: "sleep 30", timeout })).rejects.toThrow(expectedError);
			expect([removed(), manager.list()]).toEqual([1, []]);
		},
	);
	it("handles an already-discarded record in checkUrl(), promote(), and stopWith() without throwing or hanging", async () => {
		const { fake, pi, ctx, bash } = setupFake();
		let [getCalls, detachCalls, stopCalls] = [0, 0, 0];
		const [origGet, origDetach] = [fake.get.bind(fake), fake.detach.bind(fake)];
		fake.get = (id) => { getCalls++; return origGet(id); };
		fake.detach = (id) => { detachCalls++; return origDetach(id); };
		const startAndDiscard = async (command: string, signal?: AbortSignal) => { const pending = bash({ command }, signal); await sleep(0); const proc = fake.processes[0]!; fake.discard(proc.id); return { pending, proc }; };

		const s1 = await startAndDiscard("echo hi");
		const before = getCalls;
		fake.starts[0]!.onOutput?.(Buffer.from("http://127.0.0.1:8080/\n"));
		expect(getCalls).toBeGreaterThan(before);
		fake.emit(exitEv(s1.proc, 0));
		expect((await s1.pending).structuredContent.exit_code).toBe(0);

		const unsubRace = fake.subscribe((e) => { if (e.type === "exit") { fake.discard(e.process.id); void pi.fire("input", inputEv("interactive"), ctx); } });
		const racing = bash({ command: "echo race" });
		await sleep(0);
		fake.emit(exitEv(fake.processes[0]!, 6));
		unsubRace();
		const raced = await racing;
		expect([detachCalls, raced.isError, text(raced).includes("Command exited with code 6")]).toEqual([1, true, true]);

		for (const asyncThrow of [false, true]) {
			const ctrl = new AbortController();
			const { pending } = await startAndDiscard("sleep 30", ctrl.signal);
			fake.stop = asyncThrow ? async (id) => { stopCalls++; throw new Error(`Unknown process "${id}".`); } : (id) => { stopCalls++; throw new Error(`Unknown process "${id}".`); };
			ctrl.abort();
			await expect(pending).rejects.toThrow("Command aborted");
		}
		expect(stopCalls).toBe(2);
	});
	it("propagates unexpected discard() errors instead of swallowing them or hanging", async () => {
		for (const [mode, msg] of [["exit", "EACCES: unlink failed"], ["abort", "EIO: disk error"]] as const) {
			const { fake, bash } = setupFake();
			fake.discard = () => { throw new Error(msg); };
			const ctrl = new AbortController();
			const pending = bash({ command: mode === "exit" ? "echo boom" : "sleep 30" }, mode === "abort" ? ctrl.signal : undefined);
			await sleep(0);
			if (mode === "exit") fake.emit(exitEv(fake.processes[0]!, 0));
			else ctrl.abort();
			await expect(pending).rejects.toThrow(msg);
		}
	});
	it("avoids 150ms/100ms artificial floors on fast foreground commands and skips per-chunk processes.get() clones", async () => {
		const { manager, bash } = setup();
		let getCalls = 0;
		const origGet = manager.get.bind(manager);
		manager.get = ((idOrName: string) => { getCalls++; return origGet(idOrName); }) as typeof manager.get;

		// Warm up shell spawn, then time 3 fast sequential commands that previously paid >= 250ms each (>= 750ms).
		await bash({ command: "echo warmup" });
		getCalls = 0;
		const t0 = Date.now();
		for (let i = 0; i < 3; i++) {
			const res = await bash({ command: `i=1; while [ $i -le 40 ]; do echo "chunk-line-$i"; i=$((i+1)); done` });
			expect(res.structuredContent.exit_code).toBe(0);
		}
		const elapsedMs = Date.now() - t0;
		expect(getCalls).toBe(0);
		expect(elapsedMs).toBeLessThan(550);
	});
});
