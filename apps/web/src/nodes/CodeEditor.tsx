import { hunks } from "@pika/docs-text/merge";
import { MessageSquarePlus, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { uiIcon } from "../components/icons";
import { copyText } from "../lib/clipboard";
import type { Theme } from "../lib/theme";
import { type MenuEntry, menuAtPointer, useMenu } from "./chrome/Menu";
import { type DiffTab, type EditorTab, type FileTab, isDirty, type LspTargetTab } from "./editor";
import {
	clearActiveEditorStatus,
	type CodeEditorStatus,
	formatEditorLanguageLabel,
	setActiveEditorStatus,
} from "./editor-status";
import { normalizePosixPath } from "./files";
import { MONO_FONT_FAMILY } from "./fonts";
import { IS_MAC } from "./keys";
import { languageFor } from "./language";
import { getLspBridge, setLspBridge } from "./lsp-bridge-handle";
import { LspBridge } from "./monaco/lspBridge";
import { monaco, themeName } from "./monaco/setup";
import { clearUndo } from "./monaco/undo";
import { choiceAfter, type UndoStep } from "./document-sync";
import { toLf } from "./document-text";
import type { CodeContextSelection } from "./workspace/surfaceContext";

/**
 * Monaco for Workspace's editor tabs; this module is the page's lazily loaded Monaco chunk. Each file tab keeps
 * one ref-counted text model under a deterministic `/fs`-prefixed `pika-node://` URI while it is open (its undo
 * history and view state survive switching tabs); the store holds the single-BOM-stripped buffer text, which the
 * model normalizes, follows, and reports back to.
 */

export const MONACO_EOL_LF = 0 as monaco.editor.EndOfLineSequence;
export const MONACO_EOL_CRLF = 1 as monaco.editor.EndOfLineSequence;

/**
 * Computes the dominant EOL using Monaco's exact `PieceTreeTextBufferFactory._getEOL` rule with
 * `defaultEOL` pinned to LF (`"\n"`), then normalizes all line endings (`\r\n`, `\r`, `\n`) to it.
 */
export function normalizeTextForModel(bodyText: string): {
	eol: "\n" | "\r\n";
	eolSequence: monaco.editor.EndOfLineSequence;
	normalizedText: string;
} {
	let cr = 0;
	let lf = 0;
	let crlf = 0;
	for (let i = 0; i < bodyText.length; i++) {
		const ch = bodyText.charCodeAt(i);
		if (ch === 13) {
			if (i + 1 < bodyText.length && bodyText.charCodeAt(i + 1) === 10) {
				crlf += 1;
				i += 1;
			} else {
				cr += 1;
			}
		} else if (ch === 10) {
			lf += 1;
		}
	}
	const totalEOLCount = cr + lf + crlf;
	const totalCRCount = cr + crlf;
	const useCrlf = totalEOLCount > 0 && totalCRCount > totalEOLCount / 2;
	const eol: "\n" | "\r\n" = useCrlf ? "\r\n" : "\n";
	const eolSequence = useCrlf ? MONACO_EOL_CRLF : MONACO_EOL_LF;
	const needsReplace = useCrlf ? cr > 0 || lf > 0 : cr > 0 || crlf > 0;
	const normalizedText = needsReplace ? bodyText.replace(/\r\n|\r|\n/g, eol) : bodyText;
	return { eol, eolSequence, normalizedText };
}

/**
 * Builds a deterministic `/fs`-prefixed `pika-node://` URI via `monaco.Uri.from`.
 * Prefixing `path` with `/fs` prevents Monaco's URI normalizer from lowercasing POSIX drive-letter-like
 * directory prefixes (`/A:/x.ts` vs `/a:/x.ts`), while `Uri.from` preserves `#` and `?` in filenames.
 */
export function buildNodeFileUri(nodeId: string, rawAbsPath: string, query?: string): monaco.Uri {
	const normalized = normalizePosixPath(rawAbsPath);
	const abs = normalized.startsWith("/") ? normalized : `/${normalized}`;
	return monaco.Uri.from({
		scheme: "pika-node",
		authority: encodeURIComponent(nodeId),
		path: `/fs${abs}`,
		...(query !== undefined ? { query } : {}),
	});
}

/** Decodes a `/fs`-prefixed `pika-node://` URI back into its `(nodeId, path)` pair. */
export function parseNodeFileUri(uri: monaco.Uri): { nodeId: string; path: string } | undefined {
	if (uri.scheme !== "pika-node" || !uri.path.startsWith("/fs/")) return undefined;
	try {
		return {
			nodeId: decodeURIComponent(uri.authority),
			path: uri.path.slice(3),
		};
	} catch {
		return undefined;
	}
}

/**
 * Creates a Monaco `ITextModel` from single-BOM-stripped `bodyText` without double-stripping any literal
 * leading `\uFEFF` character, pinning `defaultEOL = LF`, bypassing the undo stack on initial population,
 * and running `detectIndentation(true, 4)` to preserve tab / 2-space file indentation.
 */
export function createNormalizedModel(
	bodyText: string,
	languageId: string,
	uri?: monaco.Uri,
): { model: monaco.editor.ITextModel; normalizedText: string; eolSequence: monaco.editor.EndOfLineSequence } {
	const { eolSequence, normalizedText } = normalizeTextForModel(bodyText);
	const model = monaco.editor.createModel("", languageId, uri);
	model.setEOL(eolSequence);
	if (normalizedText.length > 0) {
		model.applyEdits([{ range: model.getFullModelRange(), text: normalizedText }]);
	}
	model.detectIndentation(true, 4);
	return { model, normalizedText, eolSequence };
}

export interface ModelEntry {
	scope: string;
	key: string;
	path: string;
	model: monaco.editor.ITextModel;
	/** The EOL-normalized text the model and the store last agreed on. */
	text: string;
	view?: monaco.editor.ICodeEditorViewState | null;
	/** How many mounted editors currently display this model; disposal waits until it drops to zero. */
	attached: number;
	/** Deferred disposal flag set when pruned while still attached (avoids duplicate-URI crashes). */
	pendingDispose: boolean;
	/** Monotonic counter incremented every time a fresh `ITextModel` is created. */
	modelIncarnation: number;
	/** Monotonic counter incremented every time an external reload updates this model. */
	reloadGeneration: number;
	/** True while an undo/redo-safe EOL + text reload is running (suppresses intermediate feedback). */
	reloading: boolean;
	/** Of a tab that saves by itself: what of `DocumentTab` the model shows. */
	step: number;
	generation: number;
}

/** Monaco tells nothing of the event in some tests. */
const undoStepOf = (event?: { isUndoing: boolean; isRedoing: boolean }): UndoStep | undefined => (event?.isUndoing ? "undo" : event?.isRedoing ? "redo" : undefined);
const EMPTY_OPEN: ReadonlySet<string> = new Set();
const entryKey = (scope: string, key: string) => `${scope}\0${key}`;
const language = (path: string) => languageFor(path, monaco.languages.getLanguages());

const OPTIONS: monaco.editor.IEditorOptions = {
	automaticLayout: true,
	contextmenu: false,
	// The terminal's fonts, with its Nerd Font icons for files that print them.
	fontFamily: MONO_FONT_FAMILY,
	fontSize: 13,
	minimap: { enabled: false },
	scrollBeyondLastLine: false,
	renderLineHighlight: "line",
	gotoLocation: {
		multipleDefinitions: "goto",
		multipleTypeDefinitions: "goto",
		multipleReferences: "goto",
		alternativeDefinitionCommand: "",
		alternativeTypeDefinitionCommand: "",
	},
};

let sharedLspBridge: LspBridge | null = null;

/** Lazily constructs and registers the singleton Monaco `LspBridge` inside the lazy CodeEditor chunk. */
export function ensureWorkspaceLspBridge(): LspBridge {
	if (!sharedLspBridge) {
		sharedLspBridge = new LspBridge({
			openFileTab: () => {},
			openReadOnlyTargetTab: () => {},
		});
		if (!getLspBridge()) {
			setLspBridge(sharedLspBridge);
		}
	}
	return sharedLspBridge;
}

function clearMarkersAndDispose(model: monaco.editor.ITextModel): void {
	if (typeof monaco.editor.getModelMarkers === "function" && typeof monaco.editor.setModelMarkers === "function" && model.uri) {
		const markers = monaco.editor.getModelMarkers({ resource: model.uri });
		if (markers.length > 0) {
			const owners = new Set(markers.map((marker) => marker.owner));
			for (const owner of owners) {
				monaco.editor.setModelMarkers(model, owner, []);
			}
		}
	}
	model.dispose();
}

/**
 * Ref-counted Monaco model registry keyed by `(scope, normalizedFileKey)`.
 * Never removes an entry from `#models` while `attached > 0`, deferring disposal until `detach()` drops
 * `attached` to zero so deterministic `pika-node://` URIs never collide in Monaco's `ModelService`.
 */
export class ModelRegistry {
	#models = new Map<string, ModelEntry>();
	#scopeOwners = new Map<string, Set<symbol>>();
	#reloadListeners = new Set<(entry: ModelEntry) => void>();
	#nextModelIncarnation = 0;

	get size(): number {
		return this.#models.size;
	}

	peek(scope: string, keyOrPath: string): ModelEntry | undefined {
		const key = keyOrPath.startsWith("file:") ? `file:${normalizePosixPath(keyOrPath.slice(5))}` : `file:${normalizePosixPath(keyOrPath)}`;
		return this.#models.get(entryKey(scope, key));
	}

	subscribeReload(listener: (entry: ModelEntry) => void): () => void {
		this.#reloadListeners.add(listener);
		return () => this.#reloadListeners.delete(listener);
	}

	attach(entry: ModelEntry): void {
		entry.attached += 1;
	}

	detach(entry: ModelEntry): void {
		if (entry.attached > 0) entry.attached -= 1;
		if (entry.attached === 0 && entry.pendingDispose) {
			const mapKey = entryKey(entry.scope, entry.key);
			if (this.#models.get(mapKey) === entry) {
				this.#disposeEntry(mapKey, entry);
			} else if (!entry.model.isDisposed?.()) {
				clearMarkersAndDispose(entry.model);
			}
		}
	}

	modelFor(scope: string, tab: Pick<FileTab, "key" | "path" | "document">, text: string): ModelEntry {
		const normalizedPath = normalizePosixPath(tab.path);
		const normalizedKey = `file:${normalizedPath}`;
		const mapKey = entryKey(scope, normalizedKey);
		const { eolSequence, normalizedText } = normalizeTextForModel(text);
		let entry = this.#models.get(mapKey);
		if (!entry) {
			const uri = buildNodeFileUri(scope, normalizedPath);
			const { model } = createNormalizedModel(text, language(normalizedPath), uri);
			entry = {
				scope,
				key: normalizedKey,
				path: normalizedPath,
				model,
				text: normalizedText,
				attached: 0,
				pendingDispose: false,
				modelIncarnation: ++this.#nextModelIncarnation,
				reloadGeneration: 0,
				reloading: false,
				step: tab.document?.step ?? 0,
				generation: tab.document?.generation ?? 0,
			};
			this.#models.set(mapKey, entry);
			return entry;
		}
		// Re-acquiring an attached model cancels any deferred disposal queued by pruneModels().
		entry.pendingDispose = false;
		if (tab.document) {
			this.#follow(entry, tab.document, normalizedText, eolSequence);
		} else if (entry.text !== normalizedText) {
			const currentEol = entry.model.getEOL() === "\r\n" ? MONACO_EOL_CRLF : MONACO_EOL_LF;
			entry.reloading = true;
			entry.text = normalizedText;
			entry.reloadGeneration += 1;
			try {
				entry.model.pushStackElement();
				if (currentEol !== eolSequence) {
					entry.model.pushEOL(eolSequence);
					entry.model.pushStackElement();
				}
				entry.model.pushEditOperations([], [{ range: entry.model.getFullModelRange(), text: normalizedText }], () => null);
				entry.model.pushStackElement();
			} finally {
				entry.reloading = false;
			}
			for (const listener of [...this.#reloadListeners]) listener(entry);
		}
		return entry;
	}

	/**
	 * Brings a file that saves by itself into its model, change by change, so that the caret stays where nothing changed.
	 * What others wrote is never undone. Monaco cannot leave an edit out of its history and keep the steps before it, so
	 * these go; the owner's part of a choice is then a step again.
	 */
	#follow(entry: ModelEntry, document: NonNullable<FileTab["document"]>, text: string, eol: monaco.editor.EndOfLineSequence): void {
		const { model } = entry;
		const fresh = document.generation !== entry.generation;
		const chosen = choiceAfter(entry.step, document, toLf(text));
		const missed = chosen === undefined && document.step !== entry.step;
		if (!fresh && chosen === undefined && !missed && entry.text === text) return;
		const between = chosen === undefined ? text : eol === MONACO_EOL_CRLF ? chosen.replace(/\n/g, "\r\n") : chosen;
		const editsTo = (next: string) =>
			hunks(model.getValue(), next).map(({ from, to, insert }) => ({
				range: monaco.Range.fromPositions(model.getPositionAt(from), model.getPositionAt(to)),
				text: insert,
			}));
		const changes = entry.text !== text;
		entry.reloading = true;
		entry.text = text;
		entry.step = document.step;
		entry.generation = document.generation;
		if (changes) entry.reloadGeneration += 1;
		try {
			const otherEnds = (model.getEOL() === "\r\n") !== (eol === MONACO_EOL_CRLF);
			if (otherEnds) model.setEOL(eol);
			const others = editsTo(between);
			if (others.length > 0) model.applyEdits(others);
			if (others.length > 0 || otherEnds || fresh || missed) {
				clearUndo(model);
			}
			const own = editsTo(text);
			if (own.length > 0) {
				model.pushStackElement();
				model.pushEditOperations([], own, () => null);
				model.pushStackElement();
			}
		} finally {
			entry.reloading = false;
		}
		if (changes) for (const listener of [...this.#reloadListeners]) listener(entry);
	}

	/** Drops unattached models (and marks attached models `pendingDispose = true`) for tabs no longer open in `scope`. */
	pruneModels(scope: string, open: ReadonlySet<string>): void {
		const normalizedOpen = new Set<string>();
		for (const key of open) {
			normalizedOpen.add(key.startsWith("file:") ? `file:${normalizePosixPath(key.slice(5))}` : key);
		}
		for (const [mapKey, entry] of [...this.#models]) {
			if (entry.scope === scope && !normalizedOpen.has(entry.key)) {
				if (entry.attached > 0) {
					entry.pendingDispose = true;
				} else {
					this.#disposeEntry(mapKey, entry);
				}
			}
		}
	}

	retainScope(scope: string, owner: symbol): void {
		let owners = this.#scopeOwners.get(scope);
		if (!owners) {
			owners = new Set();
			this.#scopeOwners.set(scope, owners);
		}
		owners.add(owner);
	}

	releaseScope(scope: string, owner: symbol): void {
		const owners = this.#scopeOwners.get(scope);
		if (!owners || !owners.delete(owner)) return;
		if (owners.size === 0) {
			this.#scopeOwners.delete(scope);
			this.pruneModels(scope, EMPTY_OPEN);
		}
	}

	#disposeEntry(mapKey: string, entry: ModelEntry): void {
		this.#models.delete(mapKey);
		entry.pendingDispose = false;
		clearMarkersAndDispose(entry.model);
	}
}

export const modelRegistry = new ModelRegistry();

/** Drops the models and saved view states of tabs no longer open in `scope`. */
export function pruneModels(scope: string, open: ReadonlySet<string>): void {
	modelRegistry.pruneModels(scope, open);
}

/** What the page can do with the diff on screen. */
export interface DiffControl {
	/** Moves to the next or previous change, and focuses the diff. */
	go: (direction: "next" | "previous") => void;
	/** Changed regions in the diff Monaco computed last. */
	changes: number;
}

/** Non-empty text selection emitted from Monaco to surface a removable `code-selection` Context Chip. */
export interface CodeEditorSelection {
	path: string;
	startLine: number;
	endLine: number;
	snippet: string;
}

const MAX_SELECTION_SNIPPET_CHARS = 4_000;

function readEditorSelection(
	editor: monaco.editor.IStandaloneCodeEditor,
	model: monaco.editor.ITextModel | null | undefined,
	path: string,
): CodeEditorSelection | null {
	if (!model || typeof editor.getSelection !== "function" || typeof model.getValueInRange !== "function") return null;
	const sel = editor.getSelection();
	if (!sel || sel.isEmpty()) return null;
	const raw = model.getValueInRange(sel);
	const snippet = raw.trim();
	if (!snippet) return null;
	return {
		path,
		startLine: sel.startLineNumber,
		endLine: sel.endLineNumber,
		snippet: snippet.length > MAX_SELECTION_SNIPPET_CHARS ? `${snippet.slice(0, MAX_SELECTION_SNIPPET_CHARS)}\n…` : snippet,
	};
}

function readEditorStatus(
	editor: monaco.editor.IStandaloneCodeEditor,
	model: monaco.editor.ITextModel | null | undefined,
	meta: {
		nodeId: string;
		tabKey: string;
		path: string;
		hasLeadingBom?: boolean;
		lineOffset?: number;
		readOnly?: boolean;
	},
): CodeEditorStatus | null {
	if (!model || model.isDisposed?.()) return null;
	const offset = meta.lineOffset ?? 0;
	const pos = typeof editor.getPosition === "function" ? editor.getPosition() : null;
	const sel = typeof editor.getSelection === "function" ? editor.getSelection() : null;
	const opts = typeof model.getOptions === "function" ? model.getOptions() : undefined;
	const eolStr = typeof model.getEOL === "function" ? model.getEOL() : "\n";
	const languageId = typeof model.getLanguageId === "function" ? model.getLanguageId() : "plaintext";
	let selectedChars = 0;
	let selectedLines = 0;
	if (sel && !sel.isEmpty() && typeof model.getValueLengthInRange === "function") {
		selectedChars = model.getValueLengthInRange(sel);
		selectedLines = sel.endLineNumber - sel.startLineNumber + 1;
	}
	return {
		nodeId: meta.nodeId,
		tabKey: meta.tabKey,
		path: meta.path,
		line: Math.max(1, (pos?.lineNumber ?? 1) + offset),
		column: Math.max(1, pos?.column ?? 1),
		selectedChars,
		selectedLines,
		insertSpaces: opts?.insertSpaces ?? true,
		tabSize: opts?.tabSize ?? 4,
		eol: eolStr === "\r\n" ? "CRLF" : "LF",
		encoding: meta.hasLeadingBom ? "UTF-8 with BOM" : "UTF-8",
		languageId,
		languageLabel: formatEditorLanguageLabel(languageId, meta.path),
		...(meta.readOnly ? { readOnly: true } : {}),
	};
}

interface FloatingSelectionPillState {
	selection: CodeEditorSelection;
	top: number;
	left: number;
}


function computeSelectionPill(
	editor: monaco.editor.IStandaloneCodeEditor,
	model: monaco.editor.ITextModel | null | undefined,
	container: HTMLElement | null,
	path: string,
	lineOffset = 0,
): FloatingSelectionPillState | null {
	const raw = readEditorSelection(editor, model, path);
	if (!raw) return null;
	const sel = editor.getSelection();
	if (!sel || sel.isEmpty() || typeof editor.getScrolledVisiblePosition !== "function") return null;
	const visible = editor.getScrolledVisiblePosition({
		lineNumber: sel.startLineNumber,
		column: sel.startColumn,
	});
	if (!visible) return null;
	const hostHeight = container?.clientHeight || 0;
	const hostWidth = container?.clientWidth || 0;
	if (hostHeight > 0 && (visible.top + visible.height < 0 || visible.top > hostHeight)) return null;
	const top = visible.top >= 34 ? visible.top - 30 : visible.top + visible.height + 6;
	const maxLeft = hostWidth > 220 ? hostWidth - 216 : Math.max(8, hostWidth - 120);
	const left = Math.max(8, Math.min(maxLeft, visible.left));
	return {
		selection:
			lineOffset > 0
				? { ...raw, startLine: raw.startLine + lineOffset, endLine: raw.endLine + lineOffset }
				: raw,
		top,
		left,
	};
}

function attachEditorChatActions(
	editor: monaco.editor.IStandaloneCodeEditor,
	getContext: () => {
		model: monaco.editor.ITextModel | null | undefined;
		path: string;
		lineOffset?: number;
		onAddToChat?: (selection: CodeContextSelection) => void;
		onAddToNewChat?: (selection: CodeContextSelection) => void;
	},
): monaco.IDisposable {
	const disposables: monaco.IDisposable[] = [];
	if (typeof editor.addAction === "function") {
		const readCurrent = (): CodeContextSelection | null => {
			const ctx = getContext();
			if (!ctx.path) return null;
			const raw = readEditorSelection(editor, ctx.model, ctx.path);
			if (raw) {
				const off = ctx.lineOffset ?? 0;
				return off > 0 ? { ...raw, startLine: raw.startLine + off, endLine: raw.endLine + off } : raw;
			}
			return { path: ctx.path };
		};
		const hasKeys = Boolean(monaco.KeyMod?.CtrlCmd && monaco.KeyMod?.Alt && monaco.KeyCode?.KeyL);
		disposables.push(
			editor.addAction({
				id: "pika.chat.addToChat",
				label: "Add to Chat",
				...(hasKeys
					? {
							keybindings: [
								monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyL,
								monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyL,
							],
						}
					: {}),
				run: () => {
					const payload = readCurrent();
					if (payload) getContext().onAddToChat?.(payload);
				},
			}),
		);
		disposables.push(
			editor.addAction({
				id: "pika.chat.addToNewChat",
				label: "Add to New Chat",
				run: () => {
					const payload = readCurrent();
					if (payload) getContext().onAddToNewChat?.(payload);
				},
			}),
		);
	}
	return {
		dispose() {
			for (const d of disposables) d.dispose();
		},
	};
}

interface EditorContextMenuArgs {
	editor: monaco.editor.IStandaloneCodeEditor;
	model: monaco.editor.ITextModel;
	scope: string;
	path: string;
	lineOffset?: number;
	readOnly?: boolean;
	onAddToChat?: (selection: CodeContextSelection) => void;
	onAddToNewChat?: (selection: CodeContextSelection) => void;
	onFindInFiles?: (query: string) => void;
}

/** Builds Pika's unified Graphite Flat Compact editor context menu (replacing Monaco's stock HTML menu). */
export function buildEditorContextMenuItems(args: EditorContextMenuArgs): MenuEntry[] {
	const { editor, model, scope, path, lineOffset = 0, readOnly = false, onAddToChat, onAddToNewChat, onFindInFiles } = args;
	const rawSel = readEditorSelection(editor, model, path);
	const sel: CodeEditorSelection | null = rawSel
		? { ...rawSel, startLine: rawSel.startLine + lineOffset, endLine: rawSel.endLine + lineOffset }
		: null;
	const editorSelection = editor.getSelection();
	const hasSelection = Boolean(editorSelection && !editorSelection.isEmpty());
	const selectedRawText = hasSelection && editorSelection && !model.isDisposed() ? model.getValueInRange(editorSelection) : "";
	const pos = editor.getPosition();
	const realLine = Math.max(1, (pos?.lineNumber ?? 1) + lineOffset);
	const wordUnderCursor = pos && !model.isDisposed() ? model.getWordAtPosition(pos)?.word : undefined;
	const searchSeed =
		sel && !sel.snippet.includes("\n") && sel.snippet.length <= 120
			? sel.snippet
			: wordUnderCursor;

	const bridge = sharedLspBridge ?? getLspBridge();
	const lspStatus = !readOnly && bridge ? bridge.getTabStatus(scope, path) : undefined;
	const lspReady = Boolean(lspStatus && lspStatus.state === "ready" && lspStatus.inSync);
	const hasLspIssues = Boolean(lspStatus && (lspStatus.errorCount > 0 || lspStatus.warningCount > 0));
	const chatPayload: CodeContextSelection = sel ?? { path };

	const items: MenuEntry[] = [];
	const pushSection = (section: MenuEntry[]) => {
		if (section.length === 0) return;
		if (items.length > 0) items.push("separator");
		items.push(...section);
	};

	// 1. AI / Chat actions
	const aiSection: MenuEntry[] = [];
	if (onAddToChat) {
		aiSection.push({
			id: "add-to-chat",
			label: sel ? "Add Selection to Chat" : "Add File to Chat",
			icon: "chatPlus",
			shortcut: IS_MAC ? "⌘L" : "Ctrl+L",
			run: () => onAddToChat(chatPayload),
		});
	}
	if (onAddToNewChat) {
		aiSection.push({
			id: "add-to-new-chat",
			label: "Add to New Chat",
			icon: "plus",
			run: () => onAddToNewChat(chatPayload),
		});
	}
	if (hasLspIssues && bridge) {
		aiSection.push({
			id: "fix-with-agent",
			label: "Fix with Agent",
			icon: "sparkle",
			run: () => bridge.triggerFixWithAgent(scope, path),
		});
	}
	pushSection(aiSection);

	// 2. Code Intelligence & Workspace Search
	const navSection: MenuEntry[] = [];
	if (lspReady) {
		navSection.push(
			{
				id: "goto-definition",
				label: "Go to Definition",
				icon: "arrowRight",
				shortcut: "F12",
				run: () => {
					editor.focus();
					editor.trigger("pika", "editor.action.revealDefinition", null);
				},
			},
			{
				id: "peek-definition",
				label: "Peek Definition",
				icon: "eye",
				shortcut: IS_MAC ? "⌥F12" : "Alt+F12",
				run: () => {
					editor.focus();
					if (sharedLspBridge) void sharedLspBridge.openPikaLspDrawer(editor, "definition");
					else editor.trigger("pika", "editor.action.peekDefinition", null);
				},
			},
			{
				id: "goto-references",
				label: "Go to References",
				icon: "sessions",
				shortcut: IS_MAC ? "⇧F12" : "Shift+F12",
				run: () => {
					editor.focus();
					if (sharedLspBridge) void sharedLspBridge.openPikaLspDrawer(editor, "references");
					else editor.trigger("pika", "editor.action.goToReferences", null);
				},
			},
			{
				id: "quick-fix",
				label: "Quick Fix…",
				icon: "tool",
				shortcut: IS_MAC ? "⌘." : "Ctrl+.",
				run: () => {
					editor.focus();
					editor.trigger("pika", "editor.action.quickFix", null);
				},
			},
		);
	}
	if (searchSeed && onFindInFiles) {
		const shortSeed = searchSeed.length > 22 ? `${searchSeed.slice(0, 21)}…` : searchSeed;
		navSection.push({
			id: "find-in-files",
			label: `Find "${shortSeed}" in Files`,
			icon: "search",
			shortcut: IS_MAC ? "⇧⌘F" : "Ctrl+Shift+S",
			run: () => onFindInFiles(searchSeed),
		});
	}
	pushSection(navSection);

	// 3. Edit & Clipboard
	const editSection: MenuEntry[] = [];
	if (!readOnly) {
		editSection.push({
			id: "cut",
			label: "Cut",
			icon: "cut",
			shortcut: IS_MAC ? "⌘X" : "Ctrl+X",
			disabled: !hasSelection,
			run: () => {
				if (!editorSelection || editorSelection.isEmpty()) return;
				void copyText(selectedRawText);
				editor.pushUndoStop();
				editor.executeEdits("pika-cut", [{ range: editorSelection, text: "" }]);
				editor.pushUndoStop();
				editor.focus();
			},
		});
	}
	editSection.push({
		id: "copy",
		label: "Copy",
		icon: "copy",
		shortcut: IS_MAC ? "⌘C" : "Ctrl+C",
		disabled: !hasSelection,
		run: () => {
			if (!hasSelection) return;
			void copyText(selectedRawText);
		},
	});
	if (!readOnly) {
		editSection.push({
			id: "paste",
			label: "Paste",
			icon: "paste",
			shortcut: IS_MAC ? "⌘V" : "Ctrl+V",
			run: () => {
				editor.focus();
				const clip = navigator.clipboard?.readText?.();
				if (clip && typeof clip.then === "function") {
					void clip
						.then((clipText) => {
							if (!clipText || model.isDisposed()) return;
							const targetSel = editor.getSelection();
							if (!targetSel) return;
							editor.pushUndoStop();
							editor.executeEdits("pika-paste", [{ range: targetSel, text: clipText, forceMoveMarkers: true }]);
							editor.pushUndoStop();
						})
						.catch(() => {
							editor.trigger("pika", "editor.action.clipboardPasteAction", null);
						});
				} else {
					editor.trigger("pika", "editor.action.clipboardPasteAction", null);
				}
			},
		});
		if (wordUnderCursor) {
			editSection.push({
				id: "change-all-occurrences",
				label: "Change All Occurrences",
				icon: "pencil",
				shortcut: IS_MAC ? "⌘F2" : "Ctrl+F2",
				run: () => {
					editor.focus();
					editor.trigger("pika", "editor.action.changeAll", null);
				},
			});
		}
	}
	pushSection(editSection);

	// 4. Reference Copy & Command Palette
	const lineHint =
		sel && sel.endLine > sel.startLine
			? `:${sel.startLine}-${sel.endLine}`
			: `:${sel ? sel.startLine : realLine}`;
	pushSection([
		{
			id: "copy-path-line",
			label: "Copy Path with Line",
			icon: "link",
			hint: lineHint,
			run: () => void copyText(`${path}${lineHint}`),
		},
		{
			id: "copy-path",
			label: "Copy Path",
			icon: "file",
			run: () => void copyText(path),
		},
		{
			id: "command-palette",
			label: "Command Palette…",
			icon: "command",
			shortcut: "F1",
			run: () => {
				editor.focus();
				editor.trigger("pika", "editor.action.quickCommand", null);
			},
		},
	]);

	return items;
}

function attachEditorContextMenu(
	editor: monaco.editor.IStandaloneCodeEditor,
	openMenu: ReturnType<typeof useMenu>["open"],
	getArgs: () => Omit<EditorContextMenuArgs, "editor"> | null,
): monaco.IDisposable {
	if (typeof editor.onContextMenu !== "function") return { dispose() {} };
	return editor.onContextMenu((event) => {
		event.event.preventDefault();
		event.event.stopPropagation();
		const args = getArgs();
		if (!args || args.model.isDisposed()) return;
		const targetPos = event.target?.position;
		if (targetPos) {
			const curSel = editor.getSelection();
			if (!curSel || curSel.isEmpty() || !curSel.containsPosition(targetPos)) {
				editor.setPosition(targetPos);
			}
		}
		const items = buildEditorContextMenuItems({ editor, ...args });
		openMenu({
			...menuAtPointer(event.event.browserEvent),
			items,
			label: "Editor",
			attrs: { "data-editor-context-menu": args.path },
		});
	});
}

function FloatingSelectionChatBar({
	pill,
	onAddToChat,
	onAddToNewChat,
}: {
	pill: FloatingSelectionPillState | null;
	onAddToChat?: (selection: CodeContextSelection) => void;
	onAddToNewChat?: (selection: CodeContextSelection) => void;
}) {
	if (!pill || !onAddToChat) return null;
	return (
		<div
			role="toolbar"
			aria-label="Selection actions"
			data-editor-selection-bar=""
			style={{ top: `${Math.round(pill.top)}px`, left: `${Math.round(pill.left)}px` }}
			onMouseDown={(e) => e.preventDefault()}
			className="surface-popover pointer-events-auto absolute z-20 flex h-7 items-center gap-0.5 rounded-sm px-1 text-meta select-none"
		>
			<button
				type="button"
				onClick={() => onAddToChat(pill.selection)}
				data-editor-add-to-chat=""
				className="inline-flex h-6 items-center gap-1.5 rounded-xs px-1.5 font-medium text-ink transition-colors hover:bg-hover outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph"
			>
				<MessageSquarePlus {...uiIcon(14)} className="shrink-0 text-accent" />
				<span>Add to Chat</span>
				<span className="font-mono text-meta text-subtle">{IS_MAC ? "⌘L" : "Ctrl+L"}</span>
			</button>
			{onAddToNewChat && (
				<>
					<span className="h-3.5 w-px bg-line" aria-hidden="true" />
					<button
						type="button"
						onClick={() => onAddToNewChat(pill.selection)}
						data-editor-add-to-new-chat=""
						className="inline-flex h-6 items-center gap-1 rounded-xs px-1.5 text-muted transition-colors hover:bg-hover hover:text-ink outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph"
					>
						<Plus {...uiIcon(14)} className="shrink-0" />
						<span>New Chat</span>
					</button>
				</>
			)}
		</div>
	);
}

export interface CodeEditorProps {
	/** The node, which scopes Monaco's models. */
	scope: string;
	tab: EditorTab;
	/** Every open tab's key; models of the others are dropped. */
	open: readonly string[];
	theme: Theme;
	/** Optional tab-group ID for split-aware Go-to-Definition and `F8` navigation. */
	sourceGroupId?: string;
	/** `undo`: the text is one from before, or after, an edit that was taken back or made again. */
	onChange: (key: string, text: string, undo?: UndoStep) => void;
	onSave: (key: string) => void;
	/** An input method starts and ends a composition. */
	onComposing?: (key: string, on: boolean) => void;
	/** Clears a consumed reveal request so switching tabs back does not re-jump. */
	onClearReveal?: (key: string) => void;
	/** Emits non-empty selections from Monaco (or `null` when cleared) for Composer Context Chips. */
	onSelectionChange?: (selection: CodeEditorSelection | null) => void;
	/** Cursor-style explicit Add to Chat (selection or active file). */
	onAddToChat?: (selection: CodeContextSelection) => void;
	/** Cursor-style Add to New Chat (starts a fresh companion draft with context attached). */
	onAddToNewChat?: (selection: CodeContextSelection) => void;
	/** Opens Workspace Search pre-filled with the word/selection under cursor. */
	onFindInFiles?: (query: string) => void;
	/** Diffs one column above the other. */
	diffInline?: boolean;
	/** The diff on screen's controls whenever Monaco computes it; null when it goes. */
	onDiff?: (control: DiffControl | null) => void;
}

export default function CodeEditor(props: CodeEditorProps) {
	const { scope, tab, open, theme } = props;

	useEffect(() => {
		monaco.editor.setTheme(themeName(theme));
	}, [theme]);

	const view =
		tab.kind === "diff" ? (
			<DiffView
				key="diff"
				scope={scope}
				tab={tab}
				theme={theme}
				inline={props.diffInline === true}
				onDiff={props.onDiff}
				onSelectionChange={props.onSelectionChange}
				onAddToChat={props.onAddToChat}
				onAddToNewChat={props.onAddToNewChat}
				onFindInFiles={props.onFindInFiles}
			/>
		) : tab.kind === "lsp-target" ? (
			<LspTargetEditorView
				key={`lsp-target:${scope}\0${tab.key}`}
				scope={scope}
				tab={tab}
				theme={theme}
				onClearReveal={props.onClearReveal}
				onSelectionChange={props.onSelectionChange}
				onAddToChat={props.onAddToChat}
				onAddToNewChat={props.onAddToNewChat}
				onFindInFiles={props.onFindInFiles}
			/>
		) : tab.body.kind !== "text" ? null : tab.compare && tab.disk && tab.disk.kind !== "deleted" && tab.disk.text !== undefined ? (
			<CompareView key={`compare:${scope}\0${tab.key}`} {...props} tab={tab} disk={tab.disk.text} />
		) : (
			<CodeView {...props} tab={tab} />
		);

	// ScopeLease renders after the editor view so its prune/unmount cleanups always run after the view detaches its model.
	return (
		<>
			{view}
			<ScopeLease scope={scope} open={open} />
		</>
	);
}

function ScopeLease({ scope, open }: { scope: string; open: readonly string[] }) {
	const ownerRef = useRef<symbol | null>(null);
	if (ownerRef.current === null) ownerRef.current = Symbol("CodeEditor");
	const openKey = JSON.stringify(open);
	const openRef = useRef(open);
	openRef.current = open;

	useEffect(() => {
		const owner = ownerRef.current!;
		modelRegistry.retainScope(scope, owner);
		return () => modelRegistry.releaseScope(scope, owner);
	}, [scope]);

	// After the views' effects, which have moved to the tab now shown. Several editors show at once (one per group),
	// so one going away drops nothing while another remains in the scope; when the last leaves the scope, releaseScope prunes.
	useEffect(() => {
		modelRegistry.pruneModels(scope, new Set(openRef.current));
	}, [scope, openKey]);

	return null;
}

function useHandlers(props: CodeEditorProps) {
	const handlers = useRef(props);
	handlers.current = props;
	return handlers;
}

/**
 * One editor for every file tab: switching tabs swaps its model and keeps each tab's view state. It never takes focus
 * itself: a file opened from the terminal leaves focus there, and the workspace focuses an editor when asked to.
 */
function CodeView(props: CodeEditorProps & { tab: FileTab }) {
	const { scope, tab, theme } = props;
	const host = useRef<HTMLDivElement>(null);
	const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
	const current = useRef<ModelEntry | undefined>(undefined);
	const handlers = useHandlers(props);
	const initialTheme = useRef(theme);
	const [selectionPill, setSelectionPill] = useState<FloatingSelectionPillState | null>(null);
	const contextMenu = useMenu();
	const openContextMenuRef = useRef(contextMenu.open);
	openContextMenuRef.current = contextMenu.open;
	const text = tab.body.kind === "text" ? tab.body.text : "";

	useEffect(() => {
		const editor = monaco.editor.create(host.current!, { ...OPTIONS, model: null, theme: themeName(initialTheme.current) });
		editorRef.current = editor;
		editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
			const active = current.current;
			if (active && active.scope === handlers.current.scope) handlers.current.onSave(active.key);
		});
		const chatActions = attachEditorChatActions(editor, () => ({
			model: current.current?.model,
			path: handlers.current.tab.path,
			onAddToChat: handlers.current.onAddToChat,
			onAddToNewChat: handlers.current.onAddToNewChat,
		}));
		const contextMenuSub = attachEditorContextMenu(
			editor,
			(req) => openContextMenuRef.current(req),
			() => {
				const active = current.current;
				if (!active || active.scope !== handlers.current.scope) return null;
				return {
					model: active.model,
					scope: active.scope,
					path: handlers.current.tab.path,
					onAddToChat: handlers.current.onAddToChat,
					onAddToNewChat: handlers.current.onAddToNewChat,
					onFindInFiles: handlers.current.onFindInFiles,
				};
			},
		);
		const changes = editor.onDidChangeModelContent((event) => {
			const active = current.current;
			if (!active || active.reloading || active.scope !== handlers.current.scope) return;
			const next = active.model.getValue();
			if (next === active.text) return;
			active.text = next;
			handlers.current.onChange(active.key, active.text, undoStepOf(event));
		});
		const publishStatus = (active: ModelEntry | undefined) => {
			if (!active || active.scope !== handlers.current.scope) return;
			const currentTab = handlers.current.tab;
			const hasBom = currentTab.kind === "file" && currentTab.body.kind === "text" ? currentTab.body.hasLeadingBom : false;
			setActiveEditorStatus(
				readEditorStatus(editor, active.model, {
					nodeId: active.scope,
					tabKey: active.key,
					path: currentTab.path,
					hasLeadingBom: hasBom,
				}),
			);
		};
		const refreshSelectionPill = () => {
			const active = current.current;
			if (!active || active.scope !== handlers.current.scope || !handlers.current.onAddToChat) {
				setSelectionPill(null);
				return;
			}
			setSelectionPill(computeSelectionPill(editor, active.model, host.current, handlers.current.tab.path));
		};
		const selection =
			typeof editor.onDidChangeCursorSelection === "function"
				? editor.onDidChangeCursorSelection(() => {
						const active = current.current;
						if (!active || active.scope !== handlers.current.scope) return;
						publishStatus(active);
						handlers.current.onSelectionChange?.(readEditorSelection(editor, active.model, handlers.current.tab.path));
						refreshSelectionPill();
					})
				: undefined;
		const scrollSub =
			typeof editor.onDidScrollChange === "function" ? editor.onDidScrollChange(refreshSelectionPill) : undefined;
		const modelSwapSub =
			typeof editor.onDidChangeModel === "function" ? editor.onDidChangeModel(() => setSelectionPill(null)) : undefined;
		const focusSub =
			typeof editor.onDidFocusEditorText === "function"
				? editor.onDidFocusEditorText(() => publishStatus(current.current))
				: undefined;
		const optionsSub =
			typeof editor.onDidChangeModelOptions === "function"
				? editor.onDidChangeModelOptions(() => publishStatus(current.current))
				: undefined;
		let composing: string | undefined;
		const composed = () => {
			const key = composing;
			composing = undefined;
			if (key) handlers.current.onComposing?.(key, false);
		};
		const compositionSubs = [
			editor.onDidCompositionStart?.(() => {
				composing = current.current?.key;
				if (composing) handlers.current.onComposing?.(composing, true);
			}),
			// The last letters can arrive after the event.
			editor.onDidCompositionEnd?.(() => setTimeout(composed)),
		];
		return () => {
			for (const subscription of compositionSubs) subscription?.dispose();
			composed();
			const active = current.current;
			if (active) {
				active.view = editor.saveViewState();
				clearActiveEditorStatus(active.key);
			}
			setSelectionPill(null);
			optionsSub?.dispose();
			focusSub?.dispose();
			modelSwapSub?.dispose();
			scrollSub?.dispose();
			selection?.dispose();
			contextMenuSub.dispose();
			chatActions.dispose();
			changes.dispose();
			editor.setModel(null);
			if (active) {
				modelRegistry.detach(active);
				if (active.attached === 0) {
					sharedLspBridge?.setFileVisibility(active.scope, active.path, false);
				}
			}
			current.current = undefined;
			editor.dispose();
			editorRef.current = null;
		};
	}, [handlers]);

	useEffect(() => {
		const editor = editorRef.current;
		if (!editor) return;
		const bridge = ensureWorkspaceLspBridge();
		return bridge.attachEditor(editor, scope, {
			...(props.sourceGroupId ? { sourceGroupId: props.sourceGroupId } : {}),
		});
	}, [scope, props.sourceGroupId]);

	useEffect(() => {
		const editor = editorRef.current!;
		const entry = modelRegistry.modelFor(scope, tab, text);
		const bridge = ensureWorkspaceLspBridge();
		if (editor.getModel() !== entry.model) {
			const previous = current.current;
			if (previous) {
				previous.view = editor.saveViewState();
			}
			current.current = entry;
			modelRegistry.attach(entry);
			editor.setModel(entry.model);
			if (previous) {
				modelRegistry.detach(previous);
				if (previous.attached === 0) {
					bridge.setFileVisibility(previous.scope, previous.path, false);
				}
			}
			if (entry.view) editor.restoreViewState(entry.view);
		}
		const diskHash = tab.body.kind === "text" ? tab.body.stat.hash : undefined;
		const hasBom = tab.body.kind === "text" ? tab.body.hasLeadingBom : false;
		setActiveEditorStatus(
			readEditorStatus(editor, entry.model, {
				nodeId: scope,
				tabKey: entry.key,
				path: tab.path,
				hasLeadingBom: hasBom,
			}),
		);
		void bridge.syncFileModel(scope, tab.path, entry.model, {
			modelIncarnation: entry.modelIncarnation,
			visible: true,
			localRevision: tab.localRevision,
			...(diskHash ? { expectedDiskHash: diskHash } : {}),
			isDirty: isDirty(tab),
		});
	}, [scope, tab, text]);

	const reveal = tab.reveal;
	useEffect(() => {
		const editor = editorRef.current;
		if (!editor || !reveal) return;
		const position = { lineNumber: reveal.line, column: reveal.column };
		editor.setPosition(position);
		editor.revealPositionInCenter(position);
		handlers.current.onClearReveal?.(handlers.current.tab.key);
	}, [handlers, reveal]);

	return (
		<div className="relative flex min-h-0 flex-1 flex-col">
			<div ref={host} className="min-h-0 flex-1" data-code-editor={tab.path} />
			<FloatingSelectionChatBar
				pill={selectionPill}
				{...(props.onAddToChat ? { onAddToChat: props.onAddToChat } : {})}
				{...(props.onAddToNewChat ? { onAddToNewChat: props.onAddToNewChat } : {})}
			/>
			{contextMenu.menu}
		</div>
	);
}

/** The node's content on the left, read-only (excluded from LSP), against the shared editable buffer on the right. */
function CompareView(props: CodeEditorProps & { tab: FileTab; disk: string }) {
	const { scope, tab, disk, theme } = props;
	const host = useRef<HTMLDivElement>(null);
	const handlers = useHandlers(props);
	const initialTheme = useRef(theme);
	const text = tab.body.kind === "text" ? tab.body.text : "";
	const [inline, setInline] = useState(false);
	const latest = useRef({ tab, text });
	latest.current = { tab, text };

	useEffect(() => {
		const buffer = modelRegistry.modelFor(scope, latest.current.tab, latest.current.text);
		modelRegistry.attach(buffer);
		// Temporary `original` model uses default `inmemory://` URI (never `pika-node://`), excluding it from LSP bindings,
		// while sharing `createNormalizedModel` so literal leading `\uFEFF` and EOL normalization match the editable buffer.
		const { model: original } = createNormalizedModel(disk, buffer.model.getLanguageId());
		const diff = monaco.editor.createDiffEditor(host.current!, {
			...OPTIONS,
			originalEditable: false,
			theme: themeName(initialTheme.current),
		});
		diff.setModel({ original, modified: buffer.model });
		// Monaco shows one column where there is little room, and tells of it only in the class of its element.
		const root = host.current!.querySelector(".monaco-diff-editor");
		const look = () => setInline(root !== null && !root.classList.contains("side-by-side"));
		const layout = new MutationObserver(look);
		if (root) layout.observe(root, { attributeFilter: ["class"] });
		look();
		const modified = diff.getModifiedEditor();
		modified.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => handlers.current.onSave(buffer.key));
		const publishStatus = () => {
			const cur = latest.current.tab;
			const hasLeadingBom = cur.body.kind === "text" && cur.body.hasLeadingBom === true;
			const status = readEditorStatus(modified, buffer.model, {
				nodeId: scope,
				tabKey: cur.key,
				path: cur.path,
				hasLeadingBom,
			});
			if (status) setActiveEditorStatus(status);
		};
		const statusCursor =
			typeof modified.onDidChangeCursorSelection === "function" ? modified.onDidChangeCursorSelection(publishStatus) : undefined;
		const statusFocus = typeof modified.onDidFocusEditorText === "function" ? modified.onDidFocusEditorText(publishStatus) : undefined;
		const statusModelOpts =
			typeof buffer.model.onDidChangeOptions === "function" ? buffer.model.onDidChangeOptions(publishStatus) : undefined;
		const changes = buffer.model.onDidChangeContent((event) => {
			if (buffer.reloading) return;
			const next = buffer.model.getValue();
			if (next === buffer.text) return;
			buffer.text = next;
			handlers.current.onChange(buffer.key, buffer.text, undoStepOf(event));
		});
		publishStatus();
		modified.focus();
		return () => {
			statusCursor?.dispose();
			statusFocus?.dispose();
			statusModelOpts?.dispose();
			clearActiveEditorStatus(buffer.key);
			layout.disconnect();
			changes.dispose();
			diff.setModel(null);
			diff.dispose();
			clearMarkersAndDispose(original);
			modelRegistry.detach(buffer);
		};
		// The disk's text is fixed for one comparison: a newer one remounts this view (its key).
	}, [handlers, scope, tab.key, disk]);

	useEffect(() => {
		modelRegistry.modelFor(scope, tab, text);
	}, [scope, tab, text]);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<p className="shrink-0 border-b border-line px-4 py-1 text-meta text-muted" data-compare-words={inline ? "inline" : "split"}>
				{inline ? "Red is in the file, green is in yours. You can go on editing yours." : "Left: the file. Right: yours, still editable."}
			</p>
			<div ref={host} className="min-h-0 flex-1" data-compare-editor={tab.path} />
		</div>
	);
}

/**
 * A read-only diff of two versions of a file, from git (uses temporary `inmemory://` models excluded from LSP);
 * it follows the tab's text as the store refreshes it. Side by side stays side by side however narrow the panel.
 */
function DiffView({
	scope,
	tab,
	theme,
	inline,
	onDiff,
	onSelectionChange,
	onAddToChat,
	onAddToNewChat,
	onFindInFiles,
}: {
	scope: string;
	tab: DiffTab;
	theme: Theme;
	inline: boolean;
	onDiff?: (control: DiffControl | null) => void;
	onSelectionChange?: (selection: CodeEditorSelection | null) => void;
	onAddToChat?: (selection: CodeContextSelection) => void;
	onAddToNewChat?: (selection: CodeContextSelection) => void;
	onFindInFiles?: (query: string) => void;
}) {
	const host = useRef<HTMLDivElement>(null);
	const diffRef = useRef<{
		diff: monaco.editor.IStandaloneDiffEditor;
		original: monaco.editor.ITextModel;
		modified: monaco.editor.ITextModel;
	} | null>(null);
	const initialTheme = useRef(theme);
	const initialInline = useRef(inline);
	const [selectionPill, setSelectionPill] = useState<FloatingSelectionPillState | null>(null);
	const contextMenu = useMenu();
	const openContextMenuRef = useRef(contextMenu.open);
	openContextMenuRef.current = contextMenu.open;
	const report = useRef(onDiff);
	report.current = onDiff;
	const reportSelection = useRef(onSelectionChange);
	reportSelection.current = onSelectionChange;
	const addToChatRef = useRef(onAddToChat);
	addToChatRef.current = onAddToChat;
	const addToNewChatRef = useRef(onAddToNewChat);
	addToNewChatRef.current = onAddToNewChat;
	const findInFilesRef = useRef(onFindInFiles);
	findInFilesRef.current = onFindInFiles;

	useEffect(() => {
		const id = language(tab.path);
		const original = monaco.editor.createModel("", id);
		const modified = monaco.editor.createModel("", id);
		const diff = monaco.editor.createDiffEditor(host.current!, {
			...OPTIONS,
			readOnly: true,
			originalEditable: false,
			renderSideBySide: !initialInline.current,
			useInlineViewWhenSpaceIsLimited: false,
			theme: themeName(initialTheme.current),
		});
		diff.setModel({ original, modified });
		diffRef.current = { diff, original, modified };
		const modifiedEditor = diff.getModifiedEditor();
		const go = (direction: "next" | "previous") => {
			diff.goToDiff(direction);
			modifiedEditor.focus();
		};
		let shown = false;
		const updates = diff.onDidUpdateDiff(() => {
			const changes = diff.getLineChanges()?.length ?? 0;
			// The first change of a file opened, not of each refresh: a refresh keeps the place the reader is at.
			if (!shown && changes > 0 && (original.getValueLength() > 0 || modified.getValueLength() > 0)) {
				shown = true;
				diff.goToDiff("next");
			}
			report.current?.({ go, changes });
		});
		const publishStatus = () => {
			const status = readEditorStatus(modifiedEditor, modified, {
				nodeId: scope,
				tabKey: tab.key,
				path: tab.path,
				readOnly: true,
			});
			if (status) setActiveEditorStatus(status);
		};
		const chatActions = attachEditorChatActions(modifiedEditor, () => ({
			model: modified,
			path: tab.path,
			onAddToChat: addToChatRef.current,
			onAddToNewChat: addToNewChatRef.current,
		}));
		const contextMenuSub = attachEditorContextMenu(
			modifiedEditor,
			(req) => openContextMenuRef.current(req),
			() => ({
				model: modified,
				scope,
				path: tab.path,
				readOnly: true,
				onAddToChat: addToChatRef.current,
				onAddToNewChat: addToNewChatRef.current,
				onFindInFiles: findInFilesRef.current,
			}),
		);
		const refreshSelectionPill = () => {
			if (!addToChatRef.current) {
				setSelectionPill(null);
				return;
			}
			const modDom = typeof modifiedEditor.getDomNode === "function" ? modifiedEditor.getDomNode() : null;
			const pill = computeSelectionPill(modifiedEditor, modified, modDom ?? host.current, tab.path);
			if (!pill) {
				setSelectionPill(null);
				return;
			}
			const hostRect = host.current?.getBoundingClientRect();
			const modRect = modDom?.getBoundingClientRect();
			const dx = hostRect && modRect ? modRect.left - hostRect.left : 0;
			const dy = hostRect && modRect ? modRect.top - hostRect.top : 0;
			setSelectionPill({ ...pill, top: pill.top + dy, left: pill.left + dx });
		};
		const selection =
			typeof modifiedEditor.onDidChangeCursorSelection === "function"
				? modifiedEditor.onDidChangeCursorSelection(() => {
						reportSelection.current?.(readEditorSelection(modifiedEditor, modified, tab.path));
						publishStatus();
						refreshSelectionPill();
					})
				: undefined;
		const scrollSub =
			typeof modifiedEditor.onDidScrollChange === "function" ? modifiedEditor.onDidScrollChange(refreshSelectionPill) : undefined;
		const statusFocus =
			typeof modifiedEditor.onDidFocusEditorText === "function" ? modifiedEditor.onDidFocusEditorText(publishStatus) : undefined;
		const statusModelOpts = typeof modified.onDidChangeOptions === "function" ? modified.onDidChangeOptions(publishStatus) : undefined;
		publishStatus();
		return () => {
			setSelectionPill(null);
			scrollSub?.dispose();
			selection?.dispose();
			contextMenuSub.dispose();
			chatActions.dispose();
			statusFocus?.dispose();
			statusModelOpts?.dispose();
			clearActiveEditorStatus(tab.key);
			updates.dispose();
			report.current?.(null);
			diff.setModel(null);
			diff.dispose();
			original.dispose();
			modified.dispose();
			diffRef.current = null;
		};
	}, [scope, tab.key, tab.path]);

	useEffect(() => {
		diffRef.current?.diff.updateOptions({ renderSideBySide: !inline });
	}, [inline]);

	useEffect(() => {
		const view = diffRef.current;
		if (!view) return;
		if (view.original.getValue() !== tab.original) view.original.setValue(tab.original);
		if (view.modified.getValue() !== tab.modified) view.modified.setValue(tab.modified);
	}, [tab.original, tab.modified, tab.path]);

	return (
		<div className="relative flex min-h-0 flex-1 flex-col">
			<div ref={host} className="min-h-0 flex-1" data-diff-editor={tab.path} />
			<FloatingSelectionChatBar
				pill={selectionPill}
				{...(onAddToChat ? { onAddToChat } : {})}
				{...(onAddToNewChat ? { onAddToNewChat } : {})}
			/>
			{contextMenu.menu}
		</div>
	);
}

/**
 * Read-only Monaco editor for `LspTargetTab` (`kind: "lsp-target"`, `RFC-011` §4.3.2 #2).
 * Uses a temporary `inmemory://` model (never `pika-node://`) and translates gutter line numbers via
 * `lineNumbers: (n) => String(startLine + n - 1)`.
 */
function LspTargetEditorView({
	scope,
	tab,
	theme,
	onClearReveal,
	onSelectionChange,
	onAddToChat,
	onAddToNewChat,
	onFindInFiles,
}: {
	scope: string;
	tab: LspTargetTab;
	theme: Theme;
	onClearReveal?: (key: string) => void;
	onSelectionChange?: (selection: CodeEditorSelection | null) => void;
	onAddToChat?: (selection: CodeContextSelection) => void;
	onAddToNewChat?: (selection: CodeContextSelection) => void;
	onFindInFiles?: (query: string) => void;
}) {
	const host = useRef<HTMLDivElement>(null);
	const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
	const modelRef = useRef<monaco.editor.ITextModel | null>(null);
	const initialTheme = useRef(theme);
	const [selectionPill, setSelectionPill] = useState<FloatingSelectionPillState | null>(null);
	const contextMenu = useMenu();
	const openContextMenuRef = useRef(contextMenu.open);
	openContextMenuRef.current = contextMenu.open;
	const startLineRef = useRef(tab.startLine);
	startLineRef.current = tab.startLine;
	const clearRevealRef = useRef(onClearReveal);
	clearRevealRef.current = onClearReveal;
	const reportSelection = useRef(onSelectionChange);
	reportSelection.current = onSelectionChange;
	const addToChatRef = useRef(onAddToChat);
	addToChatRef.current = onAddToChat;
	const addToNewChatRef = useRef(onAddToNewChat);
	addToNewChatRef.current = onAddToNewChat;
	const findInFilesRef = useRef(onFindInFiles);
	findInFilesRef.current = onFindInFiles;

	useEffect(() => {
		const model = monaco.editor.createModel("", language(tab.path));
		modelRef.current = model;
		const editor = monaco.editor.create(host.current!, {
			...OPTIONS,
			model,
			readOnly: true,
			theme: themeName(initialTheme.current),
			lineNumbers: (n) => String(startLineRef.current + n - 1),
		});
		editorRef.current = editor;
		const chatActions = attachEditorChatActions(editor, () => ({
			model,
			path: tab.path,
			lineOffset: startLineRef.current - 1,
			onAddToChat: addToChatRef.current,
			onAddToNewChat: addToNewChatRef.current,
		}));
		const contextMenuSub = attachEditorContextMenu(
			editor,
			(req) => openContextMenuRef.current(req),
			() => ({
				model,
				scope,
				path: tab.path,
				lineOffset: startLineRef.current - 1,
				readOnly: true,
				onAddToChat: addToChatRef.current,
				onAddToNewChat: addToNewChatRef.current,
				onFindInFiles: findInFilesRef.current,
			}),
		);
		const publishStatus = () => {
			setActiveEditorStatus(
				readEditorStatus(editor, model, {
					nodeId: scope,
					tabKey: tab.key,
					path: tab.path,
					lineOffset: startLineRef.current - 1,
					readOnly: true,
				}),
			);
		};
		const refreshSelectionPill = () => {
			if (!addToChatRef.current) {
				setSelectionPill(null);
				return;
			}
			setSelectionPill(computeSelectionPill(editor, model, host.current, tab.path, startLineRef.current - 1));
		};
		publishStatus();
		const selection =
			typeof editor.onDidChangeCursorSelection === "function"
				? editor.onDidChangeCursorSelection(() => {
						publishStatus();
						refreshSelectionPill();
						const raw = readEditorSelection(editor, model, tab.path);
						if (!raw) {
							reportSelection.current?.(null);
							return;
						}
						const offset = startLineRef.current - 1;
						reportSelection.current?.({
							...raw,
							startLine: raw.startLine + offset,
							endLine: raw.endLine + offset,
						});
					})
				: undefined;
		const scrollSub =
			typeof editor.onDidScrollChange === "function" ? editor.onDidScrollChange(refreshSelectionPill) : undefined;
		const focusSub =
			typeof editor.onDidFocusEditorText === "function" ? editor.onDidFocusEditorText(() => publishStatus()) : undefined;
		return () => {
			setSelectionPill(null);
			clearActiveEditorStatus(tab.key);
			focusSub?.dispose();
			scrollSub?.dispose();
			selection?.dispose();
			contextMenuSub.dispose();
			chatActions.dispose();
			editor.setModel(null);
			editor.dispose();
			model.dispose();
			editorRef.current = null;
			modelRef.current = null;
		};
	}, [scope, tab.key, tab.path]);

	useEffect(() => {
		const model = modelRef.current;
		const editor = editorRef.current;
		if (!model || !editor) return;
		if (model.getValue() !== tab.text) {
			model.setValue(tab.text);
		}
		editor.updateOptions({
			lineNumbers: (n) => String(tab.startLine + n - 1),
		});
	}, [tab.text, tab.startLine]);

	const reveal = tab.reveal;
	useEffect(() => {
		const editor = editorRef.current;
		if (!editor || !reveal) return;
		const position = { lineNumber: reveal.line, column: reveal.column };
		editor.setPosition(position);
		editor.revealPositionInCenter(position);
		clearRevealRef.current?.(tab.key);
	}, [reveal, tab.key]);

	return (
		<div className="relative flex min-h-0 flex-1 flex-col">
			<div ref={host} className="min-h-0 flex-1" data-lsp-target-editor={tab.path} />
			<FloatingSelectionChatBar
				pill={selectionPill}
				{...(onAddToChat ? { onAddToChat } : {})}
				{...(onAddToNewChat ? { onAddToNewChat } : {})}
			/>
			{contextMenu.menu}
		</div>
	);
}
