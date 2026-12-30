/**
 * A value that is edited where it stands. The text field is always there, over the value and invisible until it is used, so that the
 * first key already belongs to it and an input method can begin in it. React never writes its text, which would end a composition.
 */
import { type KeyboardEvent, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { cn } from "../../../../components/ui";
import { Textarea } from "../../../../components/ui/textarea";
import { historyOf } from "../../../../lib/fieldHistory";
import { isComposing, useComposition } from "../../../hooks";
import { fits } from "../CellView";
import { CellNotes, CellPopover } from "../Editors";
import { useAuthorOf } from "../files";
import { hasOptions } from "../options";
import { useKeptInside } from "./keepInside";
import { toLineEnd } from "./lineEnds";
import { rawText } from "./value";
import { type EditedCell, ValueEditor } from "./valueEditor";

export interface ValueFieldProps extends EditedCell {
	label: string;
	/** The value while it is not edited. */
	children: ReactNode;
	/** Opened at once, as for the title of a new card. */
	autoOpen?: boolean;
	/** Size and line of the text, the same as those of `children`. */
	textClass?: string;
}

export function ValueField({ label, children, autoOpen = false, textClass = "text-ui", ...given }: ValueFieldProps) {
	const authorOf = useAuthorOf();
	// A value of the type before a conversion is no text of this column; the new one comes with the row.
	const cell = { ...given, value: fits(given.column, given.value) ? given.value : null, authorOf };
	const [editor] = useState(() => new ValueEditor(cell));
	const field = useRef<HTMLTextAreaElement>(null);
	const settling = useRef(false);
	const composition = useComposition();
	/** Shift+Enter asked for a line break in a text. */
	const breaking = useRef(false);
	const listId = useId();
	const editing = useStore(editor.store, (state) => state.editing);
	const composing = useStore(editor.store, (state) => state.composing);
	const { column, value, closed } = cell;
	const options = hasOptions(column);
	const raw = rawText(column, value);

	useLayoutEffect(() => {
		editor.cell = cell;
	});
	// The list of a board, or the page of a row.
	useKeptInside(field, editing !== null, (element) => {
		const scroller = element.closest<HTMLElement>("[data-column-body], [data-row-content]");
		if (!scroller) return null;
		const { left, top } = scroller.getBoundingClientRect();
		const { width, height } = element.parentElement!.getBoundingClientRect();
		return {
			scroller,
			area: { left, top, right: left + scroller.clientWidth, bottom: top + scroller.clientHeight },
			cell: { width, height },
		};
	});
	// Someone else changed the value, or the edit was taken back; an open field keeps what is written in it.
	useLayoutEffect(() => {
		if (editing || !field.current || field.current.value === raw || editor.state.composing) return;
		field.current.value = raw;
		historyOf(field.current).restart();
	}, [editor, editing, raw]);
	// A layout effect: its cleanup still runs before the shell closes the session, and an open field is written then.
	useLayoutEffect(() => {
		editor.attach({
			write: (text) => {
				const element = field.current;
				if (!element) return;
				if (element.value !== text) element.value = text;
				// Also with the same text: what was written before is no longer undone here.
				historyOf(element).restart();
			},
			settle: () => {
				const element = field.current!;
				settling.current = true;
				element.blur();
				if (editor.state.composing) editor.composed(element.value);
				element.focus({ preventScroll: true });
				settling.current = false;
			},
		});
		return () => {
			editor.dispose();
			editor.attach(undefined);
		};
	}, [editor]);
	useLayoutEffect(() => {
		if (!autoOpen) return;
		const element = field.current!;
		element.focus({ preventScroll: true });
		element.setSelectionRange(element.value.length, element.value.length);
		editor.open();
	}, [autoOpen, editor]);

	useEffect(() => {
		const element = field.current!;
		// Some input methods report every key as 229, also outside of a composition: such an Enter is known only by its line break.
		const onBeforeInput = (event: InputEvent) => {
			if (event.isComposing || editor.state.composing || event.inputType !== "insertLineBreak" || breaking.current) return;
			event.preventDefault();
			editor.finish("enter");
		};
		const leave = () => editor.pageEnds();
		const onVisibility = () => document.visibilityState === "hidden" && leave();
		element.addEventListener("beforeinput", onBeforeInput);
		document.addEventListener("visibilitychange", onVisibility);
		window.addEventListener("pagehide", leave);
		return () => {
			element.removeEventListener("beforeinput", onBeforeInput);
			document.removeEventListener("visibilitychange", onVisibility);
			window.removeEventListener("pagehide", leave);
		};
	}, [editor]);
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		breaking.current = false;
		if (isComposing(event) || editor.state.composing) return;
		const plain = !event.shiftKey && !event.altKey;
		breaking.current = event.key === "Enter" && !plain && column.type === "text";
		if (!editor.state.editing && event.key === "Enter" && editor.open()) return event.preventDefault();
		if (!(editor.state.editing && toLineEnd(event)) && !editor.key(event.key, plain)) return;
		event.preventDefault();
		event.stopPropagation();
	};
	const anchor = () => field.current;
	const active = editing && editing.active >= 0 ? `${listId}-${editing.active}` : undefined;

	return (
		<div className="relative flex min-h-7 min-w-0 flex-1 items-start" data-value-field={column.id}>
			<div aria-hidden="true" className={cn("flex min-h-7 min-w-0 flex-1 items-start px-2 py-1", textClass, editing && "invisible")}>
				{children}
			</div>
			<Textarea
				ref={field}
				rows={1}
				defaultValue={raw}
				spellCheck={false}
				autoComplete="off"
				autoCapitalize="off"
				// The browser drops what an input method commits into a field that became read-only.
				readOnly={closed !== undefined && !composing}
				aria-label={label}
				aria-invalid={editing?.problem ? true : undefined}
				aria-activedescendant={active}
				{...(editing && options
					? { role: "combobox", "aria-expanded": true, "aria-controls": listId, "aria-autocomplete": "list" as const }
					: {})}
				onFocus={() => !settling.current && editor.open()}
				onClick={() => editor.open()}
				{...composition}
				// Undo in a closed field is that of the table.
				onKeyDownCapture={(event) => editor.state.editing && composition.onKeyDownCapture(event)}
				onKeyDown={onKeyDown}
				onCompositionStart={(event) => {
					composition.onCompositionStart(event);
					editor.setComposing(true);
					editor.typed(event.currentTarget.value);
				}}
				// After a blur the text is written already.
				onCompositionEnd={(event) => {
					composition.onCompositionEnd(event);
					if (editor.state.composing) editor.composed(event.currentTarget.value);
				}}
				onInput={(event) => {
					composition.onInput(event);
					// An undo that cannot be prevented tells of the text that is there anyway.
					if (!editor.state.editing && !editor.state.composing && event.currentTarget.value === raw) return;
					if (!editor.typed(event.currentTarget.value) && !editor.state.composing) event.currentTarget.value = raw;
				}}
				onBlur={(event) => {
					// Another window took the focus: the field stays open.
					if (document.activeElement !== event.currentTarget && !settling.current) editor.leave();
				}}
				className={cn(
					"absolute inset-x-0 top-0 block min-h-0 w-full resize-none rounded-xs border-0 bg-transparent px-2 py-1 text-ink shadow-none focus:border-0 focus:shadow-none",
					textClass,
					editing
						? "z-10 field-sizing-content max-h-[240px] min-h-full overflow-y-auto bg-raised shadow-float outline-2 -outline-offset-2 outline-accent"
						: "h-full cursor-text overflow-hidden bg-transparent text-transparent caret-transparent outline-none selection:bg-transparent",
				)}
				data-value-input={editing ? "open" : "idle"}
			/>
			{editing && <CellPopover editor={editor} column={column} editing={editing} anchor={anchor} listId={listId} />}
			{editing && <CellNotes editing={editing} column={column} authorOf={authorOf} anchor={anchor} />}
		</div>
	);
}
