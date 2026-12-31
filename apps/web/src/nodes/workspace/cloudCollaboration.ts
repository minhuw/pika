/**
 * RFC-015 Phase 4 — Human↔Bot collaboration: pure derived state over the live
 * authoritative Cloud & E2E wire contracts.
 *
 * - Actor derivation reads strictly from `AgentInfo.controller` (`actor`, `actorKind`,
 *   `botId`, `controllerGeneration`, `execFloor`, `scratchRestricted`) — NEVER from
 *   `sandbox` or `execFloor` presence.
 * - `< 0.11.0` upgrade detection reads strictly from tri-state Cloud node presence
 *   (`"supported" | "unsupported" | "unknown"`), never flagging `"unknown"` or offline
 *   nodes.
 * - Bot pause status reads strictly from authoritative `BotPauseDrainStatus` for the
 *   current `botEpoch`, never fabricating a pause phase from legacy `enabled === false`.
 */
import { apiErrorCode } from "../../lib/api";
import type {
	BotPauseDrainStatus,
	CloudAgentCapabilityState,
	NodeCloudControlStatusView,
	NodeSummary,
	OfflineBotNode,
} from "../../lib/types";
import type { NodeView } from "../client/types";
import {
	type AgentControllerInfo,
	type AgentExecFloor,
	type AgentInfo,
	type AgentRunState,
	type BotPermissionMode,
	CLOUD_AGENT_CAPABILITY,
	type NodeCloudControlMode,
} from "../contract";

export { CLOUD_AGENT_CAPABILITY };

/** Who currently controls an agent session, derived strictly from `AgentInfo.controller`. */
export type AgentActor =
	| {
			kind: "bot";
			botId?: string;
			label: string;
			generation: number;
			execFloor?: AgentExecFloor;
			scratchRestricted?: boolean;
	  }
	| {
			kind: "human";
			generation?: number;
	  };

/**
 * Cloud Bot catalog item (`GET /api/v1/bots` `BotView`) tolerating legacy `BotRecord.permissionMode`
 * in fixtures/tests.
 */
export interface BotCatalogEntry {
	id: string;
	name: string;
	slug: string;
	enabled: boolean;
	paused?: boolean;
	preset?: "reader" | "proposer" | "operator" | (string & {});
	permissionMode?: BotPermissionMode;
	botEpoch?: number;
	projectIds?: readonly string[];
}

const EXEC_FLOOR_LABELS: Readonly<Record<AgentExecFloor, string>> = {
	"read-only": "read-only",
	"propose-only": "propose-only",
	full: "full access",
};

/** Authoritative check for whether an agent is currently controlled by a Bot (matches `threadCanvasHooks`). */
export function isBotControlledAgent(agent?: Pick<AgentInfo, "controller">): boolean {
	return agent?.controller?.actorKind === "bot" || agent?.controller?.actor?.startsWith("actor:bot:") === true;
}

function botIdFromController(controller: AgentControllerInfo): string | undefined {
	if (controller.botId && controller.botId.trim().length > 0) return controller.botId.trim();
	if (controller.actor.startsWith("actor:bot:")) {
		const suffix = controller.actor.slice("actor:bot:".length).trim();
		if (suffix.length > 0) return suffix;
	}
	return undefined;
}

/** Builds a fast `botId -> display name` lookup from the Cloud Bot catalog. */
export function createBotNameLookup(bots?: readonly Pick<BotCatalogEntry, "id" | "name">[]): (botId: string) => string | undefined {
	if (!bots || bots.length === 0) return () => undefined;
	const map = new Map<string, string>();
	for (const bot of bots) {
		const trimmed = bot.name.trim();
		if (trimmed) map.set(bot.id, trimmed);
	}
	return (botId) => map.get(botId);
}

/**
 * Derives the active controller actor strictly from `AgentInfo.controller`
 * (completely separate from `sandbox` / `execFloor`).
 */
export function deriveAgentActor(
	agent: Pick<AgentInfo, "controller"> | undefined,
	botNameOf?: (botId: string) => string | undefined,
): AgentActor {
	const controller = agent?.controller;
	if (!controller) return { kind: "human" };
	if (isBotControlledAgent(agent)) {
		const botId = botIdFromController(controller);
		const catalogName = botId ? botNameOf?.(botId)?.trim() : undefined;
		const label = catalogName || botId || "Bot";
		return {
			kind: "bot",
			...(botId ? { botId } : {}),
			label,
			generation: controller.controllerGeneration,
			...(controller.execFloor ? { execFloor: controller.execFloor } : {}),
			...(controller.scratchRestricted !== undefined ? { scratchRestricted: controller.scratchRestricted } : {}),
		};
	}
	return { kind: "human", generation: controller.controllerGeneration };
}

/** Concise accessible / tooltip description including controller generation and exec floor when present. */
export function formatActorDescription(actor: AgentActor): string {
	if (actor.kind === "human") {
		return actor.generation !== undefined ? `Controlled by you (gen ${actor.generation})` : "Controlled by you";
	}
	const details: string[] = [`gen ${actor.generation}`];
	if (actor.execFloor) details.push(EXEC_FLOOR_LABELS[actor.execFloor]);
	if (actor.scratchRestricted) details.push("scratch restricted");
	return `Controlled by ${actor.label} (${details.join(", ")})`;
}

// ---------------------------------------------------------------------------
// Tri-state Cloud `cloud_agent_v1` capability resolution (`RFC-015` §4.1)
// ---------------------------------------------------------------------------

export interface CloudCapabilityBundle {
	view?: Pick<NodeView, "link" | "cloudPresence"> | undefined;
	summary?: Pick<NodeSummary, "cloudAgentCapability" | "cloudAgentV1" | "capabilities"> | undefined;
	status?: Pick<NodeCloudControlStatusView, "cloudAgentCapability" | "cloudAgentV1" | "capabilities"> | undefined;
}

export type CloudCapabilitySource =
	| Pick<NodeView, "link" | "cloudPresence">
	| Pick<NodeSummary, "cloudAgentCapability" | "cloudAgentV1" | "capabilities">
	| Pick<NodeCloudControlStatusView, "cloudAgentCapability" | "cloudAgentV1" | "capabilities">
	| CloudCapabilityBundle
	| undefined;

function isCapabilityState(value: unknown): value is CloudAgentCapabilityState {
	return value === "supported" || value === "unsupported" || value === "unknown";
}

function isCapabilityBundle(source: CloudCapabilitySource): source is CloudCapabilityBundle {
	return Boolean(source && typeof source === "object" && ("view" in source || "summary" in source || "status" in source));
}

function unpackCapabilitySource(source: CloudCapabilitySource): CloudCapabilityBundle {
	if (!source) return {};
	if (isCapabilityBundle(source)) return source;
	if ("link" in source || "cloudPresence" in source) {
		return { view: source as Pick<NodeView, "link" | "cloudPresence"> };
	}
	if ("cloudAgentCapability" in source || "cloudAgentV1" in source || "capabilities" in source) {
		return { summary: source as Pick<NodeSummary, "cloudAgentCapability" | "cloudAgentV1" | "capabilities"> };
	}
	return {};
}

function stateFromFields(
	fields: Pick<NodeSummary, "cloudAgentCapability" | "cloudAgentV1" | "capabilities"> | undefined,
): CloudAgentCapabilityState | undefined {
	if (!fields) return undefined;
	if (isCapabilityState(fields.cloudAgentCapability)) return fields.cloudAgentCapability;
	if (fields.cloudAgentV1 === true || fields.capabilities?.includes(CLOUD_AGENT_CAPABILITY)) return "supported";
	return undefined;
}

/**
 * Resolves authoritative tri-state Cloud `cloud_agent_v1` presence:
 * - `"supported"`: online node advertised `cloud_agent_v1` to Cloud.
 * - `"unsupported"`: online `< 0.11.0` node connected to Cloud without `cloud_agent_v1`.
 * - `"unknown"`: offline node, legacy server omitting presence, or no presence data yet.
 */
export function resolveCloudAgentCapability(source: CloudCapabilitySource): CloudAgentCapabilityState {
	const { view, status, summary } = unpackCapabilitySource(source);
	if (view?.cloudPresence) {
		return view.cloudPresence.cloudAgentCapability;
	}
	const fromStatus = stateFromFields(status);
	if (fromStatus !== undefined) return fromStatus;
	const fromSummary = stateFromFields(summary);
	if (fromSummary !== undefined) return fromSummary;
	return "unknown";
}

/**
 * True ONLY when authoritative Cloud presence reports `"unsupported"`.
 * Offline nodes, `"unknown"` presence, and legacy servers omitting `cloudAgentCapability`
 * NEVER show a false upgrade warning.
 */
export function needsCloudUpgrade(source: CloudCapabilitySource): boolean {
	return resolveCloudAgentCapability(source) === "unsupported";
}

/**
 * True when Cloud presence reports `"supported"`, OR when Cloud presence is `"unknown"` and
 * an active E2E `welcome` explicitly advertises `cloud_agent_v1`.
 */
export function hasCloudCapability(source: CloudCapabilitySource): boolean {
	const state = resolveCloudAgentCapability(source);
	if (state === "supported") return true;
	if (state === "unsupported") return false;
	const { view } = unpackCapabilitySource(source);
	return view?.link.kind === "ready" && view.link.welcome.capabilities.includes(CLOUD_AGENT_CAPABILITY);
}

// ---------------------------------------------------------------------------
// Authoritative Bot pause drain derivation (`BotPauseFence.tla` / RFC-015 §4.2)
// ---------------------------------------------------------------------------

export type BotPauseView =
	| { phase: "none" }
	| {
			phase: "pause_committed";
			pendingCloudCount: number;
			pendingConnectedNodeNames: string[];
			offlineNodes: readonly OfflineBotNode[];
	  }
	| {
			phase: "cascade_drained";
			offlineNodes: readonly OfflineBotNode[];
	  };

export interface DeriveBotPauseOptions {
	/** When provided, stale drain snapshots from an earlier/different `botEpoch` are ignored. */
	currentBotEpoch?: number;
	nodeNameOf?: (nodeId: string) => string | undefined;
}

/**
 * Derives UI pause status strictly from authoritative `BotPauseDrainStatus` for the current
 * `botEpoch`. Never fabricates `pause_committed` when `pauseStatus` is absent or stale.
 */
export function deriveBotPauseView(pauseStatus: BotPauseDrainStatus | null | undefined, options: DeriveBotPauseOptions = {}): BotPauseView {
	if (!pauseStatus || !pauseStatus.paused || pauseStatus.status === "running") {
		return { phase: "none" };
	}
	if (options.currentBotEpoch !== undefined && pauseStatus.botEpoch !== options.currentBotEpoch) {
		return { phase: "none" };
	}
	if (pauseStatus.status === "cascade_drained" || pauseStatus.cascadeDrained) {
		return {
			phase: "cascade_drained",
			offlineNodes: pauseStatus.offlineNodes,
		};
	}
	const pendingConnectedNodeNames = pauseStatus.pendingConnectedNodes.map((nodeId) => options.nodeNameOf?.(nodeId)?.trim() || nodeId);
	return {
		phase: "pause_committed",
		pendingCloudCount: pauseStatus.pendingCloudAborts.length,
		pendingConnectedNodeNames,
		offlineNodes: pauseStatus.offlineNodes,
	};
}

// ---------------------------------------------------------------------------
// Collaboration action descriptors (Assign / Take over / Owner Hint)
// ---------------------------------------------------------------------------

export interface CollaborationActionContext {
	actor: AgentActor;
	runState: AgentRunState;
	/** Live roster run state when the thread cache may hold a stale detached status. */
	rosterRunState?: AgentRunState;
	connected: boolean;
	/** Owner = workspace admin role (daemon & PikaDO enforce; UI mirrors for affordance). */
	isOwner: boolean;
	/** Node supports `cloud_agent_v1` (see {@link hasCloudCapability}). */
	cloudCapable: boolean;
}

export interface CollaborationAction {
	enabled: boolean;
	/** Why the action is unavailable, when `enabled` is false. */
	reason?: string;
	/** Advisory warning shown before confirming (e.g. propose-only scratch restriction). */
	warning?: string;
}

/** Run states with an active (or live suspended waiting_input) turn. Mirrors the daemon refusing `agent.assign` while busy. */
export function isActiveTurnStatus(runState: AgentRunState | undefined): boolean {
	return runState === "running" || runState === "waiting_approval" || runState === "waiting_input" || runState === "queued";
}

/** True when the thread status OR the live roster status reports an active turn. */
export function isTurnActive(runState: AgentRunState, rosterRunState?: AgentRunState): boolean {
	return isActiveTurnStatus(runState) || isActiveTurnStatus(rosterRunState);
}

/**
 * Resolves the run state for a transcript/owner action: an active thread or roster status always wins
 * over a stale detached `idle` from the reconnect thread cache.
 */
export function resolveTurnRunState(
	threadRunState: AgentRunState | undefined,
	rosterRunState: AgentRunState | undefined,
	fallback: AgentRunState = "idle",
): AgentRunState {
	if (isActiveTurnStatus(threadRunState)) return threadRunState!;
	if (isActiveTurnStatus(rosterRunState)) return rosterRunState!;
	return threadRunState ?? rosterRunState ?? fallback;
}

/** True when a Cloud Bot catalog entry is paused or disabled and must not be assigned. */
export function isBotPausedForAssign(bot: Pick<BotCatalogEntry, "enabled" | "paused">): boolean {
	return bot.paused === true || bot.enabled === false;
}

/**
 * Assign this Human-controlled agent to a Cloud Bot (`POST /api/v1/nodes/:id/agents/:agentId/assign`).
 */
export function assignAction(ctx: CollaborationActionContext): CollaborationAction {
	if (ctx.actor.kind !== "human") return { enabled: false, reason: "This agent is already controlled by a Bot." };
	if (!ctx.isOwner) return { enabled: false, reason: "Only the workspace owner can assign an agent to a Bot." };
	if (!ctx.connected) return { enabled: false, reason: "Connect to this node to assign." };
	if (!ctx.cloudCapable) return { enabled: false, reason: "Cloud Bot control needs pika-node 0.11.0 on this node." };
	if (isTurnActive(ctx.runState, ctx.rosterRunState)) return { enabled: false, reason: "Stop the active turn before assigning." };
	return { enabled: true };
}

/** Take over a Bot-controlled agent (`agent.take_over` over E2E). */
export function takeOverAction(ctx: CollaborationActionContext): CollaborationAction {
	if (ctx.actor.kind !== "bot") return { enabled: false, reason: "Only a Bot-controlled agent can be taken over." };
	if (!ctx.isOwner) return { enabled: false, reason: "Only the workspace owner can take over an agent." };
	if (!ctx.connected) return { enabled: false, reason: "Connect to this node to take over." };
	if (isTurnActive(ctx.runState, ctx.rosterRunState)) return { enabled: false, reason: "Stop the active turn before changing assignment." };
	return { enabled: true };
}

/** Typing-hint cue (Owner Hint): meaningful while a Bot controls the agent. */
export function ownerHintAction(ctx: CollaborationActionContext): CollaborationAction {
	if (ctx.actor.kind !== "bot") return { enabled: false, reason: "Owner Hint is available while a Bot controls this agent." };
	if (!ctx.connected) return { enabled: false, reason: "Connect to this node to send an Owner Hint." };
	return { enabled: true };
}

/** Default warning shown before confirming an assign restricted to propose-only / scratch. */
export const PROPOSE_ONLY_ASSIGN_WARNING = "Propose-only mode: writes stay in isolated worktrees and scratch on this node.";

export interface AssignBotWarningOptions {
	nodeCloudControlMode?: NodeCloudControlMode;
	scratchRestricted?: boolean;
}

/** Advisory warning shown before confirming an assign when Bot preset, node ceiling, or scratch rules restrict writes. */
export function assignBotWarning(
	bot: Pick<BotCatalogEntry, "preset" | "permissionMode">,
	options: AssignBotWarningOptions = {},
): string | undefined {
	if (options.nodeCloudControlMode === "propose-only") {
		return "Node Cloud control is propose-only: writes stay in isolated worktrees and scratch on this node.";
	}
	if (bot.preset === "proposer" || bot.permissionMode === "propose-only") {
		return PROPOSE_ONLY_ASSIGN_WARNING;
	}
	if (bot.preset === "reader" || bot.permissionMode === "read-only") {
		return "Read-only Bot (propose-only / scratch restricted): direct checkout writes are blocked on this node.";
	}
	if (options.scratchRestricted) {
		return "Scratch-restricted session: writes stay in isolated worktrees and scratch on this node.";
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Error mapping for collaboration actions (Cloud HTTP & E2E daemon codes)
// ---------------------------------------------------------------------------

export interface CollaborationErrorInfo {
	message: string;
	/** The failure may resolve shortly (e.g. upgrade activation or temporary disconnect). */
	retryable: boolean;
}

/**
 * Maps Cloud HTTP `ApiError` and E2E `NodeRequestError` error codes into crisp,
 * actionable owner copy. Unknown codes preserve the underlying message so failures
 * stay visible rather than being swallowed.
 */
export function mapCollaborationError(code: string, message?: string): CollaborationErrorInfo {
	switch (code) {
		case "upgrade_activation_pending":
			return { message: "Node upgrade is still activating — try again shortly.", retryable: true };
		case "busy":
		case "busy_queued":
			return { message: "Stop the active turn before assigning.", retryable: false };
		case "bot_paused":
		case "bot_disabled":
			return { message: "This Bot is paused. Resume it in Bots before assigning.", retryable: false };
		case "project_not_granted":
			return { message: "This Bot does not have access to this project. Grant project access in Bots first.", retryable: false };
		case "node_upgrade_required":
			return { message: "This node needs pika-node 0.11.0 with cloud_agent_v1 before assigning Cloud Bots.", retryable: false };
		case "cloud_control_disabled":
			return {
				message: "Cloud Bot control is turned off on this node. Enable Propose only or Full in Settings › Nodes.",
				retryable: false,
			};
		case "stale_controller":
			return { message: "Controller changed while assigning — refresh and try again.", retryable: true };
		case "controller_active_takeover_required":
			return { message: "This agent is controlled by a Bot. Take over before changing its settings.", retryable: false };
		case "node_unavailable":
			return { message: "This node is currently offline. Reconnect the node and try again.", retryable: true };
		case "model_unavailable":
			return {
				message: "No configured model is available for this Bot on this node. Check model settings and try again.",
				retryable: false,
			};
		case "unsupported":
			return {
				message: message
					? `This node does not support it yet. ${message}`
					: "This node does not support it yet — upgrade pika-node to 0.11.0.",
				retryable: false,
			};
		case "forbidden":
			return { message: "Only the workspace owner can do that.", retryable: false };
		default:
			return { message: message ?? code, retryable: false };
	}
}

/** Extracts a machine error code from an `ApiError`, `NodeRequestError`, or plain error object. */
export function collaborationErrorCode(cause: unknown): string | undefined {
	const fromApi = apiErrorCode(cause);
	if (fromApi) return fromApi;
	if (cause !== null && typeof cause === "object" && "code" in cause) {
		const code = (cause as { code?: unknown }).code;
		if (typeof code === "string" && code.length > 0) return code;
	}
	return undefined;
}
