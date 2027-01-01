import type { RelayRejection, RelayRoom, RelaySender, RelayStatus, RelayTarget } from "../../lib/types";

export type ThreadSelection = { kind: "dm"; sessionId: string } | { kind: "room"; room: string };

export type PeerState = "idle" | "busy" | "offline";
export type ThreadFilter = "all" | "rooms" | "direct";

export interface DmThread {
	kind: "dm";
	key: string;
	sessionId: string;
	label: string;
	/** The session's own name or title, when `label` is its handle. */
	title?: string;
	named: boolean;
	device: string;
	project: string;
	model?: string;
	state: PeerState;
	recorded: boolean;
	/** When the last message to or from the session was sent; 0 without one. */
	lastAt: number;
	preview: string;
}

export interface RoomThread {
	kind: "room";
	key: string;
	room: RelayRoom;
	lastAt: number;
	preview: string;
}

export type ThreadItem = DmThread | RoomThread;

/** One message in a conversation: a direct relay event, or a post in a room's history. */
export interface ChatMessage {
	id: string;
	/** Room posts only: monotonic sequence number within the room. */
	seq?: number;
	at: string;
	from: RelaySender;
	/** Direct messages only: who it went to. */
	to?: RelayTarget;
	/** Room posts only: the session ids it named. */
	mentions?: string[];
	/** Room posts only: the members it woke. */
	notified?: RelayTarget[];
	status?: RelayStatus;
	reason?: RelayRejection;
	deliveredAt?: string;
	urgent: boolean;
	replyTo?: string;
	hops: number;
	text: string;
}

export interface MentionCandidate {
	kind?: "broadcast" | "agent" | "bot";
	token: string;
	label: string;
	/** The one quiet fact beside the name. */
	detail: string;
	representative: boolean;
	paused?: boolean;
	/** Words that find it and are not shown. */
	search?: string;
	sessionId?: string;
	botId?: string;
	/** A Bot's tile, from `botFaceSlots`. */
	slot?: number;
}

/** A Bot that posted in the loaded history, or was woken there. */
export interface RoomBot {
	botId: string;
	slug?: string;
	name: string;
	paused: boolean;
	/** Its tile, from `botFaceSlots`; a deleted Bot has none. */
	slot?: number;
}

/** Bots a message named and did not wake. */
export interface BotRoutingFeedback {
	notWoken: { name: string; why: string }[];
}

export interface ReplyDraft {
	id: string;
	sender: string;
	preview: string;
}

export interface SendFeedback {
	tone: "ok" | "queued" | "error";
	message: string;
}
