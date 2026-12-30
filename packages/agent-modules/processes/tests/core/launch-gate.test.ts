import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { GroupHold, LaunchGate, PreparedLaunch, SandboxOperation, ShellLaunch } from "../../../sandbox-contract.ts";
import { createProcessManager } from "../../src/manager.ts";
import type { ManagerOptions } from "../../src/types.ts";
import { SH, until, useCleanups } from "../facade/fakes.ts";

const { tempDir } = useCleanups();
const denied = (msg = "sandbox denied") => new Error(msg);

interface GateCall { operation: SandboxOperation; shell: ShellLaunch }
interface HoldRecord { started: number[]; finishes: Array<"not-started" | "gone" | "unknown"> }

/** A gate whose prepare records every call; spawnFn runs inside its commit. */
function makeGate(opts: {
	prepare?: (op: SandboxOperation, shell: ShellLaunch) => Promise<PreparedLaunch>;
	owner?: string;
	key?: string;
} = {}) {
	const calls: GateCall[] = [];
	const holds: HoldRecord[] = [];
	const commits: string[] = [];
	const gate: LaunchGate = {
		owner: opts.owner ?? "owner-1",
		async prepare(operation, shell) {
			calls.push({ operation: { ...operation }, shell: { ...shell, args: [...shell.args], env: { ...shell.env } } });
			if (opts.prepare) return opts.prepare(operation, shell);
			const key = opts.key ?? "key-1";
			return {
				key,
				launch: shell,
				async commit<T>(spawnFn: (hold?: GroupHold) => T): Promise<T> {
					commits.push("commit");
					const rec: HoldRecord = { started: [], finishes: [] };
					holds.push(rec);
					return spawnFn({
						async started(pid) { rec.started.push(pid); },
						async finish(outcome) { rec.finishes.push(outcome); },
					});
				},
			};
		},
	};
	return { gate, calls, holds, commits };
}

const managerWith = (cwd: string, extra: Partial<ManagerOptions> = {}) =>
	createProcessManager({ stateDir: path.join(cwd, "state"), shell: SH, ...extra });

describe("launchGate enforcement in manager.launch()", () => {
	it("invokes prepare with the exact operation and shell, then executes the prepared launch inside commit", async () => {
		const cwd = tempDir();
		const { gate, calls, holds, commits } = makeGate({ key: "k-exact" });
		const manager = managerWith(cwd);
		const { process: info } = await manager.start({
			command: "echo gated-marker",
			cwd,
			owner: "session-a",
			ready: false,
			launchGate: gate,
			env: { GATE_MARKER: "gated-value" },
		});
		await until(() => manager.get(info.id).status === "exited");
		expect(calls).toHaveLength(1);
		expect(calls[0]!.operation).toEqual({ kind: "start", command: "echo gated-marker", cwd });
		expect(calls[0]!.shell.file).toBe("/bin/sh");
		expect(calls[0]!.shell.args).toEqual(["-c", "echo gated-marker"]);
		expect(calls[0]!.shell.env.GATE_MARKER).toBe("gated-value");
		expect(commits).toEqual(["commit"]);
		expect(holds).toHaveLength(1);
		expect(holds[0]!.started).toEqual([info.pid]);
		expect(holds[0]!.finishes).toEqual(["gone"]);
		expect(info.sandboxKey).toBe("k-exact");
		expect((await manager.logs(info.id)).lines).toContain("gated-marker");
	});

	it("executes the rewritten file/args/env returned by prepare, not the requested shell", async () => {
		const cwd = tempDir();
		const { gate } = makeGate({
			prepare: async (_op, shell) => ({
				key: "k-rewritten",
				launch: { file: "/bin/sh", args: ["-c", 'echo "rewritten:$GATE_MARKER"'], env: { ...shell.env, GATE_MARKER: "from-gate" } },
				async commit<T>(spawnFn: (hold?: GroupHold) => T): Promise<T> {
					return spawnFn({
						async started() {},
						async finish() {},
					});
				},
			}),
		});
		const manager = managerWith(cwd);
		const { process: info } = await manager.start({
			command: "echo original-should-not-run",
			cwd,
			owner: "session-a",
			ready: false,
			launchGate: gate,
		});
		await until(() => manager.get(info.id).status === "exited");
		const lines = (await manager.logs(info.id)).lines;
		expect(lines).toContain("rewritten:from-gate");
		expect(lines.join("\n")).not.toContain("original-should-not-run");
	});

	it("fails closed and spawns NOTHING when prepare rejects", async () => {
		const cwd = tempDir();
		const marker = path.join(cwd, "must-not-exist.txt");
		const { gate, commits } = makeGate({
			prepare: async () => { throw denied("denied by policy"); },
		});
		const manager = managerWith(cwd);
		await expect(manager.start({
			command: `echo ran > ${JSON.stringify(marker)}; echo ran`,
			cwd,
			owner: "session-a",
			ready: false,
			launchGate: gate,
		})).rejects.toThrow(/denied by policy/);
		expect(manager.list()).toEqual([]);
		expect(commits).toEqual([]);
		expect(fs.existsSync(marker)).toBe(false);
	});

	it("fails closed when commit denies the spawn (revalidation) without spawning", async () => {
		const cwd = tempDir();
		const marker = path.join(cwd, "commit-must-not-exist.txt");
		const { gate } = makeGate({
			prepare: async (_op, shell) => ({
				key: "k-commit-deny",
				launch: shell,
				async commit<T>(_spawnFn: (hold?: GroupHold) => T): Promise<T> {
					throw denied("revalidation failed");
				},
			}),
		});
		const manager = managerWith(cwd);
		await expect(manager.start({
			command: `echo ran > ${JSON.stringify(marker)}`,
			cwd,
			owner: "session-a",
			ready: false,
			launchGate: gate,
		})).rejects.toThrow(/revalidation failed/);
		expect(manager.list()).toEqual([]);
		expect(fs.existsSync(marker)).toBe(false);
	});

	it("refuses a malformed prepared launch instead of spawning", async () => {
		const cwd = tempDir();
		const { gate } = makeGate({
			prepare: async () => ({ key: "", launch: { file: "", args: [], env: {} }, commit: async (fn: (h?: GroupHold) => unknown) => fn() }) as unknown as PreparedLaunch,
		});
		const manager = managerWith(cwd);
		await expect(manager.start({ command: "echo nope", cwd, owner: "session-a", ready: false, launchGate: gate })).rejects.toThrow(/malformed/);
		expect(manager.list()).toEqual([]);
	});

	it("uses the manager-level default gate and fails closed when sandboxRequired with no gate", async () => {
		const cwd = tempDir();
		const { gate, calls } = makeGate();
		const withDefault = managerWith(cwd, { launchGate: gate });
		const { process: info } = await withDefault.start({ command: "echo default-gated", cwd, owner: "session-a", ready: false });
		await until(() => withDefault.get(info.id).status === "exited");
		expect(calls).toHaveLength(1);
		expect((await withDefault.logs(info.id)).lines).toContain("default-gated");

		const requiredDir = tempDir();
		const required = managerWith(requiredDir, { sandboxRequired: true });
		await expect(required.start({ command: "echo unsandboxed", cwd: requiredDir, owner: "session-a", ready: false })).rejects.toThrow(/no launch gate is configured/);
		expect(required.list()).toEqual([]);
	});

	it("runs restart's prepare BEFORE stopping the live process; a refusal leaves it running", async () => {
		const cwd = tempDir();
		const armed = { deny: false };
		const { gate, calls } = makeGate({
			prepare: async (op, shell) => {
				if (armed.deny) throw denied("restart denied");
				return {
					key: "k-restart",
					launch: shell,
					async commit<T>(spawnFn: (hold?: GroupHold) => T): Promise<T> {
						return spawnFn({ async started() {}, async finish() {} });
					},
				};
			},
		});
		const manager = managerWith(cwd);
		const { process: first } = await manager.start({ command: "sleep 30", cwd, owner: "session-a", name: "srv", ready: false, launchGate: gate });
		const pid1 = first.pid!;
		armed.deny = true;
		await expect(manager.restart("srv", undefined, gate)).rejects.toThrow(/restart denied/);
		expect(manager.get("srv")).toMatchObject({ status: "running", pid: pid1, restarts: 0 });
		armed.deny = false;
		calls.length = 0;
		const restarted = await manager.restart("srv", undefined, gate);
		expect(restarted.restarts).toBe(1);
		expect(restarted.pid).not.toBe(pid1);
		expect(calls.map((c) => c.operation.kind)).toEqual(["restart"]);
		await manager.stop("srv");
	});

	it("records not-started on the hold when the prepared binary cannot spawn", async () => {
		const cwd = tempDir();
		const rec: HoldRecord = { started: [], finishes: [] };
		const gate: LaunchGate = {
			owner: "owner-1",
			async prepare(_op, shell) {
				return {
					key: "k-missing-bin",
					launch: { file: path.join(cwd, "no-such-binary"), args: [], env: shell.env },
					async commit<T>(spawnFn: (hold?: GroupHold) => T): Promise<T> {
						return spawnFn({ async started(pid) { rec.started.push(pid); }, async finish(o) { rec.finishes.push(o); } });
					},
				};
			},
		};
		const manager = managerWith(cwd);
		await expect(manager.start({ command: "echo hi", cwd, owner: "session-a", ready: false, launchGate: gate })).rejects.toThrow(/Failed to start/);
		expect(rec.finishes).toEqual(["not-started"]);
		expect(manager.list()).toEqual([]);
	});

	it("(a) restart uses the NEW gate passed to this call, never the gate captured at start; a denying new gate leaves the service running", async () => {
		const cwd = tempDir();
		const oldGate = makeGate({ key: "old-key" });
		const newGate = makeGate({ key: "new-key" });
		const denyingGate = makeGate({ prepare: async () => { throw denied("new gate denies"); } });
		const manager = managerWith(cwd);
		const { process: first } = await manager.start({ command: "sleep 30", cwd, owner: "session-a", name: "srv", ready: false, launchGate: oldGate.gate });
		const pid1 = first.pid!;
		expect(first.sandboxKey).toBe("old-key");
		// The toggled session gate denies: restart must refuse WITHOUT stopping.
		await expect(manager.restart("srv", undefined, denyingGate.gate)).rejects.toThrow(/new gate denies/);
		expect(manager.get("srv")).toMatchObject({ status: "running", pid: pid1, restarts: 0 });
		expect(oldGate.calls.map((c) => c.operation.kind)).toEqual(["start"]);
		// The toggled session gate allows: restart runs under the NEW gate/key.
		const restarted = await manager.restart("srv", undefined, newGate.gate);
		expect(restarted.restarts).toBe(1);
		expect(restarted.sandboxKey).toBe("new-key");
		expect(newGate.calls.map((c) => c.operation.kind)).toEqual(["restart"]);
		expect(oldGate.calls.map((c) => c.operation.kind)).toEqual(["start"]);
		await manager.stop("srv");
	});

	it("(b) a configured gate returning empty/undefined/null fails closed without spawning", async () => {
		for (const empty of [undefined, null, {}] as unknown[]) {
			const cwd = tempDir();
			const marker = path.join(cwd, "must-not-exist.txt");
			const { gate } = makeGate({ prepare: async () => empty as PreparedLaunch });
			const manager = managerWith(cwd);
			await expect(manager.start({ command: `echo ran > ${JSON.stringify(marker)}`, cwd, owner: "session-a", ready: false, launchGate: gate })).rejects.toThrow(/refusing to spawn|malformed|no prepared launch/);
			expect(manager.list()).toEqual([]);
			expect(fs.existsSync(marker)).toBe(false);
		}
		// Same fail-closed rule on restart: empty prepare must not stop the live service unsandboxed.
		const cwd = tempDir();
		const { gate: goodGate } = makeGate();
		const { gate: emptyGate } = makeGate({ prepare: async () => undefined as unknown as PreparedLaunch });
		const manager = managerWith(cwd);
		const { process: first } = await manager.start({ command: "sleep 30", cwd, owner: "session-a", name: "srv", ready: false, launchGate: goodGate });
		await expect(manager.restart("srv", undefined, emptyGate)).rejects.toThrow(/refusing to spawn|malformed|no prepared launch/);
		expect(manager.get("srv")).toMatchObject({ status: "running", pid: first.pid, restarts: 0 });
		await manager.stop("srv");
	});

	it("reuses only when the prepared key matches the live process's sandboxKey", async () => {
		const cwd = tempDir();
		let key = "k-v1";
		const { gate } = makeGate({ prepare: async (_op, shell) => ({ key, launch: shell, async commit<T>(fn: (h?: GroupHold) => T) { return fn({ async started() {}, async finish() {} }); } }) });
		const manager = managerWith(cwd);
		const first = await manager.start({ command: "sleep 30", cwd, owner: "session-a", name: "srv", ready: false, launchGate: gate });
		expect(first.reused).toBe(false);
		expect(first.process.sandboxKey).toBe("k-v1");
		const again = await manager.start({ command: "sleep 30", cwd, owner: "session-a", name: "srv", ready: false, launchGate: gate });
		expect(again.reused).toBe(true);
		key = "k-v2";
		await expect(manager.start({ command: "sleep 30", cwd, owner: "session-a", name: "srv", ready: false, launchGate: gate })).rejects.toThrow(/already running/);
		await manager.stop("srv");
	});
});
