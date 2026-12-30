/** The page of a row: every field of it, also those the view hides, and its text. Beside the grid or the board, or over it. */
import { sourceOf } from "@pika/docs-text";
import { createStore, type DocumentSession, type Store } from "@pika/documents";
import type {
	CellValue,
	LinkValue,
	OpenRow,
	RefusedEdit,
	RowId,
	RowTextSession,
	TableColumn,
	TableQuery,
	TableSession,
} from "@pika/documents/table";
import { ChevronDown, ChevronUp, ExternalLink, Maximize2, Minimize2, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { cn } from "../../../../components/ui";
import { Button } from "../../../../components/ui/button";
import { Checkbox } from "../../../../components/ui/checkbox";
import { latePart } from "../../../../lib/onDemand";
import { sanitize } from "../../../../nodes/contract";
import { errorText, isComposing, useStore as useSessionStore, useStorePart } from "../../../hooks";
import type { ModeShell } from "../../../mode";
import {
	DiscardQuestion,
	isDeleted,
	type Kept,
	keptComment,
	LeftItem,
	REFUSED_FRAME,
	RefusedCommentNotice,
	useRefusedComments,
} from "../../../OnlyHere";
import { sessionHolderOf } from "../../../sessionHolder";
import { CellView, shownText } from "../CellView";
import { dropCellDraft, type HolderRef, useCellDrafts } from "../cells";
import { isEditable, takesText } from "../columns";
import { useComposing } from "../composing";
import { titleOf } from "../describe";
import { StepsRunning } from "../edit/StepsRunning";
import { sendEdit, takeBack } from "../edit/send";
import { ValueField } from "../edit/ValueField";
import { shorten } from "../edit/value";
import { FileList } from "../files";
import { ICON, INLINE_ICON } from "../icons";
import { MarkButtons, markLook, useRowMarks } from "../marks";
import { tableStore } from "../state";
import { keptEdit } from "./KeptText";
import { keptDraft, LeftWork } from "./LeftWork";
import { RefusedEditNotice } from "./RefusedEdit";
import { closeRowPage, openRowOf, openRowPage, rowBeside, rowPageOf } from "./store";

const PageText = latePart(() => import("./PageText").then((module) => module.default), { name: "The text of the row" });
const IS_MAC = typeof navigator !== "undefined" && /Mac|iP(?:hone|ad)/.test(navigator.platform);
const DELETED = "This row was deleted. Copy your text, or press Escape.";

export interface RowsView {
	readonly query: TableQuery | undefined;
	follow(rowId: RowId): Promise<void>;
}
export interface RowPageFrameProps {
	session: DocumentSession;
	shell: ModeShell;
	/** The grid or board: "next" and "previous" follow its order, and it follows the page. */
	view: RowsView | undefined;
	/** See `RefusedWork`. Always while a page covers the line below the rows. */
	withDrafts?: boolean;
	/** The grid or the board. */
	children: ReactNode;
}

/** Where the canvas is not wider than this, the page has no place beside the rows and covers them. */
const COVERS_PX = 720;

/** Put it around the grid or the board. */
export function RowPageFrame({ session, shell, view, withDrafts, children }: RowPageFrameProps) {
	const { rowId, full } = useStore(rowPageOf(session));
	const { table } = session;
	// Then the canvas lists it in place of the rows. A page that still takes a composition must not move under it.
	const isGone = useStorePart(session.connection, isDeleted);
	const returnTo = useRef<HTMLElement | null>(null);
	const isOpen = rowId !== null && table !== undefined;
	const frame = useRef<HTMLDivElement>(null);
	const [narrow, setNarrow] = useState(false);
	useLayoutEffect(() => {
		const element = frame.current!;
		const measure = () => setNarrow(element.clientWidth > 0 && element.clientWidth <= COVERS_PX);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	const covers = isOpen && (full || narrow);
	useEffect(() => {
		if (rowId !== null) void view?.follow(rowId);
	}, [view, rowId]);
	useLayoutEffect(() => {
		if (!isOpen) return;
		returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		return () => {
			const target = returnTo.current;
			requestAnimationFrame(() => {
				if (document.activeElement === document.body && target?.isConnected) target.focus({ preventScroll: true });
			});
		};
	}, [isOpen]);
	return (
		<div ref={frame} className="relative flex min-h-0 min-w-0 flex-1 flex-col">
			{table && !isGone && (
				<RefusedWork
					session={session}
					table={table}
					readOnly={shell.readOnly || session.readOnly}
					withDrafts={(withDrafts || covers) && !session.readOnly}
				/>
			)}
			<div className="relative flex min-h-0 min-w-0 flex-1" style={shell.notesEdge ? { paddingRight: shell.notesEdge } : undefined}>
				{/* Isolated: the fixed header and column of the grid must not lie over a page that covers them. */}
				<div
					className={cn("isolate flex min-h-0 min-w-0 flex-1 flex-col", Boolean(shell.notesEdge) && !isOpen && "border-r border-line")}
					inert={covers}
					data-table-rows-area=""
				>
					{children}
				</div>
				{isOpen && <Panel session={session} shell={shell} table={table} view={view} rowId={rowId} full={full} narrow={narrow} />}
			</div>
		</div>
	);
}

const NONE: Store<readonly never[]> = createStore<readonly never[]>([]);
/** What the server refused for good is only on this device, so it is said until the owner decides. `withDrafts`: also what did not fit its cell, where no line below the rows says it. */
export function RefusedWork({
	session,
	table,
	readOnly,
	withDrafts = false,
}: {
	session: DocumentSession;
	table: TableSession;
	readOnly: boolean;
	withDrafts?: boolean;
}) {
	const allEdits = useSessionStore<readonly RefusedEdit[]>(table.refusedEdits ?? NONE);
	const comments = useRefusedComments(session);
	const schema = useSessionStore(table.schema);
	const connection = useSessionStore(session.connection);
	const drafts = useCellDrafts(session.holder, schema);
	const draftIds = new Set(drafts.map((d) => d.id));
	const edits = allEdits.filter((e) => !draftIds.has(e.changeId));
	const [asking, setAsking] = useState<{ kept: Kept; discard: () => void }>();
	const list = useRef<HTMLDivElement>(null);
	if (isDeleted(connection)) return <LeftWork session={session} table={table} />;
	const shownDrafts = withDrafts ? drafts : [];
	if (edits.length + comments.length + shownDrafts.length === 0) return null;
	return (
		<div ref={list} tabIndex={-1} className={REFUSED_FRAME} data-only-here="">
			{edits.map((edit) => (
				<RefusedEditNotice
					key={edit.changeId}
					edit={edit}
					schema={schema}
					onDiscard={
						readOnly
							? undefined
							: () => setAsking({ kept: keptEdit(edit, schema), discard: () => table.discardRefusedEdit?.(edit.changeId) })
					}
				/>
			))}
			{comments.map((comment) => (
				<RefusedCommentNotice
					key={comment.id}
					comment={comment}
					onDiscard={
						readOnly
							? undefined
							: () => setAsking({ kept: keptComment(comment), discard: () => session.discardRefusedComment?.(comment.id) })
					}
				/>
			))}
			{shownDrafts.map((draft) => (
				<LeftItem
					key={draft.id}
					item={{ ...keptDraft(draft), label: `Not saved in ${sanitize(draft.column)}: ${sanitize(draft.reason)}` }}
					onDiscard={() => setAsking({ kept: keptDraft(draft), discard: () => dropCellDraft(session.holder, draft) })}
				/>
			))}
			{asking && (
				<DiscardQuestion
					kept={asking.kept}
					onCancel={() => setAsking(undefined)}
					onConfirm={() => {
						setAsking(undefined);
						asking.discard();
						// The button that had the focus is gone.
						requestAnimationFrame(() => {
							if (list.current) return list.current.focus({ preventScroll: true });
							const page = document.querySelector<HTMLElement>("[data-row-page]");
							if (page) return page.focus({ preventScroll: true });
							const { grid, board } = tableStore(session).getState();
							(grid ?? board)?.focus();
						});
					}}
				/>
			)}
		</div>
	);
}

function Panel({
	session,
	shell,
	table,
	view,
	rowId,
	full,
	narrow,
}: {
	session: DocumentSession;
	shell: ModeShell;
	table: TableSession;
	view: RowsView | undefined;
	rowId: RowId;
	full: boolean;
	narrow: boolean;
}) {
	const frame = useRef<HTMLElement>(null);
	const [notice, setNotice] = useState<string>();
	const readOnly = shell.readOnly || session.readOnly;
	useEffect(() => {
		// A change can reveal a filtered-out row asynchronously while the
		// owner is still stepping through cards with the keyboard.
		if (!document.activeElement?.closest("[data-note-card]")) frame.current?.focus({ preventScroll: true });
	}, []);
	const asked = useRef(0);
	const step = async (by: 1 | -1) => {
		const query = view?.query;
		if (!query) return;
		const mine = ++asked.current;
		setNotice(undefined);
		try {
			const next = await rowBeside(table, query, rowId, by);
			if (mine !== asked.current || rowPageOf(session).getState().rowId !== rowId) return;
			if (next === "hidden") setNotice("This row is not in the view, so it has no neighbours there.");
			else if (next === "none") setNotice(by === 1 ? "This is the last row." : "This is the first row.");
			else openRowPage(session, next.rowId);
		} catch (error) {
			setNotice(errorText(error));
		}
	};
	const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
		if (event.defaultPrevented || isComposing(event)) return;
		// A menu or a dialog opened from here is a child in React only.
		if (!event.currentTarget.contains(event.target as Node)) return;
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			closeRowPage(session);
			return;
		}
		const inOpenField = (event.target as Element).matches("[data-value-input=open]");
		if (event.key.toLowerCase() !== "z" || !(IS_MAC ? event.metaKey : event.ctrlKey) || inOpenField || readOnly) return;
		event.preventDefault();
		event.stopPropagation();
		takeBack(table, event.shiftKey ? "redo" : "undo", (text) => {
			setNotice(text);
			return () => setNotice((now) => (now === text ? undefined : now));
		});
	};
	const tool = "w-7 rounded-sm px-0";
	return (
		<aside
			ref={frame}
			tabIndex={-1}
			aria-label="Page of the row"
			className={cn(
				"flex min-h-0 flex-col bg-page outline-none",
				full || narrow ? "absolute inset-0 z-20" : "w-[480px] max-w-[60%] shrink-0 border-l border-line",
			)}
			onKeyDown={onKeyDown}
			// What is used on the page is what a comment is about: a field, or the row.
			onFocus={(event) => {
				if (event.currentTarget.contains(event.target)) rowPageOf(session).setState({ field: fieldOf(event.target) });
			}}
			onPointerDown={(event) => {
				if (event.currentTarget.contains(event.target as Node)) rowPageOf(session).setState({ field: fieldOf(event.target as Element) });
			}}
			data-row-page={rowId}
		>
			<div className="flex h-11 shrink-0 items-center gap-1 border-b border-line px-2" data-page-bar="">
				<Button
					variant="ghost"
					className={tool}
					aria-label="Previous row"
					title="Previous row"
					disabled={!view}
					onClick={() => void step(-1)}
					data-previous-row=""
				>
					<ChevronUp {...ICON} />
				</Button>
				<Button
					variant="ghost"
					className={tool}
					aria-label="Next row"
					title="Next row"
					disabled={!view}
					onClick={() => void step(1)}
					data-next-row=""
				>
					<ChevronDown {...ICON} />
				</Button>
				<span role="status" className="min-w-0 flex-1 truncate px-2 text-meta text-muted" title={notice} data-page-notice="">
					{notice}
				</span>
				<StepsRunning table={table} />
				{!narrow && (
					<Button
						variant="ghost"
						className="gap-1 rounded-sm"
						onClick={() => rowPageOf(session).setState({ full: !full })}
						data-fill-canvas=""
					>
						{full ? <Minimize2 {...INLINE_ICON} /> : <Maximize2 {...INLINE_ICON} />}
						{full ? "To the side" : "Fill"}
					</Button>
				)}
				<Button
					variant="ghost"
					className={tool}
					aria-label="Close the page"
					title="Close (Escape)"
					onClick={() => closeRowPage(session)}
					data-close-row-page=""
				>
					<X {...ICON} />
				</Button>
			</div>
			<RowBody key={rowId} session={session} shell={shell} table={table} rowId={rowId} readOnly={readOnly} say={setNotice} />
		</aside>
	);
}

const fieldOf = (target: Element): string | null => target.closest<HTMLElement>("[data-field]")?.dataset.field ?? null;

type Handle<T> = { value: T } | { failure: string } | undefined;
/** Opened while the component is there, and closed with it. */
function useHandle<T extends { close(): void }>(open: () => T): Handle<T> {
	const [handle, setHandle] = useState<Handle<T>>();
	const latest = useRef(open);
	// A layout effect: its cleanup runs before the shell closes the session.
	useLayoutEffect(() => {
		let value: T;
		try {
			value = latest.current();
		} catch (error) {
			setHandle({ failure: errorText(error) });
			return;
		}
		setHandle({ value });
		return () => value.close();
	}, []);
	return handle;
}

function RowBody({
	session,
	shell,
	table,
	rowId,
	readOnly,
	say,
}: {
	session: DocumentSession;
	shell: ModeShell;
	table: TableSession;
	rowId: RowId;
	readOnly: boolean;
	say: (notice: string) => void;
}) {
	const handle = useHandle<OpenRow>(() => openRowOf(session, rowId));
	if (!handle) return null;
	if ("failure" in handle) return <Trouble>{handle.failure}</Trouble>;
	return <RowContent session={session} shell={shell} table={table} rowId={rowId} readOnly={readOnly} open={handle.value} say={say} />;
}
const Trouble = ({ children }: { children: ReactNode }) => (
	<p role="alert" className="mx-6 my-4 text-talk text-red" data-page-problem="">
		{children}
	</p>
);

function RowContent({
	session,
	shell,
	table,
	rowId,
	readOnly,
	open,
	say,
}: {
	session: DocumentSession;
	shell: ModeShell;
	table: TableSession;
	rowId: RowId;
	readOnly: boolean;
	open: OpenRow;
	say: (notice: string) => void;
}) {
	const row = useSessionStore(open.row);
	const schema = useSessionStore(table.schema);
	const { state } = useSessionStore(session.connection);
	const attempt = useStore(rowPageOf(session), (page) => page.attempt);
	/** What was there before the row was deleted, to read and to copy. */
	const [last, setLast] = useState(row);
	if (row && row !== last) setLast(row);
	const deleted = row === null;
	useEffect(() => {
		rowPageOf(session).setState({ content: row ?? undefined });
	}, [session, row]);
	const selected = useStore(rowPageOf(session), (page) => page.field);
	const marks = useRowMarks(row ?? undefined);
	const isLoaded = row !== undefined;
	const content = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!isLoaded || selected === null) return;
		content.current?.querySelector(`[data-field="${CSS.escape(selected)}"]`)?.scrollIntoView({ block: "nearest" });
	}, [isLoaded, selected]);
	const cells = (row ?? last)?.cells;
	const primary = schema?.columns.find((column) => column.id === schema.primaryColumnId);
	if (row === undefined || !schema || !primary) {
		return (
			<div className="min-h-0 flex-1 overflow-y-auto pb-8">
				<p role="status" className="mx-6 my-4 text-ui text-muted">
					{state === "live" || state === "connecting" ? "Loading the row…" : "This row opens when the connection is back."}
				</p>
				{/* Text that waits on this device can be read without the server. */}
				{state !== "live" && state !== "connecting" && !session.readOnly && (
					<RowText session={session} shell={shell} table={table} rowId={rowId} readOnly waitingOnly />
				)}
			</div>
		);
	}
	const closed = deleted ? DELETED : session.readOnly ? "This is an old version." : readOnly ? "This table is read-only." : undefined;
	const field = (column: TableColumn) => ({
		table,
		documentId: session.id,
		holder: session.holder,
		rowId,
		column,
		value: cells?.[column.id],
		closed,
		say,
		notify: shell.notify,
	});
	const look = (column: TableColumn) => cn(markLook(marks.cell(column.id)), selected === column.id && "inset-ring inset-ring-line-strong");
	return (
		<div ref={content} className="min-h-0 flex-1 overflow-y-auto pb-8" data-row-content="">
			<div className="mx-auto max-w-[760px]">
				{deleted && (
					<p role="alert" className="mx-6 mt-4 rounded-sm bg-red-soft px-3 py-2 text-talk text-red" data-row-deleted="">
						This row was deleted. {cells ? "What was in it can still be read and copied here." : "Its fields are gone."}
					</p>
				)}
				{cells && (
					<>
						<div className={cn("mx-4 mt-4 flex items-start rounded-xs", look(primary))} data-field={primary.id}>
							<FieldValue {...field(primary)} title />
							<MarkButtons mark={marks.cell(primary.id)} of={primary.name} />
							<MarkButtons mark={marks.row} of="the row" />
						</div>
						<dl className="mx-4 mt-2" data-row-fields="">
							{schema.columns
								.filter((column) => column !== primary)
								.map((column) => (
									<div key={column.id} className={cn("flex min-h-7 items-start gap-2 rounded-xs", look(column))} data-field={column.id}>
										<dt className="w-32 shrink-0 truncate px-2 py-1 text-ui text-muted" title={column.name}>
											{column.name}
										</dt>
										<dd className="flex min-w-0 flex-1 items-start">
											<FieldValue {...field(column)} />
											<MarkButtons mark={marks.cell(column.id)} of={column.name} />
										</dd>
									</div>
								))}
						</dl>
					</>
				)}
				<div className="mx-6 mt-4 border-t border-line" />
				{/* Another `attempt` opens the text anew, which sends refused text once more. */}
				<RowText key={attempt} session={session} shell={shell} table={table} rowId={rowId} readOnly={closed !== undefined} />
			</div>
		</div>
	);
}

interface FieldValueProps {
	table: TableSession;
	documentId: string;
	holder?: HolderRef | undefined;
	rowId: RowId;
	column: TableColumn;
	value: CellValue | undefined;
	closed: string | undefined;
	say: (notice: string) => void;
	notify: ModeShell["notify"];
	title?: boolean;
}
function FieldValue({ title = false, say, ...cell }: FieldValueProps) {
	const { table, rowId, column, value, closed } = cell;
	/** The field stays until an input method has committed what it composes. */
	const [composing, setComposing] = useState(false);
	const textClass = title ? "text-heading font-semibold" : "text-ui";
	const isEmpty = value === undefined || value === null;
	const shown =
		column.type === "checkbox" ? null : isEmpty ? (
			<span className="text-subtle">{title ? "Untitled" : closed === undefined && takesText(column) ? "Empty" : "–"}</span>
		) : column.type === "text" ? (
			// A whole text, not the one line of a cell.
			<span className="line-clamp-6 min-w-0 break-words whitespace-pre-wrap">{shownText(column, value)}</span>
		) : column.type === "number" ? (
			<span className="truncate tnum">{shownText(column, value)}</span>
		) : (
			<CellView column={column} value={value} />
		);
	if (column.type === "checkbox") {
		return (
			<span className="flex h-7 items-center px-2">
				<Checkbox
					checked={value === true}
					disabled={closed !== undefined}
					aria-label={column.name}
					className="size-4 rounded-xs"
					onCheckedChange={(checked) => {
						const problem = sendEdit(table, [{ op: "cells.set", rows: [{ rowId, cells: { [column.id]: checked ? true : null } }] }], say);
						if (problem) say(problem);
					}}
				/>
			</span>
		);
	}
	if (column.type === "file") return <FileList cell={{ rowId, column }} value={value} closed={closed !== undefined} />;
	if (!takesText(column) || (closed !== undefined && !composing)) {
		const why = closed === undefined && !isEditable(column) ? "Filled in automatically" : undefined;
		return (
			<div className={cn("flex min-h-7 min-w-0 flex-1 items-start px-2 py-1", textClass)} title={why} data-closed-field={column.id}>
				{shown}
			</div>
		);
	}
	return (
		<>
			<ValueField {...cell} label={column.name} textClass={textClass} onComposing={setComposing}>
				{shown}
			</ValueField>
			{column.type === "link" && !isEmpty && (
				<a
					href={(value as LinkValue).url}
					target="_blank"
					rel="noopener noreferrer"
					aria-label={`Open the link in ${column.name}`}
					title="Open the link"
					className="flex size-7 shrink-0 items-center justify-center rounded-sm text-muted hover:bg-hover hover:text-ink"
				>
					<ExternalLink {...INLINE_ICON} />
				</a>
			)}
		</>
	);
}

interface RowTextProps {
	session: DocumentSession;
	shell: ModeShell;
	table: TableSession;
	rowId: RowId;
	readOnly: boolean;
	waitingOnly?: boolean;
}
/** Opened anew when the text was discarded or put into another row. */
function RowText(props: RowTextProps) {
	const [opened, setOpened] = useState(0);
	const openAnew = useCallback(() => setOpened((before) => before + 1), []);
	return <OpenedText key={opened} {...props} openAnew={openAnew} />;
}
const NOT_OVER: Store<boolean> = createStore(false);
function OpenedText({ openAnew, ...props }: RowTextProps & { openAnew: () => void }) {
	const { session, table, rowId } = props;
	const handle = useHandle<RowTextSession>(() => table.openRowText(rowId));
	const isOver = useSessionStore((handle && "value" in handle && handle.value.isOver) || NOT_OVER);
	// The browser drops what an input method commits when its editor has gone.
	const composing = useComposing(isOver);
	useEffect(() => {
		// Open before the last characters are written, so that they come after what the server has. A deleted table opens nothing.
		if (!isOver || session.connection.get().state === "rejected") return;
		const next = table.openRowText(rowId);
		return () => next.close();
	}, [isOver, session, table, rowId]);
	useEffect(() => {
		if (isOver && !composing) openAnew();
	}, [isOver, composing, openAnew]);
	if (!handle) return null;
	return "failure" in handle ? <Trouble>{handle.failure}</Trouble> : <LiveText {...props} text={handle.value} />;
}

function LiveText({
	session,
	shell,
	readOnly,
	text,
	waitingOnly = false,
}: {
	session: DocumentSession;
	shell: ModeShell;
	readOnly: boolean;
	text: RowTextSession;
	/** Shows nothing while this device has nothing of the page. */
	waitingOnly?: boolean;
}) {
	const { state, unsavedUpdates, error } = useSessionStore(text.connection);
	// Once the text was here it stays, whatever happens to the connection.
	const [here, setHere] = useState(false);
	const [isEmpty, setIsEmpty] = useState(() => sourceOf(text.doc).length === 0);
	useEffect(() => {
		const source = sourceOf(text.doc);
		const look = () => setIsEmpty(source.length === 0);
		look();
		source.observe(look);
		return () => source.unobserve(look);
	}, [text]);
	const { rowId } = text;
	const place = useCallback(() => {
		const row = rowPageOf(session).getState().content;
		const schema = session.table!.schema.get();
		return row?.id === rowId && schema ? `on the page of “${shorten(titleOf(schema, row))}”` : "on the page of a row";
	}, [session, rowId]);
	const isHere = state === "live" || unsavedUpdates > 0;
	if (isHere && !here) setHere(true);
	// Yjs holds back what continues text that is not there, so the page would look empty.
	const isHeldBack = error !== undefined && unsavedUpdates > 0 && text.doc.store.pendingStructs !== null;
	if (waitingOnly && !here && !isHere) return null;
	return (
		<>
			{error && session.readOnly && <Trouble>The text could not be loaded: {sanitize(error.message)}</Trouble>}
			{error && !session.readOnly && (unsavedUpdates > 0 || !readOnly) && (
				<Trouble>
					{error.code === "not_found"
						? "This text was not saved, because the row was deleted."
						: `This text is not saved: ${sanitize(error.message)}`}
				</Trouble>
			)}
			{isHeldBack && (
				<div data-held-back-text="">
					<Trouble>
						What you wrote continues text that is not on this device, so it cannot be shown here. It stays on this device. If the row comes
						back, open its page again.
					</Trouble>
				</div>
			)}
			{session.readOnly && isHere && isEmpty ? (
				<p className="mx-6 my-4 text-talk text-muted" data-no-text="">
					This page had no text in this version.
				</p>
			) : here || isHere ? (
				<div
					className="relative flex [&_.doc-prose]:min-h-[160px] [&_[data-text-view=rich]]:overflow-visible [&_.doc-page]:max-w-none! [&_.doc-page]:px-6! [&_.doc-page]:pt-4! [&_.doc-page]:pb-0!"
					data-row-text=""
				>
					{isEmpty && !readOnly && !error && (
						<span aria-hidden="true" className="pointer-events-none absolute top-4 left-6 text-read text-subtle">
							Write on the page of this row…
						</span>
					)}
					<Suspense fallback={<p className="mx-6 my-4 text-ui text-muted">Opening the text…</p>}>
						<PageText
							table={session.table!}
							text={text}
							shell={shell}
							readOnly={readOnly || error !== undefined}
							holder={sessionHolderOf(session)}
							place={place}
						/>
					</Suspense>
				</div>
			) : (
				!error && (
					<p role="status" className="mx-6 my-4 text-ui text-muted">
						{state === "connecting" ? "Opening the text…" : "The text opens when the connection is back."}
					</p>
				)
			)}
		</>
	);
}
