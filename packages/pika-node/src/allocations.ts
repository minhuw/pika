/**
 * Unified `node_allocations` lifecycle helpers (RFC-017 §4.2):
 * Registers interactive `user` worktrees, Cloud worktrees, and private `agent-scratch` / `agent-tmp`
 * directories in `$PIKA_NODE_HOME/node.sqlite`, binds sessions to active worktree allocations, and
 * transitions unreferenced allocations `active -> closing -> released`.
 */
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { checkoutId, inside } from "./checkouts.ts";

export interface NodeAllocationRow {
	allocation_id: string;
	unique_claim_id: string;
	kind: "worktree" | "agent_scratch" | "agent_tmp";
	purpose: string | null;
	canonical_source: string;
	canonical_dest: string;
	parent_identity: string;
	dir_identity: string;
	checkout_id: string | null;
	branch: string | null;
	created_by_json: string;
	controller_json: string;
	controller_generation: number;
	protected_root_exception: "agent_scratch" | "agent_tmp" | null;
	status: "active" | "closing" | "released";
	created_at: number;
	agent_id: string | null;
	session_id: string | null;
	detached_at: number | null;
	removing_at: number | null;
}

/** Returns `dev:ino:birthtimeNs` for an existing real directory (not a symlink). */
export function dirIdentityOfPath(targetPath: string): string | undefined {
	try {
		const st = lstatSync(targetPath, { bigint: true });
		if (!st.isDirectory()) return undefined;
		return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
	} catch {
		return undefined;
	}
}

/**
 * Ensures `$PIKA_NODE_HOME/<agent-scratch|agent-tmp>/<agentId>` exists with mode `0700`
 * and returns canonical parent/dest paths and `dirIdentity`.
 */
export function ensurePrivateAgentDir(
	nodeHome: string,
	kind: "agent_scratch" | "agent_tmp",
	agentId: string,
): { parentDir: string; destDir: string; dirIdentity: string } {
	const rootName = kind === "agent_scratch" ? "agent-scratch" : "agent-tmp";
	const rawParent = join(nodeHome, rootName);
	mkdirSync(rawParent, { recursive: true, mode: 0o700 });
	try {
		chmodSync(rawParent, 0o700);
	} catch {
		/* non-POSIX */
	}
	const parentDir = realpathSync(rawParent);
	const rawDest = join(parentDir, agentId);
	mkdirSync(rawDest, { recursive: true, mode: 0o700 });
	try {
		chmodSync(rawDest, 0o700);
	} catch {
		/* non-POSIX */
	}
	const destDir = realpathSync(rawDest);
	const dirIdentity = dirIdentityOfPath(destDir);
	if (!dirIdentity) {
		throw new Error(`failed to stat created ${kind} directory: ${destDir}`);
	}
	return { parentDir, destDir, dirIdentity };
}

/** Inserts or refreshes an active `agent_scratch` or `agent_tmp` allocation row before worker launch. */
export function upsertPrivateAgentAllocation(
	db: DatabaseSync,
	params: {
		kind: "agent_scratch" | "agent_tmp";
		agentId: string;
		sessionId: string;
		parentDir: string;
		destDir: string;
		dirIdentity: string;
		createdByJson?: string;
		controllerJson?: string;
		controllerGeneration?: number;
		now?: number;
	},
): string {
	const prefix = params.kind === "agent_scratch" ? "scratch" : "tmp";
	const allocationId = `alloc_${prefix}_${params.agentId}`;
	const uniqueClaimId = `${prefix}:${params.agentId}`;
	const now = params.now ?? Date.now();
	const createdBy = params.createdByJson ?? JSON.stringify({ actor: "actor:human:owner" });
	const controller = params.controllerJson ?? JSON.stringify({ actor: "actor:human:owner" });
	const gen = params.controllerGeneration ?? 0;

	db.prepare(
		`INSERT INTO node_allocations (
			allocation_id, unique_claim_id, kind, purpose, canonical_source, canonical_dest, parent_identity, dir_identity,
			checkout_id, branch, created_by_json, controller_json, controller_generation,
			protected_root_exception, status, created_at, agent_id, session_id, detached_at, removing_at
		) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, 'active', ?, ?, ?, NULL, NULL)
		ON CONFLICT(unique_claim_id) DO UPDATE SET
			canonical_source = excluded.canonical_source,
			canonical_dest = excluded.canonical_dest,
			parent_identity = excluded.parent_identity,
			dir_identity = excluded.dir_identity,
			created_by_json = excluded.created_by_json,
			controller_json = excluded.controller_json,
			controller_generation = excluded.controller_generation,
			status = 'active',
			created_at = excluded.created_at,
			agent_id = excluded.agent_id,
			session_id = excluded.session_id,
			detached_at = NULL,
			removing_at = NULL`,
	).run(
		allocationId,
		uniqueClaimId,
		params.kind,
		params.parentDir,
		params.destDir,
		params.parentDir,
		params.dirIdentity,
		createdBy,
		controller,
		gen,
		params.kind,
		now,
		params.agentId,
		params.sessionId,
	);
	return allocationId;
}

/** Inserts or refreshes an active interactive `user` worktree allocation row (`worktree.create`). */
export function upsertUserWorktreeAllocation(
	db: DatabaseSync,
	params: {
		commonDir: string;
		checkoutId: string;
		mainPath: string;
		worktreePath: string;
		slug: string;
		branch?: string;
		dirIdentity: string;
		now?: number;
	},
): string {
	let realCommonDir = params.commonDir;
	try {
		realCommonDir = realpathSync(params.commonDir);
	} catch {
		/* keep given */
	}
	let realDest = params.worktreePath;
	try {
		realDest = realpathSync(params.worktreePath);
	} catch {
		/* keep given */
	}
	const commonDirHash = checkoutId(realCommonDir);
	const uniqueClaimId = `user:${commonDirHash}:${params.slug}`;
	const allocationId = `alloc_user_${createHash("sha256").update(uniqueClaimId, "utf8").digest("hex").slice(0, 24)}`;
	const now = params.now ?? Date.now();
	const ownerJson = JSON.stringify({ actor: "actor:human:owner", purpose: "user" });

	db.prepare(
		`INSERT INTO node_allocations (
			allocation_id, unique_claim_id, kind, purpose, canonical_source, canonical_dest, parent_identity, dir_identity,
			checkout_id, branch, created_by_json, controller_json, controller_generation,
			protected_root_exception, status, created_at, agent_id, session_id, detached_at, removing_at
		) VALUES (?, ?, 'worktree', 'user', ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 'active', ?, NULL, NULL, NULL, NULL)
		ON CONFLICT(unique_claim_id) DO UPDATE SET
			purpose = 'user',
			canonical_source = excluded.canonical_source,
			canonical_dest = excluded.canonical_dest,
			parent_identity = excluded.parent_identity,
			dir_identity = excluded.dir_identity,
			checkout_id = excluded.checkout_id,
			branch = excluded.branch,
			created_by_json = excluded.created_by_json,
			controller_json = excluded.controller_json,
			controller_generation = 0,
			status = 'active',
			created_at = excluded.created_at,
			agent_id = NULL,
			session_id = NULL,
			detached_at = NULL,
			removing_at = NULL`,
	).run(
		allocationId,
		uniqueClaimId,
		params.mainPath,
		realDest,
		realCommonDir,
		params.dirIdentity,
		params.checkoutId,
		params.branch ?? null,
		ownerJson,
		ownerJson,
		now,
	);
	return allocationId;
}

/**
 * Binds `agent_id`/`session_id` on an active or previously-detached (`closing`) `worktree` allocation
 * when a session spawns inside it, reactivating `closing -> active` (`detached_at = NULL`) so a later
 * deletion gets a fresh post-delete grace window.
 */
export function bindWorktreeAllocation(
	db: DatabaseSync,
	params: {
		agentId: string;
		sessionId: string;
		realCwd: string;
		allocationId?: string;
	},
): string | undefined {
	if (params.allocationId) {
		const res = db
			.prepare(
				`UPDATE node_allocations
				 SET status = 'active', detached_at = NULL, agent_id = ?, session_id = ?
				 WHERE allocation_id = ? AND status IN ('active', 'closing') AND removing_at IS NULL`,
			)
			.run(params.agentId, params.sessionId, params.allocationId);
		if (res.changes > 0) return params.allocationId;
	}
	let canonicalCwd = params.realCwd;
	try {
		canonicalCwd = realpathSync(params.realCwd);
	} catch {
		/* keep given */
	}
	const rows = db
		.prepare(
			`SELECT allocation_id, canonical_dest
			 FROM node_allocations
			 WHERE kind = 'worktree' AND status IN ('active', 'closing') AND removing_at IS NULL`,
		)
		.all() as Array<{ allocation_id: string; canonical_dest: string }>;
	let best: { allocation_id: string; canonical_dest: string } | undefined;
	for (const row of rows) {
		if (inside(canonicalCwd, row.canonical_dest) && (!best || row.canonical_dest.length > best.canonical_dest.length)) {
			best = row;
		}
	}
	if (!best) return undefined;
	db.prepare(
		`UPDATE node_allocations
		 SET status = 'active', detached_at = NULL, agent_id = ?, session_id = ?
		 WHERE allocation_id = ? AND status IN ('active', 'closing') AND removing_at IS NULL`,
	).run(params.agentId, params.sessionId, best.allocation_id);
	return best.allocation_id;
}

/** Marks matching worktree allocation row(s) as `released` after explicit `worktree.remove`. */
export function markWorktreeAllocationReleased(db: DatabaseSync, worktreePath: string, now = Date.now()): number {
	let canonical = worktreePath;
	try {
		canonical = realpathSync(worktreePath);
	} catch {
		/* already removed */
	}
	const res = db
		.prepare(
			`UPDATE node_allocations
			 SET status = 'released', detached_at = COALESCE(detached_at, ?), removing_at = NULL
			 WHERE kind = 'worktree' AND (canonical_dest = ? OR canonical_dest = ?) AND status != 'released'`,
		)
		.run(now, canonical, worktreePath);
	return Number(res.changes ?? 0);
}

/**
 * Transitions unreferenced active allocations bound to deleted sessions from `active -> closing`
 * (`detached_at = now`) and clears detached controller `allocation_id` links while keeping monotone
 * `controller_generation`. Must run inside `#deleteBatch`'s catalog transaction AFTER `sessions`,
 * `session_index`, and `session_lineage` deletions.
 */
export function detachAllocationsForDeletedSessions(
	db: DatabaseSync,
	params: {
		deletedAgentIds: ReadonlySet<string>;
		deletedSessionIds: ReadonlySet<string>;
		deletedRealCwds: ReadonlySet<string>;
		now?: number;
	},
): number {
	if (params.deletedAgentIds.size === 0 && params.deletedSessionIds.size === 0 && params.deletedRealCwds.size === 0) {
		return 0;
	}
	const now = params.now ?? Date.now();

	// Collect allocation_ids linked from controllers of the deleted lineage, then clear their allocation_id link
	// while keeping the agent_controllers row & monotone controller_generation intact.
	const controllerRows = db
		.prepare("SELECT session_id, agent_id, controller_actor, allocation_id FROM agent_controllers")
		.all() as Array<{ session_id: string; agent_id: string; controller_actor: string; allocation_id: string | null }>;
	const deletedControllerAllocIds = new Set<string>();
	const clearCtrlAlloc = db.prepare("UPDATE agent_controllers SET allocation_id = NULL WHERE session_id = ? AND agent_id = ?");
	for (const ctrl of controllerRows) {
		if (params.deletedAgentIds.has(ctrl.agent_id) || params.deletedSessionIds.has(ctrl.session_id)) {
			if (ctrl.allocation_id) deletedControllerAllocIds.add(ctrl.allocation_id);
			if (ctrl.allocation_id !== null) {
				clearCtrlAlloc.run(ctrl.session_id, ctrl.agent_id);
				ctrl.allocation_id = null;
			}
		}
	}

	const activeAllocs = db
		.prepare(
			`SELECT allocation_id, unique_claim_id, kind, canonical_dest, agent_id, session_id
			 FROM node_allocations
			 WHERE status = 'active'`,
		)
		.all() as Array<{
		allocation_id: string;
		unique_claim_id: string;
		kind: "worktree" | "agent_scratch" | "agent_tmp";
		canonical_dest: string;
		agent_id: string | null;
		session_id: string | null;
	}>;
	if (activeAllocs.length === 0) return 0;

	const remainingSessions = db
		.prepare("SELECT agent_id, session_id, root_session_id, real_cwd FROM sessions")
		.all() as Array<{ agent_id: string; session_id: string; root_session_id: string; real_cwd: string }>;
	const remainingSessionKeys = new Set(remainingSessions.map((s) => `${s.session_id}\0${s.agent_id}`));

	const remainingLineage = db
		.prepare("SELECT parent_session_id, child_session_id FROM session_lineage")
		.all() as Array<{ parent_session_id: string; child_session_id: string }>;
	const lineageSessions = new Set<string>();
	for (const row of remainingLineage) {
		lineageSessions.add(row.parent_session_id);
		lineageSessions.add(row.child_session_id);
	}

	const activeOps = db
		.prepare(
			`SELECT allocation_id, unique_claim_id, agent_id, session_id
			 FROM cloud_agent_ops
			 WHERE status IN ('queued', 'dispatched')`,
		)
		.all() as Array<{
		allocation_id: string | null;
		unique_claim_id: string | null;
		agent_id: string | null;
		session_id: string | null;
	}>;

	const markClosing = db.prepare(
		"UPDATE node_allocations SET status = 'closing', detached_at = ? WHERE allocation_id = ? AND status = 'active'",
	);
	const rebindSurvivor = db.prepare(
		"UPDATE node_allocations SET agent_id = ?, session_id = ? WHERE allocation_id = ? AND status = 'active'",
	);

	let detached = 0;
	for (const alloc of activeAllocs) {
		const matched =
			(alloc.agent_id !== null && params.deletedAgentIds.has(alloc.agent_id)) ||
			(alloc.session_id !== null && params.deletedSessionIds.has(alloc.session_id)) ||
			deletedControllerAllocIds.has(alloc.allocation_id) ||
			(alloc.kind === "worktree" && [...params.deletedRealCwds].some((cwd) => inside(cwd, alloc.canonical_dest))) ||
			((alloc.kind === "agent_scratch" || alloc.kind === "agent_tmp") &&
				[...params.deletedAgentIds].some((aid) => alloc.unique_claim_id === `${alloc.kind === "agent_scratch" ? "scratch" : "tmp"}:${aid}`));
		if (!matched) continue;

		// Check if any remaining session references this allocation or lives inside its directory.
		const survivingSession = remainingSessions.find(
			(s) =>
				(alloc.agent_id !== null && s.agent_id === alloc.agent_id) ||
				(alloc.session_id !== null && (s.session_id === alloc.session_id || s.root_session_id === alloc.session_id)) ||
				inside(s.real_cwd, alloc.canonical_dest),
		);
		if (survivingSession) {
			if (alloc.agent_id !== survivingSession.agent_id || alloc.session_id !== survivingSession.session_id) {
				rebindSurvivor.run(survivingSession.agent_id, survivingSession.session_id, alloc.allocation_id);
			}
			continue;
		}

		if (alloc.session_id !== null && lineageSessions.has(alloc.session_id)) continue;

		const hasActiveController = controllerRows.some(
			(c) =>
				c.allocation_id === alloc.allocation_id &&
				(remainingSessionKeys.has(`${c.session_id}\0${c.agent_id}`) || c.controller_actor !== "actor:human:owner"),
		);
		if (hasActiveController) continue;

		const hasActiveOp = activeOps.some(
			(op) =>
				(op.allocation_id !== null && op.allocation_id === alloc.allocation_id) ||
				(op.unique_claim_id !== null && op.unique_claim_id === alloc.unique_claim_id) ||
				(alloc.agent_id !== null && op.agent_id === alloc.agent_id) ||
				(alloc.session_id !== null && op.session_id === alloc.session_id),
		);
		if (hasActiveOp) continue;

		markClosing.run(now, alloc.allocation_id);
		detached += 1;
	}
	return detached;
}
