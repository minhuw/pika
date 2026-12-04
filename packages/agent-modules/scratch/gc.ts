import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { rm } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { legacyWorkspacesDir, resolveCanonicalPath, scratchDir } from "./policy.ts";
import {
	hasAnyScratchRoot,
	inspectScratchSafety,
	pruneLegacyRegistryPaths,
	pruneProjectsIndex,
	readRegistry,
	readRegistryState,
	recordScratchSweep,
	releaseScratch,
	setScratchPin,
	syncScratchDirs,
	withRegistryLock,
	writeRegistry,
	type ScratchEntry,
	type ScratchSafetyReport,
	type ScratchSafetyStatus,
} from "./registry.ts";

const execFileAsync = promisify(execFile);

export interface GcOptions {
	cwd: string;
	agentDir?: string;
	allProjects?: boolean;
	dryRun?: boolean;
	activeSessionIds?: ReadonlySet<string>;
	now?: number;
	checkPid?: boolean;
	confirmReview?: (report: ScratchSafetyReport) => Promise<"remove" | "pin" | "skip">;
}

export interface GcResult {
	removed: ScratchSafetyReport[];
	kept: ScratchSafetyReport[];
	pinned: ScratchSafetyReport[];
	prunedProjects: string[];
	dryRun: boolean;
}

/**
 * Garbage collection removes only an entry directly under `<cwd>/.pi/scratch/` or legacy `<cwd>/.pi/workspaces/`
 * that is not a symbolic link, so a symlinked, stale, or hand-edited registry path cannot redirect removal elsewhere.
 */
function isRemovableScratchPath(projectCwd: string, entryPath: string): boolean {
	const canonicalRoot = resolveCanonicalPath(scratchDir(projectCwd));
	const legacyRoot = resolveCanonicalPath(legacyWorkspacesDir(projectCwd));
	const parent = path.dirname(entryPath);
	return (parent === canonicalRoot || parent === legacyRoot) && resolveCanonicalPath(entryPath) === entryPath;
}

export async function removeScratchDirectory(projectCwd: string, report: ScratchSafetyReport): Promise<void> {
	if (!isRemovableScratchPath(projectCwd, report.entry.path)) {
		throw new Error(
			`Refusing to remove "${report.entry.path}": it is not a scratch directory in ${scratchDir(projectCwd)} or ${legacyWorkspacesDir(projectCwd)}.`,
		);
	}

	if (report.isWorktree && report.worktreeMainRepo) {
		try {
			await execFileAsync(
				"git",
				["-C", report.worktreeMainRepo, "worktree", "remove", "--force", report.entry.path],
				{ encoding: "utf8" },
			);
		} catch {
			// Fall back to recursive directory removal + git worktree prune below.
		}
		if (fs.existsSync(report.entry.path)) {
			await rm(report.entry.path, { recursive: true, force: true });
		}
		try {
			await execFileAsync("git", ["-C", report.worktreeMainRepo, "worktree", "prune"], {
				encoding: "utf8",
			});
		} catch {
			// Ignore prune errors if main repo is gone.
		}
		return;
	}

	await rm(report.entry.path, { recursive: true, force: true });
}

export async function runScratchGc(options: GcOptions): Promise<GcResult> {
	const dryRun = options.dryRun === true;
	const removed: ScratchSafetyReport[] = [];
	const kept: ScratchSafetyReport[] = [];
	const pinned: ScratchSafetyReport[] = [];
	let prunedProjects: string[] = [];

	const projectCwds = new Set<string>([resolveCanonicalPath(options.cwd)]);
	if (options.allProjects) {
		const pruned = await pruneProjectsIndex(options.agentDir);
		prunedProjects = pruned.removed;
		for (const keptProject of pruned.kept) {
			projectCwds.add(resolveCanonicalPath(keptProject));
		}
	}

	for (const projectCwd of projectCwds) {
		if (!hasAnyScratchRoot(projectCwd)) {
			continue;
		}
		const entries = await syncScratchDirs(
			projectCwd,
			options.now !== undefined ? new Date(options.now) : undefined,
			options.agentDir,
		);
		const removedPaths = new Set<string>();

		for (const entry of entries) {
			const report = await inspectScratchSafety(entry, {
				activeSessionIds: options.activeSessionIds,
				now: options.now,
				checkPid: options.checkPid,
			});

			// A path that removal refuses is never reported as removed or offered for removal.
			if (!isRemovableScratchPath(projectCwd, entry.path)) {
				kept.push(report);
				continue;
			}

			if (report.status === "SAFE") {
				if (!dryRun) {
					await removeScratchDirectory(projectCwd, report);
					removedPaths.add(entry.path);
				}
				removed.push(report);
				continue;
			}

			if (report.status === "REVIEW") {
				if (!dryRun && options.confirmReview) {
					const decision = await options.confirmReview(report);
					if (decision === "remove") {
						await removeScratchDirectory(projectCwd, report);
						removedPaths.add(entry.path);
						removed.push(report);
						continue;
					}
					if (decision === "pin") {
						const updatedEntry = await setScratchPin(projectCwd, entry.name, true, options.agentDir, entry.path);
						const pinnedReport: ScratchSafetyReport = {
							...report,
							entry: updatedEntry ?? { ...entry, pinned: true },
							status: "PINNED",
							reasons: ["pinned"],
						};
						pinned.push(pinnedReport);
						kept.push(pinnedReport);
						continue;
					}
				}
				kept.push(report);
				continue;
			}

			// PINNED or ACTIVE
			kept.push(report);
		}

		if (!dryRun && removedPaths.size > 0) {
			await withRegistryLock(projectCwd, async () => {
				const current = await readRegistry(projectCwd);
				const remaining = current.filter((item) => !removedPaths.has(item.path));
				await writeRegistry(projectCwd, remaining, options.agentDir);
				await pruneLegacyRegistryPaths(projectCwd, removedPaths);
			});
		}
	}

	return {
		removed,
		kept,
		pinned,
		prunedProjects,
		dryRun,
	};
}

export interface ReleaseOutcome {
	entry: ScratchEntry;
	report: ScratchSafetyReport;
	removed: boolean;
}

/** Marks `name` released, then removes it when it is SAFE; otherwise keeps it and reports why. */
export async function releaseAndCollectScratch(options: {
	cwd: string;
	name: string;
	sessionId?: string;
	agentDir?: string;
	activeSessionIds?: ReadonlySet<string>;
	now?: number;
	checkPid?: boolean;
}): Promise<ReleaseOutcome | undefined> {
	const projectCwd = resolveCanonicalPath(options.cwd);
	const entry = await releaseScratch(
		projectCwd,
		options.name,
		options.now !== undefined ? new Date(options.now) : undefined,
		options.agentDir,
		{
			sessionId: options.sessionId,
			activeSessionIds: options.activeSessionIds,
			checkPid: options.checkPid,
		},
	);
	if (!entry) return undefined;
	const report = await inspectScratchSafety(entry, {
		activeSessionIds: options.activeSessionIds,
		now: options.now,
		checkPid: options.checkPid,
	});
	if (report.status !== "SAFE") {
		return { entry, report, removed: false };
	}
	await removeScratchDirectory(projectCwd, report);
	await withRegistryLock(projectCwd, async () => {
		const removedPaths = new Set([entry.path]);
		const remaining = (await readRegistry(projectCwd)).filter((item) => !removedPaths.has(item.path));
		await writeRegistry(projectCwd, remaining, options.agentDir);
		await pruneLegacyRegistryPaths(projectCwd, removedPaths);
	});
	return { entry, report, removed: true };
}

export type GcStatusCounts = Record<ScratchSafetyStatus, number>;

/** Status counts and freed bytes of a GC run; `pinned` repeats entries of `kept`, so it is not counted again. */
export function summarizeGc(result: GcResult): { counts: GcStatusCounts; bytesFreed: number; reviewBytes: number } {
	const counts: GcStatusCounts = { PINNED: 0, ACTIVE: 0, SAFE: 0, REVIEW: 0 };
	for (const report of [...result.removed, ...result.kept]) {
		counts[report.status] += 1;
	}
	const bytesFreed = result.removed.reduce((sum, report) => sum + report.sizeBytes, 0);
	const reviewBytes = result.kept
		.filter((report) => report.status === "REVIEW")
		.reduce((sum, report) => sum + report.sizeBytes, 0);
	return { counts, bytesFreed, reviewBytes };
}

export interface ScheduledSweepOutcome {
	result: GcResult;
	durationMs: number;
}

/**
 * The automatic sweep: at most once per `intervalMs` per project, removes SAFE scratch directories and never REVIEW ones.
 * Returns undefined when the project was swept within the interval. The stamp is written only after a sweep succeeds.
 */
export async function runScheduledSweep(options: {
	cwd: string;
	intervalMs: number;
	agentDir?: string;
	activeSessionIds?: ReadonlySet<string>;
	now?: number;
}): Promise<ScheduledSweepOutcome | undefined> {
	const projectCwd = resolveCanonicalPath(options.cwd);
	const now = options.now ?? Date.now();
	const { lastSweepAt } = await readRegistryState(projectCwd);
	const last = lastSweepAt !== undefined ? Date.parse(lastSweepAt) : Number.NaN;
	if (Number.isFinite(last) && now - last < options.intervalMs) {
		return undefined;
	}
	const started = Date.now();
	const result = await runScratchGc({
		cwd: projectCwd,
		agentDir: options.agentDir,
		activeSessionIds: options.activeSessionIds,
		now: options.now,
	});
	await recordScratchSweep(projectCwd, new Date(now));
	return { result, durationMs: Date.now() - started };
}
