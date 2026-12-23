import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AgentHostContext, createAgentHostContext } from "../../host-context.ts";
import { checkDaemonAccess, loadRelaySettings } from "../config.ts";
import { cwdOf, foldSpaces, isTopLevelMode, omitUndefined } from "../util.ts";
import type { RelayConnection } from "./connection.ts";
import type { ActivePeer, PeerIdentity } from "./peers.ts";
import { cut, headerField, type HelloSession, type MessageFrame, preview, type RelayRoom, type SentFrame, type SessionState, since, type StatusFrame, timing } from "./protocol.ts";
import { type Running, type SideAnswer, Transcript } from "./side.ts";

export { cwdOf, errorText, isTopLevelMode as supportedMode } from "../util.ts";

export const SENT_KEPT = 200;
export const SENT_SHOWN = 50;
export const SEEN_KEPT = 2000;
export const NOTIFIED_KEPT = 1000;
export const ROLE_STATUS = "representative";
export const ROOMS_STATUS = "relay-rooms";
export const SWARM = "swarm";

/** Insertion-ordered Set with a bounded FIFO/recency cap to prevent unbounded memory growth. */
export class BoundedSet<T> extends Set<T> {
	private readonly maxSize: number;

	constructor(maxSize: number) {
		super();
		this.maxSize = Math.max(1, maxSize);
	}

	override add(value: T): this {
		if (this.has(value)) super.delete(value);
		super.add(value);
		while (this.size > this.maxSize) {
			const oldest = this.values().next();
			if (oldest.done) break;
			this.delete(oldest.value);
		}
		return this;
	}
}

export type SentStatus = "queued" | "delivered" | "expired" | "rejected" | "failed" | "unknown";
export interface SentRecord { id?: string; to: string; label: string; status: SentStatus; reason?: string; at: number; text: string }
export interface Unread { peer: string; label: string; soon: boolean; told: boolean }
export type RelayMessageDetails = Omit<MessageFrame, "type">;
export type RelayNoticeDetails = Omit<StatusFrame, "type" | "status"> & { status: "expired" };
export interface SendOptions { room?: string; mentions?: string[]; urgent?: boolean; replyTo?: string; hops: number; checkUnread?: boolean }
export type SendFn = (to: string, text: string, options: SendOptions, signal?: AbortSignal) => Promise<{ text: string; answer: SentFrame }>;

type Timer = ReturnType<typeof setTimeout>;

export interface RelayState {
	readonly self: object;
	readonly host: AgentHostContext;
	ctx?: ExtensionContext;
	sessionId?: string;
	started: boolean; decided: boolean; child: boolean; off: boolean; leaving: boolean; summarizing: boolean; missed: boolean; busy: boolean; toolsRegistered: boolean;
	fallback?: Timer; leaveTimer?: Timer; settleTimer?: Timer; unrepresentTimer?: Timer;
	connection?: RelayConnection;
	runHops: number; ttlSeconds: number; maxTextBytes: number;
	title?: string; device?: string; roleShown?: string; roomsShown?: string;
	project?: { cwd: string; name?: string; pending: Promise<void> };
	reported: Partial<Pick<HelloSession, "state" | "name" | "title" | "model">>;
	readonly seen: Set<string>;
	readonly notified: Set<string>;
	readonly heldNotices: StatusFrame[];
	readonly sent: SentRecord[];
	readonly exchanged: Map<string, number>;
	readonly unread: Map<string, Unread>;
	/** The handle of every session this one has heard of, itself included, by session id; empty for one without. */
	readonly handles: Map<string, string>;
	readonly transcript: Transcript;
	readonly running: Map<string, Running>;
	turnStartedAt?: number;
	sideOverride?: boolean;
	readonly sideAnswers: SideAnswer[];
	sideGeneration: number;
	rooms?: Map<string, RelayRoom>;
	roomsGeneration: number;
	peers?: Map<string, ActivePeer>;
}

export function createRelayState(host: AgentHostContext = createAgentHostContext()): RelayState {
	return {
		self: {}, host, started: false, decided: false, child: false, off: false, leaving: false, summarizing: false, missed: false,
		busy: false, toolsRegistered: false, runHops: 0, ttlSeconds: 300, maxTextBytes: 32 * 1024, reported: {},
		seen: new BoundedSet(SEEN_KEPT), notified: new BoundedSet(NOTIFIED_KEPT), heldNotices: [], sent: [], exchanged: new Map(), unread: new Map(), handles: new Map(), transcript: new Transcript(),
		running: new Map(), sideAnswers: [], sideGeneration: 0, roomsGeneration: 0,
	};
}

/** Relay never throws into pi. */
export const guard = (fn: () => void): void => { try { fn(); } catch { /* reported through /relay */ } };

export const roomKey = (name: string): string => name.trim().replace(/^#/, "").trim();
export const resolveRoom = (to: string, room?: string): string | undefined =>
	(room ? roomKey(room) : "") || (to.startsWith("#") ? roomKey(to) : "") || undefined;
export const selfPeer = (state: RelayState): PeerIdentity | undefined =>
	state.device && state.sessionId && state.ctx ? { sessionId: state.sessionId, device: state.device, cwd: cwdOf(state.ctx) } : undefined;
export const peerOf = (frame: MessageFrame): string | undefined =>
	frame.room ? `#${frame.room}` : frame.from.kind === "session" ? frame.from.sessionId : undefined;

/** Remembers a session's handle, which never changes once it has one. */
export function learnHandle(state: RelayState, sessionId: string, handle: string | undefined): void {
	const known = headerField(handle);
	if (known || !state.handles.has(sessionId)) state.handles.set(sessionId, known);
}

/** This session's own handle, once it was in a room. */
export const ownHandle = (state: RelayState): string | undefined => (state.sessionId && state.handles.get(state.sessionId)) || undefined;

/** The session id `to` stands for: itself when it is one, else that of the session with this handle; `to` as given when none is known. */
export function resolveSession(state: RelayState, to: string): string {
	if (state.handles.has(to)) return to;
	const handle = to.toLowerCase();
	return [...state.handles].find(([, known]) => known.toLowerCase() === handle)?.[0] ?? to;
}

export const talking = (state: RelayState, peer: string): boolean => {
	const at = state.exchanged.get(peer);
	return at !== undefined && Date.now() - at < timing.conversationMs;
};

export const waiting = (state: RelayState, peer: string): boolean =>
	[...state.unread.values()].some((entry) => entry.peer === peer && !entry.soon);

export const sideSettings = (state: RelayState): { on: boolean; afterMs: number } => {
	const settings = loadRelaySettings(state.host);
	return { on: state.sideOverride ?? settings.sideAnswers, afterMs: settings.sideAnswerSeconds * 1000 };
};

export const isMember = (state: RelayState, room: RelayRoom): boolean =>
	Array.isArray(room?.members) && room.members.some((member) => member.sessionId === state.sessionId);

export const represented = (state: RelayState): string[] =>
	[...(state.rooms?.values() ?? [])].filter((room) => room.representative === state.sessionId).map((room) => room.name);

export const reportsIn = (state: RelayState, name: string): boolean => {
	const representative = state.rooms?.get(roomKey(name))?.representative;
	return representative !== undefined && representative !== state.sessionId;
};

export function unreadText(ids: string[], label: string, soon: boolean): string {
	const one = ids.length === 1;
	const which = `${one ? "message" : "messages"} ${ids.map(headerField).join(", ")} from ${label}`;
	const it = one ? "it" : "them";
	return soon
		? `Not sent: ${which} arrived while you were writing yours, and you have not read ${it} yet. ${one ? "It follows" : "They follow"} this result: read ${it}, then send again if your message still adds something.`
		: `Not sent: ${which} ${one ? "waits" : "wait"} for you until your current turn ends. End your turn now to read ${it}, then reply if your message still adds something.`;
}

export function firstPrompt(ctx: ExtensionContext): string | undefined {
	for (const entry of ctx.sessionManager.getEntries()) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const { content } = entry.message;
		const text = typeof content === "string" ? content : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ");
		const clean = foldSpaces(text);
		if (clean) return cut(clean, 120);
	}
	return undefined;
}

/** Pre-connection offline reason; `starting` skips waiting for `decided` (used by child hook). */
export function blocked(state: RelayState, starting = false): string | undefined {
	if (process.env.PI_RELAY_DISABLED === "1") return "PI_RELAY_DISABLED=1 is set";
	if (!state.started || !state.ctx) return "the session has not started";
	if (state.child) return "this is a child session (a subagent or Herder step); relay connects only top-level sessions";
	if (!isTopLevelMode(state.ctx)) return `relay connects only in the TUI and RPC modes, and this session runs in ${state.ctx.mode} mode`;
	if (!state.decided && !starting) return "the session is still starting";
	if (state.off) return "relay is off for this session (/relay off); /relay on reconnects it";
	const cwd = cwdOf(state.ctx);
	const access = checkDaemonAccess(state.host, cwd);
	if (!access.ok) {
		if (access.kind === "excluded") return `${cwd} is excluded by pika's exclude list`;
		return "pika is not configured or is disabled";
	}
	if (!access.daemon.relay) return "relay IPC bridge is not available; relay runs through the hosted pika-node daemon";
	return undefined;
}

export function offlineReason(state: RelayState): string | undefined {
	const reason = blocked(state);
	if (reason) return reason;
	if (state.leaving) return "pi is replacing this session (/new, /resume, or a fork)";
	const connState = state.connection?.state;
	if (!connState || connState.kind === "closed") return "it is not connected";
	if (connState.kind === "connecting") return connState.reason ? `it is reconnecting after: ${connState.reason}` : "it is still connecting";
	if (connState.kind === "stopped") return `${connState.reason}; /relay on retries`;
	return undefined;
}

export function describe(pi: ExtensionAPI, state: RelayState): Partial<HelloSession> & { state: SessionState } {
	const name = pi.getSessionName();
	if (!name && !state.title && state.ctx) state.title = firstPrompt(state.ctx);
	const model = state.ctx?.model;
	return omitUndefined({
		state: state.busy ? ("busy" as const) : ("idle" as const),
		name: name ? cut(name, 200) : undefined,
		title: name || state.title ? cut(name || state.title, 200) : undefined,
		model: model ? cut(`${model.provider}/${model.id}`, 200) : undefined,
	});
}

export function statusLines(state: RelayState, id?: string): string {
	const records = [...state.sent].reverse().filter((r) => !id || r.id === id).slice(0, SENT_SHOWN);
	if (!records.length) return id ? `No message ${id} was sent from this session in this process.` : "This session has sent no relay messages in this process.";
	return records.map((r) => `${r.id ?? "(no id)"} to ${r.label}: ${r.status}${r.reason ? ` (${r.reason})` : ""}, sent ${since(r.at)} ago: "${preview(r.text)}"`).join("\n");
}
