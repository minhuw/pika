/**
 * The one text field of the grid. It keeps the focus and lies on the selected cell, invisible until something is
 * written, so that the first key already belongs to it: an input method can begin there and shows its candidates at
 * the cell. React never writes its value, which would end a composition.
 */
import { type KeyboardEvent, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useStore } from "zustand";
import { cn } from "../../../components/ui";
import { Textarea } from "../../../components/ui/textarea";
import { historyOf } from "../../../lib/fieldHistory";
import { isComposing, useComposition } from "../../hooks";
import type { GridController } from "./controller";
import { useKeptInside } from "./edit/keepInside";
import { toLineEnd } from "./edit/lineEnds";
import { GUTTER_WIDTH, HEADER_HEIGHT, MIN_COLUMN_WIDTH, ROW_HEIGHT, SUMMARY_HEIGHT } from "./geometry";
import { lineOfRow } from "./lines";
import { hasOptions } from "./options";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iP(?:hone|ad)/.test(navigator.platform);

export function CellField({
	grid,
	offsets,
	cellId,
	listId,
	activeOption,
}: {
	grid: GridController;
	offsets: readonly number[];
	cellId: string;
	listId: string;
	activeOption: string | undefined;
}) {
	const ref = useRef<HTMLTextAreaElement>(null);
	const settling = useRef(false);
	/** The composition itself opened the cell. */
	const opening = useRef(false);
	const composition = useComposition();
	const { row, col } = useStore(grid.store, (state) => state.selection.focus);
	const editing = useStore(grid.store, (state) => state.editing);
	// The first column is frozen; the field is not in its layer, because moving it there would end a composition.
	const left = useStore(grid.store, (state) => (col === 0 ? state.viewport.left + GUTTER_WIDTH : offsets[col]!));
	const column = useStore(grid.store, (state) => state.columns[col]);
	const nothing = useStore(grid.store, (state) => state.selection.lost !== undefined) && editing === null;
	const width = offsets[col + 1]! - offsets[col]!;
	/** Beside the frozen column, or the row numbers. */
	const room = useStore(grid.store, (state) => Math.max(MIN_COLUMN_WIDTH, state.viewport.width - (col === 0 ? GUTTER_WIDTH : offsets[1]!)));
	const least = Math.min(width, room);
	const options = column !== undefined && hasOptions(column);
	const line = useStore(grid.store, (state) => lineOfRow(state.lines, row));

	useKeptInside(ref, editing !== null, () => {
		const scroller = grid.element;
		if (!scroller) return null;
		const { left: x, top: y } = scroller.getBoundingClientRect();
		const { clientWidth, clientHeight } = scroller;
		// The summaries lie at the lower edge; those of a short table follow its rows, and there the field lies over them.
		const area = {
			left: x + (col === 0 ? 0 : offsets[1]!),
			top: y + HEADER_HEIGHT,
			right: x + clientWidth,
			bottom: y + clientHeight - SUMMARY_HEIGHT,
		};
		return { scroller, area, cell: { width: least, height: ROW_HEIGHT } };
	});

	const composed = useCallback(
		(field: HTMLTextAreaElement) => {
			if (!grid.composed(field.value)) field.value = "";
			const shown = grid.state.editing?.began?.text;
			// The field was empty, but the cell showed a text: that is what undo gives back.
			if (opening.current && shown) historyOf(field).restart(shown);
			opening.current = false;
		},
		[grid],
	);
	// Detached before the element goes, because the controller still writes an open cell when it is disposed.
	useLayoutEffect(() => {
		grid.attach({
			write: (text) => {
				const field = ref.current!;
				if (field.value !== text) field.value = text;
				// Another cell, or none: also with the same text, nothing before it can be undone.
				historyOf(field).restart();
				field.setSelectionRange(text.length, text.length);
			},
			insert: (text) => {
				const field = ref.current!;
				// As the browser tells of a letter, so that it is a step of undo.
				field.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText" }));
				field.setRangeText(text, field.selectionStart, field.selectionEnd, "end");
				field.dispatchEvent(new InputEvent("input", { inputType: "insertText", bubbles: true }));
			},
			focus: () => ref.current!.focus({ preventScroll: true }),
			settle: () => {
				const field = ref.current!;
				settling.current = true;
				field.blur();
				if (grid.state.composing) composed(field);
				field.focus({ preventScroll: true });
				settling.current = false;
			},
		});
		return () => grid.attach(undefined);
	}, [grid, composed]);

	const take = (field: HTMLTextAreaElement) => {
		const wasOpen = grid.state.editing !== null;
		// An undo that cannot be prevented tells of the empty field: that writes nothing into the cell.
		if (!wasOpen && !field.value) return;
		if (!grid.typed(field.value)) field.value = "";
		const shown = grid.state.editing?.began?.text;
		if (!wasOpen && shown) historyOf(field).restart(shown);
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (isComposing(event) || grid.state.composing) return;
		const press = { key: event.key, shiftKey: event.shiftKey, altKey: event.altKey, mod: IS_MAC ? event.metaKey : event.ctrlKey };
		if ((grid.state.editing && toLineEnd(event)) || grid.key(press)) {
			event.preventDefault();
			event.stopPropagation();
		}
	};

	useEffect(() => {
		const field = ref.current!;
		// Some input methods report every key as 229, also outside of a composition. Such an Enter is only known by
		// the line break it is about to write.
		const onBeforeInput = (event: InputEvent) => {
			if (event.isComposing || grid.state.composing || (event.inputType !== "insertLineBreak" && event.inputType !== "insertParagraph"))
				return;
			event.preventDefault();
			grid.key({ key: "Enter", shiftKey: false, altKey: false, mod: false });
		};
		field.addEventListener("beforeinput", onBeforeInput);
		return () => field.removeEventListener("beforeinput", onBeforeInput);
	}, [grid]);

	return (
		// The cell below keeps its clicks, such as those on its checkbox and its link.
		<div
			role="presentation"
			className="pointer-events-none absolute"
			style={{ top: line * ROW_HEIGHT, left, zIndex: editing ? (col === 0 ? 25 : 8) : 0 }}
		>
			<Textarea
				ref={ref}
				rows={1}
				spellCheck={false}
				autoComplete="off"
				autoCapitalize="off"
				aria-label={nothing ? "No cell is selected" : column ? `${column.name}, row ${row + 1}` : "Cell"}
				aria-activedescendant={activeOption ?? (editing || nothing ? undefined : cellId)}
				aria-readonly={grid.readOnly || undefined}
				aria-invalid={editing?.problem ? true : undefined}
				{...(editing && options
					? { role: "combobox", "aria-expanded": true, "aria-controls": listId, "aria-autocomplete": "list" as const }
					: {})}
				{...composition}
				// Undo in a closed cell is that of the table.
				onKeyDownCapture={(event) => grid.state.editing && composition.onKeyDownCapture(event)}
				onKeyDown={onKeyDown}
				onCompositionStart={(event) => {
					composition.onCompositionStart(event);
					opening.current = !grid.state.editing;
					grid.typed(ref.current!.value);
					grid.setComposing(true);
				}}
				onCompositionEnd={(event) => {
					composition.onCompositionEnd(event);
					// Browsers differ in whether the blur or this comes first; after the blur the text is already written.
					if (!grid.state.composing) {
						if (!grid.state.editing) event.currentTarget.value = "";
					} else composed(event.currentTarget);
				}}
				onInput={(event) => {
					// WebKit can remove the letters of a cancelled composition only now.
					if (historyOf(event.currentTarget).lateInput()) return void grid.composed(event.currentTarget.value);
					// A checkbox takes no text, but clearing the field now would break the composition; its end does it.
					if (grid.state.composing) grid.typed(event.currentTarget.value);
					else take(event.currentTarget);
				}}
				onBlur={(event) => {
					// Another window took the focus: the cell stays open.
					if (document.activeElement !== event.currentTarget && !settling.current) grid.leave();
				}}
				onCopy={(event) => {
					if (editing) return;
					event.preventDefault();
					copy(grid, event.clipboardData, false);
				}}
				onCut={(event) => {
					if (editing) return;
					event.preventDefault();
					copy(grid, event.clipboardData, true);
				}}
				onPaste={(event) => {
					if (editing) return;
					event.preventDefault();
					if (grid.refusesLost()) return;
					const files = [...event.clipboardData.files];
					// Spreadsheets add a picture of the cells to their text.
					const wantsFiles = files.length > 0 && (column?.type === "file" || !event.clipboardData.getData("text/plain"));
					if (wantsFiles) grid.takeFiles({ row, col }, files);
					else void grid.paste(event.clipboardData.getData("text/plain"));
				}}
				className={cn(
					"block min-h-0 w-auto resize-none overflow-hidden border-0 bg-transparent px-2 py-1 text-ui text-ink shadow-none placeholder:text-transparent focus:border-0 focus:shadow-none",
					editing
						? "field-sizing-content pointer-events-auto max-h-[240px] overflow-y-auto bg-raised shadow-float outline-2 -outline-offset-2 outline-accent"
						: "opacity-0 outline-none",
				)}
				style={
					editing
						? { minWidth: least, maxWidth: Math.max(least, Math.min(480, room)), minHeight: ROW_HEIGHT }
						: { width, height: ROW_HEIGHT }
				}
				data-cell-field={editing ? "open" : "idle"}
			/>
		</div>
	);
}

function copy(grid: GridController, clipboard: DataTransfer, cut: boolean): void {
	if (grid.refusesLost()) return;
	const text = grid.copyLoaded();
	if (text === undefined) return grid.copyLater((blob) => navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]), cut);
	clipboard.setData("text/plain", text);
	if (cut) grid.clear();
}
