/** One column: its name and count, its cards as far as they are on screen, and "New". It scrolls on its own. */
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { type KeyboardEvent, useLayoutEffect, useRef } from "react";
import { useStore } from "zustand";
import { cn } from "../../../../components/ui";
import { Button, IconButton } from "../../../../components/ui/button";
import { Pressable } from "../../../../components/ui/pressable";
import { formatNumber, GroupName } from "../CellView";
import { INLINE_ICON } from "../icons";
import { Card } from "./Card";
import type { BoardController } from "./controller";
import { CARD_GAP, COLLAPSED_WIDTH, COLUMN_WIDTH, cardHeight, type List } from "./layout";

export function Column({ board, list, left, describedBy }: { board: BoardController; list: List; left: number; describedBy: string }) {
	const { key, value, count, collapsed, known } = list;
	const scroller = useRef<HTMLDivElement>(null);
	const group = useStore(board.store, (state) => state.group);
	const cards = useStore(board.store, (state) => state.drawn.get(key));
	const pitch = useStore(board.store, (state) => cardHeight(state.properties.length) + CARD_GAP);
	const scroll = useStore(board.store, (state) => state.scroll.get(key));
	const drag = useStore(board.store, (state) => state.drag);
	const over = drag?.kind === "cards" && drag.over.key === key ? drag.over.index : undefined;
	const refused = over !== undefined && board.refusalFor(key) !== undefined;
	const sorted = board.sortedBy !== undefined;
	const name = board.nameOf(list);

	useLayoutEffect(() => {
		const element = scroller.current;
		if (!element || !scroll) return;
		if ("by" in scroll) element.scrollTop += scroll.by;
		else element.scrollTop = scroll.to;
		board.scrolled(key);
	}, [board, key, scroll]);

	if (!group) return null;
	const isTarget = over !== undefined && !refused && (sorted || collapsed);
	const frame = cn("absolute inset-y-4 flex flex-col rounded-md bg-soft", isTarget && "outline-2 outline-accent", refused && "opacity-outgoing");
	const movable = board.canMoveColumn(list);
	const onHeadKey = (event: KeyboardEvent) => {
		if (!movable || !event.altKey || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
		event.preventDefault();
		event.stopPropagation();
		board.stepColumn(key, event.key === "ArrowLeft");
	};
	if (collapsed) {
		return (
			<section aria-label={name} className={frame} style={{ left, width: COLLAPSED_WIDTH }} data-column={key}>
				<Pressable
					aria-expanded={false}
					aria-label={`Open the column ${name}, ${formatNumber(count)}`}
					title={`Open ${name}`}
					className="min-h-0 flex-1 flex-col items-center gap-2 self-stretch rounded-md py-2 text-ui text-muted hover:bg-hover"
					onClick={() => board.toggleList(list)}
					onKeyDown={onHeadKey}
					data-column-head={key}
					data-toggle-column=""
				>
					<ChevronRight {...INLINE_ICON} className="shrink-0" />
					<span className="tnum">{formatNumber(count)}</span>
					<span className="flex min-h-0 max-h-[240px] [writing-mode:vertical-rl]">
						<GroupName column={group} value={value} />
					</span>
				</Pressable>
			</section>
		);
	}
	return (
		<section aria-label={`${name}, ${formatNumber(count)}`} className={frame} style={{ left, width: COLUMN_WIDTH }} data-column={key}>
			<div className={cn("mx-2 mt-1 flex h-7 shrink-0 items-center gap-2 text-ui", movable && "cursor-grab")} data-column-head={key}>
				<h3 className="flex min-w-0 font-medium">
					<GroupName column={group} value={value} />
				</h3>
				<span className="shrink-0 text-meta text-subtle tnum" data-column-count="">
					{formatNumber(count)}
				</span>
				{known && (
					<IconButton
						label={`Fold the column ${name}`}
						title={movable ? "Fold. Alt+Left and Alt+Right move the column" : "Fold"}
						aria-expanded
						aria-keyshortcuts={movable ? "Alt+ArrowLeft Alt+ArrowRight" : undefined}
						size="icon-xs"
						className="ml-auto rounded-xs text-muted hover:bg-hover hover:text-ink"
						onClick={() => board.toggleList(list)}
						onKeyDown={onHeadKey}
						data-toggle-column=""
					>
						<ChevronLeft {...INLINE_ICON} />
					</IconButton>
				)}
			</div>
			<div
				ref={scroller}
				className="mx-2 my-1 min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain [scrollbar-width:none]"
				onScroll={(event) => board.setTop(key, event.currentTarget.scrollTop)}
				data-column-body={key}
			>
				<ul className="relative" style={{ height: Math.max(0, count * pitch) }}>
					{cards?.map(({ index, row }) => (
						<Card
							key={row?.id ?? index}
							board={board}
							listKey={key}
							index={index}
							row={row}
							top={index * pitch}
							describedBy={describedBy}
						/>
					))}
					{over !== undefined && !refused && !sorted && (
						<li
							aria-hidden="true"
							className="pointer-events-none absolute inset-x-0 h-0.5 rounded-full bg-accent"
							style={{ top: Math.max(0, over * pitch - CARD_GAP / 2 - 1) }}
							data-drop-line=""
						/>
					)}
				</ul>
			</div>
			{board.canRegroup && (
				<Button
					variant="ghost"
					className="mx-1 mb-1 shrink-0 justify-start gap-1 rounded-sm"
					onClick={() => board.insertCard(list)}
					data-new-card=""
				>
					<Plus {...INLINE_ICON} />
					New
				</Button>
			)}
		</section>
	);
}
