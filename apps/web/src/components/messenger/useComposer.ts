import { useQueryClient } from "@tanstack/react-query";
import {
	type ClipboardEvent as ReactClipboardEvent,
	type KeyboardEvent as ReactKeyboardEvent,
	type RefObject,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { type CloudBotRecord, useApi } from "../../lib/api";
import { isComposing } from "../../lib/composition";
import { documentIds, standaloneDocument } from "../../lib/documentRefs";
import { MAX_TEXT_BYTES, RELAY_EVENTS_KEY, RELAY_ROOMS_KEY, relayRoomKey, utf8Length } from "../../lib/relay";
import { sendRelayIdempotent } from "../../lib/relaySend";
import type { RelayRoom } from "../../lib/types";
import { buildMentionCandidates, detectActiveMention, formatError, names, suppressedBotReasonLabel } from "./helpers";
import type { BotRoutingFeedback, DmThread, MentionCandidate, ReplyDraft, SendFeedback, ThreadSelection } from "./types";
import { draftMessage, refusedLine, toggleMention, useThreadDraft } from "./useThreadDraft";
import { forecastWake, type WakeForecast } from "./wakeForecast";

const NO_DOCUMENTS: readonly string[] = [];

export interface ComposerController {
	inputRef: RefObject<HTMLTextAreaElement | null>;
	/** For the field: what an input method needs, and the draft. */
	fieldProps: Partial<ReturnType<typeof useThreadDraft>["fieldProps"]>;
	text: string;
	urgent: boolean;
	selectedMentions: ReadonlySet<string>;
	sending: boolean;
	sendFeedback: SendFeedback | null;
	botRoutingFeedback?: BotRoutingFeedback | null;
	activeMentionMatch: { query: string; atIndex: number } | null;
	mentionCandidates: MentionCandidate[];
	activeMentionIndex: number;
	bytes: number;
	tooLong: boolean;
	canSend: boolean;
	onTextChange: (value: string, cursor: number) => void;
	onCursorChange: (cursor: number) => void;
	onToggleUrgent: () => void;
	onToggleMention: (token: string) => void;
	onInsertMention: (candidate: MentionCandidate) => void;
	appendMentionToken?: (token: string) => void;
	dismissBotRoutingFeedback?: () => void;
	onKeyDown: (e: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
	onSend: () => Promise<void>;
	focusInput: () => void;
	/** Rooms only: who the draft will reach. `null` while it is empty. */
	forecast?: WakeForecast | null;
	/** Ids of the attached documents. They join the text on Send. */
	documents?: readonly string[];
	/** Absent when documents are off. */
	attachDocument?: (id: string) => void;
	detachDocument?: (id: string) => void;
	onPaste?: (e: ReactClipboardEvent<HTMLTextAreaElement>) => void;
	/** The agents that will get a draft with documents, attached or in its text. */
	documentReaders?: readonly string[];
}

export function useComposer({
	resolvedSelection,
	resolvedKey,
	resolvedKeyRef,
	activeRoom,
	activeDm,
	bots = [],
	documentsServer,
	replyTo,
	onClearReply,
	onRestoreReply,
	onWrite,
	onMessageSent,
}: {
	resolvedSelection: ThreadSelection | null;
	resolvedKey: string;
	resolvedKeyRef: RefObject<string>;
	activeRoom?: RelayRoom;
	activeDm?: DmThread;
	bots?: readonly CloudBotRecord[];
	/** The address of the server whose documents can be attached; absent when documents are off. */
	documentsServer?: string;
	replyTo: ReplyDraft | null;
	onClearReply: () => void;
	/** The reply target of the draft that is shown now. */
	onRestoreReply?: (reply: ReplyDraft | null) => void;
	onWrite: () => void;
	onMessageSent: () => void;
}): ComposerController {
	const api = useApi();
	const queryClient = useQueryClient();
	const inputRef = useRef<HTMLTextAreaElement>(null);

	const { text, meta, changeMeta, waiting, setText, composingRef, send, fieldProps } = useThreadDraft(resolvedKey, inputRef);
	const [cursorPos, setCursorPos] = useState(0);
	const [dismissedMentionAt, setDismissedMentionAt] = useState<number | null>(null);
	const [activeMentionIndex, setActiveMentionIndex] = useState(0);
	const urgent = Boolean(meta?.urgent);
	const selectedMentions = useMemo<ReadonlySet<string>>(() => new Set(meta?.mentions), [meta?.mentions]);
	const documents = meta?.documents ?? NO_DOCUMENTS;
	const [sending, setSending] = useState(false);
	const [feedback, setSendFeedback] = useState<(SendFeedback & { refused?: string }) | null>(null);
	const sendFeedback: SendFeedback | null = feedback && {
		tone: feedback.tone,
		message: refusedLine(feedback.message, Boolean(feedback.refused && waiting?.has(feedback.refused))),
	};
	const [botRoutingFeedback, setBotRoutingFeedback] = useState<BotRoutingFeedback | null>(null);

	const [prevThreadKey, setPrevThreadKey] = useState(resolvedKey);
	if (prevThreadKey !== resolvedKey) {
		setPrevThreadKey(resolvedKey);
		setSendFeedback(null);
		setBotRoutingFeedback(null);
		setDismissedMentionAt(null);
		setCursorPos(0);
	}

	// The reply target belongs to the draft, and the banner of the messenger shows it. The owner chooses it there.
	const replyRef = useRef<{ thread: string; kept?: string; chosen?: string }>({ thread: resolvedKey });
	useLayoutEffect(() => {
		const before = replyRef.current;
		const kept = meta?.replyTo;
		replyRef.current = { thread: resolvedKey, kept: kept?.id, chosen: replyTo?.id };
		if (kept?.id === replyTo?.id) return;
		if (before.thread === resolvedKey && before.kept === kept?.id && before.chosen !== replyTo?.id) {
			changeMeta((now) => ({
				...now,
				replyTo: replyTo ? { id: replyTo.id, text: replyTo.preview, sender: replyTo.sender } : undefined,
			}));
			return;
		}
		onClearReply();
		if (kept) onRestoreReply?.({ id: kept.id, sender: kept.sender ?? "", preview: kept.text ?? "" });
	}, [changeMeta, meta, onClearReply, onRestoreReply, replyTo, resolvedKey]);

	// Inline @mention detection at the cursor inside rooms
	const activeMentionMatch = useMemo(() => {
		if (resolvedSelection?.kind !== "room" || !activeRoom) return null;
		return detectActiveMention(text, cursorPos, dismissedMentionAt);
	}, [resolvedSelection, activeRoom, text, cursorPos, dismissedMentionAt]);

	const mentionCandidates = useMemo<MentionCandidate[]>(() => {
		if (!activeMentionMatch || !activeRoom) return [];
		return buildMentionCandidates(activeRoom, activeMentionMatch.query, bots);
	}, [activeMentionMatch, activeRoom, bots]);

	useEffect(() => {
		setActiveMentionIndex(0);
	}, [activeMentionMatch?.query, activeMentionMatch?.atIndex]);

	const insertMentionCandidate = (candidate: MentionCandidate) => {
		if (!activeMentionMatch || composingRef.current) return;
		const before = text.slice(0, activeMentionMatch.atIndex);
		const after = text.slice(cursorPos);
		const inserted = `@${candidate.token} `;
		const nextText = `${before}${inserted}${after}`;
		const nextPos = before.length + inserted.length;
		setText(nextText);
		setCursorPos(nextPos);
		setDismissedMentionAt(null);
		requestAnimationFrame(() => {
			const node = inputRef.current;
			if (!node) return;
			node.focus();
			node.setSelectionRange(nextPos, nextPos);
		});
	};

	const appendMentionToken = (token: string) => {
		if (composingRef.current) return;
		const clean = token.trim().replace(/^@/, "");
		if (!clean) return;
		onWrite();
		const prefix = text && !/\s$/.test(text) ? `${text} ` : text;
		const nextText = `${prefix}@${clean} `;
		setText(nextText);
		setCursorPos(nextText.length);
		setDismissedMentionAt(null);
		requestAnimationFrame(() => {
			const node = inputRef.current;
			if (!node) return;
			node.focus();
			node.setSelectionRange(nextText.length, nextText.length);
		});
	};

	const attachDocument = (id: string) => {
		if (documents.includes(id)) return;
		onWrite();
		changeMeta((now) => ({ ...now, documents: [...new Set([...(now?.documents ?? []), id])] }));
	};

	const message = draftMessage(text, meta);
	const bytes = utf8Length(message.text);
	const tooLong = bytes > MAX_TEXT_BYTES;
	const empty = message.text.trim() === "";
	const canSend = Boolean(resolvedSelection && (activeRoom || activeDm)) && !empty && !tooLong && !sending;

	const forecast = useMemo(
		() => (activeRoom && (!empty || selectedMentions.size > 0) ? forecastWake(text, selectedMentions, activeRoom, bots) : null),
		[activeRoom, empty, text, selectedMentions, bots],
	);
	const hasDocuments = documents.length > 0 || (documentsServer !== undefined && documentIds(text, documentsServer).length > 0);
	const receivers = activeRoom ? forecast?.notifies.map((member) => member.sessionId) : activeDm && [activeDm.sessionId];
	const documentReaders = (hasDocuments && receivers) || NO_DOCUMENTS;

	const handleSend = async () => {
		if (!canSend || !resolvedSelection || composingRef.current) return;
		const targetKey = resolvedKey;
		setSending(true);
		setSendFeedback(null);
		setBotRoutingFeedback(null);
		const entry = send();
		setCursorPos(0);
		try {
			if (resolvedSelection.kind === "dm") {
				const sent = await sendRelayIdempotent(
					api,
					{ to: resolvedSelection.sessionId, ...message },
					{ ...(entry ? { id: entry.id, sentAt: entry.sentAt } : {}) },
				);
				entry?.taken();
				if (resolvedKeyRef.current === targetKey) {
					onMessageSent();
					if (sent.status !== "delivered") {
						setSendFeedback({ tone: "queued", message: "Queued: delivered when the session takes it, or dropped after 5 minutes" });
					}
				}
				await queryClient.invalidateQueries({ queryKey: RELAY_EVENTS_KEY });
			} else {
				const sent = await sendRelayIdempotent(
					api,
					{ room: resolvedSelection.room, ...message },
					{ ...(entry ? { id: entry.id, sentAt: entry.sentAt } : {}) },
				);
				entry?.taken();
				if (resolvedKeyRef.current === targetKey) {
					onMessageSent();
					const suppressed = sent.suppressedBots ?? [];
					const notWoken = suppressed.map(({ botId, slug, reason }) => ({
						name: bots.find((bot) => (bot.botId ?? bot.id) === botId)?.name?.trim() || `@${slug.replace(/^@/, "")}`,
						why: suppressedBotReasonLabel(reason),
					}));
					setBotRoutingFeedback(notWoken.length > 0 ? { notWoken } : null);
					const ambiguous = sent.ambiguous ?? [];
					// The server lists an ambiguous token among the unmatched too, for older clients.
					const unmatched = (sent.unmatched ?? []).filter((token) => !ambiguous.some((item) => item.token === token));
					const at = (token: string) => `@${token.replace(/^@/, "")}`;
					const reachedNobody = [
						...(unmatched.length > 0 ? [`Not members: ${unmatched.map(at).join(", ")}`] : []),
						...ambiguous.map((item) => `${at(item.token)} could be ${names(item.members)}`),
					];
					setSendFeedback(reachedNobody.length > 0 ? { tone: "ok", message: reachedNobody.join(". ") } : null);
				}
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: RELAY_EVENTS_KEY }),
					queryClient.invalidateQueries({ queryKey: RELAY_ROOMS_KEY }, { cancelRefetch: false }),
					queryClient.invalidateQueries({ queryKey: relayRoomKey(resolvedSelection.room) }, { cancelRefetch: false }),
				]);
			}
		} catch (cause) {
			entry?.failed();
			if (resolvedKeyRef.current === targetKey) {
				setSendFeedback({
					tone: "error",
					message: formatError(cause),
					refused: entry?.id,
				});
			}
		} finally {
			setSending(false);
		}
	};

	const onComposerKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (composingRef.current || isComposing(e)) return;
		if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
			e.preventDefault();
			void handleSend();
			return;
		}
		if (activeMentionMatch && mentionCandidates.length > 0) {
			if (e.key === "ArrowDown") {
				e.preventDefault();
				setActiveMentionIndex((idx) => (idx + 1) % mentionCandidates.length);
				return;
			}
			if (e.key === "ArrowUp") {
				e.preventDefault();
				setActiveMentionIndex((idx) => (idx - 1 + mentionCandidates.length) % mentionCandidates.length);
				return;
			}
			if (e.key === "Enter" || e.key === "Tab") {
				e.preventDefault();
				const chosen = mentionCandidates[activeMentionIndex] ?? mentionCandidates[0];
				if (chosen) insertMentionCandidate(chosen);
				return;
			}
			if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				setDismissedMentionAt(activeMentionMatch.atIndex);
				return;
			}
		}
		if (e.key === "Escape" && replyTo) {
			e.preventDefault();
			onClearReply();
		}
	};

	return {
		inputRef,
		fieldProps,
		text,
		urgent,
		selectedMentions,
		sending,
		sendFeedback,
		botRoutingFeedback,
		activeMentionMatch,
		mentionCandidates,
		activeMentionIndex,
		bytes,
		tooLong,
		canSend,
		onTextChange: (value, cursor) => {
			onWrite();
			setText(value);
			setCursorPos(cursor);
			setDismissedMentionAt(null);
		},
		onCursorChange: setCursorPos,
		onToggleUrgent: () => {
			changeMeta((now) => ({ ...now, urgent: !now?.urgent }));
		},
		onToggleMention: (token) => changeMeta((now) => toggleMention(now, token)),
		onInsertMention: insertMentionCandidate,
		appendMentionToken,
		dismissBotRoutingFeedback: () => setBotRoutingFeedback(null),
		onKeyDown: onComposerKeyDown,
		onSend: handleSend,
		focusInput: () => inputRef.current?.focus(),
		forecast,
		documents,
		detachDocument: (id) => changeMeta((now) => ({ ...now, documents: now?.documents?.filter((other) => other !== id) })),
		documentReaders,
		...(documentsServer !== undefined && {
			attachDocument,
			onPaste: (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
				const id = standaloneDocument(e.clipboardData.getData("text/plain"), documentsServer);
				if (!id || composingRef.current) return;
				e.preventDefault();
				attachDocument(id);
			},
		}),
	};
}
