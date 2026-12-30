/**
 * Complete Node GC engine (RFC-017 Phase 1 + Phase 2):
 * - Strictly read-only `scan()` across all 8 managed Node resource kinds (`worktree` under
 *   `<commonDir>/pika/worktrees/{cloud,user}/*`, `agent_scratch`, `agent_tmp`, `upload`,
 *   `tectonic_cache`, `lsp_cache`, `runtime_release`, `orphan_log`) with zero SQLite writes,
 *   zero worker hydration, zero LSP teardown, and zero Git index writes.
 * - Safe, idempotent `run()` over opaque peer-scoped 128-bit `candidateId`s (5-min TTL,
 *   max 1,024 entries/peer), serialized through `Checkouts.#edit -> withRepoLock(realCommonDir)
 *   -> DirectoryRemovalLease("remove", realPath)` and fresh hardened Git cleanliness checks.
 * - Safe boot sweep + hourly Class A auto-sweep (`gc.autoSweepEphemeral` default `true`,
 *   `gc.autoCleanStaleWorktrees` default `false`; `dirty_stale` is NEVER auto-deleted and
 *   Git branches are NEVER deleted by GC).
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import { lstat, readdir, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NO_HOOKS, withoutNamedHooks } from "@pika/agent-modules/shared/quiet-git";
import {
	GC_LIMITS,
	producerJsonBudgetForFrame,
	timing,
	utf8Length,
	type Checkout,
	type GcCandidate,
	type GcCandidateGit,
	type GcCandidateOwner,
	type GcKind,
	type GcReason,
	type GcState,
	type GcSummary,
	type NodeGcRunItemResult,
	type NodeGcRunResult,
	type NodeGcScanResult,
} from "@pika/protocol/protocol";
import { dirIdentityOfPath, type NodeAllocationRow } from "./allocations.ts";
import type { AutoUpgradeManager } from "./auto-upgrade.ts";
import {
	configuredFilterArgs,
	execGit,
	gitEnv,
	inside,
	parseWorktrees,
	type Checkouts,
} from "./checkouts.ts";
import {
	pruneAckedSourceTransitions,
	pruneExpiredSettledOps,
	readPendingUpgradeMarker,
	selfReleaseDirForEntry,
} from "./cloud-agent.ts";
import type { DirectoryRemovalLease } from "./directory-lease.ts";
import { NodeError } from "./errors.ts";
import type { Files } from "./files.ts";
import type { LatexService } from "./latex/service.ts";
import type { LspInstaller } from "./lsp-installer.ts";
import type { LspManager } from "./lsp.ts";
import { withExistingNodeDb } from "./node-db.ts";
import type { Paths } from "./paths.ts";
import { effectiveGcConfig, type Config } from "./store.ts";
import { readPendingUpgrade } from "./upgrade.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_WORKTREE_GRACE_MS = 7 * DAY_MS;
export const DEFAULT_SCRATCH_GRACE_MS = 7 * DAY_MS;
export const DEFAULT_TMP_GRACE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_UPLOAD_GRACE_MS = 30 * DAY_MS;
export const DEFAULT_ACKED_TRANSITION_GRACE_MS = 7 * DAY_MS;
export const DEFAULT_CANDIDATE_TTL_MS = 5 * 60 * 1000;
export const MAX_CANDIDATES_PER_PEER = 1_024;
export const MAX_CURSORS_PER_PEER = 16;
export const DEFAULT_SCAN_MAX_WALK_ENTRIES = 50_000;
const MAX_WALK_ENTRIES_PER_ITEM = 10_000;
export const DEFAULT_SCAN_MAX_WALK_MS = 5_000;
export const DEFAULT_HOURLY_SWEEP_MS = 60 * 60 * 1000;
const ORPHAN_LOG_RECENT_GRACE_MS = 60_000;
const STAGE_DIR_GRACE_MS = 60 * 60 * 1000;

const DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;
const RELEASE_BUILD_RE = /^b(\d+)-/;
const TERMINAL_LOG_RE = /^([A-Za-z0-9_-]+)\.log(?:\.1)?$/;

export interface GcPeer {
	readonly clientFingerprint?: string;
}

export interface NodeGcOptions {
	paths: Paths;
	config: () => Config;
	checkouts: Checkouts;
	directoryLease: DirectoryRemovalLease;
	files: Files;
	lsp?: LspManager;
	lspInstaller?: LspInstaller;
	latex?: LatexService;
	autoUpgrade?: AutoUpgradeManager;
	isUpgradeInFlight: () => boolean;
	getActiveTerminalIds: () => ReadonlySet<string>;
	getLiveTerminalCwds: () => readonly string[];
	worktreeUsage: (tree: string) => { live: number; hydrating: number };
	cloudEntryPath?: string;
	log: (line: string) => void;
	now?: () => number;
	worktreeGraceMs?: number;
	scratchGraceMs?: number;
	tmpGraceMs?: number;
	uploadGraceMs?: number;
	ackedTransitionGraceMs?: number;
	candidateTtlMs?: number;
	scanMaxWalkEntries?: number;
	scanMaxWalkMs?: number;
	sweepIntervalMs?: number;
	disableAutoSweep?: boolean;
}

interface StoredCandidate {
	candidateId: string;
	kind: GcKind;
	purpose?: "cloud" | "user";
	realPath: string;
	displayPath: string;
	allocationId?: string;
	uniqueClaimId?: string;
	checkoutId?: string;
	commonDir?: string;
	mainPath?: string;
	serverId?: string;
	expectedState: GcState;
	bytes: number | null;
	expiresAtMs: number;
}

interface ScannedEntry {
	publicItem: Omit<GcCandidate, "candidateId">;
	stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs">;
}

interface StoredPage {
	asOfMs: number;
	expiresAtMs: number;
	summary: GcSummary;
	entries: ScannedEntry[];
	offset: number;
}

interface PeerScanState {
	peer: GcPeer;
	candidates: Map<string, StoredCandidate>;
	pages: Map<string, StoredPage>;
}

interface ReadOnlyDbSnapshot {
	allocations: NodeAllocationRow[];
	sessions: Array<{ agent_id: string; session_id: string; root_session_id: string; real_cwd: string }>;
	controllers: Array<{
		session_id: string;
		agent_id: string;
		controller_actor: string;
		bot_id: string | null;
		conversation_id: string | null;
		allocation_id: string | null;
	}>;
	ops: Array<{
		op_id: string;
		status: string;
		expires_at: number;
		unique_claim_id: string | null;
		allocation_id: string | null;
		agent_id: string | null;
		session_id: string | null;
	}>;
	lineageSessions: Set<string>;
}

interface WalkBudget {
	entriesRemaining: number;
	deadlineMs: number;
}

interface WalkResult {
	bytes: number | null;
	newestMtimeMs: number | null;
	truncated: boolean;
}

function emptyDbSnapshot(): ReadOnlyDbSnapshot {
	return {
		allocations: [],
		sessions: [],
		controllers: [],
		ops: [],
		lineageSessions: new Set(),
	};
}

/**
 * Strictly read-only SQLite snapshot for `gc_scan`: opens `node.sqlite` with `{ readOnly: true }`
 * when it exists on disk, issuing SELECT queries only (ZERO DDL, ZERO WAL writes, ZERO file creation).
 */
function readOnlyDbSnapshot(dbPath: string): ReadOnlyDbSnapshot {
	if (!existsSync(dbPath)) return emptyDbSnapshot();
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(dbPath, { readOnly: true });
		db.exec("PRAGMA busy_timeout = 2000");
		const tables = new Set(
			(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name),
		);
		const snap = emptyDbSnapshot();

		if (tables.has("node_allocations")) {
			const cols = new Set(
				(db.prepare("SELECT name FROM pragma_table_info('node_allocations')").all() as Array<{ name: string }>).map((r) => r.name),
			);
			const sel = (name: string) => (cols.has(name) ? name : `NULL AS ${name}`);
			snap.allocations = db
				.prepare(
					`SELECT allocation_id, unique_claim_id, kind, ${sel("purpose")}, canonical_source, canonical_dest,
					        parent_identity, dir_identity, checkout_id, branch, created_by_json, controller_json,
					        controller_generation, protected_root_exception, status, created_at,
					        ${sel("agent_id")}, ${sel("session_id")}, ${sel("detached_at")}, ${sel("removing_at")}
					 FROM node_allocations`,
				)
				.all() as unknown as NodeAllocationRow[];
		}

		if (tables.has("sessions")) {
			snap.sessions = db
				.prepare("SELECT agent_id, session_id, root_session_id, real_cwd FROM sessions")
				.all() as ReadOnlyDbSnapshot["sessions"];
		}

		if (tables.has("agent_controllers")) {
			snap.controllers = db
				.prepare(
					"SELECT session_id, agent_id, controller_actor, bot_id, conversation_id, allocation_id FROM agent_controllers",
				)
				.all() as ReadOnlyDbSnapshot["controllers"];
		}

		if (tables.has("cloud_agent_ops")) {
			snap.ops = db
				.prepare(
					"SELECT op_id, status, expires_at, unique_claim_id, allocation_id, agent_id, session_id FROM cloud_agent_ops",
				)
				.all() as ReadOnlyDbSnapshot["ops"];
		}

		if (tables.has("session_lineage")) {
			const rows = db.prepare("SELECT parent_session_id, child_session_id FROM session_lineage").all() as Array<{
				parent_session_id: string;
				child_session_id: string;
			}>;
			for (const r of rows) {
				snap.lineageSessions.add(r.parent_session_id);
				snap.lineageSessions.add(r.child_session_id);
			}
		}

		return snap;
	} catch {
		return emptyDbSnapshot();
	} finally {
		try {
			db?.close();
		} catch {
			/* ignore */
		}
	}
}

async function safeRealpath(targetPath: string): Promise<string | undefined> {
	try {
		return await realpath(targetPath);
	} catch {
		return undefined;
	}
}

function safeRealpathSync(targetPath: string): string | undefined {
	try {
		return realpathSync(targetPath);
	} catch {
		return undefined;
	}
}

/** `dev:ino:birthtimeNs` identity of a directory (never follows symlinks); `undefined` when missing/not a dir. */
function dirIdentityOf(targetPath: string): string | undefined {
	return dirIdentityOfPath(targetPath);
}

/**
 * Allocation match for GC scan/run: BOTH the canonical destination path AND the recorded
 * `dir_identity` must agree with the directory currently at that path. A replacement directory
 * recreated at a familiar path after the recorded one was removed has a different identity and
 * must NEVER inherit the recorded allocation's state (P1-5) — callers fail closed to
 * `active_protected` / `protected` (`unverified`).
 */
function allocationVerified(alloc: NodeAllocationRow | undefined, actualPath: string): boolean {
	if (!alloc) return false;
	if (!alloc.dir_identity) return false;
	const actual = dirIdentityOf(actualPath);
	return actual !== undefined && actual === alloc.dir_identity;
}

/** True iff `childReal` is a strict direct child of `parentReal` (not equal, not nested deeper, not outside). */
function isDirectChild(childReal: string, parentReal: string): boolean {
	return dirname(childReal) === parentReal && childReal !== parentReal;
}

/**
 * Direct emptiness check using `readdir`, completely independent of `WalkBudget`.
 * Fails closed (`"error"`) on any permission or I/O error so a non-empty directory is
 * never misclassified as empty.
 */
async function checkDirectoryEmpty(dirPath: string): Promise<"empty" | "non_empty" | "error"> {
	try {
		const entries = await readdir(dirPath);
		return entries.length === 0 ? "empty" : "non_empty";
	} catch {
		return "error";
	}
}

/** Bounded recursive size/mtime walk using `lstat` (never follows symlinks). */
async function measureEntry(
	targetPath: string,
	budget: WalkBudget,
	maxEntriesForItem: number = MAX_WALK_ENTRIES_PER_ITEM,
): Promise<WalkResult> {
	let rootStat;
	try {
		rootStat = await lstat(targetPath);
	} catch {
		return { bytes: null, newestMtimeMs: null, truncated: true };
	}
	if (rootStat.isSymbolicLink()) {
		return { bytes: rootStat.size, newestMtimeMs: Math.floor(rootStat.mtimeMs), truncated: false };
	}
	if (!rootStat.isDirectory()) {
		return { bytes: rootStat.size, newestMtimeMs: Math.floor(rootStat.mtimeMs), truncated: false };
	}

	let totalBytes = 0;
	let newestMtimeMs = Math.floor(rootStat.mtimeMs);
	let truncated = false;
	let itemEntriesRemaining = Math.min(budget.entriesRemaining, maxEntriesForItem);
	const stack: string[] = [targetPath];

	while (stack.length > 0) {
		if (itemEntriesRemaining <= 0 || budget.entriesRemaining <= 0 || Date.now() >= budget.deadlineMs) {
			truncated = true;
			break;
		}
		const currentDir = stack.pop()!;
		let entries;
		try {
			entries = await readdir(currentDir, { withFileTypes: true });
		} catch {
			truncated = true;
			continue;
		}
		for (const entry of entries) {
			budget.entriesRemaining -= 1;
			itemEntriesRemaining -= 1;
			if (itemEntriesRemaining < 0 || budget.entriesRemaining < 0 || Date.now() >= budget.deadlineMs) {
				truncated = true;
				break;
			}
			const full = join(currentDir, entry.name);
			let st;
			try {
				st = await lstat(full);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "ENOENT") truncated = true;
				continue;
			}
			const mtime = Math.floor(st.mtimeMs);
			if (mtime > newestMtimeMs) newestMtimeMs = mtime;
			if (st.isSymbolicLink()) {
				totalBytes += st.size;
			} else if (st.isDirectory()) {
				stack.push(full);
			} else {
				totalBytes += st.size;
			}
		}
	}

	return {
		bytes: truncated ? null : totalBytes,
		newestMtimeMs,
		truncated,
	};
}

/** Runs hardened read-only git (`--no-optional-locks`, no hooks, filter suppression). */
async function buildReadOnlyGitArgs(cwd: string, args: readonly string[]): Promise<{ command: string[]; env: NodeJS.ProcessEnv }> {
	const baseFlags = ["--no-optional-locks", ...NO_HOOKS, "-C", cwd];
	let env: NodeJS.ProcessEnv = { ...gitEnv(), GIT_LFS_SKIP_SMUDGE: "1" };
	const config = await execGit(
		[...baseFlags, "config", "-z", "--name-only", "--get-regexp", "^hook\\..+\\.command$|^filter\\..+\\.(smudge|clean|process|required)$"],
		{ env, timeout: 10_000 },
	);
	if (config.code !== 0 && config.code !== 1) {
		throw new Error(`git config inspection exited with ${String(config.code)}`);
	}
	const keys = config.stdout.toString("utf8").split("\0").filter(Boolean);
	env = withoutNamedHooks(env, keys);
	for (const key of new Set(keys)) {
		if (key.startsWith("filter.")) {
			baseFlags.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
		}
	}
	return { command: [...baseFlags, ...args], env };
}

/** Streams NUL-delimited stdout from hardened git without buffering massive `--ignored` outputs. */
async function* streamReadOnlyGitNul(cwd: string, args: readonly string[]): AsyncGenerator<string> {
	const { command, env } = await buildReadOnlyGitArgs(cwd, args);
	const child = spawn("git", command, { env, timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] });
	const done = once(child, "close").catch(() => [null]);
	let tail = "";
	try {
		for await (const chunk of child.stdout.setEncoding("utf8")) {
			const parts = (tail + chunk).split("\0");
			tail = parts.pop()!;
			for (const entry of parts) yield entry;
		}
		const [code] = (await done) as [number | null];
		if (tail || code !== 0) {
			throw new Error(`git ${args[0] ?? ""} exited with ${String(code)}`);
		}
	} finally {
		if (child.exitCode === null) child.kill();
	}
}

const IN_PROGRESS_GIT_MARKERS = [
	"MERGE_HEAD",
	"REBASE_HEAD",
	"CHERRY_PICK_HEAD",
	"REVERT_HEAD",
	"BISECT_LOG",
	"rebase-merge",
	"rebase-apply",
] as const;

type GitInspectionResult =
	| { ok: true; git: GcCandidateGit; isDirty: boolean }
	| { ok: false; reason: "git_unknown" };

/**
 * Fresh, strictly read-only Git cleanliness check (RFC-017 §3.3 & §4.4):
 * checks tracked/staged/unmerged changes, untracked files, ignored files, unpushed commits
 * (`rev-list -1 HEAD --not --remotes`), and in-progress Git operations (merge/rebase/cherry-pick/bisect).
 */
async function inspectWorktreeGit(realPath: string): Promise<GitInspectionResult> {
	try {
		let head = "";
		let branch: string | undefined;
		let dirty = false;
		let untracked = false;
		let ignored = false;
		let skipNextOrigPath = false;

		for await (const rec of streamReadOnlyGitNul(realPath, [
			"status",
			"--porcelain=v2",
			"-z",
			"--branch",
			"--untracked-files=all",
			"--ignored=matching",
			"--ignore-submodules=none",
		])) {
			if (skipNextOrigPath) {
				skipNextOrigPath = false;
				continue;
			}
			if (rec.startsWith("# branch.oid ")) {
				head = rec.slice("# branch.oid ".length).trim();
			} else if (rec.startsWith("# branch.head ")) {
				const rawBranch = rec.slice("# branch.head ".length).trim();
				if (rawBranch && rawBranch !== "(detached)") branch = rawBranch;
			} else if (rec.startsWith("1 ") || rec.startsWith("u ")) {
				dirty = true;
			} else if (rec.startsWith("2 ")) {
				dirty = true;
				skipNextOrigPath = true;
			} else if (rec.startsWith("? ")) {
				untracked = true;
			} else if (rec.startsWith("! ")) {
				ignored = true;
			}
		}

		if (!head || head === "(initial)") {
			return { ok: false, reason: "git_unknown" };
		}

		// Check in-progress merge/rebase/cherry-pick/revert/bisect state inside this worktree's gitdir.
		const gitDirRes = await execGit(["--no-optional-locks", ...NO_HOOKS, "-C", realPath, "rev-parse", "--absolute-git-dir"], {
			timeout: 10_000,
		});
		if (gitDirRes.code !== 0) return { ok: false, reason: "git_unknown" };
		const worktreeGitDir = gitDirRes.stdout.toString("utf8").trim();
		if (worktreeGitDir) {
			for (const marker of IN_PROGRESS_GIT_MARKERS) {
				if (existsSync(join(worktreeGitDir, marker))) {
					dirty = true;
					break;
				}
			}
		}

		// Check for any commit on HEAD not reachable from any remote ref.
		const revList = await execGit(
			["--no-optional-locks", ...NO_HOOKS, "-C", realPath, "rev-list", "-1", "HEAD", "--not", "--remotes"],
			{ timeout: 10_000 },
		);
		if (revList.code !== 0) return { ok: false, reason: "git_unknown" };
		const unpushed = revList.stdout.toString("utf8").trim().length > 0;

		const gitInfo: GcCandidateGit = {
			head,
			...(branch ? { branch } : {}),
			dirty,
			untracked,
			ignored,
			unpushed,
		};
		return {
			ok: true,
			git: gitInfo,
			isDirty: dirty || untracked || ignored || unpushed,
		};
	} catch {
		return { ok: false, reason: "git_unknown" };
	}
}

function extractOwnerMetadata(
	alloc: NodeAllocationRow | undefined,
	controllers: ReadOnlyDbSnapshot["controllers"],
): GcCandidateOwner | undefined {
	if (!alloc) return undefined;
	const owner: GcCandidateOwner = {};
	if (alloc.agent_id) owner.agentId = alloc.agent_id;
	if (alloc.session_id) owner.sessionId = alloc.session_id;
	const ctrl = controllers.find(
		(c) =>
			c.allocation_id === alloc.allocation_id ||
			(alloc.agent_id && c.agent_id === alloc.agent_id) ||
			(alloc.session_id && c.session_id === alloc.session_id),
	);
	if (ctrl?.bot_id) owner.botId = ctrl.bot_id;
	if (ctrl?.conversation_id) owner.conversationId = ctrl.conversation_id;
	if (!owner.botId || !owner.conversationId) {
		for (const rawJson of [alloc.controller_json, alloc.created_by_json]) {
			if (!rawJson) continue;
			try {
				const parsed = JSON.parse(rawJson) as Record<string, unknown>;
				if (!owner.botId) {
					if (typeof parsed.botId === "string" && parsed.botId) owner.botId = parsed.botId;
					else if (parsed.kind === "bot" && typeof parsed.id === "string" && parsed.id) owner.botId = parsed.id;
				}
				if (!owner.conversationId && typeof parsed.conversationId === "string" && parsed.conversationId) {
					owner.conversationId = parsed.conversationId;
				}
			} catch {
				/* ignore malformed metadata */
			}
		}
	}
	return Object.keys(owner).length > 0 ? owner : undefined;
}

function buildSummary(items: readonly Pick<GcCandidate, "bytes" | "state">[]): GcSummary {
	let totalBytes = 0;
	let cleanBytes = 0;
	let dirtyBytes = 0;
	let protectedBytes = 0;
	for (const item of items) {
		const b = typeof item.bytes === "number" && Number.isFinite(item.bytes) && item.bytes > 0 ? item.bytes : 0;
		totalBytes += b;
		if (item.state === "clean_stale") cleanBytes += b;
		else if (item.state === "dirty_stale") dirtyBytes += b;
		else protectedBytes += b;
	}
	return { totalBytes, cleanBytes, dirtyBytes, protectedBytes };
}

function stateSortRank(state: GcState): number {
	if (state === "clean_stale") return 0;
	if (state === "dirty_stale") return 1;
	return 2;
}

function inferWorktreePurpose(alloc: NodeAllocationRow | undefined, fallback: "cloud" | "user"): "cloud" | "user" {
	if (alloc?.purpose === "user" || alloc?.unique_claim_id.startsWith("user:")) return "user";
	if (alloc?.purpose === "cloud") return "cloud";
	return fallback;
}

export interface SweepReport {
	removedWorktrees: number;
	removedScratch: number;
	removedTmp: number;
	removedReleases: number;
	removedLogs: number;
	prunedOps: number;
	prunedTransitions: number;
}

export class NodeGc {
	#options: NodeGcOptions;
	#peers = new Map<GcPeer, PeerScanState>();
	#bootTimer: NodeJS.Timeout | undefined;
	#hourlyTimer: NodeJS.Timeout | undefined;
	#shuttingDown = false;
	#inFlightOps = new Set<Promise<unknown>>();
	#sweepInFlight = false;

	constructor(options: NodeGcOptions) {
		this.#options = options;
	}

	#now(): number {
		return this.#options.now ? this.#options.now() : Date.now();
	}

	get #worktreeGraceMs(): number {
		return this.#options.worktreeGraceMs ?? DEFAULT_WORKTREE_GRACE_MS;
	}

	get #scratchGraceMs(): number {
		return this.#options.scratchGraceMs ?? DEFAULT_SCRATCH_GRACE_MS;
	}

	get #tmpGraceMs(): number {
		return this.#options.tmpGraceMs ?? DEFAULT_TMP_GRACE_MS;
	}

	get #uploadGraceMs(): number {
		return this.#options.uploadGraceMs ?? DEFAULT_UPLOAD_GRACE_MS;
	}

	get #ackedTransitionGraceMs(): number {
		return this.#options.ackedTransitionGraceMs ?? DEFAULT_ACKED_TRANSITION_GRACE_MS;
	}

	get #candidateTtlMs(): number {
		return this.#options.candidateTtlMs ?? DEFAULT_CANDIDATE_TTL_MS;
	}

	/** Starts the safe boot sweep and hourly Class A idle sweep timers. */
	start(): void {
		if (this.#shuttingDown || this.#options.disableAutoSweep) return;
		this.#bootTimer = setTimeout(() => {
			this.#bootTimer = undefined;
			void this.runBootSweep().catch((err) => {
				this.#options.log(`gc boot sweep failed: ${err instanceof Error ? err.message : String(err)}`);
			});
		}, 100);
		this.#bootTimer.unref();

		const intervalMs = this.#options.sweepIntervalMs ?? DEFAULT_HOURLY_SWEEP_MS;
		this.#hourlyTimer = setInterval(() => {
			void this.runIdleSweep().catch((err) => {
				this.#options.log(`gc hourly sweep failed: ${err instanceof Error ? err.message : String(err)}`);
			});
		}, intervalMs);
		this.#hourlyTimer.unref();
	}

	/** Stops timers, refuses new GC runs/sweeps, clears scan tables, and awaits in-flight GC work. */
	async beginShutdown(): Promise<void> {
		this.#shuttingDown = true;
		if (this.#bootTimer) {
			clearTimeout(this.#bootTimer);
			this.#bootTimer = undefined;
		}
		if (this.#hourlyTimer) {
			clearInterval(this.#hourlyTimer);
			this.#hourlyTimer = undefined;
		}
		this.#peers.clear();
		if (this.#inFlightOps.size > 0) {
			await Promise.allSettled([...this.#inFlightOps]);
		}
	}

	/** Evicts all opaque scan candidates & cursors issued to a disconnected peer. */
	onPeerDisconnected(peer: GcPeer): void {
		const state = this.#peers.get(peer);
		if (state) {
			state.candidates.clear();
			state.pages.clear();
			this.#peers.delete(peer);
		}
	}

	/** Evicts all opaque scan candidates & cursors issued to a revoked client fingerprint. */
	onClientRevoked(fingerprint: string): void {
		for (const [peer, state] of [...this.#peers.entries()]) {
			if (peer.clientFingerprint === fingerprint) {
				state.candidates.clear();
				state.pages.clear();
				this.#peers.delete(peer);
			}
		}
	}

	#trackOp<T>(promise: Promise<T>): Promise<T> {
		this.#inFlightOps.add(promise);
		return promise.finally(() => {
			this.#inFlightOps.delete(promise);
		});
	}

	#peerState(peer: GcPeer): PeerScanState {
		let state = this.#peers.get(peer);
		if (!state) {
			state = { peer, candidates: new Map(), pages: new Map() };
			this.#peers.set(peer, state);
		}
		const now = this.#now();
		for (const [id, entry] of state.candidates) {
			if (entry.expiresAtMs <= now) state.candidates.delete(id);
		}
		for (const [cur, page] of state.pages) {
			if (page.expiresAtMs <= now) state.pages.delete(cur);
		}
		return state;
	}

	#storeCandidate(state: PeerScanState, entry: StoredCandidate): void {
		while (state.candidates.size >= MAX_CANDIDATES_PER_PEER) {
			const oldest = state.candidates.keys().next().value;
			if (oldest === undefined) break;
			state.candidates.delete(oldest);
		}
		state.candidates.set(entry.candidateId, entry);
	}

	#storePage(state: PeerScanState, cursor: string, page: StoredPage): void {
		while (state.pages.size >= MAX_CURSORS_PER_PEER) {
			const oldest = state.pages.keys().next().value;
			if (oldest === undefined) break;
			state.pages.delete(oldest);
		}
		state.pages.set(cursor, page);
	}

	/**
	 * Strictly read-only `node.gc_scan`:
	 * Zero SQLite writes, zero worker hydration, zero LSP teardown, zero Git index writes.
	 */
	async scan(
		peer: GcPeer,
		params: { cursor?: string; limit?: number } = {},
		maxWireBytes: number = producerJsonBudgetForFrame(),
	): Promise<NodeGcScanResult> {
		const limit = Math.max(1, Math.min(GC_LIMITS.maxScanLimit, params.limit ?? GC_LIMITS.defaultScanLimit));
		const state = this.#peerState(peer);
		const now = this.#now();

		if (params.cursor) {
			const storedPage = state.pages.get(params.cursor);
			if (!storedPage || storedPage.expiresAtMs <= now) {
				throw new NodeError("invalid", "invalid or expired gc_scan cursor; start a new scan");
			}
			return this.#slicePage(state, storedPage, limit, maxWireBytes);
		}

		const scanned = await this.#scanAll({ bootMode: false });
		const expiresAtMs = now + this.#candidateTtlMs;
		const summary = buildSummary(scanned.map((entry) => entry.publicItem));
		const fullPage: StoredPage = {
			asOfMs: now,
			expiresAtMs,
			summary,
			entries: scanned,
			offset: 0,
		};
		return this.#slicePage(state, fullPage, limit, maxWireBytes);
	}

	#slicePage(state: PeerScanState, page: StoredPage, limit: number, maxWireBytes: number): NodeGcScanResult {
		const envelopeOverhead =
			utf8Length(
				JSON.stringify({
					type: "reply",
					id: "x".repeat(64),
					result: {
						asOfMs: page.asOfMs,
						summary: page.summary,
						items: [],
						nextCursor: "c".repeat(32),
						expiresAtMs: page.expiresAtMs,
					},
				}),
			) + 512;
		const budget = Math.max(4_096, maxWireBytes);
		let usedBytes = envelopeOverhead;
		const out: GcCandidate[] = [];
		let idx = page.offset;

		while (idx < page.entries.length && out.length < limit) {
			const entry = page.entries[idx]!;
			const candidateId = randomBytes(16).toString("base64url");
			const item: GcCandidate = { ...entry.publicItem, candidateId };
			const itemBytes = utf8Length(JSON.stringify(item)) + (out.length > 0 ? 1 : 0);
			if (out.length > 0 && usedBytes + itemBytes > budget) break;
			this.#storeCandidate(state, {
				...entry.stored,
				candidateId,
				expiresAtMs: page.expiresAtMs,
			});
			usedBytes += itemBytes;
			out.push(item);
			idx += 1;
		}

		let nextCursor: string | undefined;
		if (idx < page.entries.length) {
			nextCursor = randomBytes(12).toString("base64url");
			this.#storePage(state, nextCursor, {
				asOfMs: page.asOfMs,
				expiresAtMs: page.expiresAtMs,
				summary: page.summary,
				entries: page.entries,
				offset: idx,
			});
		}

		return {
			asOfMs: page.asOfMs,
			summary: page.summary,
			items: out,
			...(nextCursor ? { nextCursor } : {}),
			expiresAtMs: page.expiresAtMs,
		};
	}

	/**
	 * Safe, idempotent `node.gc_run`:
	 * Accepts only opaque peer-scoped `candidateId`s from a recent `node.gc_scan`.
	 */
	async run(peer: GcPeer, params: { candidateIds: readonly string[]; forceDirty?: boolean }): Promise<NodeGcRunResult> {
		if (this.#shuttingDown) {
			throw new NodeError("busy", "node GC is shutting down");
		}
		const { candidateIds, forceDirty = false } = params;
		if (!Array.isArray(candidateIds) || candidateIds.length === 0 || candidateIds.length > GC_LIMITS.maxRunCandidates) {
			throw new NodeError("invalid", `candidateIds must contain 1..${GC_LIMITS.maxRunCandidates} items`);
		}
		if (new Set(candidateIds).size !== candidateIds.length) {
			throw new NodeError("invalid", "candidateIds must be distinct");
		}
		if (forceDirty && candidateIds.length !== 1) {
			throw new NodeError("invalid", "forceDirty requires exactly one candidateId");
		}

		return this.#trackOp(
			(async (): Promise<NodeGcRunResult> => {
				const results: NodeGcRunItemResult[] = [];
				for (const candidateId of candidateIds) {
					if (this.#shuttingDown) {
						results.push({ candidateId, status: "failed", message: "daemon shutting down" });
						continue;
					}
					const state = this.#peers.get(peer);
					const now = this.#now();
					const stored = state?.candidates.get(candidateId);
					if (!state || !stored || stored.expiresAtMs <= now) {
						if (state && stored && stored.expiresAtMs <= now) state.candidates.delete(candidateId);
						results.push({
							candidateId,
							status: "failed",
							message: "unknown or expired candidateId; rescan required",
						});
						continue;
					}
					results.push(await this.#executeRemoval(stored, forceDirty, false));
				}
				return { results };
			})(),
		);
	}

	/** Safe boot sweep: reclaims old `runtime/releases/*` and orphaned `logs/*.log*`. */
	async runBootSweep(options?: { ignoreConfig?: boolean }): Promise<SweepReport> {
		const report: SweepReport = {
			removedWorktrees: 0,
			removedScratch: 0,
			removedTmp: 0,
			removedReleases: 0,
			removedLogs: 0,
			prunedOps: 0,
			prunedTransitions: 0,
		};
		if (this.#shuttingDown) return report;
		if (!options?.ignoreConfig && !effectiveGcConfig(this.#options.config()).autoSweepEphemeral) {
			return report;
		}
		return this.#trackOp(
			(async () => {
				const scanned = await this.#scanAll({ bootMode: true, kinds: new Set(["runtime_release", "orphan_log"]) });
				for (const entry of scanned) {
					if (this.#shuttingDown) break;
					if (entry.publicItem.state !== "clean_stale") continue;
					const res = await this.#executeRemoval(
						{ ...entry.stored, candidateId: "boot", expiresAtMs: Number.MAX_SAFE_INTEGER },
						false,
						true,
					);
					if (res.status === "removed") {
						if (entry.stored.kind === "runtime_release") report.removedReleases += 1;
						else if (entry.stored.kind === "orphan_log") report.removedLogs += 1;
					}
				}
				return report;
			})(),
		);
	}

	/**
	 * Hourly idle sweep:
	 * - When `gc.autoSweepEphemeral` (default `true`): sweeps detached `agent-tmp/*` (>24h),
	 *   detached EMPTY `agent-scratch/*` (>7d), old `runtime/releases/*`, orphaned `logs/*.log*`,
	 *   expired settled `cloud_agent_ops`, and acked `source_transitions` (>7d).
	 * - When `gc.autoCleanStaleWorktrees` (default `false`): also sweeps `clean_stale` worktrees
	 *   (`forceDirty: false`); `dirty_stale` is NEVER auto-deleted under any setting.
	 */
	async runIdleSweep(options?: { ignoreConfig?: boolean }): Promise<SweepReport> {
		const report: SweepReport = {
			removedWorktrees: 0,
			removedScratch: 0,
			removedTmp: 0,
			removedReleases: 0,
			removedLogs: 0,
			prunedOps: 0,
			prunedTransitions: 0,
		};
		if (this.#shuttingDown || this.#sweepInFlight) return report;
		const gcCfg = effectiveGcConfig(this.#options.config());
		const sweepEphemeral = options?.ignoreConfig ? true : gcCfg.autoSweepEphemeral;
		const sweepWorktrees = gcCfg.autoCleanStaleWorktrees;
		if (!sweepEphemeral && !sweepWorktrees) return report;

		this.#sweepInFlight = true;
		return this.#trackOp(
			(async () => {
				try {
					const kinds = new Set<GcKind>();
					if (sweepEphemeral) {
						kinds.add("agent_tmp");
						kinds.add("agent_scratch");
						kinds.add("runtime_release");
						kinds.add("orphan_log");
					}
					if (sweepWorktrees) {
						kinds.add("worktree");
					}

					const scanned = await this.#scanAll({ bootMode: false, kinds });
					for (const entry of scanned) {
						if (this.#shuttingDown) break;
						// NEVER auto-delete dirty_stale or active_protected items under any setting!
						if (entry.publicItem.state !== "clean_stale") continue;
						const res = await this.#executeRemoval(
							{ ...entry.stored, candidateId: "sweep", expiresAtMs: Number.MAX_SAFE_INTEGER },
							false,
							false,
						);
						if (res.status === "removed") {
							if (entry.stored.kind === "worktree") report.removedWorktrees += 1;
							else if (entry.stored.kind === "agent_scratch") report.removedScratch += 1;
							else if (entry.stored.kind === "agent_tmp") report.removedTmp += 1;
							else if (entry.stored.kind === "runtime_release") report.removedReleases += 1;
							else if (entry.stored.kind === "orphan_log") report.removedLogs += 1;
						}
					}

					if (sweepEphemeral && !this.#shuttingDown) {
						const now = this.#now();
						withExistingNodeDb(this.#options.paths.db, undefined, (db) => {
							report.prunedOps = pruneExpiredSettledOps(db, now);
							report.prunedTransitions = pruneAckedSourceTransitions(db, now - this.#ackedTransitionGraceMs);
						});
						await this.#options.lspInstaller?.sweepUnreferencedGenerations().catch(() => {});
					}

					return report;
				} finally {
					this.#sweepInFlight = false;
				}
			})(),
		);
	}

	// -----------------------------------------------------------------------------------------------------------
	// Read-only scanners

	async #scanAll(opts: { bootMode: boolean; kinds?: ReadonlySet<GcKind> }): Promise<
		Array<{ publicItem: Omit<GcCandidate, "candidateId">; stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs"> }>
	> {
		const now = this.#now();
		const want = (kind: GcKind) => !opts.kinds || opts.kinds.has(kind);
		const dbSnap = readOnlyDbSnapshot(this.#options.paths.db);
		const budget: WalkBudget = {
			entriesRemaining: this.#options.scanMaxWalkEntries ?? DEFAULT_SCAN_MAX_WALK_ENTRIES,
			deadlineMs: Date.now() + (this.#options.scanMaxWalkMs ?? DEFAULT_SCAN_MAX_WALK_MS),
		};
		const results: Array<{
			publicItem: Omit<GcCandidate, "candidateId">;
			stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs">;
		}> = [];

		const realHome = await safeRealpath(this.#options.paths.home);

		if (want("worktree")) {
			results.push(...(await this.#scanWorktrees(now, dbSnap, budget)));
		}
		if (realHome && want("agent_scratch")) {
			results.push(...(await this.#scanPrivateAgentRoot("agent_scratch", join(realHome, "agent-scratch"), now, dbSnap, budget)));
		}
		if (realHome && want("agent_tmp")) {
			results.push(...(await this.#scanPrivateAgentRoot("agent_tmp", join(realHome, "agent-tmp"), now, dbSnap, budget)));
		}
		if (realHome && want("upload")) {
			results.push(...(await this.#scanUploads(now, budget)));
		}
		if (realHome && want("tectonic_cache")) {
			results.push(...(await this.#scanTectonicCache(now, budget)));
		}
		if (realHome && want("lsp_cache")) {
			results.push(...(await this.#scanLspCache(now, budget)));
		}
		if (realHome && want("runtime_release")) {
			results.push(...(await this.#scanRuntimeReleases(now, budget)));
		}
		if (realHome && want("orphan_log")) {
			results.push(...(await this.#scanOrphanLogs(now, opts.bootMode)));
		}

		results.sort((a, b) => {
			const rankDiff = stateSortRank(a.publicItem.state) - stateSortRank(b.publicItem.state);
			if (rankDiff !== 0) return rankDiff;
			const bytesDiff = (b.publicItem.bytes ?? 0) - (a.publicItem.bytes ?? 0);
			if (bytesDiff !== 0) return bytesDiff;
			return a.publicItem.path.localeCompare(b.publicItem.path);
		});
		return results;
	}

	async #scanWorktrees(
		now: number,
		dbSnap: ReadOnlyDbSnapshot,
		budget: WalkBudget,
	): Promise<Array<{ publicItem: Omit<GcCandidate, "candidateId">; stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs"> }>> {
		const out: Array<{
			publicItem: Omit<GcCandidate, "candidateId">;
			stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs">;
		}> = [];
		const listed = this.#options.checkouts.list.checkouts;
		const seenPaths = new Set<string>();
		const allocsByDest = new Map<string, NodeAllocationRow>();
		for (const row of dbSnap.allocations) {
			if (row.kind !== "worktree" || row.status === "released") continue;
			allocsByDest.set(row.canonical_dest, row);
			const realDest = safeRealpathSync(row.canonical_dest);
			if (realDest) allocsByDest.set(realDest, row);
		}

		for (const checkout of listed) {
			if (checkout.kind !== "git" || !checkout.commonDir) continue;
			const main = checkout.worktrees.find((w) => w.isMain);
			if (!main) continue;
			const realCommonDir = await safeRealpath(checkout.commonDir);
			if (!realCommonDir) continue;

			// Fresh read-only worktree list for this checkout (`--no-optional-locks`, no hooks).
			const wtListRes = await execGit(
				["--no-optional-locks", ...NO_HOOKS, "-C", main.path, "worktree", "list", "--porcelain", "-z"],
				{ timeout: 10_000 },
			);
			const gitWorktrees = new Map<string, ReturnType<typeof parseWorktrees>[number]>();
			if (wtListRes.code === 0) {
				for (const wt of parseWorktrees(wtListRes.stdout.toString("utf8"))) {
					const wtReal = (await safeRealpath(wt.path)) ?? wt.path;
					gitWorktrees.set(wtReal, { ...wt, path: wtReal });
				}
			}

			for (const purpose of ["cloud", "user"] as const) {
				const rawRoot = join(realCommonDir, "pika", "worktrees", purpose);
				let rootStat;
				try {
					rootStat = await lstat(rawRoot);
				} catch {
					continue;
				}
				if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) continue;
				const realRoot = await safeRealpath(rawRoot);
				if (!realRoot || !inside(realRoot, join(realCommonDir, "pika", "worktrees"))) continue;

				let entries;
				try {
					entries = await readdir(realRoot, { withFileTypes: true });
				} catch {
					continue;
				}

				for (const entry of entries) {
					if (purpose === "cloud" && entry.name.endsWith(".claim.json")) continue;
					const candidatePath = join(realRoot, entry.name);
					if (seenPaths.has(candidatePath)) continue;
					seenPaths.add(candidatePath);

					const evaluated = await this.#evaluateWorktree({
						candidatePath,
						entryName: entry.name,
						purpose,
						realRoot,
						realCommonDir,
						checkout,
						mainPath: main.path,
						gitWorktrees,
						gitListOk: wtListRes.code === 0,
						allocsByDest,
						dbSnap,
						now,
						budget,
					});
					out.push(evaluated);
				}
			}
		}

		return out;
	}

	async #evaluateWorktree(ctx: {
		candidatePath: string;
		entryName: string;
		purpose: "cloud" | "user";
		realRoot: string;
		realCommonDir: string;
		checkout: Checkout;
		mainPath: string;
		gitWorktrees: Map<string, ReturnType<typeof parseWorktrees>[number]>;
		gitListOk: boolean;
		allocsByDest: Map<string, NodeAllocationRow>;
		dbSnap: ReadOnlyDbSnapshot;
		now: number;
		budget: WalkBudget;
	}): Promise<{ publicItem: Omit<GcCandidate, "candidateId">; stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs"> }> {
		const walk = await measureEntry(ctx.candidatePath, ctx.budget);
		const st = await lstat(ctx.candidatePath).catch(() => undefined);
		const realPath = await safeRealpath(ctx.candidatePath);
		const isContainedRealDir = Boolean(st && st.isDirectory() && !st.isSymbolicLink() && realPath && isDirectChild(realPath, ctx.realRoot));
		const effectivePath = realPath ?? ctx.candidatePath;
		const allocByPath = ctx.allocsByDest.get(effectivePath) ?? ctx.allocsByDest.get(ctx.candidatePath);
		// P1-5: path match alone never authenticates an allocation — the directory currently at
		// the path must also carry the recorded `dir_identity`. A replacement dir at the same path
		// fails closed to `unverified` instead of inheriting this allocation's stale state.
		const alloc = allocByPath && allocationVerified(allocByPath, effectivePath) ? allocByPath : undefined;
		const resolvedPurpose = inferWorktreePurpose(alloc, ctx.purpose);
		const owner = extractOwnerMetadata(alloc, ctx.dbSnap.controllers);

		const lastActivityMs = (() => {
			const timestamps = [alloc?.created_at, alloc?.detached_at, walk.newestMtimeMs].filter(
				(t): t is number => typeof t === "number" && Number.isFinite(t) && t > 0,
			);
			return timestamps.length > 0 ? Math.max(...timestamps) : null;
		})();
		const ageMs = lastActivityMs !== null ? Math.max(0, ctx.now - lastActivityMs) : null;

		const build = (state: GcState, reason?: GcReason, git?: GcCandidateGit) => ({
			publicItem: {
				kind: "worktree" as const,
				purpose: resolvedPurpose,
				path: effectivePath,
				state,
				...(reason ? { reason } : {}),
				bytes: walk.bytes,
				lastActivityMs,
				ageMs,
				...(owner ? { owner } : {}),
				...(git ? { git } : {}),
			},
			stored: {
				kind: "worktree" as const,
				purpose: resolvedPurpose,
				realPath: effectivePath,
				displayPath: effectivePath,
				...(alloc ? { allocationId: alloc.allocation_id, uniqueClaimId: alloc.unique_claim_id } : {}),
				checkoutId: ctx.checkout.id,
				commonDir: ctx.realCommonDir,
				mainPath: ctx.mainPath,
				expectedState: state,
				bytes: walk.bytes,
			},
		});

		if (!isContainedRealDir || !realPath) {
			return build("active_protected", "unverified");
		}
		if (!alloc) {
			return build("active_protected", "unverified");
		}
		if (resolvedPurpose === "cloud") {
			const markerPath = join(ctx.realRoot, `${ctx.entryName}.claim.json`);
			if (!existsSync(markerPath)) {
				return build("active_protected", "unverified");
			}
		}
		if (!ctx.gitListOk) {
			return build("active_protected", "git_unknown");
		}
		const wt = ctx.gitWorktrees.get(realPath);
		if (!wt || wt.isMain) {
			return build("active_protected", "unverified");
		}
		if (alloc.removing_at !== null) {
			return build("active_protected", "recovery");
		}
		if (wt.locked) {
			return build("active_protected", "locked");
		}
		if (wt.prunable) {
			return build("active_protected", "git_unknown");
		}

		// Active users check
		const activeReason = this.#checkWorktreeActiveUsers(realPath, alloc, ctx.dbSnap);
		if (activeReason) {
			return build("active_protected", activeReason);
		}

		// Detachment & grace window check (fail closed if recursive mtime walk was truncated)
		if (walk.truncated) {
			return build("active_protected", "recent");
		}
		const graceReason = this.#checkWorktreeDetachmentAndGrace(alloc, resolvedPurpose, lastActivityMs, ctx.dbSnap, ctx.now);
		if (graceReason) {
			return build("active_protected", graceReason);
		}

		// Fresh read-only Git cleanliness check
		const gitCheck = await inspectWorktreeGit(realPath);
		if (!gitCheck.ok) {
			return build("active_protected", gitCheck.reason);
		}
		return build(gitCheck.isDirty ? "dirty_stale" : "clean_stale", undefined, gitCheck.git);
	}

	#checkWorktreeActiveUsers(realPath: string, alloc: NodeAllocationRow, dbSnap: ReadOnlyDbSnapshot): GcReason | undefined {
		if (this.#options.directoryLease.hasActiveUse(realPath) || this.#options.directoryLease.hasActiveRemoval(realPath)) {
			return "process";
		}
		for (const termCwd of this.#options.getLiveTerminalCwds()) {
			const canonicalTerm = safeRealpathSync(termCwd) ?? termCwd;
			if (inside(canonicalTerm, realPath)) return "process";
		}
		const usage = this.#options.worktreeUsage(realPath);
		if (usage.live > 0 || usage.hydrating > 0) return "process";

		const sessionKeys = new Set(dbSnap.sessions.map((s) => `${s.session_id}\0${s.agent_id}`));
		for (const s of dbSnap.sessions) {
			if (
				(alloc.agent_id !== null && s.agent_id === alloc.agent_id) ||
				(alloc.session_id !== null && (s.session_id === alloc.session_id || s.root_session_id === alloc.session_id)) ||
				inside(s.real_cwd, realPath)
			) {
				return "session";
			}
		}
		if (alloc.session_id !== null && dbSnap.lineageSessions.has(alloc.session_id)) {
			return "session";
		}
		for (const c of dbSnap.controllers) {
			if (
				c.allocation_id === alloc.allocation_id &&
				(sessionKeys.has(`${c.session_id}\0${c.agent_id}`) || c.controller_actor !== "actor:human:owner")
			) {
				return "controller";
			}
		}
		for (const op of dbSnap.ops) {
			if (op.status !== "queued" && op.status !== "dispatched") continue;
			if (
				op.allocation_id === alloc.allocation_id ||
				op.unique_claim_id === alloc.unique_claim_id ||
				(alloc.agent_id !== null && op.agent_id === alloc.agent_id) ||
				(alloc.session_id !== null && op.session_id === alloc.session_id)
			) {
				return "controller";
			}
		}
		return undefined;
	}

	#checkWorktreeDetachmentAndGrace(
		alloc: NodeAllocationRow,
		purpose: "cloud" | "user",
		lastActivityMs: number | null,
		dbSnap: ReadOnlyDbSnapshot,
		now: number,
	): GcReason | undefined {
		const refActivity = lastActivityMs ?? alloc.detached_at ?? alloc.created_at;
		if (alloc.status === "closing") {
			if (now - refActivity < this.#worktreeGraceMs) return "recent";
			return undefined;
		}
		// status === "active"
		if (alloc.agent_id !== null || alloc.session_id !== null) {
			// Explicitly bound to a session/agent and never detached through `agent.delete`.
			return "session";
		}
		if (purpose === "cloud") {
			// Abandoned unbound cloud reservation: eligible only once originating cloud op expires + grace.
			const originOp = dbSnap.ops.find(
				(op) => op.allocation_id === alloc.allocation_id || op.unique_claim_id === alloc.unique_claim_id,
			);
			const anchor = Math.max(refActivity, originOp?.expires_at ?? alloc.created_at);
			if (now - anchor < this.#worktreeGraceMs) return "recent";
			return undefined;
		}
		// Unbound interactive `user` worktree with zero sessions/controllers/PTYs:
		if (now - refActivity < this.#worktreeGraceMs) return "recent";
		return undefined;
	}

	async #scanPrivateAgentRoot(
		kind: "agent_scratch" | "agent_tmp",
		rawRoot: string,
		now: number,
		dbSnap: ReadOnlyDbSnapshot,
		budget: WalkBudget,
	): Promise<Array<{ publicItem: Omit<GcCandidate, "candidateId">; stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs"> }>> {
		const out: Array<{
			publicItem: Omit<GcCandidate, "candidateId">;
			stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs">;
		}> = [];
		let rootStat;
		try {
			rootStat = await lstat(rawRoot);
		} catch {
			return out;
		}
		if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return out;
		const realRoot = await safeRealpath(rawRoot);
		if (!realRoot) return out;

		let entries;
		try {
			entries = await readdir(realRoot, { withFileTypes: true });
		} catch {
			return out;
		}

		const allocsByDest = new Map<string, NodeAllocationRow>();
		for (const row of dbSnap.allocations) {
			if (row.kind !== kind || row.protected_root_exception !== kind || row.status === "released") continue;
			allocsByDest.set(row.canonical_dest, row);
			const realDest = safeRealpathSync(row.canonical_dest);
			if (realDest) allocsByDest.set(realDest, row);
		}

		const graceMs = kind === "agent_scratch" ? this.#scratchGraceMs : this.#tmpGraceMs;

		for (const entry of entries) {
			const candidatePath = join(realRoot, entry.name);
			const walk = await measureEntry(candidatePath, budget);
			const st = await lstat(candidatePath).catch(() => undefined);
			const realPath = await safeRealpath(candidatePath);
			const isContainedRealDir = Boolean(st && st.isDirectory() && !st.isSymbolicLink() && realPath && isDirectChild(realPath, realRoot));
			const effectivePath = realPath ?? candidatePath;
			const allocByPath = allocsByDest.get(effectivePath) ?? allocsByDest.get(candidatePath);
			// P1-5: a replacement `agent-tmp`/`agent-scratch` dir recreated at a familiar path after
			// grace must not inherit the recorded allocation (path + `dir_identity` must both match).
			const alloc = allocByPath && allocationVerified(allocByPath, effectivePath) ? allocByPath : undefined;
			const owner = extractOwnerMetadata(alloc, dbSnap.controllers);
			const timestamps = [alloc?.created_at, alloc?.detached_at, walk.newestMtimeMs].filter(
				(t): t is number => typeof t === "number" && Number.isFinite(t) && t > 0,
			);
			const lastActivityMs = timestamps.length > 0 ? Math.max(...timestamps) : null;
			const ageMs = lastActivityMs !== null ? Math.max(0, now - lastActivityMs) : null;

			const push = (state: GcState, reason?: GcReason) => {
				out.push({
					publicItem: {
						kind,
						path: effectivePath,
						state,
						...(reason ? { reason } : {}),
						bytes: walk.bytes,
						lastActivityMs,
						ageMs,
						...(owner ? { owner } : {}),
					},
					stored: {
						kind,
						realPath: effectivePath,
						displayPath: effectivePath,
						...(alloc ? { allocationId: alloc.allocation_id, uniqueClaimId: alloc.unique_claim_id } : {}),
						expectedState: state,
						bytes: walk.bytes,
					},
				});
			};

			if (!isContainedRealDir || !realPath || !alloc) {
				push("active_protected", "unverified");
				continue;
			}
			if (alloc.removing_at !== null) {
				push("active_protected", "recovery");
				continue;
			}
			const activeReason = this.#checkWorktreeActiveUsers(realPath, alloc, dbSnap);
			if (activeReason) {
				push("active_protected", activeReason);
				continue;
			}
			if (alloc.status !== "closing") {
				push("active_protected", "session");
				continue;
			}
			const emptyState = kind === "agent_scratch" ? await checkDirectoryEmpty(realPath) : undefined;
			if (emptyState === "error") {
				push("active_protected", "unverified");
				continue;
			}
			if (walk.truncated) {
				push("active_protected", "recent");
				continue;
			}
			const refActivity = lastActivityMs ?? alloc.detached_at ?? alloc.created_at;
			if (now - refActivity < graceMs) {
				push("active_protected", "recent");
				continue;
			}
			if (kind === "agent_tmp") {
				push("clean_stale");
			} else {
				push(emptyState === "empty" ? "clean_stale" : "dirty_stale");
			}
		}

		return out;
	}

	async #scanUploads(
		now: number,
		budget: WalkBudget,
	): Promise<Array<{ publicItem: Omit<GcCandidate, "candidateId">; stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs"> }>> {
		const out: Array<{
			publicItem: Omit<GcCandidate, "candidateId">;
			stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs">;
		}> = [];
		const realUploads = await safeRealpath(this.#options.paths.uploads);
		if (!realUploads) return out;
		let dateDirs;
		try {
			dateDirs = await readdir(realUploads, { withFileTypes: true });
		} catch {
			return out;
		}
		const activePaths = this.#options.files.activeUploadPaths();

		for (const dateEntry of dateDirs) {
			if (!DATE_DIR_RE.test(dateEntry.name)) continue;
			const dayPath = join(realUploads, dateEntry.name);
			const dayStat = await lstat(dayPath).catch(() => undefined);
			if (!dayStat || !dayStat.isDirectory() || dayStat.isSymbolicLink()) continue;
			const realDay = await safeRealpath(dayPath);
			if (!realDay || !isDirectChild(realDay, realUploads)) continue;

			let items;
			try {
				items = await readdir(realDay, { withFileTypes: true });
			} catch {
				continue;
			}

			for (const item of items) {
				const itemPath = join(realDay, item.name);
				const st = await lstat(itemPath).catch(() => undefined);
				if (!st || st.isSymbolicLink()) continue;
				const realItem = await safeRealpath(itemPath);
				if (!realItem || !isDirectChild(realItem, realDay)) continue;

				const walk = await measureEntry(realItem, budget);
				const lastActivityMs = walk.newestMtimeMs ?? Math.floor(st.mtimeMs);
				const ageMs = Math.max(0, now - lastActivityMs);

				let state: GcState = "clean_stale";
				let reason: GcReason | undefined;
				if (
					activePaths.has(realItem) ||
					activePaths.has(itemPath) ||
					this.#options.directoryLease.hasActiveUse(realItem) ||
					this.#options.directoryLease.hasActiveRemoval(realItem)
				) {
					state = "active_protected";
					reason = "process";
				} else if (walk.truncated) {
					state = "active_protected";
					reason = "recent";
				} else if (item.name.endsWith(".part") && ageMs < timing.uploadIdleMs) {
					state = "active_protected";
					reason = "recent";
				} else if (!item.name.endsWith(".part") && ageMs < this.#uploadGraceMs) {
					state = "active_protected";
					reason = "recent";
				}

				out.push({
					publicItem: {
						kind: "upload",
						path: realItem,
						state,
						...(reason ? { reason } : {}),
						bytes: walk.bytes,
						lastActivityMs,
						ageMs,
					},
					stored: {
						kind: "upload",
						realPath: realItem,
						displayPath: realItem,
						expectedState: state,
						bytes: walk.bytes,
					},
				});
			}
		}

		return out;
	}

	async #scanTectonicCache(
		now: number,
		budget: WalkBudget,
	): Promise<Array<{ publicItem: Omit<GcCandidate, "candidateId">; stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs"> }>> {
		const out: Array<{
			publicItem: Omit<GcCandidate, "candidateId">;
			stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs">;
		}> = [];
		const realRoot = await safeRealpath(this.#options.paths.toolsTectonicDir);
		if (!realRoot) return out;
		let entries;
		try {
			entries = await readdir(realRoot, { withFileTypes: true });
		} catch {
			return out;
		}
		const busy = this.#options.latex?.isBusyForGc() === true;

		for (const entry of entries) {
			const candidatePath = join(realRoot, entry.name);
			const st = await lstat(candidatePath).catch(() => undefined);
			if (!st || !st.isDirectory() || st.isSymbolicLink()) continue;
			const realPath = await safeRealpath(candidatePath);
			if (!realPath || !isDirectChild(realPath, realRoot)) continue;

			const walk = await measureEntry(realPath, budget);
			const lastActivityMs = walk.newestMtimeMs ?? Math.floor(st.mtimeMs);
			const ageMs = Math.max(0, now - lastActivityMs);
			const isBusy =
				busy || this.#options.directoryLease.hasActiveUse(realPath) || this.#options.directoryLease.hasActiveRemoval(realPath);
			const state: GcState = isBusy ? "active_protected" : "clean_stale";
			const reason: GcReason | undefined = isBusy ? "process" : undefined;

			out.push({
				publicItem: {
					kind: "tectonic_cache",
					path: realPath,
					state,
					...(reason ? { reason } : {}),
					bytes: walk.bytes,
					lastActivityMs,
					ageMs,
				},
				stored: {
					kind: "tectonic_cache",
					realPath,
					displayPath: realPath,
					expectedState: state,
					bytes: walk.bytes,
				},
			});
		}

		return out;
	}

	async #scanLspCache(
		now: number,
		budget: WalkBudget,
	): Promise<Array<{ publicItem: Omit<GcCandidate, "candidateId">; stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs"> }>> {
		const out: Array<{
			publicItem: Omit<GcCandidate, "candidateId">;
			stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs">;
		}> = [];
		const realRoot = await safeRealpath(this.#options.paths.toolsLspDir);
		if (!realRoot) return out;
		let entries;
		try {
			entries = await readdir(realRoot, { withFileTypes: true });
		} catch {
			return out;
		}

		for (const entry of entries) {
			// NEVER touch `.empty-cwd`, `.watchdog-*.mjs`, `.stage`, or any dot-prefixed internal files.
			if (entry.name.startsWith(".")) continue;
			const candidatePath = join(realRoot, entry.name);
			const st = await lstat(candidatePath).catch(() => undefined);
			if (!st || !st.isDirectory() || st.isSymbolicLink()) continue;
			const realPath = await safeRealpath(candidatePath);
			if (!realPath || !isDirectChild(realPath, realRoot)) continue;

			const serverId = entry.name;
			const walk = await measureEntry(realPath, budget);
			const lastActivityMs = walk.newestMtimeMs ?? Math.floor(st.mtimeMs);
			const ageMs = Math.max(0, now - lastActivityMs);
			const isBusy =
				this.#options.lspInstaller?.isServerBusyForGc(serverId) === true ||
				this.#options.lsp?.hasActiveServer(serverId) === true ||
				this.#options.directoryLease.hasActiveUse(realPath) ||
				this.#options.directoryLease.hasActiveRemoval(realPath);
			const state: GcState = isBusy ? "active_protected" : "clean_stale";
			const reason: GcReason | undefined = isBusy ? "process" : undefined;

			out.push({
				publicItem: {
					kind: "lsp_cache",
					path: realPath,
					state,
					...(reason ? { reason } : {}),
					bytes: walk.bytes,
					lastActivityMs,
					ageMs,
				},
				stored: {
					kind: "lsp_cache",
					realPath,
					displayPath: realPath,
					serverId,
					expectedState: state,
					bytes: walk.bytes,
				},
			});
		}

		return out;
	}

	#runtimeReleaseProtection(): { protectedDirs: Set<string>; protectAllReason?: GcReason } {
		const protectedDirs = new Set<string>();
		const addIfReal = (p: string | undefined) => {
			if (!p) return;
			const real = safeRealpathSync(p);
			if (real) protectedDirs.add(real);
		};

		addIfReal(this.#options.paths.runtimeLink);
		addIfReal(this.#options.paths.previousRuntimeLink);
		addIfReal(selfReleaseDirForEntry(this.#options.paths, this.#options.cloudEntryPath));
		addIfReal(this.#options.autoUpgrade?.stagedReleaseDir);

		if (this.#options.isUpgradeInFlight() || this.#options.autoUpgrade?.isCheckInFlight) {
			return { protectedDirs, protectAllReason: "process" };
		}

		if (existsSync(this.#options.paths.pendingUpgrade)) {
			const pending = readPendingUpgrade(this.#options.paths);
			if (!pending) {
				// Fail closed on corrupt/unreadable pending-upgrade.json.
				const marker = readPendingUpgradeMarker(this.#options.paths);
				if (marker) return { protectedDirs, protectAllReason: "recovery" };
			} else {
				addIfReal(pending.releaseDir);
				addIfReal(pending.previousReleaseDir);
			}
		}

		return { protectedDirs };
	}

	async #scanRuntimeReleases(
		now: number,
		budget: WalkBudget,
	): Promise<Array<{ publicItem: Omit<GcCandidate, "candidateId">; stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs"> }>> {
		const out: Array<{
			publicItem: Omit<GcCandidate, "candidateId">;
			stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs">;
		}> = [];
		const releasesDir = join(dirname(this.#options.paths.runtimeLink), "releases");
		const realRoot = await safeRealpath(releasesDir);
		if (!realRoot) return out;

		let entries;
		try {
			entries = await readdir(realRoot, { withFileTypes: true });
		} catch {
			return out;
		}

		const { protectedDirs, protectAllReason } = this.#runtimeReleaseProtection();

		// Find newest staged build by numeric build number (`^b(\d+)-`), NOT lexical sort!
		let newestBuild = -1;
		let newestStagedReal: string | undefined;
		const dirEntries: Array<{ name: string; realPath: string; mtimeMs: number }> = [];

		for (const entry of entries) {
			const full = join(realRoot, entry.name);
			const st = await lstat(full).catch(() => undefined);
			if (!st || !st.isDirectory() || st.isSymbolicLink()) continue;
			const realPath = await safeRealpath(full);
			if (!realPath || !isDirectChild(realPath, realRoot)) continue;
			dirEntries.push({ name: entry.name, realPath, mtimeMs: Math.floor(st.mtimeMs) });
			const match = RELEASE_BUILD_RE.exec(entry.name);
			if (match) {
				const buildNum = Number.parseInt(match[1]!, 10);
				if (Number.isSafeInteger(buildNum) && buildNum > newestBuild) {
					newestBuild = buildNum;
					newestStagedReal = realPath;
				}
			}
		}
		if (newestStagedReal) protectedDirs.add(newestStagedReal);

		for (const entry of dirEntries) {
			const walk = await measureEntry(entry.realPath, budget);
			const lastActivityMs = walk.newestMtimeMs ?? entry.mtimeMs;
			const ageMs = Math.max(0, now - lastActivityMs);

			let state: GcState = "clean_stale";
			let reason: GcReason | undefined;
			if (protectAllReason) {
				state = "active_protected";
				reason = protectAllReason;
			} else if (protectedDirs.has(entry.realPath)) {
				state = "active_protected";
				reason = "process";
			} else if (entry.name.startsWith(".stage-") && ageMs < STAGE_DIR_GRACE_MS) {
				state = "active_protected";
				reason = "recent";
			} else if (
				this.#options.directoryLease.hasActiveUse(entry.realPath) ||
				this.#options.directoryLease.hasActiveRemoval(entry.realPath)
			) {
				state = "active_protected";
				reason = "process";
			}

			out.push({
				publicItem: {
					kind: "runtime_release",
					path: entry.realPath,
					state,
					...(reason ? { reason } : {}),
					bytes: walk.bytes,
					lastActivityMs,
					ageMs,
				},
				stored: {
					kind: "runtime_release",
					realPath: entry.realPath,
					displayPath: entry.realPath,
					expectedState: state,
					bytes: walk.bytes,
				},
			});
		}

		return out;
	}

	async #scanOrphanLogs(
		now: number,
		bootMode: boolean,
	): Promise<Array<{ publicItem: Omit<GcCandidate, "candidateId">; stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs"> }>> {
		const out: Array<{
			publicItem: Omit<GcCandidate, "candidateId">;
			stored: Omit<StoredCandidate, "candidateId" | "expiresAtMs">;
		}> = [];
		const realLogs = await safeRealpath(this.#options.paths.logs);
		if (!realLogs) return out;
		let entries;
		try {
			entries = await readdir(realLogs, { withFileTypes: true });
		} catch {
			return out;
		}
		const activeTerminalIds = this.#options.getActiveTerminalIds();

		for (const entry of entries) {
			const match = TERMINAL_LOG_RE.exec(entry.name);
			if (!match) continue;
			const terminalId = match[1]!;
			if (activeTerminalIds.has(terminalId)) continue;

			const full = join(realLogs, entry.name);
			const st = await lstat(full).catch(() => undefined);
			if (!st || !st.isFile() || st.isSymbolicLink()) continue;
			const realPath = await safeRealpath(full);
			if (!realPath || !isDirectChild(realPath, realLogs)) continue;

			const lastActivityMs = Math.floor(st.mtimeMs);
			const ageMs = Math.max(0, now - lastActivityMs);
			const isRecent = !bootMode && ageMs < ORPHAN_LOG_RECENT_GRACE_MS;
			const state: GcState = isRecent ? "active_protected" : "clean_stale";
			const reason: GcReason | undefined = isRecent ? "recent" : undefined;

			out.push({
				publicItem: {
					kind: "orphan_log",
					path: realPath,
					state,
					...(reason ? { reason } : {}),
					bytes: st.size,
					lastActivityMs,
					ageMs,
				},
				stored: {
					kind: "orphan_log",
					realPath,
					displayPath: realPath,
					expectedState: state,
					bytes: st.size,
				},
			});
		}

		return out;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Safe, idempotent, lock-serialized execution

	async #executeRemoval(stored: StoredCandidate, forceDirty: boolean, bootMode = false): Promise<NodeGcRunItemResult> {
		switch (stored.kind) {
			case "worktree":
				return this.#removeWorktreeCandidate(stored, forceDirty);
			case "agent_scratch":
			case "agent_tmp":
				return this.#removePrivateAgentDirCandidate(stored, forceDirty);
			case "upload":
				return this.#removeUploadCandidate(stored);
			case "tectonic_cache":
				return this.#removeTectonicCacheCandidate(stored);
			case "lsp_cache":
				return this.#removeLspCacheCandidate(stored);
			case "runtime_release":
				return this.#removeRuntimeReleaseCandidate(stored);
			case "orphan_log":
				return this.#removeOrphanLogCandidate(stored, bootMode);
		}
	}

	async #removeWorktreeCandidate(stored: StoredCandidate, forceDirty: boolean): Promise<NodeGcRunItemResult> {
		if (!stored.commonDir || !stored.mainPath || !stored.allocationId || !stored.purpose) {
			return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
		}
		const { commonDir, mainPath, allocationId, purpose } = stored;

		return this.#options.checkouts.withEditAndRepoLock(commonDir, async () => {
			const realCommonDir = await safeRealpath(commonDir);
			if (!realCommonDir) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			const realPurposeRoot = await safeRealpath(join(realCommonDir, "pika", "worktrees", purpose));
			if (!realPurposeRoot || !inside(realPurposeRoot, join(realCommonDir, "pika", "worktrees"))) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}

			const dbSnap = readOnlyDbSnapshot(this.#options.paths.db);
			const alloc = dbSnap.allocations.find((a) => a.allocation_id === allocationId);
			const leafStat = await lstat(stored.realPath).catch(() => undefined);
			if (alloc?.status === "released" && !leafStat) {
				return { candidateId: stored.candidateId, status: "already_gone" };
			}
			if (!alloc || alloc.kind !== "worktree" || alloc.status === "released") {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			if (alloc.removing_at !== null) {
				return { candidateId: stored.candidateId, status: "protected", reason: "recovery" };
			}
			if (!leafStat) {
				return { candidateId: stored.candidateId, status: "protected", reason: "git_unknown" };
			}
			if (!leafStat.isDirectory() || leafStat.isSymbolicLink()) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			const realLeaf = await safeRealpath(stored.realPath);
			if (!realLeaf || !isDirectChild(realLeaf, realPurposeRoot) || realLeaf !== stored.realPath) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			// P1-5: re-verify `canonical_dest` + `dir_identity` BEFORE acquiring the removal lease:
			// a directory recreated at this path after the recorded one was removed must never be
			// reclaimed just because its path matches an old (now stale) allocation row.
			if (alloc.canonical_dest !== stored.realPath || !allocationVerified(alloc, realLeaf)) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			if (purpose === "cloud") {
				const markerPath = join(realPurposeRoot, `${basename(realLeaf)}.claim.json`);
				if (!existsSync(markerPath)) {
					return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
				}
			}

			// Acquire exclusive DirectoryRemovalLease("remove", realLeaf) under Checkouts.#edit -> withRepoLock.
			const releaseRemove = this.#options.directoryLease.tryAcquireRemove(realLeaf);
			if (!releaseRemove) {
				return { candidateId: stored.candidateId, status: "protected", reason: "process" };
			}

			try {
				// Revalidate active users inside the exclusive removal lease.
				const freshSnap = readOnlyDbSnapshot(this.#options.paths.db);
				const freshAlloc = freshSnap.allocations.find((a) => a.allocation_id === allocationId);
				if (freshAlloc?.status === "released" && !existsSync(realLeaf)) {
					return { candidateId: stored.candidateId, status: "already_gone" };
				}
				if (!freshAlloc || freshAlloc.status === "released") {
					return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
				}
				if (freshAlloc.removing_at !== null) {
					return { candidateId: stored.candidateId, status: "protected", reason: "recovery" };
				}
				// P1-5: re-verify under the removal lease right before removal (fresh snapshot): the
				// leaf may have been swapped between the pre-lease check and lease acquisition.
				if (freshAlloc.canonical_dest !== realLeaf || !allocationVerified(freshAlloc, realLeaf)) {
					return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
				}

				for (const termCwd of this.#options.getLiveTerminalCwds()) {
					const canonicalTerm = safeRealpathSync(termCwd) ?? termCwd;
					if (inside(canonicalTerm, realLeaf)) {
						return { candidateId: stored.candidateId, status: "protected", reason: "process" };
					}
				}
				const usage = this.#options.worktreeUsage(realLeaf);
				if (usage.live > 0 || usage.hydrating > 0) {
					return { candidateId: stored.candidateId, status: "protected", reason: "process" };
				}
				const sessionKeys = new Set(freshSnap.sessions.map((s) => `${s.session_id}\0${s.agent_id}`));
				for (const s of freshSnap.sessions) {
					if (
						(freshAlloc.agent_id !== null && s.agent_id === freshAlloc.agent_id) ||
						(freshAlloc.session_id !== null &&
							(s.session_id === freshAlloc.session_id || s.root_session_id === freshAlloc.session_id)) ||
						inside(s.real_cwd, realLeaf)
					) {
						return { candidateId: stored.candidateId, status: "protected", reason: "session" };
					}
				}
				if (freshAlloc.session_id !== null && freshSnap.lineageSessions.has(freshAlloc.session_id)) {
					return { candidateId: stored.candidateId, status: "protected", reason: "session" };
				}
				for (const c of freshSnap.controllers) {
					if (
						c.allocation_id === freshAlloc.allocation_id &&
						(sessionKeys.has(`${c.session_id}\0${c.agent_id}`) || c.controller_actor !== "actor:human:owner")
					) {
						return { candidateId: stored.candidateId, status: "protected", reason: "controller" };
					}
				}
				for (const op of freshSnap.ops) {
					if (op.status !== "queued" && op.status !== "dispatched") continue;
					if (
						op.allocation_id === freshAlloc.allocation_id ||
						op.unique_claim_id === freshAlloc.unique_claim_id ||
						(freshAlloc.agent_id !== null && op.agent_id === freshAlloc.agent_id) ||
						(freshAlloc.session_id !== null && op.session_id === freshAlloc.session_id)
					) {
						return { candidateId: stored.candidateId, status: "protected", reason: "controller" };
					}
				}

				const now = this.#now();
				const walkCap = this.#options.scanMaxWalkEntries ?? DEFAULT_SCAN_MAX_WALK_ENTRIES;
				const walk = await measureEntry(
					realLeaf,
					{
						entriesRemaining: walkCap,
						deadlineMs: Date.now() + (this.#options.scanMaxWalkMs ?? DEFAULT_SCAN_MAX_WALK_MS),
					},
					walkCap,
				);
				if (walk.truncated) {
					return { candidateId: stored.candidateId, status: "protected", reason: "recent" };
				}
				const timestamps = [freshAlloc.created_at, freshAlloc.detached_at, walk.newestMtimeMs].filter(
					(t): t is number => typeof t === "number" && Number.isFinite(t) && t > 0,
				);
				const lastActivityMs = timestamps.length > 0 ? Math.max(...timestamps) : null;
				const graceReason = this.#checkWorktreeDetachmentAndGrace(freshAlloc, purpose, lastActivityMs, freshSnap, now);
				if (graceReason) {
					return { candidateId: stored.candidateId, status: "protected", reason: graceReason };
				}

				// Re-verify git registration, locked/prunable, and fresh cleanliness under lock.
				const wtListRes = await execGit(
					["--no-optional-locks", ...NO_HOOKS, "-C", mainPath, "worktree", "list", "--porcelain", "-z"],
					{ timeout: 10_000 },
				);
				if (wtListRes.code !== 0) {
					return { candidateId: stored.candidateId, status: "protected", reason: "git_unknown" };
				}
				const wt = parseWorktrees(wtListRes.stdout.toString("utf8")).find((item) => {
					const r = safeRealpathSync(item.path) ?? item.path;
					return r === realLeaf;
				});
				if (!wt || wt.isMain) {
					return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
				}
				if (wt.locked) {
					return { candidateId: stored.candidateId, status: "protected", reason: "locked" };
				}
				if (wt.prunable) {
					return { candidateId: stored.candidateId, status: "protected", reason: "git_unknown" };
				}

				const gitCheck = await inspectWorktreeGit(realLeaf);
				if (!gitCheck.ok) {
					return { candidateId: stored.candidateId, status: "protected", reason: "git_unknown" };
				}
				if (gitCheck.isDirty && !forceDirty) {
					return {
						candidateId: stored.candidateId,
						status: "needs_force",
						message: "worktree has uncommitted, untracked, ignored, or unpushed state; pass forceDirty: true to discard",
					};
				}

				// Tear down any LSP servers anchored in this worktree right before stamping & removing.
				await this.#options.lsp?.onWorktreeRemoved(realLeaf);

				// Transition unbound active -> closing if needed, then stamp removing_at = now atomically.
				const stamped = withExistingNodeDb(this.#options.paths.db, false, (db) => {
					if (freshAlloc.status === "active") {
						db.prepare(
							"UPDATE node_allocations SET status = 'closing', detached_at = COALESCE(detached_at, ?) WHERE allocation_id = ? AND status = 'active'",
						).run(now, allocationId);
					}
					const res = db
						.prepare(
							"UPDATE node_allocations SET removing_at = ? WHERE allocation_id = ? AND status = 'closing' AND removing_at IS NULL",
						)
						.run(now, allocationId);
					return Number(res.changes ?? 0) > 0;
				});
				if (!stamped) {
					return { candidateId: stored.candidateId, status: "protected", reason: "recovery" };
				}

				// Remove via `git worktree remove [--force] -- <exactLeaf>` (NEVER `rm -rf`, NEVER delete branches!).
				const filterArgs = await configuredFilterArgs(mainPath);
				const removeArgs = [
					"--no-optional-locks",
					...NO_HOOKS,
					...filterArgs,
					"-C",
					mainPath,
					"worktree",
					"remove",
					...(forceDirty ? ["--force"] : []),
					"--",
					realLeaf,
				];
				const removed = await execGit(removeArgs, { timeout: 60_000 });
				if (removed.code !== 0) {
					const errMsg = removed.stderr.toString("utf8").trim() || `git worktree remove exited with ${String(removed.code)}`;
					// If directory & registration are still completely intact, clear removing_at; else leave for recovery.
					const stillExists = existsSync(realLeaf);
					const checkList = await execGit(
						["--no-optional-locks", ...NO_HOOKS, "-C", mainPath, "worktree", "list", "--porcelain", "-z"],
						{ timeout: 10_000 },
					);
					const stillRegistered =
						checkList.code === 0 &&
						parseWorktrees(checkList.stdout.toString("utf8")).some((item) => (safeRealpathSync(item.path) ?? item.path) === realLeaf);
					if (stillExists && stillRegistered) {
						withExistingNodeDb(this.#options.paths.db, undefined, (db) => {
							db.prepare("UPDATE node_allocations SET removing_at = NULL WHERE allocation_id = ?").run(allocationId);
						});
					}
					return { candidateId: stored.candidateId, status: "failed", message: errMsg };
				}

				// Remove sibling `.claim.json` for cloud worktrees.
				if (purpose === "cloud") {
					await unlink(join(realPurposeRoot, `${basename(realLeaf)}.claim.json`)).catch(() => {});
				}

				withExistingNodeDb(this.#options.paths.db, undefined, (db) => {
					db.prepare("UPDATE node_allocations SET status = 'released', removing_at = NULL WHERE allocation_id = ?").run(allocationId);
				});

				// Refresh checkouts snapshot asynchronously (best effort).
				this.#options.checkouts.poke();

				const reclaimedBytes = walk.bytes ?? stored.bytes ?? undefined;
				return {
					candidateId: stored.candidateId,
					status: "removed",
					...(reclaimedBytes !== undefined ? { reclaimedBytes } : {}),
				};
			} finally {
				releaseRemove();
			}
		});
	}

	async #removePrivateAgentDirCandidate(stored: StoredCandidate, forceDirty: boolean): Promise<NodeGcRunItemResult> {
		const kind = stored.kind as "agent_scratch" | "agent_tmp";
		if (!stored.allocationId) {
			return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
		}
		const realHome = await safeRealpath(this.#options.paths.home);
		if (!realHome) return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
		const realRoot = await safeRealpath(join(realHome, kind === "agent_scratch" ? "agent-scratch" : "agent-tmp"));
		if (!realRoot) {
			const snap = readOnlyDbSnapshot(this.#options.paths.db);
			const alloc = snap.allocations.find((a) => a.allocation_id === stored.allocationId);
			if (alloc?.status === "released") return { candidateId: stored.candidateId, status: "already_gone" };
			return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
		}

		const releaseRemove = this.#options.directoryLease.tryAcquireRemove(stored.realPath);
		if (!releaseRemove) {
			return { candidateId: stored.candidateId, status: "protected", reason: "process" };
		}

		try {
			const snap = readOnlyDbSnapshot(this.#options.paths.db);
			const alloc = snap.allocations.find((a) => a.allocation_id === stored.allocationId);
			const st = await lstat(stored.realPath).catch(() => undefined);
			if (alloc?.status === "released" && !st) {
				return { candidateId: stored.candidateId, status: "already_gone" };
			}
			if (!alloc || alloc.kind !== kind || alloc.protected_root_exception !== kind || alloc.status === "released") {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			if (alloc.removing_at !== null) {
				return { candidateId: stored.candidateId, status: "protected", reason: "recovery" };
			}
			if (!st) {
				withExistingNodeDb(this.#options.paths.db, undefined, (db) => {
					db.prepare("UPDATE node_allocations SET status = 'released', removing_at = NULL WHERE allocation_id = ?").run(
						stored.allocationId!,
					);
				});
				return { candidateId: stored.candidateId, status: "already_gone" };
			}
			if (!st.isDirectory() || st.isSymbolicLink()) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			const realLeaf = await safeRealpath(stored.realPath);
			if (!realLeaf || !isDirectChild(realLeaf, realRoot) || realLeaf !== stored.realPath) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			// P1-5: re-verify `canonical_dest` + `dir_identity` under the removal lease right before
			// removal: a non-empty `agent-tmp` recreated at this path after grace must never be
			// reclaimed by path match alone.
			if (alloc.canonical_dest !== realLeaf || !allocationVerified(alloc, realLeaf)) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}

			// Re-verify active users (excluding our own removal lease!).
			for (const termCwd of this.#options.getLiveTerminalCwds()) {
				const canonicalTerm = safeRealpathSync(termCwd) ?? termCwd;
				if (inside(canonicalTerm, realLeaf)) {
					return { candidateId: stored.candidateId, status: "protected", reason: "process" };
				}
			}
			const usage = this.#options.worktreeUsage(realLeaf);
			if (usage.live > 0 || usage.hydrating > 0) {
				return { candidateId: stored.candidateId, status: "protected", reason: "process" };
			}
			const sessionKeys = new Set(snap.sessions.map((s) => `${s.session_id}\0${s.agent_id}`));
			for (const s of snap.sessions) {
				if (
					(alloc.agent_id !== null && s.agent_id === alloc.agent_id) ||
					(alloc.session_id !== null && (s.session_id === alloc.session_id || s.root_session_id === alloc.session_id)) ||
					inside(s.real_cwd, realLeaf)
				) {
					return { candidateId: stored.candidateId, status: "protected", reason: "session" };
				}
			}
			if (alloc.session_id !== null && snap.lineageSessions.has(alloc.session_id)) {
				return { candidateId: stored.candidateId, status: "protected", reason: "session" };
			}
			for (const c of snap.controllers) {
				if (
					c.allocation_id === alloc.allocation_id &&
					(sessionKeys.has(`${c.session_id}\0${c.agent_id}`) || c.controller_actor !== "actor:human:owner")
				) {
					return { candidateId: stored.candidateId, status: "protected", reason: "controller" };
				}
			}
			for (const op of snap.ops) {
				if (op.status !== "queued" && op.status !== "dispatched") continue;
				if (
					op.allocation_id === alloc.allocation_id ||
					(alloc.agent_id !== null && op.agent_id === alloc.agent_id) ||
					(alloc.session_id !== null && op.session_id === alloc.session_id)
				) {
					return { candidateId: stored.candidateId, status: "protected", reason: "controller" };
				}
			}
			if (alloc.status !== "closing") {
				return { candidateId: stored.candidateId, status: "protected", reason: "session" };
			}

			const now = this.#now();
			const emptyState = kind === "agent_scratch" ? await checkDirectoryEmpty(realLeaf) : undefined;
			if (emptyState === "error") {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			const walkCap = this.#options.scanMaxWalkEntries ?? DEFAULT_SCAN_MAX_WALK_ENTRIES;
			const walk = await measureEntry(
				realLeaf,
				{
					entriesRemaining: walkCap,
					deadlineMs: Date.now() + (this.#options.scanMaxWalkMs ?? DEFAULT_SCAN_MAX_WALK_MS),
				},
				walkCap,
			);
			if (kind === "agent_scratch" && emptyState === "non_empty" && !forceDirty) {
				return {
					candidateId: stored.candidateId,
					status: "needs_force",
					message: "agent-scratch directory is not empty; pass forceDirty: true to discard",
				};
			}
			if (walk.truncated) {
				return { candidateId: stored.candidateId, status: "protected", reason: "recent" };
			}
			const graceMs = kind === "agent_scratch" ? this.#scratchGraceMs : this.#tmpGraceMs;
			const timestamps = [alloc.created_at, alloc.detached_at, walk.newestMtimeMs].filter(
				(t): t is number => typeof t === "number" && Number.isFinite(t) && t > 0,
			);
			const lastActivityMs = timestamps.length > 0 ? Math.max(...timestamps) : alloc.created_at;
			if (now - lastActivityMs < graceMs) {
				return { candidateId: stored.candidateId, status: "protected", reason: "recent" };
			}

			const stamped = withExistingNodeDb(this.#options.paths.db, false, (db) => {
				const res = db
					.prepare(
						"UPDATE node_allocations SET removing_at = ? WHERE allocation_id = ? AND status = 'closing' AND removing_at IS NULL",
					)
					.run(now, stored.allocationId!);
				return Number(res.changes ?? 0) > 0;
			});
			if (!stamped) {
				return { candidateId: stored.candidateId, status: "protected", reason: "recovery" };
			}

			// Re-verify lstat right before rm (never follow a symlink!).
			const finalStat = await lstat(realLeaf).catch(() => undefined);
			if (!finalStat || !finalStat.isDirectory() || finalStat.isSymbolicLink()) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			try {
				await rm(realLeaf, { recursive: true, force: false });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					withExistingNodeDb(this.#options.paths.db, undefined, (db) => {
						db.prepare("UPDATE node_allocations SET status = 'released', removing_at = NULL WHERE allocation_id = ?").run(
							stored.allocationId!,
						);
					});
					return { candidateId: stored.candidateId, status: "already_gone" };
				}
				return {
					candidateId: stored.candidateId,
					status: "failed",
					message: error instanceof Error ? error.message : String(error),
				};
			}

			withExistingNodeDb(this.#options.paths.db, undefined, (db) => {
				db.prepare("UPDATE node_allocations SET status = 'released', removing_at = NULL WHERE allocation_id = ?").run(
					stored.allocationId!,
				);
			});

			const reclaimedBytes = walk.bytes ?? stored.bytes ?? undefined;
			return {
				candidateId: stored.candidateId,
				status: "removed",
				...(reclaimedBytes !== undefined ? { reclaimedBytes } : {}),
			};
		} finally {
			releaseRemove();
		}
	}

	async #removeUploadCandidate(stored: StoredCandidate): Promise<NodeGcRunItemResult> {
		const realUploads = await safeRealpath(this.#options.paths.uploads);
		if (!realUploads) return { candidateId: stored.candidateId, status: "already_gone" };

		const releaseRemove = this.#options.directoryLease.tryAcquireRemove(stored.realPath);
		if (!releaseRemove) return { candidateId: stored.candidateId, status: "protected", reason: "process" };

		try {
			const st = await lstat(stored.realPath).catch(() => undefined);
			if (!st) return { candidateId: stored.candidateId, status: "already_gone" };
			if (st.isSymbolicLink()) return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			const realItem = await safeRealpath(stored.realPath);
			const dayDir = realItem ? dirname(realItem) : undefined;
			if (!realItem || !dayDir || !DATE_DIR_RE.test(basename(dayDir)) || !isDirectChild(dayDir, realUploads)) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			const activePaths = this.#options.files.activeUploadPaths();
			if (activePaths.has(realItem) || activePaths.has(stored.realPath)) {
				return { candidateId: stored.candidateId, status: "protected", reason: "process" };
			}
			const ageMs = Math.max(0, this.#now() - Math.floor(st.mtimeMs));
			const isPart = basename(realItem).endsWith(".part");
			if ((isPart && ageMs < timing.uploadIdleMs) || (!isPart && ageMs < this.#uploadGraceMs)) {
				return { candidateId: stored.candidateId, status: "protected", reason: "recent" };
			}

			const reclaimedBytes = st.isDirectory() ? (stored.bytes ?? undefined) : st.size;
			await rm(realItem, { recursive: st.isDirectory(), force: false });
			// Clean empty YYYY-MM-DD parent if it became empty (never recursive).
			await rmdir(dayDir).catch(() => {});
			return {
				candidateId: stored.candidateId,
				status: "removed",
				...(reclaimedBytes !== undefined ? { reclaimedBytes } : {}),
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return { candidateId: stored.candidateId, status: "already_gone" };
			}
			return { candidateId: stored.candidateId, status: "failed", message: error instanceof Error ? error.message : String(error) };
		} finally {
			releaseRemove();
		}
	}

	async #removeTectonicCacheCandidate(stored: StoredCandidate): Promise<NodeGcRunItemResult> {
		const realRoot = await safeRealpath(this.#options.paths.toolsTectonicDir);
		if (!realRoot) return { candidateId: stored.candidateId, status: "already_gone" };

		const releaseRemove = this.#options.directoryLease.tryAcquireRemove(stored.realPath);
		if (!releaseRemove) return { candidateId: stored.candidateId, status: "protected", reason: "process" };

		try {
			const st = await lstat(stored.realPath).catch(() => undefined);
			if (!st) return { candidateId: stored.candidateId, status: "already_gone" };
			if (!st.isDirectory() || st.isSymbolicLink()) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			const realTarget = await safeRealpath(stored.realPath);
			if (!realTarget || !isDirectChild(realTarget, realRoot)) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}

			if (this.#options.latex) {
				const res = await this.#options.latex.clearCacheForGc(realTarget);
				if (!res.removed) {
					return { candidateId: stored.candidateId, status: "protected", reason: res.reason ?? "process" };
				}
			} else {
				await rm(realTarget, { recursive: true, force: false });
			}
			return {
				candidateId: stored.candidateId,
				status: "removed",
				...(stored.bytes !== null ? { reclaimedBytes: stored.bytes } : {}),
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return { candidateId: stored.candidateId, status: "already_gone" };
			}
			return { candidateId: stored.candidateId, status: "failed", message: error instanceof Error ? error.message : String(error) };
		} finally {
			releaseRemove();
		}
	}

	async #removeLspCacheCandidate(stored: StoredCandidate): Promise<NodeGcRunItemResult> {
		const realRoot = await safeRealpath(this.#options.paths.toolsLspDir);
		if (!realRoot) return { candidateId: stored.candidateId, status: "already_gone" };
		const serverId = stored.serverId ?? basename(stored.realPath);
		if (!serverId || serverId.startsWith(".")) {
			return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
		}

		const releaseRemove = this.#options.directoryLease.tryAcquireRemove(stored.realPath);
		if (!releaseRemove) return { candidateId: stored.candidateId, status: "protected", reason: "process" };

		try {
			const st = await lstat(stored.realPath).catch(() => undefined);
			if (!st) return { candidateId: stored.candidateId, status: "already_gone" };
			if (!st.isDirectory() || st.isSymbolicLink()) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			const realTarget = await safeRealpath(stored.realPath);
			if (!realTarget || !isDirectChild(realTarget, realRoot)) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}

			if (this.#options.lspInstaller) {
				const res = await this.#options.lspInstaller.clearServerCacheForGc(serverId, (id) =>
					this.#options.lsp?.hasActiveServer(id) === true,
				);
				if (!res.removed) {
					return { candidateId: stored.candidateId, status: "protected", reason: res.reason ?? "process" };
				}
			} else {
				if (this.#options.lsp?.hasActiveServer(serverId)) {
					return { candidateId: stored.candidateId, status: "protected", reason: "process" };
				}
				await rm(realTarget, { recursive: true, force: false });
			}
			return {
				candidateId: stored.candidateId,
				status: "removed",
				...(stored.bytes !== null ? { reclaimedBytes: stored.bytes } : {}),
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return { candidateId: stored.candidateId, status: "already_gone" };
			}
			return { candidateId: stored.candidateId, status: "failed", message: error instanceof Error ? error.message : String(error) };
		} finally {
			releaseRemove();
		}
	}

	async #removeRuntimeReleaseCandidate(stored: StoredCandidate): Promise<NodeGcRunItemResult> {
		const releasesDir = join(dirname(this.#options.paths.runtimeLink), "releases");
		const realRoot = await safeRealpath(releasesDir);
		if (!realRoot) return { candidateId: stored.candidateId, status: "already_gone" };

		const releaseRemove = this.#options.directoryLease.tryAcquireRemove(stored.realPath);
		if (!releaseRemove) return { candidateId: stored.candidateId, status: "protected", reason: "process" };

		try {
			const st = await lstat(stored.realPath).catch(() => undefined);
			if (!st) return { candidateId: stored.candidateId, status: "already_gone" };
			if (!st.isDirectory() || st.isSymbolicLink()) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			const realTarget = await safeRealpath(stored.realPath);
			if (!realTarget || !isDirectChild(realTarget, realRoot)) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}

			const { protectedDirs, protectAllReason } = this.#runtimeReleaseProtection();
			if (protectAllReason) {
				return { candidateId: stored.candidateId, status: "protected", reason: protectAllReason };
			}

			// Re-verify newest staged build numerically under lock.
			const entries = await readdir(realRoot, { withFileTypes: true }).catch(() => []);
			let newestBuild = -1;
			let newestStagedReal: string | undefined;
			for (const entry of entries) {
				const match = RELEASE_BUILD_RE.exec(entry.name);
				if (!match) continue;
				const buildNum = Number.parseInt(match[1]!, 10);
				if (Number.isSafeInteger(buildNum) && buildNum > newestBuild) {
					const r = await safeRealpath(join(realRoot, entry.name));
					if (r) {
						newestBuild = buildNum;
						newestStagedReal = r;
					}
				}
			}
			if (newestStagedReal) protectedDirs.add(newestStagedReal);

			if (protectedDirs.has(realTarget)) {
				return { candidateId: stored.candidateId, status: "protected", reason: "process" };
			}
			if (basename(realTarget).startsWith(".stage-") && this.#now() - Math.floor(st.mtimeMs) < STAGE_DIR_GRACE_MS) {
				return { candidateId: stored.candidateId, status: "protected", reason: "recent" };
			}

			await rm(realTarget, { recursive: true, force: false });
			return {
				candidateId: stored.candidateId,
				status: "removed",
				...(stored.bytes !== null ? { reclaimedBytes: stored.bytes } : {}),
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return { candidateId: stored.candidateId, status: "already_gone" };
			}
			return { candidateId: stored.candidateId, status: "failed", message: error instanceof Error ? error.message : String(error) };
		} finally {
			releaseRemove();
		}
	}

	async #removeOrphanLogCandidate(stored: StoredCandidate, bootMode: boolean): Promise<NodeGcRunItemResult> {
		const realLogs = await safeRealpath(this.#options.paths.logs);
		if (!realLogs) return { candidateId: stored.candidateId, status: "already_gone" };

		try {
			const st = await lstat(stored.realPath).catch(() => undefined);
			if (!st) return { candidateId: stored.candidateId, status: "already_gone" };
			if (!st.isFile() || st.isSymbolicLink()) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			const realFile = await safeRealpath(stored.realPath);
			if (!realFile || !isDirectChild(realFile, realLogs)) {
				return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			}
			const match = TERMINAL_LOG_RE.exec(basename(realFile));
			if (!match) return { candidateId: stored.candidateId, status: "protected", reason: "unverified" };
			const terminalId = match[1]!;
			if (this.#options.getActiveTerminalIds().has(terminalId)) {
				return { candidateId: stored.candidateId, status: "protected", reason: "process" };
			}
			if (!bootMode && Math.max(0, this.#now() - Math.floor(st.mtimeMs)) < ORPHAN_LOG_RECENT_GRACE_MS) {
				return { candidateId: stored.candidateId, status: "protected", reason: "recent" };
			}

			await unlink(realFile);
			return {
				candidateId: stored.candidateId,
				status: "removed",
				reclaimedBytes: st.size,
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return { candidateId: stored.candidateId, status: "already_gone" };
			}
			return { candidateId: stored.candidateId, status: "failed", message: error instanceof Error ? error.message : String(error) };
		}
	}
}
