import { conflictsIn, merge, pick } from "@pika/docs-text/merge";
import { recordTheirsChosen } from "../documents/fileRemarks";
import { type DiffMode, type DiffSource, diffSpec } from "./changes";
import { NodeRequestError } from "./channel";
import type { NodeLspClient } from "./client/lsp";
import type { Expected, Stat } from "./contract";
import { DocumentSync, type DocumentTab, type Keeping, type UndoStep } from "./document-sync";
import { spliceRaw, toLf } from "./document-text";
import { baseName, decodeText, type NodeFiles, normalizePosixPath } from "./files";

/**
 * How long after this window saves a file its watch's events are taken for the save's own echo. Orca uses about 3 s
 * for remote files. A change that lands inside the window is not lost: the file is read again when it ends.
 */
export const ECHO_WINDOW_MS = 3_000;
/** Maximum number of clean background editor tabs kept hydrated with buffers & fs.watch subscriptions. */
export const MAX_HYDRATED_EDITOR_TABS = 16;

/**
 * Splits at most ONE leading UTF-8 BOM (`U+FEFF`) from a raw disk UTF-8 string.
 * Any second literal `\uFEFF` remains ordinary document content so double-BOM files never lose data.
 */
export function splitLeadingBom(rawText: string): { hasLeadingBom: boolean; bodyText: string } {
	if (rawText.charCodeAt(0) === 0xfeff) {
		return { hasLeadingBom: true, bodyText: rawText.slice(1) };
	}
	return { hasLeadingBom: false, bodyText: rawText };
}

/** Synthesizes the exact UTF-8 disk string by re-prepending the encoding BOM when `hasLeadingBom` is true. */
export function synthesizeDiskText(bodyText: string, hasLeadingBom: boolean): string {
	return hasLeadingBom ? `\uFEFF${bodyText}` : bodyText;
}

export type TabBody =
	| { kind: "loading" }
	/** `saved` is the single-BOM-stripped content as last read or written; `hasLeadingBom` tracks encoding BOM metadata. */
	| {
			kind: "text";
			text: string;
			saved: string;
			stat: Stat;
			hasLeadingBom: boolean;
			savedHasLeadingBom: boolean;
	  }
	| { kind: "binary"; size: number }
	| { kind: "too_large" }
	| { kind: "missing" }
	| { kind: "failed"; message: string };

/** The file on the node no longer matches what this tab last read or wrote. */
export type DiskChange =
	/** A save was refused: the file changed since it was read. `stat` is absent when the file is gone. */
	| { kind: "conflict"; stat?: Stat; text?: string; hasLeadingBom?: boolean; branch?: string | null }
	/** The watch saw other content while the buffer had edits. */
	| {
			kind: "changed";
			stat: Stat;
			text?: string;
			hasLeadingBom?: boolean;
			/**
			 * Document tabs: why this is not merged, though it might be. `branch`: the text was typed on another branch, or
			 * nobody can tell. `sent`: the file may have had the text already, and others took it out again.
			 */
			why?: "branch" | "sent";
			/** The branch that is there now (null: no repository); absent when git does not tell. */
			branch?: string | null;
	  }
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
	/** The file behind a symbolic link, when the path leads through one. */
	realPath?: string;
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
	/** Store-monotonic identity assigned when this tab was opened (changes across close & reopen). */
	tabIncarnation: number;
	/** Monotonic epoch incremented on edits, loads/reloads, external clean reloads, and saves. */
	mutationEpoch: number;
	/** Monotonic counter incremented on `#load`/`reload`, `#verify`, and `#write` (NOT `edit()`). */
	verifySeq: number;
	/** Monotonic local content revision incremented on edits, `replaceRawText`, and reloads. */
	localRevision: number;
	/** Sequence id of the currently in-flight `fs.write` for this tab, if any. */
	activeWriteId?: number;
	/** Sequence id of the currently in-flight `#load` / `reload()` for this tab, if any. */
	activeLoadId?: number;
	/** True while `#load` or `reload()` is awaiting watch setup / `files.read`. */
	loadInFlight: boolean;
	/** Set once the document editor has shown the file: it then saves on a pause and merges (`DocumentSync`). */
	document?: DocumentTab;
	/** The node was downgraded, so this is saved by hand now. The record that has the text from before. */
	keptId?: string;
	/** Edits made while the node was too old to tell on which branch. */
	unsure?: true;
	/** What the owner chose for this tab; `documentViewOf` decides without a choice. */
	view?: FileViewKind;
}

export type FileViewKind = "document" | "code";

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
	/** Store-monotonic identity assigned when this diff tab was opened. */
	tabIncarnation: number;
}

/** Read-only stdlib / dependency target loaded via ranged `lsp.read_target` (`RFC-011` §4.3.2 #2). */
export interface LspTargetTab {
	kind: "lsp-target";
	key: string;
	path: string;
	name: string;
	startLine: number;
	endLine: number;
	targetLine: number;
	column: number;
	totalLines?: number;
	generationId?: string;
	truncated: boolean;
	lineTruncated?: boolean;
	status: "loading" | "ready" | "too_large" | "failed";
	text: string;
	error?: string;
	reveal?: Reveal;
	/** Store-monotonic identity assigned when this read-only target tab was opened. */
	tabIncarnation: number;
}

export type EditorTab = FileTab | DiffTab | LspTargetTab;

export interface EditorSnapshot {
	tabs: readonly EditorTab[];
	/** The node is not connected now. */
	offline?: true;
	/** The node is too old for files that save by themselves: Markdown opens as code. */
	codeOnly?: true;
}

export type SaveResult = "saved" | "conflict" | "failed" | "skipped";

export interface DidSaveEvent {
	path: string;
	tabIncarnation: number;
	submittedLocalRevision: number;
	submittedText: string;
	submittedHasLeadingBom: boolean;
	currentLocalRevision: number;
	stat: Stat;
}

const fileKey = (path: string): string => `file:${normalizePosixPath(path)}`;
const diffKey = (path: string, mode: DiffMode): string => `diff:${mode}:${normalizePosixPath(path)}`;
export const lspTargetKey = (path: string): string => `lsp-target:${normalizePosixPath(path)}`;

/** One side of a diff as read from the node. */
type Side = { kind: "text"; text: string } | { kind: "absent" } | { kind: "binary" } | { kind: "too_large" };

/** Diff tabs that show the file on disk, and so follow its watch (`lsp-target` tabs are never watched). */
const watchesDisk = (tab: EditorTab, path: string): boolean =>
	tab.path === path && (tab.kind === "file" || (tab.kind === "diff" && tab.mode !== "staged"));

export const isDirty = (tab: EditorTab): boolean =>
	tab.kind === "file" &&
	tab.body.kind === "text" &&
	(tab.body.text !== tab.body.saved || tab.body.hasLeadingBom !== tab.body.savedHasLeadingBom);

const messageOf = (error: unknown): string =>
	error instanceof NodeRequestError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);

interface Echo {
	/** Owning `fs.write` sequence id so late settlement never clobbers a newer write's echo window. */
	writeId: number;
	/** Events count as echoes until then; `Infinity` while the write is in flight. */
	until: number;
	missed: boolean;
	timer?: ReturnType<typeof setTimeout>;
}

interface WatchRegistration {
	stop: () => void;
	ready: Promise<boolean>;
}

export interface FilePlace {
	/** One object for all nodes of an account; `scope` names the server and the account in it. */
	account: { readonly scope: string };
	node: string;
}

export interface EditorStoreOptions {
	echoWindowMs?: number;
	now?: () => number;
	/** Maximum number of hydrated tabs before clean background tabs are LRU-dehydrated. Defaults to `MAX_HYDRATED_EDITOR_TABS`. */
	maxHydratedTabs?: number;
	/** Optional save-completion listener (fired only when the owning live tab incarnation still matches). */
	onDidSave?: (event: DidSaveEvent) => void;
	/** Where text of document tabs is kept that is not saved yet. */
	kept?: Keeping;
	/** The account and the node that the files belong to. */
	place?: FilePlace;
}

/**
 * One node's editor tabs: remote files read with `fs.read`, saved with `fs.write` only if unchanged since (their
 * `mtimeMs` and `size`), and watched with `fs.watch`. A refused save, or a change seen while the buffer has edits, is
 * kept as `disk` for the user to reload, overwrite, or compare. Diff tabs show a file against the index or `HEAD`.
 */
export class EditorStore {
	#files: NodeFiles | undefined;
	#tabs: EditorTab[] = [];
	#tabsByKey = new Map<string, EditorTab>();
	#watches = new Map<string, WatchRegistration>();
	#echo = new Map<string, Echo>();
	#reverifyAfterLoad = new Set<string>();
	#serial = 0;
	#nextTabIncarnation = 0;
	#nextDiffRun = 0;
	#nextWriteId = 0;
	#nextLoadId = 0;
	/** The latest monotonic refresh run id of each diff tab: an older one's answer is dropped. */
	#diffRuns = new Map<string, number>();
	#listeners = new Set<() => void>();
	#didSaveListeners = new Set<(event: DidSaveEvent) => void>();
	#disposeListeners = new Set<() => void>();
	#snapshot: EditorSnapshot = { tabs: [] };
	#echoWindowMs: number;
	#now: () => number;
	#maxHydratedTabs: number;
	/** Insertion-ordered MRU tracker (oldest first, newest last) for LRU dehydration of clean background tabs. */
	#lru = new Set<string>();
	/** Currently visible/active tab keys that must never be dehydrated by LRU eviction. */
	#pinnedKeys: ReadonlySet<string> = new Set();
	/** Ref-counted folder holds separate from `#pinnedKeys`: held keys are never dehydrated or swept. */
	#holds = new Map<object, Set<string>>();
	/** Keys currently open in any workspace layout (synced from workspace sweep). */
	#workspaceKeys: ReadonlySet<string> = new Set();
	/** Tabs watched externally (e.g. by folder directory watches) that skip per-file `fs.watch`. */
	#externalWatchKeys = new Set<string>();
	#kept: Keeping | undefined;
	#stopKept: (() => void) | undefined;
	#codeOnly = false;
	#documents: DocumentSync;
	/** Awaitable barrier for the latest `setFiles()` channel verification pass. */
	#verifyBarrier: Promise<void> = Promise.resolve();

	readonly place: FilePlace | undefined;

	constructor(options: EditorStoreOptions = {}) {
		this.place = options.place;
		this.#echoWindowMs = options.echoWindowMs ?? ECHO_WINDOW_MS;
		this.#now = options.now ?? Date.now;
		this.#maxHydratedTabs = Math.max(1, options.maxHydratedTabs ?? MAX_HYDRATED_EDITOR_TABS);
		if (options.onDidSave) this.#didSaveListeners.add(options.onDidSave);
		this.#kept = options.kept;
		this.#documents = new DocumentSync({
			kept: options.kept,
			onTheirsChosen: (path, words) => recordTheirsChosen(this, path, words),
			files: () => this.#files,
			tab: (key) => {
				const tab = this.tab(key);
				return tab?.kind === "file" ? tab : undefined;
			},
			replace: (key, change) => this.#replace(key, change),
			watch: (path) =>
				this.#externalWatchKeys.has(fileKey(path)) ? Promise.resolve(false) : (this.#watch(path)?.ready ?? Promise.resolve(false)),
			saved: (tab, submitted, stat) =>
				this.#emitDidSave({
					path: tab.path,
					tabIncarnation: tab.tabIncarnation,
					submittedLocalRevision: submitted.revision,
					submittedText: submitted.text,
					submittedHasLeadingBom: submitted.hasLeadingBom,
					currentLocalRevision: tab.localRevision,
					stat,
				}),
		});
		this.#stopKept = options.kept?.texts.subscribe(() => this.#bringKept());
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	onDidSave(listener: (event: DidSaveEvent) => void): () => void {
		this.#didSaveListeners.add(listener);
		return () => this.#didSaveListeners.delete(listener);
	}

	getSnapshot = (): EditorSnapshot => this.#snapshot;

	get files(): NodeFiles | undefined {
		return this.#files;
	}

	/** Resolves once the latest `setFiles()` reconnect verification/watch/load pass settles. */
	whenVerified(): Promise<void> {
		return this.#verifyBarrier;
	}

	tab(key: string): EditorTab | undefined {
		return this.#tabsByKey.get(key);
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

	/** Tracks which keys are currently open in workspace layouts so releasing a folder hold never closes a workspace tab. */
	setWorkspaceKeys(keys: ReadonlySet<string>): void {
		this.#workspaceKeys = new Set(keys);
	}

	/** Ref-counted hold on folder tab keys: held keys are never dehydrated or swept, and dropped non-workspace keys close immediately. */
	holdKeys(owner: object, keys: Iterable<string>): void {
		const prev = this.#holds.get(owner);
		const next = new Set(keys);
		if (next.size === 0) this.#holds.delete(owner);
		else this.#holds.set(owner, next);
		if (prev) {
			for (const key of prev) {
				if (!next.has(key)) this.#releaseKey(key);
			}
		}
	}

	/** Releases all folder holds owned by `owner`, closing non-workspace keys and re-arming per-file watches on workspace-open keys. */
	releaseHolds(owner: object): void {
		const prev = this.#holds.get(owner);
		if (!prev) return;
		this.#holds.delete(owner);
		for (const key of prev) this.#releaseKey(key);
	}

	isHeld(key: string): boolean {
		for (const held of this.#holds.values()) {
			if (held.has(key)) return true;
		}
		return false;
	}

	heldKeysOf(owner: object): readonly string[] {
		const held = this.#holds.get(owner);
		return held ? [...held] : [];
	}

	/** Returns dirty held `FileTab`s; when `forKey` is provided, returns dirty sibling tabs sharing a hold owner with `forKey` (excluding `forKey`). */
	dirtyHeldTabs(forKey?: string): readonly FileTab[] {
		const candidateKeys = new Set<string>();
		for (const held of this.#holds.values()) {
			if (forKey !== undefined && !held.has(forKey)) continue;
			for (const key of held) {
				if (forKey === undefined || key !== forKey) candidateKeys.add(key);
			}
		}
		const dirty: FileTab[] = [];
		for (const key of candidateKeys) {
			const tab = this.tab(key);
			if (tab?.kind === "file" && isDirty(tab)) dirty.push(tab);
		}
		return dirty;
	}

	hasDirtyHeldTabs(forKey?: string): boolean {
		return this.dirtyHeldTabs(forKey).length > 0;
	}

	/** Triggers concurrent disk verification across `keys`; each file emits as soon as its read settles so live edits never overwrite unseen disk changes. */
	async checkFiles(keys: readonly string[]): Promise<void> {
		const docKeys: string[] = [];
		const plainPaths: string[] = [];
		for (const key of keys) {
			const tab = this.tab(key);
			if (tab?.kind !== "file") continue;
			if (tab.document) docKeys.push(key);
			else if (tab.body.kind === "text") plainPaths.push(tab.path);
		}
		const tasks: Promise<unknown>[] = [];
		if (docKeys.length > 0) tasks.push(this.#documents.checkMany(docKeys));
		for (const path of plainPaths) tasks.push(this.#verify(path));
		await Promise.allSettled(tasks);
	}

	/** Settles live git branch metadata on clean open document tabs immediately (used before Review decisions). */
	async syncBranches(keys: readonly string[]): Promise<void> {
		const docKeys = keys.filter((key) => {
			const tab = this.tab(key);
			return tab?.kind === "file" && Boolean(tab.document);
		});
		if (docKeys.length > 0) await this.#documents.syncBranches(docKeys);
	}

	#releaseKey(key: string): void {
		if (this.isHeld(key)) return;
		if (!this.#workspaceKeys.has(key)) {
			this.close(key);
			return;
		}
		if (this.#externalWatchKeys.delete(key)) {
			this.#documents.setExternalWatch(key, false);
		}
		const tab = this.tab(key);
		if (tab?.kind === "file" && tab.body.kind === "text" && !this.#watches.has(tab.path)) {
			this.#watch(tab.path);
		}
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
	 * The channel's file layer, or undefined while disconnected. Clears stale watch/echo/write state from any prior
	 * channel, re-watches and verifies every open tab on the new channel, and returns an awaitable verification barrier.
	 */
	setFiles(files: NodeFiles | undefined): Promise<void> {
		if (files === this.#files) return this.#verifyBarrier;
		for (const entry of this.#watches.values()) entry.stop();
		this.#watches.clear();
		for (const echo of this.#echo.values()) clearTimeout(echo.timer);
		this.#echo.clear();
		this.#reverifyAfterLoad.clear();
		this.#files = files;
		if (files) this.#codeOnly = !files.safeWrite;
		this.#tabs = this.#tabs.map((tab) => {
			if (tab.kind !== "file") return tab;
			const next: FileTab = {
				...tab,
				watched: false,
				saving: false,
				loadInFlight: false,
			};
			delete next.activeWriteId;
			delete next.activeLoadId;
			if (this.#codeOnly && next.document) {
				// It saved by itself on a newer node. Now it is an ordinary file, saved when the owner asks for it.
				next.keptId = this.#documents.forget(next);
				delete next.document;
			}
			if (this.#codeOnly) next.unsure = true;
			return next;
		});
		this.#rebuildTabIndex();
		this.#emit();
		const documents = this.#documents.connect();
		if (!files) {
			this.#verifyBarrier = Promise.resolve();
			return this.#verifyBarrier;
		}
		const tasks: Promise<unknown>[] = [documents];
		for (const tab of [...this.#tabs]) {
			if (tab.kind === "lsp-target") continue;
			if (tab.kind === "diff") {
				tasks.push(this.refreshDiff(tab.key));
				continue;
			}
			if (tab.document) continue;
			if (tab.body.kind === "text") {
				if (!this.#externalWatchKeys.has(tab.key)) {
					const watch = this.#watch(tab.path);
					if (watch) tasks.push(watch.ready);
				}
				tasks.push(this.#verify(tab.path));
			} else if (tab.body.kind === "loading" || tab.body.kind === "failed") {
				tasks.push(this.#load(tab.path));
			}
		}
		const barrier = Promise.allSettled(tasks).then(() => {});
		this.#verifyBarrier = barrier;
		return barrier;
	}

	/** Opens `path` in a tab, and reveals `at` when given. Pass `externalWatch: true` for folder-managed tabs watched via parent directories. */
	async open(rawPath: string, options?: { line?: number; column?: number; externalWatch?: boolean }): Promise<void> {
		const path = normalizePosixPath(rawPath);
		const key = fileKey(path);
		const reveal = options?.line ? { line: options.line, column: options.column ?? 1, serial: ++this.#serial } : undefined;
		const existing = this.tab(key);
		if (existing) {
			if (!options?.externalWatch && this.#externalWatchKeys.delete(key)) {
				this.#documents.setExternalWatch(key, false);
				if (existing.kind === "file" && existing.body.kind === "text" && !this.#watches.has(path)) {
					this.#watch(path);
				}
			}
			this.#touch(key);
			if (reveal) this.#replace(key, { reveal });
			return;
		}
		if (options?.externalWatch) this.#externalWatchKeys.add(key);
		const newTab: FileTab = {
			kind: "file",
			key,
			path,
			name: baseName(path),
			body: { kind: "loading" },
			saving: false,
			compare: false,
			watched: false,
			tabIncarnation: ++this.#nextTabIncarnation,
			mutationEpoch: 0,
			verifySeq: 0,
			localRevision: 0,
			loadInFlight: false,
			...(reveal ? { reveal } : {}),
		};
		this.#tabs = [...this.#tabs, newTab];
		this.#tabsByKey.set(key, newTab);
		this.#touch(key);
		this.#evictOverflow(key);
		this.#emit();
		await this.#load(path);
	}

	/** Clears a consumed reveal request on a file or read-only target tab so re-activating it won't re-jump. */
	clearReveal(key: string): void {
		const tab = this.tab(key);
		if (!tab || (tab.kind !== "file" && tab.kind !== "lsp-target") || !tab.reveal) return;
		this.#replace(key, { reveal: undefined });
	}

	/**
	 * Opens a read-only external/stdlib target tab via ranged `lsp.read_target` (`startLine = max(1, targetLine - 500)`,
	 * `maxLines = 2_000`, narrowing on byte truncation when `targetLine` falls outside the returned slice).
	 */
	async openLspTarget(
		lsp: NodeLspClient | undefined,
		rawPath: string,
		options: { targetLine: number; column?: number; startLine?: number; generationId?: string },
	): Promise<void> {
		const path = normalizePosixPath(rawPath);
		const key = lspTargetKey(path);
		const targetLine = Math.max(1, Math.trunc(options.targetLine));
		const column = Math.max(1, Math.trunc(options.column ?? 1));
		const initialStart = Math.max(1, Math.trunc(options.startLine ?? Math.max(1, targetLine - 500)));
		const existing = this.tab(key);

		if (
			existing?.kind === "lsp-target" &&
			existing.status === "ready" &&
			targetLine >= existing.startLine &&
			targetLine <= existing.endLine &&
			(!options.generationId || existing.generationId === options.generationId)
		) {
			this.#touch(key);
			const localLine = Math.max(1, targetLine - existing.startLine + 1);
			const revealCol = existing.lineTruncated ? 1 : column;
			this.#replace(key, {
				targetLine,
				column,
				reveal: { line: localLine, column: revealCol, serial: ++this.#serial },
			});
			return;
		}

		const tabIncarnation = existing?.kind === "lsp-target" ? existing.tabIncarnation : ++this.#nextTabIncarnation;
		const loadingTab: LspTargetTab = {
			kind: "lsp-target",
			key,
			path,
			name: baseName(path),
			startLine: initialStart,
			endLine: initialStart,
			targetLine,
			column,
			...(options.generationId ? { generationId: options.generationId } : {}),
			truncated: false,
			status: "loading",
			text: "",
			tabIncarnation,
		};
		if (!existing) {
			this.#tabs = [...this.#tabs, loadingTab];
			this.#tabsByKey.set(key, loadingTab);
			this.#touch(key);
			this.#evictOverflow(key);
			this.#emit();
		} else {
			this.#touch(key);
			this.#replace(key, loadingTab);
		}

		if (!lsp || !lsp.supported) {
			this.#replace(key, { status: "failed", error: "LSP is not available on this node." });
			return;
		}

		const run = ++this.#nextDiffRun;
		this.#diffRuns.set(key, run);

		try {
			let res = await lsp.readTarget({
				path,
				startLine: initialStart,
				maxLines: 2_000,
			});
			// If byte truncation stopped before `targetLine`, narrow window tightly around `targetLine`!
			if (res.truncated && targetLine > res.endLine) {
				const narrowStart = Math.max(1, targetLine - 100);
				res = await lsp.readTarget({
					path,
					startLine: narrowStart,
					maxLines: 400,
				});
			}
			const current = this.tab(key);
			if (this.#diffRuns.get(key) !== run || current?.kind !== "lsp-target" || current.tabIncarnation !== tabIncarnation) {
				return;
			}
			const localLine = Math.max(1, Math.min(Math.max(1, res.endLine - res.startLine + 1), targetLine - res.startLine + 1));
			const revealCol = res.lineTruncated ? 1 : column;
			this.#replace(key, {
				status: "ready",
				error: undefined,
				startLine: res.startLine,
				endLine: res.endLine,
				...(res.totalLines !== undefined ? { totalLines: res.totalLines } : {}),
				truncated: res.truncated,
				...(res.lineTruncated !== undefined ? { lineTruncated: res.lineTruncated } : {}),
				text: res.text,
				targetLine,
				column,
				reveal: { line: localLine, column: revealCol, serial: ++this.#serial },
			});
		} catch (error) {
			const current = this.tab(key);
			if (this.#diffRuns.get(key) !== run || current?.kind !== "lsp-target" || current.tabIncarnation !== tabIncarnation) {
				return;
			}
			if (error instanceof NodeRequestError && error.code === "too_large") {
				this.#replace(key, { status: "too_large", error: error.message });
				return;
			}
			this.#replace(key, { status: "failed", error: messageOf(error) });
		}
	}

	/**
	 * Opens a diff of `path` (`diffSpec`): the index against the working file, `HEAD` (at `from`, a staged rename's
	 * source) against the index when staged, or nothing against a new file.
	 */
	async openDiff(rawPath: string, mode: DiffMode, rawFrom?: string): Promise<void> {
		const path = normalizePosixPath(rawPath);
		const from = rawFrom ? normalizePosixPath(rawFrom) : undefined;
		const key = diffKey(path, mode);
		const existing = this.tab(key);
		if (!existing) {
			const { labels } = diffSpec(mode, path, from);
			const tab: DiffTab = {
				kind: "diff",
				key,
				path,
				name: baseName(path),
				mode,
				status: "loading",
				original: "",
				modified: "",
				labels,
				tabIncarnation: ++this.#nextTabIncarnation,
			};
			if (from) tab.from = from;
			this.#tabs = [...this.#tabs, tab];
			this.#tabsByKey.set(key, tab);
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
		const run = ++this.#nextDiffRun;
		const capturedIncarnation = tab.tabIncarnation;
		this.#diffRuns.set(key, run);
		if (tab.status !== "ready") this.#replace(key, { status: "loading", error: undefined });
		const spec = diffSpec(tab.mode, tab.path, tab.from);
		let sides: [Side, Side];
		try {
			sides = await Promise.all([this.#side(files, spec.original), this.#side(files, spec.modified)]);
		} catch (error) {
			const current = this.tab(key);
			if (
				this.#diffRuns.get(key) !== run ||
				files !== this.#files ||
				current?.kind !== "diff" ||
				current.tabIncarnation !== capturedIncarnation
			) {
				return;
			}
			this.#replace(key, {
				status: "failed",
				error: messageOf(error),
			});
			return;
		}
		const current = this.tab(key);
		if (
			this.#diffRuns.get(key) !== run ||
			files !== this.#files ||
			current?.kind !== "diff" ||
			current.tabIncarnation !== capturedIncarnation
		) {
			return;
		}
		const [original, modified] = sides;
		const blocked =
			original.kind === "binary" || original.kind === "too_large"
				? { side: "original" as const, reason: original.kind }
				: modified.kind === "binary" || modified.kind === "too_large"
					? { side: "modified" as const, reason: modified.kind }
					: undefined;
		this.#replace(key, {
			status: "ready",
			error: undefined,
			blocked,
			original: !blocked && original.kind === "text" ? original.text : "",
			modified: !blocked && modified.kind === "text" ? modified.text : "",
		});
		if (current.mode !== "staged" && modified.kind !== "absent") this.#watch(current.path);
	}

	/** Refreshes the diffs of `paths` (absolute), as a new git status names them: staging changes no file on disk. */
	refreshDiffs(paths: Iterable<string>): void {
		const stale = new Set<string>();
		for (const p of paths) stale.add(normalizePosixPath(p));
		for (const tab of this.#tabs)
			if (tab.kind === "diff" && (stale.has(tab.path) || (tab.from && stale.has(tab.from)))) void this.refreshDiff(tab.key);
	}

	close(key: string): void {
		const tab = this.tab(key);
		if (!tab) return;
		this.#removeTab(tab);
		this.#emit();
	}

	/**
	 * The buffer's content after a local editor edit (already single-BOM-stripped). Monaco gives every line the same end;
	 * a file that saves by itself keeps the ends it has, as the owner asked for no such change.
	 */
	edit(key: string, edited: string, undo?: UndoStep, step?: number, hasLeadingBom?: boolean): void {
		const tab = this.tab(key);
		if (tab?.kind !== "file" || tab.body.kind !== "text") return;
		const text = tab.document ? spliceRaw(tab.body.text, edited) : edited;
		const nextBom = hasLeadingBom ?? tab.body.hasLeadingBom;
		if (tab.body.text === text && tab.body.hasLeadingBom === nextBom) return;
		this.#touch(key);
		this.#replace(key, {
			body: { ...tab.body, text, ...(hasLeadingBom === undefined ? {} : { hasLeadingBom }) },
			// Where it saves by itself, a failed write is not over with the next letter.
			...(tab.document ? {} : { saveError: undefined }),
			mutationEpoch: tab.mutationEpoch + 1,
			localRevision: tab.localRevision + 1,
			...this.#documents.edited(tab, text, {
				...(undo ? { undo } : {}),
				...(step === undefined ? {} : { step }),
				...(hasLeadingBom === undefined ? {} : { hasLeadingBom }),
			}),
		});
	}

	// --- The document editor on a file ---------------------------------------------------------------------------

	setView(key: string, view: FileViewKind): void {
		if (this.tab(key)?.kind === "file") this.#replace(key, { view });
	}

	/** The document editor shows the file: from now on it saves on a pause and merges what others write. */
	openDocument(key: string, options?: { externalWatch?: boolean; branchRoot?: string }): void {
		const tab = this.tab(key);
		if (this.#codeOnly || tab?.kind !== "file") return;
		if (options?.externalWatch) this.#externalWatchKeys.add(key);
		const externalWatch = Boolean(options?.externalWatch || this.#externalWatchKeys.has(key));
		if (tab.document) {
			this.#documents.open(key, {
				unsure: tab.unsure,
				externalWatch,
				...(options?.branchRoot !== undefined ? { branchRoot: options.branchRoot } : {}),
			});
			return;
		}
		// Without edits its text was saved or given up by hand: first, or it would be brought back.
		if (!isDirty(tab)) this.#dropKept(tab, false);
		this.#documents.open(key, {
			unsure: tab.unsure,
			externalWatch,
			...(options?.branchRoot !== undefined ? { branchRoot: options.branchRoot } : {}),
		});
		// Otherwise the text has a new record now, and the old one goes when that is stored.
		if (isDirty(tab)) void this.#documents.stored(key).then(() => this.#dropKept(tab, false));
	}

	/** The page may go: what is not saved is written without waiting for a pause. */
	saveDocuments(): void {
		for (const tab of this.#tabs) if (tab.kind === "file" && tab.document && isDirty(tab)) void this.#documents.save(tab.key);
	}

	/** Takes unsaved text out again that was brought back. */
	takeOutRestored(key: string): void {
		this.#documents.takeOut(key);
	}

	/** Gives up the unsaved text of a document tab (and any non-workspace held siblings), before the tab is closed. */
	discardUnsaved(key: string): void {
		const tab = this.tab(key);
		if (tab?.kind === "file") this.#dropKept(tab, false);
		this.#documents.discard(key);
		for (const sibling of this.dirtyHeldTabs(key)) {
			if (!this.#workspaceKeys.has(sibling.key)) {
				this.#dropKept(sibling, false);
				this.#documents.discard(sibling.key);
			}
		}
	}

	/** The owner has seen that text is back. */
	seenRestored(key: string): void {
		const tab = this.tab(key);
		if (tab?.kind === "file" && tab.document) this.#replace(key, { document: { ...tab.document, restored: undefined } });
	}

	/** Drops what is kept of a tab that is saved by hand, and with `saved` every record whose text that has. */
	#dropKept({ key, path, realPath, keptId }: FileTab, saved: string | false): void {
		const kept = this.#kept;
		if (!kept) return;
		if (keptId !== undefined) {
			void kept.texts.discard(keptId);
			this.#replace(key, { keptId: undefined });
		}
		if (saved === false) return;
		const plain = toLf(saved);
		for (const { id, base, text } of kept.texts.leftOn(kept.node, path, realPath ?? path)) {
			const parts = merge(toLf(base), toLf(text), plain);
			if (id !== keptId && conflictsIn(parts) === 0 && pick(parts, "mine") === plain) void kept.texts.discard(id);
		}
	}

	/** Files that are open and have unsaved text from before, in the code view too: it came from a file that saves by itself. */
	#bringKept(): void {
		const kept = this.#kept;
		if (!kept || this.#codeOnly || !this.#files) return;
		for (const tab of [...this.#tabs]) {
			if (tab.kind !== "file" || tab.body.kind !== "text" || !kept.texts.hasLeft(kept.node, tab.path, tab.realPath ?? tab.path)) continue;
			// Edits in a file that is saved by hand are not saved for the owner.
			if (!tab.document && isDirty(tab)) continue;
			this.openDocument(tab.key);
			this.#documents.bring(tab.key);
		}
	}

	/** The text in the document editor, which ends every line with "\n"; the file keeps the line ends it has. */
	editDocument(key: string, text: string, undo?: UndoStep, step?: number, hasLeadingBom?: boolean): void {
		const tab = this.tab(key);
		if (tab?.kind === "file" && tab.body.kind === "text") this.edit(key, spliceRaw(tab.body.text, text), undo, step, hasLeadingBom);
	}

	/** An input method composes in the tab: saving and merging wait. */
	holdDocument(key: string, on: boolean): void {
		const tab = this.tab(key);
		if (tab?.kind === "file" && tab.document) this.#documents.hold(key, on);
	}

	/** Accepts changes of others. */
	keepMarks(key: string, ids: readonly string[]): void {
		this.#documents.keep(key, ids);
	}

	/** Takes changes of others out of the file again. */
	undoMarks(key: string, ids: readonly string[]): void {
		this.#documents.undo(key, ids);
	}

	/**
	 * Replaces a file tab's buffer from a raw disk UTF-8 string (e.g. working-tree hunk revert),
	 * extracting at most one leading BOM into `body.hasLeadingBom` and updating text + BOM atomically.
	 */
	replaceRawText(key: string, rawText: string): void {
		const tab = this.tab(key);
		if (tab?.kind !== "file" || tab.body.kind !== "text") return;
		const { hasLeadingBom, bodyText } = splitLeadingBom(rawText);
		if (tab.body.text === bodyText && tab.body.hasLeadingBom === hasLeadingBom) return;
		this.#touch(key);
		this.#replace(key, {
			body: { ...tab.body, text: bodyText, hasLeadingBom },
			saveError: undefined,
			mutationEpoch: tab.mutationEpoch + 1,
			localRevision: tab.localRevision + 1,
			...this.#documents.edited(tab, bodyText, { own: true, hasLeadingBom }),
		});
	}

	/** Writes the buffer if the file is still as last read or written. */
	documentComposing(key: string): boolean {
		return this.#documents.composing(key);
	}

	async save(key: string): Promise<SaveResult> {
		const tab = this.tab(key);
		if (tab?.kind === "file" && tab.document) return this.#documents.save(key);
		if (tab?.kind !== "file" || tab.body.kind !== "text" || tab.saving) return "skipped";
		const expected: Expected =
			tab.disk?.kind === "deleted" ? { absent: true } : { mtimeMs: tab.body.stat.mtimeMs, size: tab.body.stat.size };
		return this.#write(tab, expected);
	}

	/** Writes the buffer over whatever the file now is. */
	async overwrite(key: string): Promise<SaveResult> {
		const tab = this.tab(key);
		if (tab?.kind === "file" && tab.document) return this.#documents.settle(key, "mine");
		if (tab?.kind !== "file" || tab.body.kind !== "text" || tab.saving) return "skipped";
		const stat = tab.disk && tab.disk.kind !== "deleted" ? tab.disk.stat : undefined;
		return this.#write(
			tab,
			stat
				? { mtimeMs: stat.mtimeMs, size: stat.size }
				: tab.disk
					? { absent: true }
					: { mtimeMs: tab.body.stat.mtimeMs, size: tab.body.stat.size },
		);
	}

	/** Drops the buffer's edits and reads the file again. */
	async reload(key: string): Promise<void> {
		const tab = this.tab(key);
		if (tab?.kind !== "file") return;
		if (tab.document) {
			if (tab.disk) await this.#documents.settle(key, "theirs");
			else await this.#documents.check(key);
			return;
		}
		this.#dropKept(tab, false);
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
		const capturedIncarnation = tab.tabIncarnation;
		const capturedVerifySeq = tab.verifySeq;
		const capturedDiskKind = disk.kind;
		try {
			const read = await files.read(tab.path);
			const current = this.tab(key);
			if (
				this.#files !== files ||
				current?.kind !== "file" ||
				current.tabIncarnation !== capturedIncarnation ||
				current.verifySeq !== capturedVerifySeq ||
				!current.compare ||
				current.disk?.kind !== capturedDiskKind
			) {
				return;
			}
			const parsed = splitLeadingBom(decodeText(read.encoding, read.data));
			this.#replaceDisk(key, {
				...current.disk,
				kind: capturedDiskKind,
				stat: read.stat,
				text: parsed.bodyText,
				hasLeadingBom: parsed.hasLeadingBom,
			});
		} catch (error) {
			const current = this.tab(key);
			if (
				this.#files !== files ||
				current?.kind !== "file" ||
				current.tabIncarnation !== capturedIncarnation ||
				current.verifySeq !== capturedVerifySeq ||
				!current.compare ||
				current.disk?.kind !== capturedDiskKind
			) {
				return;
			}
			if (error instanceof NodeRequestError && error.code === "not_found") this.#replaceDisk(key, { kind: "deleted" });
			else this.#replace(key, { saveError: messageOf(error) });
		}
	}

	onDispose(listener: () => void): () => void {
		this.#disposeListeners.add(listener);
		return () => {
			this.#disposeListeners.delete(listener);
		};
	}

	dispose(): void {
		for (const listener of [...this.#disposeListeners]) listener();
		this.#disposeListeners.clear();
		this.#stopKept?.();
		this.#documents.dispose();
		for (const entry of this.#watches.values()) entry.stop();
		this.#watches.clear();
		for (const echo of this.#echo.values()) clearTimeout(echo.timer);
		this.#echo.clear();
		this.#reverifyAfterLoad.clear();
		this.#diffRuns.clear();
		this.#lru.clear();
		this.#pinnedKeys = new Set();
		this.#holds.clear();
		this.#workspaceKeys = new Set();
		this.#externalWatchKeys.clear();
		this.#listeners.clear();
		this.#didSaveListeners.clear();
	}

	#touch(key: string): void {
		this.#lru.delete(key);
		this.#lru.add(key);
	}

	#isHeldOnly(tab: EditorTab): boolean {
		return this.isHeld(tab.key) && !this.#workspaceKeys.has(tab.key);
	}

	#canDehydrate(tab: EditorTab, protectKey?: string): boolean {
		if (protectKey === tab.key || this.#pinnedKeys.has(tab.key) || this.isHeld(tab.key)) return false;
		if (isDirty(tab)) return false;
		if (tab.kind === "file" && (tab.saving || tab.loadInFlight || tab.disk !== undefined || tab.compare)) return false;
		// Its marks live only here, and the owner has not decided on them.
		if (tab.kind === "file" && tab.document?.marks.length) return false;
		return true;
	}

	#rebuildTabIndex(): void {
		this.#tabsByKey.clear();
		for (const tab of this.#tabs) this.#tabsByKey.set(tab.key, tab);
	}

	#removeTab(tab: EditorTab): void {
		this.#tabs = this.#tabs.filter((item) => item.key !== tab.key);
		this.#tabsByKey.delete(tab.key);
		this.#lru.delete(tab.key);
		this.#diffRuns.delete(tab.key);
		this.#externalWatchKeys.delete(tab.key);
		if (tab.kind === "file") {
			this.#reverifyAfterLoad.delete(tab.path);
			this.#documents.forget(tab);
		}
		// A file tab and a diff of it share the path's watch; read-only `lsp-target` tabs never watch disk.
		if (tab.kind !== "lsp-target" && !this.#tabs.some((other) => watchesDisk(other, tab.path))) this.#unwatch(tab.path);
	}

	#evictOverflow(protectKey?: string): void {
		let evicted = false;
		let counted = this.#tabs.reduce((n, tab) => n + (this.#isHeldOnly(tab) ? 0 : 1), 0);
		while (counted > this.#maxHydratedTabs) {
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
			counted--;
			evicted = true;
		}
		if (evicted && !protectKey) this.#emit();
	}

	/** A side's content: not found (a new or deleted file) is absent; binary and too large are named, not shown. */
	async #side(files: NodeFiles, source: DiffSource): Promise<Side> {
		if (source.ref === "none") return { kind: "absent" };
		try {
			const read =
				source.ref === "working"
					? await files.read(source.path)
					: await files.request("fs.gitShow", { path: source.path, ref: source.ref });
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
		const initialTab = this.tab(key);
		if (initialTab?.kind !== "file") return;
		if (!files) {
			this.#replace(key, {
				body: { kind: "failed", message: "The node is not connected." },
				loadInFlight: false,
				activeLoadId: undefined,
			});
			return;
		}
		const myLoadId = ++this.#nextLoadId;
		const capturedIncarnation = initialTab.tabIncarnation;
		const capturedMutationEpoch = initialTab.mutationEpoch;
		this.#replace(key, {
			loadInFlight: true,
			activeLoadId: myLoadId,
			verifySeq: initialTab.verifySeq + 1,
		});

		// Start `fs.watch` and await `watch.ready` BEFORE `files.read` so edits between watch and read are never missed.
		let watchOk = false;
		if (!this.#externalWatchKeys.has(key)) {
			const watch = this.#watch(path);
			if (watch) {
				watchOk = await watch.ready;
				const mid = this.tab(key);
				if (this.#files !== files || mid?.kind !== "file" || mid.tabIncarnation !== capturedIncarnation || mid.activeLoadId !== myLoadId) {
					return;
				}
				if (!watchOk && mid.watched) this.#replace(key, { watched: false });
			}
		}

		let body: TabBody;
		let realPath: string | undefined;
		try {
			const read = await files.read(path);
			({ realPath } = read);
			if (read.encoding === "utf8") {
				const { hasLeadingBom, bodyText } = splitLeadingBom(read.data);
				body = {
					kind: "text",
					text: bodyText,
					saved: bodyText,
					stat: read.stat,
					hasLeadingBom,
					savedHasLeadingBom: hasLeadingBom,
				};
			} else {
				body = { kind: "binary", size: read.stat.size };
			}
		} catch (error) {
			const code = error instanceof NodeRequestError ? error.code : undefined;
			body =
				code === "too_large"
					? { kind: "too_large" }
					: code === "not_found"
						? { kind: "missing" }
						: { kind: "failed", message: messageOf(error) };
		}

		const tab = this.tab(key);
		if (this.#files !== files || tab?.kind !== "file" || tab.tabIncarnation !== capturedIncarnation || tab.activeLoadId !== myLoadId) {
			return;
		}
		const hadDeferredChange = this.#reverifyAfterLoad.delete(path);
		// If superseded by local `edit()` (or a first load raced an already-hydrated text buffer),
		// ALWAYS clear `loadInFlight` and drain `reverifyAfterLoad` so `loadInFlight` can never wedge!
		if (tab.mutationEpoch !== capturedMutationEpoch || (!force && tab.body.kind === "text")) {
			this.#replace(key, { loadInFlight: false, activeLoadId: undefined });
			if (hadDeferredChange) void this.#verify(path);
			return;
		}

		this.#replace(key, {
			body,
			realPath,
			loadInFlight: false,
			activeLoadId: undefined,
			mutationEpoch: tab.mutationEpoch + 1,
			localRevision: tab.localRevision + 1,
			watched: body.kind === "text" ? watchOk && this.#watches.has(path) : false,
		});
		if (body.kind !== "text") {
			if (!this.#tabs.some((other) => other.kind === "diff" && watchesDisk(other, path))) {
				this.#unwatch(path);
			}
		} else if (hadDeferredChange) {
			void this.#verify(path);
		}
		this.#bringKept();
	}

	async #write(tab: FileTab, expected: Expected): Promise<SaveResult> {
		const files = this.#files;
		if (tab.body.kind !== "text") return "skipped";
		if (!files) {
			this.#replace(tab.key, { saveError: "The node is not connected." });
			return "failed";
		}
		const writeId = ++this.#nextWriteId;
		const op = {
			writeId,
			key: tab.key,
			path: tab.path,
			tabIncarnation: tab.tabIncarnation,
			submittedText: tab.body.text,
			submittedHasLeadingBom: tab.body.hasLeadingBom,
			submittedLocalRevision: tab.localRevision,
		};
		const rawPayload = synthesizeDiskText(op.submittedText, op.submittedHasLeadingBom);
		this.#replace(op.key, {
			saving: true,
			saveError: undefined,
			activeWriteId: op.writeId,
			verifySeq: tab.verifySeq + 1,
		});
		this.#startEcho(op.path, op.writeId);
		try {
			const { stat } = await files.request("fs.write", { path: op.path, encoding: "utf8", data: rawPayload, expected });
			// 1. Echo retirement (owned strictly by op.writeId, decoupled from tab closure!)
			if (this.#files === files) {
				this.#endEcho(op.path, op.writeId);
			}
			// 2. Live-tab mutation ONLY when the same tab incarnation and write id are still active.
			const current = this.tab(op.key);
			if (
				this.#files !== files ||
				current?.kind !== "file" ||
				current.body.kind !== "text" ||
				current.tabIncarnation !== op.tabIncarnation ||
				current.activeWriteId !== op.writeId
			) {
				return "saved";
			}
			this.#replace(op.key, {
				saving: false,
				activeWriteId: undefined,
				disk: undefined,
				compare: false,
				mutationEpoch: current.mutationEpoch + 1,
				body: {
					...current.body,
					saved: op.submittedText,
					savedHasLeadingBom: op.submittedHasLeadingBom,
					stat,
				},
			});
			this.#dropKept(current, op.submittedText);
			if (!this.#watches.has(op.path) && !this.#externalWatchKeys.has(op.key)) this.#watch(op.path);
			this.#emitDidSave({
				path: op.path,
				tabIncarnation: op.tabIncarnation,
				submittedLocalRevision: op.submittedLocalRevision,
				submittedText: op.submittedText,
				submittedHasLeadingBom: op.submittedHasLeadingBom,
				currentLocalRevision: current.localRevision,
				stat,
			});
			return "saved";
		} catch (error) {
			// 1. Echo retirement on error/conflict (owned strictly by op.writeId!)
			if (this.#files === files) {
				const echo = this.#echo.get(op.path);
				if (echo && echo.writeId === op.writeId) {
					clearTimeout(echo.timer);
					this.#echo.delete(op.path);
					if (echo.missed && this.tab(op.key)?.kind === "file") {
						void this.#verify(op.path);
					}
				}
			}
			// 2. Live-tab mutation ONLY when live tab still matches (tabIncarnation, activeWriteId).
			const current = this.tab(op.key);
			const isLiveOwner =
				this.#files === files &&
				current?.kind === "file" &&
				current.tabIncarnation === op.tabIncarnation &&
				current.activeWriteId === op.writeId;
			if (error instanceof NodeRequestError && error.code === "conflict") {
				if (isLiveOwner) {
					this.#replace(op.key, {
						saving: false,
						activeWriteId: undefined,
						disk: error.current ? { kind: "conflict", stat: error.current } : { kind: "conflict" },
					});
				}
				return "conflict";
			}
			if (isLiveOwner) {
				this.#replace(op.key, {
					saving: false,
					activeWriteId: undefined,
					saveError: messageOf(error),
				});
			}
			return "failed";
		}
	}

	/** Every event from here until the write's reply plus the window is the write's own. */
	#startEcho(path: string, writeId: number): void {
		const old = this.#echo.get(path);
		clearTimeout(old?.timer);
		this.#echo.set(path, { writeId, until: Infinity, missed: old?.missed ?? false });
	}

	#endEcho(path: string, writeId: number): void {
		const echo = this.#echo.get(path);
		if (!echo || echo.writeId !== writeId) return;
		echo.until = this.#now() + this.#echoWindowMs;
		echo.timer = setTimeout(() => {
			if (this.#echo.get(path) !== echo) return;
			this.#echo.delete(path);
			// Something changed during the window: the save's echo, or a real change hidden behind it. A read tells.
			if (echo.missed) void this.#verify(path);
		}, this.#echoWindowMs);
	}

	#watch(path: string): WatchRegistration | undefined {
		const files = this.#files;
		if (!files) return undefined;
		const existing = this.#watches.get(path);
		if (existing) return existing;
		const watch = files.watch(path, (kind) => this.#changed(path, kind));
		const registration: WatchRegistration = { stop: watch.stop, ready: watch.ready };
		this.#watches.set(path, registration);
		void watch.ready.then((ok) => {
			if (this.#files !== files || this.#watches.get(path) !== registration) return;
			if (!ok) this.#watches.delete(path);
			const tab = this.tab(fileKey(path));
			if (tab?.kind === "file") this.#replace(tab.key, { watched: ok });
		});
		return registration;
	}

	#unwatch(path: string): void {
		this.#watches.get(path)?.stop();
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
		const fileTab = this.tab(fileKey(path));
		if (fileTab?.kind !== "file") return;
		// These save while the person types: a window for the echo would hide what others write meanwhile.
		if (fileTab.document) return void this.#documents.check(fileTab.key);
		if (fileTab.loadInFlight) {
			this.#reverifyAfterLoad.add(path);
			return;
		}
		const echo = this.#echo.get(path);
		if (echo && this.#now() < echo.until) {
			echo.missed = true;
			return;
		}
		void this.#verify(path);
	}

	/**
	 * Reads the file and compares it with the tab: the same content adopts the new stat, other content reloads a clean
	 * buffer and is kept as `disk` for one with edits. Returns `"verified"` on settled comparison, `"failed"` on error/stale.
	 */
	async #verify(path: string): Promise<"verified" | "failed"> {
		const key = fileKey(path);
		const files = this.#files;
		const initial = this.tab(key);
		if (!files || initial?.kind !== "file" || initial.body.kind !== "text" || initial.saving || initial.loadInFlight) {
			return "failed";
		}
		const capturedIncarnation = initial.tabIncarnation;
		const capturedVerifySeq = initial.verifySeq + 1;
		this.#replace(key, { verifySeq: capturedVerifySeq });

		let read;
		try {
			read = await files.read(path);
		} catch (error) {
			const tab = this.tab(key);
			if (
				this.#files !== files ||
				tab?.kind !== "file" ||
				tab.body.kind !== "text" ||
				tab.tabIncarnation !== capturedIncarnation ||
				tab.verifySeq !== capturedVerifySeq ||
				tab.saving ||
				tab.loadInFlight
			) {
				return "failed";
			}
			if (error instanceof NodeRequestError && error.code === "not_found") {
				this.#replace(key, { disk: { kind: "deleted" }, watched: false });
				return "verified";
			}
			return "failed";
		}
		const tab = this.tab(key);
		if (
			this.#files !== files ||
			tab?.kind !== "file" ||
			tab.body.kind !== "text" ||
			tab.tabIncarnation !== capturedIncarnation ||
			tab.verifySeq !== capturedVerifySeq ||
			tab.saving ||
			tab.loadInFlight
		) {
			return "failed";
		}
		if (read.stat.hash !== undefined && read.stat.hash === tab.body.stat.hash) {
			this.#replace(key, {
				body: { ...tab.body, stat: read.stat },
				realPath: read.realPath,
				...(tab.disk?.kind === "changed" || tab.disk?.kind === "deleted" ? { disk: undefined } : {}),
			});
			if (!this.#watches.has(path) && !this.#externalWatchKeys.has(key)) this.#watch(path);
			return "verified";
		}
		const parsed = read.encoding === "utf8" ? splitLeadingBom(read.data) : undefined;
		if (!isDirty(tab) && parsed !== undefined) {
			this.#replace(key, {
				body: {
					kind: "text",
					text: parsed.bodyText,
					saved: parsed.bodyText,
					stat: read.stat,
					hasLeadingBom: parsed.hasLeadingBom,
					savedHasLeadingBom: parsed.hasLeadingBom,
				},
				realPath: read.realPath,
				disk: undefined,
				compare: false,
				mutationEpoch: tab.mutationEpoch + 1,
				localRevision: tab.localRevision + 1,
			});
		} else {
			// A refused save stays a conflict: the banner keeps saying the save was not written.
			const kind = tab.disk?.kind === "conflict" ? "conflict" : "changed";
			this.#replace(key, {
				realPath: read.realPath,
				disk: {
					kind,
					stat: read.stat,
					...(parsed !== undefined ? { text: parsed.bodyText, hasLeadingBom: parsed.hasLeadingBom } : {}),
				},
			});
		}
		if (!this.#watches.has(path) && !this.#externalWatchKeys.has(key)) this.#watch(path);
		return "verified";
	}

	#replaceDisk(key: string, disk: DiskChange): void {
		this.#replace(key, { disk });
	}

	#replace(key: string, change: Partial<FileTab> | Partial<DiffTab> | Partial<LspTargetTab>): void {
		const existing = this.#tabsByKey.get(key);
		if (!existing) return;
		const next = { ...existing, ...change } as EditorTab;
		for (const [name, value] of Object.entries(change)) if (value === undefined) delete (next as unknown as Record<string, unknown>)[name];
		this.#tabsByKey.set(key, next);
		this.#tabs = this.#tabs.map((tab) => (tab.key === key ? next : tab));
		if (next.kind === "file" && next.document) this.#documents.changed(next);
		this.#emit();
	}

	#emit(): void {
		this.#snapshot = {
			tabs: this.#tabs,
			...(this.#files ? {} : { offline: true as const }),
			...(this.#codeOnly ? { codeOnly: true as const } : {}),
		};
		for (const listener of this.#listeners) listener();
	}

	#emitDidSave(event: DidSaveEvent): void {
		for (const listener of [...this.#didSaveListeners]) listener(event);
	}
}
