/**
 * Thin Monaco 0.57.0 LSP Bridge (`LspBridge`, RFC-011 §4.3.1–§4.3.2):
 * - Normative LSP <-> Monaco 0.57.0 enum & coordinate adapters (`LocationLink`, `Location`, `SignatureHelp`, `CompletionItemKind`).
 * - Dynamic `triggerCharacters` provider dispose & re-register on `"ready"` `lsp.state` / `lsp.open`.
 * - Disjoint-URI `?hoverId=` `ITextModelService` (`pika-node://` bare vs `pika-preview://` vs `pika-readonly://`)
 *   with split-editor capture-phase gesture tracking & shared `targetKey` ref-counted preview models.
 * - Universal `!binding.inSync` client guard + binding-fenced Pika-command Code Action execution (`pika.lsp.applyCodeAction`).
 * - Unified Pika read-only References/Peek drawer overrides + overridden node-scoped `F8` / `Shift+F8`.
 * - Document sync (`commitState = "unknown"`, typing-during-`fs.write` `onDidSave` snapshot separation,
 *   versioned diagnostics ABA, `diagnostics_evicted` 1-click re-check, and `Fix with Agent` chip pinning).
 */
import type { ITextModelReference } from "monaco-editor/editor/standalone/browser/standaloneServices";
import { buildNodeFileUri, modelRegistry, normalizeTextForModel, parseNodeFileUri } from "../CodeEditor";
import {
	isLspCallerAbortError,
	isLspTransportTimeoutError,
	type LspDiagnosticsEvent,
	type LspDocStateEvent,
	type LspStateEvent,
	type NodeLspClient,
} from "../client/lsp";
import {
	LSP_LIMITS,
	type LspCatalogEntry,
	type LspContentChange,
	type LspDiagnostic,
	type LspLocation,
	type LspPosition,
	type LspRange,
	type LspTextEdit,
	utf8Length,
} from "../contract";
import type { DidSaveEvent, EditorStore } from "../editor";
import { decodeText, type NodeFiles, normalizePosixPath } from "../files";
import { languageFor, resolveLspLanguageId } from "../language";
import type {
	LspBridgeController,
	LspBridgeHostHooks,
	LspDrawerKind,
	LspDrawerState,
	LspTabStatusSummary,
} from "../lsp-bridge-handle";
import type { SurfaceContextChip } from "../workspace/surfaceContext";
import { monaco, setTextModelReferenceHandler } from "./setup";

export type { LspBridgeController, LspBridgeHostHooks, LspDrawerKind, LspDrawerState, LspTabStatusSummary };

// ---------------------------------------------------------------------------------------------------------------
// Normative LSP <-> Monaco 0.57.0 Enum & Coordinate Adapters (RFC-011 §4.1.1 #6 & §4.3.1 #3)

const LSP_SEVERITY_TO_MONACO: Record<number, monaco.MarkerSeverity> = {
	1: 8 as monaco.MarkerSeverity, // Error
	2: 4 as monaco.MarkerSeverity, // Warning
	3: 2 as monaco.MarkerSeverity, // Information
	4: 1 as monaco.MarkerSeverity, // Hint
};

const LSP_COMPLETION_KIND_TO_MONACO: Record<number, monaco.languages.CompletionItemKind> = {
	1: 18, // Text
	2: 0, // Method
	3: 1, // Function
	4: 2, // Constructor
	5: 3, // Field
	6: 4, // Variable
	7: 5, // Class
	8: 7, // Interface
	9: 8, // Module
	10: 9, // Property
	11: 12, // Unit
	12: 13, // Value
	13: 15, // Enum
	14: 17, // Keyword
	15: 28, // Snippet (Monaco 0.57.0)
	16: 19, // Color
	17: 20, // File
	18: 21, // Reference
	19: 23, // Folder
	20: 16, // EnumMember
	21: 14, // Constant
	22: 6, // Struct
	23: 10, // Event
	24: 11, // Operator
	25: 24, // TypeParameter
};

export function lspSeverityToMonaco(severity: number): monaco.MarkerSeverity {
	return LSP_SEVERITY_TO_MONACO[severity] ?? (2 as monaco.MarkerSeverity);
}

export function monacoSeverityToLsp(severity: monaco.MarkerSeverity): number {
	if (severity === 8) return 1;
	if (severity === 4) return 2;
	if (severity === 2) return 3;
	return 4;
}

export function monacoCompletionTriggerToLsp(triggerKind: number): 1 | 2 | 3 {
	if (triggerKind === 1) return 2;
	if (triggerKind === 2) return 3;
	return 1;
}

export function monacoSignatureTriggerToLsp(triggerKind: number): 1 | 2 | 3 {
	if (triggerKind === 2) return 2;
	if (triggerKind === 3) return 3;
	return 1;
}

export function lspCompletionItemKindToMonaco(kind: number | undefined): monaco.languages.CompletionItemKind {
	if (kind !== undefined && kind in LSP_COMPLETION_KIND_TO_MONACO) {
		return LSP_COMPLETION_KIND_TO_MONACO[kind]!;
	}
	return 18 as monaco.languages.CompletionItemKind; // Text
}

export function lspPosToMonaco(pos: LspPosition): monaco.IPosition {
	return { lineNumber: Math.max(1, pos.line + 1), column: Math.max(1, pos.character + 1) };
}

export function monacoPosToLsp(pos: monaco.IPosition): LspPosition {
	return { line: Math.max(0, pos.lineNumber - 1), character: Math.max(0, pos.column - 1) };
}

export function lspRangeToMonaco(range: LspRange): monaco.Range {
	return new monaco.Range(
		Math.max(1, range.start.line + 1),
		Math.max(1, range.start.character + 1),
		Math.max(1, range.end.line + 1),
		Math.max(1, range.end.character + 1),
	);
}

export function monacoRangeToLsp(range: monaco.IRange): LspRange {
	return {
		start: { line: Math.max(0, range.startLineNumber - 1), character: Math.max(0, range.startColumn - 1) },
		end: { line: Math.max(0, range.endLineNumber - 1), character: Math.max(0, range.endColumn - 1) },
	};
}

/**
 * Translates & clips a 0-based wire `LspRange` into a 1-based `[1, windowLines]` local read-only preview window
 * anchored at 1-based `startLine`. Resets `startColumn = 1` whenever `wireRange.start.line + 1 < startLine`
 * so `range` ALWAYS contains `targetSelectionRange` (RFC-011 §4.3.1 #3)!
 */
export function clipReadOnlyPreviewRange(wireRange: LspRange, startLine: number, windowLines = 16): monaco.Range {
	const wireStartLine1 = wireRange.start.line + 1;
	const wireEndLine1 = wireRange.end.line + 1;
	const maxLine1 = startLine + windowLines - 1;

	const localStartLine = Math.max(1, Math.min(windowLines, wireStartLine1 - startLine + 1));
	const localStartCol = wireStartLine1 < startLine ? 1 : Math.max(1, wireRange.start.character + 1);
	const localEndLine =
		wireEndLine1 > maxLine1
			? windowLines
			: Math.max(localStartLine, Math.min(windowLines, wireEndLine1 - startLine + 1));
	const localEndCol =
		wireEndLine1 > maxLine1
			? Number.MAX_SAFE_INTEGER
			: wireEndLine1 < startLine
				? 1
				: Math.max(1, wireRange.end.character + 1);

	return new monaco.Range(localStartLine, localStartCol, localEndLine, localEndCol);
}

export function buildPreviewFileUri(nodeId: string, rawAbsPath: string, hoverId?: string): monaco.Uri {
	const abs = normalizePosixPath(rawAbsPath);
	const clean = abs.startsWith("/") ? abs : `/${abs}`;
	return monaco.Uri.from({
		scheme: "pika-preview",
		authority: encodeURIComponent(nodeId),
		path: `/fs${clean}`,
		...(hoverId ? { query: `hoverId=${encodeURIComponent(hoverId)}` } : {}),
	});
}

export function buildReadOnlyTargetUri(
	nodeId: string,
	rawAbsPath: string,
	params: { start: number; targetLine: number; end?: number; gen?: string; hoverId?: string },
): monaco.Uri {
	const abs = normalizePosixPath(rawAbsPath);
	const clean = abs.startsWith("/") ? abs : `/${abs}`;
	const q = new URLSearchParams();
	q.set("start", String(params.start));
	q.set("targetLine", String(params.targetLine));
	if (params.end !== undefined) q.set("end", String(params.end));
	if (params.gen) q.set("gen", params.gen);
	if (params.hoverId) q.set("hoverId", params.hoverId);
	return monaco.Uri.from({
		scheme: "pika-readonly",
		authority: encodeURIComponent(nodeId),
		path: `/fs${clean}`,
		query: q.toString(),
	});
}

export function parseCustomLspUri(
	uri: monaco.Uri,
): { scheme: "pika-node" | "pika-preview" | "pika-readonly"; nodeId: string; path: string; query: URLSearchParams } | undefined {
	if (uri.scheme !== "pika-node" && uri.scheme !== "pika-preview" && uri.scheme !== "pika-readonly") return undefined;
	if (!uri.path.startsWith("/fs/")) return undefined;
	try {
		return {
			scheme: uri.scheme,
			nodeId: decodeURIComponent(uri.authority),
			path: uri.path.slice(3),
			query: new URLSearchParams(uri.query),
		};
	} catch {
		return undefined;
	}
}

export function stripHoverIdFromUri(uri: monaco.Uri): { targetUri: monaco.Uri; targetKey: string } {
	const q = new URLSearchParams(uri.query);
	q.delete("hoverId");
	const nextQuery = q.toString();
	const targetUri = monaco.Uri.from({
		scheme: uri.scheme,
		authority: uri.authority,
		path: uri.path,
		...(nextQuery ? { query: nextQuery } : {}),
	});
	return { targetUri, targetKey: targetUri.toString() };
}

// Pure-JS SHA-256 fallback (for environments without WebCrypto subtle) + WebCrypto fast path
const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Pure(bytes: Uint8Array): string {
	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;
	const bitLen = bytes.length * 8;
	const totalLen = Math.ceil((bytes.length + 9) / 64) * 64;
	const padded = new Uint8Array(totalLen);
	padded.set(bytes);
	padded[bytes.length] = 0x80;
	const dv = new DataView(padded.buffer);
	dv.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
	dv.setUint32(totalLen - 4, bitLen >>> 0, false);

	const w = new Uint32Array(64);
	for (let off = 0; off < totalLen; off += 64) {
		for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
		for (let i = 16; i < 64; i++) {
			const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
			const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
			w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
		}
		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;
		for (let i = 0; i < 64; i++) {
			const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
			const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) >>> 0;
			h = g;
			g = f;
			f = e;
			e = (d + temp1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (temp1 + temp2) >>> 0;
		}
		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}
	return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, "0")).join("");
}

const textEncoder = new TextEncoder();

export async function sha256TextHex(text: string): Promise<string> {
	const bytes = textEncoder.encode(text);
	if (typeof globalThis.crypto?.subtle?.digest === "function") {
		try {
			const buf = await globalThis.crypto.subtle.digest("SHA-256", bytes);
			const arr = new Uint8Array(buf);
			let out = "";
			for (let i = 0; i < arr.length; i++) out += arr[i]!.toString(16).padStart(2, "0");
			return out;
		} catch {
			// Fall back to pure-JS SHA-256
		}
	}
	return sha256Pure(bytes);
}

// ---------------------------------------------------------------------------------------------------------------
// Bridge Internal State Types

interface MountedEditorState {
	editor: monaco.editor.IStandaloneCodeEditor;
	nodeId: string;
	sourceGroupId?: string;
	editorDisposed: boolean;
	interactionGen: number;
	hoveredWordRange: monaco.Range | null;
	disposables: monaco.IDisposable[];
	domCleanup?: () => void;
}

interface HoverContext {
	editorState: MountedEditorState;
	sourceModel: monaco.editor.ITextModel;
	interactionGen: number;
	createdAt: number;
}

interface PendingChangeAccum {
	changes: LspContentChange[];
	forceFull: boolean;
	claimOwnership: boolean;
}

interface DocBinding {
	nodeId: string;
	path: string;
	bindingId: string;
	languageId: string;
	model: monaco.editor.ITextModel;
	modelIncarnation: number;
	serverId: string | null;
	projectRoot?: string;
	canonicalFilePath?: string;
	docInstanceId?: number;
	serverDocVersion?: number;
	nextWireDocVersion: number;
	lastAckDocVersion: number;
	lastAckBufHash: string;
	currentBufHash: string;
	currentLocalRevision: number;
	commitState: "known" | "unknown";
	inSync: boolean;
	isOwner: boolean;
	opened: boolean;
	opening: boolean;
	closed: boolean;
	visible: boolean;
	tooLarge: boolean;
	diagnosticsStale: boolean;
	lastDiagPubSeq: number;
	lastDiagnosticsEvent?: LspDiagnosticsEvent;
	pendingEarlyDiag?: LspDiagnosticsEvent;
	state: string;
	source?: string;
	version?: string;
	retryAfterMs?: number;
	installAvailable?: boolean;
	catalogEntry?: LspCatalogEntry;
	error?: string;
	debounceTimer?: ReturnType<typeof setTimeout>;
	retryTimer?: ReturnType<typeof setTimeout>;
	pendingAccum?: PendingChangeAccum;
	flushPromise?: Promise<void>;
	disposables: monaco.IDisposable[];
}

interface NodeRegistration {
	nodeId: string;
	lsp: NodeLspClient;
	files?: NodeFiles;
	editorStore?: EditorStore;
	unsubs: Array<() => void>;
	canonicalToTabPath: Map<string, string>;
}

interface DesiredFileModel {
	nodeId: string;
	path: string;
	model: monaco.editor.ITextModel;
	modelIncarnation: number;
	visible: boolean;
	localRevision: number;
	expectedDiskHash?: string;
	isDirty?: boolean;
	disposeSub?: monaco.IDisposable;
}

interface PreviewCacheEntry {
	key: string;
	nodeId: string;
	text: string;
	languageId: string;
	mtimeMs?: number;
	size?: number;
}

interface PreviewModelEntry {
	targetKey: string;
	model: monaco.editor.ITextModel;
	refs: number;
}

const MARKER_OWNER_PREFIX = "pika-lsp:";
const PREVIEW_LRU_MAX = 8;
const HOVER_CTX_TTL_MS = 10_000;
const DEBOUNCE_CHANGE_MS = 150;
const READONLY_PREVIEW_MAX_LINES = 16;

const DRAWER_COMMAND_IDS = [
	"editor.action.peekDefinition",
	"editor.action.peekTypeDefinition",
	"editor.action.goToReferences",
	"editor.action.referenceSearch.trigger",
	"editor.action.findReferences",
	"editor.action.peekLocations",
	"editor.action.showReferences",
] as const;

const LSP_MONACO_LANGUAGES = ["typescript", "javascript", "python", "rust"] as const;

let bindingCounter = 0;
let hoverIdCounter = 0;

export class LspBridge implements LspBridgeController {
	#host: LspBridgeHostHooks;
	#nodes = new Map<string, NodeRegistration>();
	#desiredModels = new Map<string, DesiredFileModel>(); // `${nodeId}\0${path}`
	#bindingsByKey = new Map<string, DocBinding>(); // `${nodeId}\0${path}`
	#bindingsById = new Map<string, DocBinding>(); // bindingId
	#mountedEditors = new Map<monaco.editor.IStandaloneCodeEditor, MountedEditorState>();
	#lastPointerEditor: MountedEditorState | undefined;
	#activeNodeId: string | undefined;

	// Dynamic provider registrations per Monaco language ID
	#completionProviders = new Map<string, { triggerChars: string[]; disposable: monaco.IDisposable }>();
	#signatureProviders = new Map<string, { triggerChars: string[]; disposable: monaco.IDisposable }>();
	#staticDisposables: monaco.IDisposable[] = [];

	// Disjoint-URI `?hoverId=` state, shared `targetKey` deduplication & preview LRU
	#hoverContexts = new Map<string, HoverContext>();
	#inFlightPreviewFetches = new Map<string, Promise<{ text: string; languageId: string } | null>>();
	#previewLru = new Map<string, PreviewCacheEntry>();
	#previewModels = new Map<string, PreviewModelEntry>();

	// Reactive UI listeners (Status pill + References/Peek drawer)
	#statusListeners = new Set<() => void>();
	#drawerListeners = new Set<() => void>();
	#drawerState: LspDrawerState = {
		open: false,
		nodeId: "",
		kind: "references",
		sourcePath: "",
		symbolName: "",
		loading: false,
		locations: [],
	};
	#statusRevision = 0;

	#windowCleanup?: () => void;
	#disposed = false;

	constructor(host: LspBridgeHostHooks) {
		this.#host = host;
		this.#installGlobalProvidersAndCommands();
		this.#installWindowListeners();
		if (typeof setTextModelReferenceHandler === "function") {
			setTextModelReferenceHandler((resource) => this.createModelReference(resource));
		}
	}

	setHost(host: LspBridgeHostHooks): void {
		this.#host = host;
	}

	getNodeClient(nodeId: string): NodeLspClient | undefined {
		return this.#nodes.get(nodeId)?.lsp;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Reactive Store Hooks (Status Pill & Drawer)

	subscribeStatus = (listener: () => void): (() => void) => {
		this.#statusListeners.add(listener);
		return () => this.#statusListeners.delete(listener);
	};

	getStatusRevision = (): number => this.#statusRevision;

	subscribeDrawer = (listener: () => void): (() => void) => {
		this.#drawerListeners.add(listener);
		return () => this.#drawerListeners.delete(listener);
	};

	getDrawerSnapshot = (): LspDrawerState => this.#drawerState;

	closeDrawer(): void {
		if (!this.#drawerState.open) return;
		this.#drawerState = { ...this.#drawerState, open: false, loading: false };
		for (const l of [...this.#drawerListeners]) l();
	}

	getNodeMarkerCounts(nodeId: string): { errors: number; warnings: number } {
		const markers = monaco.editor.getModelMarkers({ owner: `${MARKER_OWNER_PREFIX}${nodeId}` });
		let errors = 0;
		let warnings = 0;
		for (const m of markers) {
			if (m.severity === 8) errors++;
			else if (m.severity === 4) warnings++;
		}
		return { errors, warnings };
	}

	getTabStatus(nodeId: string, rawPath: string): LspTabStatusSummary | undefined {
		const reg = this.#nodes.get(nodeId);
		if (!reg || !reg.lsp.supported) return undefined;
		const path = normalizePosixPath(rawPath);
		const binding = this.#bindingsByKey.get(this.#bKey(nodeId, path));
		if (!binding) return undefined;
		const markers = monaco.editor.getModelMarkers({
			owner: `${MARKER_OWNER_PREFIX}${nodeId}`,
			resource: binding.model.uri,
		});
		let errorCount = 0;
		let warningCount = 0;
		for (const m of markers) {
			if (m.severity === 8) errorCount++;
			else if (m.severity === 4) warningCount++;
		}
		const lspSnap = reg.lsp.getSnapshot();
		const progress = binding.serverId ? lspSnap.installProgress.get(binding.serverId) : undefined;
		const provisioningSupported = lspSnap.provisioningSupported;
		return {
			nodeId,
			path,
			serverId: binding.serverId,
			...(binding.projectRoot ? { projectRoot: binding.projectRoot } : {}),
			state: progress ? "installing" : binding.state,
			...(binding.source ? { source: binding.source } : {}),
			...(binding.version ? { version: binding.version } : {}),
			inSync: binding.inSync,
			isOwner: binding.isOwner,
			diagnosticsStale: binding.diagnosticsStale,
			tooLarge: binding.tooLarge,
			errorCount,
			warningCount,
			...(binding.retryAfterMs !== undefined ? { retryAfterMs: binding.retryAfterMs } : {}),
			...(binding.installAvailable !== undefined ? { installAvailable: binding.installAvailable } : {}),
			...(provisioningSupported !== undefined ? { provisioningSupported } : {}),
			...(binding.catalogEntry ? { catalogEntry: binding.catalogEntry } : {}),
			...(binding.error ? { error: binding.error } : {}),
			...(progress?.phase ? { progressPhase: progress.phase } : {}),
			...(progress?.percent !== undefined ? { progressPercent: progress.percent } : {}),
		};
	}

	#emitStatus(): void {
		this.#statusRevision++;
		for (const l of [...this.#statusListeners]) l();
	}

	#emitDrawer(next: LspDrawerState): void {
		this.#drawerState = next;
		for (const l of [...this.#drawerListeners]) l();
	}

	#bKey(nodeId: string, path: string): string {
		return `${nodeId}\0${normalizePosixPath(path)}`;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Node & Editor Registration

	registerNode(
		nodeId: string,
		lsp: NodeLspClient,
		options: { files?: NodeFiles; editorStore?: EditorStore } = {},
	): () => void {
		this.unregisterNode(nodeId);
		const unsubs: Array<() => void> = [];
		const reg: NodeRegistration = {
			nodeId,
			lsp,
			files: options.files,
			editorStore: options.editorStore,
			unsubs,
			canonicalToTabPath: new Map(),
		};
		this.#nodes.set(nodeId, reg);

		unsubs.push(lsp.subscribe(() => this.#emitStatus()));
		unsubs.push(lsp.onStateEvent((ev) => this.#onLspStateEvent(nodeId, ev)));
		unsubs.push(lsp.onDiagnosticsEvent((ev) => this.#onLspDiagnosticsEvent(nodeId, ev)));
		unsubs.push(lsp.onDocStateEvent((ev) => this.#onLspDocStateEvent(nodeId, ev)));
		unsubs.push(lsp.onReconnect(() => void this.#onNodeReconnect(nodeId)));
		if (options.editorStore) {
			unsubs.push(options.editorStore.onDidSave((ev) => void this.#onEditorDidSave(nodeId, ev)));
		}
		this.#emitStatus();
		if (lsp.supported) {
			this.#syncDesiredModelsForNode(nodeId);
		}

		return () => {
			if (this.#nodes.get(nodeId) === reg) {
				this.unregisterNode(nodeId);
			}
		};
	}

	updateNodeServices(nodeId: string, options: { files?: NodeFiles; editorStore?: EditorStore }): void {
		const reg = this.#nodes.get(nodeId);
		if (!reg) return;
		if (options.files !== undefined) reg.files = options.files;
		if (options.editorStore && reg.editorStore !== options.editorStore) {
			reg.editorStore = options.editorStore;
			reg.unsubs.push(options.editorStore.onDidSave((ev) => void this.#onEditorDidSave(nodeId, ev)));
		}
	}

	unregisterNode(nodeId: string): void {
		const reg = this.#nodes.get(nodeId);
		if (!reg) return;
		this.#nodes.delete(nodeId);
		this.#clearPreviewLruForNode(nodeId);
		for (const u of reg.unsubs) u();
		for (const binding of [...this.#bindingsByKey.values()]) {
			if (binding.nodeId === nodeId) {
				this.#closeBindingLocal(binding, false);
			}
		}
		this.#emitStatus();
	}

	#clearPreviewLruForNode(nodeId: string): void {
		for (const [key, entry] of [...this.#previewLru.entries()]) {
			if (entry.nodeId === nodeId) {
				this.#previewLru.delete(key);
			}
		}
	}

	#recordDesiredModel(
		nodeId: string,
		path: string,
		model: monaco.editor.ITextModel,
		options: {
			modelIncarnation: number;
			visible: boolean;
			localRevision: number;
			expectedDiskHash?: string;
			isDirty?: boolean;
		},
	): void {
		const key = this.#bKey(nodeId, path);
		const prev = this.#desiredModels.get(key);
		if (prev && prev.model === model) {
			prev.modelIncarnation = options.modelIncarnation;
			prev.visible = options.visible;
			prev.localRevision = options.localRevision;
			prev.expectedDiskHash = options.expectedDiskHash;
			prev.isDirty = options.isDirty;
			return;
		}
		prev?.disposeSub?.dispose();
		const disposeSub =
			typeof model.onWillDispose === "function"
				? model.onWillDispose(() => this.#forgetDesiredModel(nodeId, path, model))
				: undefined;
		this.#desiredModels.set(key, {
			nodeId,
			path,
			model,
			modelIncarnation: options.modelIncarnation,
			visible: options.visible,
			localRevision: options.localRevision,
			...(options.expectedDiskHash !== undefined ? { expectedDiskHash: options.expectedDiskHash } : {}),
			...(options.isDirty !== undefined ? { isDirty: options.isDirty } : {}),
			...(disposeSub ? { disposeSub } : {}),
		});
	}

	#forgetDesiredModel(nodeId: string, path: string, model?: monaco.editor.ITextModel): void {
		const key = this.#bKey(nodeId, path);
		const cur = this.#desiredModels.get(key);
		if (!cur || (model && cur.model !== model)) return;
		cur.disposeSub?.dispose();
		this.#desiredModels.delete(key);
	}

	#syncDesiredModelsForNode(nodeId: string): void {
		const desired: DesiredFileModel[] = [];
		for (const entry of [...this.#desiredModels.values()]) {
			if (entry.nodeId !== nodeId) continue;
			if (entry.model.isDisposed?.()) {
				this.#forgetDesiredModel(nodeId, entry.path, entry.model);
				continue;
			}
			desired.push(entry);
		}
		desired.sort((a, b) => Number(b.visible) - Number(a.visible));
		for (const d of desired) {
			void this.syncFileModel(d.nodeId, d.path, d.model, {
				modelIncarnation: d.modelIncarnation,
				visible: d.visible,
				localRevision: d.localRevision,
				...(d.expectedDiskHash !== undefined ? { expectedDiskHash: d.expectedDiskHash } : {}),
				...(d.isDirty !== undefined ? { isDirty: d.isDirty } : {}),
			});
		}
	}

	/** Attaches an active Monaco code editor instance to `LspBridge` (capture-phase pointer attribution + actions). */
	attachEditor(
		editor: monaco.editor.IStandaloneCodeEditor,
		nodeId: string,
		options: { sourceGroupId?: string } = {},
	): () => void {
		this.#activeNodeId = nodeId;
		const state: MountedEditorState = {
			editor,
			nodeId,
			sourceGroupId: options.sourceGroupId,
			editorDisposed: false,
			interactionGen: 0,
			hoveredWordRange: null,
			disposables: [],
		};
		this.#mountedEditors.set(editor, state);

		const bump = () => {
			state.interactionGen++;
			state.hoveredWordRange = null;
		};

		// Capture-phase DOM `mousemove` / `pointermove` runs strictly BEFORE Monaco's bubble-phase ClickLinkGesture!
		const domNode = typeof editor.getDomNode === "function" ? editor.getDomNode() : null;
		if (domNode) {
			const onPointerMove = (event: MouseEvent) => {
				if (state.editorDisposed) return;
				this.#lastPointerEditor = state;
				if (!event.metaKey && !event.ctrlKey) {
					if (state.hoveredWordRange !== null) bump();
					return;
				}
				if (state.hoveredWordRange && typeof editor.getTargetAtClientPoint === "function") {
					const target = editor.getTargetAtClientPoint(event.clientX, event.clientY);
					const pos = target?.position;
					if (!pos || !state.hoveredWordRange.containsPosition(pos)) {
						bump();
					}
				}
			};
			domNode.addEventListener("mousemove", onPointerMove, { capture: true });
			domNode.addEventListener("pointermove", onPointerMove, { capture: true });
			state.domCleanup = () => {
				domNode.removeEventListener("mousemove", onPointerMove, { capture: true });
				domNode.removeEventListener("pointermove", onPointerMove, { capture: true });
			};
		}

		// Subscribe to all gesture-cancelling editor events
		if (typeof editor.onDidDispose === "function") {
			state.disposables.push(
				editor.onDidDispose(() => {
					state.editorDisposed = true;
					bump();
					this.#mountedEditors.delete(editor);
					if (this.#lastPointerEditor === state) this.#lastPointerEditor = undefined;
					state.domCleanup?.();
				}),
			);
		}
		if (typeof editor.onDidChangeModel === "function") {
			state.disposables.push(editor.onDidChangeModel(() => bump()));
		}
		if (typeof editor.onDidChangeModelContent === "function") {
			state.disposables.push(editor.onDidChangeModelContent(() => bump()));
		}
		if (typeof editor.onDidScrollChange === "function") {
			state.disposables.push(
				editor.onDidScrollChange((e) => {
					if (e.scrollTopChanged || e.scrollLeftChanged) bump();
				}),
			);
		}
		if (typeof editor.onDidBlurEditorText === "function") {
			state.disposables.push(editor.onDidBlurEditorText(() => bump()));
		}
		if (typeof editor.onDidFocusEditorText === "function") {
			state.disposables.push(
				editor.onDidFocusEditorText(() => {
					this.#activeNodeId = state.nodeId;
				}),
			);
		}
		if (typeof editor.onMouseLeave === "function") {
			state.disposables.push(editor.onMouseLeave(() => bump()));
		}
		if (typeof editor.onMouseDown === "function") {
			state.disposables.push(editor.onMouseDown(() => bump()));
		}
		if (typeof editor.onKeyDown === "function") {
			state.disposables.push(
				editor.onKeyDown((e) => {
					const k = e.browserEvent?.key;
					if (k !== "Meta" && k !== "Control") bump();
				}),
			);
		}
		if (typeof editor.onKeyUp === "function") {
			state.disposables.push(
				editor.onKeyUp((e) => {
					const k = e.browserEvent?.key;
					if (k === "Meta" || k === "Control") bump();
				}),
			);
		}

		// Register per-editor F1 Command Palette actions WITHOUT `contextMenuGroupId` (zero duplicate context-menu items!)
		// with editor-scoped disposable `keybindings` (`Alt+F12`, `Shift+F12`, `F8`, `Shift+F8`) so splits clean up cleanly!
		if (typeof editor.addAction === "function") {
			const hasF12 = Boolean(monaco.KeyMod?.Alt && monaco.KeyMod?.Shift && monaco.KeyCode?.F12);
			const hasF8 = Boolean(monaco.KeyMod?.Shift && monaco.KeyCode?.F8);
			const drawerActions: Array<{ id: string; label: string; kind: LspDrawerKind; keybindings?: number[] }> = [
				{
					id: "editor.action.peekDefinition",
					label: "Peek Definition",
					kind: "definition",
					...(hasF12 ? { keybindings: [monaco.KeyMod.Alt | monaco.KeyCode.F12] } : {}),
				},
				{ id: "editor.action.peekTypeDefinition", label: "Peek Type Definition", kind: "typeDefinition" },
				{
					id: "editor.action.goToReferences",
					label: "Go to References",
					kind: "references",
					...(hasF12 ? { keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.F12] } : {}),
				},
				{ id: "editor.action.referenceSearch.trigger", label: "Find All References", kind: "references" },
				{ id: "editor.action.findReferences", label: "Find References", kind: "references" },
			];
			for (const a of drawerActions) {
				state.disposables.push(
					editor.addAction({
						id: a.id,
						label: a.label,
						...(a.keybindings ? { keybindings: a.keybindings } : {}),
						run: () => {
							void this.openPikaLspDrawer(editor, a.kind);
						},
					}),
				);
			}
			state.disposables.push(
				editor.addAction({
					id: "editor.action.marker.nextInFiles",
					label: "Go to Next Problem in Files (Pika)",
					...(hasF8 ? { keybindings: [monaco.KeyCode.F8] } : {}),
					run: () => {
						this.navigateNodeMarkers(state.nodeId, 1, state.sourceGroupId);
					},
				}),
				editor.addAction({
					id: "editor.action.marker.prevInFiles",
					label: "Go to Previous Problem in Files (Pika)",
					...(hasF8 ? { keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.F8] } : {}),
					run: () => {
						this.navigateNodeMarkers(state.nodeId, -1, state.sourceGroupId);
					},
				}),
			);
		}

		return () => {
			if (!state.editorDisposed) {
				state.editorDisposed = true;
				bump();
			}
			for (const d of state.disposables) d.dispose();
			state.disposables = [];
			state.domCleanup?.();
			this.#mountedEditors.delete(editor);
			if (this.#lastPointerEditor === state) this.#lastPointerEditor = undefined;
		};
	}

	// -----------------------------------------------------------------------------------------------------------
	// Document Sync Lifecycle (`open`, `change`, `save`, `close`, `focus`, `recheck`, `claimOwnership`)

	async syncFileModel(
		nodeId: string,
		rawPath: string,
		model: monaco.editor.ITextModel,
		options: {
			modelIncarnation: number;
			visible: boolean;
			localRevision: number;
			expectedDiskHash?: string;
			isDirty?: boolean;
		},
	): Promise<void> {
		if (model.isDisposed?.()) return;
		const path = normalizePosixPath(rawPath);
		const lspLanguageId = resolveLspLanguageId(path, model.getLanguageId());
		if (!lspLanguageId) return;

		// Record desired open model BEFORE checking node registration so initial mount & disconnect/reconnect bind cleanly!
		this.#recordDesiredModel(nodeId, path, model, options);

		const reg = this.#nodes.get(nodeId);
		if (!reg || !reg.lsp.supported) return;

		const key = this.#bKey(nodeId, path);
		let binding = this.#bindingsByKey.get(key);
		if (binding && !binding.closed && binding.model === model) {
			binding.currentLocalRevision = options.localRevision;
			if (binding.visible !== options.visible) {
				binding.visible = options.visible;
				if (binding.opened) {
					reg.lsp.focus({
						bindingId: binding.bindingId,
						...(binding.projectRoot ? { projectRoot: binding.projectRoot } : {}),
						filePath: binding.path,
						visible: binding.visible,
					});
				}
			}
			if (!binding.opened && !binding.opening && !binding.tooLarge && options.visible) {
				await this.#reopenBinding(binding);
			}
			return;
		}
		if (binding && !binding.closed && binding.model !== model) {
			this.#closeBindingLocal(binding, true);
		}

		const initialText = model.getValue();
		const textBytes = utf8Length(initialText);
		const bindingId = `lb_${++bindingCounter}_${Math.random().toString(36).slice(2, 6)}`;

		// Synchronously register binding and attach model listeners BEFORE awaiting SHA-256 (zero race / duplicate bindings)!
		binding = {
			nodeId,
			path,
			bindingId,
			languageId: lspLanguageId,
			model,
			modelIncarnation: options.modelIncarnation,
			serverId: null,
			nextWireDocVersion: 1,
			lastAckDocVersion: 0,
			lastAckBufHash: "",
			currentBufHash: "",
			currentLocalRevision: options.localRevision,
			commitState: "known",
			inSync: false,
			isOwner: false,
			opened: false,
			opening: true,
			closed: false,
			visible: options.visible,
			tooLarge: textBytes > LSP_LIMITS.maxRawTextBytes,
			diagnosticsStale: false,
			lastDiagPubSeq: 0,
			state: textBytes > LSP_LIMITS.maxRawTextBytes ? "too_large" : "starting",
			disposables: [],
		};
		this.#bindingsByKey.set(key, binding);
		this.#bindingsById.set(bindingId, binding);

		// Listen to Monaco model content changes (incremental vs full text)
		binding.disposables.push(
			model.onDidChangeContent((event) => {
				if (binding!.closed) return;
				const entry = modelRegistry.peek(nodeId, path);
				const isReload = Boolean(entry?.reloading);
				this.#queueModelContentChange(binding!, event, !isReload);
			}),
		);
		if (typeof model.onWillDispose === "function") {
			binding.disposables.push(
				model.onWillDispose(() => {
					this.closeFileBinding(nodeId, path);
				}),
			);
		}

		if (binding.tooLarge) {
			binding.opening = false;
			this.#emitStatus();
			return;
		}

		let openText = initialText;
		let useExpectedDiskHash = !options.isDirty ? options.expectedDiskHash : undefined;
		let bufHash = await sha256TextHex(openText);
		if (binding.closed || binding.model.isDisposed?.()) return;

		// If edits arrived while hashing, fold them into the initial open payload cleanly!
		const latestText = binding.model.getValue();
		if (latestText !== openText) {
			if (binding.debounceTimer) {
				clearTimeout(binding.debounceTimer);
				binding.debounceTimer = undefined;
			}
			binding.pendingAccum = undefined;
			openText = latestText;
			useExpectedDiskHash = undefined;
			if (utf8Length(openText) > LSP_LIMITS.maxRawTextBytes) {
				binding.tooLarge = true;
				binding.state = "too_large";
				binding.opening = false;
				this.#emitStatus();
				return;
			}
			bufHash = await sha256TextHex(openText);
			if (binding.closed || binding.model.isDisposed?.()) return;
		}

		binding.currentBufHash = bufHash;
		await this.#openBindingOnDaemon(binding, openText, bufHash, useExpectedDiskHash);
	}

	async #openBindingOnDaemon(
		binding: DocBinding,
		text: string,
		bufHash: string,
		expectedDiskHash?: string,
	): Promise<void> {
		const reg = this.#nodes.get(binding.nodeId);
		if (!reg || !reg.lsp.supported || binding.closed) {
			binding.opening = false;
			return;
		}

		// Check 640 KiB serialized JSON envelope limit BEFORE sending!
		const useDiskHash = Boolean(expectedDiskHash);
		let sentDocVersion = binding.nextWireDocVersion++;
		let sentBufHash = bufHash;
		const openParams = useDiskHash
			? {
					filePath: binding.path,
					languageId: binding.languageId,
					bindingId: binding.bindingId,
					docVersion: sentDocVersion,
					bufHash: sentBufHash,
					expectedDiskHash,
					visible: binding.visible,
				}
			: {
					filePath: binding.path,
					languageId: binding.languageId,
					bindingId: binding.bindingId,
					docVersion: sentDocVersion,
					bufHash: sentBufHash,
					text,
					visible: binding.visible,
				};

		if (utf8Length(JSON.stringify({ type: "lsp.open", id: "r000000", ...openParams })) > LSP_LIMITS.maxOpenChangeJsonBytes) {
			binding.tooLarge = true;
			binding.state = "too_large";
			binding.opening = false;
			this.#emitStatus();
			return;
		}

		binding.opening = true;
		try {
			let res = await reg.lsp.open(openParams);
			// If diskHash was stale because file changed before open, retry once with full `text`!
			if (res.status === "stale" && useDiskHash && !binding.closed) {
				if (binding.debounceTimer) {
					clearTimeout(binding.debounceTimer);
					binding.debounceTimer = undefined;
				}
				binding.pendingAccum = undefined;
				const retryVer = binding.nextWireDocVersion++;
				const freshText = binding.model.getValue();
				const freshHash = await sha256TextHex(freshText);
				if (binding.closed || binding.model.isDisposed?.()) return;
				binding.currentBufHash = freshHash;
				const retryParams = {
					filePath: binding.path,
					languageId: binding.languageId,
					bindingId: binding.bindingId,
					docVersion: retryVer,
					bufHash: freshHash,
					text: freshText,
					visible: binding.visible,
				};
				if (
					utf8Length(freshText) > LSP_LIMITS.maxRawTextBytes ||
					utf8Length(JSON.stringify({ type: "lsp.open", id: "r000000", ...retryParams })) > LSP_LIMITS.maxOpenChangeJsonBytes
				) {
					binding.tooLarge = true;
					binding.state = "too_large";
					binding.opening = false;
					this.#emitStatus();
					return;
				}
				sentDocVersion = retryVer;
				sentBufHash = freshHash;
				res = await reg.lsp.open(retryParams);
			}

			if (binding.closed) {
				void reg.lsp.close({ bindingId: binding.bindingId }).catch(() => {});
				return;
			}

			binding.opening = false;
			binding.serverId = res.serverId;
			binding.projectRoot = res.projectRoot;
			binding.canonicalFilePath = res.canonicalFilePath;
			binding.state = res.state;
			binding.source = res.source;
			binding.version = res.version;
			binding.retryAfterMs = res.retryAfterMs;
			binding.installAvailable = res.installAvailable;
			binding.catalogEntry = res.catalogEntry;

			if (res.canonicalFilePath) {
				reg.canonicalToTabPath.set(normalizePosixPath(res.canonicalFilePath), binding.path);
			}

			// Update dynamic trigger characters if reported
			this.#updateLanguageTriggers(binding.model.getLanguageId(), res.completionTriggerCharacters, res.signatureTriggerCharacters);

			if (res.status === "opened" || res.status === "starting") {
				binding.opened = true;
				binding.docInstanceId = res.docInstanceId;
				binding.serverDocVersion = res.serverDocVersion;
				binding.isOwner = res.isOwner === true;
				binding.inSync = res.inSync === true;
				binding.lastAckDocVersion = sentDocVersion;
				binding.lastAckBufHash = sentBufHash;
				binding.commitState = "known";

				// Replay any early buffered diagnostics that arrived while `lsp.open` was in flight!
				if (binding.pendingEarlyDiag) {
					const early = binding.pendingEarlyDiag;
					binding.pendingEarlyDiag = undefined;
					this.#applyDiagnosticsToBinding(binding, early);
				}

				// Flush edits typed while `lsp.open` was in flight
				if (binding.pendingAccum) {
					void this.flushPendingChanges(binding.nodeId, binding.path);
				}
			} else if (res.status === "too_large") {
				binding.tooLarge = true;
				binding.state = "too_large";
			} else if ((res.status === "deferred" || res.status === "memory_pressured") && res.retryAfterMs && binding.visible) {
				// Schedule ONE jittered retry
				this.#scheduleBindingReopen(binding, res.retryAfterMs);
			}
			this.#emitStatus();
		} catch (error) {
			binding.opening = false;
			if (isLspTransportTimeoutError(error)) {
				binding.state = "degraded";
			}
			this.#emitStatus();
		}
	}

	#scheduleBindingReopen(binding: DocBinding, delayMs: number): void {
		if (binding.closed) return;
		if (binding.retryTimer) clearTimeout(binding.retryTimer);
		const jitter = Math.floor(Math.random() * 150);
		binding.retryTimer = setTimeout(() => {
			binding.retryTimer = undefined;
			if (binding.closed || !binding.visible) return;
			void this.#reopenBinding(binding);
		}, Math.max(50, delayMs) + jitter);
	}

	async #reopenBinding(binding: DocBinding): Promise<void> {
		if (binding.closed || binding.opening || binding.tooLarge || binding.model.isDisposed?.()) return;
		const reg = this.#nodes.get(binding.nodeId);
		if (!reg || !reg.lsp.supported) return;
		this.#clearMarkersForBinding(binding);
		if (binding.debounceTimer) {
			clearTimeout(binding.debounceTimer);
			binding.debounceTimer = undefined;
		}
		binding.pendingAccum = undefined;
		binding.opened = false;
		binding.opening = true;
		binding.state = "starting";
		binding.inSync = false;
		binding.isOwner = false;
		binding.diagnosticsStale = false;
		binding.lastDiagnosticsEvent = undefined;
		binding.lastDiagPubSeq = 0;
		const text = binding.model.getValue();
		if (utf8Length(text) > LSP_LIMITS.maxRawTextBytes) {
			binding.tooLarge = true;
			binding.state = "too_large";
			binding.opening = false;
			this.#emitStatus();
			return;
		}
		const hash = await sha256TextHex(text);
		if (binding.closed || binding.model.isDisposed?.()) {
			binding.opening = false;
			return;
		}
		binding.currentBufHash = hash;
		await this.#openBindingOnDaemon(binding, text, hash);
	}

	#queueModelContentChange(
		binding: DocBinding,
		event: monaco.editor.IModelContentChangedEvent,
		claimOwnership: boolean,
	): void {
		if (binding.closed) return;
		binding.currentLocalRevision++;
		const accum = binding.pendingAccum ?? { changes: [], forceFull: false, claimOwnership: false };
		if (claimOwnership) accum.claimOwnership = true;
		if (accum.forceFull || event.isFlush || event.isEolChange || !binding.inSync || binding.commitState === "unknown") {
			accum.forceFull = true;
		} else {
			for (const c of event.changes) {
				accum.changes.push({
					range: monacoRangeToLsp(c.range),
					text: c.text,
				});
			}
			if (accum.changes.length > 256) {
				accum.forceFull = true;
			}
		}
		binding.pendingAccum = accum;

		if (binding.debounceTimer) clearTimeout(binding.debounceTimer);
		binding.debounceTimer = setTimeout(() => {
			binding.debounceTimer = undefined;
			void this.flushPendingChanges(binding.nodeId, binding.path);
		}, DEBOUNCE_CHANGE_MS);
	}

	async flushPendingChanges(nodeId: string, rawPath: string): Promise<void> {
		const binding = this.#bindingsByKey.get(this.#bKey(nodeId, rawPath));
		if (!binding || binding.closed || binding.tooLarge) return;
		if (binding.debounceTimer) {
			clearTimeout(binding.debounceTimer);
			binding.debounceTimer = undefined;
		}
		if (!binding.opened) {
			if (!binding.opening && binding.pendingAccum) {
				await this.#reopenBinding(binding);
			}
			return;
		}
		if (binding.flushPromise) {
			await binding.flushPromise;
			if (!binding.pendingAccum) return;
		}
		const run = this.#doFlushChanges(binding).finally(() => {
			if (binding.flushPromise === run) binding.flushPromise = undefined;
		});
		binding.flushPromise = run;
		await run;
	}

	async #doFlushChanges(binding: DocBinding): Promise<void> {
		const reg = this.#nodes.get(binding.nodeId);
		if (!reg || !reg.lsp.supported || binding.closed || !binding.opened || !binding.projectRoot) return;

		while (binding.pendingAccum && !binding.closed && binding.opened) {
			const accum = binding.pendingAccum;
			binding.pendingAccum = undefined;

			const fullText = binding.model.getValue();
			const fullUtf8 = utf8Length(fullText);
			if (fullUtf8 > LSP_LIMITS.maxRawTextBytes) {
				binding.tooLarge = true;
				binding.state = "too_large";
				binding.inSync = false;
				this.#clearMarkersForBinding(binding);
				void reg.lsp.close({ bindingId: binding.bindingId }).catch(() => {});
				this.#emitStatus();
				return;
			}

			const resultHash = await sha256TextHex(fullText);
			binding.currentBufHash = resultHash;

			// If commitState is `"known"` and content reverted back to lastAckBufHash without claiming ownership, suppress sync!
			// CRITICAL: When `commitState === "unknown"`, NEVER suppress sync on undo!
			if (
				binding.commitState === "known" &&
				binding.inSync &&
				resultHash === binding.lastAckBufHash &&
				(!accum.claimOwnership || binding.isOwner)
			) {
				continue;
			}

			const docVersion = binding.nextWireDocVersion++;
			const deltaBytes = accum.changes.reduce((n, c) => n + utf8Length(c.text) + 64, 0);
			const useIncremental =
				!accum.forceFull &&
				binding.commitState === "known" &&
				binding.inSync &&
				accum.changes.length > 0 &&
				accum.changes.length <= 256 &&
				deltaBytes < Math.max(128, fullUtf8 * 0.5) &&
				binding.lastAckBufHash.length === 64;

			const changeParams = useIncremental
				? {
						projectRoot: binding.projectRoot,
						filePath: binding.path,
						bindingId: binding.bindingId,
						docVersion,
						claimOwnership: accum.claimOwnership,
						baseHash: binding.lastAckBufHash,
						changes: accum.changes,
						resultHash,
					}
				: {
						projectRoot: binding.projectRoot,
						filePath: binding.path,
						bindingId: binding.bindingId,
						docVersion,
						claimOwnership: accum.claimOwnership,
						text: fullText,
						resultHash,
					};

			if (utf8Length(JSON.stringify({ type: "lsp.change", id: "r000000", ...changeParams })) > LSP_LIMITS.maxOpenChangeJsonBytes) {
				binding.tooLarge = true;
				binding.state = "too_large";
				binding.inSync = false;
				this.#clearMarkersForBinding(binding);
				void reg.lsp.close({ bindingId: binding.bindingId }).catch(() => {});
				this.#emitStatus();
				return;
			}

			try {
				const res = await reg.lsp.change(changeParams);
				if (binding.closed) return;

				if (res.tooLarge) {
					binding.tooLarge = true;
					binding.state = "too_large";
					binding.inSync = false;
					this.#clearMarkersForBinding(binding);
					void reg.lsp.close({ bindingId: binding.bindingId }).catch(() => {});
					this.#emitStatus();
					return;
				}
				if (res.resyncRequired) {
					// Confirmed non-mutating rejection -> commitState remains known; trigger full-text resync or reopen
					binding.commitState = "known";
					binding.inSync = false;
					this.#clearMarkersForBinding(binding);
					await this.#reopenBinding(binding);
					return;
				}
				if (res.stale) {
					// Stale wire version -> commitState stays known
					continue;
				}

				const prevVer = binding.serverDocVersion;
				binding.commitState = "known";
				binding.isOwner = res.isOwner;
				binding.inSync = res.inSync;
				if (res.serverDocVersion !== undefined) {
					if (prevVer !== undefined && res.serverDocVersion !== prevVer) {
						binding.lastDiagnosticsEvent = undefined;
						binding.lastDiagPubSeq = 0;
					}
					binding.serverDocVersion = res.serverDocVersion;
				}
				if (res.synced) {
					binding.lastAckDocVersion = docVersion;
					binding.lastAckBufHash = resultHash;
				} else if (res.divergent) {
					this.#clearMarkersForBinding(binding);
				}
				this.#emitStatus();
			} catch (error) {
				const newerPending = binding.pendingAccum as PendingChangeAccum | undefined;
				const mergeClaim = accum.claimOwnership || Boolean(newerPending?.claimOwnership);
				if (isLspTransportTimeoutError(error)) {
					// `15 s` expiry -> outcome unknown! Enter `commitState = "unknown"` & force full resync on next flush/edit/undo!
					binding.commitState = "unknown";
					binding.pendingAccum = { changes: [], forceFull: true, claimOwnership: mergeClaim };
					this.#emitStatus();
					return;
				}
				// Confirmed non-mutating error (e.g. `busy`) preserves `commitState` ("known") & `lastAckBufHash`,
				// while restoring a full-text pending resync so dirty edits recover cleanly instead of sending broken incremental deltas!
				binding.pendingAccum = { changes: [], forceFull: true, claimOwnership: mergeClaim };
				return;
			}
		}
	}

	/** Explicit user action: `"Use this tab for LSP"` when diverged. */
	async claimOwnership(nodeId: string, rawPath: string): Promise<void> {
		const binding = this.#bindingsByKey.get(this.#bKey(nodeId, rawPath));
		if (!binding || binding.closed || binding.tooLarge) return;
		if (!binding.opened) {
			await this.#reopenBinding(binding);
			return;
		}
		binding.pendingAccum = { changes: [], forceFull: true, claimOwnership: true };
		await this.flushPendingChanges(nodeId, rawPath);
	}

	/** Explicit 1-click Re-check when `diagnostics_evicted` set `diagnosticsStale = true`! */
	async recheckDiagnostics(nodeId: string, rawPath: string): Promise<void> {
		const reg = this.#nodes.get(nodeId);
		const binding = this.#bindingsByKey.get(this.#bKey(nodeId, rawPath));
		if (!reg || !binding || binding.closed || !binding.opened || !binding.projectRoot || !binding.inSync) return;
		await this.flushPendingChanges(nodeId, rawPath);
		if (binding.closed || !binding.inSync) return;

		const docVersion = binding.nextWireDocVersion++;
		const res = await reg.lsp.change({
			projectRoot: binding.projectRoot,
			filePath: binding.path,
			bindingId: binding.bindingId,
			docVersion,
			baseHash: binding.currentBufHash,
			resultHash: binding.currentBufHash,
			recheck: true,
		});
		if (res.synced && res.serverDocVersion !== undefined) {
			binding.lastAckDocVersion = docVersion;
			if (res.serverDocVersion !== binding.serverDocVersion) {
				binding.serverDocVersion = res.serverDocVersion;
				binding.lastDiagnosticsEvent = undefined;
				binding.lastDiagPubSeq = 0;
			}
			// Keep `diagnosticsStale = true` until matching `lsp.diagnostics` arrives!
		}
		this.#emitStatus();
	}

	/** Handles Prerequisite C's `EditorStore.onDidSave` with Case 1 / Case 2 snapshot separation! */
	async #onEditorDidSave(nodeId: string, event: DidSaveEvent): Promise<void> {
		const reg = this.#nodes.get(nodeId);
		const binding = this.#bindingsByKey.get(this.#bKey(nodeId, event.path));
		if (!reg || !reg.lsp.supported || !binding || binding.closed || !binding.opened || !binding.projectRoot) return;

		const { normalizedText: normalizedSubmitted } = normalizeTextForModel(event.submittedText);
		const submittedBufHash = await sha256TextHex(normalizedSubmitted);
		if (binding.closed || !binding.opened || !binding.projectRoot) return;

		let res;
		if (event.currentLocalRevision === event.submittedLocalRevision) {
			// Case 1: No typing during fs.write -> ensure background hunk reverts (`replaceRawText`) are synced into the
			// live model & daemon before sending `didSave`!
			if (!binding.model.isDisposed?.() && binding.model.getValue() !== normalizedSubmitted) {
				const regEntry = modelRegistry.peek(nodeId, event.path);
				if (regEntry && regEntry.model === binding.model) {
					modelRegistry.modelFor(nodeId, { key: regEntry.key, path: event.path }, event.submittedText);
				}
				binding.pendingAccum = { changes: [], forceFull: true, claimOwnership: true };
			}
			await this.flushPendingChanges(nodeId, event.path);
			if (binding.closed || !binding.opened) return;
			res = await reg.lsp.save({
				projectRoot: binding.projectRoot,
				filePath: binding.path,
				bindingId: binding.bindingId,
				savedDocVersion: binding.lastAckDocVersion || 1,
				savedBufHash: submittedBufHash,
			});
		} else if (binding.lastAckBufHash === submittedBufHash) {
			// Case 2a: User typed H_B while H_A was writing, and H_A is still daemon's acknowledged overlay -> send didSave BEFORE flushing H_B!
			res = await reg.lsp.save({
				projectRoot: binding.projectRoot,
				filePath: binding.path,
				bindingId: binding.bindingId,
				savedDocVersion: binding.lastAckDocVersion || 1,
				savedBufHash: submittedBufHash,
			});
			void this.flushPendingChanges(nodeId, event.path);
		} else {
			// Case 2b: H_B already reached daemon -> send `skipDidSave: true` so daemon ALWAYS revalidates symlink path without sending false didSave!
			res = await reg.lsp.save({
				projectRoot: binding.projectRoot,
				filePath: binding.path,
				bindingId: binding.bindingId,
				savedDocVersion: binding.lastAckDocVersion || 1,
				savedBufHash: binding.lastAckBufHash || submittedBufHash,
				skipDidSave: true,
			});
		}

		if (res?.reason === "resync_required" && !binding.closed) {
			await this.#reopenBinding(binding);
		}
	}

	async installServer(nodeId: string, serverId: string): Promise<void> {
		const reg = this.#nodes.get(nodeId);
		if (!reg || !reg.lsp.supported) return;
		const res = await reg.lsp.install(serverId);
		if (res.state === "installing") {
			for (const binding of this.#bindingsByKey.values()) {
				if (binding.nodeId === nodeId && binding.serverId === serverId && !binding.closed && !binding.opened) {
					binding.state = "installing";
					binding.error = undefined;
				}
			}
			this.#emitStatus();
			return;
		}
		void reg.lsp.status().catch(() => {});
		for (const binding of this.#bindingsByKey.values()) {
			if (binding.nodeId === nodeId && binding.serverId === serverId && !binding.closed && !binding.tooLarge) {
				void this.#reopenBinding(binding);
			}
		}
	}

	async trustWorkspace(nodeId: string, projectRoot: string, serverId: string): Promise<void> {
		const reg = this.#nodes.get(nodeId);
		if (!reg || !reg.lsp.supported) return;
		const normRoot = normalizePosixPath(projectRoot);
		await reg.lsp.trustRoot({ projectRoot: normRoot, serverId, trusted: true });
		for (const binding of this.#bindingsByKey.values()) {
			if (
				binding.nodeId === nodeId &&
				!binding.closed &&
				!binding.tooLarge &&
				(!binding.projectRoot || normalizePosixPath(binding.projectRoot) === normRoot)
			) {
				void this.#reopenBinding(binding);
			}
		}
	}

	async restartServer(nodeId: string, serverId: string, projectRoot: string): Promise<void> {
		const reg = this.#nodes.get(nodeId);
		if (!reg || !reg.lsp.supported) return;
		await reg.lsp.restart({ projectRoot: normalizePosixPath(projectRoot), serverId });
		for (const binding of this.#bindingsByKey.values()) {
			if (
				binding.nodeId === nodeId &&
				binding.serverId === serverId &&
				binding.projectRoot === projectRoot &&
				!binding.closed &&
				!binding.tooLarge
			) {
				void this.#reopenBinding(binding);
			}
		}
	}

	async reopenFileBinding(nodeId: string, rawPath: string): Promise<void> {
		const binding = this.#bindingsByKey.get(this.#bKey(nodeId, rawPath));
		if (!binding || binding.closed || binding.tooLarge) return;
		await this.#reopenBinding(binding);
	}

	openLocation(nodeId: string, loc: LspLocation, sourceGroupId?: string): void {
		const reg = this.#nodes.get(nodeId);
		const targetLine = Math.max(1, loc.targetSelectionRange.start.line + 1);
		const targetCol = Math.max(1, loc.targetSelectionRange.start.character + 1);
		if (loc.readOnlyTarget) {
			this.#host.openReadOnlyTargetTab(nodeId, loc.filePath, {
				targetLine,
				column: targetCol,
				startLine: Math.max(1, targetLine - 500),
				focus: true,
			});
			return;
		}
		const norm = normalizePosixPath(loc.filePath);
		const tabPath = reg?.canonicalToTabPath.get(norm) ?? norm;
		this.#host.openFileTab(nodeId, tabPath, {
			line: targetLine,
			column: targetCol,
			focus: true,
			...(sourceGroupId ? { sourceGroupId } : {}),
		});
	}

	setFileVisibility(nodeId: string, rawPath: string, visible: boolean): void {
		const key = this.#bKey(nodeId, rawPath);
		const desired = this.#desiredModels.get(key);
		if (desired) desired.visible = visible;

		const reg = this.#nodes.get(nodeId);
		const binding = this.#bindingsByKey.get(key);
		if (!reg || !reg.lsp.supported || !binding || binding.closed) return;
		const changed = binding.visible !== visible;
		binding.visible = visible;
		if (visible && !binding.opened && !binding.opening && !binding.tooLarge && binding.state !== "installing") {
			void this.#reopenBinding(binding);
			return;
		}
		if (!changed || !binding.opened) return;
		reg.lsp.focus({
			bindingId: binding.bindingId,
			...(binding.projectRoot ? { projectRoot: binding.projectRoot } : {}),
			filePath: binding.path,
			visible,
		});
	}

	closeFileBinding(nodeId: string, rawPath: string): void {
		const path = normalizePosixPath(rawPath);
		this.#forgetDesiredModel(nodeId, path);
		const binding = this.#bindingsByKey.get(this.#bKey(nodeId, path));
		if (!binding) return;
		this.#closeBindingLocal(binding, true);
	}

	#closeBindingLocal(binding: DocBinding, notifyDaemon: boolean): void {
		if (binding.closed) return;
		binding.closed = true;
		if (binding.debounceTimer) clearTimeout(binding.debounceTimer);
		if (binding.retryTimer) clearTimeout(binding.retryTimer);
		for (const d of binding.disposables) d.dispose();
		binding.disposables = [];
		this.#clearMarkersForBinding(binding);
		this.#bindingsByKey.delete(this.#bKey(binding.nodeId, binding.path));
		this.#bindingsById.delete(binding.bindingId);
		if (notifyDaemon) {
			const reg = this.#nodes.get(binding.nodeId);
			if (reg?.lsp.supported) {
				void reg.lsp.close({ bindingId: binding.bindingId }).catch(() => {});
			}
		}
		this.#emitStatus();
	}

	// -----------------------------------------------------------------------------------------------------------
	// Incoming Node Events (`lsp.state`, `lsp.diagnostics`, `lsp.doc_state`, reconnect)

	#onLspStateEvent(nodeId: string, event: LspStateEvent): void {
		if (event.state === "ready") {
			for (const b of this.#bindingsByKey.values()) {
				if (b.nodeId !== nodeId) continue;
				if (b.serverId === event.serverId && (!event.projectRoot || b.projectRoot === event.projectRoot)) {
					b.state = "ready";
					b.error = undefined;
					if (event.version) b.version = event.version;
					this.#updateLanguageTriggers(
						b.model.getLanguageId(),
						event.completionTriggerCharacters,
						event.signatureTriggerCharacters,
					);
					if (!b.opened && !b.opening && !b.tooLarge && b.visible) {
						void this.#reopenBinding(b);
					}
				}
			}
		} else {
			for (const b of this.#bindingsByKey.values()) {
				if (b.nodeId !== nodeId) continue;
				if (b.serverId === event.serverId && (!event.projectRoot || b.projectRoot === event.projectRoot)) {
					const wasInstallingOrMissing = b.state === "installing" || b.state === "missing" || b.state === "not_installed";
					b.state = event.state;
					b.error = event.error;
					b.retryAfterMs = event.retryAfterMs;
					if (event.source) b.source = event.source;
					if (event.version) b.version = event.version;
					// When managed installation completes (`state: "stopped", source: "managed"`), auto-reopen visible tabs immediately!
					if (
						event.state === "stopped" &&
						(wasInstallingOrMissing || event.source === "managed") &&
						!b.opened &&
						!b.opening &&
						!b.tooLarge &&
						b.visible
					) {
						void this.#reopenBinding(b);
					} else if (
						(event.state === "crashed" || event.state === "memory_pressured" || event.state === "starting") &&
						event.retryAfterMs &&
						b.visible &&
						!b.opened
					) {
						this.#scheduleBindingReopen(b, event.retryAfterMs);
					}
				}
			}
		}
		this.#emitStatus();
	}

	#onLspDiagnosticsEvent(nodeId: string, event: LspDiagnosticsEvent): void {
		const reg = this.#nodes.get(nodeId);
		if (!reg) return;
		const canonical = normalizePosixPath(event.filePath);
		const tabPath = reg.canonicalToTabPath.get(canonical) ?? canonical;
		const binding = this.#bindingsByKey.get(this.#bKey(nodeId, tabPath));
		if (!binding || binding.closed) return;

		if (binding.opening && !binding.opened) {
			// Buffer up to 1 latest early `lsp.diagnostics` per doc while `lsp.open` is in flight!
			binding.pendingEarlyDiag = event;
			return;
		}
		this.#applyDiagnosticsToBinding(binding, event);
	}

	#applyDiagnosticsToBinding(binding: DocBinding, event: LspDiagnosticsEvent): void {
		if (binding.closed || !binding.inSync) return;
		// Strict versioned + diagPubSeq ABA check!
		if (event.docInstanceId !== binding.docInstanceId) return;
		if (!event.unversioned && event.serverDocVersion !== binding.serverDocVersion) return;
		if (event.diagPubSeq < binding.lastDiagPubSeq) return;
		if (event.docHash !== binding.currentBufHash) return;

		binding.lastDiagPubSeq = event.diagPubSeq;
		binding.lastDiagnosticsEvent = event;
		binding.diagnosticsStale = false;

		const markers: monaco.editor.IMarkerData[] = event.diagnostics.map((d) => ({
			severity: lspSeverityToMonaco(d.severity),
			startLineNumber: Math.max(1, d.range.start.line + 1),
			startColumn: Math.max(1, d.range.start.character + 1),
			endLineNumber: Math.max(1, d.range.end.line + 1),
			endColumn: Math.max(1, d.range.end.character + 1),
			message: d.message,
			...(d.code !== undefined ? { code: d.code } : {}),
			...(d.source !== undefined ? { source: d.source } : {}),
			...(d.tags ? { tags: d.tags } : {}),
		}));

		if (!binding.model.isDisposed()) {
			monaco.editor.setModelMarkers(binding.model, `${MARKER_OWNER_PREFIX}${binding.nodeId}`, markers);
		}
		this.#emitStatus();
	}

	#onLspDocStateEvent(nodeId: string, event: LspDocStateEvent): void {
		const binding = this.#bindingsById.get(event.bindingId);
		if (!binding || binding.nodeId !== nodeId || binding.closed) return;

		if (event.reason === "diagnostics_evicted") {
			// Keep open binding alive! Clear stale markers & mark `diagnosticsStale = true` for 1-click Re-check!
			this.#clearMarkersForBinding(binding);
			binding.diagnosticsStale = true;
			binding.lastDiagnosticsEvent = undefined;
			this.#emitStatus();
			return;
		}

		if (
			event.reason === "resync_required" ||
			event.reason === "restarting" ||
			event.reason === "memory_pressured" ||
			event.reason === "server_crashed" ||
			event.reason === "server_stopped"
		) {
			this.#clearMarkersForBinding(binding);
			binding.opened = false;
			binding.inSync = false;
			binding.isOwner = false;
			binding.lastDiagnosticsEvent = undefined;
			binding.lastDiagPubSeq = 0;
			binding.state =
				event.reason === "server_crashed"
					? "crashed"
					: event.reason === "memory_pressured"
						? "memory_pressured"
						: event.reason === "restarting"
							? "starting"
							: event.reason === "resync_required" && binding.visible
								? "starting"
								: "stopped";
			if (event.reason === "resync_required" && binding.visible) {
				void this.#reopenBinding(binding);
			}
			this.#emitStatus();
			return;
		}

		// Sync / ownership transition (`ownership_gained`, `ownership_lost`, `reverted_to_disk`, `synced`, `diverged`)
		const prevVer = binding.serverDocVersion;
		binding.isOwner = event.isOwner;
		binding.inSync = event.inSync;
		if (event.docInstanceId !== undefined) binding.docInstanceId = event.docInstanceId;
		if (event.serverDocVersion !== undefined) {
			if (prevVer !== undefined && event.serverDocVersion !== prevVer) {
				binding.lastDiagnosticsEvent = undefined;
				binding.lastDiagPubSeq = 0;
			}
			binding.serverDocVersion = event.serverDocVersion;
		}
		if (!event.inSync) {
			this.#clearMarkersForBinding(binding);
		}
		// NOTE: on `reason === "synced"` after `recheck: true`, keep `diagnosticsStale` true until matching `lsp.diagnostics` arrives!
		this.#emitStatus();
	}

	async #onNodeReconnect(nodeId: string): Promise<void> {
		this.#clearPreviewLruForNode(nodeId);
		// Bind any desired open models that have not yet created a DocBinding (e.g. opened while disconnected!)
		for (const d of [...this.#desiredModels.values()]) {
			if (d.nodeId !== nodeId) continue;
			if (d.model.isDisposed?.()) {
				this.#forgetDesiredModel(nodeId, d.path, d.model);
				continue;
			}
			if (!this.#bindingsByKey.has(this.#bKey(nodeId, d.path))) {
				void this.syncFileModel(d.nodeId, d.path, d.model, {
					modelIncarnation: d.modelIncarnation,
					visible: d.visible,
					localRevision: d.localRevision,
					...(d.expectedDiskHash !== undefined ? { expectedDiskHash: d.expectedDiskHash } : {}),
					...(d.isDirty !== undefined ? { isDirty: d.isDirty } : {}),
				});
			}
		}

		const bindings = [...this.#bindingsByKey.values()].filter((b) => b.nodeId === nodeId && !b.closed && !b.tooLarge && !b.opening);
		if (bindings.length === 0) return;
		// Focused / visible tabs first, then stagger background tabs!
		bindings.sort((a, b) => Number(b.visible) - Number(a.visible));
		for (let i = 0; i < bindings.length; i++) {
			const b = bindings[i]!;
			if (i === 0 && b.visible) {
				void this.#reopenBinding(b);
			} else {
				this.#scheduleBindingReopen(b, 80 * i);
			}
		}
	}

	#clearMarkersForBinding(binding: DocBinding): void {
		if (!binding.model.isDisposed()) {
			monaco.editor.setModelMarkers(binding.model, `${MARKER_OWNER_PREFIX}${binding.nodeId}`, []);
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Dynamic Trigger Characters & Global Monaco Providers

	#updateLanguageTriggers(
		monacoLanguageId: string,
		completionChars?: readonly string[],
		signatureChars?: readonly string[],
	): void {
		if (completionChars && completionChars.length > 0 && typeof monaco.languages.registerCompletionItemProvider === "function") {
			const prev = this.#completionProviders.get(monacoLanguageId);
			const nextKey = completionChars.join("\0");
			if (!prev || prev.triggerChars.join("\0") !== nextKey) {
				prev?.disposable.dispose();
				const chars = [...completionChars];
				const disposable = monaco.languages.registerCompletionItemProvider(
					monacoLanguageId,
					this.#createCompletionProvider(chars),
				);
				this.#completionProviders.set(monacoLanguageId, { triggerChars: chars, disposable });
			}
		}
		if (signatureChars && signatureChars.length > 0 && typeof monaco.languages.registerSignatureHelpProvider === "function") {
			const prev = this.#signatureProviders.get(monacoLanguageId);
			const nextKey = signatureChars.join("\0");
			if (!prev || prev.triggerChars.join("\0") !== nextKey) {
				prev?.disposable.dispose();
				const chars = [...signatureChars];
				const disposable = monaco.languages.registerSignatureHelpProvider(
					monacoLanguageId,
					this.#createSignatureHelpProvider(chars),
				);
				this.#signatureProviders.set(monacoLanguageId, { triggerChars: chars, disposable });
			}
		}
	}

	#installGlobalProvidersAndCommands(): void {
		for (const lang of LSP_MONACO_LANGUAGES) {
			if (typeof monaco.languages.registerCompletionItemProvider === "function") {
				const compDisp = monaco.languages.registerCompletionItemProvider(lang, this.#createCompletionProvider([]));
				this.#completionProviders.set(lang, { triggerChars: [], disposable: compDisp });
			}
			if (typeof monaco.languages.registerSignatureHelpProvider === "function") {
				const sigDisp = monaco.languages.registerSignatureHelpProvider(lang, this.#createSignatureHelpProvider([]));
				this.#signatureProviders.set(lang, { triggerChars: [], disposable: sigDisp });
			}
			if (typeof monaco.languages.registerHoverProvider === "function") {
				this.#staticDisposables.push(
					monaco.languages.registerHoverProvider(lang, {
						provideHover: (model, position, token) => this.#provideHover(model, position, token),
					}),
				);
			}
			if (typeof monaco.languages.registerDefinitionProvider === "function") {
				this.#staticDisposables.push(
					monaco.languages.registerDefinitionProvider(lang, {
						provideDefinition: (model, position, token) => this.#provideDefinition(model, position, token, "definition"),
					}),
				);
			}
			if (typeof monaco.languages.registerTypeDefinitionProvider === "function") {
				this.#staticDisposables.push(
					monaco.languages.registerTypeDefinitionProvider(lang, {
						provideTypeDefinition: (model, position, token) => this.#provideDefinition(model, position, token, "typeDefinition"),
					}),
				);
			}
			if (typeof monaco.languages.registerReferenceProvider === "function") {
				this.#staticDisposables.push(
					monaco.languages.registerReferenceProvider(lang, {
						provideReferences: (model, position, context, token) => this.#provideReferences(model, position, context, token),
					}),
				);
			}
			if (typeof monaco.languages.registerCodeActionProvider === "function") {
				this.#staticDisposables.push(
					monaco.languages.registerCodeActionProvider(lang, {
						provideCodeActions: (model, range, context, token) => this.#provideCodeActions(model, range, context, token),
					}),
				);
			}
		}

		if (typeof monaco.editor.registerCommand === "function") {
			// Binding-fenced Pika-command Code Action execution (`edit: undefined`, strict live checks!)
			this.#staticDisposables.push(
				monaco.editor.registerCommand("pika.lsp.applyCodeAction", (_accessor, payload: unknown) => {
					this.#executePikaCodeAction(payload);
				}),
				monaco.editor.registerCommand("pika.lsp.fixWithAgent", (_accessor, payload: unknown) => {
					if (payload && typeof payload === "object" && "kind" in payload) {
						this.#host.onFixWithAgent?.(payload as SurfaceContextChip);
					}
				}),
			);

			// Unified Pika drawer command overrides (intercepting built-in context-menu / shortcut Peek & References!)
			for (const cmdId of DRAWER_COMMAND_IDS) {
				const kind: LspDrawerKind =
					cmdId === "editor.action.peekDefinition"
						? "definition"
						: cmdId === "editor.action.peekTypeDefinition"
							? "typeDefinition"
							: "references";
				this.#staticDisposables.push(
					monaco.editor.registerCommand(cmdId, () => {
						const editor = this.#findFocusedOrFirstEditor();
						if (editor) void this.openPikaLspDrawer(editor, kind);
					}),
				);
			}

			// Global node-scoped `F8` / `Shift+F8` overrides
			this.#staticDisposables.push(
				monaco.editor.registerCommand("editor.action.marker.nextInFiles", () => {
					const nodeId = this.#activeNodeId ?? this.#findFocusedOrFirstEditorState()?.nodeId;
					if (nodeId) this.navigateNodeMarkers(nodeId, 1, this.#findFocusedOrFirstEditorState()?.sourceGroupId);
				}),
				monaco.editor.registerCommand("editor.action.marker.prevInFiles", () => {
					const nodeId = this.#activeNodeId ?? this.#findFocusedOrFirstEditorState()?.nodeId;
					if (nodeId) this.navigateNodeMarkers(nodeId, -1, this.#findFocusedOrFirstEditorState()?.sourceGroupId);
				}),
			);
		}

		// Editor opener: ALWAYS returns `false` so same-file `pika-node://` jumps let StandaloneCodeEditorService
		// move cursor & flash symbolHighlight, while cross-file `pika-node://`, `pika-preview://`, and `pika-readonly://`
		// open the target tab cleanly without polluting the source editor!
		if (typeof monaco.editor.registerEditorOpener === "function") {
			this.#staticDisposables.push(
				monaco.editor.registerEditorOpener({
					openCodeEditor: (source, resource, selectionOrPosition) => {
						const parsed = parseCustomLspUri(resource);
						if (!parsed) return false;

						const line =
							selectionOrPosition && "startLineNumber" in selectionOrPosition
								? selectionOrPosition.startLineNumber
								: selectionOrPosition && "lineNumber" in selectionOrPosition
									? selectionOrPosition.lineNumber
									: undefined;
						const column =
							selectionOrPosition && "startColumn" in selectionOrPosition
								? selectionOrPosition.startColumn
								: selectionOrPosition && "column" in selectionOrPosition
									? selectionOrPosition.column
									: undefined;

						// Same-file `pika-node://` -> return `false` immediately so StandaloneCodeEditorService jumps & highlights in place!
						if (parsed.scheme === "pika-node" && source.getModel()?.uri.toString() === resource.toString()) {
							return false;
						}

						const sourceState = this.#mountedEditors.get(source as monaco.editor.IStandaloneCodeEditor);
						if (parsed.scheme === "pika-readonly") {
							const targetLine = Number.parseInt(parsed.query.get("targetLine") ?? "", 10) || line || 1;
							const gen = parsed.query.get("gen") || undefined;
							this.#host.openReadOnlyTargetTab(parsed.nodeId, parsed.path, {
								targetLine,
								column: column ?? 1,
								startLine: Math.max(1, targetLine - 500),
								...(gen ? { generationId: gen } : {}),
								focus: true,
							});
							return false;
						}

						this.#host.openFileTab(parsed.nodeId, parsed.path, {
							...(line !== undefined ? { line } : {}),
							...(column !== undefined ? { column } : {}),
							focus: true,
							...(sourceState?.sourceGroupId ? { sourceGroupId: sourceState.sourceGroupId } : {}),
						});
						return false;
					},
				}),
			);
		}
	}

	#installWindowListeners(): void {
		if (typeof window === "undefined") return;
		const bumpAll = () => {
			for (const state of this.#mountedEditors.values()) {
				state.interactionGen++;
				state.hoveredWordRange = null;
			}
		};
		const onKeyUp = (e: KeyboardEvent) => {
			if (e.key === "Meta" || e.key === "Control") bumpAll();
		};
		window.addEventListener("keyup", onKeyUp);
		window.addEventListener("blur", bumpAll);
		this.#windowCleanup = () => {
			window.removeEventListener("keyup", onKeyUp);
			window.removeEventListener("blur", bumpAll);
		};
	}

	// -----------------------------------------------------------------------------------------------------------
	// Monaco Language Providers (Universal `!binding.inSync` Guard!)

	#resolveSyncedBindingForModel(model: monaco.editor.ITextModel): { reg: NodeRegistration; binding: DocBinding } | undefined {
		const parsed = parseNodeFileUri(model.uri);
		if (!parsed) return undefined;
		const reg = this.#nodes.get(parsed.nodeId);
		if (!reg || !reg.lsp.supported) return undefined;
		const binding = this.#bindingsByKey.get(this.#bKey(parsed.nodeId, parsed.path));
		if (!binding || binding.closed || !binding.opened || !binding.inSync || !binding.projectRoot) return undefined;
		return { reg, binding };
	}

	#bridgeCancellationToken(token: monaco.CancellationToken): { signal: AbortSignal; dispose: () => void } {
		const controller = new AbortController();
		if (token.isCancellationRequested) {
			controller.abort("monaco_cancelled");
			return { signal: controller.signal, dispose: () => {} };
		}
		const sub = token.onCancellationRequested(() => controller.abort("monaco_cancelled"));
		return { signal: controller.signal, dispose: () => sub.dispose() };
	}

	async #provideHover(
		model: monaco.editor.ITextModel,
		position: monaco.Position,
		token: monaco.CancellationToken,
	): Promise<monaco.languages.Hover | null> {
		const ctx = this.#resolveSyncedBindingForModel(model);
		if (!ctx) return null;
		await this.flushPendingChanges(ctx.binding.nodeId, ctx.binding.path);
		if (!ctx.binding.inSync || token.isCancellationRequested) return null;

		const cancel = this.#bridgeCancellationToken(token);
		try {
			const reply = await ctx.reg.lsp.request(
				{
					projectRoot: ctx.binding.projectRoot!,
					filePath: ctx.binding.path,
					bindingId: ctx.binding.bindingId,
					docVersion: ctx.binding.lastAckDocVersion || 1,
					method: "hover",
					position: monacoPosToLsp(position),
				},
				cancel.signal,
			);
			if (!reply.ok || !reply.result || !ctx.binding.inSync) return null;
			return {
				contents: [{ value: reply.result.contents, isTrusted: false, supportHtml: false }],
				...(reply.result.range ? { range: lspRangeToMonaco(reply.result.range) } : {}),
			};
		} catch (err) {
			if (!isLspCallerAbortError(err)) return null;
			return null;
		} finally {
			cancel.dispose();
		}
	}

	#captureEditorStateForModel(model: monaco.editor.ITextModel): MountedEditorState | undefined {
		if (
			this.#lastPointerEditor &&
			!this.#lastPointerEditor.editorDisposed &&
			this.#lastPointerEditor.editor.getModel() === model
		) {
			return this.#lastPointerEditor;
		}
		let firstMatch: MountedEditorState | undefined;
		for (const state of this.#mountedEditors.values()) {
			if (state.editorDisposed || state.editor.getModel() !== model) continue;
			if (typeof state.editor.hasTextFocus === "function" && state.editor.hasTextFocus()) {
				return state;
			}
			firstMatch ??= state;
		}
		return firstMatch;
	}

	async #provideDefinition(
		model: monaco.editor.ITextModel,
		position: monaco.Position,
		token: monaco.CancellationToken,
		method: "definition" | "typeDefinition",
	): Promise<monaco.languages.LocationLink[] | null> {
		const ctx = this.#resolveSyncedBindingForModel(model);
		if (!ctx) return null;

		// Synchronously at call entry (BEFORE any `await`!), capture editor state, line-qualified hoveredWordRange, and entryInteractionGen!
		const capturedEditorState = this.#captureEditorStateForModel(model);
		const word = typeof model.getWordAtPosition === "function" ? model.getWordAtPosition(position) : null;
		if (capturedEditorState) {
			capturedEditorState.hoveredWordRange = word
				? new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn)
				: null;
		}
		const entryInteractionGen = capturedEditorState?.interactionGen;

		await this.flushPendingChanges(ctx.binding.nodeId, ctx.binding.path);
		if (!ctx.binding.inSync || token.isCancellationRequested) return null;
		if (
			capturedEditorState &&
			(capturedEditorState.editorDisposed ||
				capturedEditorState.editor.getModel() !== model ||
				capturedEditorState.interactionGen !== entryInteractionGen)
		) {
			return null;
		}

		const cancel = this.#bridgeCancellationToken(token);
		try {
			const reply = await ctx.reg.lsp.request(
				{
					projectRoot: ctx.binding.projectRoot!,
					filePath: ctx.binding.path,
					bindingId: ctx.binding.bindingId,
					docVersion: ctx.binding.lastAckDocVersion || 1,
					method,
					position: monacoPosToLsp(position),
				},
				cancel.signal,
			);
			if (!reply.ok || !ctx.binding.inSync || reply.result.locations.length === 0) return null;
			// Re-check entryInteractionGen BEFORE returning definitions (covers single & multi-def cancellation during `await lsp.request`!)
			if (
				capturedEditorState &&
				(capturedEditorState.editorDisposed ||
					capturedEditorState.editor.getModel() !== model ||
					capturedEditorState.interactionGen !== entryInteractionGen)
			) {
				return null;
			}

			this.#pruneExpiredHoverContexts();

			return reply.result.locations.map((loc): monaco.languages.LocationLink => {
				const originSelectionRange = loc.originSelectionRange ? lspRangeToMonaco(loc.originSelectionRange) : undefined;
				if (loc.readOnlyTarget) {
					const startLine = Math.max(1, loc.targetSelectionRange.start.line + 1);
					const hoverId = capturedEditorState
						? this.#registerHoverContext(capturedEditorState, model, entryInteractionGen!)
						: undefined;
					const uri = buildReadOnlyTargetUri(ctx.binding.nodeId, loc.filePath, {
						start: startLine,
						targetLine: startLine,
						...(hoverId ? { hoverId } : {}),
					});
					return {
						uri,
						range: clipReadOnlyPreviewRange(loc.targetRange, startLine, READONLY_PREVIEW_MAX_LINES),
						targetSelectionRange: clipReadOnlyPreviewRange(loc.targetSelectionRange, startLine, READONLY_PREVIEW_MAX_LINES),
						...(originSelectionRange ? { originSelectionRange } : {}),
					};
				}

				const mappedPath = ctx.reg.canonicalToTabPath.get(normalizePosixPath(loc.filePath)) ?? normalizePosixPath(loc.filePath);
				const liveEntry = modelRegistry.peek(ctx.binding.nodeId, mappedPath);
				if (liveEntry && !liveEntry.model.isDisposed()) {
					// Already open editable tab -> bare `pika-node://` (ZERO `?hoverId=`) preserving same-file F12 jump + highlight!
					return {
						uri: liveEntry.model.uri,
						range: lspRangeToMonaco(loc.targetRange),
						targetSelectionRange: lspRangeToMonaco(loc.targetSelectionRange),
						...(originSelectionRange ? { originSelectionRange } : {}),
					};
				}

				const hoverId = capturedEditorState
					? this.#registerHoverContext(capturedEditorState, model, entryInteractionGen!)
					: undefined;
				return {
					uri: buildPreviewFileUri(ctx.binding.nodeId, mappedPath, hoverId),
					range: lspRangeToMonaco(loc.targetRange),
					targetSelectionRange: lspRangeToMonaco(loc.targetSelectionRange),
					...(originSelectionRange ? { originSelectionRange } : {}),
				};
			});
		} catch {
			return null;
		} finally {
			cancel.dispose();
		}
	}

	async #provideReferences(
		model: monaco.editor.ITextModel,
		position: monaco.Position,
		context: monaco.languages.ReferenceContext,
		token: monaco.CancellationToken,
	): Promise<monaco.languages.Location[] | null> {
		const ctx = this.#resolveSyncedBindingForModel(model);
		if (!ctx) return null;
		await this.flushPendingChanges(ctx.binding.nodeId, ctx.binding.path);
		if (!ctx.binding.inSync || token.isCancellationRequested) return null;

		const cancel = this.#bridgeCancellationToken(token);
		try {
			const reply = await ctx.reg.lsp.request(
				{
					projectRoot: ctx.binding.projectRoot!,
					filePath: ctx.binding.path,
					bindingId: ctx.binding.bindingId,
					docVersion: ctx.binding.lastAckDocVersion || 1,
					method: "references",
					position: monacoPosToLsp(position),
					context: { includeDeclaration: context.includeDeclaration },
				},
				cancel.signal,
			);
			if (!reply.ok || !ctx.binding.inSync) return null;
			return reply.result.locations.map((loc) => {
				const mappedPath = ctx.reg.canonicalToTabPath.get(normalizePosixPath(loc.filePath)) ?? normalizePosixPath(loc.filePath);
				const uri = loc.readOnlyTarget
					? buildReadOnlyTargetUri(ctx.binding.nodeId, loc.filePath, {
							start: Math.max(1, loc.targetSelectionRange.start.line + 1),
							targetLine: Math.max(1, loc.targetSelectionRange.start.line + 1),
						})
					: buildNodeFileUri(ctx.binding.nodeId, mappedPath);
				return { uri, range: lspRangeToMonaco(loc.targetSelectionRange) };
			});
		} catch {
			return null;
		} finally {
			cancel.dispose();
		}
	}

	#createCompletionProvider(triggerCharacters: string[]): monaco.languages.CompletionItemProvider {
		return {
			...(triggerCharacters.length > 0 ? { triggerCharacters } : {}),
			provideCompletionItems: async (model, position, context, token) => {
				const ctx = this.#resolveSyncedBindingForModel(model);
				if (!ctx) return null;
				await this.flushPendingChanges(ctx.binding.nodeId, ctx.binding.path);
				if (!ctx.binding.inSync || token.isCancellationRequested) return null;

				const cancel = this.#bridgeCancellationToken(token);
				try {
					const reply = await ctx.reg.lsp.request(
						{
							projectRoot: ctx.binding.projectRoot!,
							filePath: ctx.binding.path,
							bindingId: ctx.binding.bindingId,
							docVersion: ctx.binding.lastAckDocVersion || 1,
							method: "completion",
							position: monacoPosToLsp(position),
							context: {
								triggerKind: monacoCompletionTriggerToLsp(context.triggerKind),
								...(context.triggerCharacter ? { triggerCharacter: context.triggerCharacter } : {}),
							},
						},
						cancel.signal,
					);
					if (!reply.ok || !ctx.binding.inSync) return null;

					const word = model.getWordUntilPosition(position);
					const defaultRange = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
					const suggestions: monaco.languages.CompletionItem[] = reply.result.items.map((item) => {
						let range: monaco.IRange | { insert: monaco.IRange; replace: monaco.IRange } = defaultRange;
						let insertText = item.insertText ?? item.label;
						if (item.textEdit) {
							range = lspRangeToMonaco(item.textEdit.range);
							insertText = item.textEdit.newText;
						} else if (item.insertReplaceEdit) {
							range = {
								insert: lspRangeToMonaco(item.insertReplaceEdit.insert),
								replace: lspRangeToMonaco(item.insertReplaceEdit.replace),
							};
							insertText = item.insertReplaceEdit.newText;
						}
						const monacoItem: monaco.languages.CompletionItem & {
							_pikaResolve?: { nodeId: string; path: string; token: string };
						} = {
							label: item.label,
							kind: lspCompletionItemKindToMonaco(item.kind),
							insertText,
							range,
							...(item.insertTextFormat === "snippet" ? { insertTextRules: 4 } : {}),
							...(item.detail !== undefined ? { detail: item.detail } : {}),
							...(item.documentation !== undefined
								? { documentation: { value: item.documentation, isTrusted: false, supportHtml: false } }
								: {}),
							...(item.sortText !== undefined ? { sortText: item.sortText } : {}),
							...(item.filterText !== undefined ? { filterText: item.filterText } : {}),
							...(item.resolveToken
								? { _pikaResolve: { nodeId: ctx.binding.nodeId, path: ctx.binding.path, token: item.resolveToken } }
								: {}),
						};
						return monacoItem;
					});

					return { incomplete: reply.result.isIncomplete, suggestions };
				} catch {
					return null;
				} finally {
					cancel.dispose();
				}
			},
			resolveCompletionItem: async (item, token) => {
				const meta = (item as { _pikaResolve?: { nodeId: string; path: string; token: string } })._pikaResolve;
				if (!meta) return item;
				const reg = this.#nodes.get(meta.nodeId);
				const binding = this.#bindingsByKey.get(this.#bKey(meta.nodeId, meta.path));
				if (!reg || !binding || binding.closed || !binding.inSync || !binding.projectRoot) return item;

				const cancel = this.#bridgeCancellationToken(token);
				try {
					const reply = await reg.lsp.request(
						{
							projectRoot: binding.projectRoot,
							filePath: binding.path,
							bindingId: binding.bindingId,
							docVersion: binding.lastAckDocVersion || 1,
							method: "completionResolve",
							context: { resolveToken: meta.token },
						},
						cancel.signal,
					);
					if (!reply.ok || !binding.inSync) return item;
					return {
						...item,
						...(reply.result.detail !== undefined ? { detail: reply.result.detail } : {}),
						...(reply.result.documentation !== undefined
							? { documentation: { value: reply.result.documentation, isTrusted: false, supportHtml: false } }
							: {}),
					};
				} catch {
					return item;
				} finally {
					cancel.dispose();
				}
			},
		};
	}

	#createSignatureHelpProvider(triggerCharacters: string[]): monaco.languages.SignatureHelpProvider {
		return {
			signatureHelpTriggerCharacters: triggerCharacters,
			signatureHelpRetriggerCharacters: [","],
			provideSignatureHelp: async (model, position, token, context) => {
				const ctx = this.#resolveSyncedBindingForModel(model);
				if (!ctx) return null;
				await this.flushPendingChanges(ctx.binding.nodeId, ctx.binding.path);
				if (!ctx.binding.inSync || token.isCancellationRequested) return null;

				const cancel = this.#bridgeCancellationToken(token);
				try {
					const reply = await ctx.reg.lsp.request(
						{
							projectRoot: ctx.binding.projectRoot!,
							filePath: ctx.binding.path,
							bindingId: ctx.binding.bindingId,
							docVersion: ctx.binding.lastAckDocVersion || 1,
							method: "signatureHelp",
							position: monacoPosToLsp(position),
							context: {
								triggerKind: monacoSignatureTriggerToLsp(context.triggerKind),
								...(context.triggerCharacter ? { triggerCharacter: context.triggerCharacter } : {}),
								isRetrigger: context.isRetrigger,
							},
						},
						cancel.signal,
					);
					if (!reply.ok || !reply.result || !ctx.binding.inSync || reply.result.signatures.length === 0) return null;
					// Default missing SignatureHelp fields & clamp bounds per Monaco parameterHintsWidget.js:161-167!
					const signatures: monaco.languages.SignatureInformation[] = reply.result.signatures.map((sig) => {
						const parameters: monaco.languages.ParameterInformation[] = (sig.parameters ?? []).map((p) => {
							const paramLabel: string | [number, number] =
								typeof p.label === "string" ? p.label : [p.label[0] ?? 0, p.label[1] ?? 0];
							return {
								label: paramLabel,
								...(p.documentation !== undefined
									? { documentation: { value: p.documentation, isTrusted: false, supportHtml: false } }
									: {}),
							};
						});
						const activeParameter =
							sig.activeParameter !== undefined && parameters.length > 0
								? Math.max(0, Math.min(parameters.length - 1, sig.activeParameter))
								: undefined;
						return {
							label: sig.label,
							parameters,
							...(sig.documentation !== undefined
								? { documentation: { value: sig.documentation, isTrusted: false, supportHtml: false } }
								: {}),
							...(activeParameter !== undefined ? { activeParameter } : {}),
						};
					});
					const activeSignature = Math.max(0, Math.min(signatures.length - 1, reply.result.activeSignature ?? 0));
					const activeSigParams = signatures[activeSignature]?.parameters.length ?? 0;
					const activeParameter =
						activeSigParams > 0 ? Math.max(0, Math.min(activeSigParams - 1, reply.result.activeParameter ?? 0)) : 0;

					return {
						value: { signatures, activeSignature, activeParameter },
						dispose() {},
					};
				} catch {
					return null;
				} finally {
					cancel.dispose();
				}
			},
		};
	}

	async #provideCodeActions(
		model: monaco.editor.ITextModel,
		range: monaco.Range,
		context: monaco.languages.CodeActionContext,
		token: monaco.CancellationToken,
	): Promise<monaco.languages.CodeActionList | null> {
		const ctx = this.#resolveSyncedBindingForModel(model);
		if (!ctx) return null;
		await this.flushPendingChanges(ctx.binding.nodeId, ctx.binding.path);
		if (!ctx.binding.inSync || token.isCancellationRequested) return null;

		// Snapshot ALL binding & model fence versions strictly BEFORE `await lsp.request` so in-flight edits invalidate stale actions!
		const capturedBindingId = ctx.binding.bindingId;
		const capturedDocInstanceId = ctx.binding.docInstanceId;
		const capturedServerDocVersion = ctx.binding.serverDocVersion;
		const capturedModelIncarnation = ctx.binding.modelIncarnation;
		const capturedVersionId = model.getVersionId();
		const capturedAltVersionId = model.getAlternativeVersionId();
		if (capturedDocInstanceId === undefined || capturedServerDocVersion === undefined) return null;

		const wireDiags: LspDiagnostic[] = context.markers.slice(0, 16).map((m) => ({
			range: {
				start: { line: Math.max(0, m.startLineNumber - 1), character: Math.max(0, m.startColumn - 1) },
				end: { line: Math.max(0, m.endLineNumber - 1), character: Math.max(0, m.endColumn - 1) },
			},
			severity: monacoSeverityToLsp(m.severity),
			message: m.message,
			...(typeof m.code === "string" ? { code: m.code } : typeof m.code === "object" && m.code ? { code: m.code.value } : {}),
			...(m.source ? { source: m.source } : {}),
		}));

		const cancel = this.#bridgeCancellationToken(token);
		try {
			const reply = await ctx.reg.lsp.request(
				{
					projectRoot: ctx.binding.projectRoot!,
					filePath: ctx.binding.path,
					bindingId: capturedBindingId,
					docVersion: ctx.binding.lastAckDocVersion || 1,
					method: "codeAction",
					range: monacoRangeToLsp(range),
					context: {
						...(context.only ? { only: [context.only] } : {}),
						diagnostics: wireDiags,
					},
				},
				cancel.signal,
			);
			// Discard stale code actions if document or binding mutated while `codeAction` was in flight!
			if (
				ctx.binding.closed ||
				!ctx.binding.inSync ||
				ctx.binding.bindingId !== capturedBindingId ||
				ctx.binding.docInstanceId !== capturedDocInstanceId ||
				ctx.binding.serverDocVersion !== capturedServerDocVersion ||
				model.isDisposed() ||
				model.getVersionId() !== capturedVersionId ||
				model.getAlternativeVersionId() !== capturedAltVersionId
			) {
				return null;
			}

			const actions: monaco.languages.CodeAction[] = [];

			if (reply.ok) {
				for (const act of reply.result.actions) {
					actions.push({
						title: act.title,
						...(act.kind ? { kind: act.kind } : {}),
						...(act.isPreferred ? { isPreferred: true } : {}),
						edit: undefined,
						command: {
							id: "pika.lsp.applyCodeAction",
							title: act.title,
							arguments: [
								{
									nodeId: ctx.binding.nodeId,
									path: ctx.binding.path,
									bindingId: capturedBindingId,
									docInstanceId: capturedDocInstanceId,
									serverDocVersion: capturedServerDocVersion,
									model,
									modelIncarnation: capturedModelIncarnation,
									versionId: capturedVersionId,
									altVersionId: capturedAltVersionId,
									rawEdits: act.edits,
								},
							],
						},
					});
				}
			}

			// Offer "Fix with Agent" action whenever diagnostics exist at range and host callback is wired!
			if (this.#host.onFixWithAgent && context.markers.length > 0) {
				const topMarker = context.markers[0]!;
				const chip: SurfaceContextChip = {
					id: `lsp-err:${ctx.binding.path}:${topMarker.startLineNumber}:${topMarker.message.slice(0, 32)}`,
					kind: "compile-error",
					label: `${ctx.binding.path.split("/").pop() ?? ctx.binding.path}:${topMarker.startLineNumber}`,
					file: ctx.binding.path,
					startLine: topMarker.startLineNumber,
					endLine: topMarker.endLineNumber,
					snippet: context.markers.map((m) => `L${m.startLineNumber}: ${m.message}`).join("\n"),
					dismissible: true,
				};
				actions.push({
					title: "Fix with Agent",
					kind: "quickfix",
					command: { id: "pika.lsp.fixWithAgent", title: "Fix with Agent", arguments: [chip] },
				});
			}

			return { actions, dispose() {} };
		} catch {
			return null;
		} finally {
			cancel.dispose();
		}
	}

	/**
	 * Binding-fenced Code Action executor (RFC-011 §4.3.1 #5):
	 * Re-verifies live binding sync + generation, `modelIncarnation`, `versionId`, `altVersionId`,
	 * raw non-reversed coordinates BEFORE `new monaco.Range(...)`, non-overlapping, and `validateRange`!
	 */
	#executePikaCodeAction(payload: unknown): boolean {
		if (!payload || typeof payload !== "object") return false;
		const p = payload as {
			nodeId: string;
			path: string;
			bindingId: string;
			docInstanceId?: number;
			serverDocVersion?: number;
			model: monaco.editor.ITextModel;
			modelIncarnation: number;
			versionId: number;
			altVersionId: number;
			rawEdits: readonly LspTextEdit[];
		};

		const liveBinding = this.#bindingsByKey.get(this.#bKey(p.nodeId, p.path));
		if (
			!liveBinding ||
			liveBinding.closed ||
			liveBinding.bindingId !== p.bindingId ||
			liveBinding.inSync !== true ||
			p.docInstanceId === undefined ||
			p.serverDocVersion === undefined ||
			liveBinding.docInstanceId !== p.docInstanceId ||
			liveBinding.serverDocVersion !== p.serverDocVersion ||
			liveBinding.modelIncarnation !== p.modelIncarnation
		) {
			return false;
		}
		if (p.model.isDisposed() || liveBinding.model !== p.model) return false;
		const entry = modelRegistry.peek(p.nodeId, p.path);
		if (!entry || entry.model !== p.model || entry.modelIncarnation !== p.modelIncarnation) return false;
		if (p.model.getVersionId() !== p.versionId || p.model.getAlternativeVersionId() !== p.altVersionId) {
			return false;
		}

		// Validate raw coordinates BEFORE constructing `new monaco.Range(...)` (range.js auto-swaps reversed coords!)
		const ops: monaco.editor.IIdentifiedSingleEditOperation[] = [];
		const spans: Array<{ start: number; end: number }> = [];
		for (const edit of p.rawEdits) {
			const s = edit.range.start;
			const e = edit.range.end;
			if (s.line < 0 || s.character < 0 || e.line < 0 || e.character < 0) return false;
			if (s.line > e.line || (s.line === e.line && s.character > e.character)) return false;

			const r = new monaco.Range(s.line + 1, s.character + 1, e.line + 1, e.character + 1);
			if (!p.model.validateRange(r).equalsRange(r)) return false;

			const startOff = p.model.getOffsetAt({ lineNumber: r.startLineNumber, column: r.startColumn });
			const endOff = p.model.getOffsetAt({ lineNumber: r.endLineNumber, column: r.endColumn });
			if (startOff > endOff) return false;
			spans.push({ start: startOff, end: endOff });
			ops.push({ range: r, text: edit.newText });
		}

		// Check non-overlapping spans
		spans.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));
		for (let i = 1; i < spans.length; i++) {
			if (spans[i]!.start < spans[i - 1]!.end) return false;
		}
		if (ops.length === 0) return false;

		p.model.pushStackElement();
		p.model.pushEditOperations([], ops, () => null);
		p.model.pushStackElement();
		return true;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Disjoint-URI `?hoverId=` `ITextModelService` (RFC-011 §4.3.1 #3)

	#registerHoverContext(
		editorState: MountedEditorState,
		sourceModel: monaco.editor.ITextModel,
		interactionGen: number,
	): string {
		const id = `h${++hoverIdCounter}`;
		this.#hoverContexts.set(id, {
			editorState,
			sourceModel,
			interactionGen,
			createdAt: Date.now(),
		});
		return id;
	}

	#pruneExpiredHoverContexts(): void {
		const now = Date.now();
		for (const [id, ctx] of this.#hoverContexts.entries()) {
			if (now - ctx.createdAt > HOVER_CTX_TTL_MS || ctx.editorState.editorDisposed) {
				this.#hoverContexts.delete(id);
			}
		}
	}

	#isHoverContextStillValid(ctx: HoverContext | undefined): boolean {
		if (!ctx) return true; // No hoverId (non-hover programmatic lookup)
		return (
			!ctx.editorState.editorDisposed &&
			ctx.editorState.editor.getModel() === ctx.sourceModel &&
			ctx.editorState.interactionGen === ctx.interactionGen
		);
	}

	async createModelReference(resource: monaco.Uri): Promise<ITextModelReference> {
		const nullRef = (): ITextModelReference => ({
			object: { textEditorModel: null },
			dispose() {},
		});

		const parsed = parseCustomLspUri(resource);
		if (!parsed) {
			const existing = monaco.editor.getModel(resource);
			return { object: { textEditorModel: existing ?? null }, dispose() {} };
		}

		// 1. Live editable `pika-node://` -> NEVER calls `createModel`; returns non-owning reference to live model!
		if (parsed.scheme === "pika-node") {
			const live = modelRegistry.peek(parsed.nodeId, parsed.path);
			if (live && !live.model.isDisposed()) {
				return { object: { textEditorModel: live.model }, dispose() {} };
			}
			const existing = monaco.editor.getModel(resource);
			return { object: { textEditorModel: existing && !existing.isDisposed() ? existing : null }, dispose() {} };
		}

		// 2. Consume caller's `?hoverId=` and validate BEFORE issuing any network fetch!
		const hoverId = parsed.query.get("hoverId") ?? undefined;
		const hoverCtx = hoverId ? this.#hoverContexts.get(hoverId) : undefined;
		if (hoverId) this.#hoverContexts.delete(hoverId);
		if (hoverId && (!hoverCtx || !this.#isHoverContextStillValid(hoverCtx))) {
			return nullRef();
		}

		const reg = this.#nodes.get(parsed.nodeId);
		if (!reg) return nullRef();

		// Deduplicate concurrent fetches by `targetKey = stripHoverId(resource)`!
		const { targetUri, targetKey } = stripHoverIdFromUri(resource);
		let fetchPromise = this.#inFlightPreviewFetches.get(targetKey);
		if (!fetchPromise) {
			fetchPromise = (async (): Promise<{ text: string; languageId: string } | null> => {
				try {
					if (parsed.scheme === "pika-readonly") {
						const startLine = Math.max(1, Number.parseInt(parsed.query.get("start") ?? "1", 10) || 1);
						const res = await reg.lsp.readTarget({
							path: parsed.path,
							startLine,
							maxLines: READONLY_PREVIEW_MAX_LINES,
						});
						return {
							text: res.text,
							languageId: languageFor(parsed.path, monaco.languages.getLanguages()),
						};
					}
					// `pika-preview://` -> workspace file read via `NodeFiles.read`, cached in 8-entry LRU & charged to byte scheduler!
					const cached = this.#previewLru.get(targetKey);
					if (cached) {
						this.#previewLru.delete(targetKey);
						this.#previewLru.set(targetKey, cached);
						return { text: cached.text, languageId: cached.languageId };
					}
					if (!reg.files) return null;
					const result = await reg.lsp.chargeOutboundBytes(128 * 1024, async () => {
						const r = await reg.files!.read(parsed.path);
						if (r.encoding !== "utf8") return null;
						const text = decodeText(r.encoding, r.data);
						return { text, stat: r.stat };
					});
					if (!result) return null;
					const languageId = languageFor(parsed.path, monaco.languages.getLanguages());
					this.#previewLru.set(targetKey, {
						key: targetKey,
						nodeId: parsed.nodeId,
						text: result.text,
						languageId,
						mtimeMs: result.stat.mtimeMs,
						size: result.stat.size,
					});
					while (this.#previewLru.size > PREVIEW_LRU_MAX) {
						const oldest = this.#previewLru.keys().next().value;
						if (oldest !== undefined) this.#previewLru.delete(oldest);
					}
					return { text: result.text, languageId };
				} catch {
					return null;
				}
			})().finally(() => {
				if (this.#inFlightPreviewFetches.get(targetKey) === fetchPromise) {
					this.#inFlightPreviewFetches.delete(targetKey);
				}
			});
			this.#inFlightPreviewFetches.set(targetKey, fetchPromise);
		}

		const fetched = await fetchPromise;

		// Post-fetch re-check ONLY this caller's `hoverCtx`!
		if (!fetched || (hoverId && !this.#isHoverContextStillValid(hoverCtx))) {
			return nullRef();
		}

		// Mid-fetch tab-open check for `pika-preview://`: reuse live editable `ModelRegistry` model if user opened it!
		if (parsed.scheme === "pika-preview") {
			const live = modelRegistry.peek(parsed.nodeId, parsed.path);
			if (live && !live.model.isDisposed()) {
				return { object: { textEditorModel: live.model }, dispose() {} };
			}
		}

		// Acquire ref-counted preview model keyed by `targetKey` (shared cleanly across simultaneous valid split-editor hovers!)
		return this.#acquirePreviewModel(targetKey, targetUri, fetched.text, fetched.languageId);
	}

	#acquirePreviewModel(
		targetKey: string,
		targetUri: monaco.Uri,
		text: string,
		languageId: string,
	): ITextModelReference {
		let entry = this.#previewModels.get(targetKey);
		if (!entry || entry.model.isDisposed()) {
			const existing = monaco.editor.getModel(targetUri);
			const model = existing && !existing.isDisposed() ? existing : monaco.editor.createModel(text, languageId, targetUri);
			entry = { targetKey, model, refs: 0 };
			this.#previewModels.set(targetKey, entry);
		}
		entry.refs++;
		let disposed = false;
		return {
			object: { textEditorModel: entry.model },
			dispose: () => {
				if (disposed) return;
				disposed = true;
				entry!.refs--;
				if (entry!.refs <= 0) {
					if (this.#previewModels.get(targetKey) === entry) {
						this.#previewModels.delete(targetKey);
					}
					if (!entry!.model.isDisposed()) {
						entry!.model.dispose();
					}
				}
			},
		};
	}

	// -----------------------------------------------------------------------------------------------------------
	// Unified Pika References/Peek Drawer, Programmatic Go-to-Definition, & Node-Scoped F8 Navigation

	async goToDefinition(editor: monaco.editor.IStandaloneCodeEditor): Promise<void> {
		editor.focus();
		editor.trigger("pika", "editor.action.revealDefinition", null);
	}

	async openPikaLspDrawer(editor: monaco.editor.IStandaloneCodeEditor, kind: LspDrawerKind): Promise<void> {
		const model = editor.getModel();
		const position = editor.getPosition();
		if (!model || !position) return;
		const ctx = this.#resolveSyncedBindingForModel(model);
		if (!ctx) return;

		const word = model.getWordAtPosition(position)?.word ?? "";
		this.#emitDrawer({
			open: true,
			nodeId: ctx.binding.nodeId,
			kind,
			sourcePath: ctx.binding.path,
			symbolName: word,
			loading: true,
			locations: [],
		});

		await this.flushPendingChanges(ctx.binding.nodeId, ctx.binding.path);
		if (!ctx.binding.inSync) {
			this.#emitDrawer({ ...this.#drawerState, loading: false, error: "Tab is out of sync with LSP" });
			return;
		}

		try {
			const reply = await ctx.reg.lsp.request({
				projectRoot: ctx.binding.projectRoot!,
				filePath: ctx.binding.path,
				bindingId: ctx.binding.bindingId,
				docVersion: ctx.binding.lastAckDocVersion || 1,
				method: kind,
				position: monacoPosToLsp(position),
				...(kind === "references" ? { context: { includeDeclaration: true } } : {}),
			});
			if (!reply.ok) {
				this.#emitDrawer({ ...this.#drawerState, loading: false, error: reply.reason });
				return;
			}
			this.#emitDrawer({
				open: true,
				nodeId: ctx.binding.nodeId,
				kind,
				sourcePath: ctx.binding.path,
				symbolName: word,
				loading: false,
				locations: reply.result.locations,
				...(reply.truncated ? { truncated: true } : {}),
			});
		} catch (error) {
			this.#emitDrawer({
				...this.#drawerState,
				loading: false,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** Navigates strictly through markers owned by `pika-lsp:${nodeId}` (node-scoped `F8` / `Shift+F8`). */
	navigateNodeMarkers(nodeId: string, direction: 1 | -1, sourceGroupId?: string): boolean {
		const markers = monaco.editor
			.getModelMarkers({ owner: `${MARKER_OWNER_PREFIX}${nodeId}` })
			.filter((m) => m.severity === 8 || m.severity === 4)
			.sort((a, b) => {
				const ua = a.resource.toString();
				const ub = b.resource.toString();
				if (ua !== ub) return ua < ub ? -1 : 1;
				if (a.startLineNumber !== b.startLineNumber) return a.startLineNumber - b.startLineNumber;
				return a.startColumn - b.startColumn;
			});
		if (markers.length === 0) return false;

		const focused = this.#findFocusedOrFirstEditor();
		const curUri = focused?.getModel()?.uri.toString();
		const curPos = focused?.getPosition();

		let chosenIdx = direction > 0 ? 0 : markers.length - 1;
		if (curUri && curPos) {
			if (direction > 0) {
				const next = markers.findIndex((m) => {
					const u = m.resource.toString();
					if (u > curUri) return true;
					if (u === curUri) {
						return m.startLineNumber > curPos.lineNumber || (m.startLineNumber === curPos.lineNumber && m.startColumn > curPos.column);
					}
					return false;
				});
				if (next >= 0) chosenIdx = next;
			} else {
				for (let i = markers.length - 1; i >= 0; i--) {
					const m = markers[i]!;
					const u = m.resource.toString();
					if (
						u < curUri ||
						(u === curUri &&
							(m.startLineNumber < curPos.lineNumber || (m.startLineNumber === curPos.lineNumber && m.startColumn < curPos.column)))
					) {
						chosenIdx = i;
						break;
					}
				}
			}
		}

		const target = markers[chosenIdx]!;
		const parsed = parseNodeFileUri(target.resource);
		if (!parsed || parsed.nodeId !== nodeId) return false;
		this.#host.openFileTab(nodeId, parsed.path, {
			line: target.startLineNumber,
			column: target.startColumn,
			focus: true,
			...(sourceGroupId ? { sourceGroupId } : {}),
		});
		return true;
	}

	/** Invokes `Fix with Agent` for the current file's diagnostics. */
	triggerFixWithAgent(nodeId: string, rawPath: string): void {
		if (!this.#host.onFixWithAgent) return;
		const binding = this.#bindingsByKey.get(this.#bKey(nodeId, rawPath));
		if (!binding || binding.model.isDisposed()) return;
		const markers = monaco.editor
			.getModelMarkers({ owner: `${MARKER_OWNER_PREFIX}${nodeId}`, resource: binding.model.uri })
			.filter((m) => m.severity === 8 || m.severity === 4)
			.slice(0, 12);
		if (markers.length === 0) return;
		const first = markers[0]!;
		this.#host.onFixWithAgent({
			id: `lsp-fix:${binding.path}:${first.startLineNumber}`,
			kind: "compile-error",
			label: `${binding.path.split("/").pop() ?? binding.path} (${markers.length} ${markers.length === 1 ? "issue" : "issues"})`,
			file: binding.path,
			startLine: first.startLineNumber,
			endLine: markers[markers.length - 1]!.endLineNumber,
			snippet: markers.map((m) => `L${m.startLineNumber}:${m.startColumn} ${m.message}`).join("\n"),
			dismissible: true,
		});
	}

	#findFocusedOrFirstEditorState(): MountedEditorState | undefined {
		let first: MountedEditorState | undefined;
		for (const state of this.#mountedEditors.values()) {
			if (state.editorDisposed) continue;
			if (typeof state.editor.hasTextFocus === "function" && state.editor.hasTextFocus()) {
				return state;
			}
			first ??= state;
		}
		return first;
	}

	#findFocusedOrFirstEditor(): monaco.editor.IStandaloneCodeEditor | undefined {
		return this.#findFocusedOrFirstEditorState()?.editor;
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		if (typeof setTextModelReferenceHandler === "function") {
			setTextModelReferenceHandler(undefined);
		}
		this.#windowCleanup?.();
		for (const d of this.#desiredModels.values()) {
			d.disposeSub?.dispose();
		}
		this.#desiredModels.clear();
		for (const nodeId of [...this.#nodes.keys()]) {
			this.unregisterNode(nodeId);
		}
		for (const p of this.#completionProviders.values()) p.disposable.dispose();
		for (const p of this.#signatureProviders.values()) p.disposable.dispose();
		for (const d of this.#staticDisposables) d.dispose();
		this.#completionProviders.clear();
		this.#signatureProviders.clear();
		this.#staticDisposables = [];
		for (const entry of this.#previewModels.values()) {
			if (!entry.model.isDisposed()) entry.model.dispose();
		}
		this.#previewModels.clear();
		this.#hoverContexts.clear();
		this.#previewLru.clear();
		this.#statusListeners.clear();
		this.#drawerListeners.clear();
	}
}
