/** The main area of a table: its views as tabs, the controls of the open one, and its rows. */
import { type ColumnId, placeOfAnchor, type QueryState, type TableSchema, type TableView } from "@pika/documents/table";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable } from "../../../components/ui/pressable";
import { useStore } from "../../hooks";
import type { ModeProps } from "../../mode";
import { type Away, useAway } from "./away";
import { useShellBinding } from "./binding";
import { Board } from "./board";
import { type ColumnDialog, ColumnDialogs, ColumnMenu } from "./ColumnMenu";
import { useComposing } from "./composing";
import { addFiles, FilesProvider } from "./files";
import { Grid, type GridMenus, Message } from "./Grid";
import { MarksProvider } from "./marks";
import { RowMenu, SummaryMenu } from "./menus";
import { isDeleted, openRowPage, RefusedWork, RowPageFrame } from "./page";
import { tableStore, useSchema, useTable, type ViewInput } from "./state";
import { ViewControls } from "./ViewControls";
import { ViewTabs } from "./ViewTabs";

const UNKNOWN = { get: () => undefined, subscribe: () => () => {} };
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function Canvas(props: ModeProps) {
	const { session } = props;
	const supported = useStore<boolean | undefined>(session.table?.supported ?? UNKNOWN);
	const connection = useStore(session.connection);
	const shown = useSchema(session);
	const away = useAway(session);
	const isGone = isDeleted(connection);
	const composing = useComposing(isGone);
	useLayoutEffect(() => {
		tableStore(session).setState({ mounted: true });
		return () => tableStore(session).setState({ mounted: false });
	}, [session]);
	// The shell says it already, and nothing of the rows can be asked for any more. What an input method still writes in a cell or a page comes first.
	if (isGone && session.table && !(composing && shown)) return <RefusedWork session={session} table={session.table} readOnly />;
	if (!shown && away) {
		return (
			<>
				{session.table && <RefusedWork session={session} table={session.table} readOnly withDrafts />}
				<Message {...away} />
			</>
		);
	}
	if (supported === false) return <Message title="This server cannot show tables" detail="It runs an older version." />;
	if (!shown) {
		return connection.state === "rejected" ? (
			<>
				{session.table && <RefusedWork session={session} table={session.table} readOnly withDrafts />}
				<Message title="The table cannot be shown" detail={connection.error?.message ?? "The server refused it."} />
			</>
		) : (
			<Message title="Loading the table…" />
		);
	}
	return <Opened {...props} {...shown} away={away} />;
}

type Menu = { kind: "column" | "summary"; columnId: ColumnId; anchor: Anchor } | { kind: "row"; anchor: Anchor };
type Anchor = Element | { getBoundingClientRect(): DOMRect };

function Opened({ schema, view, away, ...props }: ModeProps & { schema: TableSchema; view: TableView; away: Away | undefined }) {
	const { session, shell } = props;
	const search = useTable(session, (state) => state.search);
	const quickFilter = useTable(session, (state) => state.quickFilter);
	const grid = useTable(session, (state) => state.grid);
	const board = useTable(session, (state) => state.board);
	const chosen = useTable(session, (state) => state.chosen);
	const actions = chosen ? { comment: shell.startComment, ask: shell.askAboutSelection } : undefined;
	const title = useStore(session.summary)?.title || "Table";
	const [menu, setMenu] = useState<Menu>();
	const menuOpen = useRef(false);
	const [dialog, setDialog] = useState<{ columnId: ColumnId; dialog: ColumnDialog }>();
	const previousTotal = useRef<number | undefined>(undefined);
	const count = useStore<QueryState | undefined>(grid?.query.state ?? board?.query?.state ?? UNKNOWN)?.total;
	useLayoutEffect(() => {
		if (!shell.showAllRows && count !== undefined) previousTotal.current = count;
	}, [count, shell.showAllRows]);
	const reviewRows = useMemo(
		() =>
			shell.showAllRows
				? [
						...new Set(
							shell.changes.flatMap(({ proposed, anchor }) => {
								if (!proposed) return [];
								const place = placeOfAnchor(anchor);
								return place && place.kind !== "column" ? [place.rowId] : [];
							}),
						),
					]
				: undefined,
		[shell.changes, shell.showAllRows],
	);
	const input = useMemo(
		(): ViewInput => ({
			...(reviewRows && { reviewRows }),
			timeZone: TIME_ZONE,
			...(search.trim() && { search: search.trim() }),
			...(quickFilter && { quickFilter }),
		}),
		[search, quickFilter, reviewRows],
	);
	const menus = useMemo((): GridMenus => {
		const open = (next: Menu) => {
			menuOpen.current = true;
			setMenu(next);
		};
		return {
			column: (columnId, anchor) => open({ kind: "column", columnId, anchor }),
			summary: (columnId, anchor) => open({ kind: "summary", columnId, anchor }),
			row: (anchor) => open({ kind: "row", anchor }),
		};
	}, []);
	const columnOf = (columnId: ColumnId | undefined) => schema.columns.find((column) => column.id === columnId);
	// A menu says twice that it closes: at the choice, and when the focus leaves it. By then a dialog may have the focus, and keeps it.
	const close = () => {
		if (!menuOpen.current) return;
		menuOpen.current = false;
		setMenu(undefined);
		grid?.focus();
	};
	const column = menu && menu.kind !== "row" ? columnOf(menu.columnId) : undefined;
	const inDialog = columnOf(dialog?.columnId);
	const shown = { ...props, schema, view };
	const root = useShellBinding(props);
	return (
		<MarksProvider shell={shell} shown={!session.readOnly}>
			<FilesProvider session={session} notify={shell.notify}>
				<div ref={root} className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-page tracking-normal" data-table-canvas="">
					<ViewTabs {...shown} />
					<ViewControls {...shown} input={input} />
					<RowPageFrame session={session} shell={shell} view={grid ?? board} withDrafts={view.type !== "table" || shell.readOnly}>
						{view.type === "table" ? (
							<Grid
								table={session.table!}
								documentId={session.id}
								holder={session.holder}
								viewId={view.id}
								input={input}
								readOnly={shell.readOnly}
								away={away}
								notify={(message, tone) => {
									// An open cell that closes with a deleted table is listed with the rest.
									if (!isDeleted(session.connection.get())) shell.notify(message, tone);
								}}
								openRow={(rowId) => openRowPage(session, rowId)}
								addFiles={(cell, files) => void addFiles(session, shell.notify, cell, files)}
								actions={actions}
								label={`${title}, ${view.name}`}
								onReady={(next) => tableStore(session).setState({ grid: next })}
								{...(!shell.readOnly && { menus })}
							/>
						) : view.type === "board" ? (
							<Board
								session={session}
								shell={shell}
								viewId={view.id}
								input={input}
								away={away}
								onReady={(next) => tableStore(session).setState({ board: next })}
							/>
						) : (
							<Message title={`“${view.name}” cannot be shown`} detail="It was made with a newer version." />
						)}
					</RowPageFrame>
					{reviewRows && (
						<div data-changed-rows="" className="flex h-7 shrink-0 items-center gap-2 border-t border-line px-3 text-meta text-subtle">
							{count ?? reviewRows.length} changed {(count ?? reviewRows.length) === 1 ? "row" : "rows"}
							{previousTotal.current !== undefined ? " of " + previousTotal.current : ""}
							<Pressable className="gap-0 text-blue hover:underline" onClick={shell.showAllRows}>
								Show all
							</Pressable>
						</div>
					)}
					{menu && column && menu.kind === "column" && (
						<ColumnMenu
							{...shown}
							column={column}
							anchor={menu.anchor}
							onClose={close}
							onDialog={(next) => setDialog({ columnId: column.id, dialog: next })}
						/>
					)}
					{menu && column && menu.kind === "summary" && <SummaryMenu {...shown} column={column} anchor={menu.anchor} onClose={close} />}
					{menu?.kind === "row" && grid && <RowMenu session={session} grid={grid} actions={actions} anchor={menu.anchor} onClose={close} />}
					{dialog && inDialog && <ColumnDialogs {...shown} column={inDialog} dialog={dialog.dialog} onClose={() => setDialog(undefined)} />}
				</div>
			</FilesProvider>
		</MarksProvider>
	);
}
