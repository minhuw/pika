/**
 * worktree.ts — Async git worktree isolation for agents (via `pi.exec`).
 */

import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { errorMessage } from "./internal-helpers.js";

export interface WorktreeInfo {
	path: string;
	branch: string;
	baseSha: string;
	workPath: string;
}

let worktreeIsolationEnabled = true;

export function setWorktreeIsolationEnabled(enabled: boolean): void {
	worktreeIsolationEnabled = enabled;
}

export function isWorktreeIsolationEnabled(): boolean {
	return worktreeIsolationEnabled;
}

export interface WorktreeCleanupResult {
	hasChanges: boolean;
	branch?: string;
	path?: string;
	error?: string;
}

async function git(pi: ExtensionAPI, cwd: string, args: string[], timeout: number): Promise<string> {
	const result = await pi.exec("git", args, { cwd, timeout });
	if (result.killed || result.code !== 0) {
		throw new Error(result.stderr.trim() || `git ${args.join(" ")} failed (exit ${result.code})`);
	}
	return result.stdout.trim();
}

/** Create a detached temporary git worktree at HEAD, or undefined if unavailable. */
export async function createWorktree(pi: ExtensionAPI, cwd: string, agentId: string): Promise<WorktreeInfo | undefined> {
	let baseSha: string;
	let subdir: string;
	try {
		await git(pi, cwd, ["rev-parse", "--is-inside-work-tree"], 5000);
		baseSha = await git(pi, cwd, ["rev-parse", "HEAD"], 5000);
		const topLevel = await git(pi, cwd, ["rev-parse", "--show-toplevel"], 5000);
		subdir = relative(realpathSync(topLevel), realpathSync(cwd));
	} catch {
		return undefined;
	}

	const branch = `pi-agent-${agentId}`;
	const worktreePath = join(tmpdir(), `pi-agent-${agentId}-${randomUUID().slice(0, 8)}`);
	try {
		await git(pi, cwd, ["worktree", "add", "--detach", worktreePath, "HEAD"], 30000);
		return { path: worktreePath, branch, baseSha, workPath: subdir ? join(worktreePath, subdir) : worktreePath };
	} catch {
		return undefined;
	}
}

/** Clean up a worktree: delete if unchanged, commit & branch if changed, or preserve on error. */
export async function cleanupWorktree(
	pi: ExtensionAPI,
	cwd: string,
	worktree: WorktreeInfo,
	agentDescription: string,
): Promise<WorktreeCleanupResult> {
	if (!existsSync(worktree.path)) return { hasChanges: false };

	try {
		const status = await git(pi, worktree.path, ["status", "--porcelain"], 10000);
		if (status) {
			await git(pi, worktree.path, ["add", "-A"], 10000);
			await git(pi, worktree.path, ["commit", "--no-verify", "--no-gpg-sign", "-m", `pi-agent: ${agentDescription.slice(0, 200)}`], 10000);
		} else if ((await git(pi, worktree.path, ["rev-parse", "HEAD"], 5000)) === worktree.baseSha) {
			await removeWorktree(pi, cwd, worktree.path);
			return { hasChanges: false };
		}

		const head = await git(pi, worktree.path, ["rev-parse", "HEAD"], 5000);
		let branchName = worktree.branch;
		try {
			await git(pi, worktree.path, ["branch", branchName], 5000);
		} catch {
			branchName = `${worktree.branch}-${Date.now()}`;
			await git(pi, worktree.path, ["branch", branchName], 5000);
		}
		const branchSha = await git(pi, worktree.path, ["rev-parse", "--verify", `refs/heads/${branchName}^{commit}`], 5000);
		if (branchSha !== head) throw new Error(`branch ${branchName} points at ${branchSha}, not the worktree's commit ${head}`);

		worktree.branch = branchName;
		await removeWorktree(pi, cwd, worktree.path);
		return { hasChanges: true, branch: worktree.branch, path: worktree.path };
	} catch (err) {
		return { hasChanges: true, path: worktree.path, error: errorMessage(err) };
	}
}

async function removeWorktree(pi: ExtensionAPI, cwd: string, worktreePath: string): Promise<void> {
	try {
		await git(pi, cwd, ["worktree", "remove", "--force", worktreePath], 10000);
	} catch {
		await pruneWorktrees(pi, cwd);
	}
}

export async function pruneWorktrees(pi: ExtensionAPI, cwd: string): Promise<void> {
	try {
		await git(pi, cwd, ["worktree", "prune"], 5000);
	} catch {
		/* ignore */
	}
}
