/** Saved versions of a document, newest first: look at one, name it, or restore it. */
import type { AgentChange, DocumentSession, DocumentVersion, FallenText } from "@pika/documents";
import { Plus, Search as SearchIcon, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { uiIcon } from "../components/icons";
import { IconButton, Input } from "../components/ui";
import { Button } from "../components/ui/button";
import { useCopyFeedback } from "../lib/clipboard";
import { formatDateTime } from "../lib/format";
import { tip } from "../nodes/chrome/Tooltips";
import { sanitize } from "../nodes/contract";
import { errorText } from "./hooks";
import { HistoryRowList, type HistoryRowModel } from "./HistoryList";
import {
	AUTO_LOAD_NEAR_BOTTOM_PX,
	dayKeyOf,
	filterVersionList,
	formatHistoryTime,
	HISTORY_MAX_AUTO_PAGES,
	HISTORY_PAGE_LIMIT,
	isDayOpen,
	showRetentionNote,
	TODAY_PREVIEW_ROWS,
	versionSummaryOf,
} from "./historyModel";
import { FoldedText } from "./OnlyHere";
import { useAuthorName } from "./parts";
import { sessionHolderOf } from "./sessionHolder";
import { TitleField } from "./TitleField";

export const versionTitle = (version: DocumentVersion): string =>
	version.name ? sanitize(version.name) : formatDateTime(version.createdAt);

export interface CloudHistoryState {
	versions: readonly DocumentVersion[] | undefined;
	fallen: readonly FallenText[];
	next: string | undefined;
	pages: number;
	error: string | undefined;
	loadMoreError: string | undefined;
	loadingMore: boolean;
	expandedDays: ReadonlySet<string>;
	closedDays: ReadonlySet<string>;
	todayAll: boolean;
	namedOnly: boolean;
	searchOpen: boolean;
	searchQuery: string;
	naming: string | "new" | null;
}

const INITIAL_STATE: CloudHistoryState = {
	versions: undefined,
	fallen: [],
	next: undefined,
	pages: 0,
	error: undefined,
	loadMoreError: undefined,
	loadingMore: false,
	expandedDays: new Set(),
	closedDays: new Set(),
	todayAll: false,
	namedOnly: false,
	searchOpen: false,
	searchQuery: "",
	naming: null,
};

/**
 * Document-level state for the History popover: loaded pages, cursor, open days, Named/Search, and scroll place survive
 * the popover unmounting while the document stays open.
 */
export class CloudHistoryController {
	#session: DocumentSession;
	#state: CloudHistoryState = INITIAL_STATE;
	#listeners = new Set<() => void>();
	#active = false;
	#loaded = false;
	#stale = false;
	#gen = 0;
	#firstPromise: Promise<void> | undefined;
	#morePromise: Promise<boolean> | undefined;
	#revalidatePromise: Promise<void> | undefined;
	#localOverrides = new Map<string, DocumentVersion>();
	#shownId: string | undefined;
	#pumping = false;
	scrollTop = 0;

	constructor(session: DocumentSession) {
		this.#session = session;
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getSnapshot = (): CloudHistoryState => this.#state;

	#set(patch: Partial<CloudHistoryState>): void {
		this.#state = { ...this.#state, ...patch };
		for (const listener of [...this.#listeners]) listener();
	}

	setSession(session: DocumentSession): void {
		if (session === this.#session) return;
		this.#session = session;
		this.#loaded = false;
		this.#stale = true;
		this.#gen += 1;
		this.#firstPromise = undefined;
		this.#morePromise = undefined;
		this.#revalidatePromise = undefined;
		this.#localOverrides.clear();
		if (this.#active) void this.loadFirst();
	}

	activate(shownId?: string): void {
		this.#active = true;
		if (shownId) this.#shownId = shownId;
		if (shownId) this.#revealInView(shownId);
		if (!this.#loaded || this.#stale) {
			this.#stale = false;
			void this.loadFirst();
		} else {
			void this.revalidate();
			if (this.#filtering()) this.#pump();
		}
	}

	deactivate(): void {
		this.#active = false;
		if (this.#state.naming !== null) this.#set({ naming: null });
	}

	cancel(): void {
		this.#active = false;
		this.#gen += 1;
		this.#firstPromise = undefined;
		this.#morePromise = undefined;
		this.#revalidatePromise = undefined;
	}

	setShownId(shownId: string | undefined): void {
		this.#shownId = shownId;
		if (shownId) this.#revealInView(shownId);
	}

	#filtering(): boolean {
		return this.#state.namedOnly || this.#state.searchOpen || this.#state.searchQuery.trim() !== "";
	}

	#revealInView(id: string): void {
		const versions = this.#state.versions;
		if (!versions) return;
		const version = versions.find((item) => item.id === id);
		if (!version) return;
		const todayKey = dayKeyOf(Date.now());
		const key = dayKeyOf(version.createdAt);
		if (key === todayKey) {
			if (version.name || this.#state.todayAll) return;
			const today = versions.filter((item) => dayKeyOf(item.createdAt) === todayKey);
			if (today.findIndex((item) => item.id === id) >= TODAY_PREVIEW_ROWS) this.#set({ todayAll: true });
			return;
		}
		if (version.name || isDayOpen(this.#state, key, todayKey)) return;
		const expandedDays = new Set(this.#state.expandedDays);
		const closedDays = new Set(this.#state.closedDays);
		expandedDays.add(key);
		closedDays.delete(key);
		this.#set({ expandedDays, closedDays });
	}

	loadFirst(): Promise<void> {
		if (this.#firstPromise) return this.#firstPromise;
		const gen = ++this.#gen;
		this.#set({ error: undefined, loadMoreError: undefined });
		const run = (async () => {
			try {
				const page = await this.#session.listVersions(undefined, HISTORY_PAGE_LIMIT);
				if (gen !== this.#gen) return;
				const merged = page.items.map((version) => this.#localOverrides.get(version.id) ?? version);
				const known = new Set(merged.map((version) => version.id));
				const added = [...this.#localOverrides.values()].filter((version) => !known.has(version.id));
				this.#localOverrides.clear();
				this.#loaded = true;
				this.#set({
					versions: [...added, ...merged],
					fallen: page.fallen ?? [],
					next: page.next,
					pages: 1,
					error: undefined,
					loadMoreError: undefined,
				});
				if (this.#shownId) this.#revealInView(this.#shownId);
				if (this.#active && this.#filtering()) this.#pump();
			} catch (reason) {
				if (gen !== this.#gen) return;
				this.#set({ error: errorText(reason) });
			}
		})();
		this.#firstPromise = run;
		void run.finally(() => {
			if (this.#firstPromise === run) this.#firstPromise = undefined;
		});
		return run;
	}

	refresh(): Promise<void> {
		if (!this.#active) {
			this.#stale = true;
			return Promise.resolve();
		}
		this.#gen += 1;
		this.#firstPromise = undefined;
		this.#morePromise = undefined;
		this.#revalidatePromise = undefined;
		if (this.#state.loadingMore) this.#set({ loadingMore: false });
		return this.loadFirst();
	}

	/** Silent newest-page revalidation on reopen: merges new versions and keeps loaded older pages and reading place. */
	revalidate(): Promise<void> {
		if (!this.#loaded) return Promise.resolve();
		if (this.#revalidatePromise) return this.#revalidatePromise;
		const gen = this.#gen;
		const session = this.#session;
		const run = (async () => {
			try {
				const page = await session.listVersions(undefined, HISTORY_PAGE_LIMIT);
				if (gen !== this.#gen || session !== this.#session) return;
				const existing = this.#state.versions ?? [];
				const pageItems = page.items.map((version) => this.#localOverrides.get(version.id) ?? version);
				const pageIds = new Set(pageItems.map((version) => version.id));
				const older = existing.filter((version) => !pageIds.has(version.id));
				const added = [...this.#localOverrides.values()].filter(
					(version) => !pageIds.has(version.id) && !older.some((item) => item.id === version.id),
				);
				this.#localOverrides.clear();
				this.#set({
					versions: [...added, ...pageItems, ...older],
					fallen: page.fallen ?? this.#state.fallen,
					next: this.#state.pages > 1 ? this.#state.next : page.next,
					error: undefined,
					loadMoreError: undefined,
				});
				if (this.#shownId) this.#revealInView(this.#shownId);
				if (this.#active && this.#filtering()) this.#pump();
			} catch {
				// Silent revalidation keeps the loaded list and reading place.
			}
		})();
		this.#revalidatePromise = run;
		void run.finally(() => {
			if (this.#revalidatePromise === run) this.#revalidatePromise = undefined;
		});
		return run;
	}

	retry(): void {
		if (this.#state.loadMoreError !== undefined) {
			this.#set({ loadMoreError: undefined });
			void this.loadMore();
			return;
		}
		if (this.#state.versions !== undefined && this.#state.next) void this.loadMore();
		else void this.loadFirst();
	}

	loadMore(auto = false): Promise<boolean> {
		if (this.#morePromise) return this.#morePromise;
		const state = this.#state;
		if (!state.next || state.loadingMore) return Promise.resolve(false);
		if (auto && (state.pages >= HISTORY_MAX_AUTO_PAGES || state.loadMoreError !== undefined)) return Promise.resolve(false);
		const gen = this.#gen;
		const cursor = state.next;
		this.#set({ loadingMore: true, loadMoreError: undefined });
		const run = (async (): Promise<boolean> => {
			try {
				const page = await this.#session.listVersions(cursor, HISTORY_PAGE_LIMIT);
				if (gen !== this.#gen) return false;
				if (auto && !this.#active) {
					this.#morePromise = undefined;
					this.#set({ loadingMore: false });
					return false;
				}
				const known = new Set((this.#state.versions ?? []).map((version) => version.id));
				const fresh = page.items.filter((version) => !known.has(version.id));
				const pages = this.#state.pages + 1;
				if (page.next === cursor && fresh.length === 0) {
					this.#morePromise = undefined;
					this.#set({ loadingMore: false, pages, loadMoreError: "Older versions could not be loaded." });
					return false;
				}
				this.#morePromise = undefined;
				this.#set({
					versions: [...(this.#state.versions ?? []), ...fresh],
					next: page.next,
					pages,
					loadingMore: false,
					loadMoreError: undefined,
				});
				return true;
			} catch (reason) {
				if (gen !== this.#gen) return false;
				this.#morePromise = undefined;
				this.#set({ loadingMore: false, loadMoreError: errorText(reason) });
				return false;
			}
		})();
		this.#morePromise = run;
		return run;
	}

	#pump(): void {
		if (this.#pumping || !this.#active) return;
		if (!this.#filtering()) return;
		this.#pumping = true;
		void (async () => {
			try {
				while (
					this.#active &&
					this.#filtering() &&
					this.#state.next &&
					this.#state.pages < HISTORY_MAX_AUTO_PAGES &&
					!this.#state.error &&
					!this.#state.loadMoreError
				) {
					const ok = await this.loadMore(true);
					if (!ok) break;
				}
			} finally {
				this.#pumping = false;
			}
		})();
	}

	setNamedOnly(next: boolean): void {
		if (this.#state.namedOnly === next) return;
		this.#set({ namedOnly: next });
		this.#pump();
	}

	setSearchOpen(next: boolean): void {
		if (next) {
			if (!this.#state.searchOpen) this.#set({ searchOpen: true });
			this.#pump();
		} else if (this.#state.searchOpen || this.#state.searchQuery) {
			this.#set({ searchOpen: false, searchQuery: "" });
		}
	}

	setSearchQuery(query: string): void {
		if (this.#state.searchQuery === query) return;
		this.#set({ searchQuery: query });
		this.#pump();
	}

	setNaming(naming: string | "new" | null): void {
		if (this.#state.naming === naming) return;
		this.#set({ naming });
	}

	setScrollTop(top: number): void {
		this.scrollTop = top;
	}

	toggleDay(dayKey: string): void {
		const todayKey = dayKeyOf(Date.now());
		const open = isDayOpen(this.#state, dayKey, todayKey);
		const expandedDays = new Set(this.#state.expandedDays);
		const closedDays = new Set(this.#state.closedDays);
		if (open) {
			closedDays.add(dayKey);
			expandedDays.delete(dayKey);
		} else {
			closedDays.delete(dayKey);
			if (dayKey !== todayKey) expandedDays.add(dayKey);
		}
		this.#set({ expandedDays, closedDays });
	}

	showAllToday(): void {
		if (!this.#state.todayAll) this.#set({ todayAll: true });
	}

	async createVersion(name: string): Promise<DocumentVersion> {
		const created = await this.#session.createVersion(name);
		if (this.#firstPromise || this.#revalidatePromise) this.#localOverrides.set(created.id, created);
		const versions = this.#state.versions;
		const next = versions ? [created, ...versions.filter((version) => version.id !== created.id)] : [created];
		this.#loaded = true;
		this.#set({ versions: next });
		return created;
	}

	async nameVersion(versionId: string, name: string | null): Promise<DocumentVersion> {
		const updated = await this.#session.nameVersion(versionId, name);
		if (this.#firstPromise || this.#revalidatePromise) this.#localOverrides.set(updated.id, updated);
		const versions = this.#state.versions;
		let next: readonly DocumentVersion[];
		if (!versions) next = [updated];
		else if (versions.some((version) => version.id === updated.id)) {
			next = versions.map((version) => (version.id === updated.id ? updated : version));
		} else next = [updated, ...versions];
		this.#loaded = true;
		this.#set({ versions: next });
		return updated;
	}
}

function activeVersionRow(scroll: HTMLElement, shownId: string | undefined): HTMLElement | undefined {
	if (!shownId) return undefined;
	return [...scroll.querySelectorAll<HTMLElement>("[data-document-version]")].find(
		(row) => row.getAttribute("data-document-version") === shownId,
	);
}

function scrollRowIntoView(row: HTMLElement): void {
	if (typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
}

export function HistoryPanel({
	children,
	session,
	controller,
	revision,
	shownId,
	readOnly,
	onShow,
	notify,
	changes,
}: {
	children?: ReactNode;
	session: DocumentSession;
	/** Document-level state; a standalone panel owns one while mounted. */
	controller?: CloudHistoryController;
	/** Changes when a version was made elsewhere, such as by a restore. */
	revision: number;
	shownId: string | undefined;
	readOnly: boolean;
	onShow: (version: DocumentVersion | null) => void;
	notify: (message: string, tone: "info" | "error") => void;
	changes?: readonly AgentChange[];
}) {
	const nameOf = useAuthorName();
	const [owned] = useState(() => new CloudHistoryController(session));
	const ctrl = controller ?? owned;
	const owns = controller === undefined;
	const state = useSyncExternalStore(ctrl.subscribe, ctrl.getSnapshot);
	const scrollRef = useRef<HTMLDivElement>(null);
	const searchInput = useRef<HTMLInputElement>(null);
	const restored = useRef(false);
	const lastRevision = useRef(revision);

	useEffect(() => {
		ctrl.setSession(session);
	}, [ctrl, session]);
	useEffect(() => {
		ctrl.activate(shownId);
		return () => {
			ctrl.deactivate();
			if (owns) ctrl.cancel();
		};
	}, [ctrl, owns]);
	useEffect(() => {
		ctrl.setShownId(shownId);
	}, [ctrl, shownId]);
	useEffect(() => {
		if (lastRevision.current === revision) return;
		lastRevision.current = revision;
		if (owns) void ctrl.refresh();
	}, [ctrl, owns, revision]);
	useEffect(() => {
		if (!state.searchOpen) return;
		searchInput.current?.focus();
	}, [state.searchOpen]);

	useEffect(() => {
		const scroll = scrollRef.current;
		if (!scroll || state.versions === undefined || restored.current) return;
		restored.current = true;
		const active = activeVersionRow(scroll, shownId);
		if (active) scrollRowIntoView(active);
		else scroll.scrollTop = ctrl.scrollTop;
	}, [state.versions, shownId, ctrl]);
	useEffect(() => {
		if (!restored.current || !shownId) return;
		const scroll = scrollRef.current;
		if (!scroll) return;
		const active = activeVersionRow(scroll, shownId);
		if (active) scrollRowIntoView(active);
	}, [shownId]);

	useEffect(() => {
		const scroll = scrollRef.current;
		if (!scroll || !state.next || state.loadingMore || state.error || state.loadMoreError) return;
		if (state.pages >= HISTORY_MAX_AUTO_PAGES) return;
		if (scroll.clientHeight > 0 && scroll.scrollHeight <= scroll.clientHeight + 4) void ctrl.loadMore(true);
	}, [state.next, state.loadingMore, state.error, state.loadMoreError, state.pages, state.versions?.length, ctrl]);

	const holder = sessionHolderOf(session);
	/** For both fields below. */
	const ofName = {
		holder,
		outbox: session.outbox,
		label: "Version name",
		below: true,
		onEnd: () => ctrl.setNaming(null),
		onLost: (message: string) => notify(message, "error"),
	};

	const versions = state.versions;
	const longHistory = (versions?.length ?? 0) > 10 || Boolean(state.next);
	const searching = state.searchQuery.trim().length > 0;
	const hideRecent = state.namedOnly || searching;
	const showHeader = !readOnly || longHistory || state.searchOpen || state.naming !== null;
	const allVersions = versions ?? [];
	const todayKey = dayKeyOf(Date.now());
	const annotations = new Map<string, string>();
	allVersions.forEach((version, index) => {
		if (version.kind === "restore") annotations.set(version.id, "Restored");
		else if (allVersions[index - 1]?.kind === "restore") annotations.set(version.id, "Before a restore");
	});
	const filtered = filterVersionList(allVersions, {
		namedOnly: state.namedOnly,
		query: state.searchQuery,
		nameOf,
		changes,
	});
	const rows: HistoryRowModel[] = filtered.map((version) => {
		const authors = version.authors.map(nameOf);
		const authorText = authors.join(", ");
		const annotation = annotations.get(version.id);
		const summary = versionSummaryOf(version, changes);
		const naming =
			state.naming === version.id ? (
				<TitleField
					key={`version-name-${version.id}`}
					{...ofName}
					of={`version:${version.id}`}
					what={`Name of the version of ${formatDateTime(version.createdAt)}`}
					initial={version.name ?? ""}
					clears
					save={(name) => ctrl.nameVersion(version.id, name)}
				/>
			) : undefined;
		return {
			id: version.id,
			at: version.createdAt,
			authors,
			authorText,
			dateText: formatDateTime(version.createdAt),
			timeText: formatHistoryTime(version.createdAt),
			...(version.name ? { name: sanitize(version.name) } : {}),
			...(summary ? { summary } : {}),
			...(annotation ? { annotation } : {}),
			named: Boolean(version.name),
			dataVersionId: version.id,
			shown: version.id === shownId,
			onShow: () => onShow(version.id === shownId ? null : version),
			...(naming ? { naming } : {}),
			...(!readOnly ? { onName: () => ctrl.setNaming(version.id), nameLabel: `Name version of ${formatDateTime(version.createdAt)}` } : {}),
			tipText: authorText,
		};
	});

	const onScroll = (event: React.UIEvent<HTMLDivElement>) => {
		const scroll = event.currentTarget;
		ctrl.setScrollTop(scroll.scrollTop);
		if (!state.next || state.loadingMore || state.loadMoreError) return;
		if (scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - AUTO_LOAD_NEAR_BOTTOM_PX) void ctrl.loadMore(true);
	};
	let oldestAt: number | undefined;
	for (const version of allVersions) oldestAt = oldestAt === undefined ? version.createdAt : Math.min(oldestAt, version.createdAt);
	const showRetention = !state.next && allVersions.length > 0 && showRetentionNote(allVersions.length, oldestAt);

	return (
		<div className="flex min-h-0 flex-1 flex-col" data-document-history="">
			{showHeader && (
				<div className="shrink-0 border-b border-line p-1.5" data-history-controls="">
					{state.searchOpen ? (
						<div className="flex min-w-0 items-center gap-1" data-history-search="">
							<Input
								ref={searchInput}
								value={state.searchQuery}
								onChange={(event) => ctrl.setSearchQuery(event.target.value)}
								onKeyDown={(event) => {
									if (event.key !== "Escape") return;
									event.preventDefault();
									event.stopPropagation();
									if (state.searchQuery) ctrl.setSearchQuery("");
									else ctrl.setSearchOpen(false);
								}}
								placeholder="Search versions"
								aria-label="Search versions"
								className="min-w-0 flex-1"
								data-history-search-input=""
							/>
							<IconButton
								type="button"
								size="icon-sm"
								label={state.searchQuery ? "Clear search" : "Close search"}
								{...tip(state.searchQuery ? "Clear search" : "Close search")}
								onClick={() => {
									if (state.searchQuery) ctrl.setSearchQuery("");
									else ctrl.setSearchOpen(false);
								}}
								data-search-close=""
							>
								<X {...uiIcon()} />
							</IconButton>
						</div>
					) : (
						<div className="flex min-w-0 items-center gap-1">
							{!readOnly ? (
								state.naming === "new" ? (
									<span className="flex min-w-0 flex-1 items-center px-0.5 py-0.5">
										<TitleField
											{...ofName}
											of="version:new"
											what="Name of the current version"
											initial=""
											save={(name) => ctrl.createVersion(name!)}
										/>
									</span>
								) : (
									<Button
										type="button"
										size="sm"
										variant="ghost"
										className="min-w-0 flex-1 justify-start px-1.5"
										onClick={() => ctrl.setNaming("new")}
										data-name-current-version=""
									>
										<Plus {...uiIcon()} />
										Name the current version
									</Button>
								)
							) : (
								<span className="min-w-0 flex-1" />
							)}
							<>
								{longHistory && (
									<Button
										type="button"
										size="sm"
										variant={state.namedOnly ? "secondary" : "ghost"}
										className="shrink-0 px-2"
										aria-pressed={state.namedOnly}
										onClick={() => ctrl.setNamedOnly(!state.namedOnly)}
										data-named-filter=""
									>
										Named
									</Button>
								)}
								{longHistory && (
									<IconButton
										type="button"
										size="icon-sm"
										label="Search"
										{...tip("Search")}
										onClick={() => ctrl.setSearchOpen(true)}
										data-search-toggle=""
									>
										<SearchIcon {...uiIcon()} />
									</IconButton>
								)}
							</>
						</div>
					)}
				</div>
			)}
			<div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto" onScroll={onScroll} data-history-scroll="">
				{children && !hideRecent && (
					<div className="border-b border-line empty:hidden" data-history-recent="">
						{children}
					</div>
				)}
				{state.fallen.length > 0 && (
					<section className="border-b border-line px-3 py-2" data-history-fallen="">
						<h3 className="mb-1 text-meta font-medium text-subtle">Words from deleted places</h3>
						<ul className="flex flex-col gap-2">
							{state.fallen.map((item) => (
								<HistoryFallenItem key={item.id} item={item} deletedBy={item.deletedBy ? nameOf(item.deletedBy) : undefined} />
							))}
						</ul>
					</section>
				)}
				{state.error !== undefined && (
					<div role="alert" className="border-b border-line px-3 py-2 text-meta text-red" data-history-error="">
						The history could not be loaded: {state.error}
						<Button type="button" size="sm" variant="ghost" className="ml-1" onClick={() => ctrl.retry()}>
							Try again
						</Button>
					</div>
				)}
				{versions === undefined && state.error === undefined && (
					<p className="px-3 py-4 text-center text-meta text-muted" role="status">
						Loading…
					</p>
				)}
				{versions?.length === 0 && (
					<p className="px-3 py-4 text-center text-meta text-muted">No versions yet</p>
				)}
				{allVersions.length > 0 && rows.length === 0 && (
					<p className="px-3 py-4 text-center text-meta text-muted" data-history-no-matches="">
						{state.namedOnly ? "No named versions" : "No matches"}
					</p>
				)}
				{rows.length > 0 && (
					<HistoryRowList
						rows={rows}
						mode={state.namedOnly ? "flat" : "grouped"}
						todayKey={todayKey}
						dayState={state}
						todayAll={state.todayAll}
						onToggleDay={(dayKey) => ctrl.toggleDay(dayKey)}
						onShowAllToday={() => ctrl.showAllToday()}
						searchActive={searching}
					/>
				)}
				{state.loadMoreError !== undefined ? (
					<div role="alert" className="border-t border-line px-3 py-2 text-meta text-red" data-history-load-more-error="">
						Older versions could not be loaded.
						<Button type="button" size="sm" variant="ghost" className="ml-1" onClick={() => ctrl.retry()} data-history-retry-more="">
							Retry
						</Button>
					</div>
				) : (
					<>
						{state.loadingMore && (
							<p className="px-3 py-2 text-center text-meta text-muted" role="status" data-history-loading-more="">
								Loading older versions…
							</p>
						)}
						{!state.loadingMore && state.next && (
							<div className="p-1.5 text-center">
								<Button
									type="button"
									size="sm"
									variant="ghost"
									onClick={() => void ctrl.loadMore()}
									data-show-older-versions=""
								>
									Show older versions
								</Button>
							</div>
						)}
					</>
				)}
				{showRetention && (
					<p className="border-t border-line px-3 py-2 text-meta text-subtle" data-history-retention="">
						Kept: all 48h · hourly 30d · daily after · named stay
					</p>
				)}
			</div>
		</div>
	);
}

function HistoryFallenItem({ item, deletedBy }: { item: FallenText; deletedBy?: string | undefined }) {
	const { copied, failed, copy } = useCopyFeedback();
	return (
		<li className="rounded-sm border border-line border-l-2 border-l-yellow-glyph bg-yellow-soft px-2 py-1.5" data-fallen-text={item.id}>
			<div className="flex items-start justify-between gap-2">
				<div className="min-w-0">
					<p className="truncate text-meta font-medium text-ink">{item.place ? `Deleted ${sanitize(item.place)}` : "Deleted elsewhere"}</p>
					<p className="truncate text-meta text-subtle tnum">
						{deletedBy ? `${formatDateTime(item.at)} · ${deletedBy}` : formatDateTime(item.at)}
					</p>
				</div>
				<Button type="button" size="sm" variant="ghost" className="shrink-0" onClick={() => void copy(item.text)} data-copy-fallen="">
					{failed ? "Copy failed" : copied ? "Copied" : "Copy"}
				</Button>
			</div>
			<div className="mt-1">
				<FoldedText text={sanitize(item.text)} />
			</div>
		</li>
	);
}
