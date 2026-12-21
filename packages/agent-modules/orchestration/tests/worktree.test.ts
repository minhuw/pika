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
	it("auto-lands conflict-free edits into main worktree and removes temp worktree + branch", async () => {
		const repo = fixtures.create({ "a.txt": "hello\n", "b.txt": "keep\n" });
		const lease = await acquireWorkerWorktree(repo.dir, "w-clean-1");
		expect(existsSync(lease.path)).toBe(true);
		expect(lease.path).toContain(join(".git", "herder", "worktrees", "workers"));

		writeFileSync(join(lease.path, "a.txt"), "hello updated\n");
		writeFileSync(join(lease.path, "new.txt"), "brand new\n");

		const result = await finalizeWorkerWorktree(lease, { succeeded: true, proposeOnlyActive: false });
		expect(result.status).toBe("merged");
		expect(result.diffStat).toContain("a.txt");
		expect(repo.read("a.txt")).toBe("hello updated\n");
		expect(repo.read("new.txt")).toBe("brand new\n");
		expect(existsSync(lease.path)).toBe(false);
		expect(await (await openVcs(repo.dir)).readRef(`refs/heads/${lease.branch}`)).toBeNull();
		expect(repo.worktreeCount()).toBe(1);
	});

	it("auto-lands cleanly while preserving unrelated dirty user files in main checkout", async () => {
		const repo = fixtures.create({ "a.txt": "a1\n", "b.txt": "b1\n" });
		// User edits b.txt without committing.
		repo.write("b.txt", "user dirty b\n");

		const lease = await acquireWorkerWorktree(repo.dir, "w-dirty-ok");
		writeFileSync(join(lease.path, "a.txt"), "worker edited a\n");

		const result = await finalizeWorkerWorktree(lease, { succeeded: true, proposeOnlyActive: false });
		expect(result.status).toBe("merged");
		expect(repo.read("a.txt")).toBe("worker edited a\n");
		expect(repo.read("b.txt")).toBe("user dirty b\n");
		expect(existsSync(lease.path)).toBe(false);
		expect(repo.worktreeCount()).toBe(1);
	});

	it("preserves worktree & branch on dirty user-file collision (never stomps user edits)", async () => {
		const repo = fixtures.create({ "shared.txt": "orig\n" });
		repo.write("shared.txt", "user uncommitted work\n");

		const lease = await acquireWorkerWorktree(repo.dir, "w-dirty-clash");
		writeFileSync(join(lease.path, "shared.txt"), "worker conflicting edit\n");

		const result = await finalizeWorkerWorktree(lease, { succeeded: true, proposeOnlyActive: false });
		expect(result.status).toBe("conflict");
		expect(result.conflictFiles).toEqual(["shared.txt"]);
		expect(result.diffStat).toContain("shared.txt");
		expect(repo.read("shared.txt")).toBe("user uncommitted work\n");
		expect(existsSync(lease.path)).toBe(true);
		expect(await (await openVcs(repo.dir)).readRef(`refs/heads/${lease.branch}`)).not.toBeNull();
	});

	it("preserves worktree & branch on 3-way merge conflict after main advances", async () => {
		const repo = fixtures.create({ "code.ts": "export const x = 1;\n" });
		const lease = await acquireWorkerWorktree(repo.dir, "w-merge-conflict");

		// Main commits a conflicting edit to code.ts while worker runs.
		repo.commit("main edits code", { "code.ts": "export const x = 2;\n" });
		writeFileSync(join(lease.path, "code.ts"), "export const x = 3;\n");

		const result = await finalizeWorkerWorktree(lease, { succeeded: true, proposeOnlyActive: false });
		expect(result.status).toBe("conflict");
		expect(result.conflictFiles).toContain("code.ts");
		expect(repo.read("code.ts")).toBe("export const x = 2;\n");
		expect(existsSync(lease.path)).toBe(true);
	});

	it("auto-lands cleanly when main advances on a disjoint file", async () => {
		const repo = fixtures.create({ "a.ts": "a=1\n", "b.ts": "b=1\n" });
		const lease = await acquireWorkerWorktree(repo.dir, "w-disjoint-advance");

		repo.commit("main advances b", { "b.ts": "b=2\n" });
		writeFileSync(join(lease.path, "a.ts"), "a=2\n");

		const result = await finalizeWorkerWorktree(lease, { succeeded: true, proposeOnlyActive: false });
		expect(result.status).toBe("merged");
		expect(repo.read("a.ts")).toBe("a=2\n");
		expect(repo.read("b.ts")).toBe("b=2\n");
		expect(existsSync(lease.path)).toBe(false);
		expect(repo.worktreeCount()).toBe(1);
	});

	it("keeps worktree on worker failure or propose-only policy, and cleans up no-change worktrees", async () => {
		const repo = fixtures.create({ "a.ts": "v1\n" });

		const failedLease = await acquireWorkerWorktree(repo.dir, "w-fail");
		writeFileSync(join(failedLease.path, "a.ts"), "partial work\n");
		const failedRes = await finalizeWorkerWorktree(failedLease, { succeeded: false, proposeOnlyActive: false });
		expect(failedRes.status).toBe("kept");
		expect(existsSync(failedLease.path)).toBe(true);
		expect(repo.read("a.ts")).toBe("v1\n");

		const proposeOnlyLease = await acquireWorkerWorktree(repo.dir, "w-propose-only");
		writeFileSync(join(proposeOnlyLease.path, "a.ts"), "proposed work\n");
		const proposeOnlyRes = await finalizeWorkerWorktree(proposeOnlyLease, { succeeded: true, proposeOnlyActive: true });
		expect(proposeOnlyRes.status).toBe("kept");
		expect(repo.read("a.ts")).toBe("v1\n");

		const noopLease = await acquireWorkerWorktree(repo.dir, "w-noop");
		const noopRes = await finalizeWorkerWorktree(noopLease, { succeeded: true, proposeOnlyActive: false });
		expect(noopRes.status).toBe("cleaned");
		expect(existsSync(noopLease.path)).toBe(false);
	});

	it("enforces streaming applyDiff patch size limit and leaves working tree intact on failure", async () => {
		const repo = fixtures.create({ "a.txt": "line1\n", "b.txt": "orig-b\n" });
		const base = repo.head();
		const big = repo.commit("big change", { "a.txt": "line1-mod\n", "b.txt": `${"B".repeat(4096)}\n` });
		const vcs = await openVcs(repo.dir);

		// Reset working tree content of a.txt to base while keeping HEAD at base via a second commit on b.
		const repo2 = fixtures.create({ "a.txt": "line1\n", "b.txt": "orig-b\n" });
		const c0 = repo2.head();
		const c1 = repo2.commit("update both", { "a.txt": "a-updated\n", "b.txt": `${"X".repeat(2048)}\n` });
		const vcs2 = await openVcs(repo2.dir);

		// Exceeding maxPatchBytes rejects cleanly without mutating working tree.
		await expect(vcs2.applyDiff(c0, c1, { maxPatchBytes: 64 })).rejects.toThrow(/exceeded limit/);
		expect(repo2.read("a.txt")).toBe("a-updated\n");

		// Failing apply on second file leaves first file untouched (git apply atomic pre-check).
		repo.write("b.txt", "divergent-local\n");
		await expect(vcs.applyDiff(base, big)).rejects.toThrow();
		expect(repo.read("b.txt")).toBe("divergent-local\n");
	});
});

describe("WorktreePool — Herder pooled ro/rw leases", () => {
	it("shares ro-<sha12> worktrees safely across concurrent async acquires and reuses rw-<n> slots with quarantine support", async () => {
		const repo = fixtures.create({ "README.md": "# pool\n" });
		const vcs = await openVcs(repo.dir);
		const head = repo.head();
		const runId = "20261208-120000-abcd";

		const [ro1, ro2] = await Promise.all([
			acquireReadOnlyWorktree(vcs, runId, head),
			acquireReadOnlyWorktree(vcs, runId, head),
		]);
		expect(ro1.path).toBe(ro2.path);
		await ro1.release();
		await ro2.release();

		const rw0 = await acquireWriteWorktree(vcs, runId, head);
		expect(rw0.slot).toBe(0);
		writeFileSync(join(rw0.path, "dirty.txt"), "temp\n");
		await rw0.release();
		expect(await vcs.isClean(rw0.path)).toBe(true);

		const rw0Again = await acquireWriteWorktree(vcs, runId, head);
		expect(rw0Again.slot).toBe(0);
		await rw0Again.quarantine("simulated failure");

		const rw1 = await acquireWriteWorktree(vcs, runId, head);
		expect(rw1.slot).toBe(1);
		await rw1.release();

		await releaseRunPoolWorktrees(vcs, runId);
		expect(existsSync(ro1.path)).toBe(false);
		expect(existsSync(rw1.path)).toBe(false);
		expect(existsSync(rw0Again.path)).toBe(true); // quarantined slot preserved
	});
});
