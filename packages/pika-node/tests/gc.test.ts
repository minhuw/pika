/**
 * End-to-end & unit tests for RFC-017 Node GC (Phase 1 + Phase 2):
 * - In-repo `<commonDir>/pika/worktrees/user/<slug>` containment & legacy `worktreeLocation` config stripping
 * - Clean, dirty, staged, untracked, ignored, unpushed, detached-HEAD, and locked worktrees (`forceDirty` false/true)
 * - External worktree exclusion, untracked legacy dir protection (`unverified`), branch preservation, idempotency
 * - Concurrent `DirectoryRemovalLease` races (`term.create`, `agent.spawn`, `agent.prewarm`, `worktree.create` vs `gc_run` / `worktree.remove`)
 * - `agent-scratch` (empty vs non-empty) & `agent-tmp` registration, `#deleteBatch` detachment, Bot take-over guard, Class A hourly/boot sweep
 * - `uploads/` (30 d), `tectonic_cache`, `lsp_cache`, `runtime_release` (current+previous+newest numeric), `orphan_log`
 * - Owner-only auth (`cloud_agent.req` denied with `forbidden`), expired/unknown/cross-peer `candidateId` rejection, zero side effects on `gc_scan`
 */
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
	Checkout,
	NodeGcRunResult,
	NodeGcScanResult,
	Worktree,
} from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
	dirIdentityOfPath,
	ensurePrivateAgentDir,
	upsertPrivateAgentAllocation,
} from "../src/allocations.ts";
import {
	computeCloudOpId,
	computeCloudPayloadDigest,
	insertCloudAgentOp,
} from "../src/cloud-agent.ts";
import { DirectoryRemovalLease } from "../src/directory-lease.ts";
import { openNodeDb } from "../src/node-db.ts";
import { BUILD_NUMBER } from "../src/paths.ts";
import { loadConfig, saveConfig } from "../src/store.ts";
import { createDaemonTestEnv, git, tempWorkspace, type DaemonTestEnv } from "./support.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const envs: DaemonTestEnv[] = [];
const cleanups: Array<() => void> = [];

afterEach(async () => {
	while (envs.length > 0) {
		await envs.pop()!.cleanup();
	}
	while (cleanups.length > 0) {
		cleanups.pop()!();
	}
});

/** Creates a real Git repository with a bare `origin` remote so pushed vs unpushed commits are verified genuinely. */
function makeRepoWithRemote(parentDir: string, name = "repo"): { repo: string; remote: string; commonDir: string; headSha: string } {
	const remote = join(parentDir, `${name}-origin.git`);
	mkdirSync(remote, { recursive: true });
	git(remote, "init", "--bare", "-q");

	const repo = join(parentDir, name);
	mkdirSync(repo, { recursive: true });
	git(repo, "init", "-q");
	writeFileSync(join(repo, ".gitignore"), "*.ignored\n");
	writeFileSync(join(repo, "README.md"), "hello\n");
	git(repo, "add", ".gitignore", "README.md");
	git(repo, "commit", "-q", "-m", "initial");
	git(repo, "remote", "add", "origin", remote);
	git(repo, "push", "-q", "-u", "origin", "main");

	const realRepo = realpathSync(repo);
	const commonDir = realpathSync(join(realRepo, ".git"));
	const headSha = git(realRepo, "rev-parse", "HEAD");
	return { repo: realRepo, remote: realpathSync(remote), commonDir, headSha };
}

/** Backdates mtime on a directory tree so GC grace windows trigger deterministically. */
function ageTree(dir: string, mtimeMs: number): void {
	const sec = mtimeMs / 1000;
	try {
		utimesSync(dir, sec, sec);
	} catch {
		/* ignore */
	}
}

function makeEnv(opts: Parameters<typeof createDaemonTestEnv>[0] = {}): DaemonTestEnv {
	const env = createDaemonTestEnv({
		gcOptions: { disableAutoSweep: true, ...(opts.gcOptions ?? {}) },
		...opts,
	});
	envs.push(env);
	return env;
}

describe("RFC-017 Node GC — Phase 1 & Phase 2", () => {
	it("creates interactive user worktrees strictly inside <commonDir>/pika/worktrees/user/<slug>, stays visible, and strips legacy worktreeLocation from config.json", async () => {
		const env = makeEnv();
		const { repo, commonDir } = makeRepoWithRemote(env.workspace.dir, "atlas");

		// Write legacy `worktreeLocation` into config.json and confirm loadConfig ignores & strips it cleanly.
		const checkoutList = await env.daemon.checkouts.scan();
		const checkout = checkoutList.checkouts.find((c) => c.path === repo)!;
		expect(checkout).toBeDefined();

		const rawCfg = JSON.parse(readFileSync(env.home.config, "utf8")) as Record<string, unknown>;
		rawCfg.checkoutSettings = {
			[checkout.id]: {
				worktreeLocation: "/legacy/external/trees",
				worktreeBase: "main",
			},
		};
		writeFileSync(env.home.config, JSON.stringify(rawCfg, null, 2));

		const loaded = loadConfig(env.home);
		expect(loaded.checkoutSettings?.[checkout.id]).toEqual({ worktreeBase: "main" });
		saveConfig(env.home, loaded);
		const onDisk = JSON.parse(readFileSync(env.home.config, "utf8")) as { checkoutSettings?: Record<string, Record<string, unknown>> };
		expect(onDisk.checkoutSettings?.[checkout.id]).toEqual({ worktreeBase: "main" });
		expect(onDisk.checkoutSettings?.[checkout.id]).not.toHaveProperty("worktreeLocation");

		const { client, welcome } = env.connectPeer("admin");
		expect(welcome.capabilities).toContain("node-gc");

		const created = await client.request<{ checkout: Checkout; worktree: Worktree }>("worktree.create", {
			checkoutId: checkout.id,
			name: "feat/in-repo",
		});
		const expectedPath = realpathSync(join(commonDir, "pika", "worktrees", "user", "feat-in-repo"));
		expect(created.worktree.path).toBe(expectedPath);
		expect(created.worktree.branch).toBe("feat/in-repo");
		// Zero sibling directory in dirname(main)!
		expect(existsSync(join(env.workspace.dir, "atlas-feat-in-repo"))).toBe(false);
		expect(existsSync("/legacy/external/trees")).toBe(false);
		// Must remain visible as a normal selectable worktree in checkout.worktrees!
		expect(created.checkout.worktrees.some((w) => w.path === expectedPath)).toBe(true);

		// Recorded in node_allocations with kind='worktree', purpose='user', unique_claim_id='user:<hash>:<slug>'.
		const db = openNodeDb(env.home.db);
		try {
			const row = db
				.prepare("SELECT kind, purpose, unique_claim_id, status, canonical_dest FROM node_allocations WHERE canonical_dest = ?")
				.get(expectedPath) as Record<string, unknown> | undefined;
			expect(row).toMatchObject({
				kind: "worktree",
				purpose: "user",
				unique_claim_id: `user:${checkout.id}:feat-in-repo`,
				status: "active",
				canonical_dest: expectedPath,
			});
		} finally {
			db.close();
		}

		// Explicit worktree.remove marks it released in node_allocations.
		await client.request("worktree.remove", { checkoutId: checkout.id, path: expectedPath, deleteBranch: false });
		const db2 = openNodeDb(env.home.db);
		try {
			const row = db2
				.prepare("SELECT status, detached_at FROM node_allocations WHERE canonical_dest = ?")
				.get(expectedPath) as { status?: string; detached_at?: number | null } | undefined;
			expect(row?.status).toBe("released");
			expect(typeof row?.detached_at).toBe("number");
		} finally {
			db2.close();
		}
		client.close();
	});

	it("classifies and handles clean, dirty, staged, untracked, ignored, unpushed, detached-HEAD, locked, external, and unverified worktrees accurately without deleting branches", async () => {
		let now = Date.now();
		const env = makeEnv({
			gcOptions: {
				disableAutoSweep: true,
				now: () => now,
				worktreeGraceMs: 7 * DAY_MS,
			},
		});
		const { repo, commonDir } = makeRepoWithRemote(env.workspace.dir, "gitmatrix");
		const list = await env.daemon.checkouts.scan();
		const checkout = list.checkouts.find((c) => c.path === repo)!;
		const client = env.connect("admin");

		// Pre-existing external worktree outside <commonDir>/pika/worktrees/ — NEVER enumerable or targetable by GC.
		const externalPath = join(env.workspace.dir, "gitmatrix-external");
		git(repo, "worktree", "add", "-q", "-b", "ext-branch", externalPath);

		// Untracked legacy dir inside <commonDir>/pika/worktrees/user/ without a node_allocations row -> active_protected ("unverified").
		const untrackedLegacyPath = join(commonDir, "pika", "worktrees", "user", "legacy-untracked");
		mkdirSync(join(commonDir, "pika", "worktrees", "user"), { recursive: true });
		git(repo, "worktree", "add", "-q", "-b", "legacy-untracked", untrackedLegacyPath);

		// Create user worktrees via worktree.create (recorded in node_allocations).
		const createUserWt = async (branch: string) => {
			const res = await client.request<{ worktree: Worktree }>("worktree.create", {
				checkoutId: checkout.id,
				name: branch,
			});
			// Push branch to origin so clean cases have 0 unpushed commits.
			git(res.worktree.path, "push", "-q", "-u", "origin", branch);
			return res.worktree.path;
		};

		const cleanWt = await createUserWt("case-clean");
		const dirtyWt = await createUserWt("case-dirty");
		const stagedWt = await createUserWt("case-staged");
		const untrackedWt = await createUserWt("case-untracked");
		const ignoredWt = await createUserWt("case-ignored");
		const unpushedWt = await createUserWt("case-unpushed");
		const detachedUnpushedWt = await createUserWt("case-detached-unpushed");
		const lockedWt = await createUserWt("case-locked");

		// Mutate each case cleanly.
		writeFileSync(join(dirtyWt, "README.md"), "modified tracked\n");

		writeFileSync(join(stagedWt, "staged.txt"), "staged content\n");
		git(stagedWt, "add", "staged.txt");

		writeFileSync(join(untrackedWt, "new-untracked.txt"), "untracked\n");

		writeFileSync(join(ignoredWt, "secret.ignored"), "ignored file\n");

		writeFileSync(join(unpushedWt, "local-commit.txt"), "local\n");
		git(unpushedWt, "add", "local-commit.txt");
		git(unpushedWt, "commit", "-q", "-m", "unpushed commit");

		git(detachedUnpushedWt, "checkout", "-q", "--detach", "HEAD");
		writeFileSync(join(detachedUnpushedWt, "det.txt"), "detached commit\n");
		git(detachedUnpushedWt, "add", "det.txt");
		git(detachedUnpushedWt, "commit", "-q", "-m", "detached unpushed");

		git(repo, "worktree", "lock", lockedWt);

		// Also create a clean Cloud worktree with detached HEAD at origin/main!
		const cloudClaimId = "claim-clean-det";
		const cloudWtPath = join(commonDir, "pika", "worktrees", "cloud", cloudClaimId);
		mkdirSync(join(commonDir, "pika", "worktrees", "cloud"), { recursive: true });
		git(repo, "worktree", "add", "-q", "--detach", cloudWtPath, "origin/main");
		const realCloudWt = realpathSync(cloudWtPath);
		writeFileSync(
			join(commonDir, "pika", "worktrees", "cloud", `${cloudClaimId}.claim.json`),
			JSON.stringify({ opId: "op_1", payloadDigest: "d", pinnedBaseSha: git(repo, "rev-parse", "HEAD"), uniqueClaimId: cloudClaimId }),
		);
		const oldTs = now - 10 * DAY_MS;
		const stCloud = statSync(realCloudWt, { bigint: true });
		const db = openNodeDb(env.home.db);
		try {
			db.prepare(
				`INSERT INTO node_allocations (
					allocation_id, unique_claim_id, kind, purpose, canonical_source, canonical_dest, parent_identity, dir_identity,
					checkout_id, branch, created_by_json, controller_json, controller_generation,
					protected_root_exception, status, created_at, detached_at
				) VALUES (?, ?, 'worktree', 'cloud', ?, ?, ?, ?, ?, NULL, '{}', '{}', 1, NULL, 'closing', ?, ?)`,
			).run(
				`alloc_${cloudClaimId}`,
				cloudClaimId,
				repo,
				realCloudWt,
				commonDir,
				`${stCloud.dev}:${stCloud.ino}:${stCloud.birthtimeNs}`,
				checkout.id,
				oldTs,
				oldTs,
			);
			// Backdate all allocations and transition user worktrees to closing 10 days ago.
			db.prepare("UPDATE node_allocations SET status = 'closing', created_at = ?, detached_at = ? WHERE kind = 'worktree'").run(
				oldTs,
				oldTs,
			);
		} finally {
			db.close();
		}

		// Advance clock past 7-day grace window (tree mtimes are at initial `now`, so advance `now` by 10 days).
		now += 10 * DAY_MS;
		await env.daemon.checkouts.scan();

		const scan = await client.request<NodeGcScanResult>("node.gc_scan", { limit: 50 });
		const byPath = new Map(scan.items.map((item) => [item.path, item]));

		// External worktree MUST NEVER appear!
		expect(byPath.has(realpathSync(externalPath))).toBe(false);

		// Untracked legacy dir stays active_protected (unverified).
		expect(byPath.get(realpathSync(untrackedLegacyPath))).toMatchObject({
			kind: "worktree",
			state: "active_protected",
			reason: "unverified",
		});

		// Clean user & detached-pushed cloud worktrees -> clean_stale!
		expect(byPath.get(cleanWt)).toMatchObject({
			kind: "worktree",
			purpose: "user",
			state: "clean_stale",
			git: { branch: "case-clean", dirty: false, untracked: false, ignored: false, unpushed: false },
		});
		expect(byPath.get(realCloudWt)).toMatchObject({
			kind: "worktree",
			purpose: "cloud",
			state: "clean_stale",
			git: { dirty: false, untracked: false, ignored: false, unpushed: false },
		});

		// Dirty, staged, untracked, ignored, unpushed, detached-unpushed -> dirty_stale with exact flags!
		expect(byPath.get(dirtyWt)).toMatchObject({ state: "dirty_stale", git: { dirty: true } });
		expect(byPath.get(stagedWt)).toMatchObject({ state: "dirty_stale", git: { dirty: true } });
		expect(byPath.get(untrackedWt)).toMatchObject({ state: "dirty_stale", git: { untracked: true } });
		expect(byPath.get(ignoredWt)).toMatchObject({ state: "dirty_stale", git: { ignored: true } });
		expect(byPath.get(unpushedWt)).toMatchObject({ state: "dirty_stale", git: { unpushed: true } });
		expect(byPath.get(detachedUnpushedWt)).toMatchObject({ state: "dirty_stale", git: { unpushed: true } });
		expect(byPath.get(detachedUnpushedWt)?.git?.branch).toBeUndefined();

		// Locked worktree -> active_protected (locked)!
		expect(byPath.get(lockedWt)).toMatchObject({ state: "active_protected", reason: "locked" });

		// Clean removal works with forceDirty: false, retains Git branch, and retrying returns already_gone!
		const cleanId = byPath.get(cleanWt)!.candidateId;
		const cloudId = byPath.get(realCloudWt)!.candidateId;
		const runClean = await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [cleanId, cloudId], forceDirty: false });
		expect(runClean.results).toEqual([
			expect.objectContaining({ candidateId: cleanId, status: "removed" }),
			expect.objectContaining({ candidateId: cloudId, status: "removed" }),
		]);
		expect(existsSync(cleanWt)).toBe(false);
		expect(existsSync(realCloudWt)).toBe(false);
		expect(existsSync(join(commonDir, "pika", "worktrees", "cloud", `${cloudClaimId}.claim.json`))).toBe(false);
		// Git branch MUST be retained!
		expect(git(repo, "branch", "--list", "case-clean")).toContain("case-clean");
		// Idempotent retry returns already_gone!
		const retryClean = await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [cleanId] });
		expect(retryClean.results).toEqual([{ candidateId: cleanId, status: "already_gone" }]);

		// Dirty cases return needs_force with forceDirty: false, and succeed with forceDirty: true (retaining branches!).
		const dirtyCases: Array<[string, string | undefined]> = [
			[dirtyWt, "case-dirty"],
			[stagedWt, "case-staged"],
			[untrackedWt, "case-untracked"],
			[ignoredWt, "case-ignored"],
			[unpushedWt, "case-unpushed"],
			[detachedUnpushedWt, undefined],
		];
		for (const [wtPath, expectedBranch] of dirtyCases) {
			const cid = byPath.get(wtPath)!.candidateId;
			const dry = await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [cid], forceDirty: false });
			expect(dry.results[0]).toMatchObject({ candidateId: cid, status: "needs_force" });
			expect(existsSync(wtPath)).toBe(true);

			const forced = await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [cid], forceDirty: true });
			expect(forced.results[0]).toMatchObject({ candidateId: cid, status: "removed" });
			expect(existsSync(wtPath)).toBe(false);
			if (expectedBranch) {
				expect(git(repo, "branch", "--list", expectedBranch)).toContain(expectedBranch);
			}
		}

		// Locked worktree stays protected under BOTH forceDirty: false AND forceDirty: true!
		const lockedId = byPath.get(lockedWt)!.candidateId;
		expect((await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [lockedId], forceDirty: false })).results[0]).toMatchObject({
			status: "protected",
			reason: "locked",
		});
		expect((await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [lockedId], forceDirty: true })).results[0]).toMatchObject({
			status: "protected",
			reason: "locked",
		});
		expect(existsSync(lockedWt)).toBe(true);

		// External worktree untouched.
		expect(existsSync(externalPath)).toBe(true);
		client.close();
	}, 30_000);

	it("serializes concurrent DirectoryRemovalLease races across term.create, agent.spawn, worktree.remove, gc_run, and shutdown drain", async () => {
		const lease = new DirectoryRemovalLease();
		const ws = tempWorkspace();
		cleanups.push(ws.cleanup);
		const parent = join(ws.dir, "parent");
		const child = join(parent, "child");
		mkdirSync(child, { recursive: true });

		// Directional ancestor/descendant overlap enforcement:
		// - active "use" on child blocks "remove" of child and parent;
		// - active "use" on ancestor (e.g. $HOME terminal or main checkout) does NOT block "remove" of descendant!
		const useChild = lease.tryAcquireUse(child);
		expect(useChild).not.toBeNull();
		expect(lease.tryAcquireRemove(parent)).toBeNull();
		expect(lease.tryAcquireRemove(child)).toBeNull();
		useChild!();

		const useParent = lease.tryAcquireUse(parent);
		expect(useParent).not.toBeNull();
		const remChildWhileParentUsed = lease.tryAcquireRemove(child);
		expect(remChildWhileParentUsed).not.toBeNull();
		remChildWhileParentUsed!();
		useParent!();

		const remParent = lease.tryAcquireRemove(parent);
		expect(remParent).not.toBeNull();
		expect(lease.tryAcquireUse(child)).toBeNull();
		expect(lease.tryAcquireUse(parent)).toBeNull();

		// Shutdown drain waits until active removal lease releases, and refuses new removals.
		let drained = false;
		const drainPromise = lease.beginShutdownAndDrain().then(() => {
			drained = true;
		});
		await Promise.resolve();
		expect(drained).toBe(false);
		expect(lease.tryAcquireRemove(join(ws.dir, "other"))).toBeNull();
		remParent!();
		await drainPromise;
		expect(drained).toBe(true);

		// Live Daemon race: active remove lease blocks term.create, agent.spawn, and gc_run!
		let now = Date.now();
		const env = makeEnv({
			gcOptions: { disableAutoSweep: true, now: () => now, worktreeGraceMs: 0 },
		});
		const { repo } = makeRepoWithRemote(env.workspace.dir, "race");
		const list = await env.daemon.checkouts.scan();
		const checkout = list.checkouts.find((c) => c.path === repo)!;
		const client = env.connect("admin");

		const created = await client.request<{ worktree: Worktree }>("worktree.create", {
			checkoutId: checkout.id,
			name: "race-wt",
		});
		git(created.worktree.path, "push", "-q", "-u", "origin", "race-wt");
		now += 10 * DAY_MS;

		// Scan first while clean_stale.
		const scan = await client.request<NodeGcScanResult>("node.gc_scan");
		const item = scan.items.find((i) => i.path === created.worktree.path)!;
		expect(item.state).toBe("clean_stale");

		// Acquire a live "use" lease (simulating concurrent spawn/PTY) -> gc_run must return protected("process")!
		const holdUse = env.daemon.directoryLease.tryAcquireUse(created.worktree.path)!;
		expect(holdUse).not.toBeNull();
		const runWhileUsed = await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [item.candidateId] });
		expect(runWhileUsed.results[0]).toMatchObject({ status: "protected", reason: "process" });
		expect(existsSync(created.worktree.path)).toBe(true);
		holdUse();

		// Acquire a live "remove" lease -> concurrent term.create and agent.spawn fail fast with "busy"!
		const holdRemove = env.daemon.directoryLease.tryAcquireRemove(created.worktree.path)!;
		expect(holdRemove).not.toBeNull();
		expect(
			await client.requestError("term.create", { cols: 80, rows: 24, cwd: created.worktree.path }),
		).toMatchObject({ code: "busy" });
		expect(
			await client.requestError("agent.spawn", { profile: { kind: "coding", cwd: created.worktree.path } }),
		).toMatchObject({ code: "busy" });
		holdRemove();

		// Now gc_run succeeds cleanly.
		const runAfter = await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [item.candidateId] });
		expect(runAfter.results[0]).toMatchObject({ status: "removed" });
		client.close();
	}, 20_000);

	it("registers agent-scratch and agent-tmp on Cloud spawn, requires Take over before delete, detaches on #deleteBatch, and runs Class A hourly auto-sweep without touching dirty items", async () => {
		let now = Date.now();
		const env = makeEnv({
			config: { buildNumber: BUILD_NUMBER, cloudControl: { mode: "full" }, gc: { autoSweepEphemeral: true, autoCleanStaleWorktrees: false } },
			gcOptions: {
				disableAutoSweep: true,
				now: () => now,
				worktreeGraceMs: 7 * DAY_MS,
				scratchGraceMs: 7 * DAY_MS,
				tmpGraceMs: 24 * 60 * 60 * 1000,
			},
		});
		const client = env.connect("admin");

		// Activate cloud welcome so cloud_agent.req works.
		await env.daemon.handleCloudWelcome({
			tenantId: "tenant-gc",
			pairingGen: 1,
			snapshotRev: 0,
			botMinEpochs: {},
		});
		env.daemon.setCloudControlReady(true, true);

		const sendCloud = async (op: string, params: Record<string, unknown>, taskId: string) => {
			const expiresAt = now + 60_000;
			const authority = {
				actor: { kind: "bot" as const, id: "bot-gc" },
				admissionId: `adm_${taskId}`,
				origin: "chat" as const,
				triggerKind: "chat" as const,
				controller: { actor: { kind: "bot" as const, id: "bot-gc" }, conversationId: "conv-1", controllerGeneration: 1, botEpoch: 1 },
				trustClass: "owner_trusted" as const,
				projectId: null,
				bounds: { execFloor: "propose-only" as const, allowedTools: [], allowedMemoryScopes: [] },
				expiresAt,
			};
			const opId = computeCloudOpId({
				tenantId: "tenant-gc",
				pairingGen: 1,
				conversationId: "conv-1",
				runEpoch: 1,
				taskId,
				op,
				nodeId: "local",
				expiresAt,
			});
			const payloadDigest = computeCloudPayloadDigest({
				tenantId: "tenant-gc",
				pairingGen: 1,
				authority,
				params,
				runEpoch: 1,
				taskId,
				expiresAt,
			});
			return env.daemon.handleCloudAgentRequest({
				type: "cloud_agent.req",
				opId,
				connGen: 1,
				op,
				authority,
				params,
				runEpoch: 1,
				taskId,
				payloadDigest,
			});
		};

		// Spawn two Cloud agents without cwd so both get matching agent-scratch/<agentId> and agent-tmp/<agentId>.
		const res1 = await sendCloud("agent.spawn", {}, "task-1");
		expect(res1.ok).toBe(true);
		const a1 = res1.result!.agentId as string;
		const s1 = res1.result!.sessionId as string;

		const res2 = await sendCloud("agent.spawn", {}, "task-2");
		expect(res2.ok).toBe(true);
		const a2 = res2.result!.agentId as string;
		const s2 = res2.result!.sessionId as string;

		const scratch1 = realpathSync(join(env.home.home, "agent-scratch", a1));
		const tmp1 = realpathSync(join(env.home.home, "agent-tmp", a1));
		const scratch2 = realpathSync(join(env.home.home, "agent-scratch", a2));
		const tmp2 = realpathSync(join(env.home.home, "agent-tmp", a2));

		// Write user artifact into scratch2 so scratch2 is NON-EMPTY, while scratch1 stays EMPTY!
		writeFileSync(join(scratch2, "artifact.txt"), "important notes\n");
		writeFileSync(join(tmp1, "junk.tmp"), "ephemeral\n");
		writeFileSync(join(tmp2, "junk2.tmp"), "ephemeral\n");

		// Verify node_allocations rows have matching agentId and distinct scratch:/tmp: prefixes.
		const dbCheck = openNodeDb(env.home.db);
		try {
			const rows = dbCheck
				.prepare("SELECT allocation_id, unique_claim_id, kind, status, agent_id, session_id FROM node_allocations ORDER BY allocation_id")
				.all() as Array<Record<string, unknown>>;
			expect(rows).toContainEqual(
				expect.objectContaining({
					allocation_id: `alloc_scratch_${a1}`,
					unique_claim_id: `scratch:${a1}`,
					kind: "agent_scratch",
					status: "active",
					agent_id: a1,
					session_id: s1,
				}),
			);
			expect(rows).toContainEqual(
				expect.objectContaining({
					allocation_id: `alloc_tmp_${a1}`,
					unique_claim_id: `tmp:${a1}`,
					kind: "agent_tmp",
					status: "active",
					agent_id: a1,
					session_id: s1,
				}),
			);
		} finally {
			dbCheck.close();
		}

		// Owner agent.delete on Bot-controlled agent MUST require Take over first!
		expect(await client.requestError("agent.delete", { sessionId: s1 })).toMatchObject({
			code: "controller_active_takeover_required",
		});

		// Take over both, then stop/archive MUST NOT detach storage, then explicit agent.delete transitions active -> closing!
		await client.request("agent.take_over", { agentId: a1 });
		await client.request("agent.take_over", { agentId: a2 });
		await client.request("agent.archive", { agentId: a1, archived: true });
		{
			const db = openNodeDb(env.home.db);
			try {
				const st = db.prepare("SELECT status FROM node_allocations WHERE allocation_id = ?").get(`alloc_scratch_${a1}`) as { status: string };
				expect(st.status).toBe("active");
			} finally {
				db.close();
			}
		}

		await client.request("agent.delete", { sessionId: s1 });
		await client.request("agent.delete", { sessionId: s2 });

		// Seed an expired settled cloud_agent_ops row and an old acked source_transitions row.
		const dbSeed = openNodeDb(env.home.db);
		try {
			const statuses = dbSeed
				.prepare("SELECT allocation_id, status, detached_at FROM node_allocations WHERE agent_id IN (?, ?)")
				.all(a1, a2) as Array<{ allocation_id: string; status: string; detached_at: number | null }>;
			expect(statuses).toHaveLength(4);
			for (const row of statuses) {
				expect(row.status).toBe("closing");
				expect(typeof row.detached_at).toBe("number");
			}
			insertCloudAgentOp(dbSeed, {
				opId: "op_expired_settled",
				pairingGen: 1,
				op: "agent.send",
				runEpoch: 1,
				taskId: "t-old",
				payloadDigest: "dig",
				expiresAt: now - 10_000,
				status: "settled",
			});
			dbSeed
				.prepare(
					"INSERT INTO source_transitions (session_id, controller_generation, event_seq, pairing_gen, payload_json, acked, created_at) VALUES (?, 1, 1, 1, '{}', 1, ?)",
				)
				.run(s1, now - 10 * DAY_MS);
			dbSeed
				.prepare(
					"INSERT INTO source_transitions (session_id, controller_generation, event_seq, pairing_gen, payload_json, acked, created_at) VALUES (?, 1, 2, 1, '{}', 0, ?)",
				)
				.run(s1, now - 10 * DAY_MS);
		} finally {
			dbSeed.close();
		}

		// Advance clock 25h: agent-tmp > 24h is swept, agent-scratch (< 7d) is still recent!
		now += 25 * 60 * 60 * 1000;
		const sweep1 = await env.daemon.gc.runIdleSweep();
		expect(sweep1.removedTmp).toBe(2);
		expect(sweep1.removedScratch).toBe(0);
		expect(sweep1.prunedOps).toBeGreaterThanOrEqual(1);
		expect(sweep1.prunedTransitions).toBe(1);
		expect(existsSync(tmp1)).toBe(false);
		expect(existsSync(tmp2)).toBe(false);
		expect(existsSync(scratch1)).toBe(true);
		expect(existsSync(scratch2)).toBe(true);

		// Unacked source_transition was preserved (and our old acked row was pruned)!
		const dbTrans = openNodeDb(env.home.db);
		try {
			const remaining = dbTrans
				.prepare("SELECT event_seq, acked FROM source_transitions WHERE session_id = ? AND controller_generation = 1")
				.all(s1) as Array<{ event_seq: number; acked: number }>;
			expect(remaining).toEqual([{ event_seq: 2, acked: 0 }]);
		} finally {
			dbTrans.close();
		}

		// Advance clock another 7 days: empty scratch1 is auto-swept, NON-EMPTY scratch2 stays dirty_stale and is NEVER auto-deleted!
		now += 7 * DAY_MS;
		const sweep2 = await env.daemon.gc.runIdleSweep();
		expect(sweep2.removedScratch).toBe(1);
		expect(existsSync(scratch1)).toBe(false);
		expect(existsSync(scratch2)).toBe(true);

		// Manual gc_scan shows scratch2 as dirty_stale; needs_force without forceDirty, removed with forceDirty: true.
		const scan = await client.request<NodeGcScanResult>("node.gc_scan");
		const s2Item = scan.items.find((i) => i.path === scratch2)!;
		expect(s2Item).toMatchObject({ kind: "agent_scratch", state: "dirty_stale" });
		expect((await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [s2Item.candidateId] })).results[0]).toMatchObject({
			status: "needs_force",
		});
		expect((await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [s2Item.candidateId], forceDirty: true })).results[0]).toMatchObject({
			status: "removed",
		});
		expect(existsSync(scratch2)).toBe(false);
		client.close();
	}, 25_000);

	it("supports opt-in autoCleanStaleWorktrees for clean_stale worktrees while NEVER auto-deleting dirty_stale worktrees", async () => {
		let now = Date.now();
		const env = makeEnv({
			config: { gc: { autoSweepEphemeral: true, autoCleanStaleWorktrees: true } },
			gcOptions: { disableAutoSweep: true, now: () => now, worktreeGraceMs: 7 * DAY_MS },
		});
		const { repo } = makeRepoWithRemote(env.workspace.dir, "autoclean");
		const checkout = (await env.daemon.checkouts.scan()).checkouts.find((c) => c.path === repo)!;
		const client = env.connect("admin");

		const cleanRes = await client.request<{ worktree: Worktree }>("worktree.create", { checkoutId: checkout.id, name: "auto-clean" });
		const dirtyRes = await client.request<{ worktree: Worktree }>("worktree.create", { checkoutId: checkout.id, name: "auto-dirty" });
		git(cleanRes.worktree.path, "push", "-q", "-u", "origin", "auto-clean");
		git(dirtyRes.worktree.path, "push", "-q", "-u", "origin", "auto-dirty");
		writeFileSync(join(dirtyRes.worktree.path, "keep-me.txt"), "precious\n");

		now += 10 * DAY_MS;
		const report = await env.daemon.gc.runIdleSweep();
		expect(report.removedWorktrees).toBe(1);
		expect(existsSync(cleanRes.worktree.path)).toBe(false);
		expect(existsSync(dirtyRes.worktree.path)).toBe(true);
		expect(git(repo, "branch", "--list", "auto-clean")).toContain("auto-clean");
		client.close();
	});

	it("scans and cleans uploads (30d), tectonic_cache, lsp_cache (preserving .empty-cwd/.watchdog), runtime_release (numeric build retention), and orphan_log", async () => {
		let now = Date.now();
		const env = makeEnv({
			gcOptions: {
				disableAutoSweep: true,
				now: () => now,
				uploadGraceMs: 30 * DAY_MS,
			},
		});
		const client = env.connect("admin");

		// 1. Uploads: old (40d) vs recent (2d) vs active in-flight upload.
		const oldDay = join(env.home.uploads, "2026-10-01");
		const recentDay = join(env.home.uploads, "2026-12-28");
		mkdirSync(oldDay, { recursive: true });
		mkdirSync(recentDay, { recursive: true });
		const oldUpload = join(oldDay, "old.txt");
		const recentUpload = join(recentDay, "recent.txt");
		writeFileSync(oldUpload, "old upload payload");
		writeFileSync(recentUpload, "recent upload payload");
		ageTree(oldUpload, now - 40 * DAY_MS);
		ageTree(recentUpload, now - 2 * DAY_MS);
		const inflight = await client.request<{ upload: string; path: string }>("fs.uploadStart", { name: "active.bin", size: 100 });

		// 2. Tectonic cache dir.
		const tecEntry = join(env.home.toolsTectonicDir, "0.17.0-6ffe055852f8");
		mkdirSync(join(tecEntry, "cache"), { recursive: true });
		writeFileSync(join(tecEntry, "cache", "fmt.dat"), "tex-cache-bytes");

		// 3. LSP cache dir + internal .empty-cwd & .watchdog files that MUST NEVER be removed!
		const lspServerDir = join(env.home.toolsLspDir, "typescript-language-server");
		const lspEmptyCwd = join(env.home.toolsLspDir, ".empty-cwd");
		const lspWatchdog = join(env.home.toolsLspDir, ".watchdog-deadbeef.mjs");
		mkdirSync(lspServerDir, { recursive: true });
		mkdirSync(lspEmptyCwd, { recursive: true });
		writeFileSync(join(lspServerDir, "server.js"), "console.log('lsp')");
		writeFileSync(lspWatchdog, "// watchdog");

		// 4. Runtime releases: b2 (old), b5 (previous), b8 (current), b10 (newest staged — numeric > b8 & b2!).
		const releasesRoot = join(env.home.home, "runtime", "releases");
		const relB2 = join(releasesRoot, "b2-0.10.0");
		const relB5 = join(releasesRoot, "b5-0.10.5");
		const relB8 = join(releasesRoot, "b8-0.11.0");
		const relB10 = join(releasesRoot, "b10-0.12.0");
		for (const d of [relB2, relB5, relB8, relB10]) {
			mkdirSync(d, { recursive: true });
			writeFileSync(join(d, "manifest.json"), "{}");
		}
		symlinkSync(relB8, env.home.runtimeLink);
		symlinkSync(relB5, env.home.previousRuntimeLink);

		// 5. Terminal logs: one live terminal (kept) + one orphaned .log and .log.1 (cleaned).
		const term = await client.request<{ terminal: { terminalId: string } }>("term.create", {
			cols: 80,
			rows: 24,
			cwd: env.workspace.dir,
			argv: ["/bin/sh", "-c", "sleep 30"],
		});
		const orphanLog = join(env.home.logs, "t00000000deadbeef.log");
		const orphanLog1 = join(env.home.logs, "t00000000deadbeef.log.1");
		writeFileSync(orphanLog, "orphaned log data");
		writeFileSync(orphanLog1, "orphaned rotated log data");
		ageTree(orphanLog, now - 5 * 60_000);
		ageTree(orphanLog1, now - 5 * 60_000);

		const scan = await client.request<NodeGcScanResult>("node.gc_scan", { limit: 50 });
		const byPath = new Map(scan.items.map((item) => [item.path, item]));

		expect(byPath.get(realpathSync(oldUpload))).toMatchObject({ kind: "upload", state: "clean_stale" });
		expect(byPath.get(realpathSync(recentUpload))).toMatchObject({ kind: "upload", state: "active_protected", reason: "recent" });
		expect(byPath.get(realpathSync(inflight.path))).toMatchObject({ kind: "upload", state: "active_protected", reason: "process" });

		expect(byPath.get(realpathSync(tecEntry))).toMatchObject({ kind: "tectonic_cache", state: "clean_stale" });
		expect(byPath.get(realpathSync(lspServerDir))).toMatchObject({ kind: "lsp_cache", state: "clean_stale" });
		expect(byPath.has(realpathSync(lspEmptyCwd))).toBe(false);
		expect(byPath.has(realpathSync(lspWatchdog))).toBe(false);

		expect(byPath.get(realpathSync(relB2))).toMatchObject({ kind: "runtime_release", state: "clean_stale" });
		expect(byPath.get(realpathSync(relB5))).toMatchObject({ kind: "runtime_release", state: "active_protected", reason: "process" });
		expect(byPath.get(realpathSync(relB8))).toMatchObject({ kind: "runtime_release", state: "active_protected", reason: "process" });
		expect(byPath.get(realpathSync(relB10))).toMatchObject({ kind: "runtime_release", state: "active_protected", reason: "process" });

		expect(byPath.get(realpathSync(orphanLog))).toMatchObject({ kind: "orphan_log", state: "clean_stale" });
		expect(byPath.get(realpathSync(orphanLog1))).toMatchObject({ kind: "orphan_log", state: "clean_stale" });
		expect(byPath.has(join(realpathSync(env.home.logs), `${term.terminal.terminalId}.log`))).toBe(false);

		// Clean upload, tectonic_cache, lsp_cache via node.gc_run.
		const toRun = [
			byPath.get(realpathSync(oldUpload))!.candidateId,
			byPath.get(realpathSync(tecEntry))!.candidateId,
			byPath.get(realpathSync(lspServerDir))!.candidateId,
		];
		const runRes = await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: toRun });
		expect(runRes.results.map((r) => r.status)).toEqual(["removed", "removed", "removed"]);
		expect(existsSync(oldUpload)).toBe(false);
		expect(existsSync(oldDay)).toBe(false); // empty date dir cleaned!
		expect(existsSync(recentUpload)).toBe(true);
		expect(existsSync(tecEntry)).toBe(false);
		expect(existsSync(lspServerDir)).toBe(false);
		expect(existsSync(lspEmptyCwd)).toBe(true);
		expect(existsSync(lspWatchdog)).toBe(true);

		// Boot sweep removes old release b2 + orphan logs while retaining current (b8), previous (b5), newest staged (b10), and active terminal log!
		const bootReport = await env.daemon.gc.runBootSweep();
		expect(bootReport.removedReleases).toBe(1);
		expect(bootReport.removedLogs).toBe(2);
		expect(existsSync(relB2)).toBe(false);
		expect(existsSync(relB5)).toBe(true);
		expect(existsSync(relB8)).toBe(true);
		expect(existsSync(relB10)).toBe(true);
		expect(existsSync(orphanLog)).toBe(false);
		expect(existsSync(orphanLog1)).toBe(false);

		await client.request("fs.uploadCancel", { upload: inflight.upload });
		await client.request("term.kill", { terminalId: term.terminal.terminalId, signal: "SIGKILL" });
		client.close();
	});

	it("enforces owner-only auth (cloud_agent.req denied with forbidden), rejects expired/unknown/cross-peer candidateIds, paginates cleanly, and causes zero side effects on gc_scan", async () => {
		let now = Date.now();
		const env = makeEnv({
			gcOptions: {
				disableAutoSweep: true,
				now: () => now,
				candidateTtlMs: 5 * 60_000,
			},
		});

		// 1. Zero side effects on gc_scan when node.sqlite does not yet exist!
		expect(existsSync(env.home.db)).toBe(false);
		const peer1 = env.connectPeer("admin", "owner-1", "1".repeat(64));
		const peer2 = env.connectPeer("admin", "owner-2", "2".repeat(64));

		const emptyScan = await peer1.client.request<NodeGcScanResult>("node.gc_scan");
		expect(emptyScan.items).toEqual([]);
		expect(existsSync(env.home.db)).toBe(false); // ZERO SQLite file creation during gc_scan!

		// 2. Cloud Bot / cloud_agent.req unconditionally denied with code: "forbidden"!
		await env.daemon.handleCloudWelcome({
			tenantId: "tenant-auth",
			pairingGen: 1,
			snapshotRev: 0,
			botMinEpochs: {},
		});
		env.daemon.setCloudControlReady(true, true);
		const botAuthority = {
			actor: { kind: "bot", id: "bot-1" },
			controller: { conversationId: "conv-1", controllerGeneration: 1, botEpoch: 1 },
			trustClass: "owner_trusted",
			projectId: null,
			bounds: { execFloor: "full", allowedTools: [], allowedMemoryScopes: [] },
			expiresAt: now + 60_000,
		};
		const cloudScanRes = await env.daemon.handleCloudAgentRequest({
			type: "cloud_agent.req",
			opId: "op_gc_scan_denied",
			connGen: 1,
			op: "node.gc_scan",
			authority: botAuthority,
			params: {},
			runEpoch: 1,
			taskId: "t1",
			payloadDigest: "d",
		});
		expect(cloudScanRes).toMatchObject({ ok: false, error: { code: "forbidden" } });

		const cloudRunRes = await env.daemon.handleCloudAgentRequest({
			type: "cloud_agent.req",
			opId: "op_gc_run_denied",
			connGen: 1,
			op: "node.gc_run",
			authority: botAuthority,
			params: { candidateIds: ["abc"] },
			runEpoch: 1,
			taskId: "t2",
			payloadDigest: "d",
		});
		expect(cloudRunRes).toMatchObject({ ok: false, error: { code: "forbidden" } });

		// 3. Seed 5 orphan logs for pagination, peer scoping, and TTL expiry tests.
		for (let i = 0; i < 5; i++) {
			const f = join(env.home.logs, `t000000000000000${i}.log`);
			writeFileSync(f, `log-${i}`);
			ageTree(f, now - 5 * 60_000);
		}

		// Pagination with limit: 2 traverses all 5 items cleanly.
		const p1 = await peer1.client.request<NodeGcScanResult>("node.gc_scan", { limit: 2 });
		expect(p1.items).toHaveLength(2);
		expect(p1.nextCursor).toBeTruthy();
		const p2 = await peer1.client.request<NodeGcScanResult>("node.gc_scan", { cursor: p1.nextCursor, limit: 2 });
		expect(p2.items).toHaveLength(2);
		expect(p2.nextCursor).toBeTruthy();
		const p3 = await peer1.client.request<NodeGcScanResult>("node.gc_scan", { cursor: p2.nextCursor, limit: 2 });
		expect(p3.items).toHaveLength(1);
		expect(p3.nextCursor).toBeUndefined();
		const allIds = [...p1.items, ...p2.items, ...p3.items].map((i) => i.candidateId);
		expect(new Set(allIds).size).toBe(5);

		// Cross-peer candidateId MUST fail (peer-scoped)!
		const crossPeer = await peer2.client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [allIds[0]!] });
		expect(crossPeer.results[0]).toMatchObject({ candidateId: allIds[0], status: "failed" });

		// Unknown candidateId fails cleanly.
		const unknownRes = await peer1.client.request<NodeGcRunResult>("node.gc_run", { candidateIds: ["unknown_id_12345"] });
		expect(unknownRes.results[0]).toMatchObject({ candidateId: "unknown_id_12345", status: "failed" });

		// Malformed requests rejected with invalid at protocol level (client paths, empty, forceDirty > 1).
		expect(await peer1.client.requestError("node.gc_run", { candidateIds: ["/tmp/evil"] })).toMatchObject({ code: "invalid" });
		expect(await peer1.client.requestError("node.gc_run", { candidateIds: [] })).toMatchObject({ code: "invalid" });
		expect(
			await peer1.client.requestError("node.gc_run", { candidateIds: [allIds[0]!, allIds[1]!], forceDirty: true }),
		).toMatchObject({ code: "invalid" });

		// Expired candidateId (> 5 min TTL) fails cleanly!
		now += 6 * 60_000;
		const expiredRes = await peer1.client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [allIds[0]!] });
		expect(expiredRes.results[0]).toMatchObject({ candidateId: allIds[0], status: "failed" });

		// Seed a private dir row, snapshot node.sqlite mtime/size, verify gc_scan causes ZERO SQLite writes!
		const tmpDir = ensurePrivateAgentDir(env.home.home, "agent_tmp", "a-readonly");
		const db = openNodeDb(env.home.db);
		try {
			upsertPrivateAgentAllocation(db, {
				kind: "agent_tmp",
				agentId: "a-readonly",
				sessionId: "sess-readonly",
				...tmpDir,
			});
		} finally {
			db.close();
		}
		const beforeStat = statSync(env.home.db);
		await peer1.client.request<NodeGcScanResult>("node.gc_scan");
		const afterStat = statSync(env.home.db);
		expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
		expect(afterStat.size).toBe(beforeStat.size);

		peer1.client.close();
		peer2.client.close();
	});

	it("binds user worktree allocations on Human agent.spawn, protects while session exists, and transitions active -> closing on agent.delete", async () => {
		let now = Date.now();
		const env = makeEnv({
			gcOptions: { disableAutoSweep: true, now: () => now, worktreeGraceMs: 7 * DAY_MS },
		});
		const { repo } = makeRepoWithRemote(env.workspace.dir, "humanbind");
		const checkout = (await env.daemon.checkouts.scan()).checkouts.find((c) => c.path === repo)!;
		const client = env.connect("admin");

		const created = await client.request<{ worktree: Worktree }>("worktree.create", {
			checkoutId: checkout.id,
			name: "feat/bound-session",
		});
		git(created.worktree.path, "push", "-q", "-u", "origin", "feat/bound-session");

		const spawned = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: created.worktree.path },
		});
		const { agentId, sessionId } = spawned.agent;

		// Verify node_allocations bound to agent_id & session_id.
		{
			const db = openNodeDb(env.home.db);
			try {
				const row = db
					.prepare("SELECT status, agent_id, session_id, purpose FROM node_allocations WHERE canonical_dest = ?")
					.get(created.worktree.path) as Record<string, unknown> | undefined;
				expect(row).toMatchObject({ status: "active", agent_id: agentId, session_id: sessionId, purpose: "user" });
			} finally {
				db.close();
			}
		}

		// Even if created 10 days ago, while the session exists, the worktree stays active_protected!
		{
			const db = openNodeDb(env.home.db);
			try {
				db.prepare("UPDATE node_allocations SET created_at = ? WHERE canonical_dest = ?").run(now - 10 * DAY_MS, created.worktree.path);
			} finally {
				db.close();
			}
		}
		const scanWhileBound = await client.request<NodeGcScanResult>("node.gc_scan");
		const boundItem = scanWhileBound.items.find((i) => i.path === created.worktree.path)!;
		expect(boundItem).toMatchObject({ state: "active_protected", owner: { agentId, sessionId } });
		expect(["process", "session"]).toContain(boundItem.reason);

		// Delete session -> allocation transitions active -> closing with detached_at = real Date.now()!
		await client.request("agent.delete", { sessionId });
		{
			const db = openNodeDb(env.home.db);
			try {
				const row = db
					.prepare("SELECT status, detached_at FROM node_allocations WHERE canonical_dest = ?")
					.get(created.worktree.path) as { status?: string; detached_at?: number | null } | undefined;
				expect(row?.status).toBe("closing");
				expect(typeof row?.detached_at).toBe("number");
			} finally {
				db.close();
			}
		}

		// Immediately after delete (within 7d of detached_at): protected("recent").
		const scanRecent = await client.request<NodeGcScanResult>("node.gc_scan");
		expect(scanRecent.items.find((i) => i.path === created.worktree.path)).toMatchObject({
			state: "active_protected",
			reason: "recent",
		});

		// Advance clock past 7d after detachment -> clean_stale -> removed cleanly!
		now += 8 * DAY_MS;
		const scanStale = await client.request<NodeGcScanResult>("node.gc_scan");
		const staleItem = scanStale.items.find((i) => i.path === created.worktree.path)!;
		expect(staleItem.state).toBe("clean_stale");
		const runRes = await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [staleItem.candidateId] });
		expect(runRes.results[0]).toMatchObject({ status: "removed" });
		expect(existsSync(created.worktree.path)).toBe(false);
		expect(git(repo, "branch", "--list", "feat/bound-session")).toContain("feat/bound-session");
		client.close();
	}, 20_000);

	it("regression: directional lease allows gc_run while terminal is in main checkout, walk exhaustion fails closed on non-empty agent-scratch, recent orphan logs stay protected, >1024 items keep page-1 valid, revocation evicts candidates, and reusing a closing worktree reactivates it", async () => {
		let now = Date.now();
		const env = makeEnv({
			gcOptions: {
				disableAutoSweep: true,
				now: () => now,
				worktreeGraceMs: 7 * DAY_MS,
				scratchGraceMs: 7 * DAY_MS,
				scanMaxWalkEntries: 0,
			},
		});
		const { client } = env.connectPeer("admin", "owner-reg", "a".repeat(64));

		// P0-2: Exhausted WalkBudget MUST fail closed on non-empty agent-scratch (NEVER clean_stale!).
		const scratch = ensurePrivateAgentDir(env.home.home, "agent_scratch", "a-nonempty-exhausted");
		writeFileSync(join(scratch.destDir, "precious.txt"), "do not delete\n");
		ageTree(scratch.destDir, now - 15 * DAY_MS);
		// P1-5: `ageTree` rewrites birthtime on macOS, so re-read the identity after aging —
		// the recorded allocation must describe the directory as it currently exists.
		const agedScratch = { ...scratch, dirIdentity: dirIdentityOfPath(scratch.destDir)! };
		{
			const db = openNodeDb(env.home.db);
			try {
				upsertPrivateAgentAllocation(db, {
					kind: "agent_scratch",
					agentId: "a-nonempty-exhausted",
					sessionId: "sess-nonempty-exhausted",
					...agedScratch,
				});
				db.prepare("UPDATE node_allocations SET status = 'closing', created_at = ?, detached_at = ? WHERE allocation_id = ?").run(
					now - 15 * DAY_MS,
					now - 15 * DAY_MS,
					"alloc_scratch_a-nonempty-exhausted",
				);
			} finally {
				db.close();
			}
		}

		const scanExhausted = await client.request<NodeGcScanResult>("node.gc_scan", { limit: 50 });
		const scratchItem = scanExhausted.items.find((i) => i.path === scratch.destDir)!;
		expect(scratchItem.state).toBe("active_protected");
		expect(scratchItem.reason).toBe("recent");
		const sweepExhausted = await env.daemon.gc.runIdleSweep();
		expect(sweepExhausted.removedScratch).toBe(0);
		expect(existsSync(join(scratch.destDir, "precious.txt"))).toBe(true);
		const runNoForce = await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [scratchItem.candidateId], forceDirty: false });
		expect(runNoForce.results[0]).toMatchObject({ status: "needs_force" });
		expect(existsSync(join(scratch.destDir, "precious.txt"))).toBe(true);

		// P1-6a: Recent orphan log (< 60s) stays protected on manual gc_run, but runBootSweep removes it!
		const recentLog = join(env.home.logs, "t00000000recent01.log");
		writeFileSync(recentLog, "fresh orphan log");
		ageTree(recentLog, now - 10_000);
		const scanLog = await client.request<NodeGcScanResult>("node.gc_scan", { limit: 50 });
		const recentLogItem = scanLog.items.find((i) => i.path === realpathSync(recentLog))!;
		expect(recentLogItem).toMatchObject({ kind: "orphan_log", state: "active_protected", reason: "recent" });
		const runRecentLog = await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [recentLogItem.candidateId] });
		expect(runRecentLog.results[0]).toMatchObject({ status: "protected", reason: "recent" });
		expect(existsSync(recentLog)).toBe(true);

		// P1-6b: >1,024 tail active_protected items MUST NOT evict Page 1 clean_stale candidateIds!
		const oldLog = join(env.home.logs, "t00000000oldclean.log");
		writeFileSync(oldLog, "old clean log");
		ageTree(oldLog, now - 10 * 60_000);
		for (let i = 0; i < 1_050; i++) {
			const f = join(env.home.logs, `t1${String(i).padStart(7, "0")}.log`);
			writeFileSync(f, "x");
			ageTree(f, now - 5_000);
		}
		const page1 = await client.request<NodeGcScanResult>("node.gc_scan", { limit: 10 });
		expect(page1.nextCursor).toBeTruthy();
		const oldLogItem = page1.items.find((i) => i.path === realpathSync(oldLog))!;
		expect(oldLogItem).toBeDefined();
		expect(oldLogItem.state).toBe("clean_stale");
		const runPage1 = await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [oldLogItem.candidateId] });
		expect(runPage1.results[0]).toMatchObject({ status: "removed" });
		expect(existsSync(oldLog)).toBe(false);

		// P1-2: Revoking client fingerprint immediately evicts issued candidates & cursors!
		const oldLog2 = join(env.home.logs, "t00000000oldclean2.log");
		writeFileSync(oldLog2, "old clean log 2");
		ageTree(oldLog2, now - 10 * 60_000);
		const preRevoke = await client.request<NodeGcScanResult>("node.gc_scan", { limit: 10 });
		const oldLog2Item = preRevoke.items.find((i) => i.path === realpathSync(oldLog2))!;
		env.daemon.gc.onClientRevoked("a".repeat(64));
		const afterRevoke = await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [oldLog2Item.candidateId] });
		expect(afterRevoke.results[0]).toMatchObject({ status: "failed" });
		expect(existsSync(oldLog2)).toBe(true);

		client.close();

		// P0-1 + P1-7 with normal WalkBudget:
		// 1) Active terminal in main checkout does NOT block gc_run on descendant user worktree.
		// 2) Spawning Agent B into a 'closing' worktree reactivates it to 'active' and clears detached_at.
		let now2 = Date.now();
		const env2 = makeEnv({
			gcOptions: { disableAutoSweep: true, now: () => now2, worktreeGraceMs: 7 * DAY_MS },
		});
		const { repo: repo2 } = makeRepoWithRemote(env2.workspace.dir, "reuse");
		const checkout2 = (await env2.daemon.checkouts.scan()).checkouts.find((c) => c.path === repo2)!;
		const client2 = env2.connect("admin");

		// Open a live terminal in the main checkout directory (ancestor of <commonDir>/pika/worktrees/user/*).
		const termInMain = await client2.request<{ terminal: { terminalId: string } }>("term.create", {
			cols: 80,
			rows: 24,
			cwd: repo2,
			argv: ["/bin/sh", "-c", "sleep 30"],
		});

		const wtRes = await client2.request<{ worktree: Worktree }>("worktree.create", {
			checkoutId: checkout2.id,
			name: "feat/reused-closing",
		});
		git(wtRes.worktree.path, "push", "-q", "-u", "origin", "feat/reused-closing");

		// Spawn Agent A, then delete Agent A -> transitions allocation to 'closing'.
		const a1 = await client2.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: wtRes.worktree.path },
		});
		await client2.request("agent.delete", { sessionId: a1.agent.sessionId });
		{
			const db = openNodeDb(env2.home.db);
			try {
				const row = db
					.prepare("SELECT status, detached_at FROM node_allocations WHERE canonical_dest = ?")
					.get(wtRes.worktree.path) as { status: string; detached_at: number | null };
				expect(row.status).toBe("closing");
				expect(row.detached_at).not.toBeNull();
			} finally {
				db.close();
			}
		}

		// Spawn Agent B into the SAME 'closing' worktree -> MUST reactivate to 'active', detached_at = NULL!
		const a2 = await client2.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: wtRes.worktree.path },
		});
		{
			const db = openNodeDb(env2.home.db);
			try {
				const row = db
					.prepare("SELECT status, detached_at, agent_id, session_id FROM node_allocations WHERE canonical_dest = ?")
					.get(wtRes.worktree.path) as { status: string; detached_at: number | null; agent_id: string; session_id: string };
				expect(row).toEqual({
					status: "active",
					detached_at: null,
					agent_id: a2.agent.agentId,
					session_id: a2.agent.sessionId,
				});
			} finally {
				db.close();
			}
		}

		// Delete Agent B, advance clock > 7d, and verify gc_run removes worktree EVEN WHILE terminal in main repo is alive!
		await client2.request("agent.delete", { sessionId: a2.agent.sessionId });
		now2 += 8 * DAY_MS;
		const scan2 = await client2.request<NodeGcScanResult>("node.gc_scan");
		const wtItem = scan2.items.find((i) => i.path === wtRes.worktree.path)!;
		expect(wtItem.state).toBe("clean_stale");
		const run2 = await client2.request<NodeGcRunResult>("node.gc_run", { candidateIds: [wtItem.candidateId] });
		expect(run2.results[0]).toMatchObject({ status: "removed" });
		expect(existsSync(wtRes.worktree.path)).toBe(false);

		await client2.request("term.kill", { terminalId: termInMain.terminal.terminalId, signal: "SIGKILL" });
		client2.close();
	}, 30_000);
});
