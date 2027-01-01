/** One card: the value that names the row, and the columns the view shows, each on a line of its own so that all cards are equally high. */
import type { TableRow } from "@pika/documents/table";
import { Pencil } from "lucide-react";
import { useStore } from "zustand";
import { cn } from "../../../../components/ui";
import { IconButton } from "../../../../components/ui/button";
import { Pressable } from "../../../../components/ui/pressable";
import { CellView, shownText } from "../CellView";
import { ValueField } from "../edit/ValueField";
import { UploadMark } from "../files";
import { INLINE_ICON } from "../icons";
import { MarkButtons, markLook, useRowMarks } from "../marks";
import { hasOptions } from "../options";
import type { BoardController } from "./controller";
import { cardHeight } from "./layout";

export function Card({
	board,
	listKey,
	index,
	row,
	top,
	describedBy,
}: {
	board: BoardController;
	listKey: string;
	index: number;
	row: TableRow | undefined;
	top: number;
	describedBy: string;
}) {
	const primary = useStore(board.store, (state) => state.primary);
	const properties = useStore(board.store, (state) => state.properties);
	const isFocus = useStore(board.store, (state) => row !== undefined && state.focus?.rowId === row.id);
	const isSelected = useStore(board.store, (state) => row !== undefined && state.selected.has(row.id));
	const editing = useStore(board.store, (state) => row !== undefined && state.editing === row.id);
	const carried = useStore(
		board.store,
		(state) => row !== undefined && state.drag?.kind === "cards" && state.drag.cards.some((card) => card.rowId === row.id),
	);
	const marks = useRowMarks(row);
	const height = cardHeight(properties.length);
	if (!row || !primary) return <li className="absolute inset-x-0 rounded-sm bg-hover" style={{ top, height }} data-placeholder="" />;
	const title = board.title(row);
	return (
		<li className="group/card absolute inset-x-0" style={{ top, height }}>
			<Pressable
				type="button"
				tabIndex={isFocus ? 0 : -1}
				aria-pressed={isSelected}
				aria-roledescription="card"
				aria-describedby={describedBy}
				aria-label={title}
				className={cn(
					"block h-full w-full rounded-sm border border-line bg-raised p-2 text-ui outline-none select-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph",
					isSelected ? "border-accent" : "hover:border-line-strong",
					(carried || row.deleted) && "opacity-outgoing",
					markLook(marks.row),
				)}
				data-card={row.id}
				data-list={listKey}
				data-index={index}
			>
				<div
					className={cn(
						"h-5 truncate font-medium",
						marks.any && (marks.any.thread && marks.any.change ? "mr-12" : "mr-6"),
						title === "Untitled" && "text-subtle",
						row.deleted && "line-through",
						editing && "invisible",
					)}
				>
					{hasOptions(primary) ? <CellView column={primary} value={row.cells[primary.id]} /> : title.replaceAll("\n", " ")}
				</div>
				{properties.length > 0 && (
					<dl className="mt-1">
						{properties.map((column) => (
							<div
								key={column.id}
								className={cn("-mx-1 flex h-6 min-w-0 items-center gap-2 rounded-xs px-1", markLook(marks.cell(column.id)))}
								data-property={column.id}
								title={`${column.name}: ${shownText(column, row.cells[column.id] ?? null)}`}
							>
								<dt className="w-20 shrink-0 truncate text-meta text-subtle">{column.name}</dt>
								<dd className="flex min-w-0 flex-1 items-center">
									<CellView column={column} value={row.cells[column.id]} />
									{column.type === "file" && <UploadMark rowId={row.id} columnId={column.id} />}
								</dd>
							</div>
						))}
					</dl>
				)}
			</Pressable>
			{editing ? (
				<div className="absolute inset-x-px top-1" data-card-title="">
					<ValueField
						table={board.table}
						documentId={board.documentId}
						holder={board.holder}
						rowId={row.id}
						column={primary}
						value={row.cells[primary.id]}
						closed={row.deleted ? "This row was deleted. Copy your text, or press Escape." : undefined}
						notify={(message, tone) => (tone === "error" ? board.say(message) : board.notify(message, tone))}
						onClosed={() => board.titleClosed(row.id)}
						onComposing={(composing) => board.setComposing(composing)}
						label={`${primary.name} of the card`}
						autoOpen
					>
						{null}
					</ValueField>
				</div>
			) : (
				<div className="absolute top-1 right-1 flex">
					{!board.readOnly && !row.deleted && (
						<IconButton
							label={`Edit the title of ${title}`}
							title="Edit the title (F2)"
							size="icon-xs"
							tabIndex={-1}
							className="rounded-xs bg-raised text-muted opacity-0 group-hover/card:opacity-100 hover:bg-hover hover:text-ink"
							onClick={() => board.editTitle({ rowId: row.id, key: listKey, index })}
							data-edit-title=""
						>
							<Pencil {...INLINE_ICON} />
						</IconButton>
					)}
					<MarkButtons mark={marks.any} of={title} />
				</div>
			)}
		</li>
	);
}
