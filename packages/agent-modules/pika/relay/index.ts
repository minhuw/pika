import { hostname } from "node:os";
import { basename } from "node:path";
import { type ExtensionAPI, VERSION } from "@earendil-works/pi-coding-agent";
import { credentialsRegistry } from "../credentials.ts";
import { foldSpaces, isConversation, raceTimeout, unrefTimer } from "../util.ts";
import { registerRelayCommand } from "./commands.ts";
import { type ConnectionState, RelayConnection } from "./connection.ts";
import { createMessaging } from "./messaging.ts";
import { sessionModes } from "./modes.ts";
import { type ActivePeer, applyPeerFrame, PEERS_TYPE, type PeerIdentity, peerUpdate, sameCwdPeersFromFrame } from "./peers.ts";
import { cut, type HelloSession, MESSAGE_TYPE, RECEIVED_TYPE, RELAY_VERSION, timing } from "./protocol.ts";
import { ROLE_TYPE, roleUpdate } from "./roles.ts";
import { createRoomManager } from "./rooms.ts";
import { join, leave, shared, syncHook } from "./shared.ts";
import { blocked, createRelayState, cwdOf, describe, guard, offlineReason, selfPeer, supportedMode } from "./state.ts";
import { createTools } from "./tools.ts";

export type { RelayMessageDetails, RelayNoticeDetails } from "./state.ts";

const tryNotice = <T>(fn: () => T | undefined): T | undefined => { try { return fn(); } catch { return undefined; } };
const hiddenNotice = <D>(customType: string, notice: { content: string; details: D } | undefined) =>
	notice ? { message: { customType, content: notice.content, display: false, details: notice.details } } : undefined;
const guarded = <T>(fn: (arg: T) => void) => (arg: T) => guard(() => fn(arg));

/** relay: send text messages between running pi sessions through the pika server. */
export default function relayExtension(pi: ExtensionAPI): void {
	const state = createRelayState();
	const rooms = createRoomManager(state);
	const messaging = createMessaging(pi, state, { refreshRooms: rooms.refreshRooms, evaluate });
	const tools = createTools(pi, state, { ...rooms, send: messaging.send });

	function prepare(): Promise<void> {
		const cwd = state.ctx ? cwdOf(state.ctx) : undefined;
		if (cwd === undefined) return Promise.resolve();
		if (state.project?.cwd !== cwd) {
			const entry: NonNullable<typeof state.project> = { cwd, pending: Promise.resolve() };
			const resolver = credentialsRegistry().repository;
			if (resolver) {
				entry.pending = Promise.resolve().then(() => resolver(cwd)).then((info) => {
					if (typeof info?.project === "string" && info.project.trim()) entry.name = info.project;
				}, () => undefined);
			}
			state.project = entry;
		}
		return raceTimeout(state.project.pending, timing.projectTimeoutMs, true);
	}

	function hello(): HelloSession {
		const context = state.ctx!;
		for (const entry of context.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== RECEIVED_TYPE) continue;
			const id = (entry.data as { id?: unknown } | undefined)?.id;
			if (typeof id === "string") state.seen.add(id);
		}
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

	function updatePeers(next: (self: PeerIdentity) => Map<string, ActivePeer>): void {
		const self = selfPeer(state);
		if (!self) return;
		state.peers = next(self);
		state.peerSource = "frames";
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
		const sharedState = shared();
		if (sharedState.unsupportedNotified || !state.ctx?.hasUI) return;
		sharedState.unsupportedNotified = true;
		state.ctx.ui.notify(`relay: ${reason}. Sessions stay offline from relay; pika uploads are not affected.`, "warning");
	}

	function disconnect(): void {
		state.connection?.close();
		state.connection = undefined;
		state.missed = false;
		clearTimeout(state.settleTimer);
		state.settleTimer = undefined;
	}

	function evaluate(restart = false): void {
		try {
			if (blocked(state) || state.leaving) { disconnect(); return; }
			const current = credentialsRegistry().current!;
			if (state.connection?.credentials.url === current.url && state.connection.credentials.token === current.token && !restart) return;
			disconnect();
			state.connection = new RelayConnection({ url: current.url, token: current.token }, {
				prepare, hello,
				onMessage: guarded(messaging.receive),
				onStatus: guarded(messaging.status),
				onRoom: guarded(rooms.roomChanged),
				onPeer: guarded((frame) => updatePeers((self) => applyPeerFrame(state.peers, frame, self))),
				onPeers: guarded((frame) => updatePeers((self) => sameCwdPeersFromFrame(frame.items, self))),
				onChange: guarded(onChange),
				onUnsupported: guarded(onUnsupported),
			});
			state.connection.start();
		} finally { syncHook(); }
	}

	const onCredentials = () => guard(() => evaluate());

	function clearSideState(): void {
		state.sideGeneration++;
		state.unread.clear();
		messaging.scheduler.clear();
		state.sideAnswers.length = 0;
	}

	function resetSessionState(): void {
		clearTimeout(state.unrepresentTimer);
		state.unrepresentTimer = undefined;
		state.rooms = undefined;
		state.roomsGeneration++;
		state.device = undefined;
		state.peers = undefined;
		state.peerSource = undefined;
		clearSideState();
		state.transcript.clear();
		state.running.clear();
		rooms.showRoomStatuses();
	}

	function decide(): void {
		if (!state.started || state.decided || !state.sessionId) return;
		state.decided = true;
		clearTimeout(state.fallback);
		if (shared().children.has(state.sessionId)) state.child = true;
		if (!state.child && state.ctx && supportedMode(state.ctx) && !isConversation()) tools.registerTools();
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
		sessionModes().listeners.add(rooms.onModes);
		join(state.self, state.sessionId, {
			markChild: () => guard(() => { state.child = true; tools.withdrawTools(); evaluate(); }),
			status: () => offlineReason(state) ?? "online",
			canConnect: () => blocked(state, true) === undefined,
		});
		credentialsRegistry().listeners.add(onCredentials);
		state.fallback = unrefTimer(setTimeout(() => guard(decide), timing.decideFallbackMs));
	}));

	pi.on("resources_discover", () => { guard(decide); return undefined; });
	pi.on("session_before_switch", () => { guard(depart); return undefined; });
	pi.on("session_before_fork", () => { guard(depart); return undefined; });
	pi.on("session_before_compact", () => { state.summarizing = true; return undefined; });
	pi.on("session_compact", () => { state.summarizing = false; });
	pi.on("session_compact_failed", () => { state.summarizing = false; });
	pi.on("session_before_tree", () => { state.summarizing = true; return undefined; });
	pi.on("session_tree", () => { state.summarizing = false; });

	pi.on("before_agent_start", (event, context) => {
		const result = hiddenNotice(ROLE_TYPE, state.sessionId ? tryNotice(() => roleUpdate(state.rooms, state.sessionId!, context.sessionManager.getBranch())) : undefined);
		if (event.messageType !== "user") return result;
		state.runHops = 0;
		guard(stay);
		const prompt = foldSpaces(event.prompt);
		if (!state.title && prompt) state.title = cut(prompt, 120);
		return result;
	});

	// Separate handler so both role and same-directory peer notices can attach on the same user turn.
	pi.on("before_agent_start", (event, context) => {
		if (event.messageType !== "user" || state.child || isConversation() || !state.device || !state.peers) return undefined;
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
		sessionModes().listeners.delete(rooms.onModes);
		resetSessionState();
		state.started = false;
		state.leaving = false;
		clearTimeout(state.fallback);
		clearTimeout(state.leaveTimer);
		state.leaveTimer = undefined;
		disconnect();
		credentialsRegistry().listeners.delete(onCredentials);
		leave(state.self);
		state.ctx = undefined;
	}));

	registerRelayCommand(pi, state, { rooms, scheduler: messaging.scheduler, send: messaging.send, stay, evaluate });
}
