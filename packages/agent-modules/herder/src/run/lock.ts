import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { LOCK_STALE_MS } from "../config.ts";
import { lockAgeSeconds } from "../utils.ts";
import { siblingPath, syncDir, writeFileSynced } from "./files.ts";

export interface LockInfo { pid: number; host: string; startedAt: string; heartbeatAt: string; sessionId: string }
export interface RunLock { readonly info: LockInfo; heartbeat(): void; release(): void }
type LockHookPoint = "takeover" | "create" | "replace" | "install" | "release";
export type LockHook = (point: LockHookPoint) => void;
export interface LockOptions { now?: () => Date; staleMs?: number; hook?: LockHook }

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const isExist = (error: unknown) => (error as NodeJS.ErrnoException).code === "EEXIST";
const serialize = (info: LockInfo) => `${JSON.stringify(info)}\n`;
const owns = (current: LockInfo | null, info: LockInfo) =>
	current?.sessionId === info.sessionId && current.startedAt === info.startedAt && current.pid === info.pid && current.host === info.host;

function parseLock(text: string): LockInfo | null {
	try {
		const v = JSON.parse(text) as Partial<LockInfo> | null;
		if (v && typeof v.pid === "number" && typeof v.host === "string" && typeof v.startedAt === "string"
			&& typeof v.heartbeatAt === "string" && typeof v.sessionId === "string") return v as LockInfo;
	} catch {}
	return null;
}

function readText(path: string): string | undefined {
	try { return readFileSync(path, "utf8"); } catch (error) { if (isMissing(error)) return undefined; throw error; }
}

function readRaw(path: string): { text: string; info: LockInfo | null; mtimeMs: number } | undefined {
	const text = readText(path);
	if (text === undefined) return undefined;
	try { return { text, info: parseLock(text), mtimeMs: statSync(path).mtimeMs }; }
	catch (error) { if (isMissing(error)) return undefined; throw error; }
}

export const readLock = (path: string): LockInfo | null => readRaw(path)?.info ?? null;
export const isStale = (info: LockInfo, now: Date, staleMs = LOCK_STALE_MS): boolean => !(now.getTime() - Date.parse(info.heartbeatAt) <= staleMs);

function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function create(path: string, info: LockInfo): boolean {
	try { writeFileSynced(path, serialize(info), "wx"); } catch (error) { if (isExist(error)) return false; throw error; }
	syncDir(dirname(path));
	return true;
}

function restore(aside: string, path: string): void {
	try { linkSync(aside, path); } catch (error) { if (!isExist(error)) throw error; }
	rmSync(aside, { force: true });
	syncDir(dirname(path));
}

function takeAside(path: string, matches: (text: string | undefined) => boolean): string | null {
	const aside = siblingPath(path, "aside");
	try { renameSync(path, aside); } catch (error) { if (isMissing(error)) return null; throw error; }
	if (!matches(readText(aside))) { restore(aside, path); return null; }
	return aside;
}

function removeIf(path: string, matches: (text: string | undefined) => boolean): boolean {
	const aside = takeAside(path, matches);
	if (!aside) return false;
	rmSync(aside, { force: true });
	syncDir(dirname(path));
	return true;
}

function replace(path: string, expected: string, next: LockInfo, hook?: LockHook): boolean {
	const temp = siblingPath(path, "tmp");
	let aside: string | null = null;
	writeFileSynced(temp, serialize(next), "wx");
	try {
		hook?.("replace");
		aside = takeAside(path, (text) => text === expected);
		if (!aside) return false;
		hook?.("install");
		try { linkSync(temp, path); } catch (error) {
			if (isExist(error)) return false;
			restore(aside, path);
			throw error;
		}
		return true;
	} finally {
		rmSync(temp, { force: true });
		if (aside) rmSync(aside, { force: true });
		syncDir(dirname(path));
	}
}

export function acquireLock(path: string, sessionId: string, options: LockOptions = {}): RunLock {
	const now = options.now ?? (() => new Date()), staleMs = options.staleMs ?? LOCK_STALE_MS, hook = options.hook, host = hostname();
	const make = (startedAt?: string): LockInfo => {
		const at = now().toISOString();
		return { pid: process.pid, host, startedAt: startedAt ?? at, heartbeatAt: at, sessionId };
	};
	mkdirSync(dirname(path), { recursive: true });
	for (let attempt = 0; attempt < 5; attempt++) {
		const info = make();
		if (create(path, info)) return handle(path, info, now, hook);
		const current = readRaw(path);
		if (!current) continue;
		const holder = current.info;
		if (holder?.sessionId === sessionId && holder.pid === process.pid && holder.host === host) {
			const refreshed = make(holder.startedAt);
			if (replace(path, current.text, refreshed, hook)) return handle(path, refreshed, now, hook);
			continue;
		}
		if (holder ? !isStale(holder, now(), staleMs) && !(holder.host === host && !pidAlive(holder.pid)) : now().getTime() - current.mtimeMs <= staleMs) {
			const age = holder ? lockAgeSeconds(holder.heartbeatAt, now()) : 0;
			throw new Error(holder
				? `run is locked by session ${holder.sessionId} (pid ${holder.pid} on ${holder.host}, heartbeat ${age}s ago)`
				: `run lock ${path} is being written by another session`);
		}
		hook?.("takeover");
		if (!removeIf(path, (text) => text === current.text)) continue;
		hook?.("create");
		if (create(path, info)) return handle(path, info, now, hook);
	}
	throw new Error(`could not acquire run lock ${path}`);
}

function lost(path: string): Error {
	const current = readLock(path);
	return new Error(`run lock lost${current ? ` to session ${current.sessionId} (pid ${current.pid} on ${current.host})` : ""}`);
}

function handle(path: string, initial: LockInfo, now: () => Date, hook?: LockHook): RunLock {
	let info = initial;
	return {
		get info() { return info; },
		heartbeat() {
			const text = readText(path);
			if (text === undefined || !owns(parseLock(text), info)) throw lost(path);
			const next = { ...info, heartbeatAt: now().toISOString() };
			if (!replace(path, text, next, hook)) throw lost(path);
			info = next;
		},
		release() {
			if (!owns(readLock(path), info)) return;
			hook?.("release");
			removeIf(path, (text) => text !== undefined && owns(parseLock(text), info));
		},
	};
}
