import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openVcs } from "../src/vcs.ts";
import {
	acquireReadOnlyWorktree,
	acquireWorkerWorktree,
	acquireWriteWorktree,
	finalizeWorkerWorktree,
	releaseRunPoolWorktrees,
} from "../src/worktree.ts";
import { useGitFixtures } from "./support/git-fixture.ts";

const fixtures = useGitFixtures();

describe("WorktreePool — worker isolation & conflict-free auto-land", () => {
	it("auto-lands conflict-free edits into main worktree and removes temp worktree + branch", () => {
		const repo = fixtures.create({ "a.txt": "hello\n", "b.txt": "keep\n" });
		const lease = acquireWorkerWorktree(repo.dir, "w-clean-1");
		expect(existsSync(lease.path)).toBe(true);
		expect(lease.path).toContain(join(".git", "herder", "worktrees", "workers"));

		writeFileSync(join(lease.path, "a.txt"), "hello updated\n");
		writeFileSync(join(lease.path, "new.txt"), "brand new\n");

		const result = finalizeWorkerWorktree(lease, { succeeded: true, standingApprovalActive: false });
		expect(result.status).toBe("merged");
		expect(result.diffStat).toContain("a.txt");
		expect(repo.read("a.txt")).toBe("hello updated\n");
		expect(repo.read("new.txt")).toBe("brand new\n");
		expect(existsSync(lease.path)).toBe(false);
		expect(openVcs(repo.dir).readRef(`refs/heads/${lease.branch}`)).toBeNull();
		expect(repo.worktreeCount()).toBe(1);
	});

	it("auto-lands cleanly while preserving unrelated dirty user files in main checkout", () => {
		const repo = fixtures.create({ "a.txt": "a1\n", "b.txt": "b1\n" });
		// User edits b.txt without committing.
		repo.write("b.txt", "user dirty b\n");

		const lease = acquireWorkerWorktree(repo.dir, "w-dirty-ok");
		writeFileSync(join(lease.path, "a.txt"), "worker edited a\n");

		const result = finalizeWorkerWorktree(lease, { succeeded: true, standingApprovalActive: false });
		expect(result.status).toBe("merged");
		expect(repo.read("a.txt")).toBe("worker edited a\n");
		expect(repo.read("b.txt")).toBe("user dirty b\n");
		expect(existsSync(lease.path)).toBe(false);
		expect(repo.worktreeCount()).toBe(1);
	});

	it("preserves worktree & branch on dirty user-file collision (never stomps user edits)", () => {
		const repo = fixtures.create({ "shared.txt": "orig\n" });
		repo.write("shared.txt", "user uncommitted work\n");

		const lease = acquireWorkerWorktree(repo.dir, "w-dirty-clash");
		writeFileSync(join(lease.path, "shared.txt"), "worker conflicting edit\n");

		const result = finalizeWorkerWorktree(lease, { succeeded: true, standingApprovalActive: false });
		expect(result.status).toBe("conflict");
		expect(result.conflictFiles).toEqual(["shared.txt"]);
		expect(result.diffStat).toContain("shared.txt");
		expect(repo.read("shared.txt")).toBe("user uncommitted work\n");
		expect(existsSync(lease.path)).toBe(true);
		expect(openVcs(repo.dir).readRef(`refs/heads/${lease.branch}`)).not.toBeNull();
	});

	it("preserves worktree & branch on 3-way merge conflict after main advances", () => {
		const repo = fixtures.create({ "code.ts": "export const x = 1;\n" });
		const lease = acquireWorkerWorktree(repo.dir, "w-merge-conflict");

		// Main commits a conflicting edit to code.ts while worker runs.
		repo.commit("main edits code", { "code.ts": "export const x = 2;\n" });
		writeFileSync(join(lease.path, "code.ts"), "export const x = 3;\n");

		const result = finalizeWorkerWorktree(lease, { succeeded: true, standingApprovalActive: false });
		expect(result.status).toBe("conflict");
		expect(result.conflictFiles).toContain("code.ts");
		expect(repo.read("code.ts")).toBe("export const x = 2;\n");
		expect(existsSync(lease.path)).toBe(true);
	});

	it("auto-lands cleanly when main advances on a disjoint file", () => {
		const repo = fixtures.create({ "a.ts": "a=1\n", "b.ts": "b=1\n" });
		const lease = acquireWorkerWorktree(repo.dir, "w-disjoint-advance");

		repo.commit("main advances b", { "b.ts": "b=2\n" });
		writeFileSync(join(lease.path, "a.ts"), "a=2\n");

		const result = finalizeWorkerWorktree(lease, { succeeded: true, standingApprovalActive: false });
		expect(result.status).toBe("merged");
		expect(repo.read("a.ts")).toBe("a=2\n");
		expect(repo.read("b.ts")).toBe("b=2\n");
		expect(existsSync(lease.path)).toBe(false);
		expect(repo.worktreeCount()).toBe(1);
	});

	it("keeps worktree on worker failure or standing approval, and cleans up no-change worktrees", () => {
		const repo = fixtures.create({ "a.ts": "v1\n" });

		const failedLease = acquireWorkerWorktree(repo.dir, "w-fail");
		writeFileSync(join(failedLease.path, "a.ts"), "partial work\n");
		const failedRes = finalizeWorkerWorktree(failedLease, { succeeded: false, standingApprovalActive: false });
		expect(failedRes.status).toBe("kept");
		expect(existsSync(failedLease.path)).toBe(true);
		expect(repo.read("a.ts")).toBe("v1\n");

		const standingLease = acquireWorkerWorktree(repo.dir, "w-standing");
		writeFileSync(join(standingLease.path, "a.ts"), "proposed work\n");
		const standingRes = finalizeWorkerWorktree(standingLease, { succeeded: true, standingApprovalActive: true });
		expect(standingRes.status).toBe("kept");
		expect(repo.read("a.ts")).toBe("v1\n");

		const noopLease = acquireWorkerWorktree(repo.dir, "w-noop");
		const noopRes = finalizeWorkerWorktree(noopLease, { succeeded: true, standingApprovalActive: false });
		expect(noopRes.status).toBe("cleaned");
		expect(existsSync(noopLease.path)).toBe(false);
	});
});

describe("WorktreePool — Herder pooled ro/rw leases", () => {
	it("shares ro-<sha12> worktrees across concurrent readers and reuses rw-<n> slots with quarantine support", () => {
		const repo = fixtures.create({ "README.md": "# pool\n" });
		const vcs = openVcs(repo.dir);
		const head = repo.head();
		const runId = "20261208-120000-abcd";

		const ro1 = acquireReadOnlyWorktree(vcs, runId, head);
		const ro2 = acquireReadOnlyWorktree(vcs, runId, head);
		expect(ro1.path).toBe(ro2.path);
		ro1.release();
		ro2.release();

		const rw0 = acquireWriteWorktree(vcs, runId, head);
		expect(rw0.slot).toBe(0);
		writeFileSync(join(rw0.path, "dirty.txt"), "temp\n");
		rw0.release();
		expect(vcs.isClean(rw0.path)).toBe(true);

		const rw0Again = acquireWriteWorktree(vcs, runId, head);
		expect(rw0Again.slot).toBe(0);
		rw0Again.quarantine("simulated failure");

		const rw1 = acquireWriteWorktree(vcs, runId, head);
		expect(rw1.slot).toBe(1);
		rw1.release();

		releaseRunPoolWorktrees(vcs, runId);
		expect(existsSync(ro1.path)).toBe(false);
		expect(existsSync(rw1.path)).toBe(false);
		expect(existsSync(rw0Again.path)).toBe(true); // quarantined slot preserved
	});
});
