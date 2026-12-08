import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { runPaths, worktreePath } from "../run/paths.ts";
import type { Vcs } from "../types.ts";

export const POOL_SLOT = /^(?:ro-[0-9a-f]{12,64}|rw-\d+)$/;

interface WorktreeLease { readonly path: string; release(): void }
interface ReadOnlyState { commit: string; refCount: number }

const readOnlyLeases = new Map<string, ReadOnlyState>();
const activeWriteSlots = new Map<string, Set<number>>();
const readOnlySlot = (commit: string) => `ro-${commit.slice(0, 12)}`;
const writeSlot = (slot: number) => `rw-${slot}`;
const quarantineMarker = (path: string) => `${path}.quarantined`;
const isQuarantined = (path: string) => existsSync(quarantineMarker(path));
const safeRemove = (vcs: Vcs, path: string) => { try { vcs.removeWorktree(path); } catch {} };

function recreateWorktree(vcs: Vcs, path: string, commit: string): void {
	if (!existsSync(path)) {
		try { vcs.addWorktree(path, commit); return; } catch {}
	}
	safeRemove(vcs, path);
	vcs.addWorktree(path, commit);
}

export function resetOrRecreateWorktree(vcs: Vcs, path: string, commit: string): void {
	if (existsSync(path) && vcs.resetWorktree) {
		try { vcs.resetWorktree(path, commit); return; } catch {}
	}
	recreateWorktree(vcs, path, commit);
}

function healOrRemove(vcs: Vcs, path: string, commit: string): void {
	try { resetOrRecreateWorktree(vcs, path, commit); } catch { safeRemove(vcs, path); }
}

function isCleanWorktreeAt(vcs: Vcs, path: string, commit?: string): boolean {
	if (!existsSync(path)) return false;
	try {
		const head = vcs.worktreeHead(path);
		return (commit === undefined || head === commit) && vcs.isClean(path);
	} catch { return false; }
}

function makeReadOnlyLease(vcs: Vcs, path: string, state: ReadOnlyState): WorktreeLease {
	let released = false;
	return {
		path,
		release() {
			if (released) return;
			released = true;
			state.refCount = Math.max(0, state.refCount - 1);
			if (state.refCount === 0 && existsSync(path) && !isCleanWorktreeAt(vcs, path, state.commit)) healOrRemove(vcs, path, state.commit);
		},
	};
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
		readOnlyLeases.set(path, state = { commit: sha, refCount: 1 });
	} else {
		if (!existsSync(path)) recreateWorktree(vcs, path, sha);
		state.refCount++;
	}
	return makeReadOnlyLease(vcs, path, state);
}

export function acquireWriteWorktree(vcs: Vcs, runId: string, base: string): WorktreeLease & { readonly slot: number; quarantine(note: string): void } {
	const sha = vcs.resolve(base), dir = runPaths(vcs.commonDir(), runId).worktrees;
	let active = activeWriteSlots.get(dir);
	if (!active) activeWriteSlots.set(dir, active = new Set());
	let slot = 0;
	while (active.has(slot) || isQuarantined(join(dir, writeSlot(slot)))) slot++;
	active.add(slot);
	const path = worktreePath(vcs.commonDir(), runId, writeSlot(slot));
	const free = () => { active.delete(slot); if (active.size === 0) activeWriteSlots.delete(dir); };
	try {
		if (existsSync(path)) resetOrRecreateWorktree(vcs, path, sha);
		else recreateWorktree(vcs, path, sha);
	} catch (error) {
		free();
		throw error;
	}
	let released = false;
	return {
		path, slot,
		quarantine(note) {
			if (released) throw new Error(`write slot ${path} was already released`);
			released = true;
			try { writeFileSync(quarantineMarker(path), `${note}\n`); } finally { free(); }
		},
		release() {
			if (released) return;
			released = true;
			try { if (existsSync(path) && !isCleanWorktreeAt(vcs, path)) healOrRemove(vcs, path, sha); } finally { free(); }
		},
	};
}

export function healRunWorktrees(vcs: Vcs, runId: string): void {
	const commonDir = vcs.commonDir(), dir = runPaths(commonDir, runId).worktrees;
	if (!existsSync(dir)) return;
	for (const slot of readdirSync(dir)) {
		let path: string;
		try { path = worktreePath(commonDir, runId, slot); } catch { continue; }
		if (slot.startsWith("step-")) { safeRemove(vcs, path); continue; }
		if (!POOL_SLOT.test(slot) || isQuarantined(path)) continue;
		try {
			const head = vcs.worktreeHead(path);
			if (slot.startsWith("ro-") && !head.startsWith(slot.slice(3))) vcs.removeWorktree(path);
			else if (!vcs.isClean(path)) resetOrRecreateWorktree(vcs, path, head);
		} catch { safeRemove(vcs, path); }
	}
}

export function clearRunWorktreeState(commonDir: string, runId: string): void {
	const dir = runPaths(commonDir, runId).worktrees;
	activeWriteSlots.delete(dir);
	const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
	for (const [key, state] of readOnlyLeases) if (key.startsWith(prefix) && state.refCount === 0) readOnlyLeases.delete(key);
}

export function releaseRunPoolWorktrees(vcs: Vcs, runId: string): void {
	const commonDir = vcs.commonDir(), dir = runPaths(commonDir, runId).worktrees;
	if (existsSync(dir)) {
		for (const slot of readdirSync(dir)) {
			if (!POOL_SLOT.test(slot)) continue;
			const path = worktreePath(commonDir, runId, slot);
			if (!isQuarantined(path)) safeRemove(vcs, path);
		}
	}
	clearRunWorktreeState(commonDir, runId);
}
