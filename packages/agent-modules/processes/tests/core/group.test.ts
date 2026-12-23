import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { groupAlive, pidAlive, terminateGroup } from "../../src/core/group.ts";
import { isLive } from "../../src/format.ts";
import { isLiveStatus, type ProcessStatus } from "../../src/types.ts";
import { info } from "../facade/fakes.ts";

afterEach(() => vi.restoreAllMocks());
const errno = (code: string) => Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;

describe("pidAlive and groupAlive", () => {
	it("probes pid and -pgid with signal 0", () => {
		const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
		expect([pidAlive(1234), groupAlive(5678)]).toEqual([true, true]);
		expect(killSpy.mock.calls).toEqual([[1234, 0], [-5678, 0]]);
	});
	it("preserves ESRCH, EPERM, and rethrow semantics for both helpers", () => {
		const killSpy = vi.spyOn(process, "kill");
		killSpy.mockImplementation(() => { throw errno("ESRCH"); });
		expect([pidAlive(42), groupAlive(42)]).toEqual([false, false]);
		killSpy.mockImplementation(() => { throw errno("EPERM"); });
		expect([pidAlive(42), groupAlive(42)]).toEqual([true, true]);
		const unexpected = errno("EINVAL");
		killSpy.mockImplementation(() => { throw unexpected; });
		expect(() => pidAlive(42)).toThrow(unexpected);
		expect(() => groupAlive(42)).toThrow(unexpected);
	});
});

describe("terminateGroup", () => {
	/** A group whose only member has exited but stays unreaped until `end` unblocks its parent. */
	async function zombieGroup() {
		// Noninteractive dash cannot enable job control. Give the child its own group explicitly,
		// then block libuv from reaping it until the test closes the parent's stdin.
		const parent = spawn(process.execPath, ["-e", `
			const fs = require("node:fs");
			const child = require("node:child_process").spawn("/bin/sh", ["-c", "exit 0"], { detached: true, stdio: "ignore" });
			fs.writeSync(1, String(child.pid));
			fs.readFileSync(0);
		`], { stdio: ["pipe", "pipe", "inherit"] });
		const exit = once(parent, "exit");
		const end = async () => {
			if (!parent.stdin.writableEnded) parent.stdin.end();
			await exit;
		};
		try {
			const pgid = Number(String((await once(parent.stdout, "data"))[0]).trim());
			await vi.waitFor(() => {
				const status = execFileSync("ps", ["-o", "pgid=,stat=", "-p", String(pgid)], { encoding: "utf8" });
				expect(status.trim()).toMatch(new RegExp(`^${pgid}\\s+Z`));
			});
			return { pgid, end };
		} catch (error) {
			await end();
			throw error;
		}
	}

	it("keeps polling a group that only has unreaped members, which macOS refuses to signal", async () => {
		const { pgid, end } = await zombieGroup();
		try {
			expect(groupAlive(pgid)).toBe(true);
			const terminated = terminateGroup(pgid, 5000);
			terminated.catch(() => {});
			await end();
			expect(await terminated).toBe("terminated");
		} finally {
			await end();
		}
	});

	it("reports such a group as stuck when it stays", async () => {
		const { pgid, end } = await zombieGroup();
		try {
			expect(await terminateGroup(pgid, 100)).toBe("stuck");
		} finally {
			await end();
		}
	});

	it("reports a group as killed when only SIGKILL is refused, and still fails on other errors", async () => {
		let killed = false;
		let code = "EPERM";
		vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
			if (signal === "SIGKILL") {
				killed = true;
				throw errno(code);
			}
			if (killed) throw errno("ESRCH");
			return true;
		});
		expect(await terminateGroup(4242, 0)).toBe("killed");
		killed = false;
		code = "EINVAL";
		await expect(terminateGroup(4242, 0)).rejects.toThrow("EINVAL");
	});
});

describe("isLiveStatus", () => {
	it.each<[ProcessStatus, boolean]>([
		["starting", true], ["running", true], ["ready", true], ["stopping", true], ["exited", false], ["stopped", false],
	])("classifies %s as live=%s consistently with format.isLive", (status, expected) => {
		expect([isLiveStatus(status), isLive(info({ status, pid: 1 }))]).toEqual([expected, expected]);
	});
});
