import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import {
	type CheckCompletedEvent,
	type CheckResult,
	type CheckSpec,
	collapseSpace,
	type DecisionRecordedEvent,
	type DeliveryCompletedEvent,
	type DeliveryStartedEvent,
	failedCheckIds,
	type GoalApprovedEvent,
	HERDER_VERSION,
	type IntegrateCompletedEvent,
	type IntegrateFailedEvent,
	isFinishedStatus,
	isPlainObject,
	isRunId,
	JOURNAL_SCHEMA_VERSION,
	type JournalEvent,
	type JournalEventType,
	type JournalInput,
	LOCK_STALE_MS,
	lockAgeSeconds,
	newRunId,
	type OutputStore,
	type RunFinishedEvent,
	type RunPaths,
	type RunStatus,
	runPaths,
	runsDir,
	type ScriptLaunchedEvent,
	type ScriptSettledEvent,
	type StepCompletedEvent,
	type StepFailedEvent,
	type StepStartedEvent,
	sha256Hex,
	shortSha12,
	type VerifyCompletedEvent,
} from "./config.ts";

// ---------------------------------------------------------------------------
// Atomic Durable File Operations

export const fileFs = {
	openSync: fs.openSync,
	writeSync: fs.writeSync,
	fsyncSync: fs.fsyncSync,
	closeSync: fs.closeSync,
	renameSync: fs.renameSync,
};

export const siblingPath = (path: string, suffix: string): string => `${path}.${process.pid}.${randomBytes(4).toString("hex")}.${suffix}`;

export function writeFileSynced(path: string, data: string | Uint8Array, flag = "w"): void {
	const fd = fileFs.openSync(path, flag, 0o644);
	try {
		const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
		for (let offset = 0; offset < bytes.length; ) {
			offset += fileFs.writeSync(fd, bytes, offset, bytes.length - offset);
		}
		fileFs.fsyncSync(fd);
	} finally {
		fileFs.closeSync(fd);
	}
}

export function syncDir(path: string): void {
	let fd: number;
	try {
		fd = fileFs.openSync(path, "r");
	} catch {
		return;
	}
	try {
		fileFs.fsyncSync(fd);
	} catch (error) {
		if (!["EINVAL", "EPERM", "EISDIR", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
	} finally {
		fileFs.closeSync(fd);
	}
}

export function writeAtomic(path: string, data: string | Uint8Array): void {
	const temp = siblingPath(path, "tmp");
	try {
		writeFileSynced(temp, data, "wx");
		fileFs.renameSync(temp, path);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
	syncDir(dirname(path));
}

export function writeSynced(path: string, data: string | Uint8Array, flag = "w"): void {
	writeFileSynced(path, data, flag);
	syncDir(dirname(path));
}

export async function writeAtomicAsync(path: string, data: string | Uint8Array, options?: { sync?: boolean }): Promise<void> {
	const temp = siblingPath(path, "tmp");
	let handle: fsp.FileHandle | undefined;
	try {
		handle = await fsp.open(temp, "wx", 0o644);
		await handle.writeFile(data);
		if (options?.sync) await handle.sync();
		await handle.close();
		handle = undefined;
		await fsp.rename(temp, path);
	} catch (error) {
		if (handle) {
			try {
				await handle.close();
			} catch {}
		}
		await fsp.rm(temp, { force: true }).catch(() => {});
		throw error;
	}
}

// ---------------------------------------------------------------------------
// Run Lock (`lock`)

export interface LockInfo {
	pid: number;
	host: string;
	startedAt: string;
	heartbeatAt: string;
	sessionId: string;
}

export interface RunLock {
	readonly info: LockInfo;
	heartbeat(): void;
	heartbeatAsync(): Promise<void>;
	release(): void;
}

type LockHookPoint = "takeover" | "create" | "replace" | "install" | "release";
export type LockHook = (point: LockHookPoint) => void;
export interface LockOptions {
	now?: () => Date;
	staleMs?: number;
	hook?: LockHook;
}

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const isExist = (error: unknown) => (error as NodeJS.ErrnoException).code === "EEXIST";
const serializeLock = (info: LockInfo) => `${JSON.stringify(info)}\n`;
const ownsLock = (current: LockInfo | null, info: LockInfo) =>
	current?.sessionId === info.sessionId && current.startedAt === info.startedAt && current.pid === info.pid && current.host === info.host;

function parseLock(text: string): LockInfo | null {
	try {
		const v = JSON.parse(text) as Partial<LockInfo> | null;
		if (
			v &&
			typeof v.pid === "number" &&
			typeof v.host === "string" &&
			typeof v.startedAt === "string" &&
			typeof v.heartbeatAt === "string" &&
			typeof v.sessionId === "string"
		) {
			return v as LockInfo;
		}
	} catch {}
	return null;
}

function readLockText(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

function readRawLock(path: string): { text: string; info: LockInfo | null; mtimeMs: number } | undefined {
	const text = readLockText(path);
	if (text === undefined) return undefined;
	try {
		return { text, info: parseLock(text), mtimeMs: statSync(path).mtimeMs };
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

export const readLock = (path: string): LockInfo | null => readRawLock(path)?.info ?? null;

export const isStale = (info: LockInfo, now: Date, staleMs = LOCK_STALE_MS): boolean =>
	!(now.getTime() - Date.parse(info.heartbeatAt) <= staleMs);

function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function createLockFile(path: string, info: LockInfo): boolean {
	try {
		writeFileSynced(path, serializeLock(info), "wx");
	} catch (error) {
		if (isExist(error)) return false;
		throw error;
	}
	syncDir(dirname(path));
	return true;
}

function restoreLock(aside: string, path: string): void {
	try {
		linkSync(aside, path);
	} catch (error) {
		if (!isExist(error)) throw error;
	}
	rmSync(aside, { force: true });
	syncDir(dirname(path));
}

function takeAsideLock(path: string, matches: (text: string | undefined) => boolean): string | null {
	const aside = siblingPath(path, "aside");
	try {
		renameSync(path, aside);
	} catch (error) {
		if (isMissing(error)) return null;
		throw error;
	}
	if (!matches(readLockText(aside))) {
		restoreLock(aside, path);
		return null;
	}
	return aside;
}

function removeLockIf(path: string, matches: (text: string | undefined) => boolean): boolean {
	const aside = takeAsideLock(path, matches);
	if (!aside) return false;
	rmSync(aside, { force: true });
	syncDir(dirname(path));
	return true;
}

function replaceLock(path: string, expected: string, next: LockInfo, hook?: LockHook): boolean {
	const temp = siblingPath(path, "tmp");
	let aside: string | null = null;
	writeFileSynced(temp, serializeLock(next), "wx");
	try {
		hook?.("replace");
		aside = takeAsideLock(path, (text) => text === expected);
		if (!aside) return false;
		hook?.("install");
		try {
			linkSync(temp, path);
		} catch (error) {
			if (isExist(error)) return false;
			restoreLock(aside, path);
			throw error;
		}
		return true;
	} finally {
		rmSync(temp, { force: true });
		if (aside) rmSync(aside, { force: true });
		syncDir(dirname(path));
	}
}

async function readLockTextAsync(path: string): Promise<string | undefined> {
	try {
		return await fsp.readFile(path, "utf8");
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

async function restoreLockAsync(aside: string, path: string): Promise<void> {
	try {
		await fsp.link(aside, path);
	} catch (error) {
		if (!isExist(error)) throw error;
	}
	await fsp.rm(aside, { force: true });
}

async function takeAsideLockAsync(path: string, matches: (text: string | undefined) => boolean): Promise<string | null> {
	const aside = siblingPath(path, "aside");
	try {
		await fsp.rename(path, aside);
	} catch (error) {
		if (isMissing(error)) return null;
		throw error;
	}
	if (!matches(await readLockTextAsync(aside))) {
		await restoreLockAsync(aside, path);
		return null;
	}
	return aside;
}

async function replaceLockAsync(path: string, expected: string, next: LockInfo, hook?: LockHook): Promise<boolean> {
	const temp = siblingPath(path, "tmp");
	let aside: string | null = null;
	let handle: fsp.FileHandle | undefined;
	try {
		handle = await fsp.open(temp, "wx", 0o644);
		await handle.writeFile(serializeLock(next));
		await handle.sync();
		await handle.close();
		handle = undefined;
	} catch (error) {
		if (handle) await handle.close().catch(() => {});
		await fsp.rm(temp, { force: true }).catch(() => {});
		throw error;
	}
	try {
		hook?.("replace");
		aside = await takeAsideLockAsync(path, (text) => text === expected);
		if (!aside) return false;
		hook?.("install");
		try {
			await fsp.link(temp, path);
		} catch (error) {
			if (isExist(error)) return false;
			await restoreLockAsync(aside, path);
			throw error;
		}
		return true;
	} finally {
		await fsp.rm(temp, { force: true }).catch(() => {});
		if (aside) await fsp.rm(aside, { force: true }).catch(() => {});
	}
}

function lockLostError(path: string): Error {
	const current = readLock(path);
	return new Error(`run lock lost${current ? ` to session ${current.sessionId} (pid ${current.pid} on ${current.host})` : ""}`);
}

async function lockLostErrorAsync(path: string): Promise<Error> {
	const text = await readLockTextAsync(path);
	const current = text !== undefined ? parseLock(text) : null;
	return new Error(`run lock lost${current ? ` to session ${current.sessionId} (pid ${current.pid} on ${current.host})` : ""}`);
}

function createLockHandle(path: string, initial: LockInfo, now: () => Date, hook?: LockHook): RunLock {
	let info = initial;
	return {
		get info() {
			return info;
		},
		heartbeat() {
			const text = readLockText(path);
			if (text === undefined || !ownsLock(parseLock(text), info)) throw lockLostError(path);
			const next = { ...info, heartbeatAt: now().toISOString() };
			if (!replaceLock(path, text, next, hook)) throw lockLostError(path);
			info = next;
		},
		async heartbeatAsync() {
			const text = await readLockTextAsync(path);
			if (text === undefined || !ownsLock(parseLock(text), info)) throw await lockLostErrorAsync(path);
			const next = { ...info, heartbeatAt: now().toISOString() };
			if (!(await replaceLockAsync(path, text, next, hook))) throw await lockLostErrorAsync(path);
			info = next;
		},
		release() {
			if (!ownsLock(readLock(path), info)) return;
			hook?.("release");
			removeLockIf(path, (text) => text !== undefined && ownsLock(parseLock(text), info));
		},
	};
}

export function acquireLock(path: string, sessionId: string, options: LockOptions = {}): RunLock {
	const now = options.now ?? (() => new Date());
	const staleMs = options.staleMs ?? LOCK_STALE_MS;
	const hook = options.hook;
	const host = hostname();
	const make = (startedAt?: string): LockInfo => {
		const at = now().toISOString();
		return { pid: process.pid, host, startedAt: startedAt ?? at, heartbeatAt: at, sessionId };
	};
	mkdirSync(dirname(path), { recursive: true });
	for (let attempt = 0; attempt < 5; attempt++) {
		const info = make();
		if (createLockFile(path, info)) return createLockHandle(path, info, now, hook);
		const current = readRawLock(path);
		if (!current) continue;
		const holder = current.info;
		if (holder?.sessionId === sessionId && holder.pid === process.pid && holder.host === host) {
			const refreshed = make(holder.startedAt);
			if (replaceLock(path, current.text, refreshed, hook)) return createLockHandle(path, refreshed, now, hook);
			continue;
		}
		if (
			holder
				? !isStale(holder, now(), staleMs) && !(holder.host === host && !pidAlive(holder.pid))
				: now().getTime() - current.mtimeMs <= staleMs
		) {
			const age = holder ? lockAgeSeconds(holder.heartbeatAt, now()) : 0;
			throw new Error(
				holder
					? `run is locked by session ${holder.sessionId} (pid ${holder.pid} on ${holder.host}, heartbeat ${age}s ago)`
					: `run lock ${path} is being written by another session`,
			);
		}
		hook?.("takeover");
		if (!removeLockIf(path, (text) => text === current.text)) continue;
		hook?.("create");
		if (createLockFile(path, info)) return createLockHandle(path, info, now, hook);
	}
	throw new Error(`could not acquire run lock ${path}`);
}

// ---------------------------------------------------------------------------
// Append-Only Journal (`journal.jsonl`)

const EVENT_TYPES: ReadonlySet<string> = new Set<JournalEventType>([
	"run.started",
	"goal.approved",
	"plan.updated",
	"script.launched",
	"script.settled",
	"step.started",
	"step.completed",
	"step.failed",
	"check.completed",
	"integrate.completed",
	"integrate.failed",
	"verify.completed",
	"decision.recorded",
	"delivery.started",
	"delivery.completed",
	"run.finished",
]);

export function makeEvent<I extends JournalInput>(input: I, now = new Date()): Extract<JournalEvent, { t: I["t"] }> {
	const { t, ...fields } = input;
	return { v: JOURNAL_SCHEMA_VERSION, t, at: now.toISOString(), ...fields } as unknown as Extract<JournalEvent, { t: I["t"] }>;
}

export function isKnownEvent(value: unknown): value is JournalEvent {
	return (
		isPlainObject(value) &&
		value.v === JOURNAL_SCHEMA_VERSION &&
		typeof value.t === "string" &&
		EVENT_TYPES.has(value.t) &&
		typeof value.at === "string"
	);
}

export const journalFs = {
	existsSync: fs.existsSync,
	readFileSync: fs.readFileSync,
	openSync: fs.openSync,
	writeSync: fs.writeSync,
	fsyncSync: fs.fsyncSync,
	ftruncateSync: fs.ftruncateSync,
	closeSync: fs.closeSync,
};

function parseJournalBytes(path: string, data: Buffer): { events: JournalEvent[]; durableBytes: number } {
	const lines: Array<{ start: number; end: number }> = [];
	for (let start = 0, end: number; (end = data.indexOf(10, start)) !== -1; start = end + 1) {
		lines.push({ start, end });
	}
	const events: JournalEvent[] = [];
	let durableBytes = lines.length ? lines[lines.length - 1]!.end + 1 : 0;
	for (const [index, line] of lines.entries()) {
		const text = data.subarray(line.start, line.end).toString("utf8");
		if (!text.trim()) continue;
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			if (index === lines.length - 1) {
				durableBytes = line.start;
				break;
			}
			throw new Error(`journal ${path} is corrupt at line ${index + 1}: invalid JSON`);
		}
		const version = (value as { v?: unknown } | null)?.v;
		if (typeof version === "number" && version > JOURNAL_SCHEMA_VERSION) {
			throw new Error(
				`journal ${path} line ${index + 1} was written by a newer Herder version (schema ${version}; this version supports ${JOURNAL_SCHEMA_VERSION})`,
			);
		}
		if (isKnownEvent(value)) events.push(value);
	}
	return { events, durableBytes };
}

function readJournalBytes(path: string): Buffer | null {
	try {
		return journalFs.readFileSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export function readJournal(path: string): JournalEvent[] {
	const data = readJournalBytes(path);
	return data ? parseJournalBytes(path, data).events : [];
}

export interface JournalStatSignature {
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	ino: number;
}

function statSignatureOf(st: fs.Stats): JournalStatSignature {
	return { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
}

function readJournalStat(path: string): JournalStatSignature | undefined {
	try {
		return statSignatureOf(statSync(path));
	} catch {
		return undefined;
	}
}

function sameJournalStat(a: JournalStatSignature | undefined, b: JournalStatSignature | undefined): boolean {
	return a !== undefined && b !== undefined && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino;
}

export const runStatusMarkerPath = (runDir: string): string => join(runDir, "status.json");

interface TerminalStatusMarker {
	v: 1;
	status: RunStatus;
	journalSize: number;
	at: string;
}

function writeTerminalMarker(runDir: string, status: RunStatus, journalSize: number, at: string): void {
	const payload: TerminalStatusMarker = { v: 1, status, journalSize, at };
	try {
		writeAtomic(runStatusMarkerPath(runDir), `${JSON.stringify(payload)}\n`);
	} catch {
		// Marker is a read optimization; journal.jsonl remains the durable source of truth.
	}
}

function readTerminalMarker(runDir: string): TerminalStatusMarker | undefined {
	try {
		const parsed = JSON.parse(readFileSync(runStatusMarkerPath(runDir), "utf8")) as Partial<TerminalStatusMarker> | null;
		if (
			parsed &&
			parsed.v === 1 &&
			typeof parsed.status === "string" &&
			isFinishedStatus(parsed.status) &&
			typeof parsed.journalSize === "number" &&
			Number.isFinite(parsed.journalSize) &&
			parsed.journalSize >= 0 &&
			typeof parsed.at === "string"
		) {
			return parsed as TerminalStatusMarker;
		}
	} catch {
		// Missing or unreadable marker falls back to folding journal.jsonl.
	}
	return undefined;
}

export class Journal {
	readonly path: string;
	#repaired = false;
	#lastStat: JournalStatSignature | undefined;
	readonly #listeners = new Set<(event: JournalEvent) => void>();

	constructor(path: string) {
		this.path = path;
	}

	get lastStat(): JournalStatSignature | undefined {
		return this.#lastStat;
	}

	onAppend(listener: (event: JournalEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	append<I extends JournalInput>(input: I): Extract<JournalEvent, { t: I["t"] }> {
		const event = makeEvent(input);
		const line = Buffer.from(`${JSON.stringify(event)}\n`, "utf8");
		if (!this.#repaired) this.#repairTail();
		const created = !journalFs.existsSync(this.path);
		const fd = journalFs.openSync(this.path, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o644);
		let appendedStat: JournalStatSignature | undefined;
		try {
			for (let offset = 0; offset < line.length; ) {
				offset += journalFs.writeSync(fd, line, offset, line.length - offset);
			}
			journalFs.fsyncSync(fd);
			try {
				appendedStat = statSignatureOf(fs.fstatSync(fd));
			} catch {}
		} catch (error) {
			this.#repaired = false;
			this.#lastStat = undefined;
			throw error;
		} finally {
			journalFs.closeSync(fd);
		}
		if (created) syncDir(dirname(this.path));
		this.#lastStat = appendedStat ?? readJournalStat(this.path);
		const typedEvent = event as JournalEvent;
		if (typedEvent.t === "run.finished" || typedEvent.t === "delivery.completed") {
			const markerStatus: RunStatus = typedEvent.t === "run.finished" ? typedEvent.status : "delivered";
			const size = this.#lastStat?.size;
			if (size !== undefined) {
				writeTerminalMarker(dirname(this.path), markerStatus, size, typedEvent.at);
			}
		}
		for (const listener of [...this.#listeners]) {
			try {
				listener(event);
			} catch {}
		}
		return event;
	}

	read(): JournalEvent[] {
		return readJournal(this.path);
	}

	#repairTail(): void {
		const data = readJournalBytes(this.path);
		if (data) {
			const { durableBytes } = parseJournalBytes(this.path, data);
			if (durableBytes < data.length) {
				const fd = journalFs.openSync(this.path, "r+");
				try {
					journalFs.ftruncateSync(fd, durableBytes);
					journalFs.fsyncSync(fd);
				} finally {
					journalFs.closeSync(fd);
				}
			}
		}
		this.#repaired = true;
	}
}

// ---------------------------------------------------------------------------
// Journal Folding (`RunState`)

export type RunOverallStatus = "drafting" | "approved" | "delivered" | "abandoned" | "failed";
export type FoldStepStatus = "running" | "ok" | "no_changes" | "gate_failed" | "failed" | "stopped";
export type TaskState = "pending" | "running" | "ready" | "failed" | "integrated";

export interface LaunchRecord {
	launch: number;
	launched: ScriptLaunchedEvent;
	settled?: ScriptSettledEvent;
}

export interface StepRecord {
	key: string;
	status: FoldStepStatus;
	started?: StepStartedEvent;
	completed?: StepCompletedEvent;
	failed?: StepFailedEvent;
	task?: string;
	sessionId?: string;
	sessionFile?: string;
}

export interface GateFailedCommit {
	commit: string;
	key: string;
	id?: string;
	failedChecks: string[];
}

export interface TaskRecord {
	id: string;
	status: TaskState;
	lastStep?: string;
	integratedCommit?: string;
	steps: string[];
}

export type HistoryEvent =
	| ScriptSettledEvent
	| StepCompletedEvent
	| StepFailedEvent
	| CheckCompletedEvent
	| IntegrateCompletedEvent
	| IntegrateFailedEvent
	| VerifyCompletedEvent
	| DecisionRecordedEvent
	| DeliveryCompletedEvent
	| RunFinishedEvent;

export interface RunState {
	runId?: string;
	title?: string;
	base?: string;
	repo?: string;
	runtime?: string;
	sessionId?: string;
	status: RunOverallStatus;
	goal?: { sha256: string; checks: CheckSpec[]; event: GoalApprovedEvent };
	planSha256?: string;
	launches: Map<number, LaunchRecord>;
	steps: Map<string, StepRecord>;
	completions: Map<string, StepCompletedEvent>;
	gateFailedCommits: Map<string, GateFailedCommit>;
	liveAgentStarts: number;
	integrations: IntegrateCompletedEvent[];
	integrationFailures: IntegrateFailedEvent[];
	integrationHead?: string;
	checks: CheckCompletedEvent[];
	verification?: VerifyCompletedEvent;
	decisions: DecisionRecordedEvent[];
	deliveryStarted?: DeliveryStartedEvent;
	delivery?: DeliveryCompletedEvent;
	finished?: RunFinishedEvent;
	tasks: Map<string, TaskRecord>;
	history: HistoryEvent[];
}

const completionId = (key: string, fingerprint: string) => JSON.stringify([key, fingerprint]);

function sessionOf(
	...events: Array<StepStartedEvent | StepCompletedEvent | StepFailedEvent | undefined>
): Pick<StepRecord, "sessionId" | "sessionFile"> {
	const event = events.find((e) => e?.sessionId !== undefined);
	return !event
		? {}
		: event.sessionFile !== undefined
			? { sessionId: event.sessionId, sessionFile: event.sessionFile }
			: { sessionId: event.sessionId };
}

export const findCompletion = (state: RunState, key: string, fingerprint: string): StepCompletedEvent | undefined =>
	state.completions.get(completionId(key, fingerprint));

export const findGateFailedCommit = (state: RunState, commit: string): GateFailedCommit | undefined => state.gateFailedCommits.get(commit);

export const findIntegration = (state: RunState, key: string): IntegrateCompletedEvent | undefined =>
	state.integrations.findLast((event) => event.key === key);

interface FoldAccumulator {
	readonly state: RunState;
	apply(event: JournalEvent): void;
}

function createFoldAccumulator(): FoldAccumulator {
	const state: RunState = {
		status: "drafting",
		launches: new Map(),
		steps: new Map(),
		completions: new Map(),
		gateFailedCommits: new Map(),
		liveAgentStarts: 0,
		integrations: [],
		integrationFailures: [],
		checks: [],
		decisions: [],
		tasks: new Map(),
		history: [],
	};
	const outcomes = new Map<string, boolean>();
	const task = (id: string): TaskRecord => {
		let record = state.tasks.get(id);
		if (!record) {
			record = { id, status: "pending", steps: [] };
			state.tasks.set(id, record);
		}
		return record;
	};
	const refreshTaskStatus = (id: string | undefined) => {
		if (id === undefined) return;
		const record = state.tasks.get(id);
		if (!record) return;
		const outcome = outcomes.get(record.id);
		record.status =
			record.integratedCommit !== undefined
				? "integrated"
				: record.steps.some((key) => state.steps.get(key)?.status === "running")
					? "running"
					: outcome === undefined
						? "pending"
						: outcome
							? "ready"
							: "failed";
	};
	const refreshOverallStatus = () => {
		state.integrationHead ??= state.base;
		state.status = state.finished?.status ?? (state.delivery ? "delivered" : state.goal ? "approved" : "drafting");
	};
	const matchStarted = (key: string, fingerprint: string) => {
		const previous = state.steps.get(key);
		return { previous, started: previous?.started?.fingerprint === fingerprint ? previous.started : undefined };
	};

	return {
		state,
		apply(event: JournalEvent): void {
			switch (event.t) {
				case "run.started":
					if (state.runId === undefined) {
						Object.assign(state, {
							runId: event.runId,
							title: event.title,
							base: event.base,
							repo: event.repo,
							runtime: event.runtime,
						});
						if (event.sessionId !== undefined) state.sessionId = event.sessionId;
					}
					refreshOverallStatus();
					break;
				case "goal.approved":
					state.goal = { sha256: event.sha256, checks: event.checks, event };
					refreshOverallStatus();
					break;
				case "plan.updated":
					state.planSha256 = event.sha256;
					break;
				case "script.launched":
					state.launches.set(event.launch, { launch: event.launch, launched: event });
					break;
				case "script.settled": {
					const record = state.launches.get(event.launch);
					if (record) record.settled = event;
					state.history.push(event);
					break;
				}
				case "step.started": {
					if (event.attempt === 1) state.liveAgentStarts++;
					const previous = state.steps.get(event.key);
					const taskId = event.task ?? previous?.task;
					state.steps.set(event.key, {
						key: event.key,
						status: "running",
						started: event,
						task: taskId,
						...sessionOf(event),
					});
					if (event.task !== undefined) {
						const record = task(event.task);
						record.lastStep = event.key;
						if (!record.steps.includes(event.key)) record.steps.push(event.key);
					}
					refreshTaskStatus(taskId);
					break;
				}
				case "step.completed": {
					const { previous, started } = matchStarted(event.key, event.fingerprint);
					const taskId = previous?.task;
					state.steps.set(event.key, {
						key: event.key,
						status: event.status,
						started,
						completed: event,
						task: taskId,
						...sessionOf(event, started),
					});
					state.completions.set(completionId(event.key, event.fingerprint), event);
					if (event.status === "gate_failed" && event.commit !== undefined) {
						const existing = state.gateFailedCommits.get(event.commit);
						const failedChecks = [...new Set([...(existing?.failedChecks ?? []), ...failedCheckIds(event.checks)])];
						const id = started?.id ?? existing?.id;
						state.gateFailedCommits.set(event.commit, {
							commit: event.commit,
							key: event.key,
							...(id !== undefined ? { id } : {}),
							failedChecks,
						});
					}
					if (taskId !== undefined) {
						outcomes.set(taskId, event.status !== "gate_failed");
						refreshTaskStatus(taskId);
					}
					state.history.push(event);
					break;
				}
				case "step.failed": {
					const { previous, started } = matchStarted(event.key, event.fingerprint);
					const taskId = previous?.task;
					state.steps.set(event.key, {
						key: event.key,
						status: event.errorClass === "stopped" ? "stopped" : "failed",
						started,
						failed: event,
						task: taskId,
						...sessionOf(event, started),
					});
					if (taskId !== undefined) {
						if (event.final || event.errorClass === "stopped") outcomes.set(taskId, false);
						refreshTaskStatus(taskId);
					}
					state.history.push(event);
					break;
				}
				case "check.completed":
					state.checks.push(event);
					state.history.push(event);
					break;
				case "integrate.completed":
					state.integrations.push(event);
					state.integrationHead = event.head;
					if (event.task !== undefined) {
						task(event.task).integratedCommit = event.head;
						outcomes.set(event.task, true);
						refreshTaskStatus(event.task);
					}
					state.history.push(event);
					break;
				case "integrate.failed":
					state.integrationFailures.push(event);
					if (event.task !== undefined) {
						task(event.task);
						outcomes.set(event.task, false);
						refreshTaskStatus(event.task);
					}
					state.history.push(event);
					break;
				case "verify.completed":
					state.verification = event;
					state.history.push(event);
					break;
				case "decision.recorded":
					state.decisions.push(event);
					state.history.push(event);
					break;
				case "delivery.started":
					state.deliveryStarted = event;
					break;
				case "delivery.completed":
					state.delivery = event;
					state.history.push(event);
					refreshOverallStatus();
					break;
				case "run.finished":
					state.finished = event;
					state.history.push(event);
					refreshOverallStatus();
					break;
			}
		},
	};
}

export function fold(events: readonly JournalEvent[]): RunState {
	const acc = createFoldAccumulator();
	for (const event of events) acc.apply(event);
	return acc.state;
}

// ---------------------------------------------------------------------------
// Progress Renderer (`progress.md`)

const tableCell = (text: string) => collapseSpace(text).replace(/\|/g, "\\|") || "—";

const checksSummary = (checks: readonly CheckResult[] | undefined) => {
	if (!checks?.length) return "";
	const failed = failedCheckIds(checks);
	return failed.length ? `; checks failed: ${failed.join(", ")}` : `; ${checks.length} check(s) passed`;
};

const sessionSummary = (sessionId: string | undefined) => (sessionId ? `; session ${sessionId}` : "");

function describeHistory(e: HistoryEvent): string {
	switch (e.t) {
		case "script.settled":
			return `launch ${e.launch} ${e.status} (reused ${e.reused}, changed ${e.changed}, new ${e.new})${e.error ? `: ${collapseSpace(e.error)}` : ""}`;
		case "step.completed":
			return `step \`${e.key}\` ${e.status}${e.commit ? ` at ${shortSha12(e.commit)}` : ""}${checksSummary(e.checks)}${e.warning ? `; warning: ${collapseSpace(e.warning)}` : ""}${sessionSummary(e.sessionId)}`;
		case "step.failed":
			return `step \`${e.key}\` attempt ${e.attempt} ${e.final ? "failed" : "failed (will retry)"}: ${e.errorClass}: ${collapseSpace(e.message)}${sessionSummary(e.sessionId)}`;
		case "check.completed":
			return `check \`${e.checkId}\` ${e.exitCode === 0 && !e.timedOut ? "passed" : e.timedOut ? "timed out" : `failed (exit ${e.exitCode})`} at ${shortSha12(e.commit)}${e.purpose ? ` (${e.purpose})` : ""}`;
		case "integrate.completed":
			return `integrated ${shortSha12(e.source)}${e.task ? ` for ${e.task}` : ""} → ${shortSha12(e.head)}: ${collapseSpace(e.message)}`;
		case "integrate.failed":
			return `integration of ${shortSha12(e.source)}${e.task ? ` for ${e.task}` : ""} failed: ${e.reason}${e.conflicts?.length ? ` (${e.conflicts.join(", ")})` : ""}${checksSummary(e.checks)}`;
		case "verify.completed":
			return `verification ${e.verdict} at ${shortSha12(e.head)}${e.verifierRan ? " (verifier ran)" : ""}`;
		case "decision.recorded":
			return `decision: ${collapseSpace(e.question)} → ${collapseSpace(e.answer)}`;
		case "delivery.completed":
			return `delivered (${e.mode}) to ${e.target} at ${shortSha12(e.tip)}, ${e.commits.length} commit(s)`;
		case "run.finished":
			return `run ${e.status}: ${collapseSpace(e.reason)}`;
	}
}

export function renderProgress(state: RunState, tasks?: ReadonlyArray<{ id: string; text: string }>): string {
	const v = state.verification;
	const lines = [
		`# Herder run ${state.runId ?? "—"}${state.title ? `: ${collapseSpace(state.title)}` : ""}`,
		"",
		`- Status: ${state.status}`,
		`- Verdict: ${v ? `${v.verdict} at ${shortSha12(v.head)}` : "not verified"}`,
		`- Base: ${shortSha12(state.base)}`,
		`- Integration head: ${shortSha12(state.integrationHead)}`,
		`- Launches: ${state.launches.size}`,
		"",
		"## Tasks",
		"",
	];
	const rows: Array<{ id: string; text?: string; record?: TaskRecord }> = (tasks ?? []).map((t) => ({
		id: t.id,
		text: t.text,
		record: state.tasks.get(t.id),
	}));
	for (const record of state.tasks.values()) {
		if (!rows.some((r) => r.id === record.id)) rows.push({ id: record.id, record });
	}
	if (rows.length) {
		lines.push("| Task | Status | Last step | Integrated commit |", "| --- | --- | --- | --- |");
		for (const { id, text, record } of rows) {
			lines.push(
				`| ${tableCell(text ? `${id} ${text}` : id)} | ${record?.status ?? "pending"} | ${tableCell(record?.lastStep ?? "")} | ${shortSha12(record?.integratedCommit)} |`,
			);
		}
	} else {
		lines.push("No tasks yet.");
	}
	lines.push("", "## History", "");
	if (state.history.length) {
		state.history.forEach((event, i) => lines.push(`${i + 1}. ${event.at} ${describeHistory(event)}`));
	} else {
		lines.push("Nothing has settled yet.");
	}
	return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Content-Addressed Outputs & Run Store

const OUTPUT_REF_RE = /^outputs\/([0-9a-f]{64})\.txt$/;

export function createOutputStore(dir: string): OutputStore {
	return {
		put(content) {
			const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
			const sha = sha256Hex(bytes);
			const path = join(dir, `${sha}.txt`);
			if (!existsSync(path)) {
				mkdirSync(dir, { recursive: true });
				writeAtomic(path, bytes);
			}
			return `outputs/${sha}.txt`;
		},
		read(ref) {
			const match = OUTPUT_REF_RE.exec(ref);
			if (!match) throw new Error(`invalid output ref: ${JSON.stringify(ref)}`);
			return readFileSync(join(dir, `${match[1]}.txt`), "utf8");
		},
	};
}

interface ProgressPlanTask {
	id: string;
	text: string;
}

export interface RunStore {
	readonly runId: string;
	readonly paths: RunPaths;
	readonly journal: Journal;
	readonly outputs: OutputStore;
	state(): RunState;
	renderProgress(tasks?: readonly ProgressPlanTask[], prefolded?: RunState): void;
	renderProgressAsync(tasks?: readonly ProgressPlanTask[], prefolded?: RunState): Promise<void>;
	writeLaunchSpec(spec: unknown): { launch: number; path: string };
}

function createStore(runId: string, paths: RunPaths): RunStore {
	const journal = new Journal(paths.journal);
	let cachedAcc: FoldAccumulator | undefined;
	let cachedStat: JournalStatSignature | undefined;
	let progressWriteInFlight: Promise<void> | undefined;
	let pendingProgressMarkdown: string | undefined;

	journal.onAppend((event) => {
		if (!cachedAcc) return;
		cachedAcc.apply(event);
		cachedStat = journal.lastStat ?? readJournalStat(paths.journal);
	});

	const getState = (): RunState => {
		const currentStat = readJournalStat(paths.journal);
		if (!currentStat) {
			cachedAcc = undefined;
			cachedStat = undefined;
			return createFoldAccumulator().state;
		}
		if (cachedAcc && sameJournalStat(cachedStat, currentStat)) {
			return cachedAcc.state;
		}
		const acc = createFoldAccumulator();
		for (const event of journal.read()) acc.apply(event);
		cachedAcc = acc;
		cachedStat = readJournalStat(paths.journal) ?? currentStat;
		return acc.state;
	};

	const drainProgressWrites = async (): Promise<void> => {
		try {
			while (pendingProgressMarkdown !== undefined) {
				const markdown = pendingProgressMarkdown;
				pendingProgressMarkdown = undefined;
				await writeAtomicAsync(paths.progress, markdown);
			}
		} finally {
			progressWriteInFlight = undefined;
		}
	};

	const allocateLaunchFile = (content: string): { launch: number; path: string } => {
		mkdirSync(paths.scripts, { recursive: true });
		let launch = 1;
		for (const name of readdirSync(paths.scripts)) {
			const m = /^(\d+)\.json$/.exec(name);
			if (m) launch = Math.max(launch, Number(m[1]) + 1);
		}
		for (const n of getState().launches.keys()) launch = Math.max(launch, n + 1);
		for (; ; launch++) {
			const path = join(paths.scripts, `${launch}.json`);
			try {
				writeSynced(path, content, "wx");
				return { launch, path };
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
	};

	const self: RunStore = {
		runId,
		paths,
		journal,
		outputs: createOutputStore(paths.outputs),
		state: getState,
		renderProgress(tasks, prefolded) {
			writeAtomic(paths.progress, renderProgress(prefolded ?? getState(), tasks));
		},
		renderProgressAsync(tasks, prefolded) {
			pendingProgressMarkdown = renderProgress(prefolded ?? getState(), tasks);
			if (!progressWriteInFlight) {
				progressWriteInFlight = drainProgressWrites();
			}
			return progressWriteInFlight;
		},
		writeLaunchSpec(spec) {
			return allocateLaunchFile(`${JSON.stringify(spec, null, 2)}\n`);
		},
	};
	return self;
}

export const storeFs = { mkdirSync, newRunId };

export function createRun(
	commonDir: string,
	init: { title: string; base: string; repo: string; goal?: string; runId?: string; sessionId?: string },
): RunStore {
	const parent = runsDir(commonDir);
	storeFs.mkdirSync(parent, { recursive: true });
	let runId!: string;
	let paths!: RunPaths;
	for (let attempt = 1; ; attempt++) {
		runId = init.runId ?? storeFs.newRunId();
		paths = runPaths(commonDir, runId);
		try {
			storeFs.mkdirSync(paths.dir);
			break;
		} catch (error) {
			if (init.runId !== undefined || (error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 64) throw error;
		}
	}
	storeFs.mkdirSync(paths.scripts);
	storeFs.mkdirSync(paths.outputs);
	syncDir(parent);
	writeSynced(paths.goal, init.goal ?? "", "wx");
	writeSynced(paths.plan, "", "wx");
	writeSynced(paths.notes, "", "wx");
	const run = createStore(runId, paths);
	run.journal.append({
		t: "run.started",
		runId,
		title: init.title,
		base: init.base,
		runtime: HERDER_VERSION,
		repo: init.repo,
		...(init.sessionId !== undefined ? { sessionId: init.sessionId } : {}),
	});
	run.renderProgress();
	return run;
}

export function openRun(commonDir: string, runId: string): RunStore {
	if (!isRunId(runId)) throw new Error(`nothing to resume: invalid run id ${JSON.stringify(runId)}`);
	const paths = runPaths(commonDir, runId);
	if (!existsSync(paths.dir)) throw new Error(`nothing to resume: run ${runId} does not exist`);
	if (!existsSync(paths.journal)) throw new Error(`nothing to resume: run ${runId} has no journal`);
	return createStore(runId, paths);
}

export function listRuns(commonDir: string): string[] {
	const dir = runsDir(commonDir);
	return existsSync(dir) ? readdirSync(dir).filter(isRunId).sort() : [];
}

function unfinishedState(commonDir: string, runId: string, onError?: (runId: string, error: Error) => void): RunState | undefined {
	const paths = runPaths(commonDir, runId);
	const journalStat = readJournalStat(paths.journal);
	if (!journalStat) return undefined;
	const marker = readTerminalMarker(paths.dir);
	if (marker && marker.journalSize === journalStat.size) {
		return undefined;
	}
	let state: RunState;
	try {
		state = fold(new Journal(paths.journal).read());
	} catch (error) {
		onError?.(runId, error instanceof Error ? error : new Error(String(error)));
		return undefined;
	}
	if (state.runId !== undefined && isFinishedStatus(state.status)) {
		writeTerminalMarker(
			paths.dir,
			state.status as RunStatus,
			journalStat.size,
			state.finished?.at ?? state.delivery?.at ?? new Date().toISOString(),
		);
		return undefined;
	}
	return state.runId !== undefined ? state : undefined;
}

export function activeRun(commonDir: string, onError?: (runId: string, error: Error) => void): string | null {
	for (const runId of listRuns(commonDir).reverse()) {
		if (unfinishedState(commonDir, runId, onError)) return runId;
	}
	return null;
}

export function unfinishedRuns(
	commonDir: string,
	onError?: (runId: string, error: Error) => void,
): Array<{ runId: string; state: RunState }> {
	const runs: Array<{ runId: string; state: RunState }> = [];
	for (const runId of listRuns(commonDir)) {
		const state = unfinishedState(commonDir, runId, onError);
		if (state) runs.push({ runId, state });
	}
	return runs;
}
