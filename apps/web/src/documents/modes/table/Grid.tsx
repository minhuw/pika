/** The grid: rows and columns drawn only where they are visible, around the one text field that takes every key. */
import type { GroupHeader, TableRow, TableSession, ViewId } from "@pika/documents/table";
import {
	type MouseEvent,
	type PointerEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useStore } from "zustand";
import { cn } from "../../../components/ui";
import { Button } from "../../../components/ui/button";
import { Popover, PopoverContent } from "../../../components/ui/popover";
import { DRAG_THRESHOLD } from "../../dragging";
import { errorText } from "../../hooks";
import type { Away } from "./away";
import { CellField } from "./CellField";
import type { HolderRef } from "./cells";
import { GridController, type GridOptions } from "./controller";
import { CellNotes, CellPopover } from "./Editors";
import { FileList, hasFiles, useAuthorOf } from "./files";
import { GridRow, GroupLine, HeaderCell, Highlight, SummaryCell, SummaryCells } from "./GridParts";
import {
	bodyHeight,
	clampWidth,
	columnAt,
	dropIndex,
	GUTTER_WIDTH,
	HEADER_HEIGHT,
	ROW_HEIGHT,
	SUMMARY_HEIGHT,
	visibleColumns,
} from "./geometry";
import { atLine, lineOfRow } from "./lines";
import { type CellActions, StatusLine } from "./StatusLine";
import { type CellRef, cellCount, contains, type PressedCell, rangeOf } from "./selection";

type Anchor = Element | { getBoundingClientRect(): DOMRect };
export interface GridMenus {
	column: (columnId: string, anchor: Anchor) => void;
	summary: (columnId: string, anchor: Anchor) => void;
	/** Of the selected rows. */
	row: (anchor: Anchor) => void;
}
export interface GridProps {
	table: TableSession;
	documentId: string;
	holder?: HolderRef | undefined;
	viewId: ViewId;
	input?: GridOptions["input"];
	readOnly?: boolean;
	/** Why the rows cannot come now. */
	away?: Away | undefined;
	notify?: GridOptions["notify"];
	openRow?: GridOptions["openRow"];
	addFiles?: GridOptions["addFiles"];
	label: string;
	/** What can be done with the selected cells; undefined while nobody has selected any. */
	actions?: CellActions | undefined;
	/** Without them there are none, as in an old version. They open at an element or a point. */
	menus?: GridMenus;
	/** The grid that is open, and undefined when it goes. */
	onReady?: (grid: GridController | undefined) => void;
}

export function Grid({
	table,
	documentId,
	holder,
	viewId,
	input,
	readOnly = false,
	away,
	notify,
	openRow,
	addFiles,
	label,
	actions,
	menus,
	onReady,
}: GridProps) {
	const [opened, setOpened] = useState<GridController | { failure: string }>();
	const [attempt, setAttempt] = useState(0);
	const authorOf = useAuthorOf();
	const latest = useRef({ input, notify, openRow, addFiles, onReady, authorOf });
	useLayoutEffect(() => {
		latest.current = { input, notify, openRow, addFiles, onReady, authorOf };
	});
	// A layout effect, because its cleanup still runs before the shell closes the session, and an open cell is written then.
	useLayoutEffect(() => {
		void attempt;
		let grid: GridController;
		try {
			grid = new GridController({
				table,
				documentId,
				...(holder && { holder }),
				viewId,
				readOnly,
				...(latest.current.input && { input: latest.current.input }),
				notify: (message, tone) => latest.current.notify?.(message, tone),
				openRow: (rowId) => latest.current.openRow?.(rowId),
				addFiles: (cell, files) => latest.current.addFiles?.(cell, files),
				authorOf: (changeId) => latest.current.authorOf(changeId),
			});
		} catch (error) {
			setOpened({ failure: errorText(error) });
			return;
		}
		setOpened(grid);
		latest.current.onReady?.(grid);
		return () => {
			latest.current.onReady?.(undefined);
			grid.dispose();
		};
	}, [table, documentId, holder, viewId, readOnly, attempt]);
	useEffect(() => {
		if (opened instanceof GridController) opened.setInput(input ?? {});
	}, [opened, input]);
	if (!opened) return null;
	if (!(opened instanceof GridController))
		return <Message title="The rows cannot be shown" detail={opened.failure} action={<Retry onClick={() => setAttempt((n) => n + 1)} />} />;
	return <GridView key={opened.query.id} grid={opened} label={label} away={away} actions={actions} menus={menus} />;
}

const Retry = ({ onClick }: { onClick: () => void }) => (
	<Button variant="outline" onClick={onClick}>
		Try again
	</Button>
);

/** In place of the rows, so that nothing ever looks like an empty table that is not one. */
export function Message({ title, detail, action }: { title: string; detail?: string; action?: ReactNode }) {
	return (
		<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 bg-page p-8 text-center text-talk" data-message="">
			<p className="font-medium text-ink">{title}</p>
			{detail && <p className="max-w-[480px] text-muted">{detail}</p>}
			{action}
		</div>
	);
}

/** What the pointer is doing between a press and its release. */
type Drag =
	/** More is selected only after the pointer has moved from where it was pressed: the rows can also move under it. */
	| { kind: "cells"; x: number; y: number; moved: boolean }
	| { kind: "rows"; x: number; y: number; moved: boolean }
	/** The selected rows are carried. `alone`: the row that is selected when it was only a click. */
	| { kind: "carry"; from: number; moved: boolean; alone: PressedCell }
	| { kind: "resize"; columnId: string; from: number; width: number }
	| { kind: "column"; columnId: string; from: number; moved: boolean };

const EDGE = 28;
/** Of a double click. Clicks that no pointer made count 0. */
export const isSecond = ({ detail }: { detail: number }): boolean => detail > 0 && detail % 2 === 0;
/** What a press means besides its cell. */
type Pressed = PressedCell & { part: "cell" | "check" | "gutter" };

function GridView({
	grid,
	label,
	away,
	actions,
	menus,
}: {
	grid: GridController;
	label: string;
	away: Away | undefined;
	actions: CellActions | undefined;
	menus: GridMenus | undefined;
}) {
	const authorOf = useAuthorOf();
	const id = useId();
	const scroller = useRef<HTMLDivElement>(null);
	const drag = useRef<Drag | undefined>(undefined);
	const pointer = useRef({ x: 0, y: 0 });
	/** The pointer of the press. That of a mouse `waits` for `mousedown`, which follows at once and knows a second press from a first one. */
	const pressing = useRef({ pointerId: 0, waits: false });
	/** A touch press: if the finger moves, it scrolls natively without selecting; a still tap selects or opens. */
	const touchDown = useRef<{ pointerId: number; x: number; y: number; moved: boolean; target: HTMLElement } | undefined>(undefined);
	/** Under the first press of a click or double click. The second one means the same, whatever has moved below the pointer meanwhile. */
	const first = useRef<Pressed | undefined>(undefined);
	/** The row whose "Open" was pressed. */
	const toOpen = useRef<string | undefined>(undefined);
	const [drop, setDrop] = useState<number | null>(null);
	/** The cell that would take the files the pointer carries. */
	const [dropCell, setDropCell] = useState<CellRef | null>(null);
	const files = useStore(grid.store, (state) => state.files);
	const fileValue = useStore(
		grid.store,
		(state) => state.files && grid.query.rows.get().byId(state.files.rowId)?.cells[state.files.columnId],
	);
	/** The line above which carried rows would come to stand. */
	const [gap, setGap] = useState<number | null>(null);
	const columns = useStore(grid.store, (state) => state.columns);
	const resizing = useStore(grid.store, (state) => state.resizing);
	const drawn = useStore(grid.store, (state) => state.drawn);
	const lines = useStore(grid.store, (state) => state.lines);
	const query = useStore(grid.store, (state) => state.query);
	const selection = useStore(grid.store, (state) => state.selection);
	const editing = useStore(grid.store, (state) => state.editing);
	const scroll = useStore(grid.store, (state) => state.scroll);
	const { total, summaries } = query;
	const [wasReady, setWasReady] = useState(false);
	if (query.status === "ready" && !wasReady) setWasReady(true);
	const offsets = useMemo(() => grid.offsets({ columns, resizing }), [grid, columns, resizing]);
	// Text, so that a scroll within the same columns draws nothing.
	const spanKey = useStore(grid.store, (state) => {
		const span = visibleColumns(offsets, state.viewport, 1);
		return `${span.from}:${span.to}`;
	});
	const [colFrom, colTo] = spanKey.split(":").map(Number) as [number, number];
	const width = offsets.at(-1)!;
	/** No row ever goes under the summaries, which follow the last one. */
	const short = useStore(grid.store, (state) => state.lines.total * ROW_HEIGHT <= bodyHeight(state.viewport));
	const range = rangeOf(selection, { rows: total, cols: columns.length });
	const { focus } = selection;
	const nothing = selection.lost !== undefined;

	useLayoutEffect(() => {
		const element = scroller.current;
		if (!element) return;
		const measure = () =>
			grid.setViewport({ top: element.scrollTop, left: element.scrollLeft, width: element.clientWidth, height: element.clientHeight });
		measure();
		grid.element = element;
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		element.addEventListener("scroll", measure, { passive: true });
		return () => {
			observer.disconnect();
			element.removeEventListener("scroll", measure);
			grid.element = undefined;
		};
	}, [grid]);

	useEffect(() => {
		// `hidden` is the last moment a closing tab gives reliably; pagehide is the second try.
		const leave = () => grid.pageEnds();
		const onVisibility = () => document.visibilityState === "hidden" && leave();
		document.addEventListener("visibilitychange", onVisibility);
		window.addEventListener("pagehide", leave);
		return () => {
			document.removeEventListener("visibilitychange", onVisibility);
			window.removeEventListener("pagehide", leave);
		};
	}, [grid]);

	useLayoutEffect(() => {
		if (!scroll) return;
		const element = scroller.current!;
		if ("by" in scroll) element.scrollTop += scroll.by;
		else element.scrollTo({ top: scroll.to.top, left: scroll.to.left, behavior: "instant" });
		grid.scrolled();
	}, [grid, scroll]);

	useEffect(() => {
		// A press elsewhere is not the first one of a double click here, and after a key a new one begins.
		const forget = (event: Event) => {
			if (event.type === "keydown" || !scroller.current?.contains(event.target as Node)) first.current = undefined;
		};
		document.addEventListener("pointerdown", forget, true);
		document.addEventListener("keydown", forget, true);
		return () => {
			document.removeEventListener("pointerdown", forget, true);
			document.removeEventListener("keydown", forget, true);
		};
	}, []);

	const place = (x: number, y: number) => {
		const box = scroller.current!.getBoundingClientRect();
		const { viewport } = grid.state;
		const frozen = offsets[1]!;
		const inView = Math.min(x - box.left, viewport.width - 1);
		const contentX = inView < frozen ? inView : inView + viewport.left;
		const inBody = Math.max(0, Math.min(y - box.top - HEADER_HEIGHT, bodyHeight(viewport) - 1));
		const at = Math.floor((inBody + viewport.top) / ROW_HEIGHT);
		const line = atLine(lines, Math.min(at, lines.total - 1));
		return {
			x: contentX,
			below: at >= lines.total,
			gap: Math.max(0, Math.min(lines.total, Math.round((inBody + viewport.top) / ROW_HEIGHT))),
			cell: { row: line?.row ?? line?.group?.from ?? 0, col: columnAt(offsets, contentX) },
		};
	};

	const follow = () => {
		const now = drag.current;
		if (!now) return;
		const at = place(pointer.current.x, pointer.current.y);
		if (now.kind === "cells" || now.kind === "rows") {
			now.moved ||= Math.hypot(pointer.current.x - now.x, pointer.current.y - now.y) > DRAG_THRESHOLD;
			if (now.moved) grid.dragTo(at.cell);
		} else if (now.kind === "carry") {
			now.moved ||= Math.abs(pointer.current.y - now.from) > DRAG_THRESHOLD;
			if (now.moved) setGap(at.gap);
		} else if (now.kind === "resize") grid.resizeColumn(now.columnId, clampWidth(now.width + pointer.current.x - now.from), false);
		else {
			now.moved ||= Math.abs(pointer.current.x - now.from) > DRAG_THRESHOLD;
			if (now.moved) setDrop(dropIndex(offsets, at.x));
		}
	};

	const begin = (event: MouseEvent, next: Drag) => {
		drag.current = next;
		pointer.current = { x: event.clientX, y: event.clientY };
		scroller.current!.setPointerCapture(pressing.current.pointerId);
		grid.setDragging(true);
	};

	const dragging = useStore(grid.store, (state) => state.dragging);
	const followRef = useRef(follow);
	useLayoutEffect(() => {
		followRef.current = follow;
	});
	// At an edge the grid goes on scrolling while the pointer rests there.
	useEffect(() => {
		if (!dragging) return;
		let frame = requestAnimationFrame(function tick() {
			frame = requestAnimationFrame(tick);
			const now = drag.current;
			if (!now || now.kind === "resize" || !now.moved) return;
			const element = scroller.current!;
			const box = element.getBoundingClientRect();
			const { x, y } = pointer.current;
			const past = (value: number, low: number, high: number) => Math.min(0, value - low - EDGE) + Math.max(0, value - high + EDGE);
			const left =
				now.kind === "rows" || now.kind === "carry" ? 0 : past(x, box.left + (now.kind === "column" ? 0 : GUTTER_WIDTH), box.right);
			const top = now.kind === "column" ? 0 : past(y, box.top + HEADER_HEIGHT, box.bottom - SUMMARY_HEIGHT);
			if (left === 0 && top === 0) return;
			element.scrollBy({ left: left / 3, top: top / 3, behavior: "instant" });
			followRef.current();
		});
		return () => cancelAnimationFrame(frame);
	}, [dragging]);

	/** By the element, which is what was seen there. Undefined where there is no cell of a row. */
	const pressedAt = (target: HTMLElement): Pressed | undefined => {
		const line = target.closest("[data-summary], [data-group]") ? null : target.closest<HTMLElement>("[role=row]");
		const row = line && atLine(lines, Number(line.getAttribute("aria-rowindex")) - 2)?.row;
		if (typeof row !== "number") return undefined;
		const rowId = line!.dataset.row;
		if (target.closest("[data-gutter]")) return { row, rowId, col: 0, part: "gutter" };
		const col = Number(target.closest("[role=gridcell]")?.getAttribute("aria-colindex") ?? Number.NaN) - 2;
		const columnId = columns[col]?.id;
		return columnId === undefined ? undefined : { row, rowId, col, columnId, part: target.closest("[data-cell-check]") ? "check" : "cell" };
	};

	const onTouchTap = (target: HTMLElement) => {
		toOpen.current = target.closest("[data-open-row]") ? target.closest<HTMLElement>("[data-row]")?.dataset.row : undefined;
		if (target instanceof HTMLTextAreaElement || target.closest("[data-group], [data-menu], [data-mark]")) return;
		const field = scroller.current?.querySelector("textarea");
		const blurField = () => {
			if (field && document.activeElement === field) field.blur();
		};
		const header = target.closest<HTMLElement>("[data-column]");
		if (header) {
			const col = columns.findIndex((column) => column.id === header.dataset.column);
			if (col >= 0) {
				grid.press("columns", { row: focus.row, col }, false);
				blurField();
			}
			return;
		}
		const at = pressedAt(target);
		if (!at) return;
		if (at.part === "gutter") {
			grid.press("rows", { row: at.row, rowId: at.rowId, col: focus.col }, false);
			blurField();
			return;
		}
		if (at.part === "check") return grid.toggleAt(at);
		const sel = grid.state.selection;
		const alreadySelected =
			!grid.state.editing &&
			sel.kind === "cells" &&
			sel.lost === undefined &&
			sel.focus.row === at.row &&
			sel.focus.col === at.col &&
			sel.anchor.row === at.row &&
			sel.anchor.col === at.col;
		if (alreadySelected) {
			grid.editPressed(at);
			field?.focus({ preventScroll: true });
			return;
		}
		grid.press("cells", at, false, false);
		blurField();
	};

	const onPointerDown = (event: PointerEvent) => {
		if (event.pointerType === "touch") {
			touchDown.current = {
				pointerId: event.pointerId,
				x: event.clientX,
				y: event.clientY,
				moved: false,
				target: event.target as HTMLElement,
			};
			pressing.current = { pointerId: event.pointerId, waits: false };
			return;
		}
		pressing.current = { pointerId: event.pointerId, waits: event.pointerType === "mouse" };
		if (!pressing.current.waits) onPress(event, false);
	};
	const onMouseDown = (event: MouseEvent) => {
		if (!(event.target instanceof HTMLTextAreaElement)) event.preventDefault();
		if (!pressing.current.waits) return;
		pressing.current.waits = false;
		onPress(event, isSecond(event));
	};
	const onPress = (event: MouseEvent, second: boolean) => {
		const target = event.target as HTMLElement;
		const before = second ? first.current : undefined;
		first.current = undefined;
		toOpen.current = target.closest("[data-open-row]") ? target.closest<HTMLElement>("[data-row]")?.dataset.row : undefined;
		if (event.button !== 0 || target instanceof HTMLTextAreaElement) return;
		const field = scroller.current!.querySelector("textarea")!;
		// Ends a composition the way the browser does, so that its text is not lost.
		if (grid.state.composing) field.blur();
		field.focus({ preventScroll: true });
		// Menus open with the click, and not before an open cell was written.
		if (target.closest("[data-group], [data-menu], [data-mark]")) return;
		const header = target.closest<HTMLElement>("[data-column]");
		if (header) {
			const columnId = header.dataset.column!;
			const col = columns.findIndex((column) => column.id === columnId);
			if (target.closest("[data-resize]")) {
				if (!grid.readOnly && grid.finish("stay"))
					begin(event, { kind: "resize", columnId, from: event.clientX, width: columns[col]!.width });
			} else if (grid.press("columns", { row: focus.row, col }, event.shiftKey) && col > 0 && !event.shiftKey && !grid.readOnly) {
				begin(event, { kind: "column", columnId, from: event.clientX, moved: false });
			}
			return;
		}
		// The pointer is captured for a drag, and then the link would not get its click.
		if ((event.metaKey || event.ctrlKey) && target.closest("a")) return;
		const here = pressedAt(target);
		// A row that was still loading at the first press has no id to go by.
		const at = before?.rowId === undefined ? here : before;
		if (!at) return;
		if (!second || before) first.current = at;
		if (at.part === "gutter") {
			const row = { row: at.row, rowId: at.rowId, col: focus.col };
			const carried =
				here?.part === "gutter" &&
				here.rowId === at.rowId &&
				selection.kind === "rows" &&
				here.row >= range.top &&
				here.row <= range.bottom;
			if (event.shiftKey || !carried) {
				if (!grid.press("rows", row, event.shiftKey)) return;
			} else if (!grid.finish("stay")) return;
			// With Shift, and where nothing can be moved, a drag selects more rows.
			if (event.shiftKey || grid.readOnly) begin(event, { kind: "rows", x: event.clientX, y: event.clientY, moved: false });
			else begin(event, { kind: "carry", from: event.clientY, moved: false, alone: row });
			return;
		}
		if (at.part === "check") return grid.toggleAt(at);
		if (grid.press("cells", at, event.shiftKey, false)) begin(event, { kind: "cells", x: event.clientX, y: event.clientY, moved: false });
	};

	/** By the first press: after a captured one the event no longer names the cell, and another row can lie below the pointer. */
	const onDoubleClick = () => {
		const at = first.current;
		if (at && at.part !== "gutter" && !grid.state.editing) grid.editPressed(at);
	};

	const end = (cancelled: boolean) => {
		const last = drag.current;
		if (!last) return;
		drag.current = undefined;
		// It was a drag, also when the browser counts it as the second click of a double click.
		if ("moved" in last && last.moved) first.current = undefined;
		if (last.kind === "resize") {
			const next = grid.state.resizing?.width;
			grid.resizeColumn(last.columnId, cancelled ? last.width : (next ?? last.width), true);
		}
		if (last.kind === "column" && drop !== null && !cancelled) grid.moveColumn(last.columnId, drop);
		if (last.kind === "carry" && !cancelled) {
			if (last.moved && gap !== null) void grid.moveRows(gap);
			else if (!last.moved) grid.press("rows", last.alone, false);
		}
		setDrop(null);
		setGap(null);
		grid.setDragging(false);
	};

	const onContextMenu = (event: MouseEvent) => {
		if (!menus) return;
		const target = event.target as HTMLElement;
		const point = { getBoundingClientRect: () => new DOMRect(event.clientX, event.clientY, 0, 0) };
		const header = target.closest<HTMLElement>("[data-column]");
		if (grid.state.editing || target.closest("a") || target.closest("[data-group]")) return;
		event.preventDefault();
		if (header) return menus.column(header.dataset.column!, point);
		// From the keyboard it comes from the field, which lies on the cell.
		if (target instanceof HTMLTextAreaElement) return grid.refusesLost() ? undefined : menus.row(target);
		if (!target.closest("[data-row]")) return;
		const { cell } = place(event.clientX, event.clientY);
		const gutter = target.closest("[data-gutter]") !== null;
		const inside =
			!grid.lost && (gutter ? selection.kind === "rows" && cell.row >= range.top && cell.row <= range.bottom : contains(range, cell));
		if (inside || grid.press(gutter ? "rows" : "cells", gutter ? { row: cell.row, col: focus.col } : cell, false, false)) menus.row(point);
	};

	const openRow = useCallback(
		(row: TableRow, clicks: number) => {
			const pressed = clicks > 0 ? toOpen.current : undefined;
			grid.openRow(pressed === undefined || pressed === row.id ? row : grid.query.rows.get().byId(pressed));
		},
		[grid],
	);
	const toggleGroup = useCallback((group: GroupHeader) => grid.toggleGroup(group), [grid]);
	const listId = `${id}-options`;
	const editedColumn = editing && columns.find((column) => column.id === editing.columnId);
	const fileColumn = files && columns.find((column) => column.id === files.columnId);
	const groupId = grid.view?.group?.columnId;
	const field = () => scroller.current?.querySelector("textarea") ?? null;
	const lineSpan = (top: number, bottom: number) => ({ from: lineOfRow(lines, top), to: lineOfRow(lines, bottom) + 1 });
	const shared = { columns, offsets, from: colFrom, to: colTo, width };

	if (columns.length === 0) {
		return (
			<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-page tracking-normal" data-table-grid="">
				<Message title="No column is shown" detail="Choose the visible columns of this view." />
			</div>
		);
	}
	// Also when a row was added meanwhile: alone it would look like the whole table.
	const isAway = away !== undefined && query.status !== "ready" && !wasReady;
	const failed = query.status === "error" ? (query.error?.message ?? "The server refused this view.") : undefined;
	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-page tracking-normal" data-table-grid="">
			{failed && total > 0 && !isAway && (
				<div role="alert" className="flex shrink-0 items-center gap-2 border-b border-line px-2 py-1 text-ui">
					<span className="min-w-0 flex-1 truncate">These rows are not up to date: {failed}</span>
					<Retry onClick={() => grid.retry()} />
				</div>
			)}
			<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
				<div
					ref={scroller}
					// Nobody may write into a row that the message covers.
					inert={isAway}
					role="grid"
					aria-label={label}
					aria-rowcount={lines.total + 1}
					aria-colcount={columns.length + 1}
					aria-multiselectable="true"
					aria-readonly={grid.readOnly || undefined}
					aria-busy={query.status === "loading" || undefined}
					className="relative min-h-0 flex-1 overflow-auto select-none [overflow-anchor:none]"
					onMouseDown={onMouseDown}
					onPointerDown={onPointerDown}
					onPointerMove={(event) => {
						if (touchDown.current && event.pointerId === touchDown.current.pointerId) {
							if (Math.hypot(event.clientX - touchDown.current.x, event.clientY - touchDown.current.y) > DRAG_THRESHOLD) {
								touchDown.current.moved = true;
							}
							return;
						}
						pointer.current = { x: event.clientX, y: event.clientY };
						follow();
					}}
					onPointerUp={(event) => {
						if (touchDown.current && event.pointerId === touchDown.current.pointerId) {
							const tap = touchDown.current;
							touchDown.current = undefined;
							if (!tap.moved) onTouchTap(tap.target);
							return;
						}
						end(false);
					}}
					onPointerCancel={() => {
						touchDown.current = undefined;
						end(true);
					}}
					onDoubleClick={onDoubleClick}
					onContextMenu={onContextMenu}
					onDragOver={(event) => {
						if (!hasFiles(event)) return;
						event.preventDefault();
						const { cell, below } = place(event.clientX, event.clientY);
						const takes = !below && !grid.readOnly && columns[cell.col]?.type === "file" && grid.rowAt(cell.row) !== undefined;
						event.dataTransfer.dropEffect = takes ? "copy" : "none";
						setDropCell(takes ? cell : null);
					}}
					onDragLeave={() => setDropCell(null)}
					onDrop={(event) => {
						setDropCell(null);
						if (!hasFiles(event)) return;
						event.preventDefault();
						const { cell, below } = place(event.clientX, event.clientY);
						if (!below) grid.takeFiles(cell, [...event.dataTransfer.files]);
					}}
				>
					<div
						role="row"
						aria-rowindex={1}
						className="sticky top-0 z-30 flex border-b border-line bg-page"
						style={{ width, height: HEADER_HEIGHT }}
					>
						<div role="presentation" className="sticky left-0 z-10 flex bg-page">
							<div role="columnheader" aria-colindex={1} aria-label="Row number" className="shrink-0" style={{ width: GUTTER_WIDTH }} />
							<HeaderCell
								column={columns[0]!}
								col={0}
								width={offsets[1]! - offsets[0]!}
								selected={range.left === 0 && selection.kind === "columns"}
								onMenu={menus?.column}
							/>
						</div>
						{columns.slice(colFrom, colTo).map((column, i) => {
							const col = colFrom + i;
							return (
								<HeaderCell
									key={column.id}
									column={column}
									col={col}
									left={offsets[col]!}
									width={offsets[col + 1]! - offsets[col]!}
									selected={selection.kind === "columns" && col >= range.left && col <= range.right}
									onMenu={menus?.column}
								/>
							);
						})}
						{drop !== null && <div className="absolute inset-y-0 z-20 w-0.5 bg-accent" style={{ left: offsets[drop]! - 1 }} data-drop="" />}
					</div>
					<div role="rowgroup" className="relative" style={{ width, height: lines.total * ROW_HEIGHT }}>
						{drawn.map((item) =>
							item.group ? (
								<GroupLine
									key={`group ${item.group.key}`}
									group={item.group}
									groupedBy={grid.columnById(groupId)}
									line={item.line}
									onToggle={toggleGroup}
									{...shared}
								/>
							) : (
								<GridRow
									key={item.row}
									row={item.data}
									index={item.row}
									line={item.line}
									idPrefix={id}
									onOpen={openRow}
									caret={item.row === focus.row && !nothing ? focus.col : -1}
									rowSelected={selection.kind === "rows" && !nothing && item.row === focus.row}
									onRowMenu={menus?.row}
									{...shared}
								/>
							),
						)}
						{total > 0 && !nothing && (
							<>
								{cellCount(range) > 1 && (
									<>
										<Highlight
											lines={lineSpan(range.top, range.bottom)}
											left={range.left}
											right={range.right}
											offsets={offsets}
											frozen={false}
										/>
										<Highlight lines={lineSpan(range.top, range.bottom)} left={range.left} right={range.right} offsets={offsets} frozen />
									</>
								)}
								<Highlight
									lines={lineSpan(focus.row, focus.row)}
									left={focus.col}
									right={focus.col}
									offsets={offsets}
									frozen={focus.col === 0}
									caret
								/>
							</>
						)}
						{dropCell && (
							<Highlight
								lines={lineSpan(dropCell.row, dropCell.row)}
								left={dropCell.col}
								right={dropCell.col}
								offsets={offsets}
								frozen={dropCell.col === 0}
								caret
							/>
						)}
						{gap !== null && (
							<div
								className="pointer-events-none absolute left-0 z-20 h-0.5 w-full bg-accent"
								style={{ top: gap * ROW_HEIGHT - 1 }}
								data-row-drop=""
							/>
						)}
						<CellField
							grid={grid}
							offsets={offsets}
							cellId={`${id}-${focus.row}-${focus.col}`}
							listId={listId}
							activeOption={editing && editing.active >= 0 ? `${listId}-${editing.active}` : undefined}
						/>
					</div>
					<div
						role="row"
						aria-rowindex={lines.total + 2}
						className={cn("sticky bottom-0 flex border-t border-line bg-page", short ? "z-0" : "z-30")}
						style={{ width, height: SUMMARY_HEIGHT }}
						data-summary=""
					>
						<div
							role="gridcell"
							aria-colindex={2}
							className="sticky left-0 z-10 flex bg-page pr-2"
							style={{ width: offsets[1], paddingLeft: GUTTER_WIDTH }}
						>
							<SummaryCell column={columns[0]!} summary={summaries[columns[0]!.id]} onMenu={menus?.summary} />
						</div>
						<SummaryCells {...shared} summaries={summaries} onMenu={menus?.summary} />
					</div>
				</div>
				{(total === 0 || isAway) && (
					<div
						className="pointer-events-none absolute inset-x-0 flex *:pointer-events-auto"
						style={{ top: HEADER_HEIGHT, bottom: SUMMARY_HEIGHT }}
					>
						{isAway ? (
							<Message {...away} />
						) : failed ? (
							<Message title="The rows cannot be shown" detail={failed} action={<Retry onClick={() => grid.retry()} />} />
						) : query.status === "loading" ? (
							<Message title="Loading the rows…" />
						) : grid.narrowed ? (
							<Message title="No row matches" detail="The search or the filter leaves nothing to show." />
						) : (
							<Message title="No rows yet" {...(!grid.readOnly && { detail: "Add a row, or paste cells from a spreadsheet." })} />
						)}
					</div>
				)}
			</div>
			{editing && editedColumn && (
				<CellPopover key={editing.columnId} editor={grid} column={editedColumn} editing={editing} anchor={field} listId={listId} />
			)}
			{files && fileColumn && (
				<Popover open onOpenChange={(open) => !open && grid.closeFiles()}>
					<PopoverContent
						anchor={{ getBoundingClientRect: () => grid.rectOf({ kind: "cell", ...files }) ?? field()!.getBoundingClientRect() }}
						finalFocus={false}
						aria-label={`Files in ${fileColumn.name}`}
						className="w-[360px] rounded-md p-1 tracking-normal"
					>
						<FileList cell={{ rowId: files.rowId, column: fileColumn }} value={fileValue ?? undefined} closed={grid.readOnly} />
					</PopoverContent>
				</Popover>
			)}
			{editing && editedColumn && <CellNotes editing={editing} column={editedColumn} authorOf={authorOf} anchor={field} />}
			<StatusLine grid={grid} actions={actions} isAway={isAway} />
		</div>
	);
}
