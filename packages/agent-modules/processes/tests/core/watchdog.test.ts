import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it } from "vitest";
import { groupAlive, pidAlive, signalGroup, spawnWatchdog } from "../../src/core/group.ts";
import { sleep, until } from "../facade/fakes.ts";

it("kills the group once the owner process dies", async () => {
	const [group, owner] = [spawn("sleep", ["30"], { detached: true, stdio: "ignore" }), spawn("sleep", ["0.3"], { stdio: "ignore" })];
	try {
		const watchdog = spawnWatchdog(owner.pid!, group.pid!);
		expect(groupAlive(group.pid!)).toBe(true);
		await once(owner, "exit");
		expect([await until(() => !groupAlive(group.pid!), 3000, 50), await until(() => !pidAlive(watchdog.pid!), 3000, 50)]).toEqual([true, true]);
	} finally { signalGroup(group.pid!, "SIGKILL"); owner.kill("SIGKILL"); }
});

it("exits on its own once the group is gone while the owner lives", async () => {
	const group = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
	try {
		const watchdog = spawnWatchdog(process.pid, group.pid!);
		await sleep(200);
		expect(pidAlive(watchdog.pid!)).toBe(true);
		signalGroup(group.pid!, "SIGKILL");
		expect(await until(() => !pidAlive(watchdog.pid!), 3000, 50)).toBe(true);
	} finally { signalGroup(group.pid!, "SIGKILL"); }
});
