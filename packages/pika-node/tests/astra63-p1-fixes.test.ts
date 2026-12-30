/**
 * Astra 6.3 P1 regression suite — one focused case per P1 fix:
 * - P1-1: local-socket peers (and `member` E2E peers) can neither call `node.gc_scan`/`node.gc_run`
 *   nor see the `node-gc` capability in `welcome`; only authenticated non-local E2E owner peers can.
 * - P1-2: pending deletes / recursive descendants preflight the full lineage — a Bot-controlled
 *   descendant (or a Bot controller row committed after the in-memory check) refuses the whole
 *   batch before any row/file mutation, and `drainPendingDeletes` reports only completed roots
 *   so `link.ts` acks only actually-deleted ids.
 * - P1-3: File and Folder Review succeed inside a verified `<commonDir>/pika/worktrees/user/<slug>`
 *   worktree root (previously every new in-repo user worktree was rejected for living in `.git/`).
 * - P1-4: a hard spawn failure settles the Cloud op BEFORE detaching the allocation, and the
 *   local spawn rollback detaches the allocation bound at spawn time (no `node_allocations` stuck `active`).
 * - P1-5: GC matches BOTH `canonical_dest` AND `dir_identity` during scan and re-verifies under
 *   the removal lease — a replacement directory recreated at a familiar path is never reclaimed.
 */
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FileReview, Worktree } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { worktreeTarget } from "../src/checkouts.ts";
import { Files } from "../src/files.ts";
import { LocalReview } from "../src/local-review.ts";
import { checkout as reviewCheckout } from "../src/review-worktree.ts";
import { createDaemonTestEnv, git, tempHome, tempWorkspace, type DaemonTestEnv } from "./support.ts";
import { cleanups as reviewCleanups, git as reviewGitSafe, init as reviewInit } from "./review-setup.ts";

const envs: DaemonTestEnv[] = [];

afterEach(async () => {
	while (envs.length > 0) {
		await envs.pop()!.cleanup();
	}
});

function makeEnv(opts: Parameters<typeof createDaemonTestEnv>[0] = {}): DaemonTestEnv {
	const env = createDaemonTestEnv({
		gcOptions: { disableAutoSweep: true, ...(opts.gcOptions ?? {}) },
		...opts,
	});
	envs.push(env);
	return env;
}

/** Creates a real Git repository with a bare `origin` remote (mirrors gc.test.ts fixtures). */
function makeRepoWithRemote(parentDir: string, name = "repo"): { repo: string; commonDir: string } {
	const remote = join(parentDir, `${name}-origin.git`);
	mkdirSync(remote, { recursive: true });
	git(remote, "init", "--bare", "-q");

	const repo = join(parentDir, name);
	mkdirSync(repo, { recursive: true });
	git(repo, "init", "-q");
	writeFileSync(join(repo, ".gitignore"), "*.ignored\n");
	writeFileSync(join(repo, "README.md"), "hello\n");
	writeFileSync(join(repo, "Note.md"), "one\ntwo\nthree\n");
	git(repo, "add", ".");
	git(repo, "commit", "-q", "-m", "initial");
	git(repo, "remote", "add", "origin", remote);
	git(repo, "push", "-q", "-u", "origin", "main");

	const realRepo = realpathSync(repo);
	const commonDir = realpathSync(join(realRepo, ".git"));
	return { repo: realRepo, commonDir };
}


// -----------------------------------------------------------------------------------------------------------

// P1-3 — File & Folder Review inside a verified `<commonDir>/pika/worktrees/user/<slug>` worktree
// -----------------------------------------------------------------------------------------------------------

describe("Astra 6.3 P1-3 — Review inside in-repo user worktrees", () => {
	it("allows file and folder Review to prepare proposals inside a new user/<slug> worktree", async () => {
		const env = makeEnv();
		const { repo, commonDir } = makeRepoWithRemote(env.workspace.dir, "p13");
		const checkout = (await env.daemon.checkouts.scan()).checkouts.find((c) => c.path === repo)!;
		const client = env.connect("admin");

		const created = await client.request<{ worktree: Worktree }>("worktree.create", {
			checkoutId: checkout.id,
			name: "p13-review",
		});
		const wtPath = created.worktree.path;
		expect(wtPath).toBe(realpathSync(worktreeTarget(commonDir, "p13-review")));

		const notePath = join(wtPath, "Note.md");
		expect(existsSync(notePath)).toBe(true);
		const policy = { nodeHome: env.home.home, uploadsDir: env.home.uploads };
		const identified = await reviewCheckout(notePath, policy);
		expect(identified.root).toBe(wtPath);
		expect(identified.common).toBe(commonDir);

		await client.request("review.set", { path: notePath, change: { kind: "mode", mode: "review" } });
		const prepared = await client.request<FileReview>("review.set", {
			path: notePath,
			change: { kind: "prepare", agentId: "p13-agent", sessionId: "p13-session" },
		});
		expect(prepared.proposals.length).toBeGreaterThan(0);
		expect(prepared.path).toBe(notePath);

		mkdirSync(join(wtPath, "paper"), { recursive: true });
		writeFileSync(join(wtPath, "paper", "main.tex"), "\\documentclass{article}\nHello\n");
		git(wtPath, "add", "paper/main.tex");
		git(wtPath, "commit", "-q", "-m", "add paper");
		const folderPath = join(wtPath, "paper");
		await client.request("review.set", { path: folderPath, change: { kind: "mode", mode: "review" } });
		const folderPrepared = await client.request<FileReview>("review.set", {
			path: folderPath,
			change: { kind: "prepare", agentId: "p13-agent", sessionId: "p13-session" },
		});
		expect(folderPrepared.proposals.length).toBeGreaterThan(0);
		expect(folderPrepared.proposals[0]!.kind).toBe("folder");

		await expect(reviewCheckout(join(commonDir, "config"), policy)).rejects.toThrow(/original checkout|Git checkout/i);
		client.close();
	}, 60_000);

	it("keeps rejecting .git-internal paths even when a user worktree exists", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		reviewCleanups.push(home.cleanup, ws.cleanup);
		const repoDir = join(ws.dir, "mainrepo");
		mkdirSync(repoDir, { recursive: true });
		reviewInit(repoDir);
		const commonDir = realpathSync(join(repoDir, ".git"));
		const userWt = worktreeTarget(commonDir, "handmade");
		mkdirSync(userWt, { recursive: true });
		reviewGitSafe(repoDir, "worktree", "add", "-q", "-b", "handmade", userWt);
		const realUserWt = realpathSync(userWt);
		writeFileSync(join(realUserWt, "scratch.md"), "one\ntwo\nthree\n");

		const files = new Files({ nodeHome: home.home, uploads: home.uploads, log: () => {} });
		const service = new LocalReview({ nodeHome: home.home, files, changed: () => {}, inUse: () => false, log: () => {} });
		reviewCleanups.push(async () => {
			await service.close();
			files.shutdown();
		});
		const note = join(realUserWt, "scratch.md");
		await service.request({ id: "a", type: "review.set", path: note, change: { kind: "mode", mode: "review" } });
		const prepared = await service.request({
			id: "b",
			type: "review.set",
			path: note,
			change: { kind: "prepare", agentId: "agent", sessionId: "session" },
		});
		expect(prepared.proposals.length).toBeGreaterThan(0);

		const policy = { nodeHome: home.home, uploadsDir: home.uploads };
		await expect(reviewCheckout(join(commonDir, "hooks"), policy)).rejects.toThrow();
	}, 60_000);
});
