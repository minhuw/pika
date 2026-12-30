/** The open field for the text of one element: which element it is for, where it stands, and what becomes of its words. */

import {
	elementLabel,
	findHeldElement,
	type HeldElement,
	holdElement,
	type PageElement,
	type PageTree,
	setElementText,
} from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import type { Entry } from "@pika/outbox";
import { useCallback, useRef, useState } from "react";
import { type FieldEntryData, isFieldEntryData, OutboxField, resolveHolder } from "../../../lib/useField";
import { errorText } from "../../hooks";
import { sessionHolderOf, sessionPlaceOf } from "../../sessionHolder";
import type { WebController } from "./controller";
import type { FrameRect } from "./frame";

export interface ElementField {
	held: HeldElement;
	/** Where the element was when the page last told it. */
	place: FrameRect;
	/** What the field begins with. */
	words: string;
	/** Why the words could not be written. */
	refused?: string | undefined;
	kept: OutboxField;
}

const REFUSED = {
	gone: "this element is no longer in the page",
	changed: "the text of this element changed while you were writing",
};

export function useElementField(controller: WebController, session: DocumentSession, tree: PageTree, onWritten: () => void) {
	const [field, setField] = useState<ElementField | null>(null);
	/** The same, for what happens before the next rendering, or without one. */
	const open = useRef(field);
	const show = (next: ElementField | null) => {
		open.current = next;
		setField(next);
	};

	/** The held element in the source as it is, also when the page on the screen is older. */
	const find = (held: HeldElement) => findHeldElement(session.doc, controller.state.get().tree, held);
	const check = (held: HeldElement): string | undefined => {
		const { state } = find(held);
		return state === "same" ? undefined : REFUSED[state];
	};
	const write = (held: HeldElement, words: string): string | undefined => {
		const found = find(held);
		if (found.state !== "same") return REFUSED[found.state];
		try {
			session.doc.transact(() => setElementText(session.doc, controller.state.get().tree, found.element, words), session.localOrigin);
		} catch (error) {
			return errorText(error);
		}
		return undefined;
	};

	const moveTo = useCallback((place: FrameRect) => {
		if (!open.current) return;
		open.current = { ...open.current, place };
		setField(open.current);
	}, []);
	/** Null when the owner gave up. When the words cannot be written the field stays open with them. */
	const finish = (words: string | null): void => {
		const now = open.current;
		if (!now) return;
		const refused = words === null ? undefined : now.kept.commit(words);
		if (refused !== undefined) return show({ ...now, words: words!, refused });
		now.kept.discard();
		show(null);
		if (words !== null) onWritten();
	};
	const found = field && findHeldElement(session.doc, tree, field.held);
	return {
		field,
		/** The number that the element has in `tree`; null when it is gone. */
		element: found && found.state !== "gone" ? found.element.id : null,
		/** `of` is the present page. A field that is open keeps its words: it is finished or discarded first. */
		start(of: PageTree, element: PageElement, place: FrameRect): void {
			if (open.current) return;
			const held = holdElement(session.doc, of, element);
			const holderRef = sessionHolderOf(session);
			const holder = resolveHolder(holderRef);
			// Words that were refused, as when somebody else had changed the text, can go in now that the owner has seen it.
			const before = holder?.entries.get().findLast((entry): entry is Entry<FieldEntryData> => {
				if (entry.kind !== "field" || entry.state !== "returned" || !isFieldEntryData(entry.data) || !entry.data.held) return false;
				const now = findHeldElement(session.doc, of, entry.data.held as HeldElement);
				return now.state !== "gone" && now.element.id === element.id;
			});
			const options = {
				key: `element:${held.content.start}`,
				label: `Text of ${elementLabel(element)}`,
				held,
				check: () => check(held),
				write: (words: string) => write(held, words),
			};
			const where = sessionPlaceOf(session);
			const kept = new OutboxField(
				holderRef,
				() => options,
				held.text,
				() => finish(kept.words),
				{
					owner: session,
					...(where !== undefined && { where }),
					...(before !== undefined && { resumed: before }),
				},
			);
			show({ held, place, words: kept.words, refused: before?.reason, kept });
		},
		moveTo,
		finish,
	};
}
