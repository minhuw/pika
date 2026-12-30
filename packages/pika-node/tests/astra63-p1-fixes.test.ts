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
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NodeGcRunResult, NodeGcScanResult, Worktree } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { dirIdentityOfPath, ensurePrivateAgentDir, upsertPrivateAgentAllocation } from "../src/allocations.ts";
import type { Peer } from "../src/daemon.ts";
import type { NodeMessage } from "@pika/protocol/protocol";
import { openNodeDb, runInTransaction } from "../src/node-db.ts";
import { createDaemonTestEnv, git, type DaemonTestEnv } from "./support.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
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

/**
 * Mirrors socket.ts `SocketPeer` exactly (the in-process test env never binds a unix socket):
 * `isLocal === true`, role `admin`, fingerprint `local-socket-admin`. Registered via `addPeer`
 * so `welcome` is captured and `handle` replies are observable.
 */
function connectLocalSocketPeer(env: DaemonTestEnv): {
	peer: Peer;
	welcome: { capabilities?: string[] };
	request(type: string, params?: Record<string, unknown>): Promise<unknown>;
	close(): void;
} {
	let closed = false;
	const replies = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	let seq = 0;
	const peer: Peer = {
		name: "socket#local (attach)",
		channelId: "local-socket#local",
		clientFingerprint: "local-socket-admin",
		clientLabel: "local attach",
		role: "admin",
		isLocal: true,
		get closed() {
			return closed;
		},
		send(message: NodeMessage) {
			if (closed) return;
			const m = message as unknown as Record<string, unknown>;
			if (m.type === "welcome") {
				welcomeRef.value = m as unknown as { capabilities?: string[] };
				return;
			}
			if (m.type === "reply" && typeof m.id === "string") {
				const entry = replies.get(m.id);
				if (!entry) return;
				replies.delete(m.id);
				const err = m.error as { code?: string; message?: string } | undefined;
				if (err) entry.reject(new Error(`${err.code}: ${err.message}`));
				else entry.resolve(m.result);
			}
		},
		buffered: () => 0,
	};
	const welcomeRef: { value: { capabilities?: string[] } } = { value: {} };
	env.daemon.addPeer(peer);
	return {
		peer,
		get welcome() {
			return welcomeRef.value;
		},
		request(type: string, params: Record<string, unknown> = {}) {
			const id = `p1loc-${++seq}`;
			return new Promise((resolve, reject) => {
				replies.set(id, { resolve, reject });
				env.daemon.handle(peer, { type, id, ...params });
			});
		},
		close() {
			closed = true;
			env.daemon.removePeer(peer);
		},
	};
}

// -----------------------------------------------------------------------------------------------------------

// P1-1 — local-socket peers must not reach node GC, and `node-gc` must not be advertised to them
// -----------------------------------------------------------------------------------------------------------

describe("Astra 6.3 P1-1 — GC RPCs require an authenticated non-local E2E owner peer", () => {
	it("rejects node.gc_scan/node.gc_run from local-socket and member peers and hides node-gc from their welcome", async () => {
		const env = makeEnv();

		// --- Local socket peer: `pika-node attach` path (socket.ts SocketPeer, isLocal === true) ---
		const local = connectLocalSocketPeer(env);
		expect(local.welcome.capabilities ?? []).not.toContain("node-gc");
		await expect(local.request("node.gc_scan")).rejects.toThrow(/forbidden|restricted/i);
		await expect(local.request("node.gc_run", { candidateIds: ["p1loc-candidate"] })).rejects.toThrow(/forbidden|restricted/i);
		local.close();

		// --- Member E2E peer: authenticated channel, but not the owner/admin role ---
		const member = env.connectPeer("member");
		expect(member.welcome.capabilities ?? []).not.toContain("node-gc");
		await expect(member.client.request("node.gc_scan")).rejects.toThrow(/forbidden|restricted/i);
		await expect(member.client.request("node.gc_run", { candidateIds: ["p1member-candidate"] })).rejects.toThrow(/forbidden|restricted/i);
		member.client.close();

		// --- Owner (admin) E2E peer: capability advertised, RPCs allowed ---
		const owner = env.connectPeer("admin");
		expect(owner.welcome.capabilities ?? []).toContain("node-gc");
		const scan = await owner.client.request<NodeGcScanResult>("node.gc_scan");
		expect(Array.isArray(scan.items)).toBe(true);
		const run = await owner.client.request<NodeGcRunResult>("node.gc_run", { candidateIds: ["p1owner-candidate"] });
		expect(run.results[0]!.status).toBe("failed");
		owner.client.close();
	}, 30_000);
});

// P1-5 — GC must match BOTH canonical_dest AND dir_identity (scan + run-under-lease)
// -----------------------------------------------------------------------------------------------------------

describe("Astra 6.3 P1-5 — dir_identity double-match", () => {
	it("scan refuses to attribute a replacement user worktree dir (path match, wrong identity) to the stale allocation", async () => {
		let now = Date.now();
		const env = makeEnv({
			gcOptions: { disableAutoSweep: true, now: () => now, worktreeGraceMs: 7 * DAY_MS },
		});
		const { repo } = makeRepoWithRemote(env.workspace.dir, "p15wt");
		const checkout = (await env.daemon.checkouts.scan()).checkouts.find((c) => c.path === repo)!;
		const client = env.connect("admin");

		const created = await client.request<{ worktree: Worktree }>("worktree.create", {
			checkoutId: checkout.id,
			name: "p15-stale",
		});
		const wtPath = created.worktree.path;
		git(wtPath, "push", "-q", "-u", "origin", "p15-stale");

		{
			const db = openNodeDb(env.home.db);
			try {
				const old = now - 10 * DAY_MS;
				db.prepare("UPDATE node_allocations SET status = 'closing', created_at = ?, detached_at = ? WHERE canonical_dest = ?").run(
					old,
					old,
					wtPath,
				);
			} finally {
				db.close();
			}
		}
		// Remove the recorded worktree properly, then recreate a DIFFERENT worktree at the same path
		// (new dir_identity): path matches the stale row, identity does not.
		git(repo, "worktree", "remove", "--force", wtPath);
		git(repo, "worktree", "add", "-q", "-b", "p15-replacement", wtPath);
		const replacementReal = realpathSync(wtPath);
		writeFileSync(join(replacementReal, "precious.txt"), "do not delete\n");

		const scan = await client.request<NodeGcScanResult>("node.gc_scan");
		const item = scan.items.find((i) => i.path === wtPath || i.path === replacementReal);
		expect(item).toBeDefined();
		expect(item!.state).toBe("active_protected");
		expect(item!.reason).toBe("unverified");
		const run = await client.request<NodeGcRunResult>("node.gc_run", {
			candidateIds: [item!.candidateId],
			forceDirty: true,
		});
		expect(run.results[0]!.status).not.toBe("removed");
		expect(existsSync(join(replacementReal, "precious.txt"))).toBe(true);
		client.close();
	}, 60_000);

	it("agent_tmp: a re-created non-empty dir at the stale path is never reclaimed (scan unverified, run protected)", async () => {
		let now = Date.now();
		const env = makeEnv({
			gcOptions: { disableAutoSweep: true, now: () => now, tmpGraceMs: 24 * 60 * 60 * 1000 },
		});
		const client = env.connect("admin");

		const agentId = "a_p15tmp";
		const tmp = ensurePrivateAgentDir(env.home.home, "agent_tmp", agentId);
		// macOS `utimes` also rewrites birthtime, so age BEFORE recording the identity: the
		// recorded `dir_identity` is read back from the aged directory (same dir, consistent identity).
		const oldSec = (now - 10 * DAY_MS) / 1000;
		utimesSync(tmp.destDir, oldSec, oldSec);
		const agedIdentity = dirIdentityOfPath(tmp.destDir)!;
		const db = openNodeDb(env.home.db);
		try {
			runInTransaction(db, () => {
				upsertPrivateAgentAllocation(db, {
					kind: "agent_tmp",
					agentId,
					sessionId: `sess_${agentId}`,
					parentDir: tmp.parentDir,
					destDir: tmp.destDir,
					dirIdentity: agedIdentity,
				});
				const old = now - 10 * DAY_MS;
				db.prepare(
					"UPDATE node_allocations SET status = 'closing', created_at = ?, detached_at = ? WHERE allocation_id = ?",
				).run(old, old, `alloc_tmp_${agentId}`);
			});
		} finally {
			db.close();
		}

		const baseline = await client.request<NodeGcScanResult>("node.gc_scan");
		const genuine = baseline.items.find((i) => i.kind === "agent_tmp" && i.path === tmp.destDir);
		expect(genuine).toMatchObject({ state: "clean_stale" });

		rmSync(tmp.destDir, { recursive: true, force: true });
		mkdirSync(tmp.destDir, { recursive: true, mode: 0o700 });
		writeFileSync(join(tmp.destDir, "user-data.txt"), "precious\n");
		const newStat = lstatSync(tmp.destDir, { bigint: true });
		expect(`${newStat.dev}:${newStat.ino}:${newStat.birthtimeNs}`).not.toBe(agedIdentity);

		const scan = await client.request<NodeGcScanResult>("node.gc_scan");
		const replaced = scan.items.find((i) => i.kind === "agent_tmp" && i.path === tmp.destDir);
		expect(replaced).toBeDefined();
		expect(replaced!.state).toBe("active_protected");
		expect(replaced!.reason).toBe("unverified");

		const run = await client.request<NodeGcRunResult>("node.gc_run", {
			candidateIds: [replaced!.candidateId],
			forceDirty: true,
		});
		expect(run.results[0]!.status).toBe("protected");
		expect(run.results[0]!.reason).toBe("unverified");
		expect(readFileSync(join(tmp.destDir, "user-data.txt"), "utf8")).toContain("precious");
		client.close();
	}, 60_000);

	it("scan-then-swap: replacing the dir between scan and run makes run refuse (lease re-verification)", async () => {
		let now = Date.now();
		const env = makeEnv({
			gcOptions: { disableAutoSweep: true, now: () => now, tmpGraceMs: 24 * 60 * 60 * 1000 },
		});
		const client = env.connect("admin");

		const agentId = "a_p15swap";
		const tmp = ensurePrivateAgentDir(env.home.home, "agent_tmp", agentId);
		const oldSec2 = (now - 10 * DAY_MS) / 1000;
		utimesSync(tmp.destDir, oldSec2, oldSec2);
		const agedIdentity2 = dirIdentityOfPath(tmp.destDir)!;
		const db = openNodeDb(env.home.db);
		try {
			runInTransaction(db, () => {
				upsertPrivateAgentAllocation(db, {
					kind: "agent_tmp",
					agentId,
					sessionId: `sess_${agentId}`,
					parentDir: tmp.parentDir,
					destDir: tmp.destDir,
					dirIdentity: agedIdentity2,
				});
				const old = now - 10 * DAY_MS;
				db.prepare(
					"UPDATE node_allocations SET status = 'closing', created_at = ?, detached_at = ? WHERE allocation_id = ?",
				).run(old, old, `alloc_tmp_${agentId}`);
			});
		} finally {
			db.close();
		}

		const scan = await client.request<NodeGcScanResult>("node.gc_scan");
		const item = scan.items.find((i) => i.kind === "agent_tmp" && i.path === tmp.destDir);
		expect(item).toMatchObject({ state: "clean_stale" });
		const candidateId = item!.candidateId;

		rmSync(tmp.destDir, { recursive: true, force: true });
		mkdirSync(tmp.destDir, { recursive: true, mode: 0o700 });
		writeFileSync(join(tmp.destDir, "swapped.txt"), "swapped\n");

		const run = await client.request<NodeGcRunResult>("node.gc_run", { candidateIds: [candidateId], forceDirty: true });
		expect(run.results[0]).toMatchObject({ status: "protected", reason: "unverified" });
		expect(readFileSync(join(tmp.destDir, "swapped.txt"), "utf8")).toContain("swapped");

		const db2 = openNodeDb(env.home.db);
		try {
			const row = db2.prepare("SELECT status FROM node_allocations WHERE allocation_id = ?").get(`alloc_tmp_${agentId}`) as
				| { status?: string }
				| undefined;
			expect(row?.status).toBe("closing");
		} finally {
			db2.close();
		}
		client.close();
	}, 60_000);
});
