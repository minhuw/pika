/**
 * Local file history state: read-only Git log pages and ephemeral post-HEAD draft snapshots, keyed by file path while
 * the file stays open. Draft snapshots are recorded on save and before accepted agent edits; nothing here touches the
 * user's Git index, stash, or branches.
 */
import type { DocumentSession } from "@pika/documents";
import type { EditorStore } from "../../nodes/editor";
import type { NodeFiles } from "../../nodes/files";
import { type DraftEntry, type GitLogEntry, LIMITS } from "../../nodes/contract";
import { errorText } from "../hooks";
import {
	dayKeyOf,
	LOCAL_HISTORY_MAX_AUTO_PAGES,
	LOCAL_HISTORY_PAGE_LIMIT,
	TODAY_PREVIEW_ROWS,
} from "../historyModel";

export interface LocalHistoryState {
	loaded: boolean;
	loading: boolean;
	error: string | undefined;
	loadMoreError: string | undefined;
	inRepo: boolean;
	headCommit: string | null;
	drafts: readonly DraftEntry[];
	commits: readonly GitLogEntry[];
	nextCursor: string | undefined;
	pages: number;
	loadingMore: boolean;
	expandedDays: ReadonlySet<string>;
	closedDays: ReadonlySet<string>;
	todayAll: boolean;
	searchOpen: boolean;
	searchQuery: string;
}

const INITIAL_STATE: LocalHistoryState = {
	loaded: false,
	loading: false,
	error: undefined,
	loadMoreError: undefined,
	inRepo: false,
	headCommit: null,
	drafts: [],
	commits: [],
	nextCursor: undefined,
	pages: 0,
	loadingMore: false,
	expandedDays: new Set(),
	closedDays: new Set(),
	todayAll: false,
	searchOpen: false,
	searchQuery: "",
};

export class LocalHistoryController {
	#files: NodeFiles | undefined;
	#path: string;
	#session: DocumentSession;
	#store: EditorStore;
	#state: LocalHistoryState = INITIAL_STATE;
	#listeners = new Set<() => void>();
	#active = false;
	#loaded = false;
	#stale = false;
	#gen = 0;
	#firstPromise: Promise<void> | undefined;
	#morePromise: Promise<boolean> | undefined;
	#revalidatePromise: Promise<void> | undefined;
	#shownId: string | undefined;
	#commitsEpoch = 0;
	#pumping = false;
	scrollTop = 0;

	constructor(files: NodeFiles | undefined, path: string, session: DocumentSession, store: EditorStore) {
		this.#files = files;
		this.#path = path;
		this.#session = session;
		this.#store = store;
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getSnapshot = (): LocalHistoryState => this.#state;

	#set(patch: Partial<LocalHistoryState>): void {
		this.#state = { ...this.#state, ...patch };
		for (const listener of [...this.#listeners]) listener();
	}

	update(files: NodeFiles | undefined, session: DocumentSession, store: EditorStore): void {
		if (files === this.#files && session === this.#session && store === this.#store) return;
		this.#files = files;
		this.#session = session;
		this.#store = store;
		this.#stale = true;
		if (this.#active && this.capable) void this.loadFirst();
	}

	get capable(): boolean {
		return this.#files?.fileHistory === true;
	}

	get path(): string {
		return this.#path;
	}

	get store(): EditorStore {
		return this.#store;
	}

	get session(): DocumentSession {
		return this.#session;
	}

	activate(shownId?: string): void {
		this.#active = true;
		if (shownId) this.#shownId = shownId;
		if (shownId) this.#revealInView(shownId);
		if (!this.capable) return;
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
		return this.#state.searchOpen || this.#state.searchQuery.trim() !== "";
	}

	#revealInView(id: string): void {
		if (id.startsWith("draft:")) return;
		const commits = this.#state.commits;
		const commit = commits.find((item) => `commit:${item.commit}` === id);
		if (!commit) return;
		const todayKey = dayKeyOf(Date.now());
		const key = dayKeyOf(commit.timestamp);
		if (key === todayKey) {
			const today = commits.filter((item) => dayKeyOf(item.timestamp) === todayKey);
			if (today.findIndex((item) => item.commit === commit.commit) >= TODAY_PREVIEW_ROWS && !this.#state.todayAll) {
				this.#set({ todayAll: true });
			}
			return;
		}
		const open = !this.#state.closedDays.has(key) && this.#state.expandedDays.has(key);
		if (open) return;
		const expandedDays = new Set(this.#state.expandedDays);
		const closedDays = new Set(this.#state.closedDays);
		expandedDays.add(key);
		closedDays.delete(key);
		this.#set({ expandedDays, closedDays });
	}

	loadFirst(): Promise<void> {
		if (!this.capable) return Promise.resolve();
		if (this.#firstPromise) return this.#firstPromise;
		const files = this.#files!;
		const path = this.#path;
		const gen = ++this.#gen;
		this.#morePromise = undefined;
		this.#set({ loading: true, error: undefined, loadMoreError: undefined });
		const run = (async () => {
			const [draftResult, logResult] = await Promise.allSettled([
				files.request("fs.draftList", { path }),
				files.request("git.log", { path, limit: LOCAL_HISTORY_PAGE_LIMIT }),
			]);
			if (gen !== this.#gen) return;
			let error: string | undefined;
			const next: Partial<LocalHistoryState> = { loading: false, loaded: true, pages: 1 };
			if (draftResult.status === "fulfilled") {
				next.drafts = draftResult.value.drafts;
				next.headCommit = draftResult.value.headCommit;
			} else {
				error = errorText(draftResult.reason);
			}
			if (logResult.status === "fulfilled") {
				next.inRepo = logResult.value.inRepo;
				next.headCommit = logResult.value.headCommit;
				next.commits = logResult.value.entries;
				next.nextCursor = logResult.value.nextCursor;
			} else {
				error = error ?? errorText(logResult.reason);
				next.inRepo = false;
				next.commits = [];
				next.nextCursor = undefined;
			}
			this.#commitsEpoch += 1;
			this.#loaded = true;
			this.#set({ ...next, loadMoreError: undefined, ...(error !== undefined ? { error } : {}) });
			if (this.#shownId) this.#revealInView(this.#shownId);
			if (this.#active && this.#filtering()) this.#pump();
		})();
		this.#firstPromise = run;
		void run.finally(() => {
			if (this.#firstPromise === run) this.#firstPromise = undefined;
		});
		return run;
	}

	refresh(): Promise<void> {
		if (!this.capable) return Promise.resolve();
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

	async refreshDrafts(): Promise<void> {
		if (!this.capable || !this.#loaded) return;
		const files = this.#files!;
		const path = this.#path;
		const gen = this.#gen;
		try {
			const result = await files.request("fs.draftList", { path });
			if (gen !== this.#gen) return;
			if (this.#state.headCommit !== result.headCommit) {
				void this.refresh();
				return;
			}
			this.#set({ drafts: result.drafts, headCommit: result.headCommit });
		} catch {
			// A draft list refresh is best-effort; the open list stays usable.
		}
	}

	/** Silent head revalidation on reopen: updates drafts and newest commits without losing loaded pages/reading place. */
	revalidate(): Promise<void> {
		if (!this.capable || !this.#loaded) return Promise.resolve();
		if (this.#revalidatePromise) return this.#revalidatePromise;
		const files = this.#files!;
		const path = this.#path;
		const gen = this.#gen;
		const run = (async () => {
			const [draftResult, logResult] = await Promise.allSettled([
				files.request("fs.draftList", { path }),
				files.request("git.log", { path, limit: LOCAL_HISTORY_PAGE_LIMIT }),
			]);
			if (gen !== this.#gen) return;
			const next: Partial<LocalHistoryState> = { loadMoreError: undefined };
			if (draftResult.status === "fulfilled") next.drafts = draftResult.value.drafts;
			if (logResult.status === "fulfilled") {
				const page = logResult.value;
				if (this.#state.headCommit !== page.headCommit) {
					this.#commitsEpoch += 1;
					this.#morePromise = undefined;
					next.inRepo = page.inRepo;
					next.headCommit = page.headCommit;
					next.commits = page.entries;
					next.nextCursor = page.nextCursor;
					next.pages = 1;
					next.loadingMore = false;
					next.drafts = draftResult.status === "fulfilled" ? draftResult.value.drafts : [];
				} else {
					const existing = this.#state.commits;
					const pageCommits = new Set(page.entries.map((entry) => entry.commit));
					const older = existing.filter((entry) => !pageCommits.has(entry.commit));
					next.inRepo = page.inRepo;
					next.headCommit = page.headCommit;
					next.commits = [...page.entries, ...older];
					next.nextCursor = this.#state.pages > 1 ? this.#state.nextCursor : page.nextCursor;
				}
			}
			this.#set(next);
			if (this.#shownId) this.#revealInView(this.#shownId);
			if (this.#active && this.#filtering()) this.#pump();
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
		if (this.#state.commits.length > 0 && this.#state.nextCursor) void this.loadMore();
		else void this.loadFirst();
	}

	loadMore(auto = false): Promise<boolean> {
		if (!this.capable) return Promise.resolve(false);
		if (this.#morePromise) return this.#morePromise;
		const state = this.#state;
		if (!state.nextCursor || state.loadingMore) return Promise.resolve(false);
		if (auto && (state.pages >= LOCAL_HISTORY_MAX_AUTO_PAGES || state.loadMoreError !== undefined)) return Promise.resolve(false);
		const files = this.#files!;
		const path = this.#path;
		const gen = this.#gen;
		const epoch = this.#commitsEpoch;
		const cursor = state.nextCursor;
		const holder: { run?: Promise<boolean> } = {};
		this.#set({ loadingMore: true, loadMoreError: undefined });
		const run = (async (): Promise<boolean> => {
			try {
				const page = await files.request("git.log", { path, limit: LOCAL_HISTORY_PAGE_LIMIT, cursor });
				if (gen !== this.#gen) return false;
				if (epoch !== this.#commitsEpoch) {
					if (holder.run && this.#morePromise === holder.run) this.#morePromise = undefined;
					return false;
				}
				if (auto && !this.#active) {
					if (holder.run && this.#morePromise === holder.run) this.#morePromise = undefined;
					this.#set({ loadingMore: false });
					return false;
				}
				const known = new Set(this.#state.commits.map((entry) => entry.commit));
				const fresh = page.entries.filter((entry) => !known.has(entry.commit));
				const pages = this.#state.pages + 1;
				if (page.nextCursor === cursor && fresh.length === 0) {
					if (holder.run && this.#morePromise === holder.run) this.#morePromise = undefined;
					this.#set({ loadingMore: false, pages, loadMoreError: "Older commits could not be loaded." });
					return false;
				}
				if (holder.run && this.#morePromise === holder.run) this.#morePromise = undefined;
				this.#set({
					commits: [...this.#state.commits, ...fresh],
					nextCursor: page.nextCursor,
					pages,
					loadingMore: false,
					inRepo: page.inRepo,
					headCommit: page.headCommit,
					loadMoreError: undefined,
				});
				return true;
			} catch (reason) {
				if (gen !== this.#gen) return false;
				if (epoch !== this.#commitsEpoch) {
					if (holder.run && this.#morePromise === holder.run) this.#morePromise = undefined;
					return false;
				}
				if (holder.run && this.#morePromise === holder.run) this.#morePromise = undefined;
				this.#set({ loadingMore: false, loadMoreError: errorText(reason) });
				return false;
			}
		})();
		holder.run = run;
		this.#morePromise = run;
		return run;
	}

	#pump(): void {
		if (this.#pumping || !this.#active || !this.capable) return;
		if (!this.#filtering()) return;
		this.#pumping = true;
		void (async () => {
			try {
				while (
					this.#active &&
					this.capable &&
					this.#filtering() &&
					this.#state.nextCursor &&
					this.#state.pages < LOCAL_HISTORY_MAX_AUTO_PAGES &&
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

	setScrollTop(top: number): void {
		this.scrollTop = top;
	}

	toggleDay(dayKey: string): void {
		const todayKey = dayKeyOf(Date.now());
		const open = !this.#state.closedDays.has(dayKey) && (dayKey === todayKey || this.#state.expandedDays.has(dayKey));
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
}

/** Debounce before a save's post-HEAD draft snapshot is sent. */
export const DRAFT_SNAPSHOT_DEBOUNCE_MS = 500;
/** Same cap as `LIMITS.maxDraftSnapshotBytes`; larger files are skipped silently. */
export const MAX_DRAFT_SNAPSHOT_BYTES = LIMITS.maxDraftSnapshotBytes;

export function canSnapshotDraft(text: string): boolean {
	return new TextEncoder().encode(text).byteLength <= MAX_DRAFT_SNAPSHOT_BYTES;
}

/** Fire-and-forget post-HEAD draft snapshot; never rejects. */
export function snapshotLocalDraft(
	files: NodeFiles | undefined,
	path: string,
	content: string,
	summary?: string,
): Promise<boolean> {
	if (!files?.fileHistory || !canSnapshotDraft(content)) return Promise.resolve(false);
	return files
		.request("fs.draftSnapshot", {
			path,
			content,
			...(summary ? { summary: summary.slice(0, 200) } : {}),
		})
		.then((result) => result.recorded, () => false);
}

export interface DraftSnapshotter {
	schedule(content: string, summary?: string): void;
	/** Sends a pending debounced snapshot now instead of dropping it. */
	flush(): Promise<void>;
	dispose(): void;
}

/** Coalesces bursts of saves into one draft snapshot; only the newest content in a burst is sent. */
export function createDraftSnapshotter(
	files: NodeFiles | (() => NodeFiles | undefined),
	path: string,
	onRecorded?: () => void,
): DraftSnapshotter {
	const filesNow = (): NodeFiles | undefined => (typeof files === "function" ? files() : files);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let pending: { content: string; summary?: string } | undefined;
	let running = false;
	let disposed = false;
	let flushRequested = false;
	let active: Promise<void> | undefined;

	function arm(): void {
		clearTimeout(timer);
		timer = setTimeout(() => {
			timer = undefined;
			void send();
		}, DRAFT_SNAPSHOT_DEBOUNCE_MS);
	}

	async function send(): Promise<void> {
		if (running || disposed || !pending) return;
		const job = pending;
		pending = undefined;
		if (!canSnapshotDraft(job.content)) return;
		const liveFiles = filesNow();
		if (!liveFiles?.fileHistory) return;
		running = true;
		const run = (async () => {
			try {
				await liveFiles.request("fs.draftSnapshot", {
					path,
					content: job.content,
					...(job.summary ? { summary: job.summary.slice(0, 200) } : {}),
				});
				if (!disposed) onRecorded?.();
			} catch {
				// Fire-and-forget: an offline or older node keeps the file as it is.
			} finally {
				running = false;
				if (pending && !disposed && !flushRequested) arm();
			}
		})();
		active = run;
		await run;
		if (active === run) active = undefined;
	}

	function flush(): Promise<void> {
		if (disposed) return Promise.resolve();
		clearTimeout(timer);
		timer = undefined;
		if (running) {
			flushRequested = true;
			return (active ?? Promise.resolve()).then(() => {
				flushRequested = false;
				return flush();
			});
		}
		if (!pending) return Promise.resolve();
		return send();
	}

	return {
		schedule(content: string, summary?: string) {
			if (disposed || !filesNow()?.fileHistory || !canSnapshotDraft(content)) return;
			pending = { content, ...(summary ? { summary: summary.slice(0, 200) } : {}) };
			arm();
		},
		flush,
		dispose() {
			disposed = true;
			pending = undefined;
			flushRequested = false;
			clearTimeout(timer);
			timer = undefined;
		},
	};
}

/** One snapshot manager per EditorStore so tab switches and late saves never drop file A's pending snapshot. */
export class DraftSnapshotManager {
	#files: NodeFiles | undefined;
	#snapshotters = new Map<string, DraftSnapshotter>();
	#observer: ((path: string) => void) | undefined;
	#stopSave: () => void;
	#stopDispose: () => void;

	constructor(store: EditorStore) {
		this.#stopSave = store.onDidSave((event) => {
			if (!this.#files?.fileHistory) return;
			this.schedule(event.path, event.submittedText);
		});
		this.#stopDispose = store.onDispose(() => {
			void this.flush();
			this.dispose();
		});
	}

	setFiles(files: NodeFiles | undefined): void {
		this.#files = files;
	}

	setObserver(observer: ((path: string) => void) | undefined): void {
		this.#observer = observer;
	}

	schedule(path: string, content: string, summary?: string): void {
		const files = this.#files;
		if (!files?.fileHistory) return;
		let snapshotter = this.#snapshotters.get(path);
		if (!snapshotter) {
			snapshotter = createDraftSnapshotter(() => this.#files, path, () => this.#observer?.(path));
			this.#snapshotters.set(path, snapshotter);
		}
		snapshotter.schedule(content, summary);
	}

	async flush(): Promise<void> {
		await Promise.all([...this.#snapshotters.values()].map((snapshotter) => snapshotter.flush()));
	}

	dispose(): void {
		for (const snapshotter of this.#snapshotters.values()) snapshotter.dispose();
		this.#snapshotters.clear();
		this.#stopSave();
		this.#stopDispose();
	}
}

const snapshotManagers = new WeakMap<EditorStore, DraftSnapshotManager>();

export function draftSnapshotManager(store: EditorStore): DraftSnapshotManager {
	let manager = snapshotManagers.get(store);
	if (!manager) {
		manager = new DraftSnapshotManager(store);
		snapshotManagers.set(store, manager);
	}
	return manager;
}
