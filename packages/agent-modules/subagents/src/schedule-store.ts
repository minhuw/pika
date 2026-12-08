/**
 * schedule-store.ts — File-backed, PID-locked session store for scheduled subagents.
 */

import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ScheduledSubagent, ScheduleStoreData } from "./types.js";

const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_MAX_WAIT_MS = 1_500;
const DEFAULT_LOCK_RETRY_DELAY_MS = 5;
const MAX_LOCK_RETRY_DELAY_MS = 25;
const INVALID_LOCK_MAX_WAIT_MS = 50;
const MAX_STALE_RECOVERY_ATTEMPTS = 100;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export interface ScheduleLockOptions {
	staleMs?: number;
	maxWaitMs?: number;
	retryDelayMs?: number;
}

interface ParsedScheduleLock {
	pid: number;
	token?: string;
	ts?: number;
}

const activeLockTokens = new Set<string>();

function tryUnlink(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		/* ignore */
	}
}

function sleepSync(ms: number): void {
	if (ms > 0) Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isProcessRunning(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function parseLockContent(raw: string): ParsedScheduleLock | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (/^\d+$/.test(trimmed)) {
		const pid = Number.parseInt(trimmed, 10);
		return Number.isInteger(pid) && pid > 0 ? { pid } : null;
	}
	try {
		const parsed = JSON.parse(trimmed) as { pid?: unknown; token?: unknown; ts?: unknown };
		if (!parsed || typeof parsed !== "object") return null;
		if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
		const token = typeof parsed.token === "string" && parsed.token.length > 0 ? parsed.token : undefined;
		const ts = typeof parsed.ts === "number" && Number.isFinite(parsed.ts) ? parsed.ts : undefined;
		return { pid: parsed.pid, ...(token !== undefined ? { token } : {}), ...(ts !== undefined ? { ts } : {}) };
	} catch {
		return null;
	}
}

function readLockSnapshot(lockPath: string): { raw: string; mtimeMs: number } | undefined {
	let fd: number;
	try {
		fd = openSync(lockPath, "r");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		return { raw: readFileSync(fd, "utf8"), mtimeMs: fstatSync(fd).mtimeMs };
	} finally {
		closeSync(fd);
	}
}

function isLockStale(parsed: ParsedScheduleLock | null, mtimeMs: number, staleMs: number, nowMs: number): boolean {
	if (!parsed) return nowMs - mtimeMs >= staleMs;
	if (parsed.token && activeLockTokens.has(parsed.token)) return false;
	if (parsed.pid === process.pid || !isProcessRunning(parsed.pid)) return true;
	return nowMs - (parsed.ts ?? mtimeMs) >= staleMs;
}

function createLockExclusive(lockPath: string, token: string): void {
	const payload = JSON.stringify({ pid: process.pid, token, ts: Date.now() });
	const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
	try {
		writeFileSync(fd, payload, "utf8");
	} catch (error) {
		try {
			closeSync(fd);
		} catch {
			/* ignore */
		}
		tryUnlink(lockPath);
		throw error;
	}
	closeSync(fd);
}

function tryRecoverStaleLock(lockPath: string, staleMs: number): boolean {
	const claimPath = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
	try {
		renameSync(lockPath, claimPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	}

	try {
		const snapshot = readLockSnapshot(claimPath);
		if (!snapshot) return true;
		if (isLockStale(parseLockContent(snapshot.raw), snapshot.mtimeMs, staleMs, Date.now())) {
			try {
				unlinkSync(claimPath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			return true;
		}
		try {
			linkSync(claimPath, lockPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				try {
					renameSync(claimPath, lockPath);
					return false;
				} catch {
					/* best-effort restore failed */
				}
			}
		}
		tryUnlink(claimPath);
		return false;
	} catch (error) {
		tryUnlink(claimPath);
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	}
}

export function acquireLock(lockPath: string, options?: ScheduleLockOptions): string {
	const staleMs = options?.staleMs ?? DEFAULT_LOCK_STALE_MS;
	const maxWaitMs = options?.maxWaitMs ?? DEFAULT_LOCK_MAX_WAIT_MS;
	const baseDelayMs = Math.max(1, options?.retryDelayMs ?? DEFAULT_LOCK_RETRY_DELAY_MS);
	const startedAt = Date.now();
	const deadline = startedAt + maxWaitMs;
	const invalidDeadline = startedAt + Math.min(maxWaitMs, INVALID_LOCK_MAX_WAIT_MS);
	const token = randomUUID();
	let attempt = 0;
	let recoveryAttempts = 0;

	for (;;) {
		try {
			createLockExclusive(lockPath, token);
			activeLockTokens.add(token);
			return token;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}

		let snapshot: { raw: string; mtimeMs: number } | undefined;
		try {
			snapshot = readLockSnapshot(lockPath);
		} catch {
			throw new Error(`Schedule store lock is unreadable: ${lockPath}`);
		}
		if (!snapshot) continue;

		const parsed = parseLockContent(snapshot.raw);
		if (isLockStale(parsed, snapshot.mtimeMs, staleMs, Date.now()) && recoveryAttempts < MAX_STALE_RECOVERY_ATTEMPTS) {
			recoveryAttempts += 1;
			if (tryRecoverStaleLock(lockPath, staleMs)) continue;
		}

		if (!parsed) {
			const invalidRemaining = invalidDeadline - Date.now();
			if (invalidRemaining <= 0) throw new Error(`Schedule store lock has no valid PID: ${lockPath}`);
			sleepSync(Math.min(invalidRemaining, baseDelayMs));
			attempt += 1;
			continue;
		}

		const remaining = deadline - Date.now();
		if (remaining <= 0) throw new Error(`Schedule store is locked by live process ${parsed.pid}: ${lockPath}`);

		const backoff = Math.min(MAX_LOCK_RETRY_DELAY_MS, baseDelayMs * Math.min(5, attempt + 1));
		sleepSync(Math.min(remaining, backoff + Math.floor(Math.random() * baseDelayMs)));
		attempt += 1;
	}
}

export function releaseLock(lockPath: string, token: string): void {
	activeLockTokens.delete(token);
	try {
		const snapshot = readLockSnapshot(lockPath);
		if (!snapshot) return;
		const parsed = parseLockContent(snapshot.raw);
		if (parsed && parsed.token === token && parsed.pid === process.pid) unlinkSync(lockPath);
	} catch {
		/* ignore */
	}
}

export function resolveStorePath(cwd: string, sessionId: string): string {
	return join(cwd, ".pi", "subagent-schedules", `${sessionId}.json`);
}

export class ScheduleStore {
	private filePath: string;
	private lockPath: string;
	private jobs = new Map<string, ScheduledSubagent>();

	constructor(filePath: string) {
		this.filePath = filePath;
		this.lockPath = `${filePath}.lock`;
		this.load();
	}

	private ensureDir(): void {
		const dir = dirname(this.filePath);
		mkdirSync(dir, { recursive: true });
		try {
			writeFileSync(join(dir, ".gitignore"), "*\n", { flag: "wx" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}

	private load(): void {
		if (!existsSync(this.filePath)) return;
		try {
			const data: ScheduleStoreData = JSON.parse(readFileSync(this.filePath, "utf-8"));
			this.jobs.clear();
			for (const j of data.jobs ?? []) this.jobs.set(j.id, j);
		} catch {
			/* start fresh on corrupt store */
		}
	}

	private save(): void {
		const data: ScheduleStoreData = { version: 1, jobs: [...this.jobs.values()] };
		const tmp = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
		try {
			writeFileSync(tmp, JSON.stringify(data, null, 2));
			renameSync(tmp, this.filePath);
		} finally {
			tryUnlink(tmp);
		}
	}

	private withLock<T>(fn: () => T): T {
		this.ensureDir();
		const token = acquireLock(this.lockPath);
		try {
			this.load();
			const result = fn();
			this.save();
			return result;
		} finally {
			releaseLock(this.lockPath, token);
		}
	}

	list(): ScheduledSubagent[] {
		return [...this.jobs.values()];
	}

	hasName(name: string, exceptId?: string): boolean {
		for (const j of this.jobs.values()) {
			if (j.id !== exceptId && j.name === name) return true;
		}
		return false;
	}

	get(id: string): ScheduledSubagent | undefined {
		return this.jobs.get(id);
	}

	add(job: ScheduledSubagent): void {
		this.withLock(() => {
			this.jobs.set(job.id, job);
		});
	}

	update(id: string, patch: Partial<ScheduledSubagent>): ScheduledSubagent | undefined {
		if (!this.jobs.has(id)) return undefined;
		return this.withLock(() => {
			const existing = this.jobs.get(id);
			if (!existing) return undefined;
			const updated = { ...existing, ...patch };
			this.jobs.set(id, updated);
			return updated;
		});
	}

	remove(id: string): boolean {
		if (!this.jobs.has(id)) return false;
		return this.withLock(() => this.jobs.delete(id));
	}

	deleteFileIfEmpty(): void {
		if (this.jobs.size === 0 && existsSync(this.filePath)) tryUnlink(this.filePath);
	}
}
