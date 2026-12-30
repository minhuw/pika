import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMediaQuery } from "../../lib/hooks";
import { plainLine } from "../../lib/relay";
import type { OnlineSession, RelayEvent } from "../../lib/types";
import { READER_QUERY, senderName, threadSelectionKey } from "./helpers";
import { useTopicEditor } from "./ThreadHeader";
import type { ChatMessage, ReplyDraft, ThreadSelection } from "./types";
import { useComposer } from "./useComposer";
import { useMessengerData } from "./useMessengerData";

export interface UseMessengerControllerParams {
	enabled?: boolean;
	sessions: readonly OnlineSession[];
	events: readonly RelayEvent[];
	now: number;
	selectedThread?: ThreadSelection | null;
	hasUrlSelection?: boolean;
	onSelectThread?: (thread: ThreadSelection | null) => void;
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
}: UseMessengerControllerParams) {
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
	const [roomView, setRoomView] = useState<"messages" | "board">("messages");
	const [managingMembers, setManagingMembers] = useState(false);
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

	useEffect(() => {
		if (!readerMode) setReaderId(null);
	}, [readerMode]);

	const data = useMessengerData({
		enabled,
		sessions,
		events,
		activeThread,
		hasUrlSelection,
		search,
		onCloseDeleteDialog: () => setConfirmingDelete(false),
		onClearSelection: () => selectThread(null),
	});

	const { resolvedSelection, resolvedKey, resolvedKeyRef, activeRoom, activeDm, messages, messagesById } = data;

	// The thread's own UI state resets in the render that switches threads. As an effect it ran after the switch
	// committed, so a click in between (Edit topic on a room just created) was undone.
	const [stateKey, setStateKey] = useState(resolvedKey);
	if (stateKey !== resolvedKey) {
		setStateKey(resolvedKey);
		setManagingMembers(false);
		setRoomView("messages");
		setConfirmingDelete(false);
		setReaderId(null);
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
	}, [resolvedKey, roomView, messages.length, lastMessageKey]);

	const topicEditor = useTopicEditor({ resolvedKey, resolvedKeyRef });

	const composer = useComposer({
		resolvedSelection,
		resolvedKey,
		resolvedKeyRef,
		activeRoom,
		activeDm,
		bots: data.bots,
		replyTo,
		onClearReply: () => setReplyTo(null),
		onReplySent: (sent) => setReplyTo((current) => (current === sent ? null : current)),
		onRestoreReply: (restored) => setReplyTo((current) => current ?? restored),
		onWrite: () => {
			if (!chosenThread) setWritingIn((current) => (threadSelectionKey(current) === resolvedKey ? current : resolvedSelection));
		},
		onMessageSent: () => {
			stickToBottom.current = true;
		},
	});

	const onRead = (id: string) => {
		if (readerMode) {
			setManagingMembers(false);
			setReaderId((current) => (current === id ? null : id));
		} else {
			setExpanded((current) => {
				const next = new Set(current);
				if (!next.delete(id)) next.add(id);
				return next;
			});
		}
	};

	const onInspect = (id: string) => {
		setManagingMembers(false);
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

	const inspectorOpen = Boolean((managingMembers && activeRoom) || readerMessage);
	const closeInspector = () => {
		setManagingMembers(false);
		setReaderId(null);
	};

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
		roomView,
		setRoomView,
		managingMembers,
		setManagingMembers,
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
		inspectorOpen,
		closeInspector,
	};
}

export type MessengerController = ReturnType<typeof useMessengerController>;
