import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { createMemoryMessageDrafts, type Sending, type ThreadDraftMeta, threadPlace, useMessageDrafts } from "../../nodes/message-drafts";
import { useDraftField } from "../../nodes/useDraftField";

const NO_CHIPS: ReadonlySet<string> = new Set();

/**
 * What the owner writes to a room or a session, kept under its key (`threadSelectionKey`) wherever it is written,
 * together with its mentions, urgency ("Notify"), and reply target. Spread `fieldProps` on the field.
 */
export function useThreadDraft(threadKey: string, area: RefObject<HTMLTextAreaElement | null>) {
	const [memory] = useState(createMemoryMessageDrafts);
	const drafts = useMessageDrafts() ?? memory;
	const place = useMemo(() => (threadKey ? threadPlace(threadKey) : undefined), [threadKey]);
	const { field, text, imagesRef, composingRef, setLocalText, followStored, write, keep, empty } = useDraftField({ drafts, place, area });
	const [meta, setLocalMeta] = useState<ThreadDraftMeta | undefined>(() => field?.read().meta);

	useLayoutEffect(() => {
		if (!field) {
			setLocalMeta(undefined);
			return;
		}
		const syncMeta = () => setLocalMeta(field.read().meta);
		syncMeta();
		return drafts.subscribe(syncMeta);
	}, [drafts, field]);

	const setMeta = useCallback(
		(next: ThreadDraftMeta | undefined) => {
			setLocalMeta(next);
			field?.writeMeta(next);
		},
		[field],
	);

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
		setMeta,
		/** An input method is at work: nothing may be sent, or put into the field. */
		composingRef,
		setText(next: string) {
			setLocalText(next);
			keep(next, imagesRef.current);
		},
		/** The field is empty from now on. What is typed there meanwhile is another message. */
		send(sendMeta?: ThreadDraftMeta): Sending | undefined {
			empty();
			const sending = field?.send(text, [], NO_CHIPS, { meta: sendMeta ?? meta });
			setLocalText("");
			setLocalMeta(undefined);
			return sending;
		},
		fieldProps: {
			// A field that went away in the middle of a composition never told of its end.
			onFocus() {
				composingRef.current = false;
			},
			onBlur: followStored,
		},
	};
}
