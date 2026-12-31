/**
 * A local folder of a repository (LaTeX / Typst / web) as one `Y.Doc` (`files` Y.Map + settings Y.Map, or
 * `webSource`/`webAssets` + `files` Y.Map for web) backed by per-file `EditorStore` tabs (Join A). Preserves auto-save,
 * three-way merge, offline drafts, and branch detection per file while providing ONE shared `Y.UndoManager`, ONE
 * coalesced disk sync transaction, and directory-level watches safe under the 64-watch channel cap.
 */
import { addSourceFile, chooseLatexMain, cleanPath, sourceFiles, webAssets, webSource } from "@pika/docs-source";
import { hunks, type TextChange } from "@pika/docs-text/merge";
import {
	type AgentChange,
	type AssetRef,
	anchorsOf,
	type ConnectionState,
	createStore,
	type DocumentSession,
	type DocumentSummary,
	type LocalOrigin,
	type RemoteOrigin,
	type Store,
} from "@pika/documents";
import { LIMITS } from "@pika/protocol";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { NodeRequestError } from "../../nodes/channel";
import { choiceAfter } from "../../nodes/document-sync";
import { toLf } from "../../nodes/document-text";
import { type EditorStore, type FileTab, isDirty, splitLeadingBom, synthesizeDiskText } from "../../nodes/editor";
import { baseName, dirName, joinPath, type NodeFiles, normalizePosixPath, READ_LIMIT_LABEL, within } from "../../nodes/files";
import type { FileSession } from "./session";
import { SourceChanges, type SourceFileChange, type SourceFileMarksInput } from "./sourceChanges";
import { dropOverwritten } from "./undo";

export type FolderModeType = "latex" | "typst" | "web";

export interface FolderCompileOverlay {
	path: string;
	text: string;
}

export interface FolderCompileContext {
	readonly root: string;
	readonly compileId: string;
	/** True while any tracked UTF-8 text tab in the folder has unsaved edits; updates immediately on save/edit. */
	readonly dirty: Store<boolean>;
	/** Sorted folder-relative paths of tracked files currently waiting on an owner disk/branch choice. */
	readonly waitingPaths?: Store<readonly string[]>;
	/** Increments whenever the disk-backed compile inputs for waiting files change, triggering a fresh preview compile. */
	readonly diskVersion?: Store<number>;
	/** While any file waits for a choice, returns the disk version of `relPath` (`null` if absent on disk); otherwise `undefined`. */
	diskOverride?(relPath: string): string | null | undefined;
	overlays(): { overlays: FolderCompileOverlay[]; warnings: string[] };
	hasUnsavedOverlays(): boolean;
	folderWarnings(): readonly { path?: string; message: string }[];
	/** Relative paths that exist in the folder but were refused or too large to inline into a web page preview. */
	unreadableResources?(): ReadonlyMap<string, string>;
}

export interface FolderFileEntry {
	path: string;
	fullPath: string;
	key: string;
	id: string;
}

export interface FolderSession extends FileSession {
	readonly kind: "folder";
	readonly modeType: FolderModeType;
	readonly root: string;
	readonly openedFileId: string;
	readonly openedRelPath: string;
	readonly undo: Y.UndoManager;
	readonly activeTab: Store<FileTab | undefined>;
	readonly activePath: Store<string | undefined>;
	readonly branch: Store<string | null | undefined>;
	/** True when the folder's main file was clean-deleted on disk (used by web folders whose main HTML lives in root `webSource`). */
	readonly mainAbsent: Store<boolean>;
	readonly attentionTabs: Store<readonly { path: string; tab: FileTab }[]>;
	readonly folderNotice: Store<string | undefined>;
	readonly dirty: Store<boolean>;
	readonly saving: Store<boolean>;
	setActiveFileId(id: string | undefined, absentPath?: string): void;
	entryById(id: string): FolderFileEntry | undefined;
	entryByPath(relPath: string): FolderFileEntry | undefined;
	/** Keys of all currently tracked text tabs in this folder (for branch/disk sync before Review decisions). */
	trackedKeys(): string[];
	saveAll(): Promise<void>;
	readonly compile: FolderCompileContext;
	refresh(): Promise<void>;
	undoStep(which: "undo" | "redo"): void;
}

export function isFolderSession(session: DocumentSession): session is FolderSession {
	return "kind" in session && (session as { kind?: unknown }).kind === "folder";
}

// ---------------------------------------------------------------------------------------------------------------
// Constants & file classification

const LIVE: ConnectionState = { state: "live", unsavedUpdates: 0, persistedLocally: true };
/** On a step of undo: `{ key, step }` naming which tab's `DocumentTab.step` it belongs to. */
const CHOICE = "pika-choice";
/** Maximum parent directory watches per folder session to stay well under the 64-watch channel cap. */
const MAX_DIR_WATCHES = 16;
/** Debounce directory watch bursts (e.g. git checkout touching many files). */
const DIR_WATCH_DEBOUNCE_MS = 150;
/** Maximum dirty overlays accepted by `latex.compileFolder`. */
const MAX_OVERLAYS = 64;
/** Maximum ancestor directory levels walked when resolving the LaTeX project root from a subfile. */
const MAX_PARENT_WALK = 4;
/** Cap on `.tex` files read per directory level while probing for `\documentclass`. */
const MAX_PROBE_FILES = 24;
/** Maximum files tracked in a local LaTeX or Typst folder (matches `LATEX_LIMITS.files`). */
const MAX_FOLDER_FILES = 500;

const BUILD_OUTPUT = /\.(?:aux|log|out|blg|toc|lof|lot|fls|fdb_latexmk|synctex\.gz)$/i;
const FORBIDDEN_CONFIG = /^(?:.*\/)?(?:\.?latexmkrc|texmf\.cnf)$/i;
const LATEX_TEXT_EXT = /\.(?:tex|bib|sty|cls|bst|ltx|def|cfg|txt|csv|dat)$/i;
const TYPST_TEXT_EXT = /\.(?:typ|bib|yml|yaml|json|csv|toml|xml|txt|md)$/i;
const TYPST_BINARY_EXT = /\.(?:png|jpg|jpeg|gif|webp|svg|pdf|ttf|otf|woff|woff2)$/i;
const WEB_TEXT_EXT = /\.(?:html?|css|m?js|cjs|svg|json|csv|txt)$/i;
const WEB_BINARY_EXT = /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp3|mp4|webm|ogg|oga|ogv|wav|m4a|m4v|flac|aac|vtt)$/i;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
	pdf: "application/pdf",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	ico: "image/x-icon",
	bmp: "image/bmp",
	svg: "image/svg+xml",
	ttf: "font/ttf",
	otf: "font/otf",
	woff: "font/woff",
	woff2: "font/woff2",
	eot: "application/vnd.ms-fontobject",
	mp3: "audio/mpeg",
	mp4: "video/mp4",
	webm: "video/webm",
	ogg: "audio/ogg",
	oga: "audio/ogg",
	ogv: "video/ogg",
	wav: "audio/wav",
	m4a: "audio/mp4",
	m4v: "video/mp4",
	flac: "audio/flac",
	aac: "audio/aac",
	vtt: "text/vtt",
	html: "text/html",
	htm: "text/html",
	css: "text/css",
	js: "text/javascript",
	mjs: "text/javascript",
	cjs: "text/javascript",
	json: "application/json",
	csv: "text/csv",
	xml: "application/xml",
	txt: "text/plain",
};

const never = (what: string) => (): never => {
	throw new Error(`A folder has no ${what}`);
};

const fileKeyOf = (fullPath: string): string => `file:${normalizePosixPath(fullPath)}`;
const utf8Encoder = new TextEncoder();

function isTextSourcePath(modeType: FolderModeType, relPath: string): boolean {
	if (modeType === "latex") return LATEX_TEXT_EXT.test(relPath);
	if (modeType === "typst") return TYPST_TEXT_EXT.test(relPath);
	return WEB_TEXT_EXT.test(relPath);
}

function mimeOfPath(relPath: string): string | undefined {
	const ext = /\.([^./]+)$/.exec(relPath)?.[1]?.toLowerCase();
	return ext && Object.hasOwn(MIME_BY_EXT, ext) ? MIME_BY_EXT[ext] : undefined;
}

function hasDotOrForbiddenSegment(relPath: string): boolean {
	return relPath.split("/").some((part) => part.startsWith(".") || part === "node_modules");
}

function isSkippedPath(modeType: FolderModeType, relPath: string, hasBib: boolean, mainPdfLower: string | undefined): boolean {
	const parts = relPath.split("/");
	if (parts.some((part) => part === ".git")) return true;
	if (modeType === "web" && hasDotOrForbiddenSegment(relPath)) return true;
	if (BUILD_OUTPUT.test(relPath)) return true;
	if (FORBIDDEN_CONFIG.test(relPath)) return true;
	if (hasBib && /\.bbl$/i.test(relPath)) return true;
	if (mainPdfLower !== undefined && relPath.toLowerCase() === mainPdfLower) return true;
	return false;
}

function safeCleanPath(raw: string): string | undefined {
	try {
		return cleanPath(raw);
	} catch {
		return undefined;
	}
}

function relativeToRoot(root: string, absPath: string): string {
	const normRoot = normalizePosixPath(root);
	const normPath = normalizePosixPath(absPath);
	if (normRoot === "/") return normPath.replace(/^\/+/, "");
	const prefix = `${normRoot}/`;
	return normPath.startsWith(prefix) ? normPath.slice(prefix.length) : baseName(normPath);
}

function documentClassOf(source: string): string | undefined {
	const stripped = source.replace(/(\\[\\%])|%[^\n]*/g, (match, escaped: string | undefined) => escaped ?? " ".repeat(match.length));
	return /\\documentclass\s*(?:\[[^\]]*\]\s*)?\{([^}]*)\}/.exec(stripped)?.[1]?.trim();
}

function isMainDocumentClass(source: string): boolean {
	const kind = documentClassOf(source);
	return kind !== undefined && kind !== "standalone" && kind !== "subfiles";
}

// ---------------------------------------------------------------------------------------------------------------
// Deterministic synchronous SHA-256 for `safeId`-valid `compileId`

const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
	0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
	0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
	0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
	0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
	0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(input: string): string {
	const data = utf8Encoder.encode(input);
	const bitLen = data.length * 8;
	const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
	const padded = new Uint8Array(paddedLen);
	padded.set(data);
	padded[data.length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
	view.setUint32(paddedLen - 4, bitLen >>> 0, false);

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;
	const w = new Uint32Array(64);

	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
		for (let i = 16; i < 64; i++) {
			const x = w[i - 15]!;
			const y = w[i - 2]!;
			const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
			const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
			w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
		}
		let [a, b, c, d, e, f, g, h] = [h0, h1, h2, h3, h4, h5, h6, h7];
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
	return [h0, h1, h2, h3, h4, h5, h6, h7].map((word) => word.toString(16).padStart(8, "0")).join("");
}

function compileIdForRoot(root: string): string {
	return `folder-${sha256Hex(normalizePosixPath(root)).slice(0, 32)}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Root & main-file resolution

export async function resolveFolderRoot(
	files: NodeFiles,
	openedPath: string,
	worktreeRoot?: string,
	editors?: EditorStore,
	modeType: FolderModeType = "latex",
): Promise<{
	root: string;
	mainPath: string;
	openedRelPath: string;
	listed: { paths: string[]; truncated: boolean; realRoot?: string };
}> {
	const normOpened = normalizePosixPath(openedPath);
	const normWorktree = worktreeRoot ? normalizePosixPath(worktreeRoot) : undefined;
	const openedDir = dirName(normOpened);

	const textCache = new Map<string, string | undefined>();
	const listCache = new Map<string, { paths: string[]; truncated: boolean; realRoot?: string }>();

	const readText = async (absPath: string): Promise<string | undefined> => {
		const norm = normalizePosixPath(absPath);
		if (textCache.has(norm)) return textCache.get(norm);
		const existing = editors?.tab(fileKeyOf(norm));
		if (existing?.kind === "file" && existing.body.kind === "text") {
			const lf = toLf(existing.body.text);
			textCache.set(norm, lf);
			return lf;
		}
		try {
			const res = await files.read(norm);
			if (res.encoding !== "utf8") {
				textCache.set(norm, undefined);
				return undefined;
			}
			const lf = toLf(splitLeadingBom(res.data).bodyText);
			textCache.set(norm, lf);
			return lf;
		} catch {
			textCache.set(norm, undefined);
			return undefined;
		}
	};

	const listDir = async (dir: string): Promise<{ paths: string[]; truncated: boolean; realRoot?: string }> => {
		const norm = normalizePosixPath(dir);
		const cached = listCache.get(norm);
		if (cached) return cached;
		const res = await files.request("fs.list", { root: norm });
		const realRoot =
			typeof (res as { realRoot?: unknown }).realRoot === "string" ? normalizePosixPath((res as { realRoot: string }).realRoot) : undefined;
		const entry = { paths: res.paths, truncated: Boolean(res.truncated), ...(realRoot ? { realRoot } : {}) };
		listCache.set(norm, entry);
		return entry;
	};

	if (modeType === "web") {
		// A web page in a repository can NEVER read outside its own folder.
		const root = openedDir;
		const openedRelPath = baseName(normOpened);
		const listed = await listDir(root);
		return { root, mainPath: openedRelPath, openedRelPath, listed };
	}

	if (modeType === "typst") {
		let root = openedDir;
		const openedBase = baseName(normOpened);
		if (openedBase.toLowerCase() !== "main.typ") {
			let openedHasMain = false;
			try {
				const initial = await listDir(openedDir);
				openedHasMain = initial.paths.some((rel) => /^main\.typ$/i.test(rel));
			} catch {
				// Fall through to parent check or default `openedDir`.
			}
			if (!openedHasMain) {
				let candidate = dirName(openedDir);
				const bounded = normWorktree !== undefined && within(normOpened, normWorktree);
				for (let depth = 1; depth <= MAX_PARENT_WALK; depth++) {
					if (candidate === openedDir || (bounded && !within(candidate, normWorktree))) break;
					let ancestorList: { paths: string[]; truncated: boolean };
					try {
						ancestorList = await listDir(candidate);
					} catch {
						break;
					}
					const directMain = ancestorList.paths.find((rel) => /^main\.typ$/i.test(rel));
					if (directMain) {
						const relFromCandidate = relativeToRoot(candidate, normOpened);
						const mainContent = await readText(joinPath(candidate, directMain));
						const referencesFile =
							mainContent !== undefined && (mainContent.includes(relFromCandidate) || mainContent.includes(openedBase));
						if (referencesFile || relFromCandidate.includes("/")) {
							root = candidate;
							break;
						}
					}
					const parent = dirName(candidate);
					if (parent === candidate) break;
					candidate = parent;
				}
			}
		}

		const listed = await listDir(root);
		const openedRelPath = relativeToRoot(root, normOpened);
		const directMain = listed.paths.find((rel) => /^main\.typ$/i.test(rel));
		const mainPath = directMain ?? openedRelPath;
		return { root, mainPath, openedRelPath, listed };
	}

	const openedText = await readText(normOpened);
	let root = openedDir;

	if (openedText === undefined || !isMainDocumentClass(openedText)) {
		let candidate = openedDir;
		const bounded = normWorktree !== undefined && within(normOpened, normWorktree);
		for (let depth = 0; depth <= MAX_PARENT_WALK; depth++) {
			let listed: { paths: string[]; truncated: boolean };
			try {
				listed = await listDir(candidate);
			} catch {
				break;
			}
			// Prefer `.tex` files directly at this directory level when checking if `candidate` is the project root.
			const directTex = listed.paths.filter((rel) => !rel.includes("/") && /\.tex$/i.test(rel)).slice(0, MAX_PROBE_FILES);
			let foundMain = false;
			for (const rel of directTex) {
				const content = await readText(joinPath(candidate, rel));
				if (content !== undefined && isMainDocumentClass(content)) {
					foundMain = true;
					break;
				}
			}
			if (foundMain) {
				root = candidate;
				break;
			}
			const parent = dirName(candidate);
			if (parent === candidate) break;
			if (bounded && !within(parent, normWorktree)) break;
			candidate = parent;
		}
	}

	const listed = await listDir(root);
	const openedRelPath = relativeToRoot(root, normOpened);

	// Choose main `.tex` file consistently with cloud documents via `chooseLatexMain`.
	let mainPath: string;
	if (openedText !== undefined && /\.tex$/i.test(openedRelPath) && isMainDocumentClass(openedText)) {
		mainPath = openedRelPath;
	} else {
		const texRelPaths = new Set(listed.paths.filter((rel) => /\.tex$/i.test(rel)));
		if (/\.tex$/i.test(openedRelPath)) texRelPaths.add(openedRelPath);
		const texInputs: { path: string; text: string }[] = [];
		for (const rel of [...texRelPaths].sort()) {
			const text = await readText(joinPath(root, rel));
			if (text !== undefined) texInputs.push({ path: rel, text });
		}
		mainPath = chooseLatexMain(texInputs) ?? openedRelPath;
	}

	return { root, mainPath, openedRelPath, listed };
}

// ---------------------------------------------------------------------------------------------------------------
// Folder session implementation (Join A)

type UndoStackItem = Y.UndoManager["undoStack"][number];

interface ChoiceMeta {
	key: string;
	step: number;
}

interface TrackedFile {
	entry: FolderFileEntry;
	generation: number;
	step: number;
	incarnation: number | undefined;
	/** Last observed `FileTab` object reference from `EditorStore` so `follow()` skips unchanged tabs in O(1). */
	lastTab: FileTab | undefined;
	lastDirty: boolean;
	lastSaving: boolean;
	lastAttention: boolean;
	seenMarks: unknown;
	seenText: string;
	deletedWhileDirty: boolean;
	inDoc: boolean;
}

function classifyPaths(
	modeType: FolderModeType,
	paths: readonly string[],
	options: {
		mainPath: string;
		openedRelPath: string;
		extraPinned?: readonly string[];
		forceIncludePinned: boolean;
	},
): { textPaths: string[]; assetPaths: string[]; overFileLimit: boolean; droppedByLimit: string[] } {
	const cleaned = new Set<string>();
	for (const raw of paths) {
		const safe = safeCleanPath(raw);
		if (safe) cleaned.add(safe);
	}
	const safeMain = safeCleanPath(options.mainPath);
	const safeOpened = safeCleanPath(options.openedRelPath);
	const pinnedList: string[] = [];
	for (const candidate of [safeMain, safeOpened, ...(options.extraPinned ?? []).map((p) => safeCleanPath(p))]) {
		if (candidate && !pinnedList.includes(candidate)) pinnedList.push(candidate);
	}
	const pinnedSet = new Set(pinnedList);
	if (options.forceIncludePinned) {
		if (safeMain) cleaned.add(safeMain);
		if (safeOpened) cleaned.add(safeOpened);
	}

	const all = [...cleaned].sort();
	const hasBib = all.some((rel) => /\.bib$/i.test(rel));
	const mainPdfLower = modeType === "latex" && safeMain ? safeMain.replace(/\.tex$/i, ".pdf").toLowerCase() : undefined;

	const textPaths: string[] = [];
	const assetPaths: string[] = [];
	for (const rel of all) {
		const isPinned = pinnedSet.has(rel);
		if (isSkippedPath(modeType, rel, hasBib, mainPdfLower) && !isPinned) continue;
		if (isTextSourcePath(modeType, rel) || isPinned) {
			textPaths.push(rel);
		} else if (
			modeType === "latex" ||
			(modeType === "typst" && TYPST_BINARY_EXT.test(rel)) ||
			(modeType === "web" && WEB_BINARY_EXT.test(rel))
		) {
			assetPaths.push(rel);
		}
	}
	if (textPaths.length + assetPaths.length <= MAX_FOLDER_FILES) {
		return { textPaths, assetPaths, overFileLimit: false, droppedByLimit: [] };
	}
	const cappedText: string[] = [];
	for (const p of pinnedList) {
		if (cappedText.length >= MAX_FOLDER_FILES) break;
		if (textPaths.includes(p)) cappedText.push(p);
	}
	for (const p of textPaths) {
		if (cappedText.length >= MAX_FOLDER_FILES) break;
		if (!pinnedSet.has(p)) cappedText.push(p);
	}
	const remaining = Math.max(0, MAX_FOLDER_FILES - cappedText.length);
	const cappedAssets = assetPaths.slice(0, remaining);
	const keptSet = new Set<string>([...cappedText, ...cappedAssets]);
	const droppedByLimit = [...textPaths, ...assetPaths].filter((p) => !keptSet.has(p));
	return { textPaths: cappedText, assetPaths: cappedAssets, overFileLimit: true, droppedByLimit };
}

function uniqueDirsOf(root: string, relPaths: readonly string[]): string[] {
	const dirs = new Set<string>([root]);
	for (const rel of relPaths) {
		const full = joinPath(root, rel);
		const dir = dirName(full);
		if (within(dir, root)) dirs.add(dir);
	}
	return [...dirs].sort((a, b) => a.split("/").length - b.split("/").length || (a < b ? -1 : 1));
}

function needsAttention(tab: FileTab, deletedWhileDirty: boolean): boolean {
	return (
		deletedWhileDirty ||
		tab.disk !== undefined ||
		tab.document?.unreadable !== undefined ||
		tab.document?.restored !== undefined ||
		tab.saveError !== undefined
	);
}

export function createFolderSession(
	editors: EditorStore,
	tab: FileTab,
	options: {
		modeType: FolderModeType;
		root: string;
		realRoot?: string;
		mainPath: string;
		openedRelPath: string;
		initialPaths: readonly string[];
		truncated?: boolean;
		nodeName?: string;
	},
): FolderSession {
	const root = normalizePosixPath(options.root);
	const modeType = options.modeType;
	const settingsRoot = modeType;
	const compileId = compileIdForRoot(root);
	const mainRelPath = safeCleanPath(options.mainPath) ?? options.mainPath;
	const openedRelPath = safeCleanPath(options.openedRelPath) ?? options.openedRelPath;
	let canonicalRoot = options.realRoot
		? normalizePosixPath(options.realRoot)
		: tab.realPath && !openedRelPath.includes("/")
			? dirName(normalizePosixPath(tab.realPath))
			: root;
	let listedTruncated = Boolean(options.truncated);
	const listedPathSet = new Set<string>();
	for (const raw of options.initialPaths) {
		const safe = safeCleanPath(raw);
		if (safe) listedPathSet.add(safe);
	}
	const rejectedResources = new Map<string, string>();
	const limitRejectedPaths = new Set<string>();
	const syncLimitRejections = (droppedByLimit: readonly string[]): void => {
		for (const prev of limitRejectedPaths) rejectedResources.delete(prev);
		limitRejectedPaths.clear();
		for (const rel of droppedByLimit) {
			limitRejectedPaths.add(rel);
			rejectedResources.set(rel, `was left out because this folder has more than ${MAX_FOLDER_FILES} files.`);
		}
	};

	const idForRel = (relPath: string): string => (relPath === mainRelPath ? "main" : `f:${relPath}`);
	const openedFileId = idForRel(openedRelPath);

	const doc = new Y.Doc();
	const filesMap = doc.getMap<Y.Map<unknown>>("files");
	const settingsMap = modeType === "web" ? undefined : doc.getMap<string>(settingsRoot);
	const webHtmlText = modeType === "web" ? webSource(doc) : undefined;
	const localOrigin: LocalOrigin = { kind: "local" };
	const diskOrigin: RemoteOrigin = { kind: "remote" };
	const undoRoots = (
		modeType === "web" ? [webHtmlText!, webAssets(doc), filesMap, anchorsOf(doc)] : [filesMap, settingsMap!]
	) as Y.AbstractType<unknown>[];
	const undo = new Y.UndoManager(undoRoots, { trackedOrigins: new Set([localOrigin]) });

	const changes = createStore<AgentChange[]>([]);
	const activeTab = createStore<FileTab | undefined>(tab);
	const activePath = createStore<string | undefined>(openedRelPath);
	const branch = createStore<string | null | undefined>(tab.document?.branch);
	const mainAbsent = createStore<boolean>(tab.disk?.kind === "deleted");
	const attentionTabs = createStore<readonly { path: string; tab: FileTab }[]>([]);
	const folderNotice = createStore<string | undefined>(undefined);
	const waitingPaths = createStore<readonly string[]>([]);
	const diskVersion = createStore<number>(0);
	let lastWaitingSig = "";
	const dirty = createStore<boolean>(isDirty(tab));
	const saving = createStore<boolean>(tab.saving);

	const changeMaker = new SourceChanges();
	let listedChanges: SourceFileChange[] = [];

	const trackedByKey = new Map<string, TrackedFile>();
	const trackedById = new Map<string, TrackedFile>();
	const trackedByPath = new Map<string, TrackedFile>();
	const assetIdsByPath = new Map<string, string>();
	const assetVersions = new Map<string, number>();
	const assetStats = new Map<string, string>();
	const dirtyAssetDirs = new Set<string>();
	const textToKey = new WeakMap<Y.Text, string>();
	const pendingBomByKey = new Map<string, boolean>();
	/** Incremental UI/change trackers so per-file `follow()` stays O(1) for unchanged tabs. */
	let dirtyCount = 0;
	let savingCount = 0;
	const attentionKeys = new Set<string>();
	const deletedDirtyKeys = new Set<string>();
	const markedKeys = new Set<string>();

	const loadWarnings = new Map<string, string>();
	let truncatedWarning: string | undefined = options.truncated
		? "This folder has too many files to list completely. Some files may not appear here."
		: undefined;
	let fileCountWarning: string | undefined;
	let dirLimitWarning: string | undefined;
	let watchLimitWarning: string | undefined;

	let activeFileId: string | undefined = openedFileId;
	let absentActivePath: string | undefined;
	let folderBranch: string | null | undefined = tab.document?.branch;
	let openedWasDeleted = tab.disk?.kind === "deleted";
	let following = 0;

	const setBranch = (next: string | null | undefined): void => {
		folderBranch = next;
		if (branch.get() !== next) branch.set(next);
	};

	const refreshBranch = async (): Promise<void> => {
		const files = editors.files;
		if (closed || !files) return;
		try {
			const res = await files.request("git.status", { root });
			if (closed) return;
			const next = res.branch ?? (res.head ? `HEAD ${res.head}` : null);
			const switched = folderBranch !== undefined && next !== folderBranch;
			setBranch(next);
			if (switched) undo.clear();
		} catch (error) {
			if (closed) return;
			if (error instanceof NodeRequestError && error.code === "not_found") {
				const switched = folderBranch !== undefined && folderBranch !== null;
				setBranch(null);
				if (switched) undo.clear();
			}
		}
	};
	let refused = false;
	let closed = false;
	let watchFiles: NodeFiles | undefined;
	const dirWatches = new Map<string, { stop: () => void }>();
	let refreshTimer: ReturnType<typeof setTimeout> | undefined;
	let refreshInFlight: Promise<void> | undefined;
	let refreshQueued = false;

	const currentTextTab = (key: string): FileTab | undefined => {
		const now = editors.tab(key);
		return now?.kind === "file" && now.body.kind === "text" ? now : undefined;
	};

	const textOfFile = (fileId: string): Y.Text | undefined => {
		if (webHtmlText && fileId === "main") return webHtmlText;
		const entry = filesMap.get(fileId);
		const text = entry?.get("text");
		return text instanceof Y.Text ? text : undefined;
	};

	const registerTracked = (relPath: string): TrackedFile => {
		const existing = trackedByPath.get(relPath);
		if (existing) return existing;
		const fullPath = normalizePosixPath(joinPath(root, relPath));
		const key = fileKeyOf(fullPath);
		const id = idForRel(relPath);
		const current = currentTextTab(key);
		const state: TrackedFile = {
			entry: { path: relPath, fullPath, key, id },
			generation: current?.document?.generation ?? 0,
			step: current?.document?.step ?? 0,
			incarnation: current?.tabIncarnation,
			lastTab: undefined,
			lastDirty: false,
			lastSaving: false,
			lastAttention: false,
			seenMarks: undefined,
			seenText: "",
			deletedWhileDirty: false,
			inDoc: false,
		};
		trackedByKey.set(key, state);
		trackedById.set(id, state);
		trackedByPath.set(relPath, state);
		return state;
	};

	const syncStateFlags = (state: TrackedFile, current: FileTab | undefined): void => {
		if (state.deletedWhileDirty && (!current || !isDirty(current))) {
			state.deletedWhileDirty = false;
		}
		const nextDirty = current !== undefined && isDirty(current);
		const nextSaving = current?.saving === true;
		const nextAttention = current !== undefined && needsAttention(current, state.deletedWhileDirty);
		if (nextDirty !== state.lastDirty) {
			dirtyCount += nextDirty ? 1 : -1;
			state.lastDirty = nextDirty;
		}
		if (nextSaving !== state.lastSaving) {
			savingCount += nextSaving ? 1 : -1;
			state.lastSaving = nextSaving;
		}
		if (nextAttention !== state.lastAttention) {
			if (nextAttention) attentionKeys.add(state.entry.key);
			else attentionKeys.delete(state.entry.key);
			state.lastAttention = nextAttention;
		}
		if (state.deletedWhileDirty) deletedDirtyKeys.add(state.entry.key);
		else deletedDirtyKeys.delete(state.entry.key);
	};

	const unregisterTracked = (state: TrackedFile): void => {
		syncStateFlags(state, undefined);
		markedKeys.delete(state.entry.key);
		trackedByKey.delete(state.entry.key);
		trackedById.delete(state.entry.id);
		trackedByPath.delete(state.entry.path);
	};

	const syncHolds = (): void => {
		const keys = new Set<string>([tab.key]);
		for (const state of trackedByKey.values()) keys.add(state.entry.key);
		editors.holdKeys(session, keys);
	};

	const attachToDoc = (state: TrackedFile, content: string): void => {
		if (webHtmlText && state.entry.id === "main") {
			if (!state.inDoc && webHtmlText.toString() !== content) {
				if (webHtmlText.length > 0) webHtmlText.delete(0, webHtmlText.length);
				if (content.length > 0) webHtmlText.insert(0, content);
			}
			textToKey.set(webHtmlText, state.entry.key);
			state.inDoc = true;
			if (mainAbsent.get()) mainAbsent.set(false);
			return;
		}
		if (filesMap.has(state.entry.id)) {
			const existingText = textOfFile(state.entry.id);
			if (existingText) textToKey.set(existingText, state.entry.key);
			state.inDoc = true;
			return;
		}
		addSourceFile(doc, state.entry.path, content, state.entry.id);
		const yText = textOfFile(state.entry.id);
		if (yText) textToKey.set(yText, state.entry.key);
		state.inDoc = true;
	};

	const makeAssetRef = (relPath: string, version: number): AssetRef => ({
		id: `local:${relPath}@${version}`,
		mimeType: mimeOfPath(relPath) ?? "application/octet-stream",
		size: 0,
	});

	const attachAssetToDoc = (relPath: string): void => {
		if (assetIdsByPath.has(relPath)) return;
		const id = `a:${relPath}`;
		if (filesMap.has(id)) {
			assetIdsByPath.set(relPath, id);
			return;
		}
		const version = assetVersions.get(relPath) ?? 1;
		assetVersions.set(relPath, version);
		addSourceFile(doc, relPath, makeAssetRef(relPath, version), id);
		assetIdsByPath.set(relPath, id);
	};

	/** Snapshots initial `mtimeMs:size` stamps for binary assets so unrelated saves in the same dir never trigger false recompiles. */
	const snapshotAssetStats = async (relPaths: readonly string[]): Promise<void> => {
		const files = editors.files;
		if (closed || !files || relPaths.length === 0) return;
		const byDir = new Map<string, string[]>();
		for (const rel of relPaths) {
			const dir = dirName(joinPath(root, rel));
			let list = byDir.get(dir);
			if (!list) byDir.set(dir, (list = []));
			list.push(rel);
		}
		await Promise.allSettled(
			[...byDir.entries()].map(async ([dir, rels]) => {
				try {
					const res = await files.readDir(dir);
					if (!Array.isArray(res?.entries)) return;
					const byName = new Map(res.entries.map((entry) => [entry.name, entry]));
					for (const rel of rels) {
						const entry = byName.get(baseName(rel));
						if (entry) assetStats.set(rel, `${entry.mtimeMs}:${entry.size}`);
					}
				} catch {
					// Ignore readDir errors; fallback versioning will handle refreshes.
				}
			}),
		);
	};

	/** Detects binary assets in `changedDirs` (or all on manual refresh) whose stat changed on disk so `Y.Map("files")` emits a recompile trigger. */
	const detectChangedAssets = async (
		changedDirs: ReadonlySet<string>,
		isManualRefresh: boolean,
		skipPaths: ReadonlySet<string>,
	): Promise<{ rel: string; version: number }[]> => {
		const files = editors.files;
		if (closed || !files || assetIdsByPath.size === 0) return [];
		const byDir = new Map<string, string[]>();
		for (const rel of assetIdsByPath.keys()) {
			if (skipPaths.has(rel)) continue;
			const dir = dirName(joinPath(root, rel));
			if (!isManualRefresh && !changedDirs.has(dir)) continue;
			let list = byDir.get(dir);
			if (!list) byDir.set(dir, (list = []));
			list.push(rel);
		}
		const bumped: { rel: string; version: number }[] = [];
		await Promise.allSettled(
			[...byDir.entries()].map(async ([dir, rels]) => {
				try {
					const res = await files.readDir(dir);
					if (Array.isArray(res?.entries)) {
						const byName = new Map(res.entries.map((entry) => [entry.name, entry]));
						for (const rel of rels) {
							const entry = byName.get(baseName(rel));
							if (!entry) continue;
							const stamp = `${entry.mtimeMs}:${entry.size}`;
							if (assetStats.get(rel) !== stamp) {
								assetStats.set(rel, stamp);
								const nextVer = (assetVersions.get(rel) ?? 1) + 1;
								assetVersions.set(rel, nextVer);
								bumped.push({ rel, version: nextVer });
							}
						}
						return;
					}
				} catch {
					// Fall through to version-counter bump when `fs.readDir` is unavailable.
				}
				for (const rel of rels) {
					const nextVer = (assetVersions.get(rel) ?? 1) + 1;
					assetVersions.set(rel, nextVer);
					bumped.push({ rel, version: nextVer });
				}
			}),
		);
		return bumped;
	};

	const verifyWebSibling = (state: TrackedFile, opened: FileTab): string | undefined => {
		if (modeType !== "web" || state.entry.id === "main") return undefined;
		if (editors.files && !editors.files.canReadWebPage) {
			return `requires updating Pika on ${options.nodeName ?? "this machine"} to preview web pages.`;
		}
		const rawRel = state.entry.path;
		if (hasDotOrForbiddenSegment(rawRel) || !WEB_TEXT_EXT.test(rawRel)) {
			return "is not allowed in a page preview.";
		}
		const effectiveReal = normalizePosixPath(opened.realPath ?? state.entry.fullPath);
		const prefix = canonicalRoot === "/" ? "/" : `${canonicalRoot}/`;
		if (!effectiveReal.startsWith(prefix)) {
			return "leads outside this folder and cannot be loaded.";
		}
		const realRel = effectiveReal.slice(prefix.length);
		if (!realRel || hasDotOrForbiddenSegment(realRel) || !WEB_TEXT_EXT.test(realRel)) {
			return "is not allowed in a page preview.";
		}
		if (!listedTruncated && !listedPathSet.has(realRel)) {
			return "is not in this folder's allowed file list and cannot be loaded.";
		}
		if (listedTruncated && realRel !== rawRel) {
			return "cannot be verified in a truncated folder listing and cannot be loaded.";
		}
		return undefined;
	};

	const recordLoadState = (state: TrackedFile): boolean => {
		const t = editors.tab(state.entry.key);
		if (t?.kind !== "file") return false;
		if (t.body.kind === "text") {
			const rejected = verifyWebSibling(state, t);
			if (rejected !== undefined) {
				loadWarnings.delete(state.entry.path);
				rejectedResources.set(state.entry.path, rejected);
				return false;
			}
			loadWarnings.delete(state.entry.path);
			rejectedResources.delete(state.entry.path);
			return true;
		}
		if (t.body.kind === "too_large") {
			loadWarnings.set(state.entry.path, `${state.entry.path} is larger than ${READ_LIMIT_LABEL} and cannot be edited here.`);
			rejectedResources.set(state.entry.path, `is larger than ${READ_LIMIT_LABEL} and cannot be inlined.`);
		} else if (t.body.kind === "binary") {
			loadWarnings.set(state.entry.path, `${state.entry.path} is not UTF-8 and cannot be edited here.`);
			rejectedResources.set(state.entry.path, "is not UTF-8 and cannot be inlined.");
		} else if (t.body.kind === "failed") {
			loadWarnings.set(state.entry.path, `${state.entry.path} could not be opened: ${t.body.message}`);
			rejectedResources.set(state.entry.path, `could not be read: ${t.body.message}`);
		}
		return false;
	};

	const updateUiStores = (changedStates?: readonly TrackedFile[]): void => {
		if (changedStates) {
			for (const state of changedStates) {
				const current = editors.tab(state.entry.key);
				syncStateFlags(state, current?.kind === "file" ? current : undefined);
			}
		} else {
			for (const state of trackedByKey.values()) {
				const current = editors.tab(state.entry.key);
				syncStateFlags(state, current?.kind === "file" ? current : undefined);
			}
		}

		const activeEntry = activeFileId ? trackedById.get(activeFileId) : undefined;
		const nextActivePath = activeEntry?.entry.path ?? absentActivePath ?? openedRelPath;
		if (activePath.get() !== nextActivePath) activePath.set(nextActivePath);
		const nextActiveRaw = activeEntry
			? editors.tab(activeEntry.entry.key)
			: absentActivePath !== undefined
				? editors.tab(fileKeyOf(joinPath(root, absentActivePath)))
				: editors.tab(tab.key);
		const nextActive = nextActiveRaw?.kind === "file" ? nextActiveRaw : undefined;
		if (activeTab.get() !== nextActive) activeTab.set(nextActive);

		let anyDirty = dirtyCount > 0;
		let anySaving = savingCount > 0;
		const nextAttention: { path: string; tab: FileTab }[] = [];
		for (const key of attentionKeys) {
			const state = trackedByKey.get(key);
			if (!state) continue;
			const current = editors.tab(key);
			if (current?.kind === "file") nextAttention.push({ path: state.entry.path, tab: current });
		}
		if (!trackedByKey.has(tab.key)) {
			const openedNow = editors.tab(tab.key);
			if (openedNow?.kind === "file") {
				if (isDirty(openedNow)) anyDirty = true;
				if (openedNow.saving) anySaving = true;
				if (needsAttention(openedNow, false)) nextAttention.push({ path: openedRelPath, tab: openedNow });
			}
		}
		if (dirty.get() !== anyDirty) dirty.set(anyDirty);
		if (saving.get() !== anySaving) saving.set(anySaving);
		nextAttention.sort((a, b) => (a.path < b.path ? -1 : 1));
		const prevAttention = attentionTabs.get();
		const attentionSame =
			prevAttention.length === nextAttention.length &&
			prevAttention.every((item, i) => item.path === nextAttention[i]!.path && item.tab === nextAttention[i]!.tab);
		if (!attentionSame) attentionTabs.set(nextAttention);

		const deletedDirtyPaths: string[] = [];
		for (const key of deletedDirtyKeys) {
			const state = trackedByKey.get(key);
			if (state) deletedDirtyPaths.push(state.entry.path);
		}
		deletedDirtyPaths.sort();
		const nextNotice =
			deletedDirtyPaths.length === 0
				? undefined
				: deletedDirtyPaths.length === 1
					? `${deletedDirtyPaths[0]} was deleted or renamed on disk. Your unsaved words stay in the bar above.`
					: `${deletedDirtyPaths.length} files with unsaved words were deleted or renamed on disk. Your unsaved words stay in the bar above.`;
		if (folderNotice.get() !== nextNotice) folderNotice.set(nextNotice);

		const nextWaiting: string[] = [];
		const waitingParts: string[] = [];
		for (const state of trackedByKey.values()) {
			const current = editors.tab(state.entry.key);
			if (current?.kind !== "file" || current.disk === undefined) continue;
			nextWaiting.push(state.entry.path);
			const diskSig = current.disk.kind === "deleted" ? "deleted" : `changed:${current.disk.stat?.hash ?? current.disk.text ?? ""}`;
			waitingParts.push(`${state.entry.path}\0${diskSig}`);
		}
		nextWaiting.sort();
		waitingParts.sort();
		const prevWaiting = waitingPaths.get();
		if (prevWaiting.length !== nextWaiting.length || prevWaiting.some((p, i) => p !== nextWaiting[i])) {
			waitingPaths.set(nextWaiting);
		}
		const nextWaitingSig = waitingParts.join("\n");
		if (nextWaitingSig !== lastWaitingSig) {
			lastWaitingSig = nextWaitingSig;
			diskVersion.set(diskVersion.get() + 1);
		}
	};

	const rebuildChanges = (changedStates?: readonly TrackedFile[]): void => {
		let dirtyMarks = false;
		const inspect = changedStates ?? trackedByPath.values();
		for (const state of inspect) {
			if (!state.inDoc) {
				if (markedKeys.delete(state.entry.key)) dirtyMarks = true;
				continue;
			}
			const now = currentTextTab(state.entry.key);
			const marks = now?.document?.marks ?? [];
			const nextText = marks.length > 0 && now?.body.kind === "text" ? toLf(now.body.text) : "";
			if (state.seenMarks !== marks || (marks.length > 0 && state.seenText !== nextText)) {
				dirtyMarks = true;
			}
			state.seenMarks = marks;
			state.seenText = nextText;
			if (marks.length > 0) markedKeys.add(state.entry.key);
			else markedKeys.delete(state.entry.key);
		}

		if (markedKeys.size === 0 && listedChanges.length === 0) return;
		if (!dirtyMarks && markedKeys.size > 0) return;

		const files = markedKeys.size > 0 ? sourceFiles(doc) : [];
		const fileById = new Map(files.map((file) => [file.id, file]));
		const inputs: SourceFileMarksInput[] = [];
		const sortedMarked = [...markedKeys]
			.map((key) => trackedByKey.get(key))
			.filter((state): state is TrackedFile => state !== undefined)
			.sort((a, b) => (a.entry.path < b.entry.path ? -1 : 1));
		for (const state of sortedMarked) {
			const now = currentTextTab(state.entry.key);
			const marks = now?.document?.marks;
			if (!marks?.length) continue;
			if (webHtmlText && state.entry.id === "main") {
				inputs.push({
					kind: "web-main",
					doc,
					path: state.entry.path,
					fileId: state.entry.id,
					text: webHtmlText,
					fileKey: state.entry.key,
					marks,
				});
				continue;
			}
			const file = fileById.get(state.entry.id);
			if (file?.text) inputs.push({ file, fileKey: state.entry.key, marks });
		}

		const made = changeMaker.of(inputs);
		const same = made.length === listedChanges.length && made.every((each, i) => each === listedChanges[i]);
		listedChanges = made;
		if (!same) changes.set(made.map(({ change }) => change));
	};

	/**
	 * Applies disk/buffer updates from `EditorStore` into `Y.Doc`. Skips unchanged tabs in O(1) via `lastTab`
	 * reference equality so 480-file folders process per-file check emits in tens of milliseconds.
	 */
	const follow = (): void => {
		if (closed || following > 0) return;

		// Re-establish directory watches if the connection (`NodeFiles`) changed.
		if (editors.files !== watchFiles) {
			syncDirWatches();
		}

		interface FilePlan {
			state: TrackedFile;
			yText: Y.Text;
			otherChanges: TextChange[];
			chosenChanges: TextChange[];
			chosenStep: number | undefined;
		}

		const changedStates: TrackedFile[] = [];
		const rejectedStates: TrackedFile[] = [];
		const otherPlans: FilePlan[] = [];
		const chosenPlans: FilePlan[] = [];
		let shouldClearUndo = false;
		let nextFolderBranch: string | null | undefined = folderBranch;

		for (const state of trackedByKey.values()) {
			const raw = editors.tab(state.entry.key);
			const now = raw?.kind === "file" ? raw : undefined;
			if (now === state.lastTab) continue;
			state.lastTab = now;
			changedStates.push(state);
			if (now?.body.kind !== "text") continue;
			if (modeType === "web" && state.entry.id !== "main") {
				const rejected = verifyWebSibling(state, now);
				if (rejected !== undefined) {
					loadWarnings.delete(state.entry.path);
					rejectedResources.set(state.entry.path, rejected);
					rejectedStates.push(state);
					continue;
				}
			}
			const yText = textOfFile(state.entry.id);
			if (!yText) continue;

			const { document } = now;
			const next = toLf(now.body.text);
			const fresh = document !== undefined && document.generation !== state.generation;
			const chosen = document && choiceAfter(state.step, document, next);
			if (document) {
				state.generation = document.generation;
				state.step = document.step;
				state.incarnation = now.tabIncarnation;
				if (folderBranch === undefined && document.branch !== undefined) {
					setBranch(document.branch);
					nextFolderBranch = document.branch;
				} else if (document.branch !== undefined && document.branch !== nextFolderBranch) {
					shouldClearUndo = true;
					nextFolderBranch = document.branch;
				}
			}

			if (fresh) {
				const newBranch = document?.branch;
				if (newBranch === undefined || newBranch !== nextFolderBranch) {
					shouldClearUndo = true;
					if (newBranch !== undefined) nextFolderBranch = newBranch;
				}
			}

			const currentY = yText.toString();
			const targetText = chosen ?? next;
			const otherChanges = currentY === targetText ? [] : hunks(currentY, targetText).reverse();
			const chosenChanges = chosen !== undefined && chosen !== next ? hunks(chosen, next).reverse() : [];
			const plan: FilePlan = {
				state,
				yText,
				otherChanges,
				chosenChanges,
				chosenStep: chosen !== undefined ? state.step : undefined,
			};
			if (otherChanges.length > 0) otherPlans.push(plan);
			if (chosen !== undefined) chosenPlans.push(plan);
		}

		if (changedStates.length === 0) {
			// Check if untracked workspace `tab.key` changed (e.g. clean-deleted opened tab or explicit "Write it again").
			if (!trackedByKey.has(tab.key)) {
				const openedNow = editors.tab(tab.key);
				const nowDeleted = openedNow?.kind === "file" && openedNow.disk?.kind === "deleted";
				if (openedWasDeleted && openedNow?.kind === "file" && !nowDeleted) {
					openedWasDeleted = false;
					scheduleRefresh();
				} else {
					openedWasDeleted = nowDeleted;
				}
				updateUiStores([]);
			}
			return;
		}

		following++;
		try {
			if (rejectedStates.length > 0) {
				doc.transact(() => {
					for (const state of rejectedStates) {
						filesMap.delete(state.entry.id);
					}
				}, diskOrigin);
				for (const state of rejectedStates) {
					unregisterTracked(state);
				}
				syncHolds();
			}
			if (otherPlans.length > 0) {
				for (const plan of otherPlans) {
					for (const change of plan.otherChanges) {
						dropOverwritten(undo, plan.yText, change);
					}
				}
				doc.transact(() => {
					for (const plan of otherPlans) {
						for (const change of plan.otherChanges) {
							if (change.to > change.from) plan.yText.delete(change.from, change.to - change.from);
							if (change.insert) plan.yText.insert(change.from, change.insert);
						}
					}
				}, diskOrigin);
			}

			if (shouldClearUndo) {
				setBranch(nextFolderBranch);
				undo.clear();
			}

			for (const plan of chosenPlans) {
				const beforeSteps = undo.undoStack.length;
				undo.stopCapturing();
				doc.transact(() => {
					for (const change of plan.chosenChanges) {
						if (change.to > change.from) plan.yText.delete(change.from, change.to - change.from);
						if (change.insert) plan.yText.insert(change.from, change.insert);
					}
				}, localOrigin);
				undo.stopCapturing();
				if (undo.undoStack.length > beforeSteps && plan.chosenStep !== undefined) {
					undo.undoStack.at(-1)!.meta.set(CHOICE, { key: plan.state.entry.key, step: plan.chosenStep } satisfies ChoiceMeta);
				}
			}
		} finally {
			following--;
		}

		rebuildChanges(changedStates);
		updateUiStores(changedStates);
	};

	// --- Directory watches (64-watch cap safe) -------------------------------------------------------------------

	const stopDirWatches = (): void => {
		for (const watch of dirWatches.values()) watch.stop();
		dirWatches.clear();
	};

	const scheduleRefresh = (changedDir?: string): void => {
		if (closed) return;
		if (changedDir) dirtyAssetDirs.add(changedDir);
		clearTimeout(refreshTimer);
		refreshTimer = setTimeout(() => {
			refreshTimer = undefined;
			void refresh();
		}, DIR_WATCH_DEBOUNCE_MS);
	};

	const syncDirWatches = (): void => {
		const files = editors.files;
		if (files !== watchFiles) {
			stopDirWatches();
			watchFiles = files;
			watchLimitWarning = undefined;
		}
		if (!files || closed) return;

		const allRels = [...trackedByPath.keys(), ...assetIdsByPath.keys()];
		const wantedAll = uniqueDirsOf(root, allRels);
		dirLimitWarning =
			wantedAll.length > MAX_DIR_WATCHES
				? `This folder has more than ${MAX_DIR_WATCHES} subdirectories; edits in deeper folders refresh when you reopen or save.`
				: undefined;
		const wanted = new Set(wantedAll.slice(0, MAX_DIR_WATCHES));

		for (const [dir, watch] of [...dirWatches]) {
			if (!wanted.has(dir)) {
				watch.stop();
				dirWatches.delete(dir);
			}
		}
		for (const dir of wanted) {
			if (dirWatches.has(dir)) continue;
			const watch = files.watch(dir, () => scheduleRefresh(dir));
			dirWatches.set(dir, watch);
			void watch.ready.then((ok) => {
				if (closed || watchFiles !== files || dirWatches.get(dir) !== watch) return;
				if (!ok) {
					dirWatches.delete(dir);
					watchLimitWarning = "Live refresh is unavailable for some subdirectories because the watch limit was reached.";
				}
			});
		}
	};

	// --- Hydrating & refreshing files ----------------------------------------------------------------------------

	const hydrateEntries = async (entries: readonly TrackedFile[], assetPathsToAdd: readonly string[] = []): Promise<void> => {
		if (closed) return;
		const toOpen: TrackedFile[] = [];
		const toReload: string[] = [];
		const toVerify: string[] = [];
		for (const state of entries) {
			const existing = editors.tab(state.entry.key);
			if (!existing) {
				toOpen.push(state);
			} else if (existing.kind === "file" && (existing.body.kind === "missing" || existing.body.kind === "failed")) {
				toReload.push(state.entry.key);
			} else if (existing.kind === "file" && existing.body.kind === "text") {
				// Re-verify existing workspace tabs (e.g. a deleted file returning on disk) BEFORE attaching or deletion-checking!
				toVerify.push(state.entry.key);
			}
		}
		if (toOpen.length > 0 || toReload.length > 0 || toVerify.length > 0) {
			await Promise.allSettled([
				...toOpen.map((state) => editors.open(state.entry.fullPath, { externalWatch: true })),
				...toReload.map((key) => editors.reload(key)),
				...(toVerify.length > 0 ? [editors.checkFiles(toVerify)] : []),
			]);
		}
		if (closed) return;

		const ready: { state: TrackedFile; text: string }[] = [];
		let holdsChanged = false;
		following++;
		try {
			for (const state of entries) {
				if (!trackedByKey.has(state.entry.key)) continue;
				const ok = recordLoadState(state);
				if (!ok) {
					if (state.entry.key !== tab.key) {
						unregisterTracked(state);
						holdsChanged = true;
					}
					continue;
				}
				editors.openDocument(state.entry.key, { externalWatch: true, branchRoot: root });
				const now = currentTextTab(state.entry.key);
				if (now?.body.kind === "text") {
					state.lastTab = now;
					state.generation = now.document?.generation ?? 0;
					state.step = now.document?.step ?? 0;
					state.incarnation = now.tabIncarnation;
					if (folderBranch === undefined && now.document?.branch !== undefined) setBranch(now.document.branch);
					ready.push({ state, text: toLf(now.body.text) });
				}
			}
			if (holdsChanged) syncHolds();

			if (ready.length > 0 || assetPathsToAdd.length > 0) {
				doc.transact(() => {
					for (const { state, text } of ready) attachToDoc(state, text);
					for (const rel of assetPathsToAdd) attachAssetToDoc(rel);
					if (settingsMap && filesMap.has("main") && !settingsMap.has("main")) settingsMap.set("main", "main");
				}, diskOrigin);
			}
		} finally {
			following--;
		}
		if (assetPathsToAdd.length > 0) await snapshotAssetStats(assetPathsToAdd);
		const hydratedStates = ready.map(({ state }) => state);
		rebuildChanges(hydratedStates);
		updateUiStores(hydratedStates);
		syncDirWatches();
	};

	const runRefresh = async (): Promise<void> => {
		const files = editors.files;
		if (closed || !files) return;

		let listed: { paths: string[]; truncated: boolean; realRoot?: string };
		try {
			const res = await files.request("fs.list", { root });
			const realRoot =
				typeof (res as { realRoot?: unknown }).realRoot === "string"
					? normalizePosixPath((res as { realRoot: string }).realRoot)
					: undefined;
			listed = { paths: res.paths, truncated: Boolean(res.truncated), ...(realRoot ? { realRoot } : {}) };
		} catch {
			return;
		}
		if (closed) return;

		if (listed.realRoot) canonicalRoot = listed.realRoot;
		listedTruncated = listed.truncated;
		listedPathSet.clear();
		for (const raw of listed.paths) {
			const safe = safeCleanPath(raw);
			if (safe) listedPathSet.add(safe);
		}

		truncatedWarning = listed.truncated ? "This folder has too many files to list completely. Some files may not appear here." : undefined;

		const changedDirs = new Set(dirtyAssetDirs);
		dirtyAssetDirs.clear();
		const isManualRefresh = changedDirs.size === 0;

		// Classify paths currently present on disk via the shared pinning helper so `mainRelPath`, `openedRelPath`,
		// and the currently selected main/active files are never evicted when >500 files exist.
		const currentMainId = settingsMap?.get("main") ?? "main";
		const extraPinned = [
			currentMainId ? trackedById.get(currentMainId)?.entry.path : undefined,
			activeFileId ? trackedById.get(activeFileId)?.entry.path : undefined,
		].filter((p): p is string => p !== undefined);
		const classified = classifyPaths(modeType, listed.paths, {
			mainPath: mainRelPath,
			openedRelPath,
			extraPinned,
			forceIncludePinned: false,
		});
		syncLimitRejections(classified.droppedByLimit);
		fileCountWarning = classified.overFileLimit
			? `This folder has more than ${MAX_FOLDER_FILES} files; only the first ${MAX_FOLDER_FILES} are loaded here.`
			: undefined;
		const nextTextSet = new Set(classified.textPaths);
		const nextAssetSet = new Set(classified.assetPaths);

		// 1. Detect newly added text & asset files.
		const addedTracked: TrackedFile[] = [];
		for (const rel of nextTextSet) {
			if (!trackedByPath.has(rel)) {
				addedTracked.push(registerTracked(rel));
			}
		}
		const addedAssets = [...nextAssetSet].filter((rel) => !assetIdsByPath.has(rel));
		const addedAssetSet = new Set(addedAssets);

		// Hold new keys BEFORE opening any tabs so `#evictOverflow` never evicts user code tabs.
		if (addedTracked.length > 0) syncHolds();
		if (addedTracked.length > 0 || addedAssets.length > 0) {
			await hydrateEntries(addedTracked, addedAssets);
		}
		if (closed) return;

		// 2. Verify ALL existing tracked text files on disk (including git-ignored files or files omitted by truncated `fs.list`)
		// BEFORE ever treating any tracked file as deleted!
		const addedKeySet = new Set(addedTracked.map((added) => added.entry.key));
		const keysToCheck = [...trackedByKey.keys()].filter((key) => !addedKeySet.has(key));
		if (!trackedByKey.has(tab.key) && editors.tab(tab.key)?.kind === "file") {
			keysToCheck.push(tab.key);
		}
		if (keysToCheck.length > 0) {
			await editors.checkFiles(keysToCheck);
		}
		if (closed) return;

		// 3. Classify true deletions (and newly-disallowed web symlinks/ignored siblings) from verified tab state.
		const removedClean: TrackedFile[] = [];
		const rejectedNow: TrackedFile[] = [];
		let hasDirtyDeleted = false;
		for (const state of trackedByPath.values()) {
			const current = editors.tab(state.entry.key);
			const deletedOnDisk = current?.kind === "file" && (current.disk?.kind === "deleted" || current.body.kind === "missing");
			if (!deletedOnDisk) {
				state.deletedWhileDirty = false;
				if (modeType === "web" && state.entry.id !== "main" && current?.kind === "file" && current.body.kind === "text") {
					const rejected = verifyWebSibling(state, current);
					if (rejected !== undefined) {
						loadWarnings.delete(state.entry.path);
						rejectedResources.set(state.entry.path, rejected);
						rejectedNow.push(state);
					}
				}
				continue;
			}
			const dirty = current !== undefined && (isDirty(current) || (current.kind === "file" && current.document?.unkept !== undefined));
			if (dirty) {
				state.deletedWhileDirty = true;
				hasDirtyDeleted = true;
			} else {
				removedClean.push(state);
			}
		}

		// Only drop assets absent from `fs.list` when the list was not truncated.
		const removedAssets: string[] = [];
		if (!listed.truncated) {
			for (const rel of assetIdsByPath.keys()) {
				if (!nextAssetSet.has(rel)) removedAssets.push(rel);
			}
		}
		const skipAssetCheck = new Set([...addedAssetSet, ...removedAssets]);
		const bumpedAssets = await detectChangedAssets(changedDirs, isManualRefresh, skipAssetCheck);
		if (closed) return;

		if (removedClean.length > 0 || addedTracked.length > 0 || absentActivePath !== undefined || mainAbsent.get() || hasDirtyDeleted) {
			await refreshBranch();
			if (closed) return;
		}

		// 4. Apply clean deletions, newly-rejected web siblings, and changed figure/asset bumps in ONE `diskOrigin` transaction.
		let webMainRemoved = false;
		if (removedClean.length > 0 || rejectedNow.length > 0 || removedAssets.length > 0 || bumpedAssets.length > 0) {
			following++;
			try {
				doc.transact(() => {
					for (const state of removedClean) {
						if (webHtmlText && state.entry.id === "main") {
							// Never wipe `webSource` into an empty writable buffer; `mainAbsent` + `applyYTextWrite` keep it read-only and intact.
							webMainRemoved = true;
						} else {
							filesMap.delete(state.entry.id);
						}
					}
					for (const state of rejectedNow) {
						filesMap.delete(state.entry.id);
					}
					for (const rel of removedAssets) {
						const assetId = assetIdsByPath.get(rel);
						if (assetId) filesMap.delete(assetId);
						assetIdsByPath.delete(rel);
						assetVersions.delete(rel);
						assetStats.delete(rel);
					}
					for (const { rel, version } of bumpedAssets) {
						const assetId = assetIdsByPath.get(rel);
						const entry = assetId ? filesMap.get(assetId) : undefined;
						if (entry) entry.set("asset", makeAssetRef(rel, version));
					}
				}, diskOrigin);
			} finally {
				following--;
			}
			if (removedClean.length > 0 || rejectedNow.length > 0) {
				for (const state of removedClean) {
					loadWarnings.delete(state.entry.path);
					unregisterTracked(state);
				}
				for (const state of rejectedNow) {
					loadWarnings.delete(state.entry.path);
					unregisterTracked(state);
				}
				const openedNow = editors.tab(tab.key);
				openedWasDeleted = openedNow?.kind === "file" && openedNow.disk?.kind === "deleted";
				syncHolds();
			}
			if (webMainRemoved && !mainAbsent.get()) {
				mainAbsent.set(true);
			}
		}

		syncDirWatches();
		updateUiStores();
	};

	const refresh = async (): Promise<void> => {
		if (closed) return;
		if (refreshTimer !== undefined) {
			clearTimeout(refreshTimer);
			refreshTimer = undefined;
		}
		if (refreshInFlight) {
			refreshQueued = true;
			return refreshInFlight;
		}
		const run = (async () => {
			await initialHydration;
			do {
				refreshQueued = false;
				await runRefresh();
			} while (refreshQueued && !closed);
		})();
		refreshInFlight = run;
		try {
			await run;
		} finally {
			if (refreshInFlight === run) refreshInFlight = undefined;
		}
	};

	// --- Compile context -----------------------------------------------------------------------------------------

	const compile: FolderCompileContext = {
		root,
		compileId,
		dirty,
		waitingPaths,
		diskVersion,
		diskOverride(relPath) {
			if (waitingPaths.get().length === 0) return undefined;
			const safe = safeCleanPath(relPath) ?? relPath;
			const state = trackedByPath.get(safe);
			if (!state) return undefined;
			const current = currentTextTab(state.entry.key);
			if (current?.body.kind !== "text") return undefined;
			if (current.disk?.kind === "deleted") return null;
			if (current.disk?.kind === "changed" && current.disk.text !== undefined) return toLf(current.disk.text);
			return toLf(current.body.saved);
		},
		hasUnsavedOverlays() {
			if (waitingPaths.get().length > 0) return false;
			for (const state of trackedByKey.values()) {
				const current = editors.tab(state.entry.key);
				if (current && isDirty(current)) return true;
			}
			return false;
		},
		overlays() {
			if (waitingPaths.get().length > 0) return { overlays: [], warnings: [] };
			const overlays: FolderCompileOverlay[] = [];
			const warnings: string[] = [];
			const sorted = [...trackedByPath.values()].sort((a, b) => (a.entry.path < b.entry.path ? -1 : 1));
			for (const state of sorted) {
				const current = currentTextTab(state.entry.key);
				if (current?.body.kind !== "text" || !isDirty(current)) continue;
				const raw = synthesizeDiskText(current.body.text, current.body.hasLeadingBom);
				if (utf8Encoder.encode(raw).length > LIMITS.maxReadBytes) {
					warnings.push(`${state.entry.path} has unsaved edits larger than ${READ_LIMIT_LABEL}, so the preview uses the saved file.`);
					continue;
				}
				if (overlays.length >= MAX_OVERLAYS) {
					warnings.push(`More than ${MAX_OVERLAYS} files have unsaved edits; ${state.entry.path} is previewed from disk.`);
					continue;
				}
				overlays.push({ path: state.entry.path, text: raw });
			}
			return { overlays, warnings };
		},
		folderWarnings() {
			const list: { path?: string; message: string }[] = [];
			for (const [path, message] of [...loadWarnings.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
				list.push({ path, message });
			}
			if (truncatedWarning) list.push({ message: truncatedWarning });
			if (fileCountWarning) list.push({ message: fileCountWarning });
			if (dirLimitWarning) list.push({ message: dirLimitWarning });
			if (watchLimitWarning) list.push({ message: watchLimitWarning });
			return list;
		},
		unreadableResources() {
			return rejectedResources;
		},
	};

	// --- DocumentSession & FolderSession surface -----------------------------------------------------------------

	const noAssets = async (): Promise<never> => {
		throw new Error("Images cannot be uploaded here. Put the image into the folder and reference its path.");
	};

	const getLocalFolderAsset = async (id: string): Promise<{ bytes: Uint8Array; mimeType: string }> => {
		let rawRel: string;
		if (id.startsWith("local:")) {
			const withoutPrefix = id.slice("local:".length);
			const atIndex = withoutPrefix.lastIndexOf("@");
			rawRel = atIndex >= 0 && /^\d+$/.test(withoutPrefix.slice(atIndex + 1)) ? withoutPrefix.slice(0, atIndex) : withoutPrefix;
		} else if (modeType === "web") {
			rawRel = id;
		} else {
			throw new Error(`Unknown folder asset "${id}".`);
		}
		const relPath = safeCleanPath(rawRel);
		if (!relPath || relPath !== rawRel) throw new Error(`"${rawRel}" is not a valid path inside this folder.`);
		const fullPath = normalizePosixPath(joinPath(root, relPath));
		if (!within(fullPath, root) || fullPath === root) throw new Error(`"${relPath}" points outside this folder.`);
		if (modeType === "web") {
			if (hasDotOrForbiddenSegment(relPath) || (!WEB_BINARY_EXT.test(relPath) && !WEB_TEXT_EXT.test(relPath))) {
				throw new NodeRequestError({ code: "permission_denied", message: `${relPath} is not allowed in a page preview.` });
			}
			const rejected = rejectedResources.get(relPath);
			if (rejected !== undefined) {
				throw new NodeRequestError({ code: "permission_denied", message: `${relPath} ${rejected}` });
			}
			const tracked = trackedByPath.get(relPath);
			const liveText = tracked?.inDoc ? textOfFile(tracked.entry.id) : undefined;
			if (liveText) {
				return { bytes: utf8Encoder.encode(liveText.toString()), mimeType: mimeOfPath(relPath) ?? "application/octet-stream" };
			}
			if (!listedTruncated && !listedPathSet.has(relPath)) {
				throw new NodeRequestError({ code: "permission_denied", message: `${relPath} is not in this folder's allowed file list.` });
			}
		}
		const files = editors.files;
		if (!files) {
			throw new Error(
				modeType === "web"
					? "The machine is offline, so images and fonts cannot be loaded right now."
					: "The machine is offline, so images cannot be loaded right now.",
			);
		}
		if (modeType === "web" && !files.canReadWebPage) {
			const nodeLabel = options.nodeName ?? "this machine";
			throw new Error(`Update Pika on ${nodeLabel} to preview web pages.`);
		}
		if (!files.canReadBytes) {
			const nodeLabel = options.nodeName ?? "this machine";
			throw new Error(
				modeType === "web"
					? `Update Pika on ${nodeLabel} to load images and fonts in web folders.`
					: `Update Pika on ${nodeLabel} to load images in Typst folders.`,
			);
		}
		const { bytes } = await files.readBytes(fullPath, { root, ...(modeType === "web" ? { webPage: true } : {}) });
		return { bytes, mimeType: mimeOfPath(relPath) ?? "application/octet-stream" };
	};

	const summary: DocumentSummary = {
		id: compileId,
		type: modeType,
		title: baseName(root),
		createdAt: 0,
		updatedAt: 0,
		openThreads: 0,
	};

	const session: FolderSession = {
		kind: "folder",
		modeType,
		root,
		openedFileId,
		openedRelPath,
		id: compileId,
		summary: createStore<DocumentSummary | undefined>(summary),
		doc,
		localOrigin,
		awareness: new Awareness(doc),
		readOnly: false,
		connection: createStore(LIVE),
		presence: createStore([]),
		threads: createStore([]),
		changes,
		batches: createStore([]),
		assets: {
			upload: noAssets,
			get: modeType === "typst" || modeType === "web" ? getLocalFolderAsset : noAssets,
			url: noAssets,
			copyFrom: noAssets,
		},
		createThread: never("comments"),
		reply: never("comments"),
		editMessage: never("comments"),
		deleteThread: never("comments"),
		resolve: never("comments"),
		reopen: never("comments"),
		sendThreads: never("comments"),
		announce: never("comments"),
		undo,
		activeTab,
		activePath,
		branch,
		mainAbsent,
		attentionTabs,
		folderNotice,
		dirty,
		saving,
		setActiveFileId(id, absentPath) {
			activeFileId = id;
			absentActivePath = absentPath;
			updateUiStores();
		},
		entryById(id) {
			return trackedById.get(id)?.entry;
		},
		entryByPath(relPath) {
			const safe = safeCleanPath(relPath) ?? relPath;
			return trackedByPath.get(safe)?.entry;
		},
		trackedKeys() {
			return [...trackedByKey.keys()];
		},
		async saveAll() {
			await Promise.all([...trackedByKey.keys()].map((key) => editors.save(key)));
		},
		compile,
		refresh,
		undoStep(which) {
			if (which === "undo") undo.undo();
			else undo.redo();
		},
		keepMarks(ids) {
			for (const state of trackedByKey.values()) {
				const now = currentTextTab(state.entry.key);
				if (!now?.document) continue;
				const markIds = now.document.marks.filter(({ id }) => ids?.includes(id) ?? true).map(({ id }) => id);
				if (markIds.length > 0) editors.keepMarks(state.entry.key, markIds);
			}
		},
		keepChange(id) {
			const found = listedChanges.find(({ change }) => change.id === id);
			if (found) session.keepMarks(found.marks);
		},
		async revertChange(id) {
			const found = listedChanges.find(({ change }) => change.id === id);
			if (!found || found.marks.length === 0) {
				return { ok: false, reason: "conflict", detail: "The text was changed since." };
			}
			editors.undoMarks(found.fileKey, found.marks);
			return { ok: true };
		},
		async restoreLocalText(next, relPath, bom) {
			const rel = relPath ?? openedRelPath;
			const state = trackedByPath.get(rel);
			if (!state) throw new Error("This file is no longer part of the folder.");
			const yText = textOfFile(state.entry.id);
			if (!yText) throw new Error("This file cannot be edited here.");
			const { bodyText } = splitLeadingBom(next);
			const current = yText.toString();
			const currentTab = currentTextTab(state.entry.key);
			const currentBom = currentTab?.body.kind === "text" ? currentTab.body.hasLeadingBom : false;
			const targetBom = bom ?? currentBom;
			if (current !== bodyText) {
				if (bom !== undefined) pendingBomByKey.set(state.entry.key, bom);
				undo.stopCapturing();
				doc.transact(() => {
					for (const change of hunks(current, bodyText).reverse()) {
						if (change.to > change.from) yText.delete(change.from, change.to - change.from);
						if (change.insert) yText.insert(change.from, change.insert);
					}
				}, localOrigin);
				undo.stopCapturing();
				pendingBomByKey.delete(state.entry.key);
			} else if (currentBom !== targetBom) {
				editors.editDocument(state.entry.key, bodyText, undefined, undefined, targetBom);
			}
			return editors.save(state.entry.key);
		},
		listVersions: never("versions"),
		createVersion: never("versions"),
		nameVersion: never("versions"),
		openVersion: never("versions"),
		restoreVersion: never("versions"),
		stored: never("comments"),
		flush: async () => session.saveAll(),
		close() {
			if (closed) return;
			closed = true;
			clearTimeout(refreshTimer);
			stopDirWatches();
			unsubscribeEditors();
			filesMap.unobserveDeep(onFilesDeep);
			if (webHtmlText) webHtmlText.unobserve(onWebSource);
			undo.off("stack-item-added", onStackItemAdded);
			for (const key of trackedByKey.keys()) {
				editors.holdDocument(key, false);
			}
			editors.holdDocument(tab.key, false);
			editors.releaseHolds(session);
			session.awareness.destroy();
			doc.destroy();
		},
	};

	// --- Wire Y.Doc -> EditorStore and Y.UndoManager hooks -------------------------------------------------------

	const applyYTextWrite = (key: string, yText: Y.Text, transaction: Y.Transaction): void => {
		const current = editors.tab(key);
		const state = trackedByKey.get(key);
		const absent = !current || current.kind !== "file" || current.disk?.kind === "deleted" || current.body.kind === "missing";
		if (absent && !(current?.kind === "file" && current.body.kind === "text" && (isDirty(current) || state?.deletedWhileDirty))) {
			const expected = current?.kind === "file" && current.body.kind === "text" ? toLf(current.body.text) : "";
			const actual = yText.toString();
			if (actual !== expected) {
				following++;
				try {
					doc.transact(() => {
						const changes = hunks(actual, expected).reverse();
						for (const change of changes) {
							if (change.to > change.from) yText.delete(change.from, change.to - change.from);
							if (change.insert) yText.insert(change.from, change.insert);
						}
					}, diskOrigin);
				} finally {
					following--;
				}
			}
			if (transaction.origin === undo) refused = true;
			return;
		}
		const bom = pendingBomByKey.get(key);
		pendingBomByKey.delete(key);
		if (transaction.origin === undo) {
			const want = yText.toString();
			const choice = undo.currStackItem?.meta.get(CHOICE) as ChoiceMeta | undefined;
			editors.editDocument(key, want, undo.undoing ? "undo" : "redo", choice?.key === key ? choice.step : undefined);
			const now = currentTextTab(key);
			if (now?.body.kind === "text" && toLf(now.body.text) !== want) refused = true;
		} else {
			editors.editDocument(key, yText.toString(), undefined, undefined, bom);
		}
	};

	const onFilesDeep = (events: readonly Y.YEvent<Y.AbstractType<unknown>>[], transaction: Y.Transaction) => {
		if (closed || transaction.origin === diskOrigin) return;
		const touchedKeys = new Map<string, Y.Text>();
		for (const event of events) {
			if (event.target instanceof Y.Text) {
				const key = textToKey.get(event.target);
				if (key) touchedKeys.set(key, event.target);
			}
		}
		for (const [key, yText] of touchedKeys) {
			applyYTextWrite(key, yText, transaction);
		}
	};

	const onWebSource = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
		if (closed || transaction.origin === diskOrigin || !webHtmlText) return;
		const key = textToKey.get(webHtmlText);
		if (key) applyYTextWrite(key, webHtmlText, transaction);
	};

	const onStackItemAdded = ({ stackItem, origin, type }: { stackItem: UndoStackItem; origin: unknown; type: "undo" | "redo" }) => {
		if (origin === undo && refused) {
			refused = false;
			(type === "redo" ? undo.redoStack : undo.undoStack).pop();
			return;
		}
		const choice = origin === undo ? (undo.currStackItem?.meta.get(CHOICE) as ChoiceMeta | undefined) : undefined;
		if (choice !== undefined) stackItem.meta.set(CHOICE, choice);
	};

	filesMap.observeDeep(onFilesDeep);
	if (webHtmlText) webHtmlText.observe(onWebSource);
	undo.on("stack-item-added", onStackItemAdded);

	// --- Initial population & hold registration ------------------------------------------------------------------

	const { textPaths, assetPaths, overFileLimit, droppedByLimit } = classifyPaths(modeType, options.initialPaths, {
		mainPath: mainRelPath,
		openedRelPath,
		forceIncludePinned: true,
	});
	syncLimitRejections(droppedByLimit);
	if (overFileLimit) {
		fileCountWarning = `This folder has more than ${MAX_FOLDER_FILES} files; only the first ${MAX_FOLDER_FILES} are loaded here.`;
	}
	const initialTracked = textPaths.map(registerTracked);

	// Register holds BEFORE opening any sibling tabs so `#evictOverflow` never evicts user code tabs.
	syncHolds();

	// Synchronously attach already-loaded tabs (at least the opened tab) and asset placeholders.
	const needsAsyncOpen: TrackedFile[] = [];
	let initialHoldsChanged = false;
	following++;
	try {
		doc.transact(() => {
			for (const state of initialTracked) {
				const now = currentTextTab(state.entry.key);
				if (now?.body.kind === "text") {
					const rejected = verifyWebSibling(state, now);
					if (rejected !== undefined) {
						rejectedResources.set(state.entry.path, rejected);
						if (state.entry.key !== tab.key) {
							unregisterTracked(state);
							initialHoldsChanged = true;
						}
						continue;
					}
					editors.openDocument(state.entry.key, { externalWatch: true, branchRoot: root });
					const opened = currentTextTab(state.entry.key);
					if (opened?.body.kind === "text") {
						state.lastTab = opened;
						state.generation = opened.document?.generation ?? 0;
						state.step = opened.document?.step ?? 0;
						state.incarnation = opened.tabIncarnation;
						if (folderBranch === undefined && opened.document?.branch !== undefined) setBranch(opened.document.branch);
						attachToDoc(state, toLf(opened.body.text));
					}
				} else {
					needsAsyncOpen.push(state);
				}
			}
			for (const rel of assetPaths) attachAssetToDoc(rel);
			if (settingsMap) settingsMap.set("main", "main");
		}, diskOrigin);
	} finally {
		following--;
	}
	if (initialHoldsChanged) syncHolds();

	const unsubscribeEditors = editors.subscribe(follow);
	syncDirWatches();
	rebuildChanges();
	updateUiStores();

	const initialHydration = Promise.all([
		needsAsyncOpen.length > 0 ? hydrateEntries(needsAsyncOpen) : Promise.resolve(),
		assetPaths.length > 0 ? snapshotAssetStats(assetPaths) : Promise.resolve(),
	]).then(() => {});
	void initialHydration;

	return session;
}
