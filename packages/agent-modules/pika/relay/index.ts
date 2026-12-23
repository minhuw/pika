import { hostname } from "node:os";
import { basename } from "node:path";
import { type ExtensionAPI, VERSION } from "@earendil-works/pi-coding-agent";
import { type AgentHostContext, createAgentHostContext } from "../../host-context.ts";
import { resolveRepository } from "../repository.ts";
import { foldSpaces, raceTimeout, unrefTimer } from "../util.ts";
import { registerRelayCommand } from "./commands.ts";
import { type ConnectionState, RelayConnection } from "./connection.ts";
import { createMessaging } from "./messaging.ts";
import { sessionModes } from "./modes.ts";
import { PEERS_TYPE, peerUpdate } from "./peers.ts";
import { cut, type HelloSession, MESSAGE_TYPE, RECEIVED_TYPE, RELAY_VERSION, timing } from "./protocol.ts";
import { ROLE_TYPE, roleUpdate } from "./roles.ts";
import { createRoomManager } from "./rooms.ts";
import { join, leave, shared, syncHook } from "./shared.ts";
import { blocked, createRelayState, cwdOf, describe, guard, offlineReason, ownHandle, SEEN_KEPT, supportedMode } from "./state.ts";
import { createTools } from "./tools.ts";

export type { RelayMessageDetails, RelayNoticeDetails } from "./state.ts";

/** What the rest of pika asks of relay. */
export interface Relay {
	/** Whether the session is in a chatroom, as the server last listed them; undefined until relay has a list. */
	inRoom(): boolean | undefined;
}

const tryNotice = <T>(fn: () => T | undefined): T | undefined => { try { return fn(); } catch { return undefined; } };
const hiddenNotice = <D>(customType: string, notice: { content: string; details: D } | undefined) =>
	notice ? { message: { customType, content: notice.content, display: false, details: notice.details } } : undefined;
const guarded = <T>(fn: (arg: T) => void) => (arg: T) => guard(() => fn(arg));

/** relay: send text messages between running pi sessions through the pika-node daemon's multiplexed `/api/node/ws`. */
export default function relayExtension(pi: ExtensionAPI, host: AgentHostContext = createAgentHostContext()): Relay {
	const state = createRelayState(host);
	const rooms = createRoomManager(state);
	const messaging = createMessaging(pi, state, { refreshRooms: rooms.refreshRooms, evaluate });
	const tools = createTools(pi, state, { ...rooms, send: messaging.send });
	let unsubModes: (() => void) | undefined;

	function prepare(): Promise<void> {
		const cwd = state.ctx ? cwdOf(state.ctx) : undefined;
		if (cwd === undefined) return Promise.resolve();
		if (state.project?.cwd !== cwd) {
			const entry: NonNullable<typeof state.project> = { cwd, pending: Promise.resolve() };
			entry.pending = resolveRepository(cwd).then((info) => {
				if (typeof info?.project === "string" && info.project.trim()) entry.name = info.project;
			}, () => undefined);
			state.project = entry;
		}
		return raceTimeout(state.project.pending, timing.projectTimeoutMs, true);
	}

	function hello(): HelloSession {
		const context = state.ctx!;
		const entries = context.sessionManager.getEntries();
		const recentIds: string[] = [];
		for (let i = entries.length - 1; i >= 0 && recentIds.length < SEEN_KEPT; i--) {
			const entry = entries[i]!;
			if (entry.type !== "custom" || entry.customType !== RECEIVED_TYPE) continue;
			const id = (entry.data as { id?: unknown } | undefined)?.id;
			if (typeof id === "string") recentIds.push(id);
		}
		for (let i = recentIds.length - 1; i >= 0; i--) state.seen.add(recentIds[i]!);
		const cwd = cwdOf(context);
		const info = describe(pi, state);
		state.reported = info;
		return {
			id: state.sessionId!, ...info, cwd: cut(cwd, 1024)!,
			project: cut((state.project?.cwd === cwd ? state.project.name : undefined) || basename(cwd) || cwd, 255)!,
			host: cut(hostname(), 255)!, piVersion: VERSION, relayVersion: RELAY_VERSION,
		};
	}

	function pushState(): void {
		if (!state.connection?.online) return;
		const now = describe(pi, state);
		const changes: Record<string, string> = {};
		for (const key of ["state", "name", "title", "model"] as const) {
			const value = now[key];
			if (value !== undefined && value !== state.reported[key]) changes[key] = value;
		}
		if (Object.keys(changes).length && state.connection.send({ type: "state", ...changes })) state.reported = { ...state.reported, ...changes };
	}

	function depart(): void {
		if (!state.started) return;
		state.leaving = true;
		state.sideGeneration++;
		messaging.scheduler.clear();
		clearTimeout(state.leaveTimer);
		state.leaveTimer = unrefTimer(setTimeout(() => guard(stay), timing.leaveTimeoutMs));
		evaluate();
	}

	function stay(): void {
		clearTimeout(state.leaveTimer);
		state.leaveTimer = undefined;
		if (!state.leaving) return;
		state.leaving = false;
		evaluate();
	}

	function onChange(connState: ConnectionState): void {
		if (connState.kind !== "online") return;
		if (typeof connState.welcome.device === "string" && connState.welcome.device) state.device = connState.welcome.device;
		const { limits } = connState.welcome;
		if (Number.isFinite(limits?.ttlSeconds) && limits.ttlSeconds > 0) state.ttlSeconds = limits.ttlSeconds;
		if (Number.isFinite(limits?.maxTextBytes) && limits.maxTextBytes > 0) state.maxTextBytes = limits.maxTextBytes;
		pushState();
		rooms.refreshRooms();
	}

	function onUnsupported(reason: string): void {
		const sharedState = shared(host);
		if (sharedState.unsupportedNotified || !state.ctx?.hasUI) return;
		sharedState.unsupportedNotified = true;
		state.ctx.ui.notify(`relay: ${reason}. Sessions stay offline from relay; pika uploads are not affected.`, "warning");
	}

	function disconnect(): void {
		state.connection?.close();
		state.connection = undefined;
		// The next connection gets every unacknowledged message pushed again, but no expiry: `settleTimer` stays for the held ones.
		state.missed = false;
	}

	function evaluate(restart = false): void {
		try {
			if (blocked(state) || state.leaving) { disconnect(); return; }
			const bridge = host.daemon?.relay;
			if (!bridge) { disconnect(); return; }
			if (state.connection && !restart) return;
			disconnect();
			state.connection = new RelayConnection(bridge, {
				prepare, hello,
				onMessage: guarded(messaging.receive),
				onStatus: guarded(messaging.status),
				onRoom: guarded(rooms.roomChanged),
				onChange: guarded(onChange),
				onUnsupported: guarded(onUnsupported),
			});
			state.connection.start();
		} finally { syncHook(host); }
	}

	function clearSideState(): void {
		state.sideGeneration++;
		state.unread.clear();
		messaging.scheduler.clear();
		state.sideAnswers.length = 0;
		state.transcript.clear();
	}

	function resetSessionState(): void {
		clearTimeout(state.unrepresentTimer);
		state.unrepresentTimer = undefined;
		clearTimeout(state.settleTimer);
		state.settleTimer = undefined;
		state.heldNotices.length = 0;
		state.rooms = undefined;
		state.roomsGeneration++;
		state.device = undefined;
		state.peers = undefined;
		state.seen.clear();
		state.notified.clear();
		clearSideState();
		state.running.clear();
		rooms.showRoomStatuses();
	}

	function decide(): void {
		if (!state.started || state.decided || !state.sessionId) return;
		state.decided = true;
		clearTimeout(state.fallback);
		if (shared(host).children.has(state.sessionId)) state.child = true;
		if (!state.child && state.ctx && supportedMode(state.ctx)) tools.registerTools();
		evaluate();
	}

	pi.on("session_start", (_event, context) => guard(() => {
		if (process.env.PI_RELAY_DISABLED === "1") return;
		state.ctx = context;
		state.sessionId = context.sessionManager.getSessionId();
		state.started = true;
		state.busy = !context.isIdle();
		state.exchanged.clear();
		resetSessionState();
		unsubModes?.();
		unsubModes = sessionModes(host).subscribe(rooms.onModes);
		join(host, state.self, state.sessionId, {
			markChild: () => guard(() => { state.child = true; tools.withdrawTools(); evaluate(); }),
			status: () => offlineReason(state) ?? "online",
			canConnect: () => blocked(state, true) === undefined,
		});
		state.fallback = unrefTimer(setTimeout(() => guard(decide), timing.decideFallbackMs));
	}));

	pi.on("resources_discover", () => { guard(decide); return undefined; });
	pi.on("session_before_switch", () => { guard(depart); return undefined; });
	pi.on("session_before_fork", () => { guard(depart); return undefined; });
	pi.on("session_before_compact", () => { state.summarizing = true; return undefined; });
	pi.on("session_compact", () => { state.summarizing = false; state.transcript.clear(); });
	pi.on("session_compact_failed", () => { state.summarizing = false; });
	pi.on("session_before_tree", () => { state.summarizing = true; return undefined; });
	pi.on("session_tree", () => { state.summarizing = false; });

	pi.on("before_agent_start", (event, context) => {
		const result = hiddenNotice(ROLE_TYPE, state.sessionId ? tryNotice(() => roleUpdate(state.rooms, state.sessionId!, context.sessionManager.getBranch(), ownHandle(state))) : undefined);
		if (event.messageType !== "user") return result;
		state.runHops = 0;
		guard(stay);
		const prompt = foldSpaces(event.prompt);
		if (!state.title && prompt) state.title = cut(prompt, 120);
		return result;
	});

	// Separate handler so both role and same-directory peer notices can attach on the same user turn.
	pi.on("before_agent_start", (event, context) => {
		if (event.messageType !== "user" || state.child || !state.device || !state.peers) return undefined;
		return hiddenNotice(PEERS_TYPE, tryNotice(() => peerUpdate(state.peers, { device: state.device!, cwd: cwdOf(context) }, context.sessionManager.getBranch())));
	});

	pi.on("agent_start", () => { state.busy = true; state.turnStartedAt = Date.now(); state.transcript.clear(); guard(pushState); });
	pi.on("agent_end", () => { state.busy = false; state.turnStartedAt = undefined; state.running.clear(); guard(pushState); });
	pi.on("context_with_system", (event) => { state.transcript.onRequest(event.messages); return undefined; });
	pi.on("message_end", (event) => { guard(() => state.transcript.onMessageEnd(event.message)); return undefined; });
	pi.on("tool_execution_start", (event) => { if (!event.parentToolCallId) state.running.set(event.toolCallId, { name: event.toolName, startedAt: Date.now() }); });
	pi.on("tool_execution_end", (event) => { state.running.delete(event.toolCallId); });
	pi.on("message_start", (event) => guard(() => {
		const message = event.message as { role?: string; customType?: string; details?: { id?: unknown } };
		if (message.role !== "custom" || message.customType !== MESSAGE_TYPE || typeof message.details?.id !== "string") return;
		messaging.scheduler.read(message.details.id);
		const entry = state.unread.get(message.details.id);
		if (!entry) return;
		state.unread.delete(message.details.id);
		state.exchanged.set(entry.peer, Date.now());
	}));
	pi.on("agent_settled", clearSideState);
	pi.on("session_info_changed", () => guard(pushState));
	pi.on("model_select", () => guard(pushState));

	pi.on("session_shutdown", () => guard(() => {
		unsubModes?.();
		unsubModes = undefined;
		resetSessionState();
		state.started = false;
		state.leaving = false;
		clearTimeout(state.fallback);
		clearTimeout(state.leaveTimer);
		state.leaveTimer = undefined;
		state.handles.clear();
		disconnect();
		leave(host, state.self);
		state.ctx = undefined;
	}));

	registerRelayCommand(pi, state, { rooms, scheduler: messaging.scheduler, send: messaging.send, stay, evaluate });
	return { inRoom: () => state.rooms && state.rooms.size > 0 };
}
