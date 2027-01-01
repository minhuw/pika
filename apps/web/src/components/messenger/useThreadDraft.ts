import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { withDocuments } from "../../lib/documentRefs";
import type { RelayMessageBody } from "../../lib/relaySend";
import {
	cleanMeta,
	createMemoryMessageDrafts,
	type MessageContent,
	type MessageField,
	type Sending,
	type ThreadDraftMeta,
	threadPlace,
	useMessageDrafts,
} from "../../nodes/message-drafts";
import { useDraftField } from "../../nodes/useDraftField";

const NO_CHIPS: ReadonlySet<string> = new Set();

/** What is posted for a draft, apart from where it goes. */
export function draftMessage(text: string, meta: ThreadDraftMeta | undefined): Omit<RelayMessageBody, "to" | "room"> {
	return {
		text: withDocuments(text, meta?.documents ?? []),
		...(meta?.mentions?.length ? { mentions: [...meta.mentions] } : {}),
		urgent: Boolean(meta?.urgent),
		...(meta?.replyTo ? { replyTo: meta.replyTo.id } : {}),
	};
}

/** Turns one Notify chip on or off. `all` stands for everybody, so it excludes the others. */
export function toggleMention(meta: ThreadDraftMeta | undefined, token: string): ThreadDraftMeta {
	const now = meta?.mentions ?? [];
	const others = now.filter((other) => other !== token && other !== "all");
	if (now.includes(token)) return { ...meta, mentions: others };
	return { ...meta, mentions: token === "all" ? ["all"] : [...others, token] };
}

/** The line under a field whose message was refused. `waits`: the field holds another one. */
export function refusedLine(error: string, waits: boolean): string {
	if (!waits) return error;
	return `${/[.!?]$/.test(error) ? error : `${error}.`} It comes back when this one is sent or cleared.`;
}

/**
 * What the owner writes to a room or a session, kept under its key (`threadSelectionKey`) wherever it is written,
 * together with its mentions, urgency ("Notify"), reply target, and documents. Spread `fieldProps` on the field.
 */
export function useThreadDraft(threadKey: string, area: RefObject<HTMLTextAreaElement | null>) {
	const [memory] = useState(createMemoryMessageDrafts);
	const drafts = useMessageDrafts() ?? memory;
	const place = useMemo(() => (threadKey ? threadPlace(threadKey) : undefined), [threadKey]);
	const [shown, setShown] = useState<{ of: MessageField | null; meta?: ThreadDraftMeta }>({ of: null });
	/** Two changes before the next render: the second starts from the first. */
	const latestMeta = useRef<ThreadDraftMeta | undefined>(undefined);
	/** The metadata comes with its text, never alone. */
	const onShow = useCallback(({ meta: kept }: MessageContent, of: MessageField) => {
		latestMeta.current = kept;
		setShown((current) => (current.of === of && current.meta === kept ? current : { of, meta: kept }));
	}, []);
	const { field, text, imagesRef, composingRef, setLocalText, followStored, write, keep, empty } = useDraftField({
		drafts,
		place,
		area,
		onShow,
	});
	// In the render that switches threads, so that no thread shows, or writes, what belongs to another one.
	if (shown.of !== field) setShown({ of: field, meta: field?.read().meta });
	const meta = shown.of === field ? shown.meta : undefined;

	// The entry behind an unchanged draft can be another one, for instance after the page was frozen.
	useLayoutEffect(
		() =>
			drafts.subscribe(() => {
				if (field && !field.changed()) field.read();
			}),
		[drafts, field],
	);

	const changeMeta = useCallback(
		(change: (now: ThreadDraftMeta | undefined) => ThreadDraftMeta | undefined) => {
			const next = cleanMeta(change(latestMeta.current));
			latestMeta.current = next;
			setShown({ of: field, meta: next });
			field?.writeMeta(next);
			// Without a word and without this, the draft is gone, and one that waited takes its place.
			if (!next) followStored();
		},
		[field, followStored],
	);

	const waiting = useSyncExternalStore(drafts.subscribe, () => (place ? drafts.waiting(place) : undefined));

	useEffect(() => {
		const own = (event: Event) => event.target === area.current;
		const onStart = (event: Event) => {
			if (own(event)) composingRef.current = true;
		};
		const onEnd = (event: Event) => {
			if (!own(event)) return;
			composingRef.current = false;
			write();
			followStored();
		};
		document.addEventListener("compositionstart", onStart);
		document.addEventListener("compositionend", onEnd);
		return () => {
			document.removeEventListener("compositionstart", onStart);
			document.removeEventListener("compositionend", onEnd);
		};
	}, [area, write, followStored]);

	return {
		text,
		meta,
		changeMeta,
		/** Ids of refused messages that are not in the field, because it holds another one. */
		waiting,
		/** An input method is at work: nothing may be sent, or put into the field. */
		composingRef,
		setText(next: string) {
			setLocalText(next);
			keep(next, imagesRef.current);
		},
		/** The draft goes whole, and the next one is in the field from now on: a new one, or one that waited. */
		send(): Sending | undefined {
			empty();
			const sending = field?.send(text, [], NO_CHIPS, { meta });
			setLocalText("");
			latestMeta.current = undefined;
			setShown({ of: field });
			followStored();
			return sending;
		},
		fieldProps: {
			// A field that went away in the middle of a composition never told of its end.
			onFocus() {
				composingRef.current = false;
			},
			onBlur() {
				followStored();
			},
		},
	};
}
