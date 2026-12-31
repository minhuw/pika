import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { GroupHold, LaunchGate } from "../../../sandbox-contract.ts";
import { controlProcess, ProcessControlError, tailUtf8Bytes } from "../../src/control.ts";
import { createProcessManager } from "../../src/manager.ts";
import { createNotifier, COALESCE_MS } from "../../src/notify.ts";
import { createProcessesState } from "../../src/state.ts";
import { createCtx, createPi, FakeManager, info, SH, sleep, until, useCleanups } from "./fakes.ts";

const { add, tempDir } = useCleanups();

describe("controlProcess owner scoping & wire safety", () => {
	it("rejects unknown, attached, name-addressed, and cross-owner process ids", async () => {
		const manager = new FakeManager();
		manager.processes = [
			info({ id: "p_a", name: "dev", owner: "sess_a" }),
			info({ id: "p_b", name: "api", owner: "sess_b" }),
			info({ id: "p_attached", name: "bash", owner: "sess_a", attached: true }),
		];
		const state = createProcessesState();
		const allowedOwners = new Set(["sess_a"]);
		for (const action of ["stop", "restart", "logs"] as const) {
			for (const processId of ["p_b", "p_attached", "dev", "p_missing"]) {
				const error = await controlProcess({ manager, state, action, processId, allowedOwners }).catch((caught) => caught);
				expect(error).toBeInstanceOf(ProcessControlError);
				expect((error as ProcessControlError).code).toBe("not_found");
			}
		}
	});

	it("returns a bounded, redacted log tail and keeps UTF-8 boundaries intact", async () => {
		const manager = new FakeManager();
		manager.processes = [info({ id: "p_a", name: "dev", owner: "sess_a" })];
		manager.tailText = [
			"--password flagpass123",
			"DB_PASSWORD=dbpass123",
			"héllo 🚀 ".repeat(80),
			"tail-marker 🚀",
		].join("\n");
		const state = createProcessesState();
		const redact = (text: string) =>
			text
				.replace(/--password\s+\S+/g, "--password [REDACTED]")
				.replace(/DB_PASSWORD=\S+/g, "DB_PASSWORD=[REDACTED]");
		const allowedOwners = new Set(["sess_a"]);

		const full = await controlProcess({
			manager,
			state,
			action: "logs",
			processId: "p_a",
			allowedOwners,
			tailBytes: 4_096,
			redactLogs: redact,
		});
		expect(full.logs).toContain("--password [REDACTED]");
		expect(full.logs).toContain("DB_PASSWORD=[REDACTED]");
		expect(full.logs).not.toContain("flagpass123");
		expect(full.logs).not.toContain("dbpass123");
		expect(full.truncated).toBe(false);
		expect(full.nextCursor).toBe(Buffer.byteLength(manager.tailText, "utf8"));

		const small = await controlProcess({
			manager,
			state,
			action: "logs",
			processId: "p_a",
			allowedOwners,
			tailBytes: 128,
			redactLogs: redact,
		});
		expect(Buffer.byteLength(small.logs ?? "", "utf8")).toBeLessThanOrEqual(128);
		expect(small.truncated).toBe(true);
		expect(small.logs).toContain("tail-marker 🚀");
		expect(small.logs).toBe(Buffer.from(small.logs ?? "", "utf8").toString("utf8"));

		for (const limit of [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12]) {
			const capped = tailUtf8Bytes("a🚀b", limit);
			expect(Buffer.byteLength(capped.text, "utf8")).toBeLessThanOrEqual(limit);
			expect(capped.text).toBe(Buffer.from(capped.text, "utf8").toString("utf8"));
			expect(capped.text).not.toContain("\uFFFD");
		}
	});

	it("reads the exact tail of a single >32 KiB line without splitting UTF-8", async () => {
		const cwd = tempDir();
		const command = `node -e "process.stdout.write('BEGIN' + 'é🚀'.repeat(6000) + 'END')"`;
		const manager = createProcessManager({ stateDir: path.join(cwd, "state"), shell: SH });
		add(() => manager.shutdown());
		const { process: started } = await manager.start({ name: "long-line", command, cwd, owner: "sess_a", ready: false });
		expect(await until(() => manager.get(started.id).status === "exited", 5_000)).toBe(true);
		expect(manager.get(started.id).logBytes).toBeGreaterThan(32 * 1024);

		const outcome = await controlProcess({
			manager,
			state: createProcessesState(),
			action: "logs",
			processId: started.id,
			allowedOwners: new Set(["sess_a"]),
			tailBytes: 1_024,
		});
		const logs = outcome.logs ?? "";
		expect(Buffer.byteLength(logs, "utf8")).toBeLessThanOrEqual(1_024);
		expect(outcome.truncated).toBe(true);
		expect(logs.endsWith("END")).toBe(true);
		expect(logs.includes("BEGIN")).toBe(false);
		expect(logs).not.toContain("\uFFFD");
		expect(logs).toBe(Buffer.from(logs, "utf8").toString("utf8"));
	});

	it("redacts secrets across the lookbehind window before taking a tiny tail", async () => {
		const cwd = tempDir();
		const manager = createProcessManager({ stateDir: path.join(cwd, "state"), shell: SH });
		add(() => manager.shutdown());
		const { process: started } = await manager.start({
			name: "secret-tail",
			command: `node -e "console.log('DB_PASSWORD=example')"`,
			cwd,
			owner: "sess_a",
			ready: false,
		});
		expect(await until(() => manager.get(started.id).status === "exited", 5_000)).toBe(true);
		const outcome = await controlProcess({
			manager,
			state: createProcessesState(),
			action: "logs",
			processId: started.id,
			allowedOwners: new Set(["sess_a"]),
			tailBytes: 8,
			redactLogs: (text) => text.replace(/DB_PASSWORD=\S+/g, "DB_PASSWORD=[REDACTED]"),
		});
		const logs = outcome.logs ?? "";
		expect(Buffer.byteLength(logs, "utf8")).toBeLessThanOrEqual(8);
		expect(logs).not.toContain("example");
		expect(outcome.truncated).toBe(true);
	});

	it("reads a rotated process log across retained segments with monotonic cursor and accurate truncation", async () => {
		const cwd = tempDir();
		const manager = createProcessManager({ stateDir: path.join(cwd, "state"), shell: SH, maxLogBytes: 200 });
		add(() => manager.shutdown());
		const { process: started } = await manager.start({
			name: "rotating-log",
			command: `node -e "process.stdout.write('P'.repeat(150) + 'Q'.repeat(150))"`,
			cwd,
			owner: "sess_a",
			ready: false,
		});
		expect(await until(() => manager.get(started.id).status === "exited", 5_000)).toBe(true);
		const info = manager.get(started.id);
		expect(fs.existsSync(`${info.logPath}.1`)).toBe(true);
		const currentSize = fs.statSync(info.logPath).size;
		expect(currentSize).toBeLessThan(300);

		const all = await manager.tailLog(started.id, 500);
		expect(all.text).toBe("P".repeat(150) + "Q".repeat(150));
		expect(all.truncated).toBe(false);
		expect(all.nextCursor).toBe(300);
		expect(all.nextCursor).toBeGreaterThan(currentSize);

		const small = await controlProcess({
			manager,
			state: createProcessesState(),
			action: "logs",
			processId: started.id,
			allowedOwners: new Set(["sess_a"]),
			tailBytes: 120,
		});
		expect(small.truncated).toBe(true);
		expect(small.nextCursor).toBe(300);
		expect(Buffer.byteLength(small.logs ?? "", "utf8")).toBeLessThanOrEqual(120);
		expect((small.logs ?? "").endsWith("Q")).toBe(true);

		const outcome = await controlProcess({
			manager,
			state: createProcessesState(),
			action: "logs",
			processId: started.id,
			allowedOwners: new Set(["sess_a"]),
			tailBytes: 500,
		});
		expect(outcome.logs).toContain("P");
		expect(outcome.logs).toContain("Q");
		expect(outcome.truncated).toBe(false);
		expect(outcome.nextCursor).toBe(300);
	});

	it("redacts CLI/env secrets from spawn and restart error messages", async () => {
		const cwd = tempDir();
		const manager = createProcessManager({
			stateDir: path.join(cwd, "state"),
			shell: { shell: path.join(cwd, "no-such-shell"), args: ["-c"] },
		});
		add(() => manager.shutdown());
		const command = `tool --password flagpass123 DB_PASSWORD=dbpass123`;
		const error = await manager.start({ command, cwd, owner: "sess_a", ready: false }).catch((caught) => caught);
		expect(error).toBeInstanceOf(Error);
		expect(String((error as Error).message)).toMatch(/Failed to start/);
		expect(String((error as Error).message)).toContain("--password [REDACTED]");
		expect(String((error as Error).message)).toContain("DB_PASSWORD=[REDACTED]");
		expect(String((error as Error).message)).not.toContain("flagpass123");
		expect(String((error as Error).message)).not.toContain("dbpass123");
	});

	it("rejects a symlinked log file without following it", async () => {
		const cwd = tempDir();
		const manager = createProcessManager({ stateDir: path.join(cwd, "state"), shell: SH });
		add(() => manager.shutdown());
		const { process: started } = await manager.start({
			name: "link-task",
			command: `node -e "console.log('ORIGINAL')"`,
			cwd,
			owner: "sess_a",
			ready: false,
		});
		expect(await until(() => manager.get(started.id).status === "exited", 5_000)).toBe(true);
		const target = path.join(cwd, "secret-target.txt");
		fs.writeFileSync(target, "SYMLINK-TARGET-SECRET", "utf8");
		fs.rmSync(started.logPath, { force: true });
		fs.symlinkSync(target, started.logPath);
		const error = await controlProcess({
			manager,
			state: createProcessesState(),
			action: "logs",
			processId: started.id,
			allowedOwners: new Set(["sess_a"]),
			tailBytes: 1_024,
		}).catch((caught) => caught);
		expect(error).toBeInstanceOf(Error);
		expect(String((error as Error).message)).toMatch(/symbolic link/i);
		expect(String((error as Error).message)).not.toContain("SYMLINK-TARGET-SECRET");
		expect(fs.readFileSync(target, "utf8")).toBe("SYMLINK-TARGET-SECRET");
	});
});

describe("controlProcess stop & restart semantics", () => {
	it("runs stop through withUserStop so the notifier reports a user stop", async () => {
		const state = createProcessesState();
		const manager = new FakeManager();
		const pi = createPi();
		const ctx = createCtx("sess_a");
		const notifier = createNotifier(pi.api, ctx as never, "sess_a", state);
		manager.subscribe((event) => notifier.handle(event));
		manager.processes = [info({ id: "p_1", name: "dev", owner: "sess_a", status: "running" })];

		const result = await controlProcess({
			manager,
			state,
			action: "stop",
			processId: "p_1",
			allowedOwners: new Set(["sess_a"]),
		});
		expect(result.process.status).toBe("stopped");
		expect(state.userStops.size).toBe(0);
		await sleep(COALESCE_MS + 50);
		expect(pi.sent).toHaveLength(1);
		expect(pi.sent[0]!.message.content).toContain("stopped by the user");
	});

	it("resolves the owning session's fresh launch gate on restart and leaves the process running when refused", async () => {
		const cwd = tempDir();
		const command = `node -e "console.log('READY'); setInterval(()=>{}, 1000)"`;
		const manager = createProcessManager({ stateDir: path.join(cwd, "state"), shell: SH });
		add(() => manager.shutdown());
		const state = createProcessesState();
		const allowedOwners = new Set(["sess_a"]);
		const gateCalls: Array<{ kind: string; command: string; cwd: string }> = [];
		const makeGate = (key: string, deny = false): LaunchGate => ({
			owner: "owner-1",
			async prepare(operation, shell) {
				gateCalls.push({ kind: operation.kind, command: operation.command, cwd: operation.cwd });
				if (deny) throw new Error("sandbox denied restart");
				return {
					key,
					launch: shell,
					async commit<T>(spawnFn: (hold?: GroupHold) => T): Promise<T> {
						return spawnFn();
					},
				};
			},
		});

		const { process: started } = await manager.start({
			name: "svc",
			command,
			cwd,
			owner: "sess_a",
			ready: { pattern: "READY" },
			launchGate: makeGate("k-start"),
		});
		expect(await until(() => manager.get(started.id).status === "ready", 5_000)).toBe(true);
		const oldPid = manager.get(started.id).pid!;
		expect(oldPid).toBeGreaterThan(0);
		expect(gateCalls).toEqual([{ kind: "start", command, cwd }]);

		await expect(
			controlProcess({
				manager,
				state,
				action: "restart",
				processId: started.id,
				allowedOwners,
				resolveLaunchGate: async () => makeGate("k-refused", true),
			}),
		).rejects.toThrow(/sandbox denied restart/);
		expect(manager.get(started.id).status).toBe("ready");
		expect(manager.get(started.id).pid).toBe(oldPid);

		let resolvedOwner = "";
		const restarted = await controlProcess({
			manager,
			state,
			action: "restart",
			processId: started.id,
			allowedOwners,
			resolveLaunchGate: async (owner) => {
				resolvedOwner = owner;
				return makeGate("k-restart");
			},
		});
		expect(resolvedOwner).toBe("sess_a");
		expect(gateCalls.at(-1)).toEqual({ kind: "restart", command, cwd });
		expect(restarted.process.id).toBe(started.id);
		expect(restarted.process.pid).toBeGreaterThan(0);
		expect(restarted.process.pid).not.toBe(oldPid);
		expect(restarted.process.sandboxKey).toBe("k-restart");
	});

	it("restarts under current live policy after sandbox ON→OFF and OFF→ON toggles without using stale gates", async () => {
		const cwd = tempDir();
		const command = `node -e "console.log('READY'); setInterval(()=>{}, 1000)"`;
		const manager = createProcessManager({ stateDir: path.join(cwd, "state"), shell: SH });
		add(() => manager.shutdown());
		const state = createProcessesState();
		const allowedOwners = new Set(["sess_a"]);
		let sandboxOn = true;
		const calls: string[] = [];
		const makeGate = (key: string): LaunchGate => ({
			owner: "owner-1",
			async prepare(operation, shell) {
				calls.push(`${operation.kind}:${key}`);
				if (!sandboxOn) throw new Error("Sandbox is off for this session.");
				return {
					key,
					launch: shell,
					async commit<T>(spawnFn: (hold?: GroupHold) => T): Promise<T> {
						return spawnFn();
					},
				};
			},
		});
		const { process: started } = await manager.start({
			name: "svc",
			command,
			cwd,
			owner: "sess_a",
			ready: { pattern: "READY" },
			launchGate: makeGate("k-start-on"),
		});
		expect(await until(() => manager.get(started.id).status === "ready", 5_000)).toBe(true);
		expect(started.sandboxKey).toBe("k-start-on");
		const onPid = manager.get(started.id).pid!;

		sandboxOn = false;
		const off = await controlProcess({
			manager,
			state,
			action: "restart",
			processId: started.id,
			allowedOwners,
			resolveLaunchGate: async () => undefined,
		});
		expect(off.process.id).toBe(started.id);
		expect(off.process.pid).toBeGreaterThan(0);
		expect(off.process.pid).not.toBe(onPid);
		expect(off.process.sandboxKey).toBeUndefined();
		expect(await until(() => manager.get(started.id).status === "ready", 5_000)).toBe(true);
		expect(calls).toEqual(["start:k-start-on"]);
		const offPid = manager.get(started.id).pid!;

		sandboxOn = true;
		const on = await controlProcess({
			manager,
			state,
			action: "restart",
			processId: started.id,
			allowedOwners,
			resolveLaunchGate: async () => makeGate("k-live-on"),
		});
		expect(on.process.sandboxKey).toBe("k-live-on");
		expect(on.process.pid).not.toBe(offPid);
		expect(calls).toEqual(["start:k-start-on", "restart:k-live-on"]);
	});
});
