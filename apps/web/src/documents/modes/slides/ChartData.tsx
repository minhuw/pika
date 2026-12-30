import { bounds, type ChartElement, chartProblems, chartValue, deleteEntry, insertEntry, patchEntry } from "@pika/docs-slides";
import type { DocumentSession } from "@pika/documents";
import { Plus, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useStore as useZustand } from "zustand";
import { uiIcon } from "../../../components/icons";
import { cn } from "../../../components/ui";
import { IconButton } from "../../../components/ui/button";
import { Input } from "../../../components/ui/input";
import { useField } from "../../../lib/useField";
import { tip } from "../../../nodes/chrome/Tooltips";
import { useComposition } from "../../hooks";
import { sessionHolderOf, sessionPlaceOf } from "../../sessionHolder";
import { Tool } from "./controls";
import type { SlidesView } from "./view";

/** Less than this is too small to work in. */
const MIN = { w: 256, h: 160 };
const MAX = { w: 460, h: 320, dock: 240 };
const GAP = 12;
/** Below the format bar, and above the zoom. */
const TOP = 56;
const ZOOM = 48;

interface Room {
	w: number;
	h: number;
	/** Above and below the slide. */
	padding: number;
}
type Place = { dock: true; maxHeight: number } | { dock: false; left: boolean; above: boolean; maxWidth: number; maxHeight: number };

/**
 * Where the grid goes: to the side where the chart is not, or below or above it, and docked under the canvas when
 * neither has room. It is worked out for the canvas without the dock, so that docking cannot change the answer.
 */
function placeOf(el: ChartElement, size: { w: number; h: number }, zoom: number | "fit", margin: number, room: Room): Place {
	const scale =
		zoom === "fit" ? Math.max(0.1, Math.min((room.w - 2 * margin - 2) / size.w, (room.h - 2 * room.padding - 2) / size.h)) : zoom;
	const dock = { dock: true, maxHeight: Math.min(MAX.dock, Math.max(MIN.h, room.h * 0.4)) } as const;
	// A slide that is larger than the canvas moves under the grid when it is scrolled.
	if (size.w * scale > room.w || size.h * scale > room.h) return dock;
	const box = bounds(el);
	const x = (room.w - size.w * scale) / 2 + box.x * scale;
	const y = (room.h - size.h * scale) / 2 + box.y * scale;
	const left = el.x + el.w / 2 > size.w / 2 + 1;
	const above = el.y > size.h * 0.4;
	const beside = (left ? x : room.w - x - box.w * scale) - 2 * GAP;
	const over = above ? y - TOP - GAP : room.h - y - box.h * scale - GAP - (left ? ZOOM : GAP);
	const tall = Math.min(MAX.h, room.h * 0.45);
	if (beside >= MIN.w && tall >= MIN.h) return { dock: false, left, above, maxWidth: Math.min(MAX.w, beside), maxHeight: tall };
	if (over >= MIN.h) return { dock: false, left, above, maxWidth: Math.min(MAX.w, room.w - 2 * GAP), maxHeight: Math.min(MAX.h, over) };
	return dock;
}

/** The numbers behind a chart. A cell is written when it is left, so that half a number never moves a bar. */
export function ChartData({ view, el }: { view: SlidesView; el: ChartElement }) {
	const scatter = el.chart === "scatter";
	const problems = chartProblems(el);
	const { deck, zoom, margin } = useZustand(view.store);
	const frame = useRef<HTMLElement>(null);
	const [room, setRoom] = useState<Room | null>(null);
	const place = room && placeOf(el, deck!.size, zoom, margin, room);
	useLayoutEffect(() => {
		const stage = frame.current!.parentElement!;
		const column = stage.parentElement!;
		const notes = column.querySelector<HTMLElement>("[data-slide-notes]");
		const measure = () => {
			const slide = stage.querySelector("[data-slide-scroller] > div")!;
			setRoom({
				w: column.clientWidth,
				h: column.clientHeight - (notes?.offsetHeight ?? 0),
				padding: Number.parseFloat(getComputedStyle(slide).paddingTop) || 0,
			});
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(column);
		if (notes) observer.observe(notes);
		return () => observer.disconnect();
	}, []);
	// Docked, it lies over room that the canvas gives up. It stays the same element, so a cell keeps the focus when it moves.
	useLayoutEffect(() => {
		const dock = frame.current!.parentElement!.parentElement!.querySelector<HTMLElement>("[data-chart-dock]");
		if (dock) dock.style.height = place?.dock ? `${frame.current!.offsetHeight}px` : "";
	});
	useLayoutEffect(() => {
		const dock = frame.current!.parentElement!.parentElement!.querySelector<HTMLElement>("[data-chart-dock]");
		return () => void dock?.style.removeProperty("height");
	}, []);
	const close = () => {
		view.set({ dataOpen: false });
		view.focus();
	};
	/** Runs `edit` while the chart still has what the cell is for. The document answers for the rest. */
	const write = (part: "cats" | "series", id: string, edit: (maps: Maps) => void, cat?: string): string | undefined => {
		let isThere = false;
		try {
			view.editChart(el.id, (maps) => {
				isThere = maps[part].has(id) && (cat === undefined || maps.cats.has(cat));
				if (isThere) edit(maps);
			});
		} catch {
			return "the chart was deleted";
		}
		return isThere ? undefined : `this ${part === "series" ? "series" : "row"} was deleted`;
	};
	const setValue = (series: string, cat: string, text: string): string | undefined => {
		const problem = notANumber(text);
		if (problem) return problem;
		const number = numberIn(text);
		return write(
			"series",
			series,
			({ vals }) => (number === null ? vals.delete(`${series}:${cat}`) : vals.set(`${series}:${cat}`, number)),
			cat,
		);
	};
	/** Cells copied from a spreadsheet fill the grid from here on, adding rows and series where it is too small. */
	const paste = (event: React.ClipboardEvent, row: number, col: number): void => {
		const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n").replace(/\n$/, "");
		if (!/[\t\n]/.test(text)) return;
		event.preventDefault();
		const grid = text.split("\n").map((line) => line.split("\t"));
		view.editChart(el.id, ({ cats, series, vals }) => {
			const catIds = el.cats.map((cat) => cat.id);
			const seriesIds = el.series.map((entry) => entry.id);
			grid.forEach((cells, r) => {
				cells.forEach((cell, c) => {
					const at = row + r;
					const to = col + c;
					while (at >= 0 && catIds.length <= at) catIds.push(insertEntry(cats, "k_", undefined, { label: "" }));
					while (to >= 0 && seriesIds.length <= to)
						seriesIds.push(insertEntry(series, "d_", undefined, { name: `Series ${seriesIds.length + 1}`, color: null }));
					if (at === -1 && to === -1) return;
					if (at === -1) patchEntry(series, seriesIds[to]!, { name: cell.trim() });
					else if (to === -1) patchEntry(cats, catIds[at]!, { label: cell.trim() });
					else {
						const value = Number(cell.trim().replace(/,/g, ""));
						if (cell.trim() !== "" && Number.isFinite(value)) vals.set(`${seriesIds[to]}:${catIds[at]}`, value);
						else vals.delete(`${seriesIds[to]}:${catIds[at]}`);
					}
				});
			});
		});
	};
	return (
		<section
			ref={frame}
			aria-label="Chart data"
			className={cn(
				// The name of the surface also tells the bar at the selection to stay off it.
				"absolute z-10 flex flex-col surface-popover",
				place?.dock
					? "inset-x-0 top-full rounded-none border-x-0 border-b-0 border-line bg-page shadow-none"
					: ["w-max", place?.left ? "left-3" : "right-3", place?.above ? "top-14" : place?.left ? "bottom-12" : "bottom-3"].join(" "),
			)}
			style={place ? { maxHeight: place.maxHeight, ...(place.dock ? {} : { maxWidth: place.maxWidth }) } : { visibility: "hidden" }}
			onKeyDown={(event) => {
				if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
				if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
					event.preventDefault();
					if (event.shiftKey) view.undo.redo();
					else view.undo.undo();
				} else if (event.key === "Escape") {
					event.preventDefault();
					close();
				}
			}}
			data-chart-grid={place?.dock ? "docked" : "floating"}
		>
			<header className="flex shrink-0 items-center gap-1 pt-1 pr-1 pl-4 text-meta text-subtle">
				<span className="flex-1">Chart data</span>
				<Tool label="Close" icon={X} onClick={close} />
			</header>
			<div className="min-h-0 overflow-auto px-2.5 pt-1 pb-2">
				{/* Two charts can have cells of the same ids. */}
				<table key={el.id} className="border-collapse text-ui">
					<thead>
						<tr>
							<th className="px-1.5 text-left text-meta font-normal text-subtle">{scatter ? "x" : ""}</th>
							{el.series.map((series, c) => (
								<th key={series.id} className="p-0 font-medium">
									<div className="flex items-center">
										<Cell
											label={`Name of series ${c + 1}`}
											end
											session={view.session}
											of={`chart:${el.id}:series:${series.id}`}
											value={series.name}
											onCommit={(name) => write("series", series.id, (maps) => patchEntry(maps.series, series.id, { name }))}
											onPaste={(event) => paste(event, -1, c)}
										/>
										{el.series.length > 1 && (
											<Remove
												label={`Delete series ${series.name}`}
												onClick={() => view.editChart(el.id, (_, map) => deleteEntry(map, "series", series.id))}
											/>
										)}
									</div>
								</th>
							))}
							<th>
								<Tool
									label="Add a series"
									icon={Plus}
									onClick={() =>
										view.editChart(el.id, (maps) =>
											insertEntry(maps.series, "d_", undefined, { name: `Series ${el.series.length + 1}`, color: null }),
										)
									}
								/>
							</th>
						</tr>
					</thead>
					<tbody>
						{el.cats.map((cat, r) => (
							<tr key={cat.id}>
								<th className="p-0 font-normal">
									<div className="flex">
										<Cell
											label={`Category ${r + 1}`}
											session={view.session}
											of={`chart:${el.id}:cat:${cat.id}`}
											value={cat.label}
											onCommit={(label) => write("cats", cat.id, (maps) => patchEntry(maps.cats, cat.id, { label }))}
											onPaste={(event) => paste(event, r, -1)}
										/>
									</div>
								</th>
								{el.series.map((series, c) => (
									<td key={series.id} className="p-0">
										{/* The numbers end where the name does, before the button beside it. */}
										<div className={cn("flex", el.series.length > 1 && "pr-6")}>
											<Cell
												label={`${series.name}, ${cat.label}`}
												numeric
												session={view.session}
												of={`chart:${el.id}:value:${series.id}:${cat.id}`}
												value={String(chartValue(el, c, r) ?? "")}
												onCommit={(text) => setValue(series.id, cat.id, text)}
												onPaste={(event) => paste(event, r, c)}
											/>
										</div>
									</td>
								))}
								<td>
									{el.cats.length > 1 && (
										<Remove
											label={`Delete ${cat.label}`}
											onClick={() => view.editChart(el.id, (_, map) => deleteEntry(map, "cats", cat.id))}
										/>
									)}
								</td>
							</tr>
						))}
					</tbody>
				</table>
				<Tool
					label="Add a row"
					icon={Plus}
					onClick={() =>
						view.editChart(el.id, (maps) =>
							insertEntry(maps.cats, "k_", undefined, { label: scatter ? String(el.cats.length + 1) : `Item ${el.cats.length + 1}` }),
						)
					}
				>
					Row
				</Tool>
				{problems.map((problem) => (
					<p key={problem} className="px-1.5 pt-1 text-meta text-yellow">
						{problem[0]!.toUpperCase() + problem.slice(1)}.
					</p>
				))}
			</div>
		</section>
	);
}

const Remove = ({ label, onClick }: { label: string; onClick: () => void }) => (
	<IconButton
		type="button"
		label={label}
		size="icon-xs"
		variant="ghost"
		tooltip={label}
		data-tip={label}
		onClick={onClick}
		className="shrink-0 text-subtle"
	>
		<X {...uiIcon(14)} />
	</IconButton>
);

type Maps = Parameters<Parameters<SlidesView["editChart"]>[1]>[0];
const digits = (text: string): string => text.trim().replace(/,/g, "");
/** Null for an empty cell. */
const numberIn = (text: string): number | null => (digits(text) === "" ? null : Number(digits(text)));
const notANumber = (text: string): string | undefined => (Number.isFinite(numberIn(text) ?? 0) ? undefined : "this is not a number");

function Cell({
	session,
	of,
	label,
	value,
	numeric,
	end = numeric,
	onCommit,
	onPaste,
}: {
	session: DocumentSession;
	/** Names the cell by the ids of what it is for. */
	of: string;
	label: string;
	value: string;
	numeric?: boolean;
	/** Text at the right, as numbers are. */
	end?: boolean | undefined;
	/** Answers why the text could not be written. */
	onCommit: (text: string) => string | undefined;
	onPaste: (event: React.ClipboardEvent) => void;
}) {
	/** It keeps the value at the first change: somebody else may write the cell meanwhile. */
	const where = sessionPlaceOf(session);
	const field = useField(sessionHolderOf(session), {
		key: of,
		label: `Chart data (${label})`,
		value,
		owner: session,
		...(where !== undefined && { where }),
		...(numeric && { check: notANumber }),
		write: onCommit,
	});
	const { reason } = field;
	/** After a composition without a result nothing is written here, and what somebody else wrote meanwhile is shown. */
	const composition = useComposition(field.settle);
	return (
		<Input
			aria-label={label}
			aria-invalid={reason !== undefined}
			{...composition}
			// Undo in a cell where nothing is being written is that of the slides.
			onKeyDownCapture={(event) => field.isOpen && composition.onKeyDownCapture(event)}
			// Before its first letter: another value put into the field then would end the composition.
			onCompositionStart={(event) => {
				composition.onCompositionStart(event);
				if (!field.isOpen) field.type(value);
			}}
			value={field.words}
			inputMode={numeric ? "decimal" : undefined}
			// Without it a field is 20 letters wide where the browser cannot size it by its content.
			size={1}
			{...(reason === undefined ? {} : tip(`Not saved: ${reason}`))}
			onChange={(event) => field.type(event.target.value)}
			onBlur={field.commit}
			onPaste={onPaste}
			onKeyDown={(event) => {
				if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
				// While a cell is being typed in, undo and Escape are about what was typed.
				if (field.isOpen && (event.key === "Escape" || event.key.toLowerCase() === "z")) event.stopPropagation();
				if (event.key === "Escape") field.discard();
				if (event.key === "Enter") {
					const cells = [...event.currentTarget.closest("table")!.querySelectorAll("tr")].map((row) => [
						...row.querySelectorAll('[data-slot="input"]'),
					]);
					const row = cells.findIndex((list) => list.includes(event.currentTarget));
					// Leaving the cell writes it, once.
					const below = cells[row + 1]?.[cells[row]!.indexOf(event.currentTarget)] as HTMLElement | undefined;
					if (below) below.focus();
					else field.commit();
				}
			}}
			className={`field-sizing-content h-7 max-w-56 min-w-24 flex-1 rounded-xs border bg-transparent px-1.5 text-ink outline-none hover:bg-hover focus:border-blue-glyph focus:bg-raised ${reason !== undefined ? "border-red-glyph" : "border-transparent"} ${end ? "text-right tnum" : ""}`}
		/>
	);
}
