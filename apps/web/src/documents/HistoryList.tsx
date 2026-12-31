/** Shared rows and local-calendar-day folds for cloud version history and local Git/draft history. */
import { Check, ChevronDown, ChevronRight, Pencil } from "lucide-react";
import type { ReactNode } from "react";
import { uiIcon } from "../components/icons";
import { cn, IconButton, Pressable } from "../components/ui";
import { Button } from "../components/ui/button";
import { tip } from "../nodes/chrome/Tooltips";
import { type HistoryDayState, dayKeyOf, dayLabelOf, isDayOpen, TODAY_PREVIEW_ROWS } from "./historyModel";

export interface HistoryRowModel {
	id: string;
	at: number;
	/** Display names of every author of this row, for the collapsed day line. */
	authors: readonly string[];
	authorText: string;
	dateText: string;
	timeText: string;
	name?: string;
	summary?: string;
	annotation?: string;
	shortSha?: string;
	named: boolean;
	draft?: boolean;
	draftId?: string;
	commit?: string;
	/** `data-document-version` for cloud versions. */
	dataVersionId?: string;
	naming?: ReactNode;
	shown: boolean;
	onShow?: () => void;
	onName?: () => void;
	nameLabel?: string;
	tipText?: string;
}

const PENCIL =
	"absolute right-1 rounded-xs [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/version:opacity-100 [@media(hover:hover)]:group-focus-within/version:opacity-100";

function HistoryRowItem({ row }: { row: HistoryRowModel }) {
	const kind = row.draft ? "draft" : row.commit ? "commit" : "version";
	const data = {
		"data-document-version": row.dataVersionId,
		"data-history-entry": row.id,
		"data-history-kind": kind,
		"data-history-draft": row.draftId,
		"data-history-commit": row.commit,
	};
	if (row.naming !== undefined) {
		return (
			<li {...data} className="group/version relative flex items-center">
				<span className="my-1 flex min-w-0 flex-1">{row.naming}</span>
			</li>
		);
	}
	if (row.name) {
		const meta = [row.dateText, row.annotation, row.authorText].filter(Boolean).join(" · ");
		return (
			<li {...data} className="group/version relative flex items-center">
				<Pressable
					type="button"
					variant="stack"
					aria-current={row.shown ? "true" : undefined}
					onClick={row.onShow}
					className={cn(
						"min-w-0 flex-1 shrink gap-0 rounded-sm py-1 pr-8 pl-2 text-left outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph",
						row.shown ? "bg-active" : "hover:bg-hover",
					)}
					data-show-version=""
				>
					<span className="flex min-w-0 items-center gap-1.5">
						{row.shown && <Check {...uiIcon(14)} className="shrink-0 text-ink" data-version-shown="" />}
						<span className="min-w-0 truncate text-ui font-medium text-ink">{row.name}</span>
					</span>
					<span className="block truncate text-meta text-subtle tnum" {...tip(row.tipText ?? row.authorText)}>
						{meta}
					</span>
				</Pressable>
				{row.onName && (
					<IconButton
						type="button"
						size="icon-xs"
						label={row.nameLabel ?? "Name version"}
						{...tip("Name version")}
						onClick={row.onName}
						className={PENCIL}
						data-name-version=""
					>
						<Pencil {...uiIcon()} />
					</IconButton>
				)}
			</li>
		);
	}
	const summary = row.summary ?? (row.draft ? "Draft" : undefined);
	return (
		<li {...data} className="group/version relative flex items-center">
			<Pressable
				type="button"
				variant="row"
				aria-current={row.shown ? "true" : undefined}
				onClick={row.onShow}
				className={cn(
					"h-7 min-w-0 flex-1 shrink gap-1.5 rounded-sm pr-8 pl-2 text-ui outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-blue-glyph",
					row.shown ? "bg-active" : "hover:bg-hover",
				)}
				data-show-version=""
			>
				{row.shown && <Check {...uiIcon(14)} className="shrink-0 text-ink" data-version-shown="" />}
				<span className="shrink-0 text-meta text-subtle tnum">{row.timeText}</span>
				<span className="min-w-0 max-w-[42%] shrink truncate text-ui text-ink" {...tip(row.tipText ?? row.authorText)}>
					{row.authorText}
				</span>
				{row.annotation && <span className="shrink-0 text-meta text-subtle">{row.annotation}</span>}
				{summary && <span className="min-w-0 flex-1 truncate text-meta text-subtle">{summary}</span>}
				{row.shortSha && (
					<span className="ml-auto shrink-0 font-mono text-meta text-subtle" data-history-sha={row.shortSha}>
						{row.shortSha}
					</span>
				)}
			</Pressable>
			{row.onName && (
				<IconButton
					type="button"
					size="icon-xs"
					label={row.nameLabel ?? "Name version"}
					{...tip("Name version")}
					onClick={row.onName}
					className={PENCIL}
					data-name-version=""
				>
					<Pencil {...uiIcon()} />
				</IconButton>
			)}
		</li>
	);
}

function compactAuthors(rows: readonly HistoryRowModel[]): string {
	const names: string[] = [];
	for (const row of rows) {
		const list = row.authors.length > 0 ? row.authors : [row.authorText];
		for (const name of list) if (name && !names.includes(name)) names.push(name);
	}
	if (names.length <= 2) return names.join(", ");
	return `${names.slice(0, 2).join(", ")} +${names.length - 2}`;
}

interface DayGroup {
	key: string;
	rows: HistoryRowModel[];
}

function groupByDay(rows: readonly HistoryRowModel[]): DayGroup[] {
	const groups: DayGroup[] = [];
	const byKey = new Map<string, DayGroup>();
	for (const row of rows) {
		const key = dayKeyOf(row.at);
		let group = byKey.get(key);
		if (!group) {
			group = { key, rows: [] };
			byKey.set(key, group);
			groups.push(group);
		}
		group.rows.push(row);
	}
	return groups;
}

export function HistoryRowList({
	rows,
	mode = "grouped",
	todayKey,
	dayState,
	todayAll,
	onToggleDay,
	onShowAllToday,
	searchActive = false,
	now,
}: {
	rows: readonly HistoryRowModel[];
	mode?: "grouped" | "flat";
	todayKey: string;
	dayState: HistoryDayState;
	todayAll: boolean;
	onToggleDay?: (dayKey: string) => void;
	onShowAllToday?: () => void;
	searchActive?: boolean;
	now?: number;
}) {
	if (mode === "flat") {
		return (
			<ul className="flex flex-col gap-px p-1.5">
				{rows.map((row) => (
					<HistoryRowItem key={row.id} row={row} />
				))}
			</ul>
		);
	}
	const groups = groupByDay(rows);
	const clock = now ?? Date.now();
	return (
		<div className="flex flex-col">
			{groups.map((group) => {
				const open = searchActive || isDayOpen(dayState, group.key, todayKey);
				const authors = compactAuthors(group.rows);
				const label = dayLabelOf(group.rows[0]!.at, clock);
				let shown = group.rows;
				let hiddenToday = 0;
				if (!searchActive) {
					if (!open) shown = group.rows.filter((row) => row.named);
					else if (group.key === todayKey && !todayAll) {
						const first = group.rows.slice(0, TODAY_PREVIEW_ROWS);
						const extraNamed = group.rows.slice(TODAY_PREVIEW_ROWS).filter((row) => row.named);
						shown = [...first, ...extraNamed];
						hiddenToday = group.rows.length - shown.length;
					}
				}
				return (
					<section key={group.key} data-history-day={group.key} className="flex flex-col">
						{searchActive ? (
							<h3 className="px-2 pt-2 pb-1 text-meta font-medium text-subtle" data-history-day-heading={group.key}>
								{label}
							</h3>
						) : (
							<Pressable
								type="button"
								variant="row"
								aria-expanded={open}
								onClick={() => onToggleDay?.(group.key)}
								className="h-7 min-w-0 gap-1.5 rounded-sm px-2 text-ui hover:bg-hover"
								data-day-toggle={group.key}
								data-day-label={label}
							>
								{open ? (
									<ChevronDown {...uiIcon(14)} className="shrink-0 text-subtle" />
								) : (
									<ChevronRight {...uiIcon(14)} className="shrink-0 text-subtle" />
								)}
								<span className="shrink-0 font-medium text-ink">{label}</span>
								{!open && authors && <span className="min-w-0 truncate text-meta text-subtle">{authors}</span>}
								<span className="ml-auto shrink-0 text-meta text-subtle tnum">{group.rows.length}</span>
							</Pressable>
						)}
						{shown.length > 0 && (
							<ul className="flex flex-col gap-px px-1.5">
								{shown.map((row) => (
									<HistoryRowItem key={row.id} row={row} />
								))}
							</ul>
						)}
						{hiddenToday > 0 && (
							<div className="px-1.5 py-0.5">
								<Button
									type="button"
									size="sm"
									variant="ghost"
									className="w-full justify-start px-1.5 text-meta"
									onClick={onShowAllToday}
									data-show-more-today=""
								>
									Show {hiddenToday} more from today
								</Button>
							</div>
						)}
					</section>
				);
			})}
		</div>
	);
}
