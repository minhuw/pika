import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useApi } from "../../lib/api";
import { documentIds as documentIdsOf } from "../../lib/documentRefs";
import { useMediaQuery } from "../../lib/hooks";
import { plainLine } from "../../lib/relay";
import { useRoomReads } from "../../lib/roomReads";
import { readLocal, writeLocal } from "../../lib/storage";
import type { OnlineSession, RelayEvent, RelayRoom, RelaySender } from "../../lib/types";
import { READER_QUERY, senderName, threadSelectionKey } from "./helpers";
import { agentFace, botFace, type LiveAgents, type MemberFace, NO_LIVE_AGENTS } from "./memberFace";
import { useTopicEditor } from "./ThreadHeader";
import type { ChatMessage, ReplyDraft, ThreadSelection } from "./types";
import { useComposer } from "./useComposer";
import { useMessengerData } from "./useMessengerData";

/** The owner's choice for the members rail on a window that has room for it. Open until it is closed. */
const MEMBERS_RAIL_KEY = "pika.roomMembers";

export interface UseMessengerControllerParams {
	enabled?: boolean;
	sessions: readonly OnlineSession[];
	events: readonly RelayEvent[];
	now: number;
	selectedThread?: ThreadSelection | null;
	hasUrlSelection?: boolean;
	onSelectThread?: (thread: ThreadSelection | null) => void;
	/** The agents of the connected nodes, for their faces. */
	liveAgents?: LiveAgents;
	/** The address of the server whose documents a message can name (`serverAddress`). Absent: documents are off. */
	documentsServer?: string;
	/** The browser socket is open, so room updates arrive as frames and polling is slow. */
	live?: boolean;
	/** `relay/sessions` has answered once, so its presence can be laid over room members. */
	sessionsLoaded?: boolean;
}

function usePageVisible(): boolean {
	const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
	useEffect(() => {
		const update = () => setVisible(document.visibilityState !== "hidden");
		update();
		document.addEventListener("visibilitychange", update);
		return () => document.removeEventListener("visibilitychange", update);
	}, []);
	return visible;
}

/**
 * Shared stateful controller for Chatrooms & Relay messaging, powering both the standalone
 * `/chatrooms` `<Messenger>` view and the split Workbench sidebar + inset canvas shell.
 */
export function useMessengerController({
	enabled = true,
	sessions,
	events,
	now,
	selectedThread,
	hasUrlSelection = false,
	onSelectThread,
	liveAgents: live = NO_LIVE_AGENTS,
	documentsServer,
	live: liveSocket = false,
	sessionsLoaded = true,
}: UseMessengerControllerParams) {
	const api = useApi();
	const readerMode = useMediaQuery(READER_QUERY);

	const [search, setSearch] = useState("");
	const [internalThread, setInternalThread] = useState<ThreadSelection | null>(null);
	const [mobileView, setMobileView] = useState<"list" | "chat">(hasUrlSelection ? "chat" : "list");

	useEffect(() => {
		if (hasUrlSelection) setMobileView("chat");
	}, [hasUrlSelection, selectedThread]);

	const chosenThread = selectedThread !== undefined ? selectedThread : internalThread;
	/** When none is chosen the newest thread is open. A message elsewhere must not put another one under the hands of the owner. */
	const [writingIn, setWritingIn] = useState<ThreadSelection | null>(null);
	if (writingIn && (chosenThread || !enabled)) setWritingIn(null);
	const activeThread = chosenThread ?? writingIn;
	const selectThread = (next: ThreadSelection | null) => {
		setInternalThread(next);
		setWritingIn(null);
		if (next) setMobileView("chat");
		onSelectThread?.(next);
	};

	// Dialogs & room management
	const [newRoomPrefill, setNewRoomPrefill] = useState<string | null>(null);
	const [newDmOpen, setNewDmOpen] = useState(false);
	const [membersOpen, setMembersOpen] = useState(() => readLocal(MEMBERS_RAIL_KEY) !== "closed");
	/** Below the width of the rail, members open over the room, and only until something else is done. */
	const [membersSheetOpen, setMembersSheetOpen] = useState(false);
	const [addingAgent, setAddingAgent] = useState(false);
	const [confirmingDelete, setConfirmingDelete] = useState(false);

	// Reading, highlighting & scrolling
	const [readerId, setReaderId] = useState<string | null>(null);
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
	const [highlightedId, setHighlightedId] = useState<string | null>(null);
	const [scrolledUp, setScrolledUp] = useState(false);
	const [replyTo, setReplyTo] = useState<ReplyDraft | null>(null);
	const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const streamRef = useRef<HTMLDivElement>(null);
	const stickToBottom = useRef(true);

	useEffect(
		() => () => {
			if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
		},
		[],
	);

	const data = useMessengerData({
		enabled,
		sessions,
		events,
		activeThread,
		hasUrlSelection,
		search,
		onCloseDeleteDialog: () => setConfirmingDelete(false),
		onClearSelection: () => selectThread(null),
		live: liveSocket,
		sessionsLoaded,
	});

	const { resolvedSelection, resolvedKey, resolvedKeyRef, activeRoom, activeDm, messages, messagesById, roomBots } = data;

	// What the owner has read. A room counts as read while its end is on the screen.
	const reads = useRoomReads(api.url(""));
	const pageVisible = usePageVisible();
	const [roomShown, setRoomShownState] = useState(false);
	const [newAfterSeq, setNewAfterSeq] = useState<number | null>(null);
	/** Told by the canvas. A room that is not on the screen any more was left. */
	const setRoomShown = useCallback((shown: boolean) => {
		setRoomShownState(shown);
		if (!shown) setNewAfterSeq(null);
	}, []);

	// The thread's own UI state resets in the render that switches threads. As an effect it ran after the switch
	// committed, so a click in between (Edit topic on a room just created) was undone.
	const [stateKey, setStateKey] = useState(resolvedKey);
	if (stateKey !== resolvedKey) {
		setStateKey(resolvedKey);
		setMembersSheetOpen(false);
		setAddingAgent(false);
		setConfirmingDelete(false);
		setReaderId(null);
		setNewAfterSeq(null);
		setReplyTo(null);
		setExpanded(new Set());
		setHighlightedId(null);
		setScrolledUp(false);
	}

	const readerMessage = readerId ? messagesById.get(readerId) : undefined;
	const lastMessage = messages[messages.length - 1];
	const lastMessageKey = lastMessage ? `${lastMessage.id}:${lastMessage.seq ?? ""}:${lastMessage.at}` : "";
	const prevScrollThreadKeyRef = useRef(resolvedKey);

	useLayoutEffect(() => {
		if (prevScrollThreadKeyRef.current !== resolvedKey) {
			prevScrollThreadKeyRef.current = resolvedKey;
			stickToBottom.current = true;
		}
		const node = streamRef.current;
		if (node && stickToBottom.current) {
			node.scrollTop = node.scrollHeight;
			setScrolledUp(false);
		}
	}, [resolvedKey, messages.length, lastMessageKey]);

	const watching = enabled && roomShown && pageVisible && resolvedSelection?.kind === "room" ? resolvedKey : null;
	/** `caughtUp`: all that had arrived was on the screen. Before that, what is unread came while nobody looked. */
	const watch = useRef<{ thread: string | null; since: number; caughtUp: boolean }>({ thread: null, since: 0, caughtUp: false });
	const roomsLoaded = data.roomsQuery.isSuccess;
	const historyAt = data.roomDetailQuery.dataUpdatedAt;
	useLayoutEffect(() => {
		if (roomsLoaded) reads.begin(data.rooms);
	}, [reads, roomsLoaded, data.rooms]);
	useLayoutEffect(() => {
		if (watch.current.thread !== watching) watch.current = { thread: watching, since: Date.now(), caughtUp: false };
		// An answer from before the owner looked says nothing about what came since.
		if (!watching || !activeRoom || !roomsLoaded || historyAt < watch.current.since) return;
		const stored = reads.get(activeRoom) ?? 0;
		if (!watch.current.caughtUp && messages.some((message) => (message.seq ?? 0) > stored && message.from.kind !== "web")) {
			setNewAfterSeq((current) => current ?? stored);
		}
		watch.current.caughtUp = !scrolledUp;
		const last = messages[messages.length - 1]?.seq;
		if (!scrolledUp && last !== undefined) reads.mark(activeRoom, last);
	}, [watching, activeRoom, roomsLoaded, historyAt, messages, scrolledUp, reads]);
	const isUnread = (room: RelayRoom) => !(watching === `room:${room.name}` && !scrolledUp) && reads.isUnread(room);

	const topicEditor = useTopicEditor({ resolvedKey, resolvedKeyRef });

	const composer = useComposer({
		resolvedSelection,
		resolvedKey,
		resolvedKeyRef,
		activeRoom,
		activeDm,
		bots: data.bots,
		documentsServer,
		replyTo,
		onClearReply: () => setReplyTo(null),
		onRestoreReply: (restored) => setReplyTo((current) => current ?? restored),
		onWrite: () => {
			if (!chosenThread) setWritingIn((current) => (threadSelectionKey(current) === resolvedKey ? current : resolvedSelection));
		},
		onMessageSent: () => {
			stickToBottom.current = true;
		},
	});

	const onRead = (id: string) => {
		if (readerMode) onInspect(id);
		else {
			setExpanded((current) => {
				const next = new Set(current);
				if (!next.delete(id)) next.add(id);
				return next;
			});
		}
	};

	const onInspect = (id: string) => {
		setMembersSheetOpen(false);
		setReaderId((current) => (current === id ? null : id));
	};

	const onReply = (message: ChatMessage) => {
		setReplyTo({
			id: message.id,
			sender: senderName(message.from),
			preview: plainLine(message.text),
		});
		composer.focusInput();
	};

	const jumpToMessage = (id: string) => {
		const target = streamRef.current?.querySelector<HTMLElement>(`[data-imessage-bubble="${CSS.escape(id)}"]`);
		target?.scrollIntoView?.({ block: "center", behavior: "smooth" });
		setHighlightedId(id);
		if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
		highlightTimerRef.current = setTimeout(() => {
			setHighlightedId((current) => (current === id ? null : current));
		}, 1_800);
	};

	// The one right slot: details stand before the members, who come back when those close.
	const membersShown = Boolean(activeRoom && !readerMessage && (readerMode ? membersOpen : membersSheetOpen));
	const setMembers = (open: boolean) => {
		if (open) setReaderId(null);
		if (!readerMode) return setMembersSheetOpen(open);
		setMembersOpen(open);
		writeLocal(MEMBERS_RAIL_KEY, open ? "open" : "closed");
	};

	const faceOf = (sender: RelaySender): MemberFace | null => {
		if (sender.kind === "web") return null;
		if (sender.kind === "bot") {
			return botFace(roomBots.find((bot) => bot.botId === sender.botId) ?? sender);
		}
		const { sessionId } = sender;
		const member = activeRoom?.members.find((item) => item.sessionId === sessionId);
		const online = sessions.find((item) => item.id === sessionId);
		return agentFace({ sessionId, model: member?.model ?? online?.model, state: member?.state ?? online?.state }, live);
	};

	const documentIds = useMemo(
		() => (documentsServer === undefined ? [] : [...new Set(messages.flatMap((message) => documentIdsOf(message.text, documentsServer)))]),
		[messages, documentsServer],
	);

	return {
		sessions,
		now,
		readerMode,
		search,
		setSearch,
		mobileView,
		setMobileView,
		selectThread,
		newRoomPrefill,
		setNewRoomPrefill,
		newDmOpen,
		setNewDmOpen,
		live,
		faceOf,
		roomBots,
		documentIds,
		/** The rows under Agents, Bots and People: the last one is the owner. */
		memberCount: (activeRoom?.members.length ?? 0) + roomBots.length + 1,
		membersShown,
		setMembers,
		toggleMembers: () => setMembers(!membersShown),
		isUnread,
		newAfterSeq,
		setRoomShown,
		addingAgent,
		setAddingAgent,
		confirmingDelete,
		setConfirmingDelete,
		readerId,
		setReaderId,
		readerMessage,
		expanded,
		highlightedId,
		scrolledUp,
		setScrolledUp,
		replyTo,
		setReplyTo,
		streamRef,
		stickToBottom,
		data,
		topicEditor,
		composer,
		onRead,
		onInspect,
		onReply,
		jumpToMessage,
	};
}

export type MessengerController = ReturnType<typeof useMessengerController>;
