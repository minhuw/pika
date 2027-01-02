import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { approvalTargetSummary, describeApproval, withoutSearchQuery } from "./approval-text.ts";
import { buildEdgeInternalUrl, sha256Hex, signCloudConvHeaders } from "./auth.ts";
import { parseDestinationRecord } from "./destination.ts";
import { type ServiceBindingBudget, sanitizeWellFormed } from "./limits.ts";
import {
	APPROVAL_DEFAULT_TTL_MS,
	type ApprovalReplaySafety,
	type ApprovalSnapshotPayload,
	type ApprovalTerminalState,
	type Env,
	type HostApprovalRow,
	type HostMetaRow,
} from "./types.ts";

export const HOST_APPROVALS_SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS host_approvals (
		approval_id TEXT PRIMARY KEY,
		intent_key TEXT NOT NULL UNIQUE,
		tool_name TEXT NOT NULL,
		normalized_args_json TEXT NOT NULL,
		frozen_policy_target_json TEXT NOT NULL,
		target_summary TEXT NOT NULL,
		replay_safety TEXT NOT NULL CHECK(replay_safety IN ('safe', 'unsafe')),
		bot_epoch INTEGER NOT NULL,
		state TEXT NOT NULL CHECK(state IN ('open', 'executing', 'completed', 'denied', 'expired', 'cancelled', 'unknown')),
		expires_at INTEGER NOT NULL,
		external_receipt INTEGER NOT NULL DEFAULT 0 CHECK(external_receipt IN (0, 1)),
		exec_recovery INTEGER NOT NULL DEFAULT 0 CHECK(exec_recovery IN (0, 1)),
		proj_rev INTEGER NOT NULL DEFAULT 1,
		proj_dirty INTEGER NOT NULL DEFAULT 1 CHECK(proj_dirty IN (0, 1)),
		result_delivery_pending INTEGER NOT NULL DEFAULT 0 CHECK(result_delivery_pending IN (0, 1)),
		destination_json TEXT,
		last_result_json TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	) STRICT`,
	`CREATE INDEX IF NOT EXISTS idx_host_approvals_state ON host_approvals(state)`,
] as const;

export async function ensureApprovalsSchema(db: SqliteDatabase): Promise<void> {
	await db.transaction(async (tx) => {
		for (const stmt of HOST_APPROVALS_SCHEMA_STATEMENTS) {
			await tx.exec(stmt);
		}
		const cols = await tx.all<{ name: string }>(`PRAGMA table_info(host_approvals)`);
		const names = new Set(cols.map((c) => c.name));
		if (!names.has("result_delivery_pending")) {
			await tx.exec(
				`ALTER TABLE host_approvals ADD COLUMN result_delivery_pending INTEGER NOT NULL DEFAULT 0 CHECK(result_delivery_pending IN (0, 1))`,
			);
		}
		if (!names.has("destination_json")) {
			await tx.exec(`ALTER TABLE host_approvals ADD COLUMN destination_json TEXT`);
		}
	});
}

const SAFE_REPLAY_TOOLS = new Set([
	"document_list",
	"document_create",
	"document_read",
	"document_links",
	"document_picture",
	"document_output",
	"document_comments",
	"document_reply",
	"document_edit",
	"document_script",
	"document_upload",
	"memory_read",
	"memory_save",
	"mcp__magpie_web_search__web_search",
	"cloud_mcp_list_tools",
	"node_list",
	"bot_ask",
	"bot_item",
	"agent_answer",
	"bot_propose_memory",
	"wait_create",
	"wait_cancel",
	"worktree_create",
	"agent_spawn",
	"agent_send",
	"agent_status",
	"agent_stop",
]);

/**
 * Classifies whether a frozen approval tool call may be reconciled idempotently after DO eviction.
 * Fails closed (`"unsafe"`) for `cloud_mcp_call` and any unknown tool (RFC-014 §5).
 */
export function getToolReplaySafety(toolName: string): ApprovalReplaySafety {
	if (toolName === "cloud_mcp_call") return "unsafe";
	return SAFE_REPLAY_TOOLS.has(toolName) ? "safe" : "unsafe";
}

/**
 * Recursively canonicalizes a JSON value with lexicographically sorted object keys.
 */
export function canonicalizeJsonValue(value: unknown): unknown {
	if (value === null || value === undefined) return null;
	if (typeof value === "string") return value.toWellFormed();
	if (typeof value === "number" || typeof value === "boolean") return value;
	if (Array.isArray(value)) {
		return value.map((item) => (item === undefined ? null : canonicalizeJsonValue(item)));
	}
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.map(([k, v]) => [k.toWellFormed(), v] as const)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		const out: Record<string, unknown> = {};
		for (const [k, v] of entries) {
			out[k] = canonicalizeJsonValue(v);
		}
		return out;
	}
	return String(value);
}

export function canonicalJsonString(value: unknown): string {
	return JSON.stringify(canonicalizeJsonValue(value));
}

export function canonicalJsonEqual(a: unknown, b: unknown): boolean {
	return canonicalJsonString(a) === canonicalJsonString(b);
}

export interface ApprovalIntentKeyParams {
	uid: string;
	botId: string;
	conversationId: string;
	runEpoch: number;
	taskId: string | number;
	actualToolName: string;
	normalizedArgs: unknown;
	frozenPolicyTarget: unknown;
}

/**
 * Canonical 8-field `intentKey`:
 * `sha256(canonical_tuple(uid, botId, conversationId, runEpoch, taskId, actualToolName, normalizedArgsDigest, targetDigest))`
 */
export async function computeApprovalIntentKey(params: ApprovalIntentKeyParams): Promise<{
	intentKey: string;
	normalizedArgsJson: string;
	frozenPolicyTargetJson: string;
	normalizedArgsDigest: string;
	targetDigest: string;
}> {
	const normalizedArgsJson = canonicalJsonString(params.normalizedArgs);
	const frozenPolicyTargetJson = canonicalJsonString(params.frozenPolicyTarget);
	const normalizedArgsDigest = await sha256Hex(normalizedArgsJson);
	const targetDigest = await sha256Hex(frozenPolicyTargetJson);
	const tuple = JSON.stringify([
		params.uid.toWellFormed(),
		params.botId.toWellFormed(),
		params.conversationId.toWellFormed(),
		Math.trunc(params.runEpoch),
		String(params.taskId).toWellFormed(),
		params.actualToolName.toWellFormed(),
		normalizedArgsDigest,
		targetDigest,
	]);
	const intentKey = await sha256Hex(tuple);
	return {
		intentKey,
		normalizedArgsJson,
		frozenPolicyTargetJson,
		normalizedArgsDigest,
		targetDigest,
	};
}

export class ApprovalStateError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message: string) {
		super(message);
		this.name = "ApprovalStateError";
		this.status = status;
		this.code = code;
	}
}

export interface OpenApprovalInput {
	approvalId?: string;
	intentKey: string;
	toolName: string;
	normalizedArgsJson: string;
	frozenPolicyTargetJson: string;
	targetSummary: string;
	replaySafety: ApprovalReplaySafety;
	botEpoch: number;
	nowMs: number;
	ttlMs?: number;
	destinationJson?: string | null;
}

export interface OpenApprovalResult {
	row: HostApprovalRow;
	created: boolean;
}

/**
 * Commits ONE local SQLite TX inserting `host_approvals(state = 'open', expires_at = now + 24h)`
 * or returning the existing approval on idempotent `intent_key` replay.
 */
export async function openOrReuseApprovalTx(
	db: SqliteDatabase,
	input: OpenApprovalInput,
): Promise<OpenApprovalResult> {
	return db.transaction(async (tx) => {
		const existing = await tx.get<HostApprovalRow>(
			`SELECT * FROM host_approvals WHERE intent_key = ?`,
			input.intentKey,
		);
		if (existing) {
			return { row: existing, created: false };
		}

		const meta = await tx.get<Pick<HostMetaRow, "sealed" | "released" | "conv_min_epoch">>(
			`SELECT sealed, released, conv_min_epoch FROM host_meta WHERE singleton = 1`,
		);
		if (!meta) {
			throw new ApprovalStateError(404, "not_found", "Conversation not initialized");
		}
		if (meta.released === 1) {
			throw new ApprovalStateError(410, "conversation_released", "Conversation has been released");
		}
		if (meta.sealed === 1) {
			throw new ApprovalStateError(409, "conversation_sealed", "Conversation is sealed");
		}
		if (input.botEpoch < meta.conv_min_epoch) {
			throw new ApprovalStateError(
				409,
				"stale_bot_epoch",
				`Cannot open approval for stale botEpoch ${input.botEpoch} < convMinEpoch ${meta.conv_min_epoch}`,
			);
		}

		const ttlMs = input.ttlMs ?? APPROVAL_DEFAULT_TTL_MS;
		const expiresAt = input.nowMs + ttlMs;
		const approvalId = input.approvalId ?? `apr_${crypto.randomUUID().replace(/-/g, "")}`;
		const summary = approvalTargetSummary(input.toolName, input.targetSummary);

		await tx.run(
			`INSERT INTO host_approvals (
				approval_id, intent_key, tool_name, normalized_args_json,
				frozen_policy_target_json, target_summary, replay_safety, bot_epoch,
				state, expires_at, external_receipt, exec_recovery,
				proj_rev, proj_dirty, result_delivery_pending, destination_json, last_result_json, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, 0, 0, 1, 1, 0, ?, NULL, ?, ?)`,
			approvalId,
			input.intentKey,
			input.toolName,
			input.normalizedArgsJson,
			input.frozenPolicyTargetJson,
			summary,
			input.replaySafety,
			Math.trunc(input.botEpoch),
			Math.trunc(expiresAt),
			input.destinationJson ?? null,
			Math.trunc(input.nowMs),
			Math.trunc(input.nowMs),
		);

		const inserted = (await tx.get<HostApprovalRow>(
			`SELECT * FROM host_approvals WHERE approval_id = ?`,
			approvalId,
		))!;
		return { row: inserted, created: true };
	});
}

export type ClaimApprovalResult =
	| { kind: "not_found" }
	| { kind: "not_open"; row: HostApprovalRow }
	| { kind: "claimed"; row: HostApprovalRow }
	| { kind: "rejected"; nextState: "expired" | "cancelled" | "denied"; reason: string; row: HostApprovalRow };

/**
 * Single-use `ApprovalToolPark.tla` `ConvReceiveApproveCommand` transaction:
 * Verifies ALL predicates inside ONE local SQLite TX:
 * `state === 'open' && now < expires_at && !sealed && !released && !snapPaused && snapPolicyEffect !== 'deny'
 *  && snapshot.approvalId === approval_id && canonicalJsonEqual(snapshot.frozenPolicyTarget, frozen_policy_target)
 *  && intent_bot_epoch >= convMinEpoch && snapshot.snapEpoch >= convMinEpoch && snapshot.snapEpoch === intent_bot_epoch`
 */
export type ApprovalClaimDecision =
	| { ok: true }
	| { ok: false; nextState: "expired" | "cancelled" | "denied"; reason: string };

/** The claim's conditions, without any write, so the owner path can compare a destination first. */
export function evaluateApprovalClaim(
	row: HostApprovalRow,
	snapshot: ApprovalSnapshotPayload,
	meta: Pick<HostMetaRow, "sealed" | "released" | "conv_min_epoch"> | null | undefined,
	nowMs: number,
): ApprovalClaimDecision {
	const sealed = (meta?.sealed ?? 0) === 1;
	const released = (meta?.released ?? 0) === 1;
	const convMinEpoch = meta?.conv_min_epoch ?? 1;

	let storedTarget: unknown = null;
	try {
		storedTarget = JSON.parse(row.frozen_policy_target_json);
	} catch {
		storedTarget = null;
	}

	const expired = nowMs >= row.expires_at;
	const cutoffOk = row.bot_epoch >= convMinEpoch && snapshot.snapEpoch >= convMinEpoch;
	const epochMatch = snapshot.snapEpoch === row.bot_epoch;
	const targetMatch =
		snapshot.approvalId === row.approval_id && canonicalJsonEqual(snapshot.frozenPolicyTarget, storedTarget);
	const pausedOrClosed = snapshot.snapPaused || sealed || released;
	const policyDenied = snapshot.snapPolicyEffect === "deny";

	if (!expired && cutoffOk && epochMatch && targetMatch && !pausedOrClosed && !policyDenied) {
		return { ok: true };
	}

	let nextState: "expired" | "cancelled" | "denied";
	let reason: string;
	if (expired) {
		nextState = "expired";
		reason = "approval_expired";
	} else if (pausedOrClosed || !cutoffOk || !epochMatch || !targetMatch) {
		nextState = "cancelled";
		if (released) reason = "conversation_released";
		else if (sealed) reason = "conversation_sealed";
		else if (snapshot.snapPaused) reason = "bot_paused";
		else if (!cutoffOk) reason = "stale_bot_epoch_cutoff";
		else if (!epochMatch) reason = "bot_epoch_mismatch";
		else reason = "frozen_policy_target_mismatch";
	} else {
		nextState = "denied";
		reason = "policy_denied";
	}
	return { ok: false, nextState, reason };
}

export async function claimApprovalForExecutionTx(
	db: SqliteDatabase,
	approvalId: string,
	snapshot: ApprovalSnapshotPayload,
	nowMs: number,
): Promise<ClaimApprovalResult> {
	return db.transaction(async (tx) => {
		const row = await tx.get<HostApprovalRow>(
			`SELECT * FROM host_approvals WHERE approval_id = ?`,
			approvalId,
		);
		if (!row) return { kind: "not_found" };
		if (row.state !== "open") {
			return { kind: "not_open", row };
		}

		const meta = await tx.get<Pick<HostMetaRow, "sealed" | "released" | "conv_min_epoch">>(
			`SELECT sealed, released, conv_min_epoch FROM host_meta WHERE singleton = 1`,
		);
		const decision = evaluateApprovalClaim(row, snapshot, meta, nowMs);
		if (decision.ok) {
			const changed = await tx.runCounted(
				`UPDATE host_approvals
				 SET state = 'executing',
				     updated_at = ?
				 WHERE approval_id = ? AND state = 'open'`,
				Math.trunc(nowMs),
				approvalId,
			);
			const updated = (await tx.get<HostApprovalRow>(
				`SELECT * FROM host_approvals WHERE approval_id = ?`,
				approvalId,
			))!;
			if (changed === 0) {
				return { kind: "not_open", row: updated };
			}
			return { kind: "claimed", row: updated };
		}

		await tx.run(
			`UPDATE host_approvals
			 SET state = ?,
			     proj_rev = proj_rev + 1,
			     proj_dirty = 1,
			     result_delivery_pending = 1,
			     last_result_json = ?,
			     updated_at = ?
			 WHERE approval_id = ? AND state = 'open'`,
			decision.nextState,
			JSON.stringify({ status: decision.nextState, reason: decision.reason }),
			Math.trunc(nowMs),
			approvalId,
		);
		const updated = (await tx.get<HostApprovalRow>(
			`SELECT * FROM host_approvals WHERE approval_id = ?`,
			approvalId,
		))!;
		return { kind: "rejected", nextState: decision.nextState, reason: decision.reason, row: updated };
	});
}

export async function denyApprovalTx(
	db: SqliteDatabase,
	approvalId: string,
	reason: string | undefined,
	nowMs: number,
): Promise<{ kind: "not_found" } | { kind: "transitioned"; row: HostApprovalRow } | { kind: "already_settled"; row: HostApprovalRow }> {
	return db.transaction(async (tx) => {
		const row = await tx.get<HostApprovalRow>(
			`SELECT * FROM host_approvals WHERE approval_id = ?`,
			approvalId,
		);
		if (!row) return { kind: "not_found" };
		if (row.state !== "open") {
			return { kind: "already_settled", row };
		}
		const cleanReason = reason ? sanitizeWellFormed(reason).slice(0, 512) : "owner_denied";
		await tx.run(
			`UPDATE host_approvals
			 SET state = 'denied',
			     proj_rev = proj_rev + 1,
			     proj_dirty = 1,
			     result_delivery_pending = 1,
			     last_result_json = ?,
			     updated_at = ?
			 WHERE approval_id = ? AND state = 'open'`,
			JSON.stringify({ status: "denied", reason: cleanReason }),
			Math.trunc(nowMs),
			approvalId,
		);
		const updated = (await tx.get<HostApprovalRow>(
			`SELECT * FROM host_approvals WHERE approval_id = ?`,
			approvalId,
		))!;
		return { kind: "transitioned", row: updated };
	});
}

/**
 * Cancels an open approval because its recorded destination is missing or changed. The Bot sees
 * the ordinary cancellation and may ask again; the approval is never executed.
 */
export async function cancelApprovalForDestinationTx(
	db: SqliteDatabase,
	approvalId: string,
	reason: "destination_changed" | "destination_not_recorded",
	message: string,
	nowMs: number,
): Promise<{ kind: "not_found" } | { kind: "transitioned"; row: HostApprovalRow } | { kind: "already_settled"; row: HostApprovalRow }> {
	return db.transaction(async (tx) => {
		const row = await tx.get<HostApprovalRow>(
			`SELECT * FROM host_approvals WHERE approval_id = ?`,
			approvalId,
		);
		if (!row) return { kind: "not_found" };
		if (row.state !== "open") {
			return { kind: "already_settled", row };
		}
		await tx.run(
			`UPDATE host_approvals
			 SET state = 'cancelled',
			     proj_rev = proj_rev + 1,
			     proj_dirty = 1,
			     result_delivery_pending = 1,
			     last_result_json = ?,
			     updated_at = ?
			 WHERE approval_id = ? AND state = 'open'`,
			JSON.stringify({ status: "cancelled", reason, message }),
			Math.trunc(nowMs),
			approvalId,
		);
		const updated = (await tx.get<HostApprovalRow>(
			`SELECT * FROM host_approvals WHERE approval_id = ?`,
			approvalId,
		))!;
		return { kind: "transitioned", row: updated };
	});
}

/**
 * Persists durable `external_receipt = 1` BEFORE transitioning `executing -> completed`
 * (`ApprovalToolPark.tla` `AtMostOneExecution` & `BreakCompleteWithoutReceipt`).
 */
export async function recordExternalReceiptTx(
	db: SqliteDatabase,
	approvalId: string,
	resultPayload: unknown,
	nowMs: number,
): Promise<HostApprovalRow | null> {
	return db.transaction(async (tx) => {
		const changed = await tx.runCounted(
			`UPDATE host_approvals
			 SET external_receipt = 1,
			     last_result_json = ?,
			     updated_at = ?
			 WHERE approval_id = ? AND state = 'executing'`,
			JSON.stringify(sanitizeWellFormed(resultPayload)),
			Math.trunc(nowMs),
			approvalId,
		);
		if (changed === 0) return null;
		return (await tx.get<HostApprovalRow>(`SELECT * FROM host_approvals WHERE approval_id = ?`, approvalId)) ?? null;
	});
}

/**
 * Completes an `executing` approval strictly gated on `external_receipt = 1`!
 */
export async function completeApprovalTx(
	db: SqliteDatabase,
	approvalId: string,
	nowMs: number,
): Promise<HostApprovalRow | null> {
	return db.transaction(async (tx) => {
		const changed = await tx.runCounted(
			`UPDATE host_approvals
			 SET state = 'completed',
			     exec_recovery = 0,
			     proj_rev = proj_rev + 1,
			     proj_dirty = 1,
			     result_delivery_pending = 1,
			     updated_at = ?
			 WHERE approval_id = ? AND state = 'executing' AND external_receipt = 1`,
			Math.trunc(nowMs),
			approvalId,
		);
		if (changed === 0) return null;
		return (await tx.get<HostApprovalRow>(`SELECT * FROM host_approvals WHERE approval_id = ?`, approvalId)) ?? null;
	});
}

/**
 * Settles an `executing` approval strictly to `'unknown'` (never claims `'completed'` without a receipt!).
 */
export async function settleApprovalUnknownTx(
	db: SqliteDatabase,
	approvalId: string,
	reason: string,
	nowMs: number,
): Promise<HostApprovalRow | null> {
	return db.transaction(async (tx) => {
		const changed = await tx.runCounted(
			`UPDATE host_approvals
			 SET state = 'unknown',
			     exec_recovery = 0,
			     proj_rev = proj_rev + 1,
			     proj_dirty = 1,
			     result_delivery_pending = 1,
			     last_result_json = COALESCE(last_result_json, ?),
			     updated_at = ?
			 WHERE approval_id = ? AND state = 'executing'`,
			JSON.stringify({ status: "unknown", reason: sanitizeWellFormed(reason).slice(0, 512) }),
			Math.trunc(nowMs),
			approvalId,
		);
		if (changed === 0) return null;
		return (await tx.get<HostApprovalRow>(`SELECT * FROM host_approvals WHERE approval_id = ?`, approvalId)) ?? null;
	});
}

/**
 * Cold reload recovery marker: any row still in `state = 'executing'` when a fresh DO instance
 * loads MUST have survived an eviction during execution and is flagged `exec_recovery = 1`.
 */
export async function markExecutingApprovalsForRecoveryTx(db: SqliteDatabase, nowMs: number): Promise<number> {
	const tbl = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_approvals'`,
	);
	if (!tbl) return 0;
	return db.transaction(async (tx) => {
		return tx.runCounted(
			`UPDATE host_approvals
			 SET exec_recovery = 1,
			     updated_at = ?
			 WHERE state = 'executing' AND exec_recovery = 0`,
			Math.trunc(nowMs),
		);
	});
}

/**
 * Cancels `open` approvals (optionally filtered to `bot_epoch < beforeBotEpoch` for Pause cutoff,
 * or all `open` approvals for owner `/abort` and `/__internal/seal`).
 *
 * `owner_abort` cancellations are projection-only (`result_delivery_pending = 0`) so stopping the
 * Bot never schedules a follow-up same-epoch approval-result turn on alarm; all other callers
 * preserve durable pending result delivery unless `deliverResult: false` is passed explicitly.
 */
export async function cancelOpenApprovalsTx(
	db: SqliteDatabase,
	opts: { beforeBotEpoch?: number; reason: string; nowMs: number; deliverResult?: boolean },
): Promise<HostApprovalRow[]> {
	const tbl = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_approvals'`,
	);
	if (!tbl) return [];
	const resultDeliveryPending = (opts.deliverResult ?? opts.reason !== "owner_abort") ? 1 : 0;
	return db.transaction(async (tx) => {
		const targets =
			opts.beforeBotEpoch !== undefined
				? await tx.all<HostApprovalRow>(
						`SELECT * FROM host_approvals WHERE state = 'open' AND bot_epoch < ?`,
						Math.trunc(opts.beforeBotEpoch),
					)
				: await tx.all<HostApprovalRow>(`SELECT * FROM host_approvals WHERE state = 'open'`);
		if (targets.length === 0) return [];
		const resultJson = JSON.stringify({ status: "cancelled", reason: opts.reason });
		for (const row of targets) {
			await tx.run(
				`UPDATE host_approvals
				 SET state = 'cancelled',
				     proj_rev = proj_rev + 1,
				     proj_dirty = 1,
				     result_delivery_pending = ?,
				     last_result_json = ?,
				     updated_at = ?
				 WHERE approval_id = ? AND state = 'open'`,
				resultDeliveryPending,
				resultJson,
				Math.trunc(opts.nowMs),
				row.approval_id,
			);
		}
		const updated: HostApprovalRow[] = [];
		for (const row of targets) {
			const fresh = await tx.get<HostApprovalRow>(
				`SELECT * FROM host_approvals WHERE approval_id = ?`,
				row.approval_id,
			);
			if (fresh) updated.push(fresh);
		}
		return updated;
	});
}

export async function countExecutingApprovals(db: SqliteDatabase): Promise<number> {
	const tbl = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_approvals'`,
	);
	if (!tbl) return 0;
	const row = await db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM host_approvals WHERE state = 'executing'`);
	return Number(row?.c ?? 0);
}

export async function countOpenOrExecutingApprovals(db: SqliteDatabase): Promise<number> {
	const tbl = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_approvals'`,
	);
	if (!tbl) return 0;
	const row = await db.get<{ c: number }>(
		`SELECT COUNT(*) AS c FROM host_approvals WHERE state IN ('open', 'executing')`,
	);
	return Number(row?.c ?? 0);
}

export async function listPendingApprovalResultDeliveries(db: SqliteDatabase): Promise<HostApprovalRow[]> {
	const tbl = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_approvals'`,
	);
	if (!tbl) return [];
	return db.all<HostApprovalRow>(
		`SELECT * FROM host_approvals
		 WHERE result_delivery_pending = 1
		   AND state IN ('completed', 'denied', 'expired', 'cancelled', 'unknown')
		 ORDER BY updated_at ASC`,
	);
}

export async function markApprovalResultDeliveredTx(db: SqliteDatabase, approvalId: string): Promise<boolean> {
	const tbl = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_approvals'`,
	);
	if (!tbl) return false;
	return db.transaction(async (tx) => {
		const changed = await tx.runCounted(
			`UPDATE host_approvals
			 SET result_delivery_pending = 0
			 WHERE approval_id = ? AND result_delivery_pending = 1`,
			approvalId,
		);
		return changed > 0;
	});
}

export interface ReleaseApprovalCheck {
	activeCount: number;
	recoveryCount: number;
	dirtyCount: number;
	pendingDeliveryCount: number;
}

export async function inspectApprovalsForRelease(db: SqliteDatabase): Promise<ReleaseApprovalCheck> {
	const tbl = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_approvals'`,
	);
	if (!tbl) return { activeCount: 0, recoveryCount: 0, dirtyCount: 0, pendingDeliveryCount: 0 };
	const row = await db.get<{
		active_c: number;
		rec_c: number;
		dirty_c: number;
		pending_delivery_c: number;
	}>(
		`SELECT
			SUM(CASE WHEN state IN ('open', 'executing') THEN 1 ELSE 0 END) AS active_c,
			SUM(CASE WHEN exec_recovery = 1 THEN 1 ELSE 0 END) AS rec_c,
			SUM(CASE WHEN proj_dirty = 1 THEN 1 ELSE 0 END) AS dirty_c,
			SUM(CASE WHEN result_delivery_pending = 1 THEN 1 ELSE 0 END) AS pending_delivery_c
		 FROM host_approvals`,
	);
	return {
		activeCount: Number(row?.active_c ?? 0),
		recoveryCount: Number(row?.rec_c ?? 0),
		dirtyCount: Number(row?.dirty_c ?? 0),
		pendingDeliveryCount: Number(row?.pending_delivery_c ?? 0),
	};
}

export async function computeApprovalAlarmTerm(
	db: SqliteDatabase,
	meta: HostMetaRow,
	nowMs: number,
	nextSyncRetryAt: number | null,
): Promise<number | undefined> {
	const terms: number[] = [];
	const tbl = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_approvals'`,
	);
	let executingCount = 0;
	if (tbl) {
		const agg = await db.get<{
			min_open_expires: number | null;
			recovery_count: number;
			dirty_count: number;
			executing_count: number;
			pending_delivery_count: number;
		}>(
			`SELECT
				MIN(CASE WHEN state = 'open' THEN expires_at ELSE NULL END) AS min_open_expires,
				SUM(CASE WHEN state = 'executing' AND exec_recovery = 1 THEN 1 ELSE 0 END) AS recovery_count,
				SUM(CASE WHEN proj_dirty = 1 AND state != 'executing' THEN 1 ELSE 0 END) AS dirty_count,
				SUM(CASE WHEN state = 'executing' THEN 1 ELSE 0 END) AS executing_count,
				SUM(CASE WHEN result_delivery_pending = 1 THEN 1 ELSE 0 END) AS pending_delivery_count
			 FROM host_approvals`,
		);
		executingCount = Number(agg?.executing_count ?? 0);
		if (agg?.min_open_expires !== null && agg?.min_open_expires !== undefined) {
			terms.push(Math.max(nowMs + 1_000, Number(agg.min_open_expires)));
		}
		if (Number(agg?.recovery_count ?? 0) > 0) {
			terms.push(nowMs + 1_000);
		} else if (executingCount > 0) {
			// Recovery watchdog alarm while any approval is in `executing` so eviction always triggers ConvAlarmReconcile!
			terms.push(nowMs + 60_000);
		}
		if (Number(agg?.dirty_count ?? 0) > 0) {
			const retryAt = nextSyncRetryAt !== null && nextSyncRetryAt > nowMs ? nextSyncRetryAt : nowMs + 1_000;
			terms.push(Math.max(nowMs + 1_000, retryAt));
		}
		if (meta.sealed === 0 && meta.released === 0 && Number(agg?.pending_delivery_count ?? 0) > 0) {
			terms.push(nowMs + 1_000);
		}
	}

	if (meta.pending_cutoff_ack_epoch !== null && executingCount === 0) {
		const retryAt = nextSyncRetryAt !== null && nextSyncRetryAt > nowMs ? nextSyncRetryAt : nowMs + 1_000;
		terms.push(Math.max(nowMs + 1_000, retryAt));
	}

	if (terms.length === 0) return undefined;
	return Math.min(...terms);
}

export interface SafeReconcileExecutionOutcome {
	externalReceipt: boolean;
	result: unknown;
}

export interface ReconcileApprovalsCallbacks {
	db: SqliteDatabase;
	meta: HostMetaRow;
	nowMs: number;
	checkBotPaused: () => Promise<boolean>;
	executeSafeReconcile: (row: HostApprovalRow) => Promise<SafeReconcileExecutionOutcome>;
	onApprovalSettled?: (row: HostApprovalRow, terminalState: ApprovalTerminalState) => Promise<void>;
}

/**
 * Exact `ApprovalToolPark.tla` `ConvAlarmReconcile`:
 * - `open` + `now >= expires_at` -> `expired`
 * - `open` + (`bot_epoch < conv_min_epoch` || `sealed` || `released`) -> `cancelled`
 * - `executing` + `exec_recovery = 1`:
 *   - `replay_safety === 'unsafe'` -> strictly `unknown` (NEVER re-execute!)
 *   - `replay_safety === 'safe'`:
 *     - `external_receipt === 1` -> `completed`
 *     - `external_receipt === 0` && (`now >= expires_at` || `botPaused` || `bot_epoch < conv_min_epoch` || `sealed` || `released`) -> strictly `unknown` (NEVER re-execute expired or paused safe retry!)
 *     - Otherwise -> reconcile idempotently ONCE and mark `completed` ONLY upon `external_receipt = 1`!
 */
export async function reconcileApprovalsOnAlarm(cb: ReconcileApprovalsCallbacks): Promise<number> {
	const tbl = await cb.db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_approvals'`,
	);
	if (!tbl) return 0;

	const rows = await cb.db.all<HostApprovalRow>(
		`SELECT * FROM host_approvals WHERE state IN ('open', 'executing') ORDER BY created_at ASC`,
	);
	if (rows.length === 0) return 0;

	let settledCount = 0;
	let cachedBotPaused: boolean | undefined;
	const isBotPaused = async (): Promise<boolean> => {
		if (cachedBotPaused !== undefined) return cachedBotPaused;
		cachedBotPaused = await cb.checkBotPaused();
		return cachedBotPaused;
	};

	for (const row of rows) {
		if (row.state === "open") {
			if (cb.nowMs >= row.expires_at) {
				const updated = await cb.db.transaction(async (tx) => {
					const changed = await tx.runCounted(
						`UPDATE host_approvals
						 SET state = 'expired',
						     proj_rev = proj_rev + 1,
						     proj_dirty = 1,
						     result_delivery_pending = 1,
						     last_result_json = ?,
						     updated_at = ?
						 WHERE approval_id = ? AND state = 'open'`,
						JSON.stringify({ status: "expired", reason: "deadline_reached" }),
						Math.trunc(cb.nowMs),
						row.approval_id,
					);
					if (changed === 0) return null;
					return (await tx.get<HostApprovalRow>(`SELECT * FROM host_approvals WHERE approval_id = ?`, row.approval_id)) ?? null;
				});
				if (updated) {
					settledCount++;
					await cb.onApprovalSettled?.(updated, "expired");
				}
			} else if (row.bot_epoch < cb.meta.conv_min_epoch || cb.meta.sealed === 1 || cb.meta.released === 1) {
				const reason =
					cb.meta.released === 1
						? "conversation_released"
						: cb.meta.sealed === 1
							? "conversation_sealed"
							: "bot_pause_cutoff";
				const updated = await cb.db.transaction(async (tx) => {
					const changed = await tx.runCounted(
						`UPDATE host_approvals
						 SET state = 'cancelled',
						     proj_rev = proj_rev + 1,
						     proj_dirty = 1,
						     result_delivery_pending = 1,
						     last_result_json = ?,
						     updated_at = ?
						 WHERE approval_id = ? AND state = 'open'`,
						JSON.stringify({ status: "cancelled", reason }),
						Math.trunc(cb.nowMs),
						row.approval_id,
					);
					if (changed === 0) return null;
					return (await tx.get<HostApprovalRow>(`SELECT * FROM host_approvals WHERE approval_id = ?`, row.approval_id)) ?? null;
				});
				if (updated) {
					settledCount++;
					await cb.onApprovalSettled?.(updated, "cancelled");
				}
			}
			continue;
		}

		// state === 'executing'
		if (row.exec_recovery !== 1) continue;

		if (row.replay_safety === "unsafe") {
			// UnsafeEvictSettlesUnknown: NEVER re-execute replay="unsafe" after eviction!
			const settled = await settleApprovalUnknownTx(cb.db, row.approval_id, "evicted_unsafe_tool", cb.nowMs);
			if (settled) {
				settledCount++;
				await cb.onApprovalSettled?.(settled, "unknown");
			}
			continue;
		}

		// replay_safety === "safe"
		if (row.external_receipt === 1) {
			const completed = await completeApprovalTx(cb.db, row.approval_id, cb.nowMs);
			if (completed) {
				settledCount++;
				await cb.onApprovalSettled?.(completed, "completed");
			}
			continue;
		}

		// external_receipt === 0
		const expired = cb.nowMs >= row.expires_at;
		const fenced =
			row.bot_epoch < cb.meta.conv_min_epoch ||
			cb.meta.sealed === 1 ||
			cb.meta.released === 1 ||
			cb.meta.pending_cutoff_ack_epoch !== null;
		const botPaused = fenced || expired ? true : await isBotPaused();

		if (expired || fenced || botPaused) {
			// Opus R8 #3 / #8 & Astra R8 §4: NEVER re-execute an expired or paused safe retry!
			const reason = expired ? "evicted_expired_without_receipt" : "evicted_paused_or_fenced_without_receipt";
			const settled = await settleApprovalUnknownTx(cb.db, row.approval_id, reason, cb.nowMs);
			if (settled) {
				settledCount++;
				await cb.onApprovalSettled?.(settled, "unknown");
			}
			continue;
		}

		// Live safe recovery: reconcile idempotently ONCE and complete ONLY upon external_receipt = 1!
		try {
			const outcome = await cb.executeSafeReconcile(row);
			if (outcome.externalReceipt) {
				await recordExternalReceiptTx(cb.db, row.approval_id, outcome.result, cb.nowMs);
				const completed = await completeApprovalTx(cb.db, row.approval_id, cb.nowMs);
				if (completed) {
					settledCount++;
					await cb.onApprovalSettled?.(completed, "completed");
				}
			} else {
				const settled = await settleApprovalUnknownTx(cb.db, row.approval_id, "safe_reconcile_no_receipt", cb.nowMs);
				if (settled) {
					settledCount++;
					await cb.onApprovalSettled?.(settled, "unknown");
				}
			}
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			const reason =
				detail === "destination_changed_after_attempt"
					? "destination_changed_after_attempt"
					: `safe_reconcile_failed:${detail}`;
			const settled = await settleApprovalUnknownTx(cb.db, row.approval_id, reason, cb.nowMs);
			if (settled) {
				settledCount++;
				await cb.onApprovalSettled?.(settled, "unknown");
			}
		}
	}

	return settledCount;
}

export type ConvAttentionProjectionKind =
	| "host_approval"
	| "bot_question"
	| "bot_need"
	| "bot_memory_proposal";

export interface AttentionProjectionInput {
	itemId: string;
	kind: ConvAttentionProjectionKind;
	state:
		| "open"
		| "approved"
		| "executing"
		| "completed"
		| "denied"
		| "expired"
		| "cancelled"
		| "unknown"
		| "resolved"
		| "dismissed";
	source?: "conv" | "pika" | "docs" | "node";
	priority?: "normal" | "high";
	toolName?: string;
	title?: string;
	body?: string;
	frozenPolicyTarget?: unknown;
	targetSummary?: string;
	metadata?: Record<string, unknown>;
	expiresAt?: number;
	projRev: number;
}

export interface AttentionProjectionResult {
	ok: boolean;
	status: number;
	itemId: string;
	outcome?: string;
	attentionSeq?: number;
	error?: string;
}

/**
 * Posts a signed `Conv -> Edge` attention projection to `POST /__internal/cloud-conv/approval-projection`
 * (`bot_ask`, `bot_propose_memory`, or explicit host approval projection).
 */
export async function postAttentionProjectionToEdge(opts: {
	env: Env;
	uid: string;
	conversationId: string;
	botId?: string | null;
	nowMs: number;
	projection: AttentionProjectionInput;
	signal?: AbortSignal;
}): Promise<AttentionProjectionResult> {
	const relPath = "/__internal/cloud-conv/approval-projection";
	const url = buildEdgeInternalUrl(opts.env.PIKA_BASE_PATH, opts.uid, relPath);
	const headers = await signCloudConvHeaders(opts.env, {
		dir: "c2e",
		uid: opts.uid,
		convId: opts.conversationId,
		method: "POST",
		relPath,
		nowMs: opts.nowMs,
	});

	const payload: Record<string, unknown> = {
		itemId: opts.projection.itemId,
		kind: opts.projection.kind,
		convId: opts.conversationId,
		...(opts.botId ? { botId: opts.botId } : {}),
		source: opts.projection.source ?? "conv",
		...(opts.projection.priority ? { priority: opts.projection.priority } : {}),
		state: opts.projection.state,
		...(opts.projection.toolName ? { toolName: opts.projection.toolName } : {}),
		...(opts.projection.title !== undefined ? { title: sanitizeWellFormed(opts.projection.title) } : {}),
		...(opts.projection.body !== undefined ? { body: sanitizeWellFormed(opts.projection.body) } : {}),
		...(opts.projection.frozenPolicyTarget !== undefined
			? { frozenPolicyTarget: sanitizeWellFormed(opts.projection.frozenPolicyTarget) }
			: {}),
		...(opts.projection.targetSummary !== undefined
			? { targetSummary: sanitizeWellFormed(opts.projection.targetSummary).slice(0, 512) }
			: {}),
		...(opts.projection.metadata !== undefined ? { metadata: sanitizeWellFormed(opts.projection.metadata) } : {}),
		...(opts.projection.expiresAt !== undefined ? { expiresAt: Math.trunc(opts.projection.expiresAt) } : {}),
		projRev: Math.max(1, Math.trunc(opts.projection.projRev)),
	};

	const resp = await opts.env.PIKA_EDGE.fetch(url, {
		method: "POST",
		headers: {
			...headers,
			"content-type": "application/json; charset=utf-8",
		},
		body: JSON.stringify(payload),
		...(opts.signal ? { signal: opts.signal } : {}),
	});

	const bodyText = await resp.text().catch(() => "");
	let parsed: Record<string, unknown> | null = null;
	if (bodyText) {
		try {
			const value = JSON.parse(bodyText) as unknown;
			if (value && typeof value === "object" && !Array.isArray(value)) {
				parsed = value as Record<string, unknown>;
			}
		} catch {
			parsed = null;
		}
	}

	if (!resp.ok) {
		const errDetail =
			parsed && typeof parsed.message === "string"
				? parsed.message
				: parsed && typeof parsed.error === "string"
					? parsed.error
					: bodyText.slice(0, 512);
		return {
			ok: false,
			status: resp.status,
			itemId: opts.projection.itemId,
			error: errDetail || `HTTP ${resp.status}`,
		};
	}

	return {
		ok: true,
		status: resp.status,
		itemId: typeof parsed?.itemId === "string" ? parsed.itemId : opts.projection.itemId,
		...(typeof parsed?.outcome === "string" ? { outcome: parsed.outcome } : {}),
		...(typeof parsed?.attentionSeq === "number" && Number.isSafeInteger(parsed.attentionSeq)
			? { attentionSeq: parsed.attentionSeq }
			: {}),
	};
}

/**
 * Syncs dirty approval projections (`open` and terminal states, never `executing`) to `PikaDO`
 * `POST /__internal/cloud-conv/approval-projection` using monotone `proj_rev` CAS.
 */
export async function syncDirtyApprovalProjections(opts: {
	env: Env;
	db: SqliteDatabase;
	meta: HostMetaRow;
	budget: ServiceBindingBudget;
	nowMs: number;
}): Promise<{ synced: number; remainingDirty: number }> {
	const tbl = await opts.db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_approvals'`,
	);
	if (!tbl) return { synced: 0, remainingDirty: 0 };

	const dirtyRows = await opts.db.all<HostApprovalRow>(
		`SELECT * FROM host_approvals WHERE proj_dirty = 1 AND state != 'executing' ORDER BY updated_at ASC`,
	);
	if (dirtyRows.length === 0) return { synced: 0, remainingDirty: 0 };

	let synced = 0;
	let remainingDirty = dirtyRows.length;

	const relPath = "/__internal/cloud-conv/approval-projection";
	const url = buildEdgeInternalUrl(opts.env.PIKA_BASE_PATH, opts.meta.uid, relPath);

	for (const row of dirtyRows) {
		if (!opts.budget.tryConsume("general")) break;
		let headers: Record<string, string>;
		try {
			headers = await signCloudConvHeaders(opts.env, {
				dir: "c2e",
				uid: opts.meta.uid,
				convId: opts.meta.conversation_id,
				method: "POST",
				relPath,
				nowMs: opts.nowMs,
			});
		} catch {
			break;
		}

		let frozenPolicyTarget: unknown = null;
		try {
			frozenPolicyTarget = JSON.parse(row.frozen_policy_target_json);
		} catch {
			frozenPolicyTarget = null;
		}
		let args: unknown = null;
		try {
			args = JSON.parse(row.normalized_args_json);
		} catch {
			args = null;
		}
		const storedDestination = parseDestinationRecord(row.destination_json);
		const text = describeApproval({
			toolName: row.tool_name,
			args,
			frozenPolicyTarget,
			targetSummary: row.target_summary,
			destination: storedDestination
				? {
						serverId: storedDestination.serverId,
						url: storedDestination.url,
						query: storedDestination.query,
					}
				: null,
		});

		const payload = {
			approvalId: row.approval_id,
			kind: "host_approval",
			conversationId: opts.meta.conversation_id,
			botId: opts.meta.bot_id,
			botEpoch: row.bot_epoch,
			source: "conv",
			state: row.state,
			toolName: row.tool_name,
			title: text.title,
			body: text.body,
			metadata: text.metadata,
			// Approve compares PikaDO's copy with the stored target, so an open approval needs the exact
			// one; PikaDO's public views drop the query. A settled approval needs it no more.
			frozenPolicyTarget: row.state === "open" ? frozenPolicyTarget : withoutSearchQuery(row.tool_name, frozenPolicyTarget),
			// Rows from before this rule can hold a query or a credential.
			targetSummary: approvalTargetSummary(row.tool_name, row.target_summary),
			replaySafety: row.replay_safety,
			expiresAt: row.expires_at,
			projRev: row.proj_rev,
			updatedAt: row.updated_at,
		};

		try {
			const resp = await opts.env.PIKA_EDGE.fetch(url, {
				method: "POST",
				headers: {
					...headers,
					"content-type": "application/json; charset=utf-8",
				},
				body: JSON.stringify(payload),
			});
			await resp.body?.cancel().catch(() => {});
			if (resp.ok) {
				await opts.db.transaction(async (tx) => {
					await tx.run(
						`UPDATE host_approvals SET proj_dirty = 0 WHERE approval_id = ? AND proj_rev = ?`,
						row.approval_id,
						row.proj_rev,
					);
				});
				synced++;
				remainingDirty--;
			}
		} catch {
			// Leave proj_dirty = 1 for alarm retry
		}
	}

	return { synced, remainingDirty };
}
