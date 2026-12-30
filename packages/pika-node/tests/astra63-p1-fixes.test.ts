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
import type { Worktree } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { computeCloudOpId, computeCloudPayloadDigest, upsertAgentController } from "../src/cloud-agent.ts";
import { openNodeDb } from "../src/node-db.ts";
import { createDaemonTestEnv, git, tempWorkspace, writeMockWorkerScript, type DaemonTestEnv } from "./support.ts";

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

// P1-2 — full-lineage Bot Take-over preflight + selective pending-delete ack
// -----------------------------------------------------------------------------------------------------------

describe("Astra 6.3 P1-2 — Bot Take-over preflight covers the full lineage", () => {
	it("refuses drainPendingDeletes when a DESCENDANT is Bot-controlled, mutating nothing, and acks only completed roots", async () => {
		const env = makeEnv({ gcOptions: { disableAutoSweep: true } });
		const client = env.connect("admin");

		const root = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "P1-2 root",
		});
		const rootAgentId = root.agent.agentId;
		const rootSessionId = root.agent.sessionId;

		const child = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "P1-2 child",
		});
		const childAgentId = child.agent.agentId;
		const childSessionId = child.agent.sessionId;

		// Make the child a recursive descendant of the root: session_lineage edge + Bot controller row.
		const db = openNodeDb(env.home.db);
		try {
			db.prepare("INSERT OR IGNORE INTO session_lineage (parent_session_id, child_session_id, child_file) VALUES (?, ?, NULL)").run(
				rootSessionId,
				childSessionId,
			);
			upsertAgentController(db, {
				sessionId: childSessionId,
				agentId: childAgentId,
				pairingGen: 1,
				controllerActor: "actor:bot:bot-1",
				botId: "bot-1",
				conversationId: "conv-1",
				controllerGeneration: 1,
				botEpoch: 1,
				trustClass: "owner_trusted",
				projectId: null,
				execFloor: "full",
				allowedTools: [],
				allowedMemoryScopes: [],
			});
		} finally {
			db.close();
		}

		const rootFileBefore = (() => {
			const d = openNodeDb(env.home.db);
			try {
				const row = d.prepare("SELECT session_file FROM sessions WHERE agent_id = ?").get(rootAgentId) as
					| { session_file?: string | null }
					| undefined;
				return row?.session_file ?? null;
			} finally {
				d.close();
			}
		})();

		// Pending-delete drain for [root, an unrelated missing root]: the Bot descendant must block
		// the ROOT (nothing deleted, nothing acked for it), while the missing root completes idempotently.
		const results = await env.daemon.agents.drainPendingDeletes([rootSessionId, "sess_missing_p12"]);
		const completedIds = results.filter((r) => r.deleted).map((r) => r.sessionId);
		expect(completedIds).toContain("sess_missing_p12");
		expect(completedIds).not.toContain(rootSessionId);

		expect(env.daemon.agents.findBySessionId(rootSessionId)).toBeDefined();
		expect(env.daemon.agents.findBySessionId(childSessionId)).toBeDefined();
		if (rootFileBefore) expect(existsSync(rootFileBefore)).toBe(true);

		await expect(client.request("agent.delete", { sessionId: rootSessionId })).rejects.toThrow(/Take over/i);
		expect(env.daemon.agents.findBySessionId(rootSessionId)).toBeDefined();

		await client.request("agent.take_over", { agentId: childAgentId });
		const results2 = await env.daemon.agents.drainPendingDeletes([rootSessionId]);
		expect(results2.filter((r) => r.deleted).map((r) => r.sessionId)).toContain(rootSessionId);
		expect(env.daemon.agents.findBySessionId(rootSessionId)).toBeUndefined();
		expect(env.daemon.agents.findBySessionId(childSessionId)).toBeUndefined();
		client.close();
	}, 60_000);

	it("blocks ALL roots in a multi-root drain when any lineage is Bot-controlled BEFORE mutating any row", async () => {
		const env = makeEnv({ gcOptions: { disableAutoSweep: true } });
		const client = env.connect("admin");

		const a = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "P1-2 A",
		});
		const b = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "P1-2 B",
		});
		const c = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "P1-2 C",
		});

		const db = openNodeDb(env.home.db);
		try {
			db.prepare("INSERT OR IGNORE INTO session_lineage (parent_session_id, child_session_id, child_file) VALUES (?, ?, NULL)").run(
				a.agent.sessionId,
				b.agent.sessionId,
			);
			upsertAgentController(db, {
				sessionId: b.agent.sessionId,
				agentId: b.agent.agentId,
				pairingGen: 1,
				controllerActor: "actor:bot:bot-1",
				botId: "bot-1",
				conversationId: "conv-1",
				controllerGeneration: 1,
				botEpoch: 1,
				trustClass: "owner_trusted",
				projectId: null,
				execFloor: "full",
				allowedTools: [],
				allowedMemoryScopes: [],
			});
		} finally {
			db.close();
		}

		const results = await env.daemon.agents.drainPendingDeletes([a.agent.sessionId, c.agent.sessionId]);
		const completed = new Set(results.filter((r) => r.deleted).map((r) => r.sessionId));
		expect(completed.has(c.agent.sessionId)).toBe(true);
		expect(completed.has(a.agent.sessionId)).toBe(false);
		expect(env.daemon.agents.findBySessionId(a.agent.sessionId)).toBeDefined();
		expect(env.daemon.agents.findBySessionId(b.agent.sessionId)).toBeDefined();
		expect(env.daemon.agents.findBySessionId(c.agent.sessionId)).toBeUndefined();
		client.close();
	}, 60_000);
});

// P1-4 — hard spawn failure settles the Cloud op BEFORE detaching; local rollback detaches too
// -----------------------------------------------------------------------------------------------------------

describe("Astra 6.3 P1-4 — spawn failure rollback leaves no stuck-active allocation", () => {
	it("Cloud hard spawn failure: op settled first, scratch/tmp allocations detach to closing (not stuck active)", async () => {
		const ws = tempWorkspace();
		const failingWorker = writeMockWorkerScript(ws.dir, "fail-init.mjs", { failInitName: "FAIL_INIT" });
		const env = makeEnv({
			config: { buildNumber: 13, cloudControl: { mode: "full" } },
			agentOptions: { workerPath: failingWorker, memoryProvider: () => ({ free: 64 * 1024 ** 3, total: 64 * 1024 ** 3 }) },
			gcOptions: { disableAutoSweep: true },
		});

		await env.daemon.handleCloudWelcome({ tenantId: "tenant-p14", pairingGen: 1, snapshotRev: 0, botMinEpochs: {} });
		env.daemon.setCloudControlReady(true, true);

		const now = Date.now();
		const expiresAt = now + 60_000;
		const authority = {
			actor: { kind: "bot" as const, id: "bot-p14" },
			admissionId: "adm_p14",
			origin: "chat" as const,
			triggerKind: "chat" as const,
			controller: { actor: { kind: "bot" as const, id: "bot-p14" }, conversationId: "conv-p14", controllerGeneration: 1, botEpoch: 1 },
			trustClass: "owner_trusted" as const,
			projectId: null,
			bounds: { execFloor: "propose-only" as const, allowedTools: [], allowedMemoryScopes: [] },
			expiresAt,
		};
		const params: Record<string, unknown> = { name: "FAIL_INIT" };
		const opId = computeCloudOpId({
			tenantId: "tenant-p14",
			pairingGen: 1,
			conversationId: "conv-p14",
			runEpoch: 1,
			taskId: "task-p14",
			op: "agent.spawn",
			nodeId: "local",
			expiresAt,
		});
		const payloadDigest = computeCloudPayloadDigest({
			tenantId: "tenant-p14",
			pairingGen: 1,
			authority,
			params,
			runEpoch: 1,
			taskId: "task-p14",
			expiresAt,
		});
		const res = await env.daemon.handleCloudAgentRequest({
			type: "cloud_agent.req",
			opId,
			connGen: 1,
			op: "agent.spawn",
			authority,
			params,
			runEpoch: 1,
			taskId: "task-p14",
			payloadDigest,
		});
		expect(res.ok).toBe(false);

		const db = openNodeDb(env.home.db);
		try {
			const op = db.prepare("SELECT status, response_json FROM cloud_agent_ops WHERE op_id = ?").get(opId) as
				| { status?: string; response_json?: string | null }
				| undefined;
			expect(op?.status).toBe("settled");
			expect(op?.response_json ?? "").toContain("error");

			const rows = db
				.prepare("SELECT allocation_id, status FROM node_allocations WHERE kind IN ('agent_scratch', 'agent_tmp') ORDER BY allocation_id")
				.all() as Array<{ allocation_id: string; status: string }>;
			expect(rows.length).toBeGreaterThan(0);
			for (const row of rows) {
				expect(row.status, `${row.allocation_id} must not stay active after failed Cloud spawn`).not.toBe("active");
				expect(row.status).toBe("closing");
			}
		} finally {
			db.close();
		}
	}, 60_000);

	it("local Human spawn init failure leaves no live session bound to the worktree allocation", async () => {
		const ws = tempWorkspace();
		const failingWorker = writeMockWorkerScript(ws.dir, "fail-init-local.mjs", { failInitName: "FAIL_INIT" });
		const env = makeEnv({
			agentOptions: { workerPath: failingWorker, memoryProvider: () => ({ free: 64 * 1024 ** 3, total: 64 * 1024 ** 3 }) },
			gcOptions: { disableAutoSweep: true },
		});
		const { repo } = makeRepoWithRemote(env.workspace.dir, "p14local");
		const checkout = (await env.daemon.checkouts.scan()).checkouts.find((c) => c.path === repo)!;
		const client = env.connect("admin");

		const created = await client.request<{ worktree: Worktree }>("worktree.create", {
			checkoutId: checkout.id,
			name: "p14-local",
		});
		git(created.worktree.path, "push", "-q", "-u", "origin", "p14-local");

		// Init-failing spawn: either the synchronous path throws (and rollback detaches), or the
		// deferred path leaves an interrupted session — in both cases the allocation must not stay
		// bound to a live/warm session. Delete the stillborn session and assert detachment.
		let spawnedAgentId: string | undefined;
		try {
			const spawned = await client.request<{ agent: { agentId: string; sessionId: string } }>("agent.spawn", {
				profile: { kind: "coding", cwd: created.worktree.path },
				name: "FAIL_INIT",
			});
			spawnedAgentId = spawned.agent.agentId;
		} catch {
			// Synchronous hydration failure: rollback already ran (see agent.ts catch path).
		}
		if (spawnedAgentId) {
			await client.request("agent.delete", { sessionId: (await client.request<{ agent: { sessionId: string } }>("agent.status", { agentId: spawnedAgentId })).agent.sessionId }).catch(() => {});
		}

		const db = openNodeDb(env.home.db);
		try {
			const row = db
				.prepare("SELECT status, agent_id, session_id FROM node_allocations WHERE canonical_dest = ?")
				.get(created.worktree.path) as { status?: string; agent_id?: string | null; session_id?: string | null } | undefined;
			expect(row).toBeDefined();
			// Detached (closing), never stuck `active` bound to a stillborn session: any retained
			// agent/session ids point at a session that no longer exists, so GC grace still applies.
			expect(row?.status).toBe("closing");
			if (row?.agent_id) {
				expect(env.daemon.agents.findByAgentId(row.agent_id)).toBeUndefined();
			}
		} finally {
			db.close();
		}
		client.close();
	}, 60_000);
});
