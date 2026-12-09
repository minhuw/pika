/**
 * worktree.ts — Unified Git Worktree Pool under `<git-common-dir>/herder/worktrees/`.
 *
 * Serves BOTH:
 * 1. Herder pooled read-only (`ro-<sha12>`) and read-write (`rw-<n>`) worktree leases with quarantine support.
 * 2. Isolated Agent / Swarm worker worktrees (`workers/<workerId>` on branch `pika/worker/<workerId>`)
 *    with conflict-free auto-land into the main worktree and safe conflict/dirty preservation.
 */
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ProposeOnlyPolicyStore } from "../../host-context.ts";
import type { OrchestrationWorkerWorktree } from "./types.ts";
import { HERDER_DIR, openVcs, type Vcs } from "./vcs.ts";

export const POOL_SLOT = /^(?:ro-[0-9a-f]{12,64}|rw-\d+)$/;
const SLOT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const WORKER_ID_SAFE_RE = /[^A-Za-z0-9_.-]/g;

export function herderWorktreesRoot(commonDir: string): string {
	return join(resolve(commonDir), HERDER_DIR, "worktrees");
}

export function runWorktreesDir(commonDir: string, runId: string): string {
	return join(herderWorktreesRoot(commonDir), runId);
}

export function worktreePath(commonDir: string, runId: string, slot: string): string {
	if (!SLOT_RE.test(slot) || slot.includes("..")) throw new Error(`invalid worktree slot: ${JSON.stringify(slot)}`);
	return join(runWorktreesDir(commonDir, runId), slot);
}

// ---------------------------------------------------------------------------
// 1. Herder Pooled Worktrees (`ro-<sha12>` & `rw-<n>`)

export interface WorktreeLease {
	readonly path: string;
	release(): void;
}

export interface WriteWorktreeLease extends WorktreeLease {
	readonly slot: number;
	quarantine(note: string): void;
}

interface ReadOnlyState {
	commit: string;
	refCount: number;
}

const readOnlyLeases = new Map<string, ReadOnlyState>();
const activeWriteSlots = new Map<string, Set<number>>();
const readOnlySlot = (commit: string) => `ro-${commit.slice(0, 12)}`;
const writeSlot = (slot: number) => `rw-${slot}`;
const quarantineMarker = (path: string) => `${path}.quarantined`;
const isQuarantined = (path: string) => existsSync(quarantineMarker(path));
const safeRemove = (vcs: Vcs, path: string) => {
	try {
		vcs.removeWorktree(path);
	} catch {
		// Best-effort cleanup.
	}
};

function recreateWorktree(vcs: Vcs, path: string, commit: string): void {
	if (!existsSync(path)) {
		try {
			vcs.addWorktree(path, commit);
			return;
		} catch {
			// Fall through to clean removal + retry.
		}
	}
	safeRemove(vcs, path);
	vcs.addWorktree(path, commit);
}

export function resetOrRecreateWorktree(vcs: Vcs, path: string, commit: string): void {
	if (existsSync(path)) {
		try {
			vcs.resetWorktree(path, commit);
			return;
		} catch {
			// Fall through to recreate.
		}
	}
	recreateWorktree(vcs, path, commit);
}

function healOrRemove(vcs: Vcs, path: string, commit: string): void {
	try {
		resetOrRecreateWorktree(vcs, path, commit);
	} catch {
		safeRemove(vcs, path);
	}
}

function isCleanWorktreeAt(vcs: Vcs, path: string, commit?: string): boolean {
	if (!existsSync(path)) return false;
	try {
		const head = vcs.worktreeHead(path);
		return (commit === undefined || head === commit) && vcs.isClean(path);
	} catch {
		return false;
	}
}

export function acquireReadOnlyWorktree(vcs: Vcs, runId: string, commit: string): WorktreeLease {
	const sha = vcs.resolve(commit);
	let path = worktreePath(vcs.commonDir(), runId, readOnlySlot(sha));
	let state = readOnlyLeases.get(path);
	if (state && state.refCount > 0 && state.commit !== sha) {
		path = worktreePath(vcs.commonDir(), runId, `ro-${sha}`);
		state = readOnlyLeases.get(path);
	}
	if (!state || state.refCount === 0) {
		if (!existsSync(path)) recreateWorktree(vcs, path, sha);
		else if (!isCleanWorktreeAt(vcs, path, sha)) resetOrRecreateWorktree(vcs, path, sha);
		state = { commit: sha, refCount: 1 };
		readOnlyLeases.set(path, state);
	} else {
		if (!existsSync(path)) recreateWorktree(vcs, path, sha);
		state.refCount++;
	}
	const boundState = state;
	let released = false;
	return {
		path,
		release() {
			if (released) return;
			released = true;
			boundState.refCount = Math.max(0, boundState.refCount - 1);
			if (boundState.refCount === 0 && existsSync(path) && !isCleanWorktreeAt(vcs, path, boundState.commit)) {
				healOrRemove(vcs, path, boundState.commit);
			}
		},
	};
}

export function acquireWriteWorktree(vcs: Vcs, runId: string, base: string): WriteWorktreeLease {
	const sha = vcs.resolve(base);
	const dir = runWorktreesDir(vcs.commonDir(), runId);
	let active = activeWriteSlots.get(dir);
	if (!active) {
		active = new Set();
		activeWriteSlots.set(dir, active);
	}
	let slot = 0;
	while (active.has(slot) || isQuarantined(join(dir, writeSlot(slot)))) slot++;
	active.add(slot);
	const path = worktreePath(vcs.commonDir(), runId, writeSlot(slot));
	const free = () => {
		active.delete(slot);
		if (active.size === 0) activeWriteSlots.delete(dir);
	};
	try {
		if (existsSync(path)) resetOrRecreateWorktree(vcs, path, sha);
		else recreateWorktree(vcs, path, sha);
	} catch (error) {
		free();
		throw error;
	}
	let released = false;
	return {
		path,
		slot,
		quarantine(note) {
			if (released) throw new Error(`write slot ${path} was already released`);
			released = true;
			try {
				writeFileSync(quarantineMarker(path), `${note}\n`);
			} finally {
				free();
			}
		},
		release() {
			if (released) return;
			released = true;
			try {
				if (existsSync(path) && !isCleanWorktreeAt(vcs, path)) healOrRemove(vcs, path, sha);
			} finally {
				free();
			}
		},
	};
}

export function healRunWorktrees(vcs: Vcs, runId: string): void {
	const commonDir = vcs.commonDir();
	const dir = runWorktreesDir(commonDir, runId);
	if (!existsSync(dir)) return;
	for (const slot of readdirSync(dir)) {
		let path: string;
		try {
			path = worktreePath(commonDir, runId, slot);
		} catch {
			continue;
		}
		if (!POOL_SLOT.test(slot) || isQuarantined(path)) continue;
		try {
			const head = vcs.worktreeHead(path);
			if (slot.startsWith("ro-") && !head.startsWith(slot.slice(3))) vcs.removeWorktree(path);
			else if (!vcs.isClean(path)) resetOrRecreateWorktree(vcs, path, head);
		} catch {
			safeRemove(vcs, path);
		}
	}
}

export function clearRunWorktreeState(commonDir: string, runId: string): void {
	const dir = runWorktreesDir(commonDir, runId);
	activeWriteSlots.delete(dir);
	const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
	for (const [key, state] of readOnlyLeases) {
		if (key.startsWith(prefix) && state.refCount === 0) readOnlyLeases.delete(key);
	}
}

export function releaseRunPoolWorktrees(vcs: Vcs, runId: string): void {
	const commonDir = vcs.commonDir();
	const dir = runWorktreesDir(commonDir, runId);
	if (existsSync(dir)) {
		for (const slot of readdirSync(dir)) {
			if (!POOL_SLOT.test(slot)) continue;
			const path = worktreePath(commonDir, runId, slot);
			if (!isQuarantined(path)) safeRemove(vcs, path);
		}
	}
	clearRunWorktreeState(commonDir, runId);
}

// ---------------------------------------------------------------------------
// 2. Worker Isolated Worktrees (`isolation: "worktree"`) + Conflict-Free Auto-Land

export interface WorkerWorktreeLease {
	readonly vcs: Vcs;
	readonly path: string;
	readonly branch: string;
	readonly baseHead: string;
	readonly workerId: string;
}

export interface FinalizeWorkerWorktreeOptions {
	/** True only when the worker finished cleanly (`status === "done"`). */
	succeeded: boolean;
	/** Optional override for tests (defaults to `proposeOnly?.hasActive() ?? false`). */
	proposeOnlyActive?: boolean;
	/** Optional host propose-only policy store. */
	proposeOnly?: ProposeOnlyPolicyStore;
}

export function workerWorktreeBranch(workerId: string): string {
	const safe = workerId.replace(WORKER_ID_SAFE_RE, "-").slice(0, 64) || "worker";
	return `pika/worker/${safe}`;
}

export function acquireWorkerWorktree(repoCwd: string, workerId: string): WorkerWorktreeLease {
	const vcs = openVcs(repoCwd);
	const baseHead = vcs.head();
	const safe = workerId.replace(WORKER_ID_SAFE_RE, "-").slice(0, 64) || "worker";
	const branch = workerWorktreeBranch(workerId);
	const path = join(herderWorktreesRoot(vcs.commonDir()), "workers", safe);
	if (existsSync(path)) safeRemove(vcs, path);
	vcs.addWorktree(path, baseHead, branch);
	return { vcs, path, branch, baseHead, workerId };
}

function cleanupWorkerWorktree(lease: WorkerWorktreeLease): void {
	safeRemove(lease.vcs, lease.path);
	try {
		lease.vcs.deleteBranch(lease.branch);
	} catch {
		// Best-effort branch cleanup.
	}
}

/**
 * Finalizes an isolated worker worktree after the worker finishes:
 * - No changes -> deletes worktree + temp branch (`status: "cleaned"`).
 * - Worker failed / stopped / blocked -> keeps worktree + branch (`status: "kept"`).
 * - Propose-only policy active -> never touches main checkout; keeps worktree (`status: "kept"`).
 * - Conflict or dirty user-file overlap -> keeps worktree + branch intact (`status: "conflict"`, `conflictFiles`, `diffStat`).
 * - Conflict-free -> auto-lands cleanly into main worktree, deletes temp worktree + branch (`status: "merged"`, `diffStat`).
 */
export function finalizeWorkerWorktree(
	lease: WorkerWorktreeLease,
	options: FinalizeWorkerWorktreeOptions,
): OrchestrationWorkerWorktree {
	const { vcs, path, branch, baseHead, workerId } = lease;
	const baseInfo = { path, branch, baseHead };

	if (!existsSync(path)) {
		try {
			vcs.deleteBranch(branch);
		} catch {}
		return { ...baseInfo, status: "cleaned" };
	}

	const headBeforeSnapshot = vcs.worktreeHead(path);
	const workerMadeCommits = headBeforeSnapshot !== baseHead;
	const worktreeDirtyBeforeSnapshot = !vcs.isClean(path);

	// Capture any uncommitted/untracked changes on the worker branch so diffs & 3-way merges see everything.
	let workerTip = headBeforeSnapshot;
	if (worktreeDirtyBeforeSnapshot) {
		const snap = vcs.snapshot(path, `worker(${workerId}): capture worktree changes`);
		if (snap) workerTip = snap;
	}

	const hasTreeChanges = vcs.treeOf(workerTip) !== vcs.treeOf(baseHead);
	if (!hasTreeChanges && !workerMadeCommits) {
		cleanupWorkerWorktree(lease);
		return { ...baseInfo, status: "cleaned" };
	}

	const diffStat = vcs.diffStat(`${baseHead}..${workerTip}`).trim() || undefined;

	if (!options.succeeded) {
		return {
			...baseInfo,
			status: "kept",
			...(diffStat ? { diffStat } : {}),
		};
	}

	// Never mutate the user's main checkout while a propose-only policy is active.
	const proposeOnlyActive = options.proposeOnlyActive ?? options.proposeOnly?.hasActive() ?? false;
	if (proposeOnlyActive) {
		return {
			...baseInfo,
			status: "kept",
			...(diffStat ? { diffStat } : {}),
		};
	}

	const mainHead = vcs.head();
	const mainDirtyFiles = vcs.dirtyFiles();
	const workerChangedFiles = vcs.changedFiles(baseHead, workerTip);

	// Check 1: never stomp dirty or untracked files in the main checkout that overlap with worker edits.
	const mainDirtySet = new Set(mainDirtyFiles);
	const dirtyCollisions = workerChangedFiles.filter((file) => mainDirtySet.has(file));
	if (dirtyCollisions.length > 0) {
		return {
			...baseInfo,
			status: "conflict",
			conflictFiles: dirtyCollisions,
			...(diffStat ? { diffStat } : {}),
		};
	}

	// Check 2: 3-way merge-tree check against current main HEAD using baseHead as merge-base.
	const merged = vcs.mergeTree(mainHead, workerTip, baseHead);
	if (!merged.clean) {
		return {
			...baseInfo,
			status: "conflict",
			conflictFiles: merged.conflicts,
			...(diffStat ? { diffStat } : {}),
		};
	}

	// Check 3: ignored-file collision check in main checkout.
	const ignoredHits = vcs.ignoredCollisions(mainHead, merged.tree);
	if (ignoredHits.length > 0) {
		return {
			...baseInfo,
			status: "conflict",
			conflictFiles: ignoredHits,
			...(diffStat ? { diffStat } : {}),
		};
	}

	// Conflict-free landing!
	// If the worker explicitly committed commits (with no extra dirty snapshot) and main is clean at baseHead on a branch,
	// fast-forward cleanly to preserve commit history; otherwise apply the 3-way merged diff to the main working tree.
	if (workerMadeCommits && !worktreeDirtyBeforeSnapshot && mainDirtyFiles.length === 0 && mainHead === baseHead && vcs.currentBranch() !== null) {
		try {
			vcs.fastForward(workerTip);
			cleanupWorkerWorktree(lease);
			return {
				...baseInfo,
				status: "merged",
				...(diffStat ? { diffStat } : {}),
			};
		} catch {
			// Fall back to safe patch check/apply below or keep as conflict if unable to land.
		}
	}

	if (!vcs.applyDiff(mainHead, merged.tree, { checkOnly: true })) {
		return {
			...baseInfo,
			status: "conflict",
			conflictFiles: workerChangedFiles,
			...(diffStat ? { diffStat } : {}),
		};
	}

	try {
		vcs.applyDiff(mainHead, merged.tree);
	} catch {
		return {
			...baseInfo,
			status: "conflict",
			conflictFiles: workerChangedFiles,
			...(diffStat ? { diffStat } : {}),
		};
	}

	cleanupWorkerWorktree(lease);
	return {
		...baseInfo,
		status: "merged",
		...(diffStat ? { diffStat } : {}),
	};
}
