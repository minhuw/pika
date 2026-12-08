import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { lstat, mkdir, readdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	ensureScratchClosure,
	isSubpath,
	legacyWorkspacesDir,
	readProjectPolicy,
	resolveCanonicalPath,
	scratchDir,
	writeJsonAtomicSync,
} from "./policy.ts";

const execFileAsync = promisify(execFile);

export const SCRATCH_LIMITS = {
	maxHeldPerSession: 3,
	sweepIntervalMs: 6 * 3600_000,
	reviewNoticeThreshold: 10,
} as const;

export interface ScratchEntry {
	name: string;
	path: string;
	purpose?: string;
	sessionId?: string;
	sessionTitle?: string;
	pid?: number;
	createdAt: string;
	lastAccessedAt: string;
	closedAt?: string;
	releasedAt?: string;
	pinned: boolean;
	ttlMs: number;
	legacy?: boolean;
}

export type ScratchSafetyStatus = "PINNED" | "ACTIVE" | "SAFE" | "REVIEW";

export interface ScratchSafetyReport {
	entry: ScratchEntry;
	status: ScratchSafetyStatus;
	reasons: string[];
	isGitRepo: boolean;
	isWorktree: boolean;
	worktreeMainRepo?: string;
	sizeBytes: number;
}

export interface CreateOrTouchScratchInput {
	name: string;
	purpose?: string;
	sessionId?: string;
	sessionTitle?: string;
	pid?: number;
	ttlMs?: number;
	pinned?: boolean;
	now?: Date;
	maxHeld?: number;
	activeSessionIds?: ReadonlySet<string>;
}

export interface ScratchTouchResult {
	entry: ScratchEntry;
	acquired: boolean;
	ownedByOther: boolean;
	held: string[];
	projectTotal: number;
}

export interface InspectScratchSafetyOptions {
	activeSessionIds?: ReadonlySet<string>;
	now?: number;
	checkPid?: boolean;
}

export interface ReleaseScratchOptions {
	sessionId?: string;
	activeSessionIds?: ReadonlySet<string>;
	checkPid?: boolean;
}

export interface RegistryLockOptions {
	staleMs?: number;
	timeoutMs?: number;
	retryDelayMs?: number;
}

export interface RegistryState {
	entries: ScratchEntry[];
	lastSweepAt?: string;
}

export class ScratchOwnershipError extends Error {
	readonly scratchName: string;
	readonly reason: string;

	constructor(scratchName: string, reason: string) {
		super(`Refusing to release scratch directory "${scratchName}": ${reason}.`);
		this.name = "ScratchOwnershipError";
		this.scratchName = scratchName;
		this.reason = reason;
	}
}

export class ScratchQuotaError extends Error {
	readonly requested: string[];
	readonly held: string[];
	readonly limit: number;

	constructor(requested: string[], held: string[], limit: number) {
		super(
			`Scratch quota reached: this session already holds ${held.length} of ${limit} scratch directories (${held.join(", ")}), so it cannot start holding ${requested.map((name) => `"${name}"`).join(", ")}. Call scratch({action: "release", name}) for one you no longer need (release deletes it when it is clean) or scratch({action: "pin", name}) to keep it outside the quota, then retry.`,
		);
		this.name = "ScratchQuotaError";
		this.requested = requested;
		this.held = held;
		this.limit = limit;
	}
}

export const registryFilePath = (cwd: string): string => path.join(scratchDir(cwd), ".registry.json");
export const legacyRegistryFilePath = (cwd: string): string => path.join(legacyWorkspacesDir(cwd), ".registry.json");
export const registryLockFilePath = (cwd: string): string => path.join(scratchDir(cwd), ".registry.lock");
export const hasAnyScratchRoot = (cwd: string): boolean => fs.existsSync(scratchDir(cwd)) || fs.existsSync(legacyWorkspacesDir(cwd));
export const projectsIndexFilePath = (agentDir?: string): string => path.join(agentDir ?? getAgentDir(), "scratch-index.json");
export const legacyProjectsIndexFilePath = (agentDir?: string): string => path.join(agentDir ?? getAgentDir(), "workspaces-index.json");

const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_LOCK_RETRY_MS = 5;
const MAX_LOCK_RETRY_MS = 50;
const MAX_STALE_RECOVERY_ATTEMPTS = 100;

interface RegistryLockPayload {
	pid: number;
	token?: string;
	ts?: number;
}

const activeRegistryLockTokens = new Set<string>();
const registryLockContext = new AsyncLocalStorage<Set<string>>();
const inProcessRegistryQueues = new Map<string, Promise<void>>();

const errnoCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException)?.code;

function tryUnlink(filePath: string): void {
	try {
		fs.unlinkSync(filePath);
	} catch {
		// Ignore cleanup error.
	}
}

async function safeReaddir(dirPath: string): Promise<fs.Dirent[]> {
	try {
		return await readdir(dirPath, { withFileTypes: true });
	} catch {
		return [];
	}
}

function parseRegistryLockContent(raw: string): RegistryLockPayload | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (/^\d+$/.test(trimmed)) {
		const pid = Number.parseInt(trimmed, 10);
		return Number.isInteger(pid) && pid > 0 ? { pid } : null;
	}
	try {
		const parsed = JSON.parse(trimmed) as { pid?: unknown; token?: unknown; ts?: unknown };
		if (!parsed || typeof parsed !== "object" || typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
			return null;
		}
		return {
			pid: parsed.pid,
			...(typeof parsed.token === "string" && parsed.token.length > 0 ? { token: parsed.token } : {}),
			...(typeof parsed.ts === "number" && Number.isFinite(parsed.ts) ? { ts: parsed.ts } : {}),
		};
	} catch {
		return null;
	}
}

function readLockFileSnapshot(lockPath: string): { raw: string; mtimeMs: number } | undefined {
	let fd: number;
	try {
		fd = fs.openSync(lockPath, "r");
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return undefined;
		throw error;
	}
	try {
		return { raw: fs.readFileSync(fd, "utf8"), mtimeMs: fs.fstatSync(fd).mtimeMs };
	} finally {
		fs.closeSync(fd);
	}
}

function isRegistryLockStale(parsed: RegistryLockPayload | null, mtimeMs: number, staleMs: number, nowMs: number): boolean {
	if (!parsed) return nowMs - mtimeMs >= staleMs;
	if (parsed.token && activeRegistryLockTokens.has(parsed.token)) return false;
	if (parsed.pid === process.pid || !isPidAlive(parsed.pid)) return true;
	return nowMs - (parsed.ts ?? mtimeMs) >= staleMs;
}

function createLockFileExclusive(lockPath: string, token: string): void {
	const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
	try {
		fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, ts: Date.now() }), "utf8");
	} catch (error) {
		try {
			fs.closeSync(fd);
		} catch {
			// Ignore close error.
		}
		tryUnlink(lockPath);
		throw error;
	}
	fs.closeSync(fd);
}

function tryRecoverStaleRegistryLock(lockPath: string, staleMs: number): boolean {
	const claimPath = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
	try {
		fs.renameSync(lockPath, claimPath);
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return true;
		throw error;
	}

	try {
		const snapshot = readLockFileSnapshot(claimPath);
		if (!snapshot) return true;
		if (isRegistryLockStale(parseRegistryLockContent(snapshot.raw), snapshot.mtimeMs, staleMs, Date.now())) {
			try {
				fs.unlinkSync(claimPath);
			} catch (error) {
				if (errnoCode(error) !== "ENOENT") throw error;
			}
			return true;
		}
		// A live contender replaced lockPath right before our rename — restore without overwriting a newer lock.
		try {
			fs.linkSync(claimPath, lockPath);
		} catch (error) {
			if (errnoCode(error) !== "EEXIST") {
				try {
					fs.renameSync(claimPath, lockPath);
					return false;
				} catch {
					// Best-effort restore failed; fall through to remove claimPath.
				}
			}
		}
		tryUnlink(claimPath);
		return false;
	} catch (error) {
		tryUnlink(claimPath);
		if (errnoCode(error) === "ENOENT") return true;
		throw error;
	}
}

async function acquireRegistryLockFile(lockPath: string, options?: RegistryLockOptions): Promise<string> {
	const staleMs = options?.staleMs ?? DEFAULT_LOCK_STALE_MS;
	const timeoutMs = options?.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
	const baseDelayMs = Math.max(1, options?.retryDelayMs ?? DEFAULT_LOCK_RETRY_MS);
	const deadline = Date.now() + timeoutMs;
	const token = randomUUID();
	let attempt = 0;
	let recoveryAttempts = 0;

	while (true) {
		try {
			createLockFileExclusive(lockPath, token);
			activeRegistryLockTokens.add(token);
			return token;
		} catch (error) {
			if (errnoCode(error) !== "EEXIST") throw error;
		}

		let snapshot: { raw: string; mtimeMs: number } | undefined;
		try {
			snapshot = readLockFileSnapshot(lockPath);
		} catch (error) {
			throw new Error(`Scratch registry lock is unreadable: ${lockPath}`, { cause: error });
		}
		if (!snapshot) continue;

		const parsed = parseRegistryLockContent(snapshot.raw);
		if (isRegistryLockStale(parsed, snapshot.mtimeMs, staleMs, Date.now()) && recoveryAttempts < MAX_STALE_RECOVERY_ATTEMPTS) {
			recoveryAttempts += 1;
			if (tryRecoverStaleRegistryLock(lockPath, staleMs)) continue;
		}

		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) {
			throw new Error(`Timed out acquiring scratch registry lock (${parsed ? `pid ${parsed.pid}` : "unknown owner"}): ${lockPath}`);
		}

		const backoff = Math.min(MAX_LOCK_RETRY_MS, baseDelayMs * Math.min(8, attempt + 1));
		const delay = Math.min(remainingMs, backoff + Math.floor(Math.random() * baseDelayMs));
		attempt += 1;
		await new Promise<void>((resolve) => setTimeout(resolve, delay));
	}
}

function releaseRegistryLock(lockPath: string, token: string): void {
	activeRegistryLockTokens.delete(token);
	try {
		const snapshot = readLockFileSnapshot(lockPath);
		const parsed = snapshot ? parseRegistryLockContent(snapshot.raw) : null;
		if (parsed && parsed.token === token && parsed.pid === process.pid) fs.unlinkSync(lockPath);
	} catch {
		// Never throw from release if the lock is already gone, replaced, or unreadable.
	}
}

/** Serializes read-modify-write on `.registry.json` in-process and across processes; re-entrant per async context. */
export async function withRegistryLock<T>(projectDir: string, fn: () => Promise<T> | T, options?: RegistryLockOptions): Promise<T> {
	const canonicalDir = resolveCanonicalPath(projectDir);
	const held = registryLockContext.getStore();
	if (held?.has(canonicalDir)) return await fn();

	const prev = inProcessRegistryQueues.get(canonicalDir) ?? Promise.resolve();
	let releaseQueue!: () => void;
	const current = new Promise<void>((resolve) => {
		releaseQueue = resolve;
	});
	const tail = prev.then(() => current);
	inProcessRegistryQueues.set(canonicalDir, tail);

	await prev;
	try {
		await ensureScratchClosure(canonicalDir);
		const lockPath = registryLockFilePath(canonicalDir);
		const token = await acquireRegistryLockFile(lockPath, options);
		try {
			const nextHeld = new Set(held);
			nextHeld.add(canonicalDir);
			return await registryLockContext.run(nextHeld, fn);
		} finally {
			releaseRegistryLock(lockPath, token);
		}
	} finally {
		releaseQueue();
		if (inProcessRegistryQueues.get(canonicalDir) === tail) inProcessRegistryQueues.delete(canonicalDir);
	}
}

export function validateScratchName(name: string): string {
	const trimmed = name.trim();
	if (
		!trimmed ||
		trimmed.startsWith(".") ||
		trimmed === "policy.json" ||
		/[\\/]/.test(trimmed) ||
		trimmed.includes("..") ||
		/[\x00-\x1f\x7f]/.test(trimmed) ||
		/[*?[\]{}]/.test(trimmed)
	) {
		throw new Error(
			`Invalid scratch name "${name}": must be a single non-hidden directory name without path separators, "..", or glob characters (* ? [ ] { }).`,
		);
	}
	return trimmed;
}

async function readIndexFile(indexFile: string): Promise<string[]> {
	try {
		const raw = JSON.parse(await readFile(indexFile, "utf8")) as { projects?: unknown } | unknown[] | null;
		const list = Array.isArray(raw) ? raw : Array.isArray(raw?.projects) ? raw.projects : [];
		return [...new Set(list.filter((item): item is string => typeof item === "string" && item.trim().length > 0))];
	} catch {
		return [];
	}
}

export async function readProjectsIndex(agentDir?: string): Promise<string[]> {
	for (const file of [projectsIndexFilePath(agentDir), legacyProjectsIndexFilePath(agentDir)]) {
		if (fs.existsSync(file)) return readIndexFile(file);
	}
	return [];
}

export async function registerProjectInIndex(cwd: string, agentDir?: string): Promise<string[]> {
	const projects = [...new Set([...(await readProjectsIndex(agentDir)), resolveCanonicalPath(cwd)])];
	writeJsonAtomicSync(projectsIndexFilePath(agentDir), { projects });
	return projects;
}

export async function pruneProjectsIndex(agentDir?: string): Promise<{ kept: string[]; removed: string[] }> {
	const kept: string[] = [];
	const removed: string[] = [];
	for (const projectPath of await readProjectsIndex(agentDir)) {
		if (
			fs.existsSync(projectPath) &&
			(fs.existsSync(path.join(projectPath, ".pi", "scratch")) || fs.existsSync(path.join(projectPath, ".pi", "workspaces")))
		) {
			kept.push(resolveCanonicalPath(projectPath));
		} else {
			removed.push(projectPath);
		}
	}
	const uniqueKept = [...new Set(kept)];
	writeJsonAtomicSync(projectsIndexFilePath(agentDir), { projects: uniqueKept });
	return { kept: uniqueKept, removed };
}

async function parseRegistryFile(file: string, cwd: string, defaultRoot: string, forceLegacy = false): Promise<RegistryState> {
	try {
		const raw = JSON.parse(await readFile(file, "utf8")) as
			| { scratch?: unknown; workspaces?: unknown; lastSweepAt?: unknown }
			| unknown[]
			| null;
		const list = Array.isArray(raw)
			? raw
			: Array.isArray(raw?.scratch)
				? raw.scratch
				: Array.isArray(raw?.workspaces)
					? raw.workspaces
					: [];
		const lastSweepAt = !Array.isArray(raw) && typeof raw?.lastSweepAt === "string" ? raw.lastSweepAt : undefined;
		const legacyRoot = resolveCanonicalPath(legacyWorkspacesDir(cwd));
		const entries: ScratchEntry[] = [];
		for (const item of list) {
			if (!item || typeof item !== "object") continue;
			const r = item as Record<string, unknown>;
			if (typeof r.name !== "string" || !r.name.trim()) continue;
			const name = r.name.trim();
			const entryPath = typeof r.path === "string" && r.path.trim() ? resolveCanonicalPath(r.path, cwd) : path.join(defaultRoot, name);
			const createdAt = typeof r.createdAt === "string" ? r.createdAt : new Date(0).toISOString();
			const isLegacy = forceLegacy || r.legacy === true || path.dirname(entryPath) === legacyRoot;
			entries.push({
				name,
				path: entryPath,
				...(typeof r.purpose === "string" ? { purpose: r.purpose } : {}),
				...(typeof r.sessionId === "string" ? { sessionId: r.sessionId } : {}),
				...(typeof r.sessionTitle === "string" ? { sessionTitle: r.sessionTitle } : {}),
				...(typeof r.pid === "number" && Number.isInteger(r.pid) ? { pid: r.pid } : {}),
				createdAt,
				lastAccessedAt: typeof r.lastAccessedAt === "string" ? r.lastAccessedAt : createdAt,
				...(typeof r.closedAt === "string" ? { closedAt: r.closedAt } : {}),
				...(typeof r.releasedAt === "string" ? { releasedAt: r.releasedAt } : {}),
				pinned: r.pinned === true,
				ttlMs: typeof r.ttlMs === "number" && Number.isFinite(r.ttlMs) && r.ttlMs >= 0 ? r.ttlMs : 0,
				...(isLegacy ? { legacy: true } : {}),
			});
		}
		return { entries, ...(lastSweepAt ? { lastSweepAt } : {}) };
	} catch {
		return { entries: [] };
	}
}

export async function readRegistry(cwd: string): Promise<ScratchEntry[]> {
	return (await readRegistryState(cwd)).entries;
}

export async function readRegistryState(cwd: string): Promise<RegistryState> {
	const canonicalFile = registryFilePath(cwd);
	if (fs.existsSync(canonicalFile)) return parseRegistryFile(canonicalFile, cwd, scratchDir(cwd));
	const legacyFile = legacyRegistryFilePath(cwd);
	if (fs.existsSync(legacyFile)) return parseRegistryFile(legacyFile, cwd, legacyWorkspacesDir(cwd), true);
	return { entries: [] };
}

async function writeRegistryUnlocked(cwd: string, entries: ScratchEntry[], agentDir?: string): Promise<void> {
	await ensureScratchClosure(cwd);
	const { lastSweepAt } = await readRegistryState(cwd);
	writeJsonAtomicSync(registryFilePath(cwd), { ...(lastSweepAt ? { lastSweepAt } : {}), scratch: entries });
	await registerProjectInIndex(cwd, agentDir);
}

export async function writeRegistry(cwd: string, entries: ScratchEntry[], agentDir?: string): Promise<void> {
	return withRegistryLock(cwd, () => writeRegistryUnlocked(cwd, entries, agentDir));
}

export async function pruneLegacyRegistryPaths(cwd: string, removedPaths: ReadonlySet<string>): Promise<void> {
	if (removedPaths.size === 0) return;
	const legacyFile = legacyRegistryFilePath(cwd);
	if (!fs.existsSync(legacyFile)) return;
	try {
		const { entries, lastSweepAt } = await parseRegistryFile(legacyFile, cwd, legacyWorkspacesDir(cwd), true);
		const remaining = entries.filter((entry) => !removedPaths.has(entry.path));
		if (remaining.length !== entries.length) {
			writeJsonAtomicSync(legacyFile, { ...(lastSweepAt ? { lastSweepAt } : {}), workspaces: remaining });
		}
	} catch {
		// Best-effort cleanup of legacy metadata.
	}
}

export async function recordScratchSweep(cwd: string, at: Date): Promise<void> {
	return withRegistryLock(cwd, async () => {
		await ensureScratchClosure(cwd);
		const { entries } = await readRegistryState(cwd);
		writeJsonAtomicSync(registryFilePath(cwd), { lastSweepAt: at.toISOString(), scratch: entries });
	});
}

export const isHeldBy = (entry: ScratchEntry, sessionId: string): boolean =>
	entry.sessionId === sessionId && !entry.releasedAt && !entry.pinned;

export const heldScratchNames = (entries: readonly ScratchEntry[], sessionId: string): string[] =>
	entries.filter((entry) => isHeldBy(entry, sessionId)).map((entry) => entry.name);

function hasLiveForeignPid(entry: ScratchEntry, checkPid = true): boolean {
	return !entry.closedAt && Boolean(entry.pid) && entry.pid !== process.pid && checkPid && isPidAlive(entry.pid!);
}

export function hasLiveOtherOwner(entry: ScratchEntry, sessionId: string, activeSessionIds: ReadonlySet<string> = new Set()): boolean {
	if (!entry.sessionId || entry.sessionId === sessionId || !isHeldBy(entry, entry.sessionId)) return false;
	return activeSessionIds.has(entry.sessionId) || hasLiveForeignPid(entry);
}

export function assertScratchQuota(
	entries: readonly ScratchEntry[],
	sessionId: string,
	names: readonly string[],
	limit: number,
	options?: { pinned?: boolean; activeSessionIds?: ReadonlySet<string> },
): void {
	if (options?.pinned) return;
	const held = heldScratchNames(entries, sessionId);
	const requested = [...new Set(names)].filter((name) => {
		const existing = entries.find((entry) => entry.name === name && !entry.legacy);
		if (held.includes(name) || existing?.pinned) return false;
		return !(existing && hasLiveOtherOwner(existing, sessionId, options?.activeSessionIds));
	});
	if (requested.length > 0 && held.length + requested.length > limit) {
		throw new ScratchQuotaError(requested, held, limit);
	}
}

export async function touchScratch(cwd: string, input: CreateOrTouchScratchInput, agentDir?: string): Promise<ScratchTouchResult> {
	const name = validateScratchName(input.name);
	return withRegistryLock(cwd, async () => {
		const entries = await readRegistry(cwd);
		const { sessionId } = input;
		if (sessionId !== undefined && input.maxHeld !== undefined) {
			assertScratchQuota(entries, sessionId, [name], input.maxHeld, {
				pinned: input.pinned === true,
				activeSessionIds: input.activeSessionIds,
			});
		}
		const wasHeld = sessionId !== undefined && entries.some((entry) => entry.name === name && !entry.legacy && isHeldBy(entry, sessionId));
		const dirPath = path.join(await ensureScratchClosure(cwd), name);
		await mkdir(dirPath, { recursive: true });

		const policy = await readProjectPolicy(cwd);
		const nowIso = (input.now ?? new Date()).toISOString();
		const existingIndex = entries.findIndex((entry) => entry.name === name && !entry.legacy);
		const prev = existingIndex >= 0 ? entries[existingIndex]! : undefined;
		const ownedByOther = prev !== undefined && sessionId !== undefined && hasLiveOtherOwner(prev, sessionId, input.activeSessionIds);

		let updatedEntry: ScratchEntry;
		if (ownedByOther) {
			updatedEntry = { ...prev, lastAccessedAt: nowIso };
			entries[existingIndex] = updatedEntry;
		} else {
			updatedEntry = {
				...(prev ?? {}),
				name,
				path: dirPath,
				...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
				...(sessionId !== undefined ? { sessionId } : {}),
				...(input.sessionTitle !== undefined ? { sessionTitle: input.sessionTitle } : {}),
				...(input.pid !== undefined ? { pid: input.pid } : {}),
				createdAt: prev?.createdAt ?? nowIso,
				lastAccessedAt: nowIso,
				pinned: input.pinned ?? prev?.pinned ?? false,
				ttlMs: input.ttlMs ?? prev?.ttlMs ?? policy.defaultTtlMs,
			};
			delete updatedEntry.closedAt;
			delete updatedEntry.releasedAt;
			delete updatedEntry.legacy;
			if (existingIndex >= 0) entries[existingIndex] = updatedEntry;
			else entries.push(updatedEntry);
		}

		await writeRegistryUnlocked(cwd, entries, agentDir);
		return {
			entry: updatedEntry,
			acquired: existingIndex < 0 || (sessionId !== undefined && !wasHeld && !ownedByOther),
			ownedByOther,
			held: sessionId !== undefined ? heldScratchNames(entries, sessionId) : [],
			projectTotal: entries.length,
		};
	});
}

function findEntryByName(entries: readonly ScratchEntry[], name: string): ScratchEntry | undefined {
	return entries.find((entry) => entry.name === name && !entry.legacy) ?? entries.find((entry) => entry.name === name);
}

async function syncScratchDirsUnlocked(cwd: string, now?: Date, agentDir?: string): Promise<ScratchEntry[]> {
	if (!hasAnyScratchRoot(cwd)) return [];

	const canonicalRoot = scratchDir(cwd);
	const legacyRoot = legacyWorkspacesDir(cwd);
	const policy = await readProjectPolicy(cwd);
	const byPath = new Map<string, ScratchEntry>((await readRegistry(cwd)).map((entry) => [resolveCanonicalPath(entry.path), entry]));

	const legacyRegFile = legacyRegistryFilePath(cwd);
	if (fs.existsSync(legacyRegFile)) {
		const legacyState = await parseRegistryFile(legacyRegFile, cwd, legacyRoot, true);
		for (const entry of legacyState.entries) {
			const key = resolveCanonicalPath(entry.path);
			if (!byPath.has(key)) byPath.set(key, { ...entry, legacy: true });
		}
	}

	const onDiskPaths = new Set<string>();
	const nowIso = (now ?? new Date()).toISOString();
	let changed = false;

	for (const { dir, legacy } of [
		{ dir: canonicalRoot, legacy: false },
		{ dir: legacyRoot, legacy: true },
	]) {
		if (!fs.existsSync(dir)) continue;
		for (const dirent of await readdir(dir, { withFileTypes: true })) {
			if (dirent.name.startsWith(".") || dirent.name === "policy.json" || !dirent.isDirectory()) continue;
			const fullPath = path.join(dir, dirent.name);
			const canonicalFull = resolveCanonicalPath(fullPath);
			onDiskPaths.add(canonicalFull);

			const existing = byPath.get(canonicalFull);
			if (!existing) {
				let createdIso = nowIso;
				try {
					createdIso = (await lstat(fullPath)).birthtime.toISOString();
				} catch {
					// Use nowIso fallback.
				}
				byPath.set(canonicalFull, {
					name: dirent.name,
					path: canonicalFull,
					createdAt: createdIso,
					lastAccessedAt: nowIso,
					pinned: false,
					ttlMs: policy.defaultTtlMs,
					...(legacy ? { legacy: true } : {}),
				});
				changed = true;
			} else {
				if (existing.path !== canonicalFull) {
					existing.path = canonicalFull;
					changed = true;
				}
				if (legacy && !existing.legacy) {
					existing.legacy = true;
					changed = true;
				} else if (!legacy && existing.legacy) {
					delete existing.legacy;
					changed = true;
				}
			}
		}
	}

	const synced: ScratchEntry[] = [];
	for (const [canonicalPath, entry] of byPath.entries()) {
		if (onDiskPaths.has(canonicalPath) && fs.existsSync(entry.path)) synced.push(entry);
		else changed = true;
	}

	if (changed || (synced.length > 0 && !fs.existsSync(registryFilePath(cwd)))) {
		await writeRegistryUnlocked(cwd, synced, agentDir);
	}
	return synced;
}

export async function syncScratchDirs(cwd: string, now?: Date, agentDir?: string): Promise<ScratchEntry[]> {
	if (!hasAnyScratchRoot(cwd)) return [];
	return withRegistryLock(cwd, () => syncScratchDirsUnlocked(cwd, now, agentDir));
}

function liveOtherOwnerReason(entry: ScratchEntry, options?: ReleaseScratchOptions): string | undefined {
	const sessionId = options?.sessionId;
	if (!sessionId || entry.releasedAt) return undefined;
	if (entry.sessionId && entry.sessionId !== sessionId && options.activeSessionIds?.has(entry.sessionId)) {
		return `it is currently owned by another active session (${entry.sessionId})`;
	}
	if (hasLiveForeignPid(entry, options.checkPid !== false)) {
		return `it is currently owned by another running process (pid ${entry.pid})`;
	}
	return undefined;
}

export async function releaseScratch(
	cwd: string,
	name: string,
	now?: Date,
	agentDir?: string,
	options?: ReleaseScratchOptions,
): Promise<ScratchEntry | undefined> {
	if (!hasAnyScratchRoot(cwd)) return undefined;
	return withRegistryLock(cwd, async () => {
		const entries = await syncScratchDirsUnlocked(cwd, now, agentDir);
		const target = findEntryByName(entries, name);
		if (!target) return undefined;
		const blocker = liveOtherOwnerReason(target, options);
		if (blocker) throw new ScratchOwnershipError(target.name, blocker);

		const nowIso = (now ?? new Date()).toISOString();
		target.releasedAt = nowIso;
		target.closedAt = nowIso;
		delete target.pid;
		await writeRegistryUnlocked(cwd, entries, agentDir);
		return target;
	});
}

export async function setScratchPin(
	cwd: string,
	name: string,
	pinned: boolean,
	agentDir?: string,
	entryPath?: string,
): Promise<ScratchEntry | undefined> {
	if (!hasAnyScratchRoot(cwd)) return undefined;
	return withRegistryLock(cwd, async () => {
		const entries = await syncScratchDirsUnlocked(cwd, undefined, agentDir);
		const target = entryPath ? entries.find((entry) => entry.path === resolveCanonicalPath(entryPath)) : findEntryByName(entries, name);
		if (!target) return undefined;
		target.pinned = pinned;
		target.lastAccessedAt = new Date().toISOString();
		await writeRegistryUnlocked(cwd, entries, agentDir);
		return target;
	});
}

export async function markSessionScratchClosed(cwd: string, sessionId: string, now?: Date, agentDir?: string): Promise<void> {
	if (!hasAnyScratchRoot(cwd)) return;
	await withRegistryLock(cwd, async () => {
		if (!fs.existsSync(registryFilePath(cwd))) return;
		const entries = await readRegistry(cwd);
		const nowIso = (now ?? new Date()).toISOString();
		let changed = false;
		for (const entry of entries) {
			if (entry.sessionId === sessionId && !entry.closedAt) {
				entry.closedAt = nowIso;
				delete entry.pid;
				changed = true;
			}
		}
		if (changed) await writeRegistryUnlocked(cwd, entries, agentDir);
	});
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errnoCode(error) === "EPERM";
	}
}

async function computeDirectorySizeBytes(dirPath: string): Promise<number> {
	let total = 0;
	for (const entry of await safeReaddir(dirPath)) {
		const full = path.join(dirPath, entry.name);
		try {
			const st = await lstat(full);
			if (st.isSymbolicLink()) continue;
			if (st.isDirectory()) total += await computeDirectorySizeBytes(full);
			else if (st.isFile()) total += st.size;
		} catch {
			// Ignore transient / disappearing files.
		}
	}
	return total;
}

interface DetectedGitRoot {
	root: string;
	isWorktree: boolean;
	worktreeMainRepo?: string;
}

async function inspectGitMarker(dirPath: string): Promise<DetectedGitRoot | undefined> {
	const dotGit = path.join(dirPath, ".git");
	try {
		const st = await lstat(dotGit);
		if (st.isDirectory()) return { root: resolveCanonicalPath(dirPath), isWorktree: false };
		if (st.isFile()) {
			const match = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, "utf8"));
			if (!match?.[1]) return undefined;
			const gitdirPath = resolveCanonicalPath(match[1].trim(), dirPath);
			let worktreeMainRepo: string | undefined;
			const commondirFile = path.join(gitdirPath, "commondir");
			if (fs.existsSync(commondirFile)) {
				const relCommon = (await readFile(commondirFile, "utf8")).trim();
				if (relCommon) worktreeMainRepo = path.dirname(resolveCanonicalPath(relCommon, gitdirPath));
			}
			if (!worktreeMainRepo) {
				const markerIdx = gitdirPath.indexOf(`${path.sep}.git${path.sep}worktrees${path.sep}`);
				if (markerIdx > 0) worktreeMainRepo = gitdirPath.slice(0, markerIdx);
			}
			return { root: resolveCanonicalPath(dirPath), isWorktree: true, ...(worktreeMainRepo ? { worktreeMainRepo } : {}) };
		}
	} catch {
		// No .git marker here.
	}
	return undefined;
}

async function findGitRoots(baseDir: string, maxDepth = 2, currentDepth = 0): Promise<DetectedGitRoot[]> {
	const marker = await inspectGitMarker(baseDir);
	if (marker) return [marker];
	if (currentDepth >= maxDepth) return [];
	const found: DetectedGitRoot[] = [];
	for (const entry of await safeReaddir(baseDir)) {
		if (entry.name !== ".git" && entry.isDirectory()) {
			found.push(...(await findGitRoots(path.join(baseDir, entry.name), maxDepth, currentDepth + 1)));
		}
	}
	return found;
}

async function hasFilesOutsideGitRoots(dirPath: string, gitRoots: DetectedGitRoot[]): Promise<boolean> {
	const canonicalDir = resolveCanonicalPath(dirPath);
	if (gitRoots.some((g) => g.root === canonicalDir)) return false;
	for (const entry of await safeReaddir(canonicalDir)) {
		const childPath = resolveCanonicalPath(path.join(canonicalDir, entry.name));
		if (gitRoots.some((g) => g.root === childPath)) continue;
		if (entry.isDirectory() && gitRoots.some((g) => isSubpath(childPath, g.root))) {
			if (await hasFilesOutsideGitRoots(childPath, gitRoots)) return true;
			continue;
		}
		return true;
	}
	return false;
}

async function runGit(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	try {
		const { stdout, stderr } = await execFileAsync("git", ["-C", cwd, ...args], {
			encoding: "utf8",
			maxBuffer: 4 * 1024 * 1024,
		});
		return { code: 0, stdout, stderr };
	} catch (error) {
		const err = error as { code?: number; stdout?: string; stderr?: string };
		return {
			code: typeof err.code === "number" ? err.code : 1,
			stdout: typeof err.stdout === "string" ? err.stdout : "",
			stderr: typeof err.stderr === "string" ? err.stderr : "",
		};
	}
}

export async function inspectScratchSafety(entry: ScratchEntry, options?: InspectScratchSafetyOptions): Promise<ScratchSafetyReport> {
	const exists = fs.existsSync(entry.path);
	const sizeBytes = exists ? await computeDirectorySizeBytes(entry.path) : 0;
	const gitRoots = exists ? await findGitRoots(entry.path, 2) : [];
	const worktreeMainRepo = gitRoots.find((g) => g.worktreeMainRepo)?.worktreeMainRepo;
	const makeReport = (status: ScratchSafetyStatus, reasons: string[]): ScratchSafetyReport => ({
		entry,
		isGitRepo: gitRoots.length > 0,
		isWorktree: gitRoots.some((g) => g.isWorktree),
		...(worktreeMainRepo ? { worktreeMainRepo } : {}),
		sizeBytes,
		status,
		reasons,
	});

	if (entry.pinned) return makeReport("PINNED", ["pinned"]);

	if (!entry.releasedAt) {
		if (entry.sessionId && options?.activeSessionIds?.has(entry.sessionId)) {
			return makeReport("ACTIVE", ["used by an active session"]);
		}
		if (hasLiveForeignPid(entry, options?.checkPid !== false)) {
			return makeReport("ACTIVE", [`owning process (pid ${entry.pid}) is still running`]);
		}
		const refTime = Date.parse(entry.closedAt ?? entry.lastAccessedAt);
		if (entry.ttlMs > 0 && Number.isFinite(refTime) && (options?.now ?? Date.now()) - refTime < entry.ttlMs) {
			return makeReport("ACTIVE", ["within retention TTL"]);
		}
	}

	if (!exists || (await safeReaddir(entry.path)).length === 0) return makeReport("SAFE", ["empty scratch directory"]);
	if (gitRoots.length === 0) return makeReport("REVIEW", ["contains non-git files"]);

	const reviewReasons = new Set<string>();
	if (await hasFilesOutsideGitRoots(entry.path, gitRoots)) reviewReasons.add("contains files outside git repositories");

	for (const gitRoot of gitRoots) {
		const statusRes = await runGit(gitRoot.root, ["status", "--porcelain", "--ignored=matching"]);
		if (statusRes.code !== 0) {
			reviewReasons.add("uncommitted or untracked changes");
		} else {
			for (const line of statusRes.stdout.split(/\r?\n/)) {
				if (!line.trim()) continue;
				reviewReasons.add(line.startsWith("!! ") ? "gitignored files present" : "uncommitted or untracked changes");
			}
		}

		if ((await runGit(gitRoot.root, ["stash", "list"])).stdout.trim()) reviewReasons.add("git stash entries present");

		const hasHead = (await runGit(gitRoot.root, ["rev-parse", "--verify", "HEAD"])).code === 0;
		if (!hasHead) continue;

		if (gitRoot.isWorktree) {
			const branchRes = await runGit(gitRoot.root, ["symbolic-ref", "-q", "--short", "HEAD"]);
			const currentRef = branchRes.code === 0 && branchRes.stdout.trim() ? `refs/heads/${branchRes.stdout.trim()}` : "";
			const refsRes = await runGit(gitRoot.root, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"]);
			const otherRefs = refsRes.stdout
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter((ref) => ref && ref !== currentRef);
			if (otherRefs.length === 0) {
				reviewReasons.add("unmerged or unpushed commits in worktree");
			} else {
				const unmergedRes = await runGit(gitRoot.root, ["rev-list", "HEAD", "--not", ...otherRefs]);
				if (unmergedRes.code !== 0 || unmergedRes.stdout.trim()) reviewReasons.add("unmerged or unpushed commits in worktree");
			}
		} else if (!(await runGit(gitRoot.root, ["remote"])).stdout.trim()) {
			reviewReasons.add("local git repository with no remote");
		} else {
			const unpushedRes = await runGit(gitRoot.root, ["rev-list", "--all", "--not", "--remotes"]);
			if (unpushedRes.code !== 0 || unpushedRes.stdout.trim()) reviewReasons.add("unpushed local commits");
		}
	}

	return reviewReasons.size > 0
		? makeReport("REVIEW", [...reviewReasons])
		: makeReport("SAFE", ["clean git scratch directory with all commits backed up"]);
}
