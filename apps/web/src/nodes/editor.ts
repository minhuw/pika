import { NodeRequestError } from "./channel";
import { diffSpec, type DiffMode, type DiffSource } from "./changes";
import type { Expected, Stat } from "./contract";
import { baseName, decodeText, type NodeFiles } from "./files";

/**
 * How long after this window saves a file its watch's events are taken for the save's own echo. Orca uses about 3 s
 * for remote files. A change that lands inside the window is not lost: the file is read again when it ends.
 */
export const ECHO_WINDOW_MS = 3_000;
/** Maximum number of clean background editor tabs kept hydrated with buffers & fs.watch subscriptions. */
export const MAX_HYDRATED_EDITOR_TABS = 16;

export type TabBody =
	| { kind: "loading" }
	/** `saved` is the content as last read or written, with its `stat`; `text` is the buffer. */
	| { kind: "text"; text: string; saved: string; stat: Stat }
	| { kind: "binary"; size: number }
	| { kind: "too_large" }
	| { kind: "missing" }
	| { kind: "failed"; message: string };

/** The file on the node no longer matches what this tab last read or wrote. */
export type DiskChange =
	/** A save was refused: the file changed since it was read. `stat` is absent when the file is gone. */
	| { kind: "conflict"; stat?: Stat; text?: string }
	/** The watch saw other content while the buffer had edits. */
	| { kind: "changed"; stat: Stat; text?: string }
	| { kind: "deleted" };

export interface Reveal {
	line: number;
	column: number;
	/** Changes with every request, so asking for the same place again reveals it again. */
	serial: number;
}

export interface FileTab {
	kind: "file";
	key: string;
	path: string;
	name: string;
	body: TabBody;
	saving: boolean;
	saveError?: string;
	disk?: DiskChange;
	/** Shows the disk's content beside the buffer (Monaco's diff editor). */
	compare: boolean;
	/** Whether the node watches the file for this tab. */
	watched: boolean;
	reveal?: Reveal;
}

export interface DiffTab {
	kind: "diff";
	key: string;
	path: string;
	name: string;
	mode: DiffMode;
	/** A staged rename's source: `HEAD`'s side is read there. */
	from?: string;
	status: "loading" | "ready" | "failed";
	original: string;
	modified: string;
	labels: readonly [string, string];
	/** A side the editor cannot show as text; both sides are then empty. */
	blocked?: { side: "original" | "modified"; reason: "binary" | "too_large" };
	error?: string;
}

export type EditorTab = FileTab | DiffTab;

export interface EditorSnapshot {
	tabs: readonly EditorTab[];
}

export type SaveResult = "saved" | "conflict" | "failed" | "skipped";

const fileKey = (path: string): string => `file:${path}`;
const diffKey = (path: string, mode: DiffMode): string => `diff:${mode}:${path}`;

/** One side of a diff as read from the node. */
type Side = { kind: "text"; text: string } | { kind: "absent" } | { kind: "binary" } | { kind: "too_large" };

/** Diff tabs that show the file on disk, and so follow its watch. */
const watchesDisk = (tab: EditorTab, path: string): boolean => tab.path === path && (tab.kind === "file" || tab.mode !== "staged");

export const isDirty = (tab: EditorTab): boolean => tab.kind === "file" && tab.body.kind === "text" && tab.body.text !== tab.body.saved;

const messageOf = (error: unknown): string =>
	error instanceof NodeRequestError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);

interface Echo {
	/** Events count as echoes until then; `Infinity` while the write is in flight. */
	until: number;
	missed: boolean;
	timer?: ReturnType<typeof setTimeout>;
}

export interface EditorStoreOptions {
	echoWindowMs?: number;
	now?: () => number;
	/** Maximum number of hydrated tabs before clean background tabs are LRU-dehydrated. Defaults to `MAX_HYDRATED_EDITOR_TABS`. */
	maxHydratedTabs?: number;
}

/**
 * One node's editor tabs: remote files read with `fs.read`, saved with `fs.write` only if unchanged since (their
 * `mtimeMs` and `size`), and watched with `fs.watch`. A refused save, or a change seen while the buffer has edits, is
 * kept as `disk` for the user to reload, overwrite, or compare. Diff tabs show a file against the index or `HEAD`.
 */
export class EditorStore {
	#files: NodeFiles | undefined;
	#tabs: EditorTab[] = [];
	#watches = new Map<string, () => void>();
	#echo = new Map<string, Echo>();
	#serial = 0;
	/** The latest refresh of each diff tab: an older one's answer is dropped. */
	#diffRuns = new Map<string, number>();
	#listeners = new Set<() => void>();
	#snapshot: EditorSnapshot = { tabs: [] };
	#echoWindowMs: number;
	#now: () => number;
	#maxHydratedTabs: number;
	/** Insertion-ordered MRU tracker (oldest first, newest last) for LRU dehydration of clean background tabs. */
	#lru = new Set<string>();
	/** Currently visible/active tab keys that must never be dehydrated by LRU eviction. */
	#pinnedKeys: ReadonlySet<string> = new Set();

	constructor(options: EditorStoreOptions = {}) {
		this.#echoWindowMs = options.echoWindowMs ?? ECHO_WINDOW_MS;
		this.#now = options.now ?? Date.now;
		this.#maxHydratedTabs = Math.max(1, options.maxHydratedTabs ?? MAX_HYDRATED_EDITOR_TABS);
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getSnapshot = (): EditorSnapshot => this.#snapshot;

	get files(): NodeFiles | undefined {
		return this.#files;
	}

	tab(key: string): EditorTab | undefined {
		return this.#tabs.find((tab) => tab.key === key);
	}

	/** Marks `key` as most-recently-used so LRU dehydration preserves recently visited tabs. */
	touch(key: string): void {
		if (!this.tab(key)) return;
		this.#touch(key);
	}

	/** Updates the set of currently visible/active tab keys that must not be LRU-dehydrated, then enforces the LRU cap. */
	setPinnedKeys(keys: ReadonlySet<string>): void {
		this.#pinnedKeys = keys;
		for (const key of keys) {
			if (this.tab(key)) this.#touch(key);
		}
		this.#evictOverflow();
	}

	/**
	 * Dehydrates a clean background tab by releasing its text buffer and `fs.watch` subscription.
	 * Returns `false` if the tab is dirty, saving, has unresolved disk changes, or is pinned.
	 */
	dehydrate(key: string): boolean {
		const tab = this.tab(key);
		if (!tab || !this.#canDehydrate(tab)) return false;
		this.#removeTab(tab);
		this.#emit();
		return true;
	}

	/**
	 * The channel's file layer, or undefined while disconnected. A new channel watches every open file again and reads
	 * it, so a change made while the page was away shows up like any other.
	 */
	setFiles(files: NodeFiles | undefined): void {
		if (files === this.#files) return;
		for (const stop of this.#watches.values()) stop();
		this.#watches.clear();
		this.#files = files;
		this.#tabs = this.#tabs.map((tab) => (tab.kind === "file" ? { ...tab, watched: false } : tab));
		this.#emit();
		if (!files) return;
		for (const tab of this.#tabs) {
			if (tab.kind === "diff") {
				void this.refreshDiff(tab.key);
				continue;
			}
			if (tab.body.kind === "text") {
				this.#watch(tab.path);
				void this.#verify(tab.path);
			} else if (tab.body.kind === "loading" || tab.body.kind === "failed") void this.#load(tab.path);
		}
	}

	/** Opens `path` in a tab, and reveals `at` when given. */
	async open(path: string, at?: { line?: number; column?: number }): Promise<void> {
		const key = fileKey(path);
		const reveal = at?.line ? { line: at.line, column: at.column ?? 1, serial: ++this.#serial } : undefined;
		const existing = this.tab(key);
		if (existing) {
			this.#touch(key);
			if (reveal) this.#replace(key, { reveal });
			return;
		}
		this.#tabs = [...this.#tabs, { kind: "file", key, path, name: baseName(path), body: { kind: "loading" }, saving: false, compare: false, watched: false, ...(reveal ? { reveal } : {}) }];
		this.#touch(key);
		this.#evictOverflow(key);
		this.#emit();
		await this.#load(path);
	}

	/**
	 * Opens a diff of `path` (`diffSpec`): the index against the working file, `HEAD` (at `from`, a staged rename's
	 * source) against the index when staged, or nothing against a new file.
	 */
	async openDiff(path: string, mode: DiffMode, from?: string): Promise<void> {
		const key = diffKey(path, mode);
		const existing = this.tab(key);
		if (!existing) {
			const { labels } = diffSpec(mode, path, from);
			const tab: DiffTab = { kind: "diff", key, path, name: baseName(path), mode, status: "loading", original: "", modified: "", labels };
			if (from) tab.from = from;
			this.#tabs = [...this.#tabs, tab];
			this.#touch(key);
			this.#evictOverflow(key);
			this.#emit();
		} else {
			this.#touch(key);
			if (existing.kind === "diff" && existing.from !== from) this.#replace(key, { from });
		}
		await this.refreshDiff(key);
	}

	/**
	 * Reads both sides of a diff again. A diff on screen keeps showing while it does; a refresh started later wins over
	 * an earlier one still in flight. A diff against the file on disk watches it, so it follows every save.
	 */
	async refreshDiff(key: string): Promise<void> {
		const tab = this.tab(key);
		const files = this.#files;
		if (tab?.kind !== "diff") return;
		if (!files) return this.#replace(key, { status: "failed", error: "The node is not connected." });
		const run = (this.#diffRuns.get(key) ?? 0) + 1;
		this.#diffRuns.set(key, run);
		if (tab.status !== "ready") this.#replace(key, { status: "loading", error: undefined });
		const spec = diffSpec(tab.mode, tab.path, tab.from);
		let sides: [Side, Side];
		try {
			sides = await Promise.all([this.#side(files, spec.original), this.#side(files, spec.modified)]);
		} catch (error) {
			if (this.#diffRuns.get(key) !== run || files !== this.#files) return;
			this.#replace(key, {
				status: "failed",
				error: messageOf(error),
			});
			return;
		}
		if (this.#diffRuns.get(key) !== run || files !== this.#files) return;
		const [original, modified] = sides;
		const blocked = original.kind === "binary" || original.kind === "too_large" ? { side: "original" as const, reason: original.kind }
			: modified.kind === "binary" || modified.kind === "too_large" ? { side: "modified" as const, reason: modified.kind }
				: undefined;
		this.#replace(key, {
			status: "ready",
			error: undefined,
			blocked,
			original: !blocked && original.kind === "text" ? original.text : "",
			modified: !blocked && modified.kind === "text" ? modified.text : "",
		});
		if (tab.mode !== "staged" && modified.kind !== "absent") this.#watch(tab.path);
	}

	/** Refreshes the diffs of `paths` (absolute), as a new git status names them: staging changes no file on disk. */
	refreshDiffs(paths: Iterable<string>): void {
		const stale = new Set(paths);
		for (const tab of this.#tabs) if (tab.kind === "diff" && (stale.has(tab.path) || (tab.from && stale.has(tab.from)))) void this.refreshDiff(tab.key);
	}

	close(key: string): void {
		const tab = this.tab(key);
		if (!tab) return;
		this.#removeTab(tab);
		this.#emit();
	}

	/** The buffer's content after an edit. */
	edit(key: string, text: string): void {
		const tab = this.tab(key);
		if (tab?.kind !== "file" || tab.body.kind !== "text" || tab.body.text === text) return;
		this.#touch(key);
		this.#replace(key, { body: { ...tab.body, text }, saveError: undefined });
	}

	/** Writes the buffer if the file is still as last read or written. */
	async save(key: string): Promise<SaveResult> {
		const tab = this.tab(key);
		if (tab?.kind !== "file" || tab.body.kind !== "text" || tab.saving) return "skipped";
		const expected: Expected = tab.disk?.kind === "deleted" ? { absent: true } : { mtimeMs: tab.body.stat.mtimeMs, size: tab.body.stat.size };
		return this.#write(tab, expected);
	}

	/** Writes the buffer over whatever the file now is. */
	async overwrite(key: string): Promise<SaveResult> {
		const tab = this.tab(key);
		if (tab?.kind !== "file" || tab.body.kind !== "text" || tab.saving) return "skipped";
		const stat = tab.disk && tab.disk.kind !== "deleted" ? tab.disk.stat : undefined;
		return this.#write(tab, stat ? { mtimeMs: stat.mtimeMs, size: stat.size } : tab.disk ? { absent: true } : { mtimeMs: tab.body.stat.mtimeMs, size: tab.body.stat.size });
	}

	/** Drops the buffer's edits and reads the file again. */
	async reload(key: string): Promise<void> {
		const tab = this.tab(key);
		if (tab?.kind !== "file") return;
		this.#replace(key, { disk: undefined, compare: false, saveError: undefined });
		await this.#load(tab.path, true);
	}

	/** Shows or hides the disk's content beside the buffer; reads it when the tab does not have it yet. */
	async compare(key: string, on: boolean): Promise<void> {
		const tab = this.tab(key);
		if (tab?.kind !== "file") return;
		this.#replace(key, { compare: on });
		const disk = tab.disk;
		const files = this.#files;
		if (!on || !files || !disk || disk.kind === "deleted" || disk.text !== undefined) return;
		try {
			const read = await files.read(tab.path);
			this.#replaceDisk(key, { ...disk, stat: read.stat, text: decodeText(read.encoding, read.data) });
		} catch (error) {
			if (error instanceof NodeRequestError && error.code === "not_found") this.#replaceDisk(key, { kind: "deleted" });
			else this.#replace(key, { saveError: messageOf(error) });
		}
	}

	dispose(): void {
		for (const stop of this.#watches.values()) stop();
		this.#watches.clear();
		for (const echo of this.#echo.values()) clearTimeout(echo.timer);
		this.#echo.clear();
		this.#diffRuns.clear();
		this.#lru.clear();
		this.#pinnedKeys = new Set();
		this.#listeners.clear();
	}

	#touch(key: string): void {
		this.#lru.delete(key);
		this.#lru.add(key);
	}

	#canDehydrate(tab: EditorTab, protectKey?: string): boolean {
		if (protectKey === tab.key || this.#pinnedKeys.has(tab.key)) return false;
		if (isDirty(tab)) return false;
		if (tab.kind === "file" && (tab.saving || tab.disk !== undefined || tab.compare)) return false;
		return true;
	}

	#removeTab(tab: EditorTab): void {
		this.#tabs = this.#tabs.filter((item) => item.key !== tab.key);
		this.#lru.delete(tab.key);
		this.#diffRuns.delete(tab.key);
		// A file tab and a diff of it share the path's watch.
		if (!this.#tabs.some((other) => watchesDisk(other, tab.path))) this.#unwatch(tab.path);
	}

	#evictOverflow(protectKey?: string): void {
		let evicted = false;
		while (this.#tabs.length > this.#maxHydratedTabs) {
			let victim: EditorTab | undefined;
			for (const candidateKey of this.#lru) {
				const candidate = this.tab(candidateKey);
				if (!candidate) {
					this.#lru.delete(candidateKey);
					continue;
				}
				if (this.#canDehydrate(candidate, protectKey)) {
					victim = candidate;
					break;
				}
			}
			if (!victim) break;
			this.#removeTab(victim);
			evicted = true;
		}
		if (evicted && !protectKey) this.#emit();
	}

	/** A side's content: not found (a new or deleted file) is absent; binary and too large are named, not shown. */
	async #side(files: NodeFiles, source: DiffSource): Promise<Side> {
		if (source.ref === "none") return { kind: "absent" };
		try {
			const read = source.ref === "working" ? await files.read(source.path) : await files.request("fs.gitShow", { path: source.path, ref: source.ref });
			return read.encoding === "utf8" ? { kind: "text", text: read.data } : { kind: "binary" };
		} catch (error) {
			if (error instanceof NodeRequestError && error.code === "not_found") return { kind: "absent" };
			if (error instanceof NodeRequestError && error.code === "too_large") return { kind: "too_large" };
			throw error;
		}
	}

	async #load(path: string, force = false): Promise<void> {
		const key = fileKey(path);
		const files = this.#files;
		if (!files) {
			if (this.tab(key)) this.#replace(key, { body: { kind: "failed", message: "The node is not connected." } });
			return;
		}
		let body: TabBody;
		try {
			const read = await files.read(path);
			body =
				read.encoding === "utf8"
					? { kind: "text", text: read.data, saved: read.data, stat: read.stat }
					: { kind: "binary", size: read.stat.size };
		} catch (error) {
			const code = error instanceof NodeRequestError ? error.code : undefined;
			body = code === "too_large" ? { kind: "too_large" } : code === "not_found" ? { kind: "missing" } : { kind: "failed", message: messageOf(error) };
		}
		const tab = this.tab(key);
		if (tab?.kind !== "file" || files !== this.#files) return;
		// A reload discards the buffer; a first load never has one.
		if (!force && tab.body.kind === "text") return;
		this.#replace(key, { body });
		if (body.kind === "text") this.#watch(path);
	}

	async #write(tab: FileTab, expected: Expected): Promise<SaveResult> {
		const files = this.#files;
		if (tab.body.kind !== "text") return "skipped";
		if (!files) {
			this.#replace(tab.key, { saveError: "The node is not connected." });
			return "failed";
		}
		const text = tab.body.text;
		this.#replace(tab.key, { saving: true, saveError: undefined });
		this.#startEcho(tab.path);
		try {
			const { stat } = await files.request("fs.write", { path: tab.path, encoding: "utf8", data: text, expected });
			const current = this.tab(tab.key);
			this.#endEcho(tab.path);
			if (current?.kind !== "file" || current.body.kind !== "text") return "saved";
			this.#replace(tab.key, { saving: false, disk: undefined, compare: false, body: { ...current.body, saved: text, stat } });
			if (!this.#watches.has(tab.path)) this.#watch(tab.path);
			return "saved";
		} catch (error) {
			this.#echo.delete(tab.path);
			if (error instanceof NodeRequestError && error.code === "conflict") {
				this.#replace(tab.key, { saving: false, disk: error.current ? { kind: "conflict", stat: error.current } : { kind: "conflict" } });
				return "conflict";
			}
			this.#replace(tab.key, { saving: false, saveError: messageOf(error) });
			return "failed";
		}
	}

	/** Every event from here until the write's reply plus the window is the write's own. */
	#startEcho(path: string): void {
		const old = this.#echo.get(path);
		clearTimeout(old?.timer);
		this.#echo.set(path, { until: Infinity, missed: old?.missed ?? false });
	}

	#endEcho(path: string): void {
		const echo = this.#echo.get(path);
		if (!echo) return;
		echo.until = this.#now() + this.#echoWindowMs;
		echo.timer = setTimeout(() => {
			if (this.#echo.get(path) !== echo) return;
			this.#echo.delete(path);
			// Something changed during the window: the save's echo, or a real change hidden behind it. A read tells.
			if (echo.missed) void this.#verify(path);
		}, this.#echoWindowMs);
	}

	#watch(path: string): void {
		const files = this.#files;
		if (!files || this.#watches.has(path)) return;
		const watch = files.watch(path, (kind) => this.#changed(path, kind));
		this.#watches.set(path, watch.stop);
		void watch.ready.then((ok) => {
			if (this.#files !== files) return;
			if (!ok) this.#watches.delete(path);
			const tab = this.tab(fileKey(path));
			if (tab?.kind === "file") this.#replace(tab.key, { watched: ok });
		});
	}

	#unwatch(path: string): void {
		this.#watches.get(path)?.();
		this.#watches.delete(path);
		clearTimeout(this.#echo.get(path)?.timer);
		this.#echo.delete(path);
	}

	#changed(path: string, kind: "change" | "rename" | "gone"): void {
		if (kind === "gone") {
			this.#watches.delete(path);
			const tab = this.tab(fileKey(path));
			if (tab?.kind === "file") this.#replace(tab.key, { watched: false });
		}
		// Diffs follow the file, the save's own echo included: it is a change against the index.
		for (const tab of this.#tabs) if (tab.kind === "diff" && watchesDisk(tab, path)) void this.refreshDiff(tab.key);
		if (this.tab(fileKey(path))?.kind !== "file") return;
		const echo = this.#echo.get(path);
		if (echo && this.#now() < echo.until) {
			echo.missed = true;
			return;
		}
		void this.#verify(path);
	}

	/** Reads the file and compares it with the tab: the same content adopts the new stat, other content reloads a clean buffer and is kept as `disk` for one with edits. */
	async #verify(path: string): Promise<void> {
		const key = fileKey(path);
		const files = this.#files;
		if (!files) return;
		let read;
		try {
			read = await files.read(path);
		} catch (error) {
			const tab = this.tab(key);
			if (tab?.kind !== "file" || tab.body.kind !== "text") return;
			if (error instanceof NodeRequestError && error.code === "not_found") this.#replace(key, { disk: { kind: "deleted" }, watched: false });
			return;
		}
		const tab = this.tab(key);
		if (tab?.kind !== "file" || tab.body.kind !== "text" || files !== this.#files || tab.saving) return;
		if (read.stat.hash === tab.body.stat.hash) {
			this.#replace(key, { body: { ...tab.body, stat: read.stat }, ...(tab.disk?.kind === "changed" || tab.disk?.kind === "deleted" ? { disk: undefined } : {}) });
			if (!this.#watches.has(path)) this.#watch(path);
			return;
		}
		const text = read.encoding === "utf8" ? read.data : undefined;
		if (!isDirty(tab) && text !== undefined) {
			this.#replace(key, { body: { kind: "text", text, saved: text, stat: read.stat }, disk: undefined, compare: false });
		} else {
			// A refused save stays a conflict: the banner keeps saying the save was not written.
			const kind = tab.disk?.kind === "conflict" ? "conflict" : "changed";
			this.#replace(key, { disk: { kind, stat: read.stat, ...(text !== undefined ? { text } : {}) } });
		}
		if (!this.#watches.has(path)) this.#watch(path);
	}

	#replaceDisk(key: string, disk: DiskChange): void {
		this.#replace(key, { disk });
	}

	#replace(key: string, change: Partial<FileTab> | Partial<DiffTab>): void {
		let found = false;
		this.#tabs = this.#tabs.map((tab) => {
			if (tab.key !== key) return tab;
			found = true;
			const next = { ...tab, ...change } as EditorTab;
			for (const [name, value] of Object.entries(change)) if (value === undefined) delete (next as unknown as Record<string, unknown>)[name];
			return next;
		});
		if (found) this.#emit();
	}

	#emit(): void {
		this.#snapshot = { tabs: this.#tabs };
		for (const listener of this.#listeners) listener();
	}
}
