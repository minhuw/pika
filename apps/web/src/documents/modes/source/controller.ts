/**
 * What the shared canvas, preview, sidebar and toolbar need from a document that is typeset from source files, and the
 * part of it that does not depend on the engine. Nothing here loads an engine: each mode brings its own.
 */

import { type SourceFile, sourceFiles } from "@pika/docs-source";
import { createStore, type DocumentSession, type Store } from "@pika/documents";
import { type ComponentType, useEffect, useState } from "react";
import * as Y from "yjs";
import { LateError, onConnectionBack } from "../../../lib/late";
import { isPhoneViewport } from "../../../lib/phone";
import { isFolderSession } from "../../files/folder";
import { composingNow, subscribeComposing } from "../table/composing";
import type {
	EngineFile,
	EngineHeading,
	EnginePage,
	EnginePlace,
	EngineProblem,
	EngineResult,
	TypesetEngine,
} from "../typst/engine/engine";
import { readLayout, rememberLayout } from "./layout";
import type { SourceLanguage } from "./SourceEditor";
import type { SplitView } from "./Split";

type SourceTarget = EnginePlace & { focus?: boolean };

export interface SourceState {
	files: readonly SourceFile[];
	mainId: string | undefined;
	activeId: string | undefined;
	view: SplitView;
	/** CSS pixels per point; `fit` follows the width of the pane. */
	zoom: number | "fit";
	phase: "loading" | "working" | "ready" | "failed";
	/** Why the engine itself failed; problems of the document are in `problems`. */
	failure?: string | undefined;
	/** Pages of the last source that had no error. */
	pages: readonly EnginePage[];
	problems: readonly EngineProblem[];
	/** False while the shown pages are older than the source because it has an error. */
	current: boolean;
	outline: readonly EngineHeading[];
	milliseconds?: number;
	/** When the newest result arrived, in milliseconds since the epoch. */
	compiledAt?: number;
	/** A place to show: the canvas takes it and clears it. */
	target?: SourceTarget | undefined;
	/** In a local folder, when the active file disappears on disk (e.g. branch switch), the view stays on it instead of switching files. */
	absent?: { id: string; path: string } | undefined;
}

/** The words that differ between the modes. */
export interface SourceModeWords {
	/** "Loading Typst…" */
	loading: string;
	/** The start of a request to the agent: "This Typst document does not compile". */
	broken: string;
	/** Shown when no file can be the main one. */
	noMain: string;
	/** The menu item that adds files from the computer: "Image". */
	addFiles: string;
	/** What that item offers, as in `<input accept>`. */
	accept: string;
	/** For a new file named without one: ".typ". */
	extension: string;
}

/** The mode's half of `@pika/docs-source`. `remove` and `setMain` run in the caller's transaction. */
export interface SourceFileFunctions {
	/** The root map with the settings, such as which file is the main one. */
	settingsRoot: string;
	mainOf(doc: Y.Doc): SourceFile | undefined;
	remove(doc: Y.Doc, id: string): void;
	setMain(doc: Y.Doc, id: string): void;
	canBeMain(path: string): boolean;
	/** Whether a file from the computer is added as text and not as an asset. */
	isText(name: string): boolean;
	language(path: string): SourceLanguage;
	/** What the source editor suggests inside \ref and \cite. */
	keys?(files: readonly SourceFile[]): { labels: string[]; citations: string[] };
}

export interface SourceMode {
	words: SourceModeWords;
	files: SourceFileFunctions;
	/** The engine draws pages as bitmaps, so a page is drawn again when it is shown larger or smaller. */
	bitmapPages?: boolean;
	/** Shows a file without text in place of the editor. Without it, such files cannot be opened. */
	Asset?: ComponentType<{ session: DocumentSession; file: SourceFile }>;
}

/** The live view facts that only the status line reads; kept out of `state` so the caret never redraws the canvas. */
export interface SourceViewInfo {
	/** Caret of the active source editor, 1-based. */
	caret?: { line: number; column: number };
	/** The page that is on screen, 1-based. */
	page?: number;
	/** The real zoom ratio of the preview, also while zoom follows the pane width. */
	fittedZoom?: number;
}

export interface SourceController {
	readonly session: DocumentSession;
	readonly mode: SourceMode;
	readonly state: Store<SourceState>;
	readonly viewInfo: Store<SourceViewInfo>;
	readonly undo: Y.UndoManager;
	/** Set while a view uses the controller. */
	readonly engine: TypesetEngine | undefined;
	patch(change: Partial<SourceState>): void;
	/** Publishes caret, page or fitted zoom when it really changed. */
	patchView(change: Partial<SourceViewInfo>): void;
	/** Opens a file in the source editor. */
	open(id: string): void;
	/** Shows a place in the source, in whichever file it is. */
	show(place: SourceTarget): void;
	/** Remembers the latest owner caret/selection for a file path so it can be restored if the file leaves and returns. */
	rememberSelection?(path: string, from: number, to: number): void;
	typeset(): Promise<void>;
	readOutline(): Promise<void>;
}

/** How long one figure or binary file may take to load before compilation proceeds without it. */
export const ASSET_LOAD_LIMIT_MS = 15_000;

export interface FilesControllerOptions extends SourceMode {
	createEngine(): TypesetEngine;
	/** How long the source must rest before it is typeset (fixed ms or adaptive from the previous compile's duration). */
	typingPauseMs: number | ((lastMilliseconds: number | undefined) => number);
	/** How long one figure or binary file may take to load before it is reported as a problem and the rest compiles. */
	assetLoadLimitMs?: number;
	/** Whether an error of the engine only means that a file of it could not be loaded. It is tried again when the connection is back, as after a `LateError`. */
	isLoadFailure?(error: unknown): boolean;
	/** Says a problem of the engine in the words of pika. */
	explain?(problem: EngineProblem): EngineProblem;
	/** Problems that the engine does not report. */
	inputProblems?(files: readonly EngineFile[]): EngineProblem[];
}

/** From the first to the last change, in the text as it is after them. */
function changedRange(delta: Y.YTextEvent["delta"]): { start: number; end: number } {
	let [at, start, end] = [0, -1, 0];
	for (const { retain, insert, delete: removed } of delta) {
		if (retain === undefined && start < 0) start = at;
		at += retain ?? (typeof insert === "string" ? insert.length : 0);
		if (insert !== undefined || removed !== undefined) end = at;
	}
	return { start: Math.max(0, start), end };
}

/** One pass over the files, from reading them to showing the pages. */
interface Run {
	readonly mainId: string;
	/** The files changed since it began, so another one follows it. */
	again: boolean;
	/** The connection came back since it began: what it could not load may load now. */
	back?: boolean;
	/** Asset ids this run is currently awaiting before starting the engine. */
	waitingAssets?: ReadonlySet<string>;
	/** What took its place when it was given up. */
	next?: Promise<void>;
	/** Ends when the runs that follow it have ended too. */
	done?: Promise<void>;
}

interface AssetEntry {
	/** Resolves with the asset bytes, or rejects on load error or timeout. */
	readonly settled: Promise<Uint8Array>;
	/** Timeout timer while the underlying `assets.get` call is still pending. */
	timer: ReturnType<typeof setTimeout> | undefined;
	/** True after the load exceeded the time limit while still pending. */
	timedOut: boolean;
}

/** Watches the files of one document and typesets them after each change. */
export class FilesController implements SourceController {
	readonly session: DocumentSession;
	readonly mode: SourceMode;
	readonly state: Store<SourceState> & { set(value: SourceState): void };
	readonly viewInfo: Store<SourceViewInfo> & { set(value: SourceViewInfo): void };
	readonly undo: Y.UndoManager;
	engine: TypesetEngine | undefined;
	readonly #options: FilesControllerOptions;
	readonly #settings: Y.Map<unknown>;
	#users = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#closing: ReturnType<typeof setTimeout> | undefined;
	#assets = new Map<string, AssetEntry>();
	#activePath: string | undefined;
	#carets = new Map<string, { from: number; to: number }>();
	#loadFailed = false;
	#stopWaiting: (() => void) | undefined;
	#stopFolderDisk: (() => void) | undefined;
	#stopBranch: (() => void) | undefined;
	#stopComposing: (() => void) | undefined;
	#deferredRead = false;
	#lastBranch: string | null | undefined;
	/** The only run that may show anything. One that is not here any more was given up, and nobody waits for what it still loads. */
	#run: Run | undefined;
	readonly #online = () => {
		let retryTimedOut = false;
		for (const [id, entry] of this.#assets) {
			if (!entry.timedOut) continue;
			clearTimeout(entry.timer);
			entry.timer = undefined;
			this.#assets.delete(id);
			retryTimedOut = true;
		}
		if (this.#run) {
			this.#run.back = true;
			if (retryTimedOut) this.#run.again = true;
		} else if (this.#loadFailed || retryTimedOut) {
			void this.typeset();
		}
	};
	#pauseMs(): number {
		return typeof this.#options.typingPauseMs === "function"
			? this.#options.typingPauseMs(this.state.get().milliseconds)
			: this.#options.typingPauseMs;
	}
	readonly #changed = () => {
		this.#readFiles();
		const run = this.#run;
		if (run) {
			// Main file changed (or disappeared): the running pass cannot be of use.
			if (this.state.get().mainId !== run.mainId) return this.restartTypeset();
			// Still waiting for a figure that was removed or replaced: stop waiting for it and start fresh.
			if (run.waitingAssets && [...run.waitingAssets].some((id) => !this.state.get().files.some((file) => file.asset?.id === id))) {
				return this.restartTypeset();
			}
			// Cancel only a follow-up reference pass; let an in-flight first pass finish and show its page.
			if (this.engine?.cancel?.("references") !== true) {
				run.again = true;
				return;
			}
			this.#run = undefined;
		}
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => void this.typeset(), this.#pauseMs());
	};
	/** The pages are made of another text now: of the disk's while a choice waits, or of the owner's again. No page of the one before may still appear. */
	readonly #replaced = () => {
		this.#readFiles();
		this.restartTypeset();
	};
	/** An undo or redo that changed only files that are not open would remove words out of sight. The editor shows its own file. */
	readonly #undone = (events: readonly Y.YEvent<Y.AbstractType<unknown>>[], { origin }: Y.Transaction) => {
		if (origin !== this.undo) return;
		const { files, activeId } = this.state.get();
		const changed = files.flatMap((file) => {
			const event = events.find(({ target }) => target === file.text);
			if (event) return [{ file, ...changedRange(event.delta) }];
			// Its deletion was undone.
			const isBack = events.some(({ target, keys }) => target === this.session.doc.getMap("files") && keys.get(file.id)?.action === "add");
			return isBack && file.text ? [{ file, start: 0, end: 0 }] : [];
		});
		const [first] = changed;
		if (first && !changed.some(({ file }) => file.id === activeId))
			this.show({ path: first.file.path, start: first.start, end: first.end, focus: true });
	};

	constructor(session: DocumentSession, options: FilesControllerOptions) {
		this.session = session;
		this.mode = options;
		this.#options = options;
		this.#settings = session.doc.getMap(options.files.settingsRoot);
		const files = sourceFiles(session.doc);
		const mainId = options.files.mainOf(session.doc)?.id;
		const folder = isFolderSession(session) ? session : undefined;
		const initialActiveId =
			(folder && files.some((file) => file.id === folder.openedFileId && (file.text || options.Asset)) ? folder.openedFileId : undefined) ??
			mainId;
		this.#activePath = files.find((file) => file.id === initialActiveId)?.path;
		this.state = createStore<SourceState>({
			files,
			mainId,
			activeId: initialActiveId,
			view: "split",
			zoom: "fit",
			phase: "loading",
			pages: [],
			problems: [],
			current: true,
			outline: [],
			...this.#layout(),
		});
		this.viewInfo = createStore<SourceViewInfo>({});
		this.undo = folder
			? folder.undo
			: new Y.UndoManager([session.doc.getMap("files"), this.#settings], { trackedOrigins: new Set([session.localOrigin]) });
		folder?.setActiveFileId(initialActiveId);
	}

	patch(change: Partial<SourceState>): void {
		this.state.set({ ...this.state.get(), ...change });
		rememberLayout(this.session.id, change);
	}

	patchView(change: Partial<SourceViewInfo>): void {
		const now = this.viewInfo.get();
		const caret = "caret" in change ? change.caret : now.caret;
		const page = "page" in change ? change.page : now.page;
		const fittedZoom = "fittedZoom" in change ? change.fittedZoom : now.fittedZoom;
		if (
			now.caret?.line === caret?.line &&
			now.caret?.column === caret?.column &&
			(now.caret === undefined) === (caret === undefined) &&
			now.page === page &&
			now.fittedZoom === fittedZoom
		)
			return;
		this.viewInfo.set({
			...(caret && { caret }),
			...(page !== undefined && { page }),
			...(fittedZoom !== undefined && { fittedZoom }),
		});
	}

	#layout(): Partial<SourceState> {
		const { view } = readLayout(this.session.id);
		return view ? { view } : {};
	}

	#readFiles(): void {
		const { doc } = this.session;
		const files = sourceFiles(doc);
		const mainId = this.mode.files.mainOf(doc)?.id;
		const { activeId, absent } = this.state.get();
		const folder = isFolderSession(this.session) ? this.session : undefined;

		if (folder && absent) {
			const returned = files.find((file) => (file.id === absent.id || file.path === absent.path) && (file.text || this.mode.Asset));
			if (returned) {
				this.#deferredRead = false;
				this.#activePath = returned.path;
				const savedCaret = returned.text ? this.#carets.get(returned.path) : undefined;
				const max = returned.text ? returned.text.length : 0;
				const target =
					savedCaret && returned.text
						? {
								path: returned.path,
								start: Math.min(savedCaret.from, max),
								end: Math.min(savedCaret.to, max),
								focus: true,
							}
						: undefined;
				this.patch({ files, mainId, activeId: returned.id, absent: undefined, ...(target ? { target } : {}) });
				folder.setActiveFileId(returned.id);
				void this.readOutline();
				return;
			}
			this.#deferredRead = false;
			this.patch({ files, mainId, activeId: absent.id, absent, outline: [] });
			folder.setActiveFileId(absent.id, absent.path);
			return;
		}

		const activeFile = files.find((file) => file.id === activeId && (file.text || this.mode.Asset));
		if (activeFile) {
			this.#deferredRead = false;
			this.#activePath = activeFile.path;
			this.patch({ files, mainId, activeId, absent: undefined });
			folder?.setActiveFileId(activeId);
			return;
		}

		// Case B6: never unmount the active file's editor while an IME composition is active (or settling);
		// defer until compositionend settles so committed characters are never dropped.
		if (activeId !== undefined && composingNow() && this.state.get().files.some((file) => file.id === activeId)) {
			this.#deferredRead = true;
			return;
		}
		this.#deferredRead = false;

		if (folder && activeId !== undefined && this.#activePath !== undefined) {
			const nextAbsent = { id: activeId, path: this.#activePath };
			this.patch({ files, mainId, activeId, absent: nextAbsent, outline: [] });
			folder.setActiveFileId(activeId, this.#activePath);
			return;
		}

		const fallbackId =
			(folder && files.some((file) => file.id === folder.openedFileId && (file.text || this.mode.Asset))
				? folder.openedFileId
				: undefined) ?? mainId;
		this.#activePath = files.find((file) => file.id === fallbackId)?.path;
		this.patch({ files, mainId, activeId: fallbackId, absent: undefined });
		folder?.setActiveFileId(fallbackId);
	}

	/** The engine runs while a view uses it. A short pause covers React mounting a view twice. */
	use(): () => void {
		clearTimeout(this.#closing);
		activeControllers.set(this.session, this);
		// It may have changed while a version of the document was shown.
		this.state.set({ ...this.state.get(), ...this.#layout() });
		if (this.#users++ === 0 && !this.engine) {
			this.engine = this.#options.createEngine();
			this.session.doc.getMap("files").observeDeep(this.#changed);
			// After the files were read.
			this.session.doc.getMap("files").observeDeep(this.#undone);
			this.#settings.observe(this.#changed);
			this.#stopWaiting = onConnectionBack(this.#online);
			this.#stopComposing = subscribeComposing(() => {
				if (!composingNow() && this.#deferredRead) {
					this.#deferredRead = false;
					this.#readFiles();
				}
			});
			this.#stopFolderDisk = isFolderSession(this.session) ? this.session.compile.diskVersion?.subscribe(this.#replaced) : undefined;
			if (isFolderSession(this.session)) {
				const folder = this.session;
				this.#lastBranch = folder.branch.get();
				this.#stopBranch = folder.branch.subscribe(() => {
					const nextBranch = folder.branch.get();
					if (nextBranch === this.#lastBranch) return;
					this.#lastBranch = nextBranch;
					this.restartTypeset();
				});
			}
			this.#readFiles();
			void this.typeset();
		}
		return () => {
			if (--this.#users > 0) return;
			this.#closing = setTimeout(() => {
				clearTimeout(this.#timer);
				this.session.doc.getMap("files").unobserveDeep(this.#changed);
				this.session.doc.getMap("files").unobserveDeep(this.#undone);
				this.#settings.unobserve(this.#changed);
				this.#stopWaiting?.();
				this.#stopComposing?.();
				this.#stopComposing = undefined;
				this.#deferredRead = false;
				this.#stopFolderDisk?.();
				this.#stopFolderDisk = undefined;
				this.#stopBranch?.();
				this.#stopBranch = undefined;
				for (const [id, entry] of this.#assets) {
					if (entry.timer === undefined && !entry.timedOut) continue;
					clearTimeout(entry.timer);
					entry.timer = undefined;
					this.#assets.delete(id);
				}
				this.#run = undefined;
				this.engine?.dispose();
				this.engine = undefined;
				if (activeControllers.get(this.session) === this) activeControllers.delete(this.session);
			}, 200);
		};
	}

	#assetEntry(id: string): AssetEntry {
		const existing = this.#assets.get(id);
		if (existing) return existing;
		const limitMs = this.#options.assetLoadLimitMs ?? ASSET_LOAD_LIMIT_MS;
		const seconds = Math.max(1, Math.round(limitMs / 1000));
		let resolveSettled!: (bytes: Uint8Array) => void;
		let rejectSettled!: (error: Error) => void;
		const settled = new Promise<Uint8Array>((resolve, reject) => {
			resolveSettled = resolve;
			rejectSettled = reject;
		});
		// Avoid unhandled rejection if a run is abandoned while awaiting this asset.
		settled.catch(() => {});
		const entry: AssetEntry = { settled, timer: undefined, timedOut: false };
		entry.timer = setTimeout(() => {
			entry.timer = undefined;
			if (this.#assets.get(id) !== entry) return;
			entry.timedOut = true;
			rejectSettled(new Error(`loading took longer than ${seconds} seconds`));
		}, limitMs);
		this.#assets.set(id, entry);
		this.session.assets.get(id).then(
			(file) => {
				clearTimeout(entry.timer);
				entry.timer = undefined;
				if (this.#assets.get(id) !== entry) return;
				if (!entry.timedOut) {
					resolveSettled(file.bytes);
					return;
				}
				const ready: AssetEntry = { settled: Promise.resolve(file.bytes), timer: undefined, timedOut: false };
				this.#assets.set(id, ready);
				if (this.engine) {
					if (this.#run) this.#run.again = true;
					else void this.typeset();
				}
			},
			(error: unknown) => {
				clearTimeout(entry.timer);
				entry.timer = undefined;
				if (this.#assets.get(id) === entry) this.#assets.delete(id);
				if (!entry.timedOut) rejectSettled(error instanceof Error ? error : new Error(String(error)));
			},
		);
		return entry;
	}

	async #input(run: Run): Promise<{ files: EngineFile[]; problems: EngineProblem[] }> {
		const problems: EngineProblem[] = [];
		const files: EngineFile[] = [];
		const seen = new Set<string>();
		const currentFiles = this.state.get().files;
		const folder = isFolderSession(this.session) ? this.session : undefined;
		const folderLatex = folder?.modeType === "latex";
		// Evict obsolete asset ids (e.g. versioned local Typst assets after a figure changes on disk).
		const liveAssetIds = new Set(currentFiles.flatMap((file) => (file.asset ? [file.asset.id] : [])));
		for (const [id, entry] of this.#assets) {
			if (!liveAssetIds.has(id)) {
				clearTimeout(entry.timer);
				entry.timer = undefined;
				this.#assets.delete(id);
			}
		}
		const pendingAssets: { path: string; id: string; settled: Promise<Uint8Array> }[] = [];
		const waitingIds = new Set<string>();
		for (const { path, text, asset } of currentFiles) {
			if (seen.has(path)) {
				problems.push({
					severity: "warning",
					message: `Two files are named ${path}. Only one of them is used; rename the other.`,
					hints: [],
				});
				continue;
			}
			seen.add(path);
			const override = folder?.compile.diskOverride?.(path);
			if (override === null) continue;
			if (text) files.push({ path, content: { text: override ?? text.toString() } });
			if (!asset || folderLatex) continue;
			const entry = this.#assetEntry(asset.id);
			pendingAssets.push({ path, id: asset.id, settled: entry.settled });
			if (entry.timer !== undefined) waitingIds.add(asset.id);
		}
		if (pendingAssets.length > 0) {
			run.waitingAssets = waitingIds.size > 0 ? waitingIds : undefined;
			try {
				const loaded = await Promise.allSettled(pendingAssets.map((item) => item.settled));
				for (const [index, outcome] of loaded.entries()) {
					const { path, id } = pendingAssets[index]!;
					if (outcome.status === "fulfilled") {
						files.push({ path, content: { id, bytes: outcome.value } });
					} else {
						const error = outcome.reason;
						problems.push({
							severity: "error",
							message: `${path} could not be loaded: ${error instanceof Error ? error.message : error}`,
							hints: [],
						});
					}
				}
			} finally {
				run.waitingAssets = undefined;
			}
		}
		return { files, problems };
	}

	/** Gives up the run (e.g. when the compile machine, the branch, the main file, or the source of the text changes) and immediately starts a fresh one. */
	protected restartTypeset(): void {
		const run = this.#run;
		this.#run = undefined;
		if (run) this.engine?.cancel?.("abort");
		const next = this.typeset();
		if (run) run.next = next;
	}

	/** Ends when the newest text was typeset. A run that is there has it, or was marked by the change. */
	async typeset(): Promise<void> {
		await this.#start(false);
	}

	/** `follows`: the text changed during the run before, whose pages are still to be drawn. */
	async #start(follows: boolean): Promise<void> {
		clearTimeout(this.#timer);
		const { engine } = this;
		if (!engine) return;
		if (this.#run) return await this.#run.done;
		const { mainId, files } = this.state.get();
		const main = files.find((file) => file.id === mainId);
		if (!main)
			return this.patch({ phase: "ready", current: false, problems: [{ severity: "error", message: this.mode.words.noMain, hints: [] }] });
		const run: Run = { mainId: main.id, again: false };
		this.#run = run;
		run.done = this.#typesetOnce(run, engine, main.path, follows);
		await run.done;
	}

	async #typesetOnce(run: Run, engine: TypesetEngine, main: string, follows: boolean): Promise<void> {
		const { explain = (problem) => problem, inputProblems = () => [] } = this.#options;
		this.#loadFailed = false;
		if (this.state.get().phase !== "loading") this.patch({ phase: "working" });
		let result: EngineResult | null = null;
		try {
			const { files, problems } = await this.#input(run);
			if (this.#run !== run) return await run.next;
			const compiling = engine.compile({ main, files, ...(follows && { follows }) });
			// Words that came while the assets were loaded: as for later ones, only the first pass is of use.
			if (run.again) engine.cancel?.("references");
			result = await compiling;
			// An engine that cannot stop a run (Typst) still answers after an abort.
			if (this.#run !== run) return await run.next;
			if (result) {
				const merged: EngineProblem[] = [...problems, ...result.diagnostics.map(explain), ...inputProblems(files)];
				if (isFolderSession(this.session) && this.session.modeType !== "latex") {
					const seen = new Set(merged.map((item) => `${item.severity}\0${item.message}`));
					for (const { message } of this.session.compile.folderWarnings()) {
						const key = `warning\0${message}`;
						if (seen.has(key)) continue;
						seen.add(key);
						merged.push({ severity: "warning", message, hints: [] });
					}
				}
				this.patch({
					phase: run.again ? "working" : "ready",
					failure: undefined,
					current: result.ok && !run.again,
					problems: merged,
					milliseconds: result.milliseconds,
					compiledAt: Date.now(),
					...(result.ok && { pages: result.pages }),
				});
			}
		} catch (error) {
			if (this.#run !== run) return await run.next;
			this.#failed(error);
			this.#loadFailed = error instanceof LateError || (this.#options.isLoadFailure?.(error) ?? false);
			if (this.#loadFailed && run.back) run.again = true;
		}
		// Over before the outline is read: a change from here on starts a run of its own.
		this.#run = undefined;
		const outline =
			result &&
			this.readOutline().catch((error: unknown) => {
				if (engine === this.engine && !this.#run) this.#failed(error);
			});
		if (run.again) await (result ? this.#start(true) : this.typeset());
		await outline;
	}

	#failed(error: unknown): void {
		console.error("pika: typesetting failed", error);
		this.patch({ phase: "failed", failure: error instanceof Error ? error.message : String(error) });
	}

	async readOutline(): Promise<void> {
		const { files, activeId } = this.state.get();
		const active = files.find((file) => file.id === activeId);
		if (!active?.text || !this.engine) return;
		const outline = await this.engine.outline(active.path);
		if (this.state.get().activeId === activeId) this.patch({ outline });
	}

	rememberSelection(path: string, from: number, to: number): void {
		this.#carets.set(path, { from, to });
	}

	open(id: string): void {
		// What is typed next, in another file, is a step of its own.
		this.undo.stopCapturing();
		const file = this.state.get().files.find((item) => item.id === id);
		this.#activePath = file?.path;
		this.patch({ activeId: id, absent: undefined, outline: [] });
		if (isFolderSession(this.session)) this.session.setActiveFileId(id);
		this.readOutline().catch((error: unknown) => this.patch({ phase: "failed", failure: String(error) }));
	}

	show(place: SourceTarget): void {
		const file = this.state.get().files.find((item) => item.path === place.path && item.text);
		if (!file) return;
		const { view, activeId } = this.state.get();
		if (file.id !== activeId) this.open(file.id);
		else if (isFolderSession(this.session)) this.session.setActiveFileId(file.id);
		this.patch({
			absent: undefined,
			target: place,
			...(view === "preview" && { view: (isPhoneViewport() ? "source" : "split") as SplitView }),
		});
	}
}

const activeControllers = new WeakMap<DocumentSession, FilesController>();

/** Switches the active file in a mounted source controller (including empty files without a non-zero text anchor). */
export function openSourceFile(session: DocumentSession, id: string): boolean {
	const controller = activeControllers.get(session);
	if (!controller) return false;
	controller.open(id);
	return true;
}

/** The one controller of a session, running while the calling view is mounted. Each mode has its own `known`. */
export function useSourceController<C extends FilesController>(
	known: WeakMap<DocumentSession, C>,
	session: DocumentSession,
	create: (session: DocumentSession) => C,
): C {
	let found = known.get(session);
	if (!found) known.set(session, (found = create(session)));
	const [controller] = useState(found);
	const current = controller.session === session ? controller : found;
	useEffect(() => current.use(), [current]);
	return current;
}
