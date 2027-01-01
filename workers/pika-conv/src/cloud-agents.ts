import type { JsonObject } from "@earendil-works/pi-durable";
import { defineTool, LiveDoc, type ToolPark, type ToolRegistration } from "@earendil-works/pi-durable";
import { canonicalJsonString } from "./approvals.ts";
import { buildEdgeInternalUrl, sha256Hex, signCloudConvHeaders, utf8ByteLength } from "./auth.ts";
import { ServiceBindingBudgetExhaustedError, sanitizeWellFormed } from "./limits.ts";
import { clampTextForToolResultJson, measureToolResultJsonBytes } from "./mcp.ts";
import type { CloudToolHost } from "./tools.ts";
import {
	AGENT_CONTROL_RPC_TIMEOUT_MS,
	AGENT_STATUS_RPC_TIMEOUT_MS,
	type AgentExecFloor,
	CLOUD_AGENT_MUTATING_OP_EXPIRES_MS,
	CLOUD_AGENT_READ_OP_EXPIRES_MS,
	type Env,
	MAX_TOOL_OUTPUT_BYTES,
	NODE_LIST_MAX_OUTPUT_BYTES,
	NODE_LIST_RPC_TIMEOUT_MS,
	type TriggerKind,
	type TrustClass,
	WAIT_DEFAULT_TTL_MS,
	WAIT_MAX_TTL_MS,
	WAIT_RPC_TIMEOUT_MS,
	WORKTREE_CREATE_RPC_TIMEOUT_MS,
} from "./types.ts";

export interface CloudAgentTurnContext {
	botEpoch: number;
	triggerKind: TriggerKind;
	targetDocId: string | null;
	targetRoom: string | null;
	hops?: number;
	projectId?: string | null;
	trustClass?: TrustClass;
	admissionId?: string | null;
}

export interface CloudAgentToolHost extends CloudToolHost {
	getProjectId?: () => string | null;
	getTrustClass?: () => TrustClass | null;
	getAdmissionId?: () => string | null;
	resolveActiveTurnContext?: () => Promise<CloudAgentTurnContext>;
	resolveFrozenCloudOpExpiresAt?: (opKey: string, defaultExpiresAt: number, nowMs: number) => Promise<number>;
}

export class CloudAgentOpExpiredError extends Error {
	readonly code = "op_expired" as const;
	readonly opId: string;
	readonly expiresAt: number;
	readonly nowMs: number;

	constructor(opId: string, expiresAt: number, nowMs: number) {
		super(`op_expired: operation ${opId} expired at ${expiresAt} (now=${nowMs})`);
		this.name = "CloudAgentOpExpiredError";
		this.opId = opId;
		this.expiresAt = expiresAt;
		this.nowMs = nowMs;
	}
}

const fallbackCloudOpDeadlines = new WeakMap<CloudAgentToolHost, Map<string, number>>();
const fallbackApprovedCloudOpDeadlines = new WeakMap<Env, Map<string, number>>();

function resolveFallbackDeadline(
	store: WeakMap<object, Map<string, number>>,
	keyObj: object,
	opKey: string,
	defaultExpiresAt: number,
): number {
	let map = store.get(keyObj);
	if (!map) {
		map = new Map<string, number>();
		store.set(keyObj, map);
	}
	const existing = map.get(opKey);
	if (existing !== undefined) {
		return existing;
	}
	const frozen = Math.trunc(defaultExpiresAt);
	map.set(opKey, frozen);
	return frozen;
}

async function resolveFrozenExpiresAtForHost(
	host: CloudAgentToolHost,
	opKey: string,
	defaultExpiresAt: number,
	nowMs: number,
): Promise<number> {
	if (host.resolveFrozenCloudOpExpiresAt) {
		return host.resolveFrozenCloudOpExpiresAt(opKey, defaultExpiresAt, nowMs);
	}
	return resolveFallbackDeadline(fallbackCloudOpDeadlines, host, opKey, defaultExpiresAt);
}

/**
 * Normalizes `execFloor` accepting both canonical RFC-013/014/015 hyphenated values
 * (`"read-only" | "propose-only" | "full"`) and legacy underscore aliases (`"read_only" | "propose_only"`),
 * returning canonical hyphenated `AgentExecFloor` for `POST /__internal/cloud-agent` dispatch.
 */
export function normalizeExecFloor(raw: unknown): AgentExecFloor | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (trimmed === "read-only" || trimmed === "read_only") return "read-only";
	if (trimmed === "propose-only" || trimmed === "propose_only") return "propose-only";
	if (trimmed === "full") return "full";
	return undefined;
}

function parseExecFloorArg(raw: unknown): {
	ok: true;
	canonical?: AgentExecFloor;
	rawValid?: string;
} | {
	ok: false;
	error: string;
} {
	if (raw === undefined || raw === null) {
		return { ok: true };
	}
	const canonical = normalizeExecFloor(raw);
	if (!canonical) {
		return {
			ok: false,
			error: `invalid_args: unsupported execFloor "${String(raw)}" (expected "read-only", "propose-only", or "full").`,
		};
	}
	return { ok: true, canonical, rawValid: typeof raw === "string" ? raw.trim() : canonical };
}

export const STRUCTURED_CLOUD_AGENT_ERROR_CODES: ReadonlySet<string> = new Set([
	"node_unavailable",
	"node_ambiguous",
	"node_upgrade_required",
	"cloud_control_disabled",
	"upgrade_activation_pending",
	"model_unavailable",
	"stale_controller",
	"stale_bot_epoch",
	"busy",
	"op_expired",
	"op_digest_mismatch",
	"bot_paused",
	"control_not_ready",
	"fenced",
	"conversation_sealed",
	"conversation_released",
]);

export const CLOUD_NODE_TOOL_NAMES = [
	"node_list",
	"worktree_create",
	"agent_spawn",
	"agent_send",
	"agent_status",
	"agent_stop",
] as const;

export const CLOUD_WAIT_TOOL_NAMES = ["wait_create", "wait_cancel"] as const;

export const CLOUD_AGENT_TOOL_NAMES = [...CLOUD_NODE_TOOL_NAMES, ...CLOUD_WAIT_TOOL_NAMES] as const;

type Park = (
	host: CloudToolHost,
	api: { checkpoint?: unknown } | undefined,
) => Promise<ToolPark<{ budgetYields: number }>>;

const PRIVATE_LATCH_ERROR =
	"memory_already_exposed: external node tools cannot run after private memory or document access.";

function failed(text: string): { isError: true; output: Array<{ type: "text"; text: string }> } {
	return { isError: true as const, output: [{ type: "text" as const, text: clampTextForToolResultJson(text, MAX_TOOL_OUTPUT_BYTES) }] };
}

function okText(text: string, maxBytes = MAX_TOOL_OUTPUT_BYTES) {
	return { output: [{ type: "text" as const, text: clampTextForToolResultJson(text, maxBytes) }] };
}

function createTimedSignal(timeoutMs: number, parentSignal?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
	const controller = new AbortController();
	let cleanupParent: (() => void) | undefined;
	if (parentSignal) {
		if (parentSignal.aborted) {
			controller.abort(parentSignal.reason ?? new Error("aborted"));
		} else {
			const onAbort = () => controller.abort(parentSignal.reason ?? new Error("aborted"));
			parentSignal.addEventListener("abort", onAbort, { once: true });
			cleanupParent = () => parentSignal.removeEventListener("abort", onAbort);
		}
	}
	const timer = setTimeout(() => {
		controller.abort(new Error(`rpc_timeout: exceeded ${timeoutMs}ms`));
	}, timeoutMs);
	return {
		signal: controller.signal,
		dispose: () => {
			clearTimeout(timer);
			cleanupParent?.();
		},
	};
}

function fitsNodeListBudget(serialized: string, maxBytes: number): boolean {
	return utf8ByteLength(serialized) <= maxBytes && measureToolResultJsonBytes(serialized) <= maxBytes;
}

function isNodeOffMode(record: Record<string, unknown>): boolean {
	if (record.mode === "off" || record.cloudControlMode === "off") return true;
	const cc = record.cloudControl;
	if (cc && typeof cc === "object" && !Array.isArray(cc)) {
		return (cc as Record<string, unknown>).mode === "off";
	}
	return false;
}

function stripOffModeCheckouts(clean: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = { ...clean };
	if (isNodeOffMode(out)) {
		if ("checkouts" in out) {
			out.checkouts = [];
		}
	}

	const offNodeIds = new Set<string>();
	if (Array.isArray(out.nodes)) {
		out.nodes = out.nodes.map((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
			const nodeObj = entry as Record<string, unknown>;
			if (!isNodeOffMode(nodeObj)) return entry;
			if (typeof nodeObj.id === "string" && nodeObj.id) offNodeIds.add(nodeObj.id);
			if (typeof nodeObj.nodeId === "string" && nodeObj.nodeId) offNodeIds.add(nodeObj.nodeId);
			if (!("checkouts" in nodeObj)) return entry;
			const { checkouts: _omit, ...rest } = nodeObj;
			return rest;
		});
	}

	if (offNodeIds.size > 0 && Array.isArray(out.checkouts)) {
		out.checkouts = out.checkouts.filter((ck) => {
			if (!ck || typeof ck !== "object" || Array.isArray(ck)) return true;
			const nid = (ck as Record<string, unknown>).nodeId;
			return typeof nid !== "string" || !offNodeIds.has(nid);
		});
	}

	return out;
}

/**
 * Formats a `node_list` payload strictly within `<= 256 KiB` final UTF-8 bytes (including tool-result JSON
 * framing!), omitting checkouts for `mode: "off"` nodes and trimming `checkouts` / `nodes` cleanly while
 * stamping `truncated: true` when trimmed (RFC-015 §5).
 */
export function formatNodeListBounded(
	raw: Record<string, unknown>,
	maxBytes = NODE_LIST_MAX_OUTPUT_BYTES,
): { text: string; truncated: boolean } {
	const clean = stripOffModeCheckouts(sanitizeWellFormed(raw));
	const baseText = JSON.stringify(clean);
	if (fitsNodeListBudget(baseText, maxBytes)) {
		return { text: baseText, truncated: Boolean(clean.truncated) };
	}

	// Trim `checkouts` first so online nodes stay intact, then fall back to trimming `nodes` (clearing
	// top-level `checkouts` if both arrays are huge) via binary search while setting `truncated: true`.
	const trimPlans: Array<{ field: "checkouts" | "nodes"; clearCheckouts: boolean }> = [
		{ field: "checkouts", clearCheckouts: false },
		{ field: "nodes", clearCheckouts: false },
		{ field: "nodes", clearCheckouts: true },
	];
	for (const plan of trimPlans) {
		const list = clean[plan.field];
		if (!Array.isArray(list)) continue;
		if (plan.clearCheckouts && !Array.isArray(clean.checkouts)) continue;
		const base: Record<string, unknown> = plan.clearCheckouts ? { ...clean, checkouts: [] } : clean;
		let lo = 0;
		let hi = list.length;
		let bestText: string | null = null;
		while (lo <= hi) {
			const mid = Math.floor((lo + hi) / 2);
			const candidate = {
				...base,
				[plan.field]: list.slice(0, mid),
				truncated: true,
			};
			const s = JSON.stringify(candidate);
			if (fitsNodeListBudget(s, maxBytes)) {
				bestText = s;
				lo = mid + 1;
			} else {
				hi = mid - 1;
			}
		}
		if (bestText !== null) {
			return { text: bestText, truncated: true };
		}
	}

	// Fallback: minimal truncated envelope
	const fallback = JSON.stringify({
		nodes: [],
		checkouts: [],
		truncated: true,
		error: "node_list_truncated_to_budget",
	});
	return {
		text: clampTextForToolResultJson(fallback, maxBytes),
		truncated: true,
	};
}

export interface CloudAgentRpcResult {
	ok: boolean;
	status: number;
	body: Record<string, unknown> | null;
	rawText: string;
	errorCode?: string;
	errorMessage?: string;
}

function extractErrorFromBody(body: Record<string, unknown> | null): {
	errorCode?: string;
	errorMessage?: string;
} {
	if (!body) return {};
	if (typeof body.error === "string" && body.error.trim()) {
		return {
			errorCode: body.error.trim(),
			errorMessage: typeof body.message === "string" && body.message.trim() ? body.message.trim() : undefined,
		};
	}
	if (body.error && typeof body.error === "object" && !Array.isArray(body.error)) {
		const errObj = body.error as Record<string, unknown>;
		const code = typeof errObj.code === "string" && errObj.code.trim() ? errObj.code.trim() : undefined;
		const msg =
			typeof errObj.message === "string" && errObj.message.trim()
				? errObj.message.trim()
				: typeof body.message === "string" && body.message.trim()
					? body.message.trim()
					: undefined;
		return { errorCode: code, errorMessage: msg };
	}
	if (typeof body.code === "string" && body.code.trim()) {
		return {
			errorCode: body.code.trim(),
			errorMessage: typeof body.message === "string" && body.message.trim() ? body.message.trim() : undefined,
		};
	}
	return {};
}

/** A response body reports an error when `ok` is false, or an error code is set without `ok: true`. */
export function isRpcErrorBody(body: Record<string, unknown> | null | undefined): boolean {
	if (!body) return false;
	if (body.ok === false) return true;
	if (body.ok === true) return false;
	return extractErrorFromBody(body).errorCode !== undefined;
}

function isCloudAgentRpcError(res: CloudAgentRpcResult): boolean {
	if (!res.ok) return true;
	return isRpcErrorBody(res.body) || (res.errorCode !== undefined && res.body?.ok !== true);
}

function unwrapCloudAgentResultBody(body: Record<string, unknown> | null): Record<string, unknown> {
	if (!body) return { ok: true };
	const clean = sanitizeWellFormed(body);
	const inner = clean.result;
	if (inner && typeof inner === "object" && !Array.isArray(inner)) {
		const { result: _drop, ...outerRest } = clean;
		return {
			...outerRest,
			...(inner as Record<string, unknown>),
		};
	}
	return clean;
}

/**
 * Signed `ConversationDO -> PikaDO` RPC call to `POST /__internal/cloud-agent` with explicit wall timeout.
 */
export async function executeCloudAgentRpc(opts: {
	env: Env;
	uid: string;
	conversationId: string;
	nowMs: number;
	timeoutMs: number;
	payload: Record<string, unknown>;
	signal?: AbortSignal;
}): Promise<CloudAgentRpcResult> {
	const relPath = "/__internal/cloud-agent";
	const url = buildEdgeInternalUrl(opts.env.PIKA_BASE_PATH, opts.uid, relPath);
	const headers = await signCloudConvHeaders(opts.env, {
		dir: "c2e",
		uid: opts.uid,
		convId: opts.conversationId,
		method: "POST",
		relPath,
		nowMs: opts.nowMs,
	});
	const timed = createTimedSignal(opts.timeoutMs, opts.signal);
	try {
		const resp = await opts.env.PIKA_EDGE.fetch(url, {
			method: "POST",
			headers: {
				...headers,
				"content-type": "application/json; charset=utf-8",
			},
			body: JSON.stringify(opts.payload),
			signal: timed.signal,
		});
		const rawText = await resp.text().catch(() => "");
		let body: Record<string, unknown> | null = null;
		if (rawText) {
			try {
				const parsed = JSON.parse(rawText) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					body = parsed as Record<string, unknown>;
				}
			} catch {
				// non-JSON
			}
		}
		const { errorCode, errorMessage } = extractErrorFromBody(body);
		return {
			ok: resp.ok,
			status: resp.status,
			body,
			rawText,
			errorCode,
			errorMessage,
		};
	} finally {
		timed.dispose();
	}
}

/**
 * Signed `ConversationDO -> PikaDO` RPC call to `POST /__internal/cloud-conv/waits` with explicit wall timeout.
 */
export async function executeWaitRpc(opts: {
	env: Env;
	uid: string;
	conversationId: string;
	nowMs: number;
	timeoutMs?: number;
	payload: Record<string, unknown>;
	signal?: AbortSignal;
}): Promise<CloudAgentRpcResult> {
	const relPath = "/__internal/cloud-conv/waits";
	const url = buildEdgeInternalUrl(opts.env.PIKA_BASE_PATH, opts.uid, relPath);
	const headers = await signCloudConvHeaders(opts.env, {
		dir: "c2e",
		uid: opts.uid,
		convId: opts.conversationId,
		method: "POST",
		relPath,
		nowMs: opts.nowMs,
	});
	const timed = createTimedSignal(opts.timeoutMs ?? WAIT_RPC_TIMEOUT_MS, opts.signal);
	try {
		const resp = await opts.env.PIKA_EDGE.fetch(url, {
			method: "POST",
			headers: {
				...headers,
				"content-type": "application/json; charset=utf-8",
			},
			body: JSON.stringify(opts.payload),
			signal: timed.signal,
		});
		const rawText = await resp.text().catch(() => "");
		let body: Record<string, unknown> | null = null;
		if (rawText) {
			try {
				const parsed = JSON.parse(rawText) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					body = parsed as Record<string, unknown>;
				}
			} catch {
				// non-JSON
			}
		}
		const { errorCode, errorMessage } = extractErrorFromBody(body);
		return {
			ok: resp.ok,
			status: resp.status,
			body,
			rawText,
			errorCode,
			errorMessage,
		};
	} finally {
		timed.dispose();
	}
}

async function computeCloudAgentOpId(
	host: CloudToolHost,
	op: string,
	runEpoch: number,
	taskId: string | number,
	params: unknown,
): Promise<string> {
	const digest = await sha256Hex(
		canonicalJsonString([host.uid, host.conversationId, runEpoch, String(taskId), op, params]),
	);
	return `op_${digest.slice(0, 48)}`;
}

async function resolveRunEpoch(
	api: { taskId: unknown; conversationId: unknown; snapshot?: (...a: any[]) => Promise<any> } | undefined,
	context: unknown,
): Promise<number> {
	try {
		const live = await api?.snapshot?.(LiveDoc, api.conversationId, context);
		const first = live?.run?.first;
		if (typeof first === "number" && Number.isSafeInteger(first)) return first;
	} catch {
		// fallback to taskId
	}
	const numericTask = Number(api?.taskId ?? 0);
	return Number.isSafeInteger(numericTask) ? numericTask : 0;
}

/**
 * Shared policy & Human-latch gate for all RFC-015 §5 Cloud tools:
 * - On Bot Conversations (`ownerKind !== 'human'`): enforces `toolEffects` (`allow` / `ask` -> non-parked `host_approvals` / `deny`).
 * - On Human Conversations (`ownerKind === 'human'`): latches `external_tools` via `PikaDO` when `requireExternalLatch === true`
 *   (refusing fail-closed if already latched to `private_memory`!).
 */
async function enforceCloudToolGate(opts: {
	host: CloudToolHost;
	toolName: string;
	normalizedArgs: Record<string, unknown>;
	frozenPolicyTarget: Record<string, unknown>;
	targetSummary: string;
	requireExternalLatch: boolean;
	park: Park;
	api: { taskId: unknown; conversationId: unknown; checkpoint?: unknown; snapshot?: (...a: any[]) => Promise<any> };
	context: unknown;
}): Promise<
	| { kind: "allow" }
	| { kind: "park"; value: ToolPark<{ budgetYields: number }> }
	| { kind: "return"; value: { isError?: boolean; output: Array<{ type: "text"; text: string }> } }
> {
	const ownerKind = opts.host.getOwnerKind?.() ?? "human";

	if (ownerKind !== "human") {
		const effect = opts.host.getToolEffect?.(opts.toolName) ?? "deny";
		if (effect === "deny") {
			return {
				kind: "return",
				value: failed(`policy_denied: tool "${opts.toolName}" is denied by Bot policy.`),
			};
		}
		if (effect === "ask") {
			if (!opts.host.requestToolApproval) {
				return {
					kind: "return",
					value: failed(`approval_unavailable: tool "${opts.toolName}" requires owner approval.`),
				};
			}
			const runEpoch = await resolveRunEpoch(opts.api, opts.context);
			const agentHost = opts.host as CloudAgentToolHost;
			const resolvedCtx = agentHost.resolveActiveTurnContext ? await agentHost.resolveActiveTurnContext() : null;
			const ctxTrigger = resolvedCtx?.triggerKind ?? opts.host.getTriggerKind?.() ?? null;
			const ctxDoc = resolvedCtx ? resolvedCtx.targetDocId : (opts.host.getTargetDocId?.() ?? null);
			const ctxRoom = resolvedCtx ? resolvedCtx.targetRoom : (opts.host.getTargetRoom?.() ?? null);
			const rawCtxHops = resolvedCtx?.hops ?? opts.host.getHops?.();
			const ctxHops =
				typeof rawCtxHops === "number" && Number.isSafeInteger(rawCtxHops) && rawCtxHops >= 0
					? rawCtxHops
					: undefined;
			const enrichedTarget: Record<string, unknown> = {
				...(ctxTrigger ? { triggerKind: ctxTrigger } : {}),
				...(ctxDoc ? { contextDocId: ctxDoc, targetDocId: ctxDoc } : {}),
				...(ctxRoom ? { targetRoom: ctxRoom } : {}),
				...(ctxHops !== undefined ? { hops: ctxHops } : {}),
				...opts.frozenPolicyTarget,
			};
			try {
				const opened = await opts.host.requestToolApproval({
					toolName: opts.toolName,
					taskId: String(opts.api.taskId),
					runEpoch,
					normalizedArgs: opts.normalizedArgs,
					frozenPolicyTarget: enrichedTarget,
					targetSummary: opts.targetSummary,
					replaySafety: "safe",
				});
				return {
					kind: "return",
					value: okText(
						JSON.stringify({
							status: "waiting_for_owner",
							approvalId: opened.approvalId,
							expiresAt: opened.expiresAt,
						}),
					),
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return { kind: "return", value: failed(`approval_open_failed: ${msg}`) };
			}
		}
		return { kind: "allow" };
	}

	// Plain Human Conversation: enforce irreversible `external_tools` vs `private_memory` latch
	if (opts.requireExternalLatch) {
		if (opts.host.getDataAccessMode() === "private_memory") {
			return { kind: "return", value: failed(PRIVATE_LATCH_ERROR) };
		}
		try {
			await opts.host.setDataAccessMode("external_tools", "node_tools");
		} catch (err) {
			if (err instanceof ServiceBindingBudgetExhaustedError) {
				return { kind: "park", value: await opts.park(opts.host, opts.api) };
			}
			const msg = err instanceof Error ? err.message : String(err);
			return { kind: "return", value: failed(`data_access_latch_failed: ${msg}`) };
		}
		if (opts.host.getDataAccessMode() !== "external_tools") {
			return { kind: "return", value: failed(PRIVATE_LATCH_ERROR) };
		}
	}

	return { kind: "allow" };
}

export function formatRpcError(
	toolName: string,
	res: CloudAgentRpcResult,
): { isError: true; output: Array<{ type: "text"; text: string }> } {
	const extracted = extractErrorFromBody(res.body);
	const errorCode = res.errorCode ?? extracted.errorCode;
	const errorMessage = res.errorMessage ?? extracted.errorMessage;
	if (errorCode && STRUCTURED_CLOUD_AGENT_ERROR_CODES.has(errorCode)) {
		return failed(`${errorCode}: ${errorMessage ?? errorCode}`);
	}
	const detail = errorCode
		? `${errorCode}${errorMessage ? `: ${errorMessage}` : ""}`
		: `HTTP ${res.status}: ${res.rawText.slice(0, 1024)}`;
	return failed(`${toolName} failed: ${detail}`);
}

type CloudAgentDispatchOp =
	| "node.capabilities"
	| "worktree.create"
	| "agent.spawn"
	| "agent.send"
	| "agent.status"
	| "agent.stop";

function isMutatingCloudAgentOp(op: CloudAgentDispatchOp): boolean {
	return op === "worktree.create" || op === "agent.spawn" || op === "agent.send" || op === "agent.stop";
}

async function buildCloudAgentEnvelope(opts: {
	host: CloudAgentToolHost;
	op: CloudAgentDispatchOp;
	api: { taskId: unknown; conversationId: unknown; snapshot?: (...a: any[]) => Promise<any> };
	context: unknown;
	params: Record<string, unknown>;
}): Promise<{ nowMs: number; payload: Record<string, unknown> }> {
	const nowMs = Math.trunc(opts.host.now());
	const taskId = String(opts.api.taskId);
	const runEpoch = await resolveRunEpoch(opts.api, opts.context);
	const opId = await computeCloudAgentOpId(opts.host, opts.op, runEpoch, taskId, opts.params);

	const mutating = isMutatingCloudAgentOp(opts.op);
	const defaultExpiresAt =
		nowMs + (mutating ? CLOUD_AGENT_MUTATING_OP_EXPIRES_MS : CLOUD_AGENT_READ_OP_EXPIRES_MS);
	const expiresAt = mutating
		? await resolveFrozenExpiresAtForHost(opts.host, opId, defaultExpiresAt, nowMs)
		: defaultExpiresAt;
	if (mutating && nowMs >= expiresAt) {
		throw new CloudAgentOpExpiredError(opId, expiresAt, nowMs);
	}

	const resolvedCtx = opts.host.resolveActiveTurnContext ? await opts.host.resolveActiveTurnContext() : null;
	const botId = opts.host.getBotId?.() ?? null;
	const botEpoch =
		botId !== null ? (resolvedCtx ? resolvedCtx.botEpoch : (opts.host.getBotEpoch?.() ?? null)) : null;
	const trustClass: TrustClass = resolvedCtx?.trustClass ?? opts.host.getTrustClass?.() ?? "owner_trusted";
	const defaultTrigger: TriggerKind = trustClass === "untrusted_external" ? "external_webhook" : "owner_chat";
	const triggerKind: TriggerKind = resolvedCtx?.triggerKind ?? opts.host.getTriggerKind?.() ?? defaultTrigger;
	const projectId =
		resolvedCtx?.projectId !== undefined ? resolvedCtx.projectId : (opts.host.getProjectId?.() ?? null);
	const targetDocId = resolvedCtx !== null ? resolvedCtx.targetDocId : (opts.host.getTargetDocId?.() ?? null);
	const targetRoom = resolvedCtx !== null ? resolvedCtx.targetRoom : (opts.host.getTargetRoom?.() ?? null);
	const rawHops = resolvedCtx?.hops ?? opts.host.getHops?.() ?? 0;
	const hops = typeof rawHops === "number" && Number.isSafeInteger(rawHops) && rawHops >= 0 ? rawHops : 0;
	const hostAdmissionId = opts.host.getAdmissionId?.();
	const rawAdmissionId =
		(typeof resolvedCtx?.admissionId === "string" && resolvedCtx.admissionId.trim()) ||
		(typeof hostAdmissionId === "string" && hostAdmissionId.trim()) ||
		"";
	const admissionId = rawAdmissionId || `adm_${opts.host.conversationId}_${taskId}`;

	return {
		nowMs,
		payload: {
			op: opts.op,
			opId,
			runEpoch,
			taskId,
			expiresAt,
			conversationId: opts.host.conversationId,
			botId,
			botEpoch,
			admissionId,
			triggerKind,
			projectId,
			trustClass,
			targetDocId,
			targetRoom,
			hops,
			params: opts.params,
		},
	};
}

export function createCloudAgentTools(host: CloudAgentToolHost, park: Park): ToolRegistration<any, any, any>[] {
	const nodeListTool = defineTool({
		name: "node_list",
		description:
			"List online 0.11.0+ Pika nodes and optionally filter checkouts by repoKey or folderKey (cursor-less, <= 256 KiB).",
		parameters: {
			type: "object",
			properties: {
				repoKey: { type: "string", description: "Optional normalized repo:<url> filter." },
				folderKey: { type: "string", description: "Optional local:<nodeId>:<hash> folder filter." },
			},
			additionalProperties: false,
		},
		replay: "safe",
		executionMode: "sequential",
		outputLimits: { maxBytes: NODE_LIST_MAX_OUTPUT_BYTES, retain: "head" },
		async execute(args: JsonObject, api, context) {
			const repoKey = typeof args.repoKey === "string" && args.repoKey.trim() ? args.repoKey.trim() : undefined;
			const folderKey = typeof args.folderKey === "string" && args.folderKey.trim() ? args.folderKey.trim() : undefined;
			const normalizedArgs: Record<string, unknown> = {
				...(repoKey ? { repoKey } : {}),
				...(folderKey ? { folderKey } : {}),
			};
			const gate = await enforceCloudToolGate({
				host,
				toolName: "node_list",
				normalizedArgs,
				frozenPolicyTarget: { toolName: "node_list", ...normalizedArgs },
				targetSummary: `List nodes${repoKey ? ` (${repoKey})` : folderKey ? ` (${folderKey})` : ""}`,
				requireExternalLatch: true,
				park,
				api,
				context,
			});
			if (gate.kind === "park") return gate.value;
			if (gate.kind === "return") return gate.value;

			if (!host.getServiceBindingBudget().tryConsume("general")) {
				return park(host, api);
			}

			try {
				const { nowMs, payload } = await buildCloudAgentEnvelope({
					host,
					op: "node.capabilities",
					api,
					context,
					params: normalizedArgs,
				});
				const res = await executeCloudAgentRpc({
					env: host.env,
					uid: host.uid,
					conversationId: host.conversationId,
					nowMs,
					timeoutMs: NODE_LIST_RPC_TIMEOUT_MS,
					payload,
					signal: context.abortSignal,
				});
				if (isCloudAgentRpcError(res)) return formatRpcError("node_list", res);
				const unwrapped = unwrapCloudAgentResultBody(res.body ?? { nodes: [], truncated: false });
				const formatted = formatNodeListBounded(unwrapped, NODE_LIST_MAX_OUTPUT_BYTES);
				return { output: [{ type: "text", text: formatted.text }] };
			} catch (err) {
				if (err instanceof CloudAgentOpExpiredError) return failed(err.message);
				if (context.abortSignal?.aborted) throw err;
				const msg = err instanceof Error ? err.message : String(err);
				return failed(`node_unavailable: ${msg}`);
			}
		},
	});

	const waitCreateTool = defineTool({
		name: "wait_create",
		description:
			"Register a durable PikaDO Wait strictly for kind 'timer' or 'node_online' (60 min default TTL, 24 h max TTL; agent_done, #room mentions, and webhooks wake natively).",
		parameters: {
			type: "object",
			properties: {
				kind: { type: "string", enum: ["timer", "node_online"], description: "Strictly 'timer' or 'node_online'." },
				durationMs: { type: "number", description: "Wait duration in milliseconds (default 60 min, max 24 h)." },
				ttlMs: { type: "number", description: "Alias for durationMs (default 60 min, max 24 h)." },
				wakeAtMs: { type: "number", description: "Optional explicit deadline Unix ms for timer (<= now + 24 h)." },
				nodeId: { type: "string", description: "Required nodeId when kind === 'node_online'." },
				reason: { type: "string", description: "Optional short explanation for waking." },
			},
			required: ["kind"],
			additionalProperties: false,
		},
		replay: "safe",
		executionMode: "sequential",
		outputLimits: { maxBytes: MAX_TOOL_OUTPUT_BYTES, retain: "head" },
		async execute(args: JsonObject, api, context) {
			const kind = typeof args.kind === "string" ? args.kind : "";
			if (kind !== "timer" && kind !== "node_online") {
				return failed(
					`invalid_wait_kind: wait_create strictly supports kind "timer" or "node_online" (got "${kind}"). agent_done, #room mentions, and webhooks wake natively.`,
				);
			}

			const now = host.now();
			const nodeId = typeof args.nodeId === "string" && args.nodeId.trim() ? args.nodeId.trim() : undefined;
			if (kind === "node_online" && !nodeId) {
				return failed("invalid_wait_args: nodeId is required when kind === 'node_online'.");
			}

			let deadlineMs: number;
			if (kind === "timer" && typeof args.wakeAtMs === "number" && Number.isFinite(args.wakeAtMs)) {
				const delta = Math.trunc(args.wakeAtMs) - now;
				if (delta <= 0 || delta > WAIT_MAX_TTL_MS) {
					return failed(`invalid_wait_ttl: wakeAtMs must be between 1ms and ${WAIT_MAX_TTL_MS}ms (24 h) in the future.`);
				}
				deadlineMs = Math.trunc(args.wakeAtMs);
			} else {
				const rawTtl =
					typeof args.durationMs === "number"
						? args.durationMs
						: typeof args.ttlMs === "number"
							? args.ttlMs
							: WAIT_DEFAULT_TTL_MS;
				if (!Number.isFinite(rawTtl) || rawTtl <= 0 || rawTtl > WAIT_MAX_TTL_MS) {
					return failed(`invalid_wait_ttl: wait TTL must be > 0 and <= ${WAIT_MAX_TTL_MS}ms (24 h).`);
				}
				deadlineMs = now + Math.trunc(rawTtl);
			}

			const reason = typeof args.reason === "string" ? sanitizeWellFormed(args.reason).slice(0, 256) : undefined;
			const normalizedArgs: Record<string, unknown> = {
				kind,
				deadlineMs,
				...(nodeId ? { nodeId } : {}),
				...(reason ? { reason } : {}),
			};

			const gate = await enforceCloudToolGate({
				host,
				toolName: "wait_create",
				normalizedArgs,
				frozenPolicyTarget: {
					toolName: "wait_create",
					kind,
					...(nodeId ? { nodeId } : {}),
					argsHint: { waitKind: kind },
				},
				targetSummary: kind === "node_online" ? `Wait for node ${nodeId} online` : `Wait timer until ${deadlineMs}`,
				requireExternalLatch: kind === "node_online",
				park,
				api,
				context,
			});
			if (gate.kind === "park") return gate.value;
			if (gate.kind === "return") return gate.value;

			if (!host.getServiceBindingBudget().tryConsume("general")) {
				return park(host, api);
			}

			// Tenant-unique deterministic occurrenceId so two conversations (or two wait_create calls in one task
			// with different args) NEVER collide on `PikaDO.waits.occurrence_id UNIQUE`, while identical Pi tool retries
			// still deduplicate cleanly!
			const canonicalWaitArgs = {
				kind,
				nodeId: nodeId ?? null,
				durationMs: typeof args.durationMs === "number" && Number.isFinite(args.durationMs) ? Math.trunc(args.durationMs) : null,
				ttlMs: typeof args.ttlMs === "number" && Number.isFinite(args.ttlMs) ? Math.trunc(args.ttlMs) : null,
				wakeAtMs: typeof args.wakeAtMs === "number" && Number.isFinite(args.wakeAtMs) ? Math.trunc(args.wakeAtMs) : null,
				reason: reason ?? null,
			};
			const waitArgsHash = (await sha256Hex(canonicalJsonString(canonicalWaitArgs))).slice(0, 16);
			const occurrenceId = `wait:${host.conversationId}:${String(api.taskId)}:${waitArgsHash}`;

			const ownerKind = host.getOwnerKind?.() ?? "human";
			const resolvedCtx =
				ownerKind !== "human" && host.resolveActiveTurnContext ? await host.resolveActiveTurnContext() : null;
			const frozenTriggerKind = resolvedCtx?.triggerKind ?? host.getTriggerKind?.() ?? null;
			const frozenTargetDocId = resolvedCtx ? resolvedCtx.targetDocId : (host.getTargetDocId?.() ?? null);
			const frozenTargetRoom = resolvedCtx ? resolvedCtx.targetRoom : (host.getTargetRoom?.() ?? null);
			const frozenBotEpoch = resolvedCtx ? resolvedCtx.botEpoch : (host.getBotEpoch?.() ?? null);

			try {
				const res = await executeWaitRpc({
					env: host.env,
					uid: host.uid,
					conversationId: host.conversationId,
					nowMs: now,
					timeoutMs: WAIT_RPC_TIMEOUT_MS,
					payload: {
						action: "create",
						conversationId: host.conversationId,
						botId: host.getBotId?.() ?? null,
						botEpoch: frozenBotEpoch,
						triggerKind: frozenTriggerKind,
						targetDocId: frozenTargetDocId,
						targetRoom: frozenTargetRoom,
						occurrenceId,
						...normalizedArgs,
					},
					signal: context.abortSignal,
				});
				if (!res.ok) return formatRpcError("wait_create", res);
				// Synchronous `already_online` fast path and normal `active` registration both pass through cleanly!
				return okText(JSON.stringify(res.body ?? { status: "active" }));
			} catch (err) {
				if (context.abortSignal?.aborted) throw err;
				return failed(`wait_create failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	const waitCancelTool = defineTool({
		name: "wait_cancel",
		description: "Cancel a previously registered PikaDO Wait owned by this conversation.",
		parameters: {
			type: "object",
			properties: {
				waitId: { type: "string", description: "Wait identifier to cancel." },
			},
			required: ["waitId"],
			additionalProperties: false,
		},
		replay: "safe",
		executionMode: "sequential",
		outputLimits: { maxBytes: MAX_TOOL_OUTPUT_BYTES, retain: "head" },
		async execute(args: JsonObject, api, context) {
			const waitId = typeof args.waitId === "string" ? args.waitId.trim() : "";
			if (!waitId) {
				return failed("invalid_wait_args: waitId is required.");
			}
			const normalizedArgs = { waitId };
			const gate = await enforceCloudToolGate({
				host,
				toolName: "wait_cancel",
				normalizedArgs,
				frozenPolicyTarget: { toolName: "wait_cancel", waitId },
				targetSummary: `Cancel wait ${waitId}`,
				requireExternalLatch: false,
				park,
				api,
				context,
			});
			if (gate.kind === "park") return gate.value;
			if (gate.kind === "return") return gate.value;

			if (!host.getServiceBindingBudget().tryConsume("general")) {
				return park(host, api);
			}

			try {
				const res = await executeWaitRpc({
					env: host.env,
					uid: host.uid,
					conversationId: host.conversationId,
					nowMs: host.now(),
					timeoutMs: WAIT_RPC_TIMEOUT_MS,
					payload: {
						action: "cancel",
						conversationId: host.conversationId,
						botId: host.getBotId?.() ?? null,
						waitId,
					},
					signal: context.abortSignal,
				});
				if (!res.ok) return formatRpcError("wait_cancel", res);
				return okText(JSON.stringify(res.body ?? { ok: true, waitId, status: "cancelled" }));
			} catch (err) {
				if (context.abortSignal?.aborted) throw err;
				return failed(`wait_cancel failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	const worktreeCreateTool = defineTool({
		name: "worktree_create",
		description: "Create an isolated Git worktree on a connected Pika node (30 s RPC timeout).",
		parameters: {
			type: "object",
			properties: {
				nodeId: { type: "string", description: "Target node ID." },
				checkoutId: { type: "string", description: "Optional checkout ID on the target node." },
				repoKey: { type: "string", description: "Optional normalized repo key." },
				baseRef: { type: "string", description: "Optional Git base ref/SHA." },
				branch: { type: "string", description: "Optional new branch name." },
			},
			required: ["nodeId"],
			additionalProperties: false,
		},
		replay: "safe",
		executionMode: "sequential",
		outputLimits: { maxBytes: MAX_TOOL_OUTPUT_BYTES, retain: "head" },
		async execute(args: JsonObject, api, context) {
			const nodeId = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
			if (!nodeId) return failed("invalid_args: nodeId is required.");
			const normalizedArgs: Record<string, unknown> = {
				nodeId,
				...(typeof args.checkoutId === "string" && args.checkoutId.trim() ? { checkoutId: args.checkoutId.trim() } : {}),
				...(typeof args.repoKey === "string" && args.repoKey.trim() ? { repoKey: args.repoKey.trim() } : {}),
				...(typeof args.baseRef === "string" && args.baseRef.trim() ? { baseRef: args.baseRef.trim() } : {}),
				...(typeof args.branch === "string" && args.branch.trim() ? { branch: args.branch.trim() } : {}),
			};

			const gate = await enforceCloudToolGate({
				host,
				toolName: "worktree_create",
				normalizedArgs,
				frozenPolicyTarget: { toolName: "worktree_create", nodeId, repoKey: normalizedArgs.repoKey ?? null },
				targetSummary: `Create worktree on node ${nodeId}`,
				requireExternalLatch: true,
				park,
				api,
				context,
			});
			if (gate.kind === "park") return gate.value;
			if (gate.kind === "return") return gate.value;

			if (!host.getServiceBindingBudget().tryConsume("general")) {
				return park(host, api);
			}

			try {
				const { nowMs, payload } = await buildCloudAgentEnvelope({
					host,
					op: "worktree.create",
					api,
					context,
					params: normalizedArgs,
				});
				const res = await executeCloudAgentRpc({
					env: host.env,
					uid: host.uid,
					conversationId: host.conversationId,
					nowMs,
					timeoutMs: WORKTREE_CREATE_RPC_TIMEOUT_MS,
					payload,
					signal: context.abortSignal,
				});
				if (isCloudAgentRpcError(res)) return formatRpcError("worktree_create", res);
				return okText(JSON.stringify(unwrapCloudAgentResultBody(res.body)));
			} catch (err) {
				if (err instanceof CloudAgentOpExpiredError) return failed(err.message);
				if (context.abortSignal?.aborted) throw err;
				return failed(`worktree_create failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	const agentSpawnTool = defineTool({
		name: "agent_spawn",
		description:
			"Spawn a non-blocking local Agent on a Pika node freezing exact (provider, model, snapshotRev) (10 s RPC timeout).",
		parameters: {
			type: "object",
			properties: {
				nodeId: { type: "string", description: "Target node ID." },
				prompt: { type: "string", description: "Initial task prompt for the Agent." },
				checkoutId: { type: "string", description: "Optional checkout ID." },
				worktreePath: { type: "string", description: "Optional isolated worktree path." },
				allocationId: { type: "string", description: "Optional node_allocations ID." },
				provider: { type: "string", description: "Optional provider ID override (defaults to current Conversation)." },
				model: { type: "string", description: "Optional model ID override (defaults to current Conversation)." },
				snapshotRev: { type: "number", description: "Optional frozen provider catalog snapshotRev." },
				execFloor: {
					type: "string",
					enum: ["read-only", "propose-only", "full", "read_only", "propose_only"],
					description:
						"Optional execution floor requested for the spawned local Agent ('read-only' | 'propose-only' | 'full').",
				},
				maxTurns: { type: "number", description: "Optional max turns per dispatch." },
			},
			required: ["nodeId", "prompt"],
			additionalProperties: false,
		},
		replay: "safe",
		executionMode: "sequential",
		outputLimits: { maxBytes: MAX_TOOL_OUTPUT_BYTES, retain: "head" },
		async execute(args: JsonObject, api, context) {
			const nodeId = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
			const prompt = typeof args.prompt === "string" ? sanitizeWellFormed(args.prompt) : "";
			if (!nodeId || !prompt.trim()) {
				return failed("invalid_args: nodeId and non-empty prompt are required.");
			}
			const parsedFloor = parseExecFloorArg(args.execFloor);
			if (!parsedFloor.ok) return failed(parsedFloor.error);
			const execFloor = parsedFloor.canonical;
			const policyExecFloor = parsedFloor.rawValid;

			const modelDefaults = host.getModelConfig?.() ?? { provider: null, model: null, snapshotRev: undefined };
			const provider =
				typeof args.provider === "string" && args.provider.trim() ? args.provider.trim() : modelDefaults.provider ?? undefined;
			const model =
				typeof args.model === "string" && args.model.trim() ? args.model.trim() : modelDefaults.model ?? undefined;
			const snapshotRev =
				typeof args.snapshotRev === "number" && Number.isSafeInteger(args.snapshotRev) && args.snapshotRev >= 0
					? args.snapshotRev
					: modelDefaults.snapshotRev;

			const normalizedArgs: Record<string, unknown> = {
				nodeId,
				prompt,
				...(typeof args.checkoutId === "string" && args.checkoutId.trim() ? { checkoutId: args.checkoutId.trim() } : {}),
				...(typeof args.worktreePath === "string" && args.worktreePath.trim()
					? { worktreePath: args.worktreePath.trim() }
					: {}),
				...(typeof args.allocationId === "string" && args.allocationId.trim()
					? { allocationId: args.allocationId.trim() }
					: {}),
				...(provider ? { provider } : {}),
				...(model ? { model } : {}),
				...(snapshotRev !== undefined ? { snapshotRev } : {}),
				...(execFloor ? { execFloor } : {}),
				...(typeof args.maxTurns === "number" && Number.isSafeInteger(args.maxTurns) && args.maxTurns > 0
					? { maxTurns: args.maxTurns }
					: {}),
			};

			const gate = await enforceCloudToolGate({
				host,
				toolName: "agent_spawn",
				normalizedArgs,
				frozenPolicyTarget: {
					toolName: "agent_spawn",
					nodeId,
					allocationId: normalizedArgs.allocationId ?? null,
					provider: provider ?? null,
					model: model ?? null,
					snapshotRev: snapshotRev ?? null,
					argsHint: { execFloor: policyExecFloor ?? "read_only" },
				},
				targetSummary: `Spawn agent on node ${nodeId} (${provider ?? "default"}/${model ?? "default"})`,
				requireExternalLatch: true,
				park,
				api,
				context,
			});
			if (gate.kind === "park") return gate.value;
			if (gate.kind === "return") return gate.value;

			if (!host.getServiceBindingBudget().tryConsume("general")) {
				return park(host, api);
			}

			try {
				const { nowMs, payload } = await buildCloudAgentEnvelope({
					host,
					op: "agent.spawn",
					api,
					context,
					params: normalizedArgs,
				});
				const res = await executeCloudAgentRpc({
					env: host.env,
					uid: host.uid,
					conversationId: host.conversationId,
					nowMs,
					timeoutMs: AGENT_CONTROL_RPC_TIMEOUT_MS,
					payload,
					signal: context.abortSignal,
				});
				if (isCloudAgentRpcError(res)) return formatRpcError("agent_spawn", res);
				return okText(JSON.stringify(unwrapCloudAgentResultBody(res.body)));
			} catch (err) {
				if (err instanceof CloudAgentOpExpiredError) return failed(err.message);
				if (context.abortSignal?.aborted) throw err;
				return failed(`agent_spawn failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	const agentSendTool = defineTool({
		name: "agent_send",
		description:
			"Queue a non-blocking data-only follow-up prompt to a controlled local Agent (10 s RPC timeout).",
		parameters: {
			type: "object",
			properties: {
				nodeId: { type: "string", description: "Target node ID." },
				agentId: { type: "string", description: "Target Agent ID." },
				sessionId: { type: "string", description: "Optional Agent session ID." },
				controllerGeneration: { type: "number", description: "Expected controllerGeneration fence." },
				prompt: { type: "string", description: "Data-only follow-up prompt." },
				execFloor: {
					type: "string",
					enum: ["read-only", "propose-only", "full", "read_only", "propose_only"],
					description: "Optional execution floor hint for policy evaluation ('read-only' | 'propose-only' | 'full').",
				},
			},
			required: ["nodeId", "agentId", "controllerGeneration", "prompt"],
			additionalProperties: false,
		},
		replay: "safe",
		executionMode: "sequential",
		outputLimits: { maxBytes: MAX_TOOL_OUTPUT_BYTES, retain: "head" },
		async execute(args: JsonObject, api, context) {
			const nodeId = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
			const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
			const prompt = typeof args.prompt === "string" ? sanitizeWellFormed(args.prompt) : "";
			const controllerGeneration =
				typeof args.controllerGeneration === "number" && Number.isSafeInteger(args.controllerGeneration)
					? args.controllerGeneration
					: -1;
			if (!nodeId || !agentId || !prompt.trim() || controllerGeneration < 1) {
				return failed("invalid_args: nodeId, agentId, controllerGeneration >= 1, and non-empty prompt are required.");
			}
			const parsedFloor = parseExecFloorArg(args.execFloor);
			if (!parsedFloor.ok) return failed(parsedFloor.error);
			const execFloor = parsedFloor.canonical;
			const policyExecFloor = parsedFloor.rawValid;
			const normalizedArgs: Record<string, unknown> = {
				nodeId,
				agentId,
				...(typeof args.sessionId === "string" && args.sessionId.trim() ? { sessionId: args.sessionId.trim() } : {}),
				controllerGeneration,
				prompt,
				...(execFloor ? { execFloor } : {}),
				dataOnly: true,
			};

			const gate = await enforceCloudToolGate({
				host,
				toolName: "agent_send",
				normalizedArgs,
				frozenPolicyTarget: {
					toolName: "agent_send",
					nodeId,
					agentId,
					controllerGeneration,
					...(policyExecFloor ? { argsHint: { execFloor: policyExecFloor } } : {}),
				},
				targetSummary: `Send follow-up to agent ${agentId} on node ${nodeId}`,
				requireExternalLatch: true,
				park,
				api,
				context,
			});
			if (gate.kind === "park") return gate.value;
			if (gate.kind === "return") return gate.value;

			if (!host.getServiceBindingBudget().tryConsume("general")) {
				return park(host, api);
			}

			try {
				const { nowMs, payload } = await buildCloudAgentEnvelope({
					host,
					op: "agent.send",
					api,
					context,
					params: normalizedArgs,
				});
				const res = await executeCloudAgentRpc({
					env: host.env,
					uid: host.uid,
					conversationId: host.conversationId,
					nowMs,
					timeoutMs: AGENT_CONTROL_RPC_TIMEOUT_MS,
					payload,
					signal: context.abortSignal,
				});
				if (isCloudAgentRpcError(res)) return formatRpcError("agent_send", res);
				return okText(JSON.stringify(unwrapCloudAgentResultBody(res.body)));
			} catch (err) {
				if (err instanceof CloudAgentOpExpiredError) return failed(err.message);
				if (context.abortSignal?.aborted) throw err;
				return failed(`agent_send failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	const agentStatusTool = defineTool({
		name: "agent_status",
		description: "Read-only fast-path status check for a local Agent (5 s RPC timeout).",
		parameters: {
			type: "object",
			properties: {
				nodeId: { type: "string", description: "Target node ID." },
				agentId: { type: "string", description: "Target Agent ID." },
				sessionId: { type: "string", description: "Optional Agent session ID." },
				controllerGeneration: { type: "number", description: "Optional expected controllerGeneration fence." },
			},
			required: ["nodeId", "agentId"],
			additionalProperties: false,
		},
		replay: "safe",
		executionMode: "sequential",
		outputLimits: { maxBytes: MAX_TOOL_OUTPUT_BYTES, retain: "head" },
		async execute(args: JsonObject, api, context) {
			const nodeId = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
			const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
			if (!nodeId || !agentId) return failed("invalid_args: nodeId and agentId are required.");
			let controllerGeneration: number | undefined;
			if (args.controllerGeneration !== undefined && args.controllerGeneration !== null) {
				if (
					typeof args.controllerGeneration !== "number" ||
					!Number.isSafeInteger(args.controllerGeneration) ||
					args.controllerGeneration < 1
				) {
					return failed("invalid_args: controllerGeneration must be a positive integer.");
				}
				controllerGeneration = args.controllerGeneration;
			}
			const normalizedArgs: Record<string, unknown> = {
				nodeId,
				agentId,
				...(typeof args.sessionId === "string" && args.sessionId.trim() ? { sessionId: args.sessionId.trim() } : {}),
				...(controllerGeneration !== undefined ? { controllerGeneration } : {}),
			};

			const gate = await enforceCloudToolGate({
				host,
				toolName: "agent_status",
				normalizedArgs,
				frozenPolicyTarget: { toolName: "agent_status", nodeId, agentId },
				targetSummary: `Read status of agent ${agentId} on node ${nodeId}`,
				requireExternalLatch: true,
				park,
				api,
				context,
			});
			if (gate.kind === "park") return gate.value;
			if (gate.kind === "return") return gate.value;

			if (!host.getServiceBindingBudget().tryConsume("general")) {
				return park(host, api);
			}

			try {
				const { nowMs, payload } = await buildCloudAgentEnvelope({
					host,
					op: "agent.status",
					api,
					context,
					params: normalizedArgs,
				});
				const res = await executeCloudAgentRpc({
					env: host.env,
					uid: host.uid,
					conversationId: host.conversationId,
					nowMs,
					timeoutMs: AGENT_STATUS_RPC_TIMEOUT_MS,
					payload,
					signal: context.abortSignal,
				});
				if (isCloudAgentRpcError(res)) return formatRpcError("agent_status", res);
				return okText(JSON.stringify(unwrapCloudAgentResultBody(res.body)));
			} catch (err) {
				if (err instanceof CloudAgentOpExpiredError) return failed(err.message);
				if (context.abortSignal?.aborted) throw err;
				return failed(`agent_status failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	const agentStopTool = defineTool({
		name: "agent_stop",
		description:
			"Urgent Bot-preserving stop of an active local Agent turn and queued follow-ups (10 s RPC timeout).",
		parameters: {
			type: "object",
			properties: {
				nodeId: { type: "string", description: "Target node ID." },
				agentId: { type: "string", description: "Target Agent ID." },
				sessionId: { type: "string", description: "Optional Agent session ID." },
				controllerGeneration: { type: "number", description: "Expected controllerGeneration fence." },
				reason: { type: "string", description: "Optional stop reason." },
			},
			required: ["nodeId", "agentId", "controllerGeneration"],
			additionalProperties: false,
		},
		replay: "safe",
		executionMode: "sequential",
		outputLimits: { maxBytes: MAX_TOOL_OUTPUT_BYTES, retain: "head" },
		async execute(args: JsonObject, api, context) {
			const nodeId = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
			const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
			const controllerGeneration =
				typeof args.controllerGeneration === "number" && Number.isSafeInteger(args.controllerGeneration)
					? args.controllerGeneration
					: -1;
			if (!nodeId || !agentId || controllerGeneration < 1) {
				return failed("invalid_args: nodeId, agentId, and controllerGeneration >= 1 are required.");
			}
			const normalizedArgs: Record<string, unknown> = {
				nodeId,
				agentId,
				...(typeof args.sessionId === "string" && args.sessionId.trim() ? { sessionId: args.sessionId.trim() } : {}),
				controllerGeneration,
				...(typeof args.reason === "string" && args.reason.trim()
					? { reason: sanitizeWellFormed(args.reason.trim()).slice(0, 256) }
					: {}),
			};

			const gate = await enforceCloudToolGate({
				host,
				toolName: "agent_stop",
				normalizedArgs,
				frozenPolicyTarget: { toolName: "agent_stop", nodeId, agentId, controllerGeneration },
				targetSummary: `Stop agent ${agentId} on node ${nodeId}`,
				requireExternalLatch: true,
				park,
				api,
				context,
			});
			if (gate.kind === "park") return gate.value;
			if (gate.kind === "return") return gate.value;

			if (!host.getServiceBindingBudget().tryConsume("general")) {
				return park(host, api);
			}

			try {
				const { nowMs, payload } = await buildCloudAgentEnvelope({
					host,
					op: "agent.stop",
					api,
					context,
					params: normalizedArgs,
				});
				const res = await executeCloudAgentRpc({
					env: host.env,
					uid: host.uid,
					conversationId: host.conversationId,
					nowMs,
					timeoutMs: AGENT_CONTROL_RPC_TIMEOUT_MS,
					payload,
					signal: context.abortSignal,
				});
				if (isCloudAgentRpcError(res)) return formatRpcError("agent_stop", res);
				return okText(JSON.stringify(unwrapCloudAgentResultBody(res.body)));
			} catch (err) {
				if (err instanceof CloudAgentOpExpiredError) return failed(err.message);
				if (context.abortSignal?.aborted) throw err;
				return failed(`agent_stop failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	return [
		nodeListTool,
		waitCreateTool,
		waitCancelTool,
		worktreeCreateTool,
		agentSpawnTool,
		agentSendTool,
		agentStatusTool,
		agentStopTool,
	];
}

const APPROVED_CLOUD_AGENT_OP_MAP: Record<string, { op: CloudAgentDispatchOp; timeoutMs: number }> = {
	node_list: { op: "node.capabilities", timeoutMs: NODE_LIST_RPC_TIMEOUT_MS },
	worktree_create: { op: "worktree.create", timeoutMs: WORKTREE_CREATE_RPC_TIMEOUT_MS },
	agent_spawn: { op: "agent.spawn", timeoutMs: AGENT_CONTROL_RPC_TIMEOUT_MS },
	agent_send: { op: "agent.send", timeoutMs: AGENT_CONTROL_RPC_TIMEOUT_MS },
	agent_status: { op: "agent.status", timeoutMs: AGENT_STATUS_RPC_TIMEOUT_MS },
	agent_stop: { op: "agent.stop", timeoutMs: AGENT_CONTROL_RPC_TIMEOUT_MS },
};

export function isCloudAgentApprovalTool(toolName: string): boolean {
	return toolName in APPROVED_CLOUD_AGENT_OP_MAP;
}

/**
 * Executes an already-approved frozen Cloud-to-Node tool call against `PIKA_EDGE`, freezing
 * mutating operation `expiresAt` under `approval:${approvalId}` so cold-reload retries preserve
 * identical `expiresAt` / `opId` and fail closed with `CloudAgentOpExpiredError` once expired.
 */
export async function executeApprovedCloudAgentTool(opts: {
	env: Env;
	uid: string;
	conversationId: string;
	approvalId: string;
	intentKey: string;
	toolName: string;
	args: Record<string, unknown>;
	nowMs: number;
	botId?: string | null;
	botEpoch?: number | null;
	hops?: number;
	triggerKind?: TriggerKind | null;
	trustClass?: TrustClass | null;
	projectId?: string | null;
	targetDocId?: string | null;
	targetRoom?: string | null;
	resolveFrozenCloudOpExpiresAt?: (opKey: string, defaultExpiresAt: number, nowMs: number) => Promise<number>;
}): Promise<{ externalReceipt: boolean; result: unknown }> {
	const spec = APPROVED_CLOUD_AGENT_OP_MAP[opts.toolName];
	if (!spec) {
		throw new Error(`unknown_cloud_agent_tool:${opts.toolName}`);
	}
	const nowMs = Math.trunc(opts.nowMs);
	const opId = `op_${opts.intentKey.slice(0, 48)}`;
	const mutating = isMutatingCloudAgentOp(spec.op);
	const defaultExpiresAt =
		nowMs + (mutating ? CLOUD_AGENT_MUTATING_OP_EXPIRES_MS : CLOUD_AGENT_READ_OP_EXPIRES_MS);
	const opKey = `approval:${opts.approvalId}`;
	const expiresAt = mutating
		? opts.resolveFrozenCloudOpExpiresAt
			? await opts.resolveFrozenCloudOpExpiresAt(opKey, defaultExpiresAt, nowMs)
			: resolveFallbackDeadline(fallbackApprovedCloudOpDeadlines, opts.env, opKey, defaultExpiresAt)
		: defaultExpiresAt;

	if (mutating && nowMs >= expiresAt) {
		throw new CloudAgentOpExpiredError(opId, expiresAt, nowMs);
	}

	const hops =
		typeof opts.hops === "number" && Number.isSafeInteger(opts.hops) && opts.hops >= 0 ? opts.hops : 0;

	const res = await executeCloudAgentRpc({
		env: opts.env,
		uid: opts.uid,
		conversationId: opts.conversationId,
		nowMs,
		timeoutMs: spec.timeoutMs,
		payload: {
			op: spec.op,
			opId,
			approvalId: opts.approvalId,
			expiresAt,
			conversationId: opts.conversationId,
			botId: opts.botId ?? null,
			botEpoch: opts.botEpoch ?? null,
			hops,
			...(opts.triggerKind ? { triggerKind: opts.triggerKind } : {}),
			...(opts.trustClass ? { trustClass: opts.trustClass } : {}),
			...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
			...(opts.targetDocId !== undefined ? { targetDocId: opts.targetDocId } : {}),
			...(opts.targetRoom !== undefined ? { targetRoom: opts.targetRoom } : {}),
			params: opts.args,
		},
	});
	if (res.status >= 500 || res.status === 0) {
		return { externalReceipt: false, result: { status: res.status, error: res.errorCode ?? "rpc_error" } };
	}
	return { externalReceipt: true, result: res.body ?? { ok: res.ok, text: res.rawText } };
}
