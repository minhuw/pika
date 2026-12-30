/**
 * A board: the groups of a view beside each other. Click selects a card, with Cmd or Ctrl several, with Shift a run; Enter or a double
 * click opens its page, F2 its title. Space picks the selected cards up, arrows move them, Enter or Space drops them, Escape cancels.
 */
import { columnType } from "@pika/docs-table";
import type { DocumentSession } from "@pika/documents";
import type { TableSession, ViewId } from "@pika/documents/table";
import { TriangleAlert, X } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, type PointerEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { cn } from "../../../../components/ui";
import { Button, IconButton } from "../../../../components/ui/button";
import { DRAG_THRESHOLD, edgeScroll } from "../../../dragging";
import { errorText, isComposing, useStore as useSessionStore } from "../../../hooks";
import type { ModeShell } from "../../../mode";
import type { Away } from "../away";
import { formatNumber } from "../CellView";
import { StepsRunning } from "../edit/StepsRunning";
import { addFiles, type FileCell, hasFiles } from "../files";
import { RING_INSIDE } from "../focusRing";
import { isSecond, Message } from "../Grid";
import { INLINE_ICON } from "../icons";
import { waitingText } from "../order";
import { openRowPage } from "../page/store";
import { Column } from "./Column";
import { BoardController, type BoardOptions, type CardRef, type Gap } from "./controller";
import { COLUMN_CHROME, cardGapAt, gapAt, listAt, listOffsets, listsBetween } from "./layout";

export interface BoardProps {
	session: DocumentSession;
	shell: Pick<ModeShell, "readOnly" | "notify">;
	viewId: ViewId;
	input?: BoardOptions["input"];
	/** Why the cards cannot come now. */
	away?: Away | undefined;
	/** The board that is open, and undefined when it goes. */
	onReady?: (board: BoardController | undefined) => void;
}

export function Board({ session, shell, viewId, input, away, onReady }: BoardProps) {
	const { table } = session;
	const readOnly = shell.readOnly || session.readOnly;
	const [opened, setOpened] = useState<BoardController | { failure: string }>();
	const [attempt, setAttempt] = useState(0);
	const latest = useRef({ input, notify: shell.notify, onReady });
	useLayoutEffect(() => {
		latest.current = { input, notify: shell.notify, onReady };
	});
	useLayoutEffect(() => {
		void attempt;
		if (!table) return setOpened({ failure: "This document is not a table." });
		let board: BoardController;
		try {
			board = new BoardController({
				table,
				documentId: session.id,
				...(session.holder && { holder: session.holder }),
				viewId,
				readOnly,
				...(latest.current.input && { input: latest.current.input }),
				authorOf: (changeId) => session.changes.get().find((change) => change.id === changeId)?.author,
				notify: (message, tone) => latest.current.notify(message, tone),
			});
		} catch (error) {
			setOpened({ failure: errorText(error) });
			return;
		}
		setOpened(board);
		latest.current.onReady?.(board);
		return () => {
			latest.current.onReady?.(undefined);
			board.dispose();
		};
	}, [table, session, viewId, readOnly, attempt]);
	useEffect(() => {
		if (opened instanceof BoardController) opened.setInput(input);
	}, [opened, input]);
	if (!opened) return null;
	if (!(opened instanceof BoardController)) {
		return (
			<Message title="The cards cannot be shown" detail={opened.failure} action={<Retry onClick={() => setAttempt((n) => n + 1)} />} />
		);
	}
	return (
		<BoardView
			board={opened}
			table={opened.table}
			away={away}
			onOpen={(rowId) => openRowPage(session, rowId)}
			onFiles={(cell, files) => void addFiles(session, shell.notify, cell, files)}
		/>
	);
}

const Retry = ({ onClick }: { onClick: () => void }) => (
	<Button variant="outline" onClick={onClick}>
		Try again
	</Button>
);

type OnFiles = (cell: FileCell, files: File[]) => void;

function BoardView({
	board,
	table,
	away,
	onOpen,
	onFiles,
}: {
	board: BoardController;
	table: TableSession;
	away: Away | undefined;
	onOpen: (rowId: string) => void;
	onFiles: OnFiles;
}) {
	const group = useStore(board.store, (state) => state.group);
	const query = useStore(board.store, (state) => state.query);
	if (!group || !query) return <ChooseGroup board={board} table={table} />;
	if (away && !query.groups) return <Message {...away} />;
	if (query.status === "error" && !query.groups)
		return (
			<Message
				title="The cards cannot be shown"
				detail={query.error?.message ?? "The server did not say why."}
				action={<Retry onClick={() => board.retry()} />}
			/>
		);
	const ignored = query.ignored.find((part) => part.part === "group");
	if (ignored) return <Message title={`The cards cannot be grouped by ${group.name}`} detail={ignored.message} />;
	if (!query.groups) return <Message title="Loading the cards…" />;
	return <Columns board={board} onOpen={onOpen} onFiles={onFiles} />;
}

/** A board without a column to group by asks for one. */
function ChooseGroup({ board, table }: { board: BoardController; table: TableSession }) {
	const schema = useSessionStore(table.schema);
	const columns = (schema?.columns ?? []).filter((column) => columnType(column.type).groupable);
	const notice = useStore(board.store, (state) => state.notice);
	const isSelect = (type: string) => type === "select";
	const ordered = [...columns.filter(({ type }) => isSelect(type)), ...columns.filter(({ type }) => !isSelect(type))];
	return (
		<Message
			title="Which column makes the columns of this board?"
			detail={
				columns.length === 0
					? "This table has no column a board can use. Add a select column first."
					: "A select works best: its options become the columns. Columns with several options, links, or files cannot be used."
			}
			action={
				<div className="flex max-w-[480px] flex-wrap justify-center gap-2" data-choose-group="">
					{ordered.map((column) => (
						<Button
							key={column.id}
							variant="outline"
							disabled={board.readOnly}
							onClick={() => board.groupBy(column.id)}
							data-group-by={column.id}
						>
							{column.name}
						</Button>
					))}
					{notice && (
						<p role="alert" className="w-full text-red">
							{notice}
						</p>
					)}
				</div>
			}
		/>
	);
}

type Press = { x: number; y: number; card: CardRef } | { x: number; y: number; column: string };
const IS_MAC = typeof navigator !== "undefined" && /Mac|iP(?:hone|ad)/.test(navigator.platform);
const ARROWS = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" } as const;

const cardOf = (target: EventTarget | null): CardRef | undefined => {
	const element = target instanceof Element ? target.closest<HTMLElement>("[data-card]") : null;
	return element ? { rowId: element.dataset.card!, key: element.dataset.list!, index: Number(element.dataset.index) } : undefined;
};
/** A button inside the board that is not the card itself (edit title, marks, toolbar). */
const controlButton = (target: Element): boolean => {
	const button = target.closest("button");
	return Boolean(button && !button.hasAttribute("data-card"));
};

function Columns({ board, onOpen, onFiles }: { board: BoardController; onOpen: (rowId: string) => void; onFiles: OnFiles }) {
	const helpId = useId();
	const root = useRef<HTMLDivElement>(null);
	const ghost = useRef<HTMLDivElement>(null);
	const press = useRef<Press | undefined>(undefined);
	const pointer = useRef({ x: 0, y: 0 });
	/** Under the first press of a click or double click: the second one means the same card, whatever has moved below the pointer. */
	const first = useRef<{ card: CardRef | undefined } | undefined>(undefined);
	/** The browser's focus is on the board, also while the card that had it is drawn anew. */
	const owns = useRef(false);
	const lists = useStore(board.store, (state) => state.lists);
	const left = useStore(board.store, (state) => state.left);
	const width = useStore(board.store, (state) => state.width);
	const across = useStore(board.store, (state) => state.across);
	const focus = useStore(board.store, (state) => state.focus);
	const drawn = useStore(board.store, (state) => state.drawn);
	const editing = useStore(board.store, (state) => state.editing);
	const drag = useStore(board.store, (state) => state.drag);
	const said = useStore(board.store, (state) => state.said);
	const offsets = listOffsets(lists);
	const shown = listsBetween(offsets, left, width);

	useLayoutEffect(() => {
		const element = root.current!;
		const measure = () => board.setSize(element.clientWidth, Math.max(0, element.clientHeight - COLUMN_CHROME));
		measure();
		board.element = element;
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => {
			observer.disconnect();
			board.element = undefined;
		};
	}, [board]);
	useLayoutEffect(() => {
		if (across === undefined) return;
		root.current!.scrollLeft = across;
		board.scrolledAcross();
	}, [board, across]);
	useEffect(() => {
		const outside = (event: Event) => {
			owns.current = root.current?.contains(event.target as Node) ?? false;
		};
		// Presses elsewhere as well: none of them is the first one of a double click on a card.
		const pressed = (event: globalThis.MouseEvent) => {
			if (isSecond(event) && first.current) return;
			const target = event.target as Element;
			first.current = {
				card: root.current?.contains(target) && !target.closest("textarea") && !controlButton(target) ? cardOf(target) : undefined,
			};
		};
		// After a key a new one begins.
		const forget = () => {
			first.current = undefined;
		};
		document.addEventListener("mousedown", pressed, true);
		document.addEventListener("keydown", forget, true);
		document.addEventListener("focusin", outside);
		document.addEventListener("pointerdown", outside);
		return () => {
			document.removeEventListener("mousedown", pressed, true);
			document.removeEventListener("keydown", forget, true);
			document.removeEventListener("focusin", outside);
			document.removeEventListener("pointerdown", outside);
		};
	}, []);
	useLayoutEffect(() => {
		void drawn;
		if (!owns.current || editing !== undefined) return;
		const now = document.activeElement;
		// The focused card is gone: the arrow keys must still reach the board.
		if (!focus) return now === document.body ? root.current?.focus({ preventScroll: true }) : undefined;
		if (now !== document.body && now !== root.current && !now?.matches("[data-card]")) return;
		root.current?.querySelector<HTMLElement>(`[data-card="${CSS.escape(focus.rowId)}"]`)?.focus({ preventScroll: true });
	}, [focus, drawn, editing]);

	/** The property of a card that takes files. */
	const fileCellAt = (target: EventTarget): FileCell | undefined => {
		const card = cardOf(target);
		const name = (target as Element).closest<HTMLElement>("[data-property]")?.dataset.property;
		const column = board.state.properties.find((item) => item.id === name);
		return card && column?.type === "file" && !board.readOnly ? { rowId: card.rowId, column } : undefined;
	};
	const gapUnder = (x: number, y: number): Gap | undefined => {
		const element = root.current!;
		const box = element.getBoundingClientRect();
		const { lists: now } = board.state;
		const list = now[listAt(listOffsets(now), x - box.left + element.scrollLeft)];
		if (!list) return undefined;
		const body = element.querySelector<HTMLElement>(`[data-column-body="${CSS.escape(list.key)}"]`);
		if (!body) return { key: list.key, index: list.count };
		return { key: list.key, index: cardGapAt(y - body.getBoundingClientRect().top + body.scrollTop, board.pitch, list.count) };
	};
	const follow = () => {
		const { x, y } = pointer.current;
		if (ghost.current) ghost.current.style.transform = `translate(${x + 8}px, ${y + 8}px)`;
		const now = board.state.drag;
		const element = root.current!;
		if (now?.kind === "column")
			board.dragColumn(now.key, gapAt(listOffsets(board.state.lists), x - element.getBoundingClientRect().left + element.scrollLeft));
		else if (now) {
			const gap = gapUnder(x, y);
			if (gap) board.dragOver(gap);
		}
	};
	const followRef = useRef(follow);
	useLayoutEffect(() => {
		followRef.current = follow;
	});
	const byPointer = drag !== undefined && (drag.kind === "column" || drag.by === "pointer");
	useLayoutEffect(() => {
		if (byPointer) followRef.current();
	}, [byPointer]);
	useEffect(() => {
		if (!byPointer) return;
		// At an edge the board goes on scrolling while the pointer rests there.
		let frame = requestAnimationFrame(function tick() {
			frame = requestAnimationFrame(tick);
			const element = root.current!;
			const { x, y } = pointer.current;
			const box = element.getBoundingClientRect();
			const sideways = edgeScroll(x, box.left, box.right);
			const now = board.state.drag;
			const body = now?.kind === "cards" ? element.querySelector<HTMLElement>(`[data-column-body="${CSS.escape(now.over.key)}"]`) : null;
			const area = body?.getBoundingClientRect();
			const down = area ? edgeScroll(y, area.top, area.bottom) : 0;
			if (sideways !== 0) element.scrollLeft += sideways;
			if (body && down !== 0) body.scrollTop += down;
			if (sideways !== 0 || down !== 0) followRef.current();
		});
		const onKey = (event: globalThis.KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			press.current = undefined;
			board.cancelDrag();
		};
		window.addEventListener("keydown", onKey, true);
		return () => {
			cancelAnimationFrame(frame);
			window.removeEventListener("keydown", onKey, true);
		};
	}, [board, byPointer]);

	const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
		const target = event.target as Element;
		// A finger scrolls.
		if (event.button !== 0 || event.pointerType === "touch" || target.closest("textarea") || controlButton(target)) return;
		const card = cardOf(target);
		const head = target.closest<HTMLElement>("[data-column-head]");
		const at = { x: event.clientX, y: event.clientY };
		if (card) press.current = { ...at, card };
		else if (head) {
			const list = board.list(head.dataset.columnHead!);
			if (list && board.canMoveColumn(list)) press.current = { ...at, column: list.key };
		}
	};
	const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
		pointer.current = { x: event.clientX, y: event.clientY };
		const now = press.current;
		if (!now) return;
		if (!board.state.drag) {
			if (Math.hypot(event.clientX - now.x, event.clientY - now.y) <= DRAG_THRESHOLD) return;
			event.currentTarget.setPointerCapture(event.pointerId);
			if ("column" in now)
				board.dragColumn(
					now.column,
					lists.findIndex((list) => list.key === now.column),
				);
			else if (!board.pickUp(board.locate(now.card.rowId) ?? now.card, "pointer")) {
				press.current = undefined;
				return;
			}
		}
		follow();
	};
	const onPointerUp = () => {
		const now = press.current;
		press.current = undefined;
		const { drag: carried } = board.state;
		if (!now || !carried) return;
		// Not a click, also when the browser counts it as the second one of a double click.
		first.current = undefined;
		if (carried.kind === "column") board.dropColumn();
		else void board.drop();
	};
	/** The card of the first press, where it is now, for the second click of a double click. */
	const again = (event: MouseEvent, under: CardRef): CardRef | undefined => {
		if (!isSecond(event) || !first.current) return under;
		const { card } = first.current;
		return card && (board.locate(card.rowId) ?? card);
	};
	const onClick = (event: MouseEvent) => {
		const target = event.target as Element;
		const under = cardOf(target);
		const card = under && again(event, under);
		if (!card) return;
		const several = event.metaKey || event.ctrlKey;
		// That follows the link.
		if (several && target.closest("a")) return;
		board.select(card, event.shiftKey ? "range" : several ? "toggle" : "only", false);
	};
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const target = event.target as Element;
		if (isComposing(event) || target.closest("textarea")) return;
		const mod = IS_MAC ? event.metaKey : event.ctrlKey;
		const { key } = event;
		const take = () => {
			event.preventDefault();
			event.stopPropagation();
		};
		if (mod && key.toLowerCase() === "z") {
			take();
			board.takeBack(event.shiftKey ? "redo" : "undo");
			return;
		}
		if (mod || event.altKey || controlButton(target)) return;
		const arrow = key in ARROWS ? ARROWS[key as keyof typeof ARROWS] : undefined;
		const { drag: carried, focus: card } = board.state;
		if (carried) {
			take();
			if (arrow) board.carry(arrow);
			else if (key === "Enter" || key === " ") void board.drop();
			else if (key === "Escape") board.cancelDrag();
			return;
		}
		if (arrow) board.move(arrow, event.shiftKey);
		else if (key === "Home" || key === "End") board.move(key === "Home" ? "first" : "last", event.shiftKey);
		else if (key === "Escape" && (board.state.selected.size > 1 || board.state.notice)) board.clearSelection();
		else if (!card) return;
		else if (key === "Enter") onOpen(card.rowId);
		else if (key === "F2") board.editTitle();
		else if (key === " ") board.pickUp(card, "keyboard");
		else return;
		take();
	};
	const carried = drag?.kind === "cards" && drag.by === "pointer" ? drag : undefined;
	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-page" data-board="">
			<div
				ref={root}
				role="group"
				aria-label="Board"
				tabIndex={focus ? -1 : 0}
				className="relative min-h-0 flex-1 overflow-x-auto overflow-y-hidden outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph"
				onScroll={(event) => event.target === event.currentTarget && board.setLeft(event.currentTarget.scrollLeft)}
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={onPointerUp}
				onPointerCancel={() => {
					press.current = undefined;
					board.cancelDrag();
				}}
				onDragStart={(event) => event.preventDefault()}
				onDragOver={(event) => {
					if (!hasFiles(event)) return;
					event.preventDefault();
					event.dataTransfer.dropEffect = fileCellAt(event.target) ? "copy" : "none";
				}}
				onDrop={(event) => {
					if (!hasFiles(event)) return;
					event.preventDefault();
					const cell = fileCellAt(event.target);
					if (cell) onFiles(cell, [...event.dataTransfer.files]);
				}}
				onClick={onClick}
				onDoubleClick={(event) => {
					if ((event.target as Element).closest("textarea") || controlButton(event.target as Element)) return;
					const card = first.current ? first.current.card : cardOf(event.target);
					if (card) onOpen(card.rowId);
				}}
				onKeyDown={onKeyDown}
				onBlur={(event) => {
					const carrying = board.state.drag?.kind === "cards" && board.state.drag.by === "keyboard";
					if (carrying && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) board.cancelDrag();
				}}
				data-board-columns=""
			>
				<div className="relative h-full" style={{ width: offsets.at(-1)! + 4 }}>
					{lists.map((list, i) =>
						(i >= shown.from - 1 && i < shown.to + 1) || focus?.key === list.key ? (
							<Column key={list.key} board={board} list={list} left={offsets[i]!} describedBy={helpId} />
						) : null,
					)}
					{drag?.kind === "column" && (
						<div
							aria-hidden="true"
							className="absolute inset-y-4 w-0.5 rounded-full bg-accent"
							style={{ left: offsets[drag.gap]! - 7 }}
							data-column-line=""
						/>
					)}
				</div>
			</div>
			<p id={helpId} hidden>
				Enter opens the row. F2 edits the title. Space picks the card up: then arrow keys move it, Enter drops it, and Escape cancels.
			</p>
			<p aria-live="assertive" className="sr-only" data-announcement="">
				{said}
			</p>
			{carried && (
				<div
					ref={ghost}
					className="pointer-events-none fixed top-0 left-0 z-50 max-w-[240px] rounded-sm border border-line-strong bg-float px-2 py-1 text-ui shadow-float"
					data-ghost=""
				>
					<span className="block truncate font-medium">
						{carried.cards.length > 1 ? `${formatNumber(carried.cards.length)} cards` : board.title(board.state.focusRow)}
					</span>
					{board.refusalFor(carried.over.key) && <span className="block text-meta text-red">Cannot be put here</span>}
				</div>
			)}
			<BoardStatus board={board} />
		</div>
	);
}

/** One line for what waits, what was refused, and what is selected. It is always there, so nothing jumps. */
function BoardStatus({ board }: { board: BoardController }) {
	const query = useStore(board.store, (state) => state.query);
	const notice = useStore(board.store, (state) => state.notice);
	const selected = useStore(board.store, (state) => state.selected.size);
	const carrying = useStore(board.store, (state) => state.drag?.kind === "cards" && state.drag.by === "keyboard");
	const idle = useStore(board.store, (state) => !state.drag && state.editing === undefined);
	if (!query) return null;
	const { waiting, total, ignored } = query;
	return (
		<div
			className={cn(
				"@container flex min-h-7 shrink-0 items-center gap-2 border-t border-line bg-page px-2 text-meta text-muted",
				RING_INSIDE,
			)}
			data-board-status=""
		>
			{waiting.count > 0 && (
				<Button
					variant="ghost"
					size="sm"
					className="gap-2 text-yellow not-disabled:hover:text-yellow"
					onClick={() => board.apply()}
					data-waiting=""
				>
					<span className="size-2 shrink-0 rounded-full bg-yellow-glyph" />
					{waitingText(waiting)}
				</Button>
			)}
			{ignored.length > 0 && (
				<span className="flex min-w-0 items-center gap-1" title={ignored.map(({ message }) => message).join("\n")} data-ignored="">
					<TriangleAlert {...INLINE_ICON} className="shrink-0" />
					<span className="truncate">
						{ignored.length === 1 ? `Not applied: ${ignored[0]!.message}` : `${ignored.length} settings are not applied`}
					</span>
				</span>
			)}
			<span role="status" className="flex min-w-0 flex-1 items-center gap-1">
				{notice && (
					<>
						<X {...INLINE_ICON} className="shrink-0 text-red" />
						<span className="truncate text-ink" title={notice} data-notice="">
							{notice}
						</span>
						<IconButton label="Dismiss" size="icon-xs" onClick={() => board.say(undefined)}>
							<X {...INLINE_ICON} />
						</IconButton>
					</>
				)}
			</span>
			<StepsRunning table={board.table} />
			{carrying ? (
				<span className="shrink-0 text-ink">Arrow keys move, Enter drops, Escape cancels</span>
			) : (
				selected > 0 &&
				idle &&
				!board.readOnly && <span className="shrink-0 text-subtle">Space moves the {selected > 1 ? "cards" : "card"}</span>
			)}
			{selected > 1 && <span className="shrink-0 tnum">{formatNumber(selected)} selected</span>}
			<span className="shrink-0 text-subtle tnum">{total === 1 ? "1 card" : `${formatNumber(total)} cards`}</span>
		</div>
	);
}
