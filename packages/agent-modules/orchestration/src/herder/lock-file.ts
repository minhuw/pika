import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename } from "node:path";

/*
 * Lock files whose recovery cannot take away a live lock. Each caller judges for itself which lock is stale.
 *
 * Only the holder of the claim on a lock may replace or remove it. The claim is a file named after the lock's content.
 * Its holder reads the lock again: if that is still the judged one, nobody else can change it first, because that takes
 * the same claim. The claim already is the complete new lock, so one rename installs it and gives up the claim.
 *
 * A process that dies holding a claim has left the lock as it was. Its claim is then replaced in the same way, under a
 * claim of its own. No age makes a claim stale: a slow process may still act on it, only a dead one cannot.
 */

export interface LockFile {
	raw: string;
	mtimeMs: number;
}

export interface LockFileOptions {
	/** Writes a file that must not exist yet (default: mode 0600, not synced to disk). */
	write?: (path: string, content: string) => void;
	/** Test seam: called with the claim held, before the lock is read again. */
	claimed?: () => void;
}

const writeNew = (path: string, content: string) => writeFileSync(path, content, { flag: "wx", mode: 0o600 });

/** What link() reports on a file system without hard links, such as exFAT. */
const NO_HARD_LINKS = ["ENOTSUP", "EPERM", "ENOSYS"];

export function readLockFile(path: string): LockFile | undefined {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) throw new Error("expected a regular lock file");
		return { raw: readFileSync(fd, "utf8"), mtimeMs: st.mtimeMs };
	} finally {
		closeSync(fd);
	}
}

/** Create a lock together with its content, so that no other process sees it empty; false when there is one already. */
export function createLockFile(path: string, content: string, write = writeNew): boolean {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		write(temporary, content);
		try {
			linkSync(temporary, path);
		} catch (error) {
			if (!NO_HARD_LINKS.includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
			write(path, content); // Still exclusive, but the file is empty for a moment.
		}
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** Put `next`, JSON with our `pid` and optionally `host`, in the place of `judged`; false if we may not or it has changed. */
export function replaceLockFile(path: string, judged: LockFile, next: string, options: LockFileOptions = {}): boolean {
	return change(path, path, judged, next, options);
}

/** Remove our own lock `judged`; false if we may not or it has changed. */
export function removeLockFile(path: string, judged: LockFile, options: LockFileOptions = {}): boolean {
	return change(path, path, judged, undefined, options);
}

/** Change the file at `path`: the lock, or a dead process's claim on it. */
function change(lockPath: string, path: string, judged: LockFile, next: string | undefined, options: LockFileOptions): boolean {
	const key = createHash("sha256").update(`${basename(path)}\0${judged.raw}`).digest("hex").slice(0, 32);
	const claimPath = `${lockPath}.${key}.claim`;
	const claim = next ?? judged.raw; // Our own lock names us as well as a new one.
	if (!createLockFile(claimPath, claim, options.write)) {
		const other = readLockFile(claimPath);
		if (!other || !isAbandoned(other.raw) || !change(lockPath, claimPath, other, claim, { write: options.write })) return false;
	}
	let installed = false;
	try {
		options.claimed?.();
		const current = readLockFile(path);
		// Only the time tells one lock without valid content from the next.
		if (current?.raw !== judged.raw || current.mtimeMs !== judged.mtimeMs) return false;
		if (next === undefined) rmSync(path);
		else {
			renameSync(claimPath, path);
			installed = true;
		}
		return true;
	} finally {
		if (!installed) rmSync(claimPath, { force: true });
	}
}

/** Whether the process that made a claim is gone. Another host's cannot be checked, so its claim stays. */
function isAbandoned(raw: string): boolean {
	try {
		const { pid, host } = JSON.parse(raw) as { pid: number; host?: string };
		if (host !== undefined && host !== hostname()) return false;
		// A claim is held within one synchronous call, so an earlier process with our PID left this one.
		if (pid === process.pid) return true;
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}
