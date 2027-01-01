import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { utf8ByteLength } from "./auth.ts";
import { isRpcErrorBody } from "./cloud-agents.ts";
import { errorResponse, jsonResponse, readBodyBounded } from "./limits.ts";
import { type ApprovalState, type HostApprovalRow, MAX_COMMAND_BODY_BYTES } from "./types.ts";

// Stored arguments and policy target together may take at most this many UTF-8 bytes.
export const APPROVAL_CALL_MAX_BYTES = 256 * 1024;
// `approvalId` of the call view is at most this many UTF-8 bytes.
export const APPROVAL_CALL_MAX_ID_BYTES = 128;

export interface ApprovalCallDestination {
	serverId: string | null;
	url: string;
	query: boolean;
}

export interface ApprovalCall {
	approvalId: string;
	conversationId: string;
	botId: string | null;
	toolName: string;
	state: ApprovalState;
	createdAt: number;
	updatedAt: number;
	expiresAt: number;
	complete: boolean;
	argsBytes: number;
	args: Record<string, unknown> | null;
	target: Record<string, unknown> | null;
	destination: ApprovalCallDestination | null;
	outcome: string | null;
}

type HostApprovalCallRow = HostApprovalRow & { destination_json?: unknown };

function parseObject(raw: string): Record<string, unknown> | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	return parsed as Record<string, unknown>;
}

function storedReason(row: Pick<HostApprovalRow, "last_result_json">): string | null {
	if (!row.last_result_json) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(row.last_result_json);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const reason = (parsed as Record<string, unknown>).reason;
	return typeof reason === "string" ? reason : null;
}

/**
 * One fixed sentence for the owner, never text of a tool (`section D` of the iOS design).
 * `open` and `executing` have no outcome yet.
 */
export function approvalOutcome(
	row: Pick<HostApprovalRow, "state" | "last_result_json">,
): string | null {
	switch (row.state) {
		case "completed": {
			if (row.last_result_json) {
				let parsed: unknown;
				try {
					parsed = JSON.parse(row.last_result_json);
				} catch {
					parsed = null;
				}
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					const result = parsed as Record<string, unknown>;
					if (result.isError === true || isRpcErrorBody(result)) {
						return "The tool reported an error.";
					}
				}
			}
			return "The tool finished.";
		}
		case "unknown":
			return "It may have run. The result is not known.";
		case "expired":
			return "It expired and did not run.";
		case "cancelled": {
			const reason = storedReason(row);
			if (reason === "bot_paused") return "The Bot was paused. It did not run.";
			if (reason === "destination_changed" || reason === "destination_not_recorded") {
				return "The address changed or was not recorded. It did not run.";
			}
			return "It was cancelled and did not run.";
		}
		case "denied":
			return storedReason(row) === "policy_denied"
				? "The Bot's rules refuse this call. It did not run."
				: "It was denied and did not run.";
		default:
			return null;
	}
}

/**
 * Reads the R1 `destination_json` record. It returns only the fields the phone shows, never the
 * digest; NULL, another version or broken JSON gives null.
 */
export function parseApprovalDestination(raw: unknown): ApprovalCallDestination | null {
	if (typeof raw !== "string" || raw.length === 0) return null;
	const record = parseObject(raw);
	if (!record) return null;
	if (record.v !== 1) return null;
	if (record.kind !== "mcp" && record.kind !== "web_search") return null;
	const serverId = record.serverId;
	if (serverId !== null && typeof serverId !== "string") return null;
	if (typeof record.url !== "string") return null;
	if (typeof record.query !== "boolean") return null;
	return { serverId, url: record.url, query: record.query };
}

export function buildApprovalCall(
	row: HostApprovalCallRow,
	meta: { conversationId: string; botId: string | null },
): ApprovalCall {
	const argsBytes = utf8ByteLength(row.normalized_args_json);
	const complete =
		argsBytes + utf8ByteLength(row.frozen_policy_target_json) <= APPROVAL_CALL_MAX_BYTES;
	// Only a call that waits for the owner (or is still running) shows its content.
	const closed = row.state !== "open" && row.state !== "executing";
	return {
		approvalId: row.approval_id,
		conversationId: meta.conversationId,
		botId: meta.botId,
		toolName: row.tool_name,
		state: row.state,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		expiresAt: row.expires_at,
		complete,
		argsBytes,
		args: complete && !closed ? parseObject(row.normalized_args_json) : null,
		target: complete && !closed ? parseObject(row.frozen_policy_target_json) : null,
		destination: parseApprovalDestination(row.destination_json),
		outcome: approvalOutcome(row),
	};
}

/**
 * `POST /__internal/approval-call` (`section D` of the iOS design): reads one approval row for the
 * Edge and answers its call view. It never returns the stored result.
 */
export async function handleApprovalCall(
	db: SqliteDatabase,
	request: Request,
): Promise<Response> {
	const bodyRes = await readBodyBounded(request, MAX_COMMAND_BODY_BYTES);
	if (!bodyRes.ok) return errorResponse(bodyRes.status, bodyRes.code, bodyRes.message);
	let body: unknown;
	try {
		body = JSON.parse(bodyRes.text);
	} catch {
		return errorResponse(400, "invalid_json", "Invalid JSON body");
	}
	const rawId =
		body && typeof body === "object" && !Array.isArray(body)
			? (body as Record<string, unknown>).approvalId
			: undefined;
	if (typeof rawId !== "string" || rawId.trim().length === 0) {
		return errorResponse(400, "bad_request", "approvalId is required");
	}
	const approvalId = rawId.trim();
	if (utf8ByteLength(approvalId) > APPROVAL_CALL_MAX_ID_BYTES) {
		return errorResponse(400, "bad_request", "approvalId is too long");
	}

	const metaTable = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_meta'`,
	);
	if (!metaTable) return errorResponse(404, "not_found", "Conversation not initialized");
	const meta = await db.get<{ conversation_id: string; bot_id: string | null }>(
		`SELECT conversation_id, bot_id FROM host_meta WHERE singleton = 1`,
	);
	if (!meta) return errorResponse(404, "not_found", "Conversation not initialized");
	const table = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_approvals'`,
	);
	if (!table) return errorResponse(404, "approval_not_found", "Approval not found");
	const row = await db.get<HostApprovalCallRow>(
		`SELECT * FROM host_approvals WHERE approval_id = ?`,
		approvalId,
	);
	if (!row) return errorResponse(404, "approval_not_found", "Approval not found");

	return jsonResponse(
		buildApprovalCall(row, {
			conversationId: meta.conversation_id,
			botId: meta.bot_id ?? null,
		}),
		200,
	);
}
