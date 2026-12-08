import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	cleanupWorktree,
	createWorktree,
	isWorktreeIsolationEnabled,
	pruneWorktrees,
	setWorktreeIsolationEnabled,
} from "../src/worktree.js";
import { createTempDirs, gitExec, initGitRepo, makeExecPi, writeFiles } from "./helpers/suite-b-fixtures.js";

const failingPi = (match: (args: string[]) => boolean, failure: { code: number; killed: boolean }): ExtensionAPI =>
	makeExecPi((_cmd, args) => (match(args) ? { stdout: "", stderr: "boom", ...failure } : undefined));

const safeGit = (cwd: string, args: string[]) => {
	try {
		gitExec(cwd, args);
	} catch {}
};

describe("worktree", () => {
	const temps = createTempDirs("pi-wt-");
	let repoDir: string;
	let pi: ExtensionAPI;

	const rmWt = (path: string) => safeGit(repoDir, ["worktree", "remove", "--force", path]);
	const rmBranch = (branch: string) => safeGit(repoDir, ["branch", "-D", branch]);

	beforeEach(() => {
		repoDir = temps.track(initGitRepo({ prefix: "pi-wt-test-" }));
		pi = makeExecPi();
	});

	afterEach(async () => {
		try {
			await pruneWorktrees(pi, repoDir);
		} catch {}
		temps.cleanup();
	});

	describe("createWorktree", () => {
		it("creates worktree in tmpdir, uses unique paths, and preserves subdirectory scoping", async () => {
			const wt = (await createWorktree(pi, repoDir, "test-id-1"))!;
			expect(wt).toBeDefined();
			expect(existsSync(wt.path)).toBe(true);
			expect(wt.branch).toBe("pi-agent-test-id-1");
			expect(wt.baseSha).toBe(gitExec(repoDir, ["rev-parse", "HEAD"]).trim());
			expect(wt.workPath).toBe(wt.path);
			expect(existsSync(join(wt.path, "README.md"))).toBe(true);

			const wt2 = (await createWorktree(pi, repoDir, "multi-2"))!;
			expect(wt2).toBeDefined();
			expect(wt.path).not.toBe(wt2.path);
			rmWt(wt.path);
			rmWt(wt2.path);

			writeFiles(repoDir, { "packages/api/index.ts": "export {}" });
			gitExec(repoDir, ["add", "-A"]);
			gitExec(repoDir, ["commit", "-m", "add package"]);
			const subWt = (await createWorktree(pi, join(repoDir, "packages", "api"), "subdir-wp"))!;
			expect(subWt.workPath).toBe(join(subWt.path, "packages", "api"));
			expect(existsSync(subWt.workPath)).toBe(true);
			rmWt(subWt.path);
		});

		it("returns undefined for non-git or commit-less directory", async () => {
			expect(await createWorktree(pi, temps.dir("pi-wt-nongit-"), "test-id-2")).toBeUndefined();
			const emptyRepo = temps.dir("pi-wt-empty-");
			gitExec(emptyRepo, ["init"]);
			expect(await createWorktree(pi, emptyRepo, "no-commits")).toBeUndefined();
		});

		it.each([
			["non-zero exit", (a: string[]) => a[0] === "worktree" && a[1] === "add", { code: 128, killed: false }, "add-fails"],
			["killed by timeout", (a: string[]) => a[0] === "rev-parse" && a[1] === "HEAD", { code: 0, killed: true }, "timed-out"],
		])("returns undefined when git fails (%s)", async (_label, match, failure, id) => {
			expect(await createWorktree(failingPi(match, failure), repoDir, id)).toBeUndefined();
		});

		it("creates worktrees concurrently without serializing git calls", async () => {
			const order: string[] = [];
			const tracking = makeExecPi(async (cmd, args, opts) => {
				order.push(`start:${args[0]}`);
				const res = await pi.exec(cmd, args, opts);
				order.push(`end:${args[0]}`);
				return res;
			});

			const [a, b] = await Promise.all([createWorktree(tracking, repoDir, "par-1"), createWorktree(tracking, repoDir, "par-2")]);
			expect(a).toBeDefined();
			expect(b).toBeDefined();
			expect(order.some((e, i) => e.startsWith("start:") && order[i + 1]?.startsWith("start:"))).toBe(true);
			rmWt(a!.path);
			rmWt(b!.path);
		});
	});

	describe("cleanupWorktree & pruneWorktrees", () => {
		it("removes clean worktree, handles vanished worktree, and prunes cleanly", async () => {
			const wt = (await createWorktree(pi, repoDir, "clean-1"))!;
			expect(await cleanupWorktree(pi, repoDir, wt, "test cleanup")).toEqual({ hasChanges: false });
			expect(existsSync(wt.path)).toBe(false);

			const gone = (await createWorktree(pi, repoDir, "gone-1"))!;
			rmSync(gone.path, { recursive: true, force: true });
			const res = await cleanupWorktree(pi, repoDir, gone, "already gone");
			expect(res.hasChanges).toBe(false);
			expect(res.branch).toBeUndefined();

			await expect(pruneWorktrees(pi, repoDir)).resolves.toBeUndefined();
			await expect(pruneWorktrees(pi, temps.dir("pi-wt-nongit-"))).resolves.toBeUndefined();
		});

		it("commits changes, creates branch, and truncates long commit messages", async () => {
			const wt = (await createWorktree(pi, repoDir, "dirty-1"))!;
			writeFileSync(join(wt.path, "new-file.txt"), "agent wrote this");
			const res = await cleanupWorktree(pi, repoDir, wt, "added new file");
			expect(res.hasChanges).toBe(true);
			expect(res.branch).toContain("pi-agent-dirty-1");
			expect(gitExec(repoDir, ["branch", "--list", res.branch!]).trim()).toContain(res.branch!);
			expect(gitExec(repoDir, ["log", "--oneline", "-1", res.branch!]).trim()).toContain("pi-agent: added new file");
			rmBranch(res.branch!);

			const wtLong = (await createWorktree(pi, repoDir, "long-msg"))!;
			writeFileSync(join(wtLong.path, "change.txt"), "something");
			const resLong = await cleanupWorktree(pi, repoDir, wtLong, "x".repeat(300));
			expect(resLong.hasChanges).toBe(true);
			expect(gitExec(repoDir, ["log", "--oneline", "-1", resLong.branch!]).trim().length).toBeLessThanOrEqual(220);
			rmBranch(resLong.branch!);
		});

		it("commits despite failing pre-commit hook (--no-verify) and failing gpgsign (--no-gpg-sign)", async () => {
			writeFileSync(join(repoDir, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
			const wt1 = (await createWorktree(pi, repoDir, "hooked-1"))!;
			writeFileSync(join(wt1.path, "hooked-file.txt"), "agent wrote this");
			const r1 = await cleanupWorktree(pi, repoDir, wt1, "hook should not block");
			expect(r1.hasChanges).toBe(true);
			expect(r1.branch).toBe("pi-agent-hooked-1");
			rmBranch(r1.branch!);

			gitExec(repoDir, ["config", "commit.gpgsign", "true"]);
			gitExec(repoDir, ["config", "gpg.format", "openpgp"]);
			gitExec(repoDir, ["config", "gpg.program", "false"]);
			const wt2 = (await createWorktree(pi, repoDir, "gpg-1"))!;
			writeFileSync(join(wt2.path, "gpg-file.txt"), "agent wrote this");
			const r2 = await cleanupWorktree(pi, repoDir, wt2, "gpg should not block");
			expect(r2.error).toBeUndefined();
			expect(r2.hasChanges).toBe(true);
			expect(r2.branch).toBe("pi-agent-gpg-1");
			expect(existsSync(wt2.path)).toBe(false);
			expect(gitExec(repoDir, ["ls-tree", "--name-only", r2.branch!])).toContain("gpg-file.txt");
			rmBranch(r2.branch!);
		});

		it("creates branch when worktree is clean but HEAD moved, and avoids overwriting existing branch", async () => {
			const wt = (await createWorktree(pi, repoDir, "committed-1"))!;
			writeFileSync(join(wt.path, "committed-file.txt"), "agent committed this");
			gitExec(wt.path, ["add", "committed-file.txt"]);
			gitExec(wt.path, ["commit", "-m", "agent commit"]);
			const agentCommit = gitExec(wt.path, ["rev-parse", "HEAD"]).trim();

			const res = await cleanupWorktree(pi, repoDir, wt, "already committed");
			expect(res.hasChanges).toBe(true);
			expect(res.branch).toBe("pi-agent-committed-1");
			expect(gitExec(repoDir, ["rev-parse", res.branch!]).trim()).toBe(agentCommit);
			expect(existsSync(wt.path)).toBe(false);
			rmBranch(res.branch!);

			const wt1 = (await createWorktree(pi, repoDir, "conflict-1"))!;
			writeFileSync(join(wt1.path, "file1.txt"), "first run");
			const r1 = await cleanupWorktree(pi, repoDir, wt1, "first");
			expect(r1.branch).toBe("pi-agent-conflict-1");

			const wt2 = (await createWorktree(pi, repoDir, "conflict-1"))!;
			writeFileSync(join(wt2.path, "file2.txt"), "second run");
			const r2 = await cleanupWorktree(pi, repoDir, wt2, "second");
			expect(r2.hasChanges).toBe(true);
			expect(r2.branch).not.toBe("pi-agent-conflict-1");
			expect(r2.branch).toContain("pi-agent-conflict-1-");
			const branches = gitExec(repoDir, ["branch", "--list", "pi-agent-conflict-1*"]).trim();
			expect(branches).toContain("pi-agent-conflict-1");
			expect(branches).toContain(r2.branch!);
			rmBranch(r1.branch!);
			rmBranch(r2.branch!);
		});

		it("falls back to pruning when `git worktree remove` fails", async () => {
			const wt = (await createWorktree(pi, repoDir, "remove-fails"))!;
			const failing = failingPi((a) => a[0] === "worktree" && a[1] === "remove", { code: 1, killed: false });
			const res = await cleanupWorktree(failing, repoDir, wt, "removal fails");
			expect(res.hasChanges).toBe(false);
			expect(vi.mocked(failing.exec).mock.calls.some(([, a]) => a[0] === "worktree" && a[1] === "prune")).toBe(true);
			rmWt(wt.path);
		});
	});

	describe("cleanupWorktree — failure path", () => {
		it("keeps worktree and reports error when git cannot operate or commit/branch fails", async () => {
			const corrupt = (await createWorktree(pi, repoDir, "corrupt"))!;
			temps.track(corrupt.path);
			writeFileSync(join(corrupt.path, "work.txt"), "agent output");
			writeFileSync(join(corrupt.path, ".git"), "gitdir: /nonexistent/path/that/is/not/a/repo");
			const rCorrupt = await cleanupWorktree(pi, repoDir, corrupt, "corrupted agent");
			expect(rCorrupt).toMatchObject({ hasChanges: true, path: corrupt.path });
			expect(rCorrupt.branch).toBeUndefined();
			expect(rCorrupt.error).toBeTruthy();
			expect(existsSync(join(corrupt.path, "work.txt"))).toBe(true);

			const commitWt = (await createWorktree(pi, repoDir, "commit-fails"))!;
			temps.track(commitWt.path);
			writeFileSync(join(commitWt.path, "work.txt"), "agent output");
			const failCommit = failingPi((a) => a[0] === "commit", { code: 1, killed: false });
			expect(await cleanupWorktree(failCommit, repoDir, commitWt, "commit fails")).toEqual({
				hasChanges: true,
				path: commitWt.path,
				error: "boom",
			});
			expect(existsSync(join(commitWt.path, "work.txt"))).toBe(true);
			expect(vi.mocked(failCommit.exec).mock.calls.some(([, a]) => a[0] === "worktree" && a[1] === "remove")).toBe(false);

			const branchWt = (await createWorktree(pi, repoDir, "branch-fails"))!;
			temps.track(branchWt.path);
			writeFileSync(join(branchWt.path, "work.txt"), "agent output");
			const failBranch = failingPi((a) => a[0] === "branch", { code: 128, killed: false });
			const rBranch = await cleanupWorktree(failBranch, repoDir, branchWt, "branch fails");
			expect(rBranch).toEqual({ hasChanges: true, path: branchWt.path, error: "boom" });
			expect(rBranch.branch).toBeUndefined();
			expect(vi.mocked(failBranch.exec).mock.calls.filter(([, a]) => a[0] === "branch")).toHaveLength(2);
			expect(gitExec(branchWt.path, ["ls-tree", "--name-only", "HEAD"])).toContain("work.txt");
		});

		it("creates branch before removing worktree so commits remain reachable", async () => {
			const wt = (await createWorktree(pi, repoDir, "ordered"))!;
			writeFileSync(join(wt.path, "work.txt"), "agent output");
			const res = await cleanupWorktree(pi, repoDir, wt, "ordered agent");
			expect(res.hasChanges).toBe(true);
			expect(res.branch).toBeDefined();
			expect(gitExec(repoDir, ["branch", "--list", res.branch!])).toContain(res.branch!);
			expect(existsSync(wt.path)).toBe(false);
			expect(gitExec(repoDir, ["ls-tree", "--name-only", res.branch!])).toContain("work.txt");
		});
	});
});

describe("worktree isolation switch", () => {
	const temps = createTempDirs("pi-wt-switch-");
	afterEach(() => {
		setWorktreeIsolationEnabled(true);
		temps.cleanup();
	});

	it("defaults to enabled, round-trips, and does not disable createWorktree directly", async () => {
		expect(isWorktreeIsolationEnabled()).toBe(true);
		setWorktreeIsolationEnabled(false);
		expect(isWorktreeIsolationEnabled()).toBe(false);

		const repoDir = temps.track(initGitRepo({ prefix: "pi-wt-switch-" }));
		const pi = makeExecPi();
		try {
			const wt = await createWorktree(pi, repoDir, "switch-test");
			expect(wt?.branch).toBe("pi-agent-switch-test");
			expect(existsSync(wt!.path)).toBe(true);
			await cleanupWorktree(pi, repoDir, wt!, "switch test");
		} finally {
			await pruneWorktrees(pi, repoDir);
		}
		setWorktreeIsolationEnabled(true);
		expect(isWorktreeIsolationEnabled()).toBe(true);
	});
});
