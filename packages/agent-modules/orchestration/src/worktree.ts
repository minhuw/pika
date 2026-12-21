/**
 * worktree.ts — Unified Git Worktree Pool under `<git-common-dir>/herder/worktrees/`.
 *
 * Serves BOTH:
 * 1. Herder pooled read-only (`ro-<sha12>`) and read-write (`rw-<n>`) worktree leases with quarantine support.
 * 2. Isolated Agent / Swarm worker worktrees (`workers/<workerId>` on branch `pika/worker/<workerId>`)
 *    with conflict-free auto-land into the main worktree and safe conflict/dirty preservation.
 */
import { access, readdir, writeFile } from "node:fs/promises";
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

async function pathExists(target: string): Promise<boolean> {
	try {
		await access(target);
		return true;
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// 1. Herder Pooled Worktrees (`ro-<sha12>` & `rw-<n>`)

export interface WorktreeLease {
	readonly path: string;
	release(): Promise<void>;
}

export interface WriteWorktreeLease extends WorktreeLease {
	readonly slot: number;
	quarantine(note: string): Promise<void>;
}

interface ReadOnlyState {
	commit: string;
	refCount: number;
	ready: Promise<void>;
	pendingRelease: Promise<void>;
}

const readOnlyLeases = new Map<string, ReadOnlyState>();
const activeWriteSlots = new Map<string, Set<number>>();
const readOnlySlot = (commit: string) => `ro-${commit.slice(0, 12)}`;
const writeSlot = (slot: number) => `rw-${slot}`;
const quarantineMarker = (targetPath: string) => `${targetPath}.quarantined`;
const isQuarantined = (targetPath: string) => pathExists(quarantineMarker(targetPath));

async function safeRemove(vcs: Vcs, targetPath: string): Promise<void> {
	try {
		await vcs.removeWorktree(targetPath);
	} catch {
		// Best-effort cleanup.
	}
}

async function recreateWorktree(vcs: Vcs, targetPath: string, commit: string): Promise<void> {
	if (!(await pathExists(targetPath))) {
		try {
			await vcs.addWorktree(targetPath, commit);
			return;
		} catch {
			// Fall through to clean removal + retry.
		}
	}
	await safeRemove(vcs, targetPath);
	await vcs.addWorktree(targetPath, commit);
}

export async function resetOrRecreateWorktree(vcs: Vcs, targetPath: string, commit: string): Promise<void> {
	if (await pathExists(targetPath)) {
		try {
			await vcs.resetWorktree(targetPath, commit);
			return;
		} catch {
			// Fall through to recreate.
		}
	}
	await recreateWorktree(vcs, targetPath, commit);
}

async function healOrRemove(vcs: Vcs, targetPath: string, commit: string): Promise<void> {
	try {
		await resetOrRecreateWorktree(vcs, targetPath, commit);
	} catch {
		await safeRemove(vcs, targetPath);
	}
}

async function isCleanWorktreeAt(vcs: Vcs, targetPath: string, commit?: string): Promise<boolean> {
	if (!(await pathExists(targetPath))) return false;
	try {
		const head = await vcs.worktreeHead(targetPath);
		return (commit === undefined || head === commit) && (await vcs.isClean(targetPath));
	} catch {
		return false;
	}
}

export async function acquireReadOnlyWorktree(vcs: Vcs, runId: string, commit: string): Promise<WorktreeLease> {
	const sha = await vcs.resolve(commit);
	let targetPath = worktreePath(vcs.commonDir(), runId, readOnlySlot(sha));
	let state = readOnlyLeases.get(targetPath);
	if (state && state.refCount > 0 && state.commit !== sha) {
		targetPath = worktreePath(vcs.commonDir(), runId, `ro-${sha}`);
		state = readOnlyLeases.get(targetPath);
	}

	if (!state || state.refCount === 0) {
		const prevRelease = state?.pendingRelease ?? Promise.resolve();
		const ready = prevRelease.then(async () => {
			if (!(await pathExists(targetPath))) await recreateWorktree(vcs, targetPath, sha);
			else if (!(await isCleanWorktreeAt(vcs, targetPath, sha))) await resetOrRecreateWorktree(vcs, targetPath, sha);
		});
		state = { commit: sha, refCount: 1, ready, pendingRelease: Promise.resolve() };
		readOnlyLeases.set(targetPath, state);
		try {
			await ready;
		} catch (error) {
			state.refCount = Math.max(0, state.refCount - 1);
			if (state.refCount === 0 && readOnlyLeases.get(targetPath) === state) {
				readOnlyLeases.delete(targetPath);
			}
			throw error;
		}
	} else {
		state.refCount++;
		try {
			await state.ready;
			if (!(await pathExists(targetPath))) {
				const rebuild = recreateWorktree(vcs, targetPath, sha);
				state.ready = rebuild;
				await rebuild;
			}
		} catch (error) {
			state.refCount = Math.max(0, state.refCount - 1);
			throw error;
		}
	}

	const boundState = state;
	let released = false;
	return {
		path: targetPath,
		async release() {
			if (released) return;
			released = true;
			boundState.refCount = Math.max(0, boundState.refCount - 1);
			if (boundState.refCount === 0) {
				const heal = (async () => {
					if ((await pathExists(targetPath)) && !(await isCleanWorktreeAt(vcs, targetPath, boundState.commit))) {
						await healOrRemove(vcs, targetPath, boundState.commit);
					}
				})();
				boundState.pendingRelease = heal.catch(() => {});
				await heal;
			}
		},
	};
}

export async function acquireWriteWorktree(vcs: Vcs, runId: string, base: string): Promise<WriteWorktreeLease> {
	const sha = await vcs.resolve(base);
	const dir = runWorktreesDir(vcs.commonDir(), runId);
	let active = activeWriteSlots.get(dir);
	if (!active) {
		active = new Set();
		activeWriteSlots.set(dir, active);
	}
	let slot = 0;
	for (;;) {
		if (active.has(slot)) {
			slot++;
			continue;
		}
		if (await isQuarantined(join(dir, writeSlot(slot)))) {
			slot++;
			continue;
		}
		if (active.has(slot)) {
			slot++;
			continue;
		}
		active.add(slot);
		break;
	}
	const targetPath = worktreePath(vcs.commonDir(), runId, writeSlot(slot));
	const free = () => {
		active.delete(slot);
		if (active.size === 0) activeWriteSlots.delete(dir);
	};
	try {
		if (await pathExists(targetPath)) await resetOrRecreateWorktree(vcs, targetPath, sha);
		else await recreateWorktree(vcs, targetPath, sha);
	} catch (error) {
		free();
		throw error;
	}
	let released = false;
	return {
		path: targetPath,
		slot,
		async quarantine(note) {
			if (released) throw new Error(`write slot ${targetPath} was already released`);
			released = true;
			try {
				await writeFile(quarantineMarker(targetPath), `${note}\n`);
			} finally {
				free();
			}
		},
		async release() {
			if (released) return;
			released = true;
			try {
				if ((await pathExists(targetPath)) && !(await isCleanWorktreeAt(vcs, targetPath))) {
					await healOrRemove(vcs, targetPath, sha);
				}
			} finally {
				free();
			}
		},
	};
}

export async function healRunWorktrees(vcs: Vcs, runId: string): Promise<void> {
	const commonDir = vcs.commonDir();
	const dir = runWorktreesDir(commonDir, runId);
	let slots: string[];
	try {
		slots = await readdir(dir);
	} catch {
		return;
	}
	for (const slot of slots) {
		let targetPath: string;
		try {
			targetPath = worktreePath(commonDir, runId, slot);
		} catch {
			continue;
		}
		if (!POOL_SLOT.test(slot) || (await isQuarantined(targetPath))) continue;
		try {
			const head = await vcs.worktreeHead(targetPath);
			if (slot.startsWith("ro-") && !head.startsWith(slot.slice(3))) await vcs.removeWorktree(targetPath);
			else if (!(await vcs.isClean(targetPath))) await resetOrRecreateWorktree(vcs, targetPath, head);
		} catch {
			await safeRemove(vcs, targetPath);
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

export async function releaseRunPoolWorktrees(vcs: Vcs, runId: string): Promise<void> {
	const commonDir = vcs.commonDir();
	const dir = runWorktreesDir(commonDir, runId);
	let slots: string[] = [];
	try {
		slots = await readdir(dir);
	} catch {
		// No worktrees dir to release.
	}
	for (const slot of slots) {
		if (!POOL_SLOT.test(slot)) continue;
		const targetPath = worktreePath(commonDir, runId, slot);
		if (!(await isQuarantined(targetPath))) await safeRemove(vcs, targetPath);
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

export async function acquireWorkerWorktree(repoCwd: string, workerId: string): Promise<WorkerWorktreeLease> {
	const vcs = await openVcs(repoCwd);
	const baseHead = await vcs.head();
	const safe = workerId.replace(WORKER_ID_SAFE_RE, "-").slice(0, 64) || "worker";
	const branch = workerWorktreeBranch(workerId);
	const targetPath = join(herderWorktreesRoot(vcs.commonDir()), "workers", safe);
	if (await pathExists(targetPath)) await safeRemove(vcs, targetPath);
	await vcs.addWorktree(targetPath, baseHead, branch);
	return { vcs, path: targetPath, branch, baseHead, workerId };
}

async function cleanupWorkerWorktree(lease: WorkerWorktreeLease): Promise<void> {
	await safeRemove(lease.vcs, lease.path);
	try {
		await lease.vcs.deleteBranch(lease.branch);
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
export async function finalizeWorkerWorktree(
	lease: WorkerWorktreeLease,
	options: FinalizeWorkerWorktreeOptions,
): Promise<OrchestrationWorkerWorktree> {
	const { vcs, path: targetPath, branch, baseHead, workerId } = lease;
	const baseInfo = { path: targetPath, branch, baseHead };

	if (!(await pathExists(targetPath))) {
		try {
			await vcs.deleteBranch(branch);
		} catch {}
		return { ...baseInfo, status: "cleaned" };
	}

	const headBeforeSnapshot = await vcs.worktreeHead(targetPath);
	const workerMadeCommits = headBeforeSnapshot !== baseHead;
	const worktreeDirtyBeforeSnapshot = !(await vcs.isClean(targetPath));

	// Capture any uncommitted/untracked changes on the worker branch so diffs & 3-way merges see everything.
	let workerTip = headBeforeSnapshot;
	if (worktreeDirtyBeforeSnapshot) {
		const snap = await vcs.snapshot(targetPath, `worker(${workerId}): capture worktree changes`);
		if (snap) workerTip = snap;
	}

	const [tipTree, baseTree] = await Promise.all([vcs.treeOf(workerTip), vcs.treeOf(baseHead)]);
	const hasTreeChanges = tipTree !== baseTree;
	if (!hasTreeChanges && !workerMadeCommits) {
		await cleanupWorkerWorktree(lease);
		return { ...baseInfo, status: "cleaned" };
	}

	const diffStat = (await vcs.diffStat(`${baseHead}..${workerTip}`)).trim() || undefined;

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

	const [mainHead, mainClean, workerChangedFiles] = await Promise.all([
		vcs.head(),
		vcs.isClean(),
		vcs.changedFiles(baseHead, workerTip),
	]);

	// Check 1: never stomp dirty or untracked files in the main checkout that overlap with worker edits.
	if (!mainClean && workerChangedFiles.length > 0) {
		const mainDirtyCandidates = await vcs.dirtyFiles(undefined, workerChangedFiles);
		const mainDirtySet = new Set(mainDirtyCandidates);
		const dirtyCollisions = workerChangedFiles.filter((file) => mainDirtySet.has(file));
		if (dirtyCollisions.length > 0) {
			return {
				...baseInfo,
				status: "conflict",
				conflictFiles: dirtyCollisions,
				...(diffStat ? { diffStat } : {}),
			};
		}
	}

	// Check 2: 3-way merge-tree check against current main HEAD using baseHead as merge-base.
	const merged = await vcs.mergeTree(mainHead, workerTip, baseHead);
	if (!merged.clean) {
		return {
			...baseInfo,
			status: "conflict",
			conflictFiles: merged.conflicts,
			...(diffStat ? { diffStat } : {}),
		};
	}

	// Check 3: ignored-file collision check in main checkout.
	const ignoredHits = await vcs.ignoredCollisions(mainHead, merged.tree);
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
	// fast-forward cleanly to preserve commit history; otherwise stream the 3-way merged diff once into git apply.
	if (workerMadeCommits && !worktreeDirtyBeforeSnapshot && mainClean && mainHead === baseHead && (await vcs.currentBranch()) !== null) {
		try {
			await vcs.fastForward(workerTip);
			await cleanupWorkerWorktree(lease);
			return {
				...baseInfo,
				status: "merged",
				...(diffStat ? { diffStat } : {}),
			};
		} catch {
			// Fall back to safe streaming patch apply below or keep as conflict if unable to land.
		}
	}

	try {
		await vcs.applyDiff(mainHead, merged.tree);
	} catch {
		return {
			...baseInfo,
			status: "conflict",
			conflictFiles: workerChangedFiles,
			...(diffStat ? { diffStat } : {}),
		};
	}

	await cleanupWorkerWorktree(lease);
	return {
		...baseInfo,
		status: "merged",
		...(diffStat ? { diffStat } : {}),
	};
}
