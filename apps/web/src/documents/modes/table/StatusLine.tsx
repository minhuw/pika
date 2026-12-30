/** One line below the grid for what is selected, what waits, what runs, and what was refused. It is always there, so nothing jumps; only a message about replaced values can take a second line. */
import { MessageSquarePlus, Plus, Sparkles, TriangleAlert, X } from "lucide-react";
import { type MouseEvent, type ReactNode, useState } from "react";
import { flushSync } from "react-dom";
import { useStore } from "zustand";
import { cn } from "../../../components/ui";
import { Button, IconButton } from "../../../components/ui/button";
import { useCopyFeedback } from "../../../lib/clipboard";
import { tip } from "../../../nodes/chrome/Tooltips";
import { WorkingRing } from "../../../nodes/workspace/status";
import { formatNumber } from "./CellView";
import type { GridController } from "./controller";
import { StepsRunning } from "./edit/StepsRunning";
import { RING_INSIDE } from "./focusRing";
import { INLINE_ICON } from "./icons";
import { waitingText } from "./order";
import { cellCount, rangeCols, rangeOf, rangeRows } from "./selection";

/** Buttons never take the keyboard from the cell. */
export const keepFocus = (event: MouseEvent): void => event.preventDefault();

/** Short enough that the column and the reason stand beside it. */
const START = 24;
const startOf = (text: string): string =>
	text.length > START
		? `${text
				.slice(0, START)
				.replace(/[\uD800-\uDBFF]$/, "")
				.trimEnd()}…`
		: text;

const PARTS = { filter: "Filter", quickFilter: "Quick filter", sort: "Sort", group: "Grouping", summary: "Summary" } as const;

/** The two actions of the shell on the selected cells. One that the viewer may not take is undefined. */
export interface CellActions {
	comment: (() => void) | undefined;
	ask: (() => void) | undefined;
}

/** `isAway`: how many rows there are is not known, and a new one could not be seen. */
export function StatusLine({
	grid,
	actions,
	isAway = false,
}: {
	grid: GridController;
	actions: CellActions | undefined;
	isAway?: boolean;
}) {
	const { waiting, total, ignored } = useStore(grid.store, (state) => state.query);
	const notice = useStore(grid.store, (state) => state.notice);
	const busy = useStore(grid.store, (state) => state.busy);
	const drafts = useStore(grid.store, (state) => state.drafts);
	const newest = drafts.at(-1);
	/** Another one than the newest, until a newer one comes. */
	const [chosen, setChosen] = useState<{ id: string; newest: string }>();
	const draft = (chosen?.newest === newest?.id && drafts.find(({ id }) => id === chosen?.id)) || newest;
	const { copied, copy } = useCopyFeedback();
	const columns = useStore(grid.store, (state) => state.columns);
	const selection = useStore(grid.store, (state) => state.selection);
	const { lost } = selection;
	const ofStep = useStore(grid.store, (state) => state.ofStep);
	/** Why an undo left something is said alone, because a narrow line has no room for both. An action that needs the selection brings the sentence back. */
	const lostText = ofStep ? undefined : lost;
	/** The owner asked for the text that was not saved: it goes before the messages, which come back after it. */
	const [asked, setAsked] = useState(false);
	if (asked && !draft) setAsked(false);
	const isBehind = !asked && (lost !== undefined || notice !== null || busy !== null);
	const range = rangeOf(selection, { rows: total, cols: columns.length });
	const names = ignored.map(({ part, columnId, message }) => {
		const column = grid.table.schema.get()?.columns.find((item) => item.id === columnId);
		return `${PARTS[part]}${column ? ` on ${column.name}` : ""}: ${message}`;
	});
	const cells = total > 0 && !lost ? cellCount(range) : 0;
	const room = busy || notice || lost || draft || names.length > 0 ? ROOM.sentence : waiting.count > 0 ? ROOM.waiting : ROOM.quiet;
	return (
		<div
			className={cn(
				"@container flex min-h-7 shrink-0 flex-wrap items-center gap-x-2 border-t border-line bg-page px-2 text-meta text-muted",
				RING_INSIDE,
			)}
			data-status=""
		>
			{!grid.readOnly && !isAway && (
				<Button
					variant="ghost"
					size="sm"
					className="gap-1"
					onMouseDown={keepFocus}
					onClick={() => {
						grid.insertRow();
						// What is typed next belongs to the new row, also when the keyboard was elsewhere.
						grid.focus();
					}}
				>
					<Plus {...INLINE_ICON} />
					<span className={room.newRow}>New row</span>
				</Button>
			)}
			{(cells > 1 || (cells === 1 && actions)) && (
				<div className={cn("flex shrink-0 items-center gap-1", room.rest)} data-selected-cells="">
					<span
						className={cn("min-w-12 px-1 tnum", room.count)}
						title={`${formatNumber(rangeRows(range))} × ${formatNumber(rangeCols(range))}`}
						data-cell-count=""
					>
						{cells === 1 ? "1 cell" : `${formatNumber(cells)} cells`}
					</span>
					{actions?.comment && (
						<CellAction
							grid={grid}
							name="Comment"
							word={room.word}
							run={actions.comment}
							data-comment-selection=""
							{...tip("Comment on the selection", "doc.comment")}
						>
							<MessageSquarePlus {...INLINE_ICON} />
						</CellAction>
					)}
					{actions?.ask && (
						<CellAction
							grid={grid}
							name="Request change"
							word={room.word}
							run={actions.ask}
							data-ask-selection=""
							{...tip("Ask the agent to change it", "chat.addSelection")}
						>
							<Sparkles {...INLINE_ICON} />
						</CellAction>
					)}
				</div>
			)}
			{waiting.count > 0 && (
				<Button
					variant="ghost"
					size="sm"
					className="gap-2 text-yellow not-disabled:hover:text-yellow"
					onMouseDown={keepFocus}
					onClick={() =>
						void grid.query.apply().catch((error: unknown) => grid.say(error instanceof Error ? error.message : String(error)))
					}
					data-waiting=""
				>
					<span className="size-2 shrink-0 rounded-full bg-yellow-glyph" />
					{waitingText(waiting)}
				</Button>
			)}
			{names.length > 0 && (
				<span className="flex min-w-0 items-center gap-1" title={names.join("\n")} data-ignored="">
					<TriangleAlert {...INLINE_ICON} className="shrink-0" />
					<span className="truncate">{names.length === 1 ? `Not applied. ${names[0]}` : `${names.length} settings are not applied`}</span>
				</span>
			)}
			{/* Where it is narrow, a notice or a text of the owner gets lines of its own. */}
			<span
				role="status"
				className={cn(
					"flex min-w-0 flex-1 items-center gap-1",
					(notice !== null || lostText !== undefined || (draft && !isBehind)) && "@max-[760px]:order-last @max-[760px]:basis-full",
				)}
			>
				{!asked && (
					<>
						{busy && (
							<span className="flex min-w-0 items-center gap-1 text-ink" data-busy="">
								<WorkingRing size={14} />
								<span className="truncate">{busy}…</span>
							</span>
						)}
						{/* Beside the sentence about the selection, except for an undo that takes the selected rows away and keeps some of them. */}
						{notice && (
							<Failed text={notice}>
								<IconButton label="Dismiss" size="icon-xs" onMouseDown={keepFocus} onClick={() => grid.say(null)}>
									<X {...INLINE_ICON} />
								</IconButton>
							</Failed>
						)}
						{lostText && <Failed text={lostText} />}
					</>
				)}
				{draft && (
					<span
						tabIndex={-1}
						className="flex min-h-7 min-w-0 items-center gap-1 rounded-xs outline-none @max-[480px]:flex-wrap focus:inset-ring focus:inset-ring-line-strong"
						// The title leads here, also while a message stands in its place.
						onFocus={() => setAsked(true)}
						onBlur={(event) => !event.currentTarget.contains(event.relatedTarget) && setAsked(false)}
						data-only-here=""
					>
						{!isBehind && (
							<Failed
								text={`${draft.unkept ? "Keep this tab open: this device cannot store the text. " : ""}“${startOf(draft.text)}” in ${draft.column} was not saved: ${draft.reason}`}
								title={`${draft.reason}\n${draft.text}`}
								ownLine
							>
								<Button
									variant="ghost"
									size="sm"
									className="text-ink"
									onMouseDown={keepFocus}
									onClick={() => {
										// Why it cannot be opened is a message.
										setAsked(false);
										void grid.openDraft(draft);
									}}
								>
									Correct it
								</Button>
								<Button
									variant="ghost"
									size="sm"
									onMouseDown={keepFocus}
									onClick={() => void copy(draft.text).then((done) => done || grid.say("The text could not be copied."))}
								>
									{copied ? "Copied" : "Copy text"}
								</Button>
								<Button
									variant="ghost"
									size="sm"
									onMouseDown={keepFocus}
									onClick={() => {
										grid.discardDraft(draft);
										grid.focus();
									}}
								>
									Discard
								</Button>
								{drafts.length > 1 && newest && (
									<Button
										variant="ghost"
										size="sm"
										onMouseDown={keepFocus}
										onClick={() => setChosen({ id: drafts.at(drafts.indexOf(draft) - 1)!.id, newest: newest.id })}
										data-next-text=""
									>
										Next of {drafts.length}
									</Button>
								)}
							</Failed>
						)}
					</span>
				)}
			</span>
			<StepsRunning table={grid.table} />
			{!isAway && (
				<span className={cn("shrink-0 text-subtle tnum", room.rest)}>{total === 1 ? "1 row" : `${formatNumber(total)} rows`}</span>
			)}
		</div>
	);
}

/** Where the line is short the number of cells goes first, then the words, which the tips repeat. How short depends on what else is said. */
interface Room {
	count: string;
	word: string;
	newRow?: string;
	rest?: string;
}
const ROOM: Record<"quiet" | "waiting" | "sentence", Room> = {
	quiet: { count: "@max-[520px]:hidden", word: "@max-[440px]:hidden" },
	waiting: { count: "@max-[680px]:hidden", word: "@max-[600px]:hidden" },
	sentence: { count: "@max-[840px]:hidden", word: "@max-[760px]:hidden" },
};

function CellAction({
	grid,
	name,
	word,
	run,
	children,
	...rest
}: { grid: GridController; name: string; word: string; run: () => void; children: ReactNode } & Record<
	`data-${string}`,
	string | undefined
>) {
	return (
		<Button
			variant="ghost"
			size="sm"
			className="h-6 gap-1"
			aria-label={name}
			onMouseDown={keepFocus}
			onClick={() => {
				// An open cell is written first, and the shell must have heard of its new value.
				let left = false;
				flushSync(() => {
					left = grid.leave();
				});
				if (left) run();
			}}
			{...rest}
		>
			{children}
			<span className={word}>{name}</span>
		</Button>
	);
}

/** `ownLine`: where it is narrow, with what can be done below it. */
function Failed({
	text,
	title = text,
	ownLine = false,
	children,
}: {
	text: string;
	title?: string;
	ownLine?: boolean;
	children?: ReactNode;
}) {
	return (
		<>
			<X {...INLINE_ICON} className="shrink-0 text-red" />
			<span className={cn("truncate text-ink", ownLine && "@max-[480px]:basis-[calc(100%-20px)]")} title={title} data-notice="">
				{text}
			</span>
			{children}
		</>
	);
}
