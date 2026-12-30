import { NodeRequestError } from "./channel";
import type { DirEntry } from "./contract";
import { type NodeFiles, within } from "./files";

export interface DirView {
	status: "loading" | "ready" | "failed";
	entries: DirEntry[];
	/** The node listed only the first `maxReadDirEntries` names. */
	truncated: boolean;
	error?: string;
	/** False when the node refused a watch for it: it shows the listing as it was. */
	watched: boolean;
}

export interface TreeSnapshot {
	root: string;
	expanded: ReadonlySet<string>;
	dirs: ReadonlyMap<string, DirView>;
}

/** Watches for directory listings never take more than these of a channel's 64, leaving the rest to open files. */
export const TREE_WATCH_BUDGET = 40;

/** Bounded LRU of collapsed directory listings retained for 0ms re-expand until invalidated. */
export const TREE_DIR_CACHE_MAX = 256;

interface CachedDirListing {
	entries: DirEntry[];
	truncated: boolean;
}

/**
 * The file tree under one root on one channel: directories load when expanded (`fs.readDir`), refresh on their
 * watch's `fs.changed`, and retain their last ready listing when collapsed so re-expanding is 0ms while
 * silently revalidating in the background (invalidated on `fs.changed` or manual refresh).
 */
export class FileTree {
	readonly files: NodeFiles;
	readonly root: string;
	#expanded = new Set<string>();
	#dirs = new Map<string, DirView>();
	#cache = new Map<string, CachedDirListing>();
	#watches = new Map<string, () => void>();
	#loads = new Map<string, number>();
	#listeners = new Set<() => void>();
	#snapshot: TreeSnapshot;
	#disposed = false;

	constructor(files: NodeFiles, root: string, expanded: Iterable<string> = []) {
		this.files = files;
		this.root = root;
		this.#snapshot = { root, expanded: new Set(), dirs: new Map() };
		this.expand(root);
		for (const dir of expanded) if (dir !== root && within(dir, root)) this.expand(dir);
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getSnapshot = (): TreeSnapshot => this.#snapshot;

	/** True when `dir` has a retained listing ready for 0ms re-expand. */
	hasCached(dir: string): boolean {
		return this.#cache.has(dir);
	}

	/** Invalidates retained collapsed listings at or under `dir` (or all retained listings when omitted). */
	invalidate(dir?: string): void {
		if (!dir) {
			this.#cache.clear();
			return;
		}
		for (const cachedDir of [...this.#cache.keys()]) {
			if (within(cachedDir, dir)) {
				this.#cache.delete(cachedDir);
			}
		}
	}

	toggle(dir: string): void {
		if (this.#expanded.has(dir)) this.collapse(dir);
		else this.expand(dir);
	}

	expand(dir: string): void {
		if (this.#disposed || this.#expanded.has(dir)) return;
		this.#expanded.add(dir);
		const cached = this.#cache.get(dir);
		if (cached) {
			this.#touchCache(dir, cached);
			this.#dirs.set(dir, {
				status: "ready",
				entries: cached.entries,
				truncated: cached.truncated,
				watched: false,
			});
		} else {
			this.#dirs.set(dir, { status: "loading", entries: [], truncated: false, watched: false });
		}
		this.#emit();
		if (this.#watches.size < TREE_WATCH_BUDGET) {
			const watch = this.files.watch(dir, (kind) => {
				if (kind === "gone") this.#watches.delete(dir);
				this.invalidate(dir);
				void this.refresh(dir);
			});
			this.#watches.set(dir, watch.stop);
			void watch.ready.then((ok) => this.#update(dir, { watched: ok }));
		}
		void this.refresh(dir);
	}

	/** Collapses `dir` and everything open below it, retaining ready listings for 0ms re-expand. */
	collapse(dir: string): void {
		for (const open of [...this.#expanded]) {
			if (!within(open, dir)) continue;
			const view = this.#dirs.get(open);
			if (view?.status === "ready") {
				this.#touchCache(open, { entries: view.entries, truncated: view.truncated });
			}
			this.#expanded.delete(open);
			this.#dirs.delete(open);
			this.#watches.get(open)?.();
			this.#watches.delete(open);
		}
		this.#emit();
	}

	/** Lists `dir` again; a slower, older listing never replaces a newer one. */
	async refresh(dir: string): Promise<void> {
		if (!this.#expanded.has(dir)) {
			this.invalidate(dir);
			return;
		}
		const load = (this.#loads.get(dir) ?? 0) + 1;
		this.#loads.set(dir, load);
		try {
			const { entries, truncated } = await this.files.readDir(dir);
			if (this.#loads.get(dir) !== load) return;
			const nextEntries = Array.isArray(entries) ? entries : [];
			const nextTruncated = Boolean(truncated);
			this.#touchCache(dir, { entries: nextEntries, truncated: nextTruncated });
			// Names stay as the node sent them, so paths built from them name the real files; views sanitize them.
			this.#update(dir, {
				status: "ready",
				entries: nextEntries,
				truncated: nextTruncated,
				error: undefined,
			});
		} catch (error) {
			if (this.#loads.get(dir) !== load) return;
			this.#cache.delete(dir);
			const message =
				error instanceof NodeRequestError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
			this.#update(dir, { status: "failed", error: message });
		}
	}

	dispose(): void {
		this.#disposed = true;
		for (const stop of this.#watches.values()) stop();
		this.#watches.clear();
		this.#cache.clear();
		this.#listeners.clear();
	}

	#touchCache(dir: string, listing: CachedDirListing): void {
		if (this.#cache.has(dir)) this.#cache.delete(dir);
		this.#cache.set(dir, listing);
		while (this.#cache.size > TREE_DIR_CACHE_MAX) {
			const oldest = this.#cache.keys().next().value;
			if (oldest === undefined || oldest === dir) break;
			this.#cache.delete(oldest);
		}
	}

	#update(dir: string, change: Partial<DirView>): void {
		const current = this.#dirs.get(dir);
		if (!current || this.#disposed) return;
		this.#dirs.set(dir, { ...current, ...change });
		this.#emit();
	}

	#emit(): void {
		this.#snapshot = { root: this.root, expanded: new Set(this.#expanded), dirs: new Map(this.#dirs) };
		for (const listener of this.#listeners) listener();
	}
}

/** Directory entries in display order: directories first, then by name; dotfiles only when `hidden`. */
export function visibleEntries(entries: readonly DirEntry[], hidden: boolean): DirEntry[] {
	return entries
		.filter((entry) => hidden || !entry.name.startsWith("."))
		.sort((a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name));
}

/**
 * The tree's root for a pane: the innermost of `roots` (the node's worktrees and folders) holding its cwd, else the
 * cwd itself; without a pane, the first root, else the node's home.
 */
export function rootFor(roots: readonly { path: string }[], cwd: string | undefined, home: string): string {
	if (!cwd) return roots[0]?.path ?? home;
	let best: string | undefined;
	for (const root of roots) if (within(cwd, root.path) && (!best || root.path.length > best.length)) best = root.path;
	return best ?? cwd;
}
