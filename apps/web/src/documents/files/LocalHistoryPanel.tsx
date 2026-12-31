/** Local file History popover body: Recent decisions, post-HEAD drafts, and day-folded read-only Git commits. */
import { Search as SearchIcon, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import { IconButton, Input } from "../../components/ui";
import { Button } from "../../components/ui/button";
import { MetaLine } from "../../components/ui/status";
import { formatDateTime } from "../../lib/format";
import { tip } from "../../nodes/chrome/Tooltips";
import { sanitize } from "../../nodes/contract";
import { DiffLines, diffLines } from "../HistoryDiffView";
import { HistoryRowList, type HistoryRowModel } from "../HistoryList";
import {
	AUTO_LOAD_NEAR_BOTTOM_PX,
	cleanHistoryText,
	dayKeyOf,
	filterLocalEntries,
	formatHistoryTime,
	type LocalHistoryEntry,
	LOCAL_HISTORY_MAX_AUTO_PAGES,
	localEntriesOf,
	shortCommit,
	showRetentionNote,
} from "../historyModel";
import type { LocalHistoryController, LocalHistoryState } from "./localHistory";

function entryIdOf(entry: LocalHistoryEntry): string {
	return entry.id;
}

export function LocalHistoryPanel({
	controller,
	state,
	capability,
	recent,
	shownId,
	onShow,
}: {
	controller: LocalHistoryController;
	state: LocalHistoryState;
	capability: boolean;
	recent: ReactNode;
	shownId?: string;
	onShow: (entry: LocalHistoryEntry) => void;
}) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const searchInput = useRef<HTMLInputElement>(null);
	const restored = useRef(false);
	const searching = state.searchQuery.trim().length > 0;
	const allEntries = localEntriesOf(state);
	const filtered = filterLocalEntries(allEntries, state.searchQuery);
	const draftEntries = filtered.filter((entry) => entry.kind === "draft");
	const commitEntries = filtered.filter((entry) => entry.kind === "commit");
	const longHistory = allEntries.length > 10 || Boolean(state.nextCursor);
	const showHeader = capability && (longHistory || state.searchOpen);
	const todayKey = dayKeyOf(Date.now());
	let oldestAt: number | undefined;
	for (const entry of allEntries) oldestAt = oldestAt === undefined ? entry.timestamp : Math.min(oldestAt, entry.timestamp);
	const showRetention =
		state.loaded && !state.nextCursor && state.inRepo && !searching && allEntries.length > 0 && showRetentionNote(allEntries.length, oldestAt);

	useEffect(() => {
		restored.current = false;
	}, [controller]);

	useEffect(() => {
		if (!state.searchOpen) return;
		searchInput.current?.focus();
	}, [state.searchOpen]);

	const findRow = (scroll: HTMLElement, id: string | undefined): HTMLElement | undefined => {
		if (!id) return undefined;
		return [...scroll.querySelectorAll<HTMLElement>("[data-history-entry]")].find(
			(row) => row.getAttribute("data-history-entry") === id,
		);
	};

	useEffect(() => {
		const scroll = scrollRef.current;
		if (!scroll || !state.loaded || restored.current) return;
		restored.current = true;
		const active = findRow(scroll, shownId);
		if (active) {
			if (typeof active.scrollIntoView === "function") active.scrollIntoView({ block: "nearest" });
		} else scroll.scrollTop = controller.scrollTop;
	}, [state.loaded, shownId, controller]);
	useEffect(() => {
		if (!restored.current || !shownId) return;
		const scroll = scrollRef.current;
		if (!scroll) return;
		const active = findRow(scroll, shownId);
		if (active && typeof active.scrollIntoView === "function") active.scrollIntoView({ block: "nearest" });
	}, [shownId]);

	useEffect(() => {
		const scroll = scrollRef.current;
		if (!scroll || !state.nextCursor || state.loadingMore || state.error || state.loadMoreError) return;
		if (state.pages >= LOCAL_HISTORY_MAX_AUTO_PAGES) return;
		if (scroll.clientHeight > 0 && scroll.scrollHeight <= scroll.clientHeight + 4) void controller.loadMore(true);
	}, [state.nextCursor, state.loadingMore, state.error, state.loadMoreError, state.pages, state.commits.length, controller]);

	const onScroll = (event: React.UIEvent<HTMLDivElement>) => {
		const scroll = event.currentTarget;
		controller.setScrollTop(scroll.scrollTop);
		if (!state.nextCursor || state.loadingMore || state.loadMoreError) return;
		if (scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - AUTO_LOAD_NEAR_BOTTOM_PX) void controller.loadMore(true);
	};

	const draftRows: HistoryRowModel[] = draftEntries.flatMap((entry) => {
		if (entry.kind !== "draft") return [];
		const author = sanitize(entry.entry.actor ?? "") || "You";
		return [
			{
				id: entry.id,
				at: entry.timestamp,
				authors: [author],
				authorText: author,
				dateText: formatDateTime(entry.timestamp),
				timeText: formatHistoryTime(entry.timestamp),
				...(cleanHistoryText(entry.entry.summary) ? { summary: cleanHistoryText(entry.entry.summary) } : {}),
				draft: true,
				draftId: entry.entry.id,
				named: false,
				shown: entryIdOf(entry) === shownId,
				onShow: () => onShow(entry),
				tipText: author,
			},
		];
	});

	const commitRows: HistoryRowModel[] = commitEntries.flatMap((entry) => {
		if (entry.kind !== "commit") return [];
		const author = sanitize(entry.entry.author) || "Unknown";
		return [
			{
				id: entry.id,
				at: entry.timestamp,
				authors: [author],
				authorText: author,
				dateText: formatDateTime(entry.timestamp),
				timeText: formatHistoryTime(entry.timestamp),
				summary: cleanHistoryText(entry.entry.subject, 120),
				shortSha: shortCommit(entry.entry.commit),
				commit: entry.entry.commit,
				named: false,
				shown: entryIdOf(entry) === shownId,
				onShow: () => onShow(entry),
				tipText: `${sanitize(entry.entry.subject)} · ${author} · ${entry.entry.commit}`,
			},
		];
	});

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-document-history="" data-local-history="">
			{showHeader && (
				<div className="shrink-0 border-b border-line p-1.5" data-history-controls="">
					{state.searchOpen ? (
						<div className="flex min-w-0 items-center gap-1" data-history-search="">
							<Input
								ref={searchInput}
								value={state.searchQuery}
								onChange={(event) => controller.setSearchQuery(event.target.value)}
								onKeyDown={(event) => {
									if (event.key !== "Escape") return;
									event.preventDefault();
									event.stopPropagation();
									if (state.searchQuery) controller.setSearchQuery("");
									else controller.setSearchOpen(false);
								}}
								placeholder="Search history"
								aria-label="Search history"
								className="min-w-0 flex-1"
								data-history-search-input=""
							/>
							<IconButton
								type="button"
								size="icon-sm"
								label={state.searchQuery ? "Clear search" : "Close search"}
								{...tip(state.searchQuery ? "Clear search" : "Close search")}
								onClick={() => {
									if (state.searchQuery) controller.setSearchQuery("");
									else controller.setSearchOpen(false);
								}}
								data-search-close=""
							>
								<X {...uiIcon()} />
							</IconButton>
						</div>
					) : (
						<div className="flex min-w-0 items-center justify-end gap-1">
							<IconButton
								type="button"
								size="icon-sm"
								label="Search"
								{...tip("Search")}
								onClick={() => controller.setSearchOpen(true)}
								data-search-toggle=""
							>
								<SearchIcon {...uiIcon()} />
							</IconButton>
						</div>
					)}
				</div>
			)}
			<div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto" onScroll={onScroll} data-history-scroll="">
				{recent && !searching && (
					<div className="border-b border-line empty:hidden" data-history-recent="">
						{recent}
					</div>
				)}
				{capability && (
					<>
						{state.error !== undefined && (
							<div role="alert" className="border-b border-line px-3 py-2 text-meta text-red" data-history-error="">
								The history could not be loaded: {state.error}
								<Button type="button" size="sm" variant="ghost" className="ml-1" onClick={() => controller.retry()}>
									Try again
								</Button>
							</div>
						)}
						{!state.loaded && state.error === undefined && (
							<p className="px-3 py-4 text-center text-meta text-muted" role="status">
								Loading…
							</p>
						)}
						{state.loaded && allEntries.length === 0 && (
							<p className="px-3 py-4 text-center text-meta text-muted" data-history-empty="">
								No history yet
							</p>
						)}
						{state.loaded && allEntries.length > 0 && filtered.length === 0 && (
							<p className="px-3 py-4 text-center text-meta text-muted" data-history-no-matches="">
								No matches
							</p>
						)}
						{state.loaded && draftRows.length > 0 && (
							<section className="flex flex-col" data-history-drafts="">
								<h3 className="px-2 pt-2 pb-1 text-meta font-medium text-subtle">
									{state.inRepo ? "Since last commit" : "Local drafts"}
								</h3>
								<HistoryRowList
									rows={draftRows}
									mode="flat"
									todayKey={todayKey}
									dayState={state}
									todayAll={state.todayAll}
								/>
							</section>
						)}
						{state.loaded && state.inRepo && commitRows.length > 0 && (
							<section className="flex flex-col" data-history-commits="">
								<h3 className="px-2 pt-2 pb-1 text-meta font-medium text-subtle" data-history-commits-heading="">
									Git commits
								</h3>
								<HistoryRowList
									rows={commitRows}
									mode="grouped"
									todayKey={todayKey}
									dayState={state}
									todayAll={state.todayAll}
									onToggleDay={(dayKey) => controller.toggleDay(dayKey)}
									onShowAllToday={() => controller.showAllToday()}
									searchActive={searching}
								/>
							</section>
						)}
						{state.loadMoreError !== undefined ? (
							<div role="alert" className="border-t border-line px-3 py-2 text-meta text-red" data-history-load-more-error="">
								Older commits could not be loaded.
								<Button type="button" size="sm" variant="ghost" className="ml-1" onClick={() => controller.retry()} data-history-retry-more="">
									Retry
								</Button>
							</div>
						) : (
							<>
								{state.loadingMore && (
									<p className="px-3 py-2 text-center text-meta text-muted" role="status" data-history-loading-more="">
										Loading older commits…
									</p>
								)}
								{!state.loadingMore && state.nextCursor && (
									<div className="p-1.5 text-center">
										<Button
											type="button"
											size="sm"
											variant="ghost"
											onClick={() => void controller.loadMore()}
											data-show-older-versions=""
										>
											Show older commits
										</Button>
									</div>
								)}
							</>
						)}
						{showRetention && (
							<p className="border-t border-line px-3 py-2 text-meta text-subtle" data-history-retention="">
								Unsaved drafts clear on commit
							</p>
						)}
					</>
				)}
			</div>
		</div>
	);
}

/** Line diff between a local historical snapshot and the open buffer, with Restore. */
export const BINARY_VERSION_NOTE = "Binary version — preview and text restore unavailable";

export function LocalHistoryDiff({
	oldText,
	currentText,
	title,
	readOnly = false,
	restoring,
	onRestore,
	binary = false,
}: {
	oldText: string;
	currentText: string;
	title: string;
	readOnly?: boolean;
	restoring: boolean;
	onRestore: () => void;
	binary?: boolean;
}) {
	const [showAll, setShowAll] = useState(false);
	const rows = binary ? [] : diffLines(oldText, currentText);
	const added = rows.filter((row) => row.kind === "added").length;
	const removed = rows.filter((row) => row.kind === "removed").length;
	const identical = added === 0 && removed === 0;
	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-history-diff="" data-local-history-diff="">
			<div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-2">
				<div className="min-w-0 flex-1">
					<p className="truncate text-ui text-ink">Changes from this version</p>
					<MetaLine
						items={[
							title,
							binary ? BINARY_VERSION_NOTE : identical ? "No differences from current version" : `${added} added · ${removed} removed`,
						]}
					/>
				</div>
				{!binary && !identical && (
					<Button type="button" size="sm" variant="ghost" onClick={() => setShowAll((now) => !now)} data-show-all-lines="">
						{showAll ? "Fold unchanged lines" : "Show unchanged lines"}
					</Button>
				)}
				{!readOnly && (
					<Button
						type="button"
						size="sm"
						variant="primary"
						disabled={restoring || identical || binary}
						onClick={onRestore}
						data-restore-this-version=""
					>
						{restoring ? "Restoring…" : "Restore this version"}
					</Button>
				)}
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto py-2">
				{binary ? (
					<p className="px-4 py-6 text-center text-talk text-muted" data-history-binary="">
						{BINARY_VERSION_NOTE}
					</p>
				) : identical ? (
					<p className="px-4 py-6 text-center text-talk text-muted" data-diff-identical="">
						No differences from current version
					</p>
				) : (
					<DiffLines rows={rows} showAll={showAll} />
				)}
			</div>
		</div>
	);
}
