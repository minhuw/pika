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

/** Lifecycle tunables. These are starting guesses; the `pi-extensions.scratch` telemetry entries exist to tune them. */
export const SCRATCH_LIMITS = {
	/** Scratch directories one session may hold (own, not released, not pinned) at once. */
	maxHeldPerSession: 3,
	/** Minimum time between automatic sweeps of one project. */
	sweepIntervalMs: 6 * 3600_000,
	/** REVIEW scratch directories left after a sweep at which the user is told to run `/scratch gc`. */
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
	/** True when this directory lives under legacy `<cwd>/.pi/workspaces/<name>`. */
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
	/** Refuse with `ScratchQuotaError` when the session would start holding more than this many scratch directories. */
	maxHeld?: number;
	/** Open sessions of this process: a scratch directory another of them holds keeps its owner. */
	activeSessionIds?: ReadonlySet<string>;
}

export interface ScratchTouchResult {
	entry: ScratchEntry;
	/** The registry entry is new, or the session did not hold it before this call. */
	acquired: boolean;
	/** Another live owner holds the scratch directory, so the call only updated `lastAccessedAt`. */
	ownedByOther: boolean;
	/** Names the session holds after this call. */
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

export function registryFilePath(cwd: string): string {
	return path.join(scratchDir(cwd), ".registry.json");
}

export function legacyRegistryFilePath(cwd: string): string {
	return path.join(legacyWorkspacesDir(cwd), ".registry.json");
}

export function registryLockFilePath(cwd: string): string {
	return path.join(scratchDir(cwd), ".registry.lock");
}

export function hasAnyScratchRoot(cwd: string): boolean {
	return fs.existsSync(scratchDir(cwd)) || fs.existsSync(legacyWorkspacesDir(cwd));
}

export interface RegistryLockOptions {
	/** Lock age in ms after which it is treated as stale even if its owning PID is alive (default: 30_000). */
	staleMs?: number;
	/** Maximum time in ms to wait to acquire the lock before throwing (default: 10_000). */
	timeoutMs?: number;
	/** Base backoff delay in ms between acquisition retries (default: 5). */
	retryDelayMs?: number;
}

const DEFAULT_REGISTRY_LOCK_STALE_MS = 30_000;
const DEFAULT_REGISTRY_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_REGISTRY_LOCK_RETRY_MS = 5;
const MAX_REGISTRY_LOCK_RETRY_MS = 50;
const MAX_STALE_RECOVERY_ATTEMPTS = 100;

interface RegistryLockPayload {
	pid: number;
	token?: string;
	ts?: number;
}

const activeRegistryLockTokens = new Set<string>();
const registryLockContext = new AsyncLocalStorage<Set<string>>();
const inProcessRegistryQueues = new Map<string, Promise<void>>();

function parseRegistryLockContent(raw: string): RegistryLockPayload | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (/^\d+$/.test(trimmed)) {
		const pid = Number.parseInt(trimmed, 10);
		return Number.isInteger(pid) && pid > 0 ? { pid } : null;
	}
	try {
		const parsed = JSON.parse(trimmed) as { pid?: unknown; token?: unknown; ts?: unknown };
		if (!parsed || typeof parsed !== "object") return null;
		const pid = parsed.pid;
		if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
		const token = typeof parsed.token === "string" && parsed.token.length > 0 ? parsed.token : undefined;
		const ts = typeof parsed.ts === "number" && Number.isFinite(parsed.ts) ? parsed.ts : undefined;
		return {
			pid,
			...(token !== undefined ? { token } : {}),
			...(ts !== undefined ? { ts } : {}),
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
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	try {
		const st = fs.fstatSync(fd);
		const raw = fs.readFileSync(fd, "utf8");
		return { raw, mtimeMs: st.mtimeMs };
	} finally {
		fs.closeSync(fd);
	}
}

function isRegistryLockStale(
	parsed: RegistryLockPayload | null,
	mtimeMs: number,
	staleMs: number,
	nowMs: number,
): boolean {
	if (!parsed) {
		return nowMs - mtimeMs >= staleMs;
	}
	if (parsed.token && activeRegistryLockTokens.has(parsed.token)) {
		return false;
	}
	if (parsed.pid === process.pid) {
		return true;
	}
	if (!isPidAlive(parsed.pid)) {
		return true;
	}
	const lockTs = parsed.ts ?? mtimeMs;
	return nowMs - lockTs >= staleMs;
}

function createLockFileExclusive(lockPath: string, token: string): void {
	const payload = JSON.stringify({ pid: process.pid, token, ts: Date.now() });
	const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR, 0o600);
	try {
		fs.writeFileSync(fd, payload, "utf8");
	} catch (error) {
		try {
			fs.closeSync(fd);
		} catch {
			// Ignore close error.
		}
		try {
			fs.unlinkSync(lockPath);
		} catch {
			// Ignore cleanup error.
		}
		throw error;
	}
	fs.closeSync(fd);
}

function tryRecoverStaleRegistryLock(lockPath: string, staleMs: number): boolean {
	const claimPath = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
	try {
		fs.renameSync(lockPath, claimPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return true;
		}
		throw error;
	}

	// Verify the claimed lock is still stale before deleting it; removing claimPath
	// never unlinks a fresh lock created at lockPath after our rename.
	try {
		const snapshot = readLockFileSnapshot(claimPath);
		if (!snapshot) return true;
		const parsed = parseRegistryLockContent(snapshot.raw);
		if (isRegistryLockStale(parsed, snapshot.mtimeMs, staleMs, Date.now())) {
			try {
				fs.unlinkSync(claimPath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			return true;
		}
		// A live contender replaced lockPath right before our rename — restore without overwriting a newer lock.
		try {
			fs.linkSync(claimPath, lockPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				try {
					fs.renameSync(claimPath, lockPath);
					return false;
				} catch {
					// Best-effort restore failed; fall through to remove claimPath.
				}
			}
		}
		try {
			fs.unlinkSync(claimPath);
		} catch {
			// Ignore cleanup error.
		}
		return false;
	} catch (error) {
		try {
			fs.unlinkSync(claimPath);
		} catch {
			// Ignore cleanup error.
		}
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	}
}

async function acquireRegistryLockFile(lockPath: string, options?: RegistryLockOptions): Promise<string> {
	const staleMs = options?.staleMs ?? DEFAULT_REGISTRY_LOCK_STALE_MS;
	const timeoutMs = options?.timeoutMs ?? DEFAULT_REGISTRY_LOCK_TIMEOUT_MS;
	const baseDelayMs = Math.max(1, options?.retryDelayMs ?? DEFAULT_REGISTRY_LOCK_RETRY_MS);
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
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw error;
			}
		}

		let snapshot: { raw: string; mtimeMs: number } | undefined;
		try {
			snapshot = readLockFileSnapshot(lockPath);
		} catch (error) {
			throw new Error(`Scratch registry lock is unreadable: ${lockPath}`, { cause: error });
		}
		if (!snapshot) {
			continue;
		}

		const parsed = parseRegistryLockContent(snapshot.raw);
		if (isRegistryLockStale(parsed, snapshot.mtimeMs, staleMs, Date.now()) && recoveryAttempts < MAX_STALE_RECOVERY_ATTEMPTS) {
			recoveryAttempts += 1;
			if (tryRecoverStaleRegistryLock(lockPath, staleMs)) {
				continue;
			}
		}

		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) {
			const ownerInfo = parsed ? `pid ${parsed.pid}` : "unknown owner";
			throw new Error(`Timed out acquiring scratch registry lock (${ownerInfo}): ${lockPath}`);
		}

		const backoff = Math.min(MAX_REGISTRY_LOCK_RETRY_MS, baseDelayMs * Math.min(8, attempt + 1));
		const jitter = Math.floor(Math.random() * baseDelayMs);
		const delay = Math.min(remainingMs, backoff + jitter);
		attempt += 1;
		await new Promise<void>((resolve) => setTimeout(resolve, delay));
	}
}

function releaseRegistryLock(lockPath: string, token: string): void {
	activeRegistryLockTokens.delete(token);
	try {
		const snapshot = readLockFileSnapshot(lockPath);
		if (!snapshot) return;
		const parsed = parseRegistryLockContent(snapshot.raw);
		if (parsed && parsed.token === token && parsed.pid === process.pid) {
			fs.unlinkSync(lockPath);
		}
	} catch {
		// Never throw from release if the lock is already gone, replaced, or unreadable.
	}
}

/**
 * Serializes read-modify-write operations on `<projectDir>/.pi/scratch/.registry.json`
 * both within this process and across concurrent Pi processes via an exclusive lockfile.
 * Nested calls on the same project within the same async execution context re-enter safely.
 */
export async function withRegistryLock<T>(
	projectDir: string,
	fn: () => Promise<T> | T,
	options?: RegistryLockOptions,
): Promise<T> {
	const canonicalDir = resolveCanonicalPath(projectDir);
	const held = registryLockContext.getStore();
	if (held?.has(canonicalDir)) {
		return await fn();
	}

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
		if (inProcessRegistryQueues.get(canonicalDir) === tail) {
			inProcessRegistryQueues.delete(canonicalDir);
		}
	}
}

export function projectsIndexFilePath(agentDir?: string): string {
	return path.join(agentDir ?? getAgentDir(), "scratch-index.json");
}

export function legacyProjectsIndexFilePath(agentDir?: string): string {
	return path.join(agentDir ?? getAgentDir(), "workspaces-index.json");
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
	const canonicalFile = projectsIndexFilePath(agentDir);
	if (fs.existsSync(canonicalFile)) {
		return readIndexFile(canonicalFile);
	}
	const legacyFile = legacyProjectsIndexFilePath(agentDir);
	if (fs.existsSync(legacyFile)) {
		return readIndexFile(legacyFile);
	}
	return [];
}

export async function registerProjectInIndex(cwd: string, agentDir?: string): Promise<string[]> {
	const canonicalCwd = resolveCanonicalPath(cwd);
	const current = await readProjectsIndex(agentDir);
	const projects = [...new Set([...current, canonicalCwd])];
	writeJsonAtomicSync(projectsIndexFilePath(agentDir), { projects });
	return projects;
}

export async function pruneProjectsIndex(agentDir?: string): Promise<{ kept: string[]; removed: string[] }> {
	const current = await readProjectsIndex(agentDir);
	const kept: string[] = [];
	const removed: string[] = [];

	for (const projectPath of current) {
		const hasScratch = fs.existsSync(path.join(projectPath, ".pi", "scratch"));
		const hasLegacy = fs.existsSync(path.join(projectPath, ".pi", "workspaces"));
		if (fs.existsSync(projectPath) && (hasScratch || hasLegacy)) {
			kept.push(resolveCanonicalPath(projectPath));
		} else {
			removed.push(projectPath);
		}
	}

	const uniqueKept = [...new Set(kept)];
	writeJsonAtomicSync(projectsIndexFilePath(agentDir), { projects: uniqueKept });
	return { kept: uniqueKept, removed };
}

export interface RegistryState {
	entries: ScratchEntry[];
	/** When the automatic sweep last finished for this project (ISO time). */
	lastSweepAt?: string;
}

async function parseRegistryFile(
	file: string,
	cwd: string,
	defaultRoot: string,
	forceLegacy = false,
): Promise<RegistryState> {
	try {
		const raw = JSON.parse(await readFile(file, "utf8")) as {
			scratch?: unknown;
			workspaces?: unknown;
			lastSweepAt?: unknown;
		} | unknown[] | null;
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
			const record = item as Record<string, unknown>;
			if (typeof record.name !== "string" || !record.name.trim()) continue;
			const name = record.name.trim();
			const entryPath = typeof record.path === "string" && record.path.trim()
				? resolveCanonicalPath(record.path, cwd)
				: path.join(defaultRoot, name);
			const createdAt = typeof record.createdAt === "string" ? record.createdAt : new Date(0).toISOString();
			const lastAccessedAt = typeof record.lastAccessedAt === "string" ? record.lastAccessedAt : createdAt;
			const isLegacy = forceLegacy || record.legacy === true || path.dirname(entryPath) === legacyRoot;
			entries.push({
				name,
				path: entryPath,
				...(typeof record.purpose === "string" ? { purpose: record.purpose } : {}),
				...(typeof record.sessionId === "string" ? { sessionId: record.sessionId } : {}),
				...(typeof record.sessionTitle === "string" ? { sessionTitle: record.sessionTitle } : {}),
				...(typeof record.pid === "number" && Number.isInteger(record.pid) ? { pid: record.pid } : {}),
				createdAt,
				lastAccessedAt,
				...(typeof record.closedAt === "string" ? { closedAt: record.closedAt } : {}),
				...(typeof record.releasedAt === "string" ? { releasedAt: record.releasedAt } : {}),
				pinned: record.pinned === true,
				ttlMs: typeof record.ttlMs === "number" && Number.isFinite(record.ttlMs) && record.ttlMs >= 0 ? record.ttlMs : 0,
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
	if (fs.existsSync(canonicalFile)) {
		return parseRegistryFile(canonicalFile, cwd, scratchDir(cwd));
	}
	const legacyFile = legacyRegistryFilePath(cwd);
	if (fs.existsSync(legacyFile)) {
		return parseRegistryFile(legacyFile, cwd, legacyWorkspacesDir(cwd), true);
	}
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

/** Removes deleted legacy entries from `<cwd>/.pi/workspaces/.registry.json` if that file still exists. */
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

/** Stamps the automatic sweep without indexing the project: a project with no scratch dirs stays out of the index. */
export async function recordScratchSweep(cwd: string, at: Date): Promise<void> {
	return withRegistryLock(cwd, async () => {
		await ensureScratchClosure(cwd);
		const { entries } = await readRegistryState(cwd);
		writeJsonAtomicSync(registryFilePath(cwd), { lastSweepAt: at.toISOString(), scratch: entries });
	});
}

/** A session holds a scratch directory it owns that is neither released nor pinned; held directories count toward its quota. */
export function isHeldBy(entry: ScratchEntry, sessionId: string): boolean {
	return entry.sessionId === sessionId && !entry.releasedAt && !entry.pinned;
}

export function heldScratchNames(entries: readonly ScratchEntry[], sessionId: string): string[] {
	return entries.filter((entry) => isHeldBy(entry, sessionId)).map((entry) => entry.name);
}

/**
 * Whether a session other than `sessionId` holds `entry` and is still alive: open in this process, or recorded
 * with another process's pid that is still running. Such a scratch directory keeps its owner when `sessionId` touches it.
 */
export function hasLiveOtherOwner(
	entry: ScratchEntry,
	sessionId: string,
	activeSessionIds: ReadonlySet<string> = new Set(),
): boolean {
	if (!entry.sessionId || entry.sessionId === sessionId || !isHeldBy(entry, entry.sessionId)) return false;
	if (activeSessionIds.has(entry.sessionId)) return true;
	return !entry.closedAt && entry.pid !== undefined && entry.pid !== process.pid && isPidAlive(entry.pid);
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

/**
 * Throws `ScratchQuotaError` when holding `names` would put `sessionId` over `limit`. Re-touching a held
 * scratch directory never counts, and neither does touching one a live session holds (it keeps its owner).
 */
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
		// Touching keeps a pinned scratch directory pinned, so it is never held.
		if (held.includes(name) || existing?.pinned) return false;
		return !(existing && hasLiveOtherOwner(existing, sessionId, options?.activeSessionIds));
	});
	if (requested.length > 0 && held.length + requested.length > limit) {
		throw new ScratchQuotaError(requested, held, limit);
	}
}

export async function touchScratch(
	cwd: string,
	input: CreateOrTouchScratchInput,
	agentDir?: string,
): Promise<ScratchTouchResult> {
	const name = validateScratchName(input.name);
	return withRegistryLock(cwd, async () => {
		const entries = await readRegistry(cwd);
		const sessionId = input.sessionId;
		if (sessionId !== undefined && input.maxHeld !== undefined) {
			assertScratchQuota(entries, sessionId, [name], input.maxHeld, {
				pinned: input.pinned === true,
				activeSessionIds: input.activeSessionIds,
			});
		}
		const wasHeld = sessionId !== undefined && entries.some((entry) => entry.name === name && !entry.legacy && isHeldBy(entry, sessionId));
		const root = await ensureScratchClosure(cwd);
		const dirPath = path.join(root, name);
		await mkdir(dirPath, { recursive: true });

		const policy = await readProjectPolicy(cwd);
		const nowIso = (input.now ?? new Date()).toISOString();

		const existingIndex = entries.findIndex((entry) => entry.name === name && !entry.legacy);
		const ownedByOther =
			existingIndex >= 0 &&
			sessionId !== undefined &&
			hasLiveOtherOwner(entries[existingIndex]!, sessionId, input.activeSessionIds);
		let updatedEntry: ScratchEntry;

		if (ownedByOther) {
			// No transfer away from a live owner: only the access time moves.
			updatedEntry = { ...entries[existingIndex]!, lastAccessedAt: nowIso };
			entries[existingIndex] = updatedEntry;
		} else if (existingIndex >= 0) {
			const prev = entries[existingIndex]!;
			updatedEntry = {
				...prev,
				name,
				path: dirPath,
				...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
				...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
				...(input.sessionTitle !== undefined ? { sessionTitle: input.sessionTitle } : {}),
				...(input.pid !== undefined ? { pid: input.pid } : {}),
				lastAccessedAt: nowIso,
				pinned: input.pinned ?? prev.pinned,
				ttlMs: input.ttlMs ?? prev.ttlMs,
			};
			delete updatedEntry.closedAt;
			delete updatedEntry.releasedAt;
			delete updatedEntry.legacy;
			entries[existingIndex] = updatedEntry;
		} else {
			updatedEntry = {
				name,
				path: dirPath,
				...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
				...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
				...(input.sessionTitle !== undefined ? { sessionTitle: input.sessionTitle } : {}),
				...(input.pid !== undefined ? { pid: input.pid } : {}),
				createdAt: nowIso,
				lastAccessedAt: nowIso,
				pinned: input.pinned ?? false,
				ttlMs: input.ttlMs ?? policy.defaultTtlMs,
			};
			entries.push(updatedEntry);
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
	return entries.find((entry) => entry.name === name && !entry.legacy)
		?? entries.find((entry) => entry.name === name);
}

async function syncScratchDirsUnlocked(cwd: string, now?: Date, agentDir?: string): Promise<ScratchEntry[]> {
	if (!hasAnyScratchRoot(cwd)) {
		return [];
	}

	const canonicalRoot = scratchDir(cwd);
	const legacyRoot = legacyWorkspacesDir(cwd);
	const existingEntries = await readRegistry(cwd);
	const policy = await readProjectPolicy(cwd);
	const byPath = new Map<string, ScratchEntry>();
	for (const entry of existingEntries) {
		byPath.set(resolveCanonicalPath(entry.path), entry);
	}

	// Seed legacy metadata from `.pi/workspaces/.registry.json` for legacy directories not yet in `.pi/scratch/.registry.json`.
	const legacyRegFile = legacyRegistryFilePath(cwd);
	if (fs.existsSync(legacyRegFile)) {
		const legacyState = await parseRegistryFile(legacyRegFile, cwd, legacyRoot, true);
		for (const entry of legacyState.entries) {
			const key = resolveCanonicalPath(entry.path);
			if (!byPath.has(key)) {
				byPath.set(key, { ...entry, legacy: true });
			}
		}
	}

	const onDiskPaths = new Set<string>();
	const nowIso = (now ?? new Date()).toISOString();
	let changed = false;

	const roots: Array<{ dir: string; legacy: boolean }> = [
		{ dir: canonicalRoot, legacy: false },
		{ dir: legacyRoot, legacy: true },
	];

	for (const { dir, legacy } of roots) {
		if (!fs.existsSync(dir)) continue;
		const dirEntries = await readdir(dir, { withFileTypes: true });
		for (const dirent of dirEntries) {
			if (dirent.name.startsWith(".") || dirent.name === "policy.json") continue;
			const fullPath = path.join(dir, dirent.name);
			// A symbolic link is never a scratch directory: garbage collection would remove what it points at.
			if (!dirent.isDirectory()) continue;
			const canonicalFull = resolveCanonicalPath(fullPath);
			onDiskPaths.add(canonicalFull);

			const existing = byPath.get(canonicalFull);
			if (!existing) {
				let createdIso = nowIso;
				try {
					const st = await lstat(fullPath);
					createdIso = st.birthtime.toISOString();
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
		if (onDiskPaths.has(canonicalPath) && fs.existsSync(entry.path)) {
			synced.push(entry);
		} else {
			changed = true;
		}
	}

	if (changed || (synced.length > 0 && !fs.existsSync(registryFilePath(cwd)))) {
		await writeRegistryUnlocked(cwd, synced, agentDir);
	}

	return synced;
}

export async function syncScratchDirs(cwd: string, now?: Date, agentDir?: string): Promise<ScratchEntry[]> {
	if (!hasAnyScratchRoot(cwd)) {
		return [];
	}
	return withRegistryLock(cwd, () => syncScratchDirsUnlocked(cwd, now, agentDir));
}

function liveOtherOwnerReason(entry: ScratchEntry, options?: ReleaseScratchOptions): string | undefined {
	const sessionId = options?.sessionId;
	if (!sessionId || entry.releasedAt) return undefined;
	if (entry.sessionId && entry.sessionId !== sessionId && options.activeSessionIds?.has(entry.sessionId)) {
		return `it is currently owned by another active session (${entry.sessionId})`;
	}
	if (
		!entry.closedAt &&
		entry.pid &&
		entry.pid !== process.pid &&
		options.checkPid !== false &&
		isPidAlive(entry.pid)
	) {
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
	if (!hasAnyScratchRoot(cwd)) {
		return undefined;
	}
	return withRegistryLock(cwd, async () => {
		const entries = await syncScratchDirsUnlocked(cwd, now, agentDir);
		const target = findEntryByName(entries, name);
		if (!target) return undefined;

		const blocker = liveOtherOwnerReason(target, options);
		if (blocker) {
			throw new ScratchOwnershipError(target.name, blocker);
		}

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
	if (!hasAnyScratchRoot(cwd)) {
		return undefined;
	}
	return withRegistryLock(cwd, async () => {
		const entries = await syncScratchDirsUnlocked(cwd, undefined, agentDir);
		const target = entryPath
			? entries.find((entry) => entry.path === resolveCanonicalPath(entryPath))
			: findEntryByName(entries, name);
		if (!target) return undefined;

		target.pinned = pinned;
		target.lastAccessedAt = new Date().toISOString();
		await writeRegistryUnlocked(cwd, entries, agentDir);
		return target;
	});
}

export async function markSessionScratchClosed(
	cwd: string,
	sessionId: string,
	now?: Date,
	agentDir?: string,
): Promise<void> {
	if (!hasAnyScratchRoot(cwd)) return;
	await withRegistryLock(cwd, async () => {
		if (!fs.existsSync(registryFilePath(cwd))) return;
		const entries = await readRegistry(cwd);
		let changed = false;
		const nowIso = (now ?? new Date()).toISOString();
		for (const entry of entries) {
			if (entry.sessionId === sessionId && !entry.closedAt) {
				entry.closedAt = nowIso;
				delete entry.pid;
				changed = true;
			}
		}
		if (changed) {
			await writeRegistryUnlocked(cwd, entries, agentDir);
		}
	});
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

async function computeDirectorySizeBytes(dirPath: string): Promise<number> {
	let total = 0;
	let entries: fs.Dirent[];
	try {
		entries = await readdir(dirPath, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const entry of entries) {
		const full = path.join(dirPath, entry.name);
		try {
			const st = await lstat(full);
			if (st.isSymbolicLink()) {
				continue;
			}
			if (st.isDirectory()) {
				total += await computeDirectorySizeBytes(full);
			} else if (st.isFile()) {
				total += st.size;
			}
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
		if (st.isDirectory()) {
			return { root: resolveCanonicalPath(dirPath), isWorktree: false };
		}
		if (st.isFile()) {
			const text = await readFile(dotGit, "utf8");
			const match = /^gitdir:\s*(.+)$/m.exec(text);
			if (!match?.[1]) return undefined;
			const gitdirPath = resolveCanonicalPath(match[1].trim(), dirPath);
			let worktreeMainRepo: string | undefined;
			const commondirFile = path.join(gitdirPath, "commondir");
			if (fs.existsSync(commondirFile)) {
				const relCommon = (await readFile(commondirFile, "utf8")).trim();
				if (relCommon) {
					const commonGitDir = resolveCanonicalPath(relCommon, gitdirPath);
					worktreeMainRepo = path.dirname(commonGitDir);
				}
			}
			if (!worktreeMainRepo) {
				const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
				const markerIdx = gitdirPath.indexOf(marker);
				if (markerIdx > 0) {
					worktreeMainRepo = gitdirPath.slice(0, markerIdx);
				}
			}
			return {
				root: resolveCanonicalPath(dirPath),
				isWorktree: true,
				...(worktreeMainRepo ? { worktreeMainRepo } : {}),
			};
		}
	} catch {
		// No .git marker here.
	}
	return undefined;
}

async function findGitRoots(baseDir: string, maxDepth = 2, currentDepth = 0): Promise<DetectedGitRoot[]> {
	const marker = await inspectGitMarker(baseDir);
	if (marker) {
		return [marker];
	}
	if (currentDepth >= maxDepth) {
		return [];
	}
	let entries: fs.Dirent[];
	try {
		entries = await readdir(baseDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const found: DetectedGitRoot[] = [];
	for (const entry of entries) {
		if (entry.name === ".git") continue;
		if (!entry.isDirectory()) continue;
		const subRoots = await findGitRoots(path.join(baseDir, entry.name), maxDepth, currentDepth + 1);
		found.push(...subRoots);
	}
	return found;
}

async function hasFilesOutsideGitRoots(dirPath: string, gitRoots: DetectedGitRoot[]): Promise<boolean> {
	const canonicalDir = resolveCanonicalPath(dirPath);
	if (gitRoots.some((g) => g.root === canonicalDir)) {
		return false;
	}
	let entries: fs.Dirent[];
	try {
		entries = await readdir(canonicalDir, { withFileTypes: true });
	} catch {
		return false;
	}
	for (const entry of entries) {
		const childPath = resolveCanonicalPath(path.join(canonicalDir, entry.name));
		if (gitRoots.some((g) => g.root === childPath)) {
			continue;
		}
		if (entry.isDirectory() && gitRoots.some((g) => isSubpath(childPath, g.root))) {
			if (await hasFilesOutsideGitRoots(childPath, gitRoots)) {
				return true;
			}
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

export async function inspectScratchSafety(
	entry: ScratchEntry,
	options?: InspectScratchSafetyOptions,
): Promise<ScratchSafetyReport> {
	const exists = fs.existsSync(entry.path);
	const sizeBytes = exists ? await computeDirectorySizeBytes(entry.path) : 0;
	const gitRoots = exists ? await findGitRoots(entry.path, 2) : [];
	const isGitRepo = gitRoots.length > 0;
	const isWorktree = gitRoots.some((g) => g.isWorktree);
	const worktreeMainRepo = gitRoots.find((g) => g.worktreeMainRepo)?.worktreeMainRepo;

	const baseReport = {
		entry,
		isGitRepo,
		isWorktree,
		...(worktreeMainRepo ? { worktreeMainRepo } : {}),
		sizeBytes,
	};

	// Rule 1: Pinned workspaces are never removed automatically.
	if (entry.pinned) {
		return {
			...baseReport,
			status: "PINNED",
			reasons: ["pinned"],
		};
	}

	// Rule 2: Active workspaces (unless explicitly released).
	if (!entry.releasedAt) {
		if (entry.sessionId && options?.activeSessionIds?.has(entry.sessionId)) {
			return {
				...baseReport,
				status: "ACTIVE",
				reasons: ["used by an active session"],
			};
		}
		// Another pi process may own the workspace. This process's own pid says nothing: its sessions are in activeSessionIds.
		if (
			!entry.closedAt &&
			entry.pid &&
			entry.pid !== process.pid &&
			options?.checkPid !== false &&
			isPidAlive(entry.pid)
		) {
			return {
				...baseReport,
				status: "ACTIVE",
				reasons: [`owning process (pid ${entry.pid}) is still running`],
			};
		}
		const now = options?.now ?? Date.now();
		const refTime = Date.parse(entry.closedAt ?? entry.lastAccessedAt);
		if (entry.ttlMs > 0 && Number.isFinite(refTime) && now - refTime < entry.ttlMs) {
			return {
				...baseReport,
				status: "ACTIVE",
				reasons: ["within retention TTL"],
			};
		}
	}

	// Rule 3: Inspect filesystem & git state.
	if (!exists) {
		return {
			...baseReport,
			status: "SAFE",
			reasons: ["empty scratch directory"],
		};
	}

	let topEntries: fs.Dirent[] = [];
	try {
		topEntries = await readdir(entry.path, { withFileTypes: true });
	} catch {
		topEntries = [];
	}

	if (topEntries.length === 0) {
		return {
			...baseReport,
			status: "SAFE",
			reasons: ["empty scratch directory"],
		};
	}

	if (gitRoots.length === 0) {
		return {
			...baseReport,
			status: "REVIEW",
			reasons: ["contains non-git files"],
		};
	}

	const reviewReasons = new Set<string>();

	if (await hasFilesOutsideGitRoots(entry.path, gitRoots)) {
		reviewReasons.add("contains files outside git repositories");
	}

	for (const gitRoot of gitRoots) {
		const statusRes = await runGit(gitRoot.root, ["status", "--porcelain", "--ignored=matching"]);
		if (statusRes.code !== 0) {
			reviewReasons.add("uncommitted or untracked changes");
		} else {
			let hasChanges = false;
			let hasIgnored = false;
			for (const line of statusRes.stdout.split(/\r?\n/)) {
				if (line.trim().length === 0) continue;
				if (line.startsWith("!! ")) {
					hasIgnored = true;
				} else {
					hasChanges = true;
				}
			}
			if (hasChanges) {
				reviewReasons.add("uncommitted or untracked changes");
			}
			if (hasIgnored) {
				reviewReasons.add("gitignored files present");
			}
		}

		const stashRes = await runGit(gitRoot.root, ["stash", "list"]);
		if (stashRes.stdout.trim().length > 0) {
			reviewReasons.add("git stash entries present");
		}

		if (gitRoot.isWorktree) {
			const headCheck = await runGit(gitRoot.root, ["rev-parse", "--verify", "HEAD"]);
			if (headCheck.code === 0) {
				const branchRes = await runGit(gitRoot.root, ["symbolic-ref", "-q", "--short", "HEAD"]);
				const currentBranch = branchRes.code === 0 ? branchRes.stdout.trim() : "";
				const refsRes = await runGit(gitRoot.root, [
					"for-each-ref",
					"--format=%(refname)",
					"refs/heads",
					"refs/remotes",
					"refs/tags",
				]);
				const otherRefs = refsRes.stdout
					.split(/\r?\n/)
					.map((line) => line.trim())
					.filter((ref) => ref.length > 0 && ref !== (currentBranch ? `refs/heads/${currentBranch}` : ""));

				if (otherRefs.length === 0) {
					reviewReasons.add("unmerged or unpushed commits in worktree");
				} else {
					const unmergedRes = await runGit(gitRoot.root, ["rev-list", "HEAD", "--not", ...otherRefs]);
					if (unmergedRes.code !== 0 || unmergedRes.stdout.trim().length > 0) {
						reviewReasons.add("unmerged or unpushed commits in worktree");
					}
				}
			}
		} else {
			const remoteRes = await runGit(gitRoot.root, ["remote"]);
			const remotes = remoteRes.stdout.trim();
			if (!remotes) {
				const headRes = await runGit(gitRoot.root, ["rev-parse", "--verify", "HEAD"]);
				if (headRes.code === 0) {
					reviewReasons.add("local git repository with no remote");
				}
			} else {
				const headRes = await runGit(gitRoot.root, ["rev-parse", "--verify", "HEAD"]);
				if (headRes.code === 0) {
					const unpushedRes = await runGit(gitRoot.root, ["rev-list", "--all", "--not", "--remotes"]);
					if (unpushedRes.code !== 0 || unpushedRes.stdout.trim().length > 0) {
						reviewReasons.add("unpushed local commits");
					}
				}
			}
		}
	}

	if (reviewReasons.size > 0) {
		return {
			...baseReport,
			status: "REVIEW",
			reasons: [...reviewReasons],
		};
	}

	return {
		...baseReport,
		status: "SAFE",
		reasons: ["clean git scratch directory with all commits backed up"],
	};
}
