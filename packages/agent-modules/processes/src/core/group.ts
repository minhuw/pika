import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

function signalZeroAlive(target: number): boolean {
	try {
		process.kill(target, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		if (code === "EPERM") return true;
		throw error;
	}
}

export const pidAlive = (pid: number): boolean => signalZeroAlive(pid);
export const groupAlive = (pgid: number): boolean => signalZeroAlive(-pgid);

export function signalGroup(pgid: number, signal: NodeJS.Signals): boolean {
	try {
		process.kill(-pgid, signal);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
		throw error;
	}
}

export async function waitGroupGone(pgid: number, ms: number): Promise<boolean> {
	for (const deadline = Date.now() + ms; groupAlive(pgid); await delay(100)) if (Date.now() >= deadline) return false;
	return true;
}

export async function terminateGroup(pgid: number, graceMs: number): Promise<"terminated" | "killed" | "stuck"> {
	const signal = (name: NodeJS.Signals) => {
		try {
			signalGroup(pgid, name);
		} catch (error) {
			// macOS refuses to signal a group whose members have all exited but are not reaped yet. Only the polls
			// below can tell that from a group we may not signal.
			if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
		}
	};
	signal("SIGTERM");
	if (await waitGroupGone(pgid, graceMs)) return "terminated";
	signal("SIGKILL");
	return (await waitGroupGone(pgid, 1000)) ? "killed" : "stuck";
}

// No `--` before negative pid: dash (Debian's /bin/sh) rejects it.
const WATCHDOG = 'while kill -0 "-$2" 2>/dev/null; do\n\tif ! kill -0 "$1" 2>/dev/null; then kill -KILL "-$2" 2>/dev/null; exit 0; fi\n\tsleep 1\ndone';

export function spawnWatchdog(ownerPid: number, pgid: number) {
	const child = spawn("/bin/sh", ["-c", WATCHDOG, "processes-watchdog", String(ownerPid), String(pgid)], { detached: true, stdio: "ignore" });
	child.on("error", (error) => { throw new Error(`Process watchdog for group ${pgid} failed: ${error.message}`); });
	child.unref();
	return child;
}
