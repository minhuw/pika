/**
 * Review proposals, decisions, undo, and Proposed-folder read-only session for local LaTeX, Typst, and web folders.
 * Reuses the text merge / hunk / plan primitives from `./proposals` across every changed file in a folder copy.
 */
import {
	addSourceFile,
	cleanPath,
	fileAnchor,
	lineOf,
	type SourceFile,
	sourceAnchor,
	sourceFiles,
	webAssets,
	webSource,
} from "@pika/docs-source";
import { localImageLinks } from "@pika/docs-text";
import { applyChanges, conflictsIn, editState, holds, hunks, merge, pick, type TextChange } from "@pika/docs-text/merge";
import {
	anchorsOf,
	createStore,
	type DocAnchor,
	type Proposal,
	type ProposalDecision,
	type ProposalEdit,
	type ProposalRef,
} from "@pika/documents";
import { LIMITS } from "@pika/protocol";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { sha256TextHex } from "../../lib/sha256";
import { NodeRequestError } from "../../nodes/channel";
import { type FileProposal, type FileReview, type Requests, toBase64Url } from "../../nodes/contract";
import { spliceRaw, toLf } from "../../nodes/document-text";
import { type EditorStore, isDirty, splitLeadingBom, synthesizeDiskText } from "../../nodes/editor";
import { baseName, dirName, joinPath, type NodeFiles, normalizePosixPath, within } from "../../nodes/files";
import { errorText } from "../hooks";
import { AlreadyInFile, type Decision } from "./decisions";
import type { FolderModeType, FolderSession } from "./folder";
import { type Copy, locate, makeCopy, plan, present, readVersion, reviewHunks, type Version } from "./proposals";

/** SHA-256 sentinel used when a file does not exist on the base (added) or copy (deleted) side. */
export const ABSENT_HASH = "0".repeat(64);
const ABSENT_VERSION: Version = { raw: "", text: "", hash: ABSENT_HASH };

export interface FolderProposalFile {
	path: string;
	basePath?: string;
	copyPath?: string;
	ownerPath: string;
	kind: "modified" | "added" | "deleted";
}

export type FolderFileProposalInfo = FileProposal & {
	kind?: "file" | "folder";
	files?: FolderProposalFile[];
};

export interface FolderFileCopy {
	file: FolderProposalFile;
	path: string;
	kind: "modified" | "added" | "deleted";
	base: Version;
	proposed: Version;
	/** Current owner disk version (used for non-editor files like `Makefile` that are not opened in `session.doc`). */
	owner?: Version;
	/** Non-fatal read error on `ownerPath` (e.g. binary or >512 KiB). */
	ownerError?: string;
	copy: Copy;
	changes: (TextChange & { id: string })[];
}

export interface FolderCopy {
	info: FolderFileProposalInfo;
	revision: number;
	files: FolderFileCopy[];
	/** Binary assets discovered inside `info.copyPath` (including agent-added figures for Typst/LaTeX Proposed). */
	copyAssets?: readonly string[];
	/** Binary assets added or modified by the agent inside the folder (normalized relative to the folder root). */
	agentChangedAssets?: readonly string[];
	/** Per-asset `mtimeMs:size` stamps inside `info.copyPath` so in-place figure replacements bump `revision`. */
	copyAssetStamps?: Readonly<Record<string, string>>;
	/** Per-asset `mtimeMs:size` stamps in the owner's live folder so LaTeX Proposed warns if owner replaced a figure. */
	ownerAssetStamps?: Readonly<Record<string, string>>;
	/** Web-folder copy files rejected because their canonical `realPath` escapes `copyRoot` or breaks the web allowlist. */
	rejectedCopyWeb?: Readonly<Record<string, string>>;
}

export interface FolderSnapshot {
	list: FileReview;
	copies: FolderCopy[];
}

export interface FolderDecision extends Decision {
	/** Relative path inside the reviewed folder root (for Undo routing to the right file). */
	file?: string;
}

export interface FolderReviewTarget {
	files: NodeFiles;
	store: EditorStore;
	session: FolderSession;
	/** Records the pre-apply text of an accepted file as a post-HEAD draft snapshot. */
	snapshotDraft?: (path: string, content: string, summary?: string) => void;
}

const changedMessage = "The file changed. Check the proposal again.";
const revisedMessage = "The proposal changed. Review the latest version.";
const composingMessage = "Finish typing before deciding this proposal.";

const MIME_BY_EXT: Readonly<Record<string, string>> = {
	pdf: "application/pdf",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	ico: "image/x-icon",
	svg: "image/svg+xml",
	ttf: "font/ttf",
	otf: "font/otf",
	woff: "font/woff",
	woff2: "font/woff2",
	mp3: "audio/mpeg",
	mp4: "video/mp4",
	webm: "video/webm",
	ogg: "audio/ogg",
	wav: "audio/wav",
};

const BINARY_ASSET_EXT = /\.(?:png|jpe?g|gif|webp|avif|ico|svg|pdf|ttf|otf|woff2?|mp3|mp4|webm|ogg|wav)$/i;

function mimeOfPath(relPath: string): string {
	const ext = /\.([^./]+)$/.exec(relPath)?.[1]?.toLowerCase();
	return (ext && Object.hasOwn(MIME_BY_EXT, ext) ? MIME_BY_EXT[ext] : undefined) ?? "application/octet-stream";
}

function safeCleanPath(raw: string): string | undefined {
	try {
		return cleanPath(raw);
	} catch {
		return undefined;
	}
}

function folderPrefixOf(info: FolderFileProposalInfo): string {
	const tree = normalizePosixPath(info.tree);
	const copyPath = normalizePosixPath(info.copyPath);
	if (copyPath === tree) return "";
	const prefix = tree === "/" ? "/" : `${tree}/`;
	return copyPath.startsWith(prefix) ? `${copyPath.slice(prefix.length)}/` : "";
}

/** Converts a repo-relative path (from `info.pictures` / `info.otherFiles`) to a folder-relative path, or undefined if outside this folder. */
function repoRelToFolderRel(rawPath: string, folderPrefix: string): string | undefined {
	const cleaned = safeCleanPath(rawPath);
	if (!cleaned || cleaned.split("/").includes(".git")) return undefined;
	if (!folderPrefix) return cleaned;
	if (!cleaned.startsWith(folderPrefix)) return undefined;
	return safeCleanPath(cleaned.slice(folderPrefix.length));
}

function parseAssetStamp(stamp: string | undefined): { mtimeMs: number; size: number } | undefined {
	if (!stamp) return undefined;
	const sep = stamp.indexOf(":");
	if (sep < 0) return undefined;
	const mtimeMs = Number(stamp.slice(0, sep));
	const size = Number(stamp.slice(sep + 1));
	return Number.isFinite(mtimeMs) && Number.isFinite(size) ? { mtimeMs, size } : undefined;
}

let folderRevision = 0;

function makeFolderFileCopy(
	info: FolderFileProposalInfo,
	file: FolderProposalFile,
	base: Version,
	proposed: Version,
	previous?: FolderFileCopy,
): FolderFileCopy | undefined {
	if (file.kind === "added") {
		const id = `${info.id}:${file.path}:add`;
		const change = { from: 0, to: 0, insert: proposed.text, id };
		const copy: Copy = { info, base, proposed, revision: previous?.copy.revision ?? ++folderRevision, changes: [change] };
		return { file, path: file.path, kind: "added", base, proposed, copy, changes: [change] };
	}
	if (file.kind === "deleted") {
		const id = `${info.id}:${file.path}:del`;
		const change = { from: 0, to: base.text.length, insert: "", id };
		const copy: Copy = { info, base, proposed, revision: previous?.copy.revision ?? ++folderRevision, changes: [change] };
		return { file, path: file.path, kind: "deleted", base, proposed, copy, changes: [change] };
	}
	const rawCopy = makeCopy(info, base, proposed, previous?.copy);
	if (rawCopy.changes.length === 0) return undefined;
	// Namespace hunk ids by relative path once so identical edits in two files never collide
	// and reused `previous.copy` changes keep their exact ids across reloads.
	const prefix = `${file.path}::`;
	const changes = rawCopy.changes.map((c) => (c.id.startsWith(prefix) ? c : { ...c, id: `${prefix}${c.id}` }));
	const copy: Copy = { ...rawCopy, changes };
	return { file, path: file.path, kind: "modified", base, proposed, copy, changes };
}

function sameFolderCopy(
	prev: FolderCopy | undefined,
	info: FolderFileProposalInfo,
	nextFiles: readonly FolderFileCopy[],
	nextCopyAssets: readonly string[],
	nextCopyAssetStamps: Readonly<Record<string, string>>,
): boolean {
	if (
		!prev ||
		prev.info.issue !== info.issue ||
		prev.info.updatedAt !== info.updatedAt ||
		prev.info.otherFileCount !== info.otherFileCount ||
		prev.files.length !== nextFiles.length
	) {
		return false;
	}
	if (JSON.stringify(prev.info.otherFiles ?? []) !== JSON.stringify(info.otherFiles ?? [])) return false;
	if (JSON.stringify(prev.info.pictures ?? []) !== JSON.stringify(info.pictures ?? [])) return false;
	const prevAssets = prev.copyAssets ?? [];
	if (prevAssets.length !== nextCopyAssets.length || prevAssets.some((a, i) => a !== nextCopyAssets[i])) return false;
	const prevStamps = prev.copyAssetStamps ?? {};
	for (const rel of nextCopyAssets) {
		if (prevStamps[rel] !== nextCopyAssetStamps[rel]) return false;
	}
	return prev.files.every(
		(each, i) =>
			each.path === nextFiles[i]!.path &&
			each.kind === nextFiles[i]!.kind &&
			each.base.hash === nextFiles[i]!.base.hash &&
			each.proposed.hash === nextFiles[i]!.proposed.hash,
	);
}

async function readOptionalOwnerVersion(files: NodeFiles, ownerPath: string): Promise<{ owner?: Version; ownerError?: string }> {
	try {
		return { owner: await readVersion(files, ownerPath) };
	} catch (error) {
		if (error instanceof NodeRequestError && error.code === "not_found") return {};
		return { ownerError: errorText(error) };
	}
}

async function statCopyAssets(files: NodeFiles, copyRoot: string, assetPaths: readonly string[]): Promise<Record<string, string>> {
	const stamps: Record<string, string> = {};
	if (assetPaths.length === 0) return stamps;
	const byDir = new Map<string, string[]>();
	for (const rel of assetPaths) {
		const dir = dirName(joinPath(copyRoot, rel));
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
					if (entry) stamps[rel] = `${entry.mtimeMs}:${entry.size}`;
				}
			} catch {
				// Ignore readDir errors on older nodes/mocks; `updatedAt` + `pictures` still drive invalidation.
			}
		}),
	);
	return stamps;
}

/** Reads open folder proposals and every changed file's base/copy/owner version from the node. */
export async function readFolderProposals(files: NodeFiles, folderRoot: string, last?: FolderSnapshot): Promise<FolderSnapshot> {
	const list = await files.request("review.list", { path: folderRoot });
	if ("documents" in list) throw new Error("The node did not return the folder’s proposals.");
	const copies: FolderCopy[] = [];
	for (const rawInfo of list.proposals) {
		const info = rawInfo as FolderFileProposalInfo;
		if (info.state === "settled") continue;
		const proposalFiles = info.files ?? [];
		if (proposalFiles.length === 0) continue;
		const prevCopy = last?.copies.find((c) => c.info.id === info.id);
		const fileCopies: FolderFileCopy[] = [];
		let copyAssets: string[] = [];
		let agentChangedAssets: string[] = [];
		let copyAssetStamps: Record<string, string> = {};
		let ownerAssetStamps: Record<string, string> = {};
		const rejectedCopyWeb: Record<string, string> = {};
		try {
			const listedCopy = await files.request("fs.list", { root: info.copyPath }).catch(() => undefined);
			const copyRealRoot =
				typeof (listedCopy as { realRoot?: unknown } | undefined)?.realRoot === "string"
					? normalizePosixPath((listedCopy as { realRoot: string }).realRoot)
					: normalizePosixPath(info.copyPath);
			const copyPrefix = copyRealRoot === "/" ? "/" : `${copyRealRoot}/`;
			const copyListedPaths = new Set<string>();
			if (listedCopy && Array.isArray(listedCopy.paths)) {
				for (const raw of listedCopy.paths) {
					const rel = safeCleanPath(raw);
					if (rel) copyListedPaths.add(rel);
				}
			}
			const copyTruncated = Boolean(listedCopy?.truncated);
			for (const fileInfo of proposalFiles) {
				const [base, proposed, ownerInfo] = await Promise.all([
					fileInfo.basePath ? readVersion(files, fileInfo.basePath) : Promise.resolve(ABSENT_VERSION),
					fileInfo.copyPath ? readVersion(files, fileInfo.copyPath) : Promise.resolve(ABSENT_VERSION),
					readOptionalOwnerVersion(files, fileInfo.ownerPath),
				]);
				if (fileInfo.copyPath) {
					const effectiveReal = normalizePosixPath(proposed.realPath ?? fileInfo.copyPath);
					if (!effectiveReal.startsWith(copyPrefix)) {
						rejectedCopyWeb[fileInfo.path] = "leads outside this folder and cannot be loaded.";
					} else {
						const realRel = effectiveReal.slice(copyPrefix.length);
						if (!realRel || realRel.split("/").some((part) => part.startsWith(".") || part === "node_modules")) {
							rejectedCopyWeb[fileInfo.path] = "is not allowed in a page preview.";
						} else if (listedCopy && !copyTruncated && !copyListedPaths.has(realRel)) {
							rejectedCopyWeb[fileInfo.path] = "is not in this folder's allowed file list and cannot be loaded.";
						}
					}
				}
				const prevFile = prevCopy?.files.find((f) => f.path === fileInfo.path && f.kind === fileInfo.kind);
				const made = makeFolderFileCopy(info, fileInfo, base, proposed, prevFile);
				if (made) {
					fileCopies.push({
						...made,
						...(ownerInfo.owner ? { owner: ownerInfo.owner } : {}),
						...(ownerInfo.ownerError ? { ownerError: ownerInfo.ownerError } : {}),
					});
				}
			}
			const folderPrefix = folderPrefixOf(info);
			const assetSet = new Set<string>();
			const agentAssetSet = new Set<string>();
			if (listedCopy && Array.isArray(listedCopy.paths)) {
				for (const raw of listedCopy.paths) {
					const rel = safeCleanPath(raw);
					if (rel && !rel.split("/").includes(".git") && BINARY_ASSET_EXT.test(rel)) assetSet.add(rel);
				}
			}
			for (const pic of info.pictures ?? []) {
				const rel = repoRelToFolderRel(pic.path, folderPrefix);
				if (rel && BINARY_ASSET_EXT.test(rel)) {
					assetSet.add(rel);
					agentAssetSet.add(rel);
				}
			}
			for (const other of info.otherFiles ?? []) {
				const rel = repoRelToFolderRel(other, folderPrefix);
				if (rel && BINARY_ASSET_EXT.test(rel)) {
					assetSet.add(rel);
					agentAssetSet.add(rel);
				}
			}
			copyAssets = [...assetSet].sort();
			agentChangedAssets = [...agentAssetSet].sort();
			[copyAssetStamps, ownerAssetStamps] = await Promise.all([
				statCopyAssets(files, normalizePosixPath(info.copyPath), copyAssets),
				statCopyAssets(files, normalizePosixPath(folderRoot), copyAssets),
			]);
		} catch (error) {
			info.issue ??= errorText(error);
		}
		if (fileCopies.length > 0) {
			const revision = sameFolderCopy(prevCopy, info, fileCopies, copyAssets, copyAssetStamps) ? prevCopy!.revision : ++folderRevision;
			copies.push({
				info,
				revision,
				files: fileCopies,
				...(copyAssets.length > 0 ? { copyAssets, copyAssetStamps, ownerAssetStamps } : {}),
				...(agentChangedAssets.length > 0 ? { agentChangedAssets } : {}),
				...(Object.keys(rejectedCopyWeb).length > 0 ? { rejectedCopyWeb } : {}),
			});
		}
	}
	return { list, copies };
}

function lineBounds(content: string, offset: number): { from: number; to: number } {
	const clamped = Math.max(0, Math.min(content.length, offset));
	const prevNl = clamped > 0 ? content.lastIndexOf("\n", clamped - 1) : -1;
	const from = prevNl < 0 ? 0 : prevNl + 1;
	const nextNl = content.indexOf("\n", clamped);
	const to = nextNl < 0 ? content.length : nextNl;
	return { from, to };
}

function widenedRange(content: string, from: number, to: number): { from: number; to: number } {
	if (content.length === 0) return { from: 0, to: 0 };
	let a = Math.max(0, Math.min(content.length, from));
	let b = Math.max(a, Math.min(content.length, to));
	if (a === b) {
		const bounds = lineBounds(content, a);
		if (bounds.to > bounds.from) {
			a = Math.max(bounds.from, a - 1);
			b = Math.min(bounds.to, b + 1);
			if (a === b) {
				if (b < bounds.to) b++;
				else a--;
			}
		} else {
			a = Math.max(0, a - 1);
			b = Math.min(content.length, b + 1);
		}
	}
	return { from: a, to: b };
}

function widenedFileAnchor(file: SourceFile, from: number, to: number): DocAnchor | undefined {
	if (!file.text) return undefined;
	const { from: a, to: b } = widenedRange(file.text.toString(), from, to);
	return fileAnchor(file, a, b);
}

function widenedWebAnchor(doc: Y.Doc, from: number, to: number): DocAnchor {
	const { from: a, to: b } = widenedRange(webSource(doc).toString(), from, to);
	return sourceAnchor(doc, a, b);
}

/** Converts a multi-file `FolderCopy` into a `Proposal` anchored in the folder's live `Y.Doc`. */
export function describeFolderCopy(copy: FolderCopy, session: FolderSession, nodeId: string): Proposal {
	const { info, revision } = copy;
	const isWeb = session.modeType === "web";
	const docFiles = sourceFiles(session.doc);
	const byPath = new Map(docFiles.map((file) => [file.path, file]));
	const mainFile = docFiles.find((file) => file.id === "main" && file.text) ?? docFiles.find((file) => file.text);
	const mainStartAnchor = isWeb
		? sourceAnchor(session.doc, 0, Math.min(1, webSource(session.doc).length))
		: mainFile?.text
			? fileAnchor(mainFile, 0, Math.min(1, mainFile.text.length))
			: undefined;
	const edits: ProposalEdit[] = [];

	const liveOf = (relPath: string): { yText: Y.Text | undefined; sourceFile: SourceFile | undefined; isWebMain: boolean } => {
		if (isWeb && relPath === session.openedRelPath) {
			return { yText: webSource(session.doc), sourceFile: undefined, isWebMain: true };
		}
		const sourceFile = byPath.get(relPath);
		return { yText: sourceFile?.text, sourceFile, isWebMain: false };
	};

	for (const fc of copy.files) {
		if (fc.kind === "added") {
			const existing = liveOf(fc.path).yText?.toString() ?? fc.owner?.text;
			const why =
				info.issue ?? (existing !== undefined && existing !== fc.proposed.text ? "A file with this name already exists." : undefined);
			edits.push({
				id: fc.changes[0]!.id,
				revision,
				...(mainStartAnchor ? { anchor: mainStartAnchor } : {}),
				label: `New file: ${fc.path}`,
				state: why ? "outdated" : "open",
				kind: "inserted",
				after: { text: fc.proposed.text },
				...(why ? { why, ...(existing !== undefined ? { current: { text: existing } } : {}) } : {}),
			});
			continue;
		}
		if (fc.kind === "deleted") {
			const { yText, sourceFile, isWebMain } = liveOf(fc.path);
			const live = yText?.toString() ?? fc.owner?.text;
			const anchor = isWebMain
				? sourceAnchor(session.doc, 0, Math.min(1, yText?.length ?? 0))
				: sourceFile?.text
					? fileAnchor(sourceFile, 0, Math.min(1, sourceFile.text.length))
					: mainStartAnchor;
			const why = info.issue ?? (live !== undefined && live !== fc.base.text ? "The file has changed since the proposal." : undefined);
			edits.push({
				id: fc.changes[0]!.id,
				revision,
				...(anchor ? { anchor } : {}),
				label: `Delete ${fc.path}`,
				state: why ? "outdated" : "open",
				kind: "deleted",
				before: { text: fc.base.text },
				...(why ? { why, ...(live !== undefined ? { current: { text: live } } : {}) } : {}),
			});
			continue;
		}
		const { yText, sourceFile, isWebMain } = liveOf(fc.path);
		const liveText = yText?.toString() ?? fc.owner?.text;
		const live = liveText ?? fc.base.text;
		const owner = reviewHunks(fc.base.text, live);
		for (const change of fc.changes) {
			const { from, to, stale } = locate(fc.base.text, owner, change);
			const old = fc.base.text.slice(change.from, change.to);
			const line = lineOf(live, Math.min(live.length, from));
			const anchor = isWebMain
				? widenedWebAnchor(session.doc, from, to)
				: sourceFile
					? widenedFileAnchor(sourceFile, from, to)
					: mainStartAnchor;
			const state = owner.length ? editState(live, fc.base.text, applyChanges(fc.base.text, [change])) : "missing";
			const why =
				info.issue ??
				(!yText && fc.ownerError
					? fc.ownerError
					: liveText === undefined
						? "This file is no longer in the folder."
						: state === "unclear" || (stale && state !== "applied")
							? "The words here have changed since the proposal."
							: undefined);
			edits.push({
				id: change.id,
				revision,
				...(anchor ? { anchor } : {}),
				label: `${fc.path}, line ${line}`,
				state: why ? "outdated" : "open",
				kind: !old ? "inserted" : !change.insert ? "deleted" : "replaced",
				...(old ? { before: { text: old } } : {}),
				...(change.insert ? { after: { text: change.insert } } : {}),
				...(why ? { why, current: { text: live.slice(from, to) } } : {}),
			});
		}
	}

	return {
		id: info.id,
		document: { kind: "file", root: info.tree, nodeId },
		author: {
			kind: "agent",
			agent: { name: info.name || info.agentId, agentId: info.agentId, sessionId: info.sessionId ?? info.agentId, nodeId },
		},
		turnId: info.turnId ?? info.id,
		createdAt: info.createdAt,
		updatedAt: info.updatedAt,
		state: "open",
		edits,
	};
}

const LATEX_GRAPHIC_EXTS = ["", ".pdf", ".png", ".jpg", ".jpeg"] as const;

function extractFolderFigureRefs(folderPrefix: string, textRelPath: string, text: string, candidates: ReadonlySet<string>): Set<string> {
	const found = new Set<string>();
	const textDir = textRelPath.includes("/") ? textRelPath.slice(0, textRelPath.lastIndexOf("/")) : "";

	const resolveRel = (baseDir: string, raw: string): string | undefined => {
		const cleaned = raw.trim().split("#", 1)[0]!.split("?", 1)[0]!.trim();
		if (!cleaned || cleaned.startsWith("/") || cleaned.includes("\\") || /^[a-z][a-z0-9+.-]*:/i.test(cleaned)) {
			return undefined;
		}
		const combined = baseDir ? `${baseDir}/${cleaned}` : cleaned;
		const stack: string[] = [];
		for (const part of combined.split("/")) {
			if (part === "" || part === ".") continue;
			if (part === "..") {
				if (stack.length === 0) return undefined;
				stack.pop();
			} else {
				if (part.toLowerCase() === ".git") return undefined;
				stack.push(part);
			}
		}
		if (stack.length === 0) return undefined;
		const rel = stack.join("/");
		return folderPrefix ? `${folderPrefix}${rel}` : rel;
	};

	const tryAdd = (raw: string, exts: readonly string[] = [""]) => {
		const bases = textDir ? [textDir, ""] : [""];
		for (const base of bases) {
			for (const ext of exts) {
				const repoRel = resolveRel(base, `${raw}${ext}`);
				if (repoRel && candidates.has(repoRel)) {
					found.add(repoRel);
					return;
				}
			}
		}
	};

	if (/\.(?:tex|ltx|sty|cls)$/i.test(textRelPath)) {
		const stripped = text.replace(/(?<!\\)%.*$/gm, "");
		for (const match of stripped.matchAll(/\\includegraphics(?:\s*\[[^\]]*\])?\s*\{([^{}\r\n]+)\}/g)) {
			if (match[1]) tryAdd(match[1], LATEX_GRAPHIC_EXTS);
		}
	} else if (/\.typ$/i.test(textRelPath)) {
		for (const match of text.matchAll(/\bimage\s*\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/g)) {
			const raw = match[1] ?? match[2];
			if (raw) tryAdd(raw);
		}
	} else if (/\.(?:html?|css)$/i.test(textRelPath)) {
		for (const match of text.matchAll(/\b(?:src|poster|href)\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/gi)) {
			const raw = match[1] ?? match[2];
			if (raw) tryAdd(raw);
		}
		for (const match of text.matchAll(/url\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^)\s'"\r\n]+))\s*\)/gi)) {
			const raw = match[1] ?? match[2] ?? match[3];
			if (raw) tryAdd(raw);
		}
	} else if (/\.(?:md|markdown|mdown)$/i.test(textRelPath)) {
		for (const raw of localImageLinks(text)) tryAdd(raw);
	}
	return found;
}

/** Shows only the pictures that accepting this specific edit in a folder proposal will actually install. */
export function detailsOfFolder(copy: FolderCopy, editId: string): FileProposal {
	const { info } = copy;
	if (!info.pictures?.length) return info;
	const candidates = new Set(info.pictures.map((p) => p.path));
	const folderRel = folderPrefixOf(info);
	for (const fc of copy.files) {
		const change = fc.changes.find((c) => c.id === editId);
		if (!change) continue;
		if (fc.kind === "deleted") return { ...info, pictures: [] };
		const nextText = fc.kind === "added" ? fc.proposed.text : applyChanges(fc.base.text, [change]);
		const refs = extractFolderFigureRefs(folderRel, fc.path, nextText, candidates);
		return { ...info, pictures: info.pictures.filter((p) => refs.has(p.path)) };
	}
	return { ...info, pictures: [] };
}

/** Unique pictures that accepting the given open edits across folder proposals will install. */
export function picturesForFolderEdits(
	snapshot: FolderSnapshot | undefined,
	edits: readonly ProposalEdit[],
): NonNullable<FileProposal["pictures"]> {
	if (!snapshot) return [];
	const openIds = new Set(edits.filter((e) => e.state === "open").map((e) => e.id));
	if (openIds.size === 0) return [];
	const byPath = new Map<string, NonNullable<FileProposal["pictures"]>[number]>();
	for (const copy of snapshot.copies) {
		const { info } = copy;
		if (!info.pictures?.length) continue;
		const candidates = new Set(info.pictures.map((p) => p.path));
		const folderPrefix = folderPrefixOf(info);
		for (const fc of copy.files) {
			if (fc.kind === "deleted") continue;
			const selected = fc.changes.filter((c) => openIds.has(c.id));
			if (selected.length === 0) continue;
			const nextText = fc.kind === "added" ? fc.proposed.text : applyChanges(fc.base.text, selected);
			const refs = extractFolderFigureRefs(folderPrefix, fc.path, nextText, candidates);
			for (const pic of info.pictures) {
				if (refs.has(pic.path) && !byPath.has(pic.path)) byPath.set(pic.path, pic);
			}
		}
	}
	return [...byPath.values()];
}

/** Finds which `(copy, fileCopy, change)` owns a `ProposalEdit.id`. */
export function findFolderEdit(
	snapshot: FolderSnapshot | undefined,
	proposalId: string,
	editId: string,
): { copy: FolderCopy; fileCopy: FolderFileCopy; change: TextChange & { id: string } } | undefined {
	const copy = snapshot?.copies.find((c) => c.info.id === proposalId);
	if (!copy) return undefined;
	for (const fileCopy of copy.files) {
		const change = fileCopy.changes.find((c) => c.id === editId);
		if (change) return { copy, fileCopy, change };
	}
	return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Decisions & Undo across folder files

function tryFileTextOf(session: FolderSession, relPath: string): { key: string; yText: Y.Text } | undefined {
	const entry = session.entryByPath(relPath);
	if (!entry) return undefined;
	if (session.modeType === "web" && entry.id === "main") {
		return { key: entry.key, yText: webSource(session.doc) };
	}
	const sourceFile = sourceFiles(session.doc).find((file) => file.id === entry.id);
	if (!sourceFile?.text) return undefined;
	return { key: entry.key, yText: sourceFile.text };
}

function encodePreservingFormat(rawTemplate: string, nextLfText: string): string {
	const { hasLeadingBom, bodyText } = splitLeadingBom(rawTemplate);
	return synthesizeDiskText(spliceRaw(bodyText, nextLfText), hasLeadingBom);
}

function readCleanTab(target: FolderReviewTarget, fileKey: string, yText: Y.Text) {
	const { store, files } = target;
	const now = store.tab(fileKey);
	if (store.files !== files || !files.folderReview) throw new Error("Reconnect to the node to decide.");
	if (
		now?.kind !== "file" ||
		now.body.kind !== "text" ||
		!now.document ||
		now.disk ||
		now.document.unreadable ||
		now.loadInFlight ||
		isDirty(now) ||
		now.saving ||
		toLf(now.body.text) !== yText.toString() ||
		!now.body.stat.hash
	) {
		throw new Error((now?.kind === "file" && now.saveError) || changedMessage);
	}
	if (store.documentComposing(fileKey)) throw new Error(composingMessage);
	return {
		text: toLf(now.body.text),
		hash: now.body.stat.hash,
		branch: now.document.branch,
		revision: now.localRevision,
		incarnation: now.tabIncarnation,
		generation: now.document.generation,
	};
}

async function saveFolderTab(target: FolderReviewTarget, fileKey: string, yText: Y.Text) {
	const { store, files } = target;
	if (store.documentComposing(fileKey)) await new Promise((resolve) => setTimeout(resolve, 120));
	if (store.documentComposing(fileKey)) throw new Error(composingMessage);
	for (;;) {
		const before = store.tab(fileKey);
		if (before?.kind !== "file" || store.files !== files) throw new Error(changedMessage);
		if (store.documentComposing(fileKey)) throw new Error(composingMessage);
		await store.save(fileKey);
		const after = store.tab(fileKey);
		if (
			after?.kind !== "file" ||
			after.localRevision === before.localRevision ||
			!isDirty(after) ||
			after.saveError ||
			after.disk ||
			after.document?.generation !== before.document?.generation
		) {
			return readCleanTab(target, fileKey, yText);
		}
	}
}

async function replaceFolderFile(
	target: FolderReviewTarget,
	fileKey: string,
	yText: Y.Text,
	before: ReturnType<typeof readCleanTab>,
	next: string,
	beforeSave?: () => void | Promise<void>,
): Promise<string> {
	const { session } = target;
	const now = readCleanTab(target, fileKey, yText);
	if (now.hash !== before.hash || now.revision !== before.revision) throw new Error(changedMessage);
	if (now.text === next) return now.hash;
	session.undo.stopCapturing();
	session.doc.transact(() => {
		for (const { from, to, insert } of hunks(now.text, next).reverse()) {
			if (to > from) yText.delete(from, to - from);
			if (insert) yText.insert(from, insert);
		}
	}, session.localOrigin);
	session.undo.stopCapturing();
	if (beforeSave) await beforeSave();
	const saved = await saveFolderTab(target, fileKey, yText);
	if (saved.branch !== now.branch || !holds(saved.text, now.text, next)) throw new Error(changedMessage);
	return saved.hash;
}

async function verifyFolderFile(target: FolderReviewTarget, copy: FolderCopy, fc: FolderFileCopy, accepting: boolean): Promise<void> {
	const { files, session } = target;
	const list = await files.request("review.list", { path: session.root });
	if ("documents" in list) throw new Error(revisedMessage);
	const live = list.proposals.find((item) => item.id === copy.info.id) as FolderFileProposalInfo | undefined;
	if (!live) throw new Error(revisedMessage);
	if (accepting && (list.issue || live.issue)) throw new Error(live.issue ?? list.issue);
	const liveFile = live.files?.find((f) => f.path === fc.path && f.kind === fc.kind);
	if (!liveFile) throw new Error(revisedMessage);
	const [base, proposed] = await Promise.all([
		liveFile.basePath ? readVersion(files, liveFile.basePath) : Promise.resolve(ABSENT_VERSION),
		liveFile.copyPath ? readVersion(files, liveFile.copyPath) : Promise.resolve(ABSENT_VERSION),
	]);
	if (base.hash !== fc.base.hash || proposed.hash !== fc.proposed.hash) throw new Error(revisedMessage);
}

/** Sends `review.set` with the folder-review `file` field cleanly typed. */
function sendFolderReviewChange(
	files: NodeFiles,
	root: string,
	change:
		| { kind: "accept"; proposalId: string; file: string; baseHash: string; copyHash: string; savedHash: string; data: string }
		| { kind: "reject"; proposalId: string; file: string; baseHash: string; copyHash: string; data: string },
) {
	return files.request("review.set", { path: root, change: change as Requests["review.set"]["change"] });
}

/** Applies Accept or Reject across one or more files in a folder proposal, routing each edit to its file. */
export async function decideFolderFiles(
	target: FolderReviewTarget,
	snapshot: FolderSnapshot,
	action: "accept" | "reject",
	items: readonly ProposalRef[],
	record: (entry: FolderDecision) => void | Promise<void>,
	history: readonly FolderDecision[] = [],
): Promise<{ result: ProposalDecision; pictures: string[] }> {
	const result: ProposalDecision = { decided: [], left: [] };
	const pictures: string[] = [];
	const pending = new Map(items.map((r) => [r.id, r.revision]));
	const accepting = action === "accept";
	const encoder = new TextEncoder();

	// Before accepting any file in a multi-file batch, flush pending folder disk refreshes and settle
	// branch metadata so a quick click right after switching branches never sees stale buffers or races
	// with delayed checkout timers.
	if (accepting) {
		await target.session.refresh();
		await target.store.syncBranches(target.session.trackedKeys());
		const liveList = await target.files.request("review.list", { path: target.session.root });
		if ("documents" in liveList) throw new Error(revisedMessage);
		if (liveList.issue) throw new Error(liveList.issue);
		for (const copy of snapshot.copies) {
			const touchesCopy = copy.files.some((fc) => fc.changes.some((c) => pending.get(c.id) === copy.revision));
			if (!touchesCopy) continue;
			const live = liveList.proposals.find((item) => item.id === copy.info.id);
			if (!live) throw new Error(revisedMessage);
			if (live.issue) throw new Error(live.issue);
		}
	}

	for (const copy of snapshot.copies) {
		for (const fc of copy.files) {
			const ids = new Set(fc.changes.filter((c) => pending.get(c.id) === copy.revision).map((c) => c.id));
			if (!ids.size) continue;
			const { files, session } = target;
			const agentName = copy.info.name || copy.info.agentId;

			if (fc.kind === "added") {
				const editId = fc.changes[0]!.id;
				pending.delete(editId);
				if (accepting && copy.info.issue) {
					result.left.push({ id: editId, why: copy.info.issue });
					continue;
				}
				await verifyFolderFile(target, copy, fc, accepting);
				if (accepting) {
					// Send `baseHash: ABSENT_HASH, savedHash: ABSENT_HASH` so the node creates any missing parent dirs
					// strictly inside the folder root, writes `ownerFile`, and records `baseFile` atomically.
					const answer = await sendFolderReviewChange(files, session.root, {
						kind: "accept",
						proposalId: copy.info.id,
						file: fc.path,
						baseHash: ABSENT_HASH,
						copyHash: fc.proposed.hash,
						savedHash: ABSENT_HASH,
						data: toBase64Url(encoder.encode(fc.proposed.raw)),
					});
					for (const p of answer.pictureIssues ?? []) pictures.push(`${p.path} · ${p.issue}`);
					await session.refresh();
					await record({
						id: crypto.randomUUID(),
						at: Date.now(),
						file: fc.path,
						label: `Accepted new file ${fc.path} from ${agentName}`,
					});
				} else {
					await sendFolderReviewChange(files, session.root, {
						kind: "reject",
						proposalId: copy.info.id,
						file: fc.path,
						baseHash: ABSENT_HASH,
						copyHash: fc.proposed.hash,
						data: "",
					});
					await record({
						id: crypto.randomUUID(),
						at: Date.now(),
						file: fc.path,
						label: `Rejected new file ${fc.path} from ${agentName}`,
						rejected: [{ before: "", after: fc.proposed.text }],
					});
				}
				result.decided.push(editId);
				continue;
			}

			if (fc.kind === "deleted") {
				const editId = fc.changes[0]!.id;
				pending.delete(editId);
				if (accepting && copy.info.issue) {
					result.left.push({ id: editId, why: copy.info.issue });
					continue;
				}
				await verifyFolderFile(target, copy, fc, accepting);
				if (accepting) {
					let ownerHash = ABSENT_HASH;
					let ownerText: string | undefined;
					const openDeleted = tryFileTextOf(session, fc.path);
					if (openDeleted) {
						const owner = await saveFolderTab(target, openDeleted.key, openDeleted.yText);
						ownerHash = owner.hash;
						ownerText = owner.text;
					} else {
						try {
							const disk = await readVersion(files, fc.file.ownerPath);
							ownerHash = disk.hash;
							ownerText = disk.text;
						} catch (error) {
							if (!(error instanceof NodeRequestError && error.code === "not_found")) throw error;
							ownerHash = ABSENT_HASH;
							ownerText = undefined;
						}
					}
					if (ownerText !== undefined && ownerText !== fc.base.text) {
						result.left.push({ id: editId, why: "The file has changed since the proposal." });
						continue;
					}
					if (ownerText !== undefined) target.snapshotDraft?.(fc.file.ownerPath, ownerText, "Before agent edit");
					const answer = await sendFolderReviewChange(files, session.root, {
						kind: "accept",
						proposalId: copy.info.id,
						file: fc.path,
						baseHash: fc.base.hash,
						copyHash: ABSENT_HASH,
						savedHash: ownerHash,
						data: "",
					});
					for (const p of answer.pictureIssues ?? []) pictures.push(`${p.path} · ${p.issue}`);
					await session.refresh();
					await record({
						id: crypto.randomUUID(),
						at: Date.now(),
						file: fc.path,
						label: `Accepted deletion of ${fc.path} from ${agentName}`,
					});
				} else {
					await sendFolderReviewChange(files, session.root, {
						kind: "reject",
						proposalId: copy.info.id,
						file: fc.path,
						baseHash: fc.base.hash,
						copyHash: ABSENT_HASH,
						data: toBase64Url(encoder.encode(fc.base.raw)),
					});
					await record({
						id: crypto.randomUUID(),
						at: Date.now(),
						file: fc.path,
						label: `Rejected deletion of ${fc.path} from ${agentName}`,
						rejected: [{ before: fc.base.text, after: "" }],
					});
				}
				result.decided.push(editId);
				continue;
			}

			// Modified file (either open in `session.doc` or a non-editor UTF-8 file on disk such as `Makefile`/`README.md`)
			const openFile = tryFileTextOf(session, fc.path);
			if (!openFile) {
				let diskOwner: Version | undefined;
				if (accepting) {
					try {
						diskOwner = await readVersion(files, fc.file.ownerPath);
					} catch (error) {
						const nonFatal =
							(error instanceof NodeRequestError &&
								(error.code === "not_found" || error.code === "too_large" || error.code === "invalid")) ||
							(error instanceof Error && /not UTF-8|not text/i.test(error.message));
						if (!nonFatal) throw error;
						for (const id of ids) {
							pending.delete(id);
							result.left.push({ id, why: errorText(error) });
						}
						continue;
					}
				}
				await verifyFolderFile(target, copy, fc, accepting);
				const { selected, text, data } = plan(fc.copy, diskOwner?.text ?? "", ids, action);
				const selectedIds = new Set(selected.map((c) => c.id));
				for (const id of ids) {
					pending.delete(id);
					if (!selectedIds.has(id)) {
						result.left.push({ id, why: copy.info.issue ?? "The words here have changed since the proposal." });
					}
				}
				if (!selected.length) continue;

				if (!diskOwner) {
					let disk = "";
					try {
						disk = (await readVersion(files, fc.file.ownerPath)).text;
					} catch (error) {
						if (!(error instanceof NodeRequestError && error.code === "not_found")) throw error;
					}
					const landed = selected.find((c) => present(fc.copy, disk, c));
					if (landed) throw new AlreadyInFile(landed.id);
				}

				const first = selected[0]!;
				const line = lineOf(fc.base.text, first.from);
				const count = selected.length;
				const label = `${accepting ? "Accepted" : "Rejected"} ${count} ${count === 1 ? "edit" : "edits"} from ${agentName} · ${fc.path}, line ${line}${count > 1 ? ` and ${count - 1} more` : ""}`;
				const activeBranch = session.activeTab.get()?.document?.branch ?? undefined;
				const prior =
					diskOwner?.text === text
						? history.find(
								(entry) => entry.file === fc.path && entry.pending?.length === count && entry.pending.every((id) => selectedIds.has(id)),
							)
						: undefined;
				const entry: FolderDecision = {
					id: prior?.id ?? crypto.randomUUID(),
					at: Date.now(),
					file: fc.path,
					label,
					...(prior?.inverse && { inverse: prior.inverse }),
					...(diskOwner &&
						diskOwner.text !== text && {
							inverse: { after: text, changes: hunks(text, diskOwner.text), branch: activeBranch },
						}),
					...(!diskOwner && { rejected: selected.map((c) => ({ before: fc.base.text.slice(c.from, c.to), after: c.insert })) }),
				};

				const encodedData = toBase64Url(encoder.encode(data));
				let answer: FileReview;
				if (diskOwner) {
					const nextRaw = encodePreservingFormat(diskOwner.raw, text);
					let savedHash = diskOwner.hash;
					if (nextRaw !== diskOwner.raw) {
						target.snapshotDraft?.(fc.file.ownerPath, diskOwner.text, "Before agent edit");
						await record({
							...entry,
							label: label.replace(/^Accepted /, "Applied locally · "),
							pending: [...selectedIds],
						});
						const written = await files.request("fs.write", {
							path: fc.file.ownerPath,
							encoding: "utf8",
							data: nextRaw,
							expected: { hash: diskOwner.hash },
						});
						savedHash = written.stat.hash ?? sha256TextHex(nextRaw);
					}
					answer = await sendFolderReviewChange(files, session.root, {
						kind: "accept",
						proposalId: copy.info.id,
						file: fc.path,
						baseHash: fc.base.hash,
						copyHash: fc.proposed.hash,
						savedHash,
						data: encodedData,
					});
				} else {
					answer = await sendFolderReviewChange(files, session.root, {
						kind: "reject",
						proposalId: copy.info.id,
						file: fc.path,
						baseHash: fc.base.hash,
						copyHash: fc.proposed.hash,
						data: encodedData,
					});
				}
				for (const p of answer.pictureIssues ?? []) pictures.push(`${p.path} · ${p.issue}`);
				await record(entry);
				result.decided.push(...selectedIds);
				continue;
			}

			const { key: fileKey, yText } = openFile;
			const owner = accepting ? await saveFolderTab(target, fileKey, yText) : undefined;
			await verifyFolderFile(target, copy, fc, accepting);
			const { selected, text, data } = plan(fc.copy, owner?.text ?? "", ids, action);
			const selectedIds = new Set(selected.map((c) => c.id));
			for (const id of ids) {
				pending.delete(id);
				if (!selectedIds.has(id)) {
					result.left.push({ id, why: copy.info.issue ?? "The words here have changed since the proposal." });
				}
			}
			if (!selected.length) continue;

			if (!owner) {
				const disk = (await readVersion(files, fc.file.ownerPath)).text;
				const buffer = yText.toString();
				const landed = selected.find((c) => present(fc.copy, disk, c) || (disk !== buffer && present(fc.copy, buffer, c)));
				if (landed) throw new AlreadyInFile(landed.id);
			}

			const first = selected[0]!;
			const line = lineOf(fc.base.text, first.from);
			const count = selected.length;
			const label = `${accepting ? "Accepted" : "Rejected"} ${count} ${count === 1 ? "edit" : "edits"} from ${agentName} · ${fc.path}, line ${line}${count > 1 ? ` and ${count - 1} more` : ""}`;
			const prior =
				owner?.text === text
					? history.find(
							(entry) => entry.file === fc.path && entry.pending?.length === count && entry.pending.every((id) => selectedIds.has(id)),
						)
					: undefined;
			const entry: FolderDecision = {
				id: prior?.id ?? crypto.randomUUID(),
				at: Date.now(),
				file: fc.path,
				label,
				...(prior?.inverse && { inverse: prior.inverse }),
				...(owner &&
					owner.text !== text && {
						inverse: { after: text, changes: hunks(text, owner.text), branch: owner.branch ?? undefined },
					}),
				...(!owner && { rejected: selected.map((c) => ({ before: fc.base.text.slice(c.from, c.to), after: c.insert })) }),
			};

			const encodedData = toBase64Url(encoder.encode(data));
			if (owner && owner.text !== text) target.snapshotDraft?.(fc.file.ownerPath, owner.text, "Before agent edit");
			const answer = owner
				? await sendFolderReviewChange(files, session.root, {
						kind: "accept",
						proposalId: copy.info.id,
						file: fc.path,
						baseHash: fc.base.hash,
						copyHash: fc.proposed.hash,
						savedHash: await replaceFolderFile(target, fileKey, yText, owner, text, () =>
							record({
								...entry,
								label: label.replace(/^Accepted /, "Applied locally · "),
								pending: [...selectedIds],
							}),
						),
						data: encodedData,
					})
				: await sendFolderReviewChange(files, session.root, {
						kind: "reject",
						proposalId: copy.info.id,
						file: fc.path,
						baseHash: fc.base.hash,
						copyHash: fc.proposed.hash,
						data: encodedData,
					});
			for (const p of answer.pictureIssues ?? []) pictures.push(`${p.path} · ${p.issue}`);
			await record(entry);
			result.decided.push(...selectedIds);
		}
	}

	for (const id of pending.keys()) result.left.push({ id, why: revisedMessage });
	return { result, pictures };
}

/** Undoes an accepted folder decision on its target file through `EditorStore` + `Y.Text`, or direct CAS write for non-editor files. */
export async function undoFolderDecision(target: FolderReviewTarget, decision: FolderDecision): Promise<void> {
	const inverse = decision.inverse;
	if (!inverse || !decision.file) throw new Error("This decision cannot be undone.");
	const openFile = tryFileTextOf(target.session, decision.file);
	if (!openFile) {
		const { files, store, session } = target;
		if (store.files !== files || !files.folderReview) throw new Error("Reconnect to the node to undo.");
		const activeBranch = session.activeTab.get()?.document?.branch ?? undefined;
		if (inverse.branch !== undefined && activeBranch !== undefined && inverse.branch !== activeBranch) {
			throw new Error("Return to the branch where you accepted this proposal.");
		}
		const fullPath = normalizePosixPath(joinPath(session.root, decision.file));
		if (!within(fullPath, session.root) || fullPath === session.root) {
			throw new Error("This decision cannot be undone.");
		}
		const disk = await readVersion(files, fullPath);
		const restored = applyChanges(inverse.after, inverse.changes);
		const state = editState(disk.text, inverse.after, restored);
		if (state === "applied") return;
		if (state === "unclear") throw new Error("These words changed since you accepted. Your text was kept.");
		const parts = merge(inverse.after, disk.text, restored);
		const next = pick(parts, "mine");
		if (conflictsIn(parts) || !holds(next, inverse.after, restored)) {
			throw new Error("These words changed since you accepted. Your text was kept.");
		}
		const nextRaw = encodePreservingFormat(disk.raw, next);
		if (nextRaw === disk.raw) return;
		await files.request("fs.write", {
			path: fullPath,
			encoding: "utf8",
			data: nextRaw,
			expected: { hash: disk.hash },
		});
		return;
	}
	const { key: fileKey, yText } = openFile;
	const owner = await saveFolderTab(target, fileKey, yText);
	if (inverse.branch !== (owner.branch ?? undefined)) {
		throw new Error("Return to the branch where you accepted this proposal.");
	}
	const restored = applyChanges(inverse.after, inverse.changes);
	const state = editState(owner.text, inverse.after, restored);
	if (state === "applied") return;
	if (state === "unclear") throw new Error("These words changed since you accepted. Your text was kept.");
	const parts = merge(inverse.after, owner.text, restored);
	const next = pick(parts, "mine");
	if (conflictsIn(parts) || !holds(next, inverse.after, restored)) {
		throw new Error("These words changed since you accepted. Your text was kept.");
	}
	await replaceFolderFile(target, fileKey, yText, owner, next);
}

// ---------------------------------------------------------------------------------------------------------------
// Read-only Proposed FolderSession (compiles LaTeX / Typst directly from the agent's copy folder)

const never = (what: string) => (): never => {
	throw new Error(`Proposed preview has no ${what}`);
};

/**
 * Builds a read-only `FolderSession` backed by `copy.info.copyPath` for **Proposed** view:
 * - LaTeX compiles directly from `copy.info.copyPath` via `latex.compileFolder` with a distinct `review-<hex24>` `safeId`.
 * - Typst and web folders load images/fonts directly from `copy.info.copyPath` via `fs.readBytes` with `root = copy.info.copyPath`.
 */
export function createProposedFolderSession(
	baseSession: FolderSession,
	files: NodeFiles | undefined,
	copy: FolderCopy,
	modeType: FolderModeType,
	nodeName?: string,
): FolderSession {
	const copyRoot = normalizePosixPath(copy.info.copyPath);
	const compileId = `review-${sha256TextHex(copyRoot).slice(0, 24)}`;
	const doc = new Y.Doc();
	const settingsRoot = modeType;
	const localOrigin = { kind: "local" as const };
	const awareness = new Awareness(doc);
	const undoRoots = (
		modeType === "web"
			? [webSource(doc), webAssets(doc), doc.getMap("files"), anchorsOf(doc)]
			: [doc.getMap("files"), doc.getMap(settingsRoot)]
	) as Y.AbstractType<unknown>[];
	const undo = new Y.UndoManager(undoRoots, { trackedOrigins: new Set([localOrigin]) });

	const changesByPath = new Map(copy.files.map((fc) => [fc.path, fc]));
	const baseFiles = sourceFiles(baseSession.doc);
	const baseFilePaths = new Set(baseFiles.map((file) => file.path));
	const baseMainId = modeType === "web" ? "main" : (baseSession.doc.getMap<string>(settingsRoot).get("main") ?? "main");
	const seenPaths = new Set<string>();
	const assetRev = copy.revision;
	const agentChangedAssets = new Set<string>(copy.agentChangedAssets ?? []);
	for (const fc of copy.files) agentChangedAssets.add(fc.path);
	for (const rel of copy.copyAssets ?? []) {
		if (!baseFilePaths.has(rel)) agentChangedAssets.add(rel);
	}
	const ownerReplacedAssets = new Set<string>();
	const isOwnerReplacedOnDisk = (rel: string): boolean => {
		const ownerStamp = parseAssetStamp(copy.ownerAssetStamps?.[rel]);
		const copyStamp = parseAssetStamp(copy.copyAssetStamps?.[rel]);
		return Boolean(ownerStamp && copyStamp && (ownerStamp.size !== copyStamp.size || ownerStamp.mtimeMs > copyStamp.mtimeMs));
	};
	for (const file of baseFiles) {
		if (!file.asset || agentChangedAssets.has(file.path)) continue;
		const bumpedInSession = /@([2-9]|\d{2,})$/.test(file.asset.id);
		if (bumpedInSession || isOwnerReplacedOnDisk(file.path)) {
			ownerReplacedAssets.add(file.path);
		}
	}
	for (const rel of copy.copyAssets ?? []) {
		if (!agentChangedAssets.has(rel) && isOwnerReplacedOnDisk(rel)) {
			ownerReplacedAssets.add(rel);
		}
	}
	const overlayCandidates: { path: string; text: string; priority: boolean }[] = [];

	const rejectedWebMap = new Map<string, string>(baseSession.compile.unreadableResources?.() ?? []);
	if (modeType === "web" && copy.rejectedCopyWeb) {
		for (const [path, reason] of Object.entries(copy.rejectedCopyWeb)) {
			rejectedWebMap.set(path, reason);
		}
	}
	const allowWebSiblings = modeType !== "web" || !files || files.canReadWebPage;

	doc.transact(() => {
		if (modeType === "web") {
			seenPaths.add(baseSession.openedRelPath);
			const mainFc = changesByPath.get(baseSession.openedRelPath);
			const ownerHtml = webSource(baseSession.doc).toString();
			let proposedHtml: string;
			if (mainFc?.kind === "deleted") {
				proposedHtml = "";
			} else if (mainFc?.kind === "modified" && !copy.rejectedCopyWeb?.[baseSession.openedRelPath]) {
				const allIds = new Set(mainFc.changes.map((c) => c.id));
				const planned = plan(mainFc.copy, ownerHtml, allIds, "accept");
				proposedHtml = planned.selected.length > 0 ? planned.text : mainFc.proposed.text;
			} else {
				proposedHtml = ownerHtml;
			}
			if (proposedHtml) webSource(doc).insert(0, proposedHtml);
		}
		for (const file of baseFiles) {
			seenPaths.add(file.path);
			const fc = changesByPath.get(file.path);
			if (fc?.kind === "deleted") continue;
			if (modeType === "web" && (!allowWebSiblings || copy.rejectedCopyWeb?.[file.path])) continue;
			if (file.text) {
				const ownerText = file.text.toString();
				if (fc?.kind === "modified") {
					// Merge owner's newer non-conflicting Current edits with the agent's proposal so Proposed shows BOTH;
					// if the merged result differs from `copy.info.copyPath`, pass it as a compile overlay so PDF matches source 1:1.
					const allIds = new Set(fc.changes.map((c) => c.id));
					const planned = plan(fc.copy, ownerText, allIds, "accept");
					const content = planned.selected.length > 0 ? planned.text : fc.proposed.text;
					addSourceFile(doc, file.path, content, file.id);
					if (content !== fc.proposed.text) {
						overlayCandidates.push({ path: file.path, text: content, priority: true });
					}
				} else {
					// Unmodified by the agent: show the owner's latest Current text AND overlay it on compile so owner edits
					// made after the copy was created compile identically to the shown Proposed source.
					addSourceFile(doc, file.path, ownerText, file.id);
					overlayCandidates.push({ path: file.path, text: ownerText, priority: false });
				}
			} else if (file.asset) {
				// If the owner replaced an untouched figure since the copy was made, carry the owner's live asset id so Typst loads it immediately.
				const asset = ownerReplacedAssets.has(file.path) ? file.asset : { ...file.asset, id: `local:${file.path}@${assetRev}` };
				addSourceFile(doc, file.path, asset, file.id);
			}
		}
		for (const fc of copy.files) {
			if (fc.kind === "added" && !seenPaths.has(fc.path)) {
				seenPaths.add(fc.path);
				if (modeType === "web" && (!allowWebSiblings || copy.rejectedCopyWeb?.[fc.path])) continue;
				addSourceFile(doc, fc.path, fc.proposed.text, `f:${fc.path}`);
			}
		}
		for (const rel of copy.copyAssets ?? []) {
			if (seenPaths.has(rel)) continue;
			seenPaths.add(rel);
			addSourceFile(doc, rel, { id: `local:${rel}@${assetRev}`, mimeType: mimeOfPath(rel), size: 0 }, `a:${rel}`);
		}
		if (modeType !== "web") doc.getMap<string>(settingsRoot).set("main", baseMainId);
	}, localOrigin);

	const staleAssetWarnings: { path?: string; message: string }[] = [];
	if (modeType === "latex") {
		for (const rel of [...ownerReplacedAssets].sort()) {
			staleAssetWarnings.push({
				path: rel,
				message: `${rel} changed in your folder since this copy was made; this preview shows the copy’s version.`,
			});
		}
	}

	const MAX_PROPOSED_OVERLAYS = 64;
	const overlayEncoder = new TextEncoder();
	const overlayEntries: { path: string; text: string }[] = [];
	const overlayWarnings: string[] = [];
	overlayCandidates.sort((a, b) => Number(b.priority) - Number(a.priority) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	let omittedOverlay = false;
	for (const candidate of overlayCandidates) {
		if (overlayEntries.length >= MAX_PROPOSED_OVERLAYS || overlayEncoder.encode(candidate.text).length > LIMITS.maxReadBytes) {
			omittedOverlay = true;
			continue;
		}
		overlayEntries.push({ path: candidate.path, text: candidate.text });
	}
	if (omittedOverlay) {
		overlayWarnings.push("This preview shows an older copy; some newer edits did not fit in overlays.");
	}

	const noAssets = async (): Promise<never> => {
		throw new Error("Proposed preview is read-only.");
	};

	const encoder = new TextEncoder();
	const getProposedFolderAsset = async (id: string): Promise<{ bytes: Uint8Array; mimeType: string }> => {
		let rawRel: string;
		if (id.startsWith("local:")) {
			const withoutPrefix = id.slice("local:".length);
			const atIndex = withoutPrefix.lastIndexOf("@");
			const suffix = atIndex >= 0 ? withoutPrefix.slice(atIndex + 1) : "";
			rawRel = atIndex >= 0 && (suffix === "proposed" || /^\d+$/.test(suffix)) ? withoutPrefix.slice(0, atIndex) : withoutPrefix;
		} else if (modeType === "web") {
			rawRel = id;
		} else {
			throw new Error(`Unknown folder asset "${id}".`);
		}
		const relPath = safeCleanPath(rawRel);
		if (!relPath || relPath !== rawRel) throw new Error(`"${rawRel}" is not a valid path inside this folder.`);
		if (ownerReplacedAssets.has(relPath)) {
			// Figure was replaced by the owner since the copy was made (and untouched by agent) -> read the owner's live version.
			return baseSession.assets.get(id);
		}
		const fullPath = normalizePosixPath(joinPath(copyRoot, relPath));
		if (!within(fullPath, copyRoot) || fullPath === copyRoot) throw new Error(`"${relPath}" points outside this folder.`);
		if (modeType === "web") {
			if (
				relPath.split("/").some((part) => part.startsWith(".") || part === "node_modules") ||
				!/\.(?:html?|css|m?js|cjs|svg|json|csv|txt|png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp3|mp4|webm|ogg|oga|ogv|wav|m4a|m4v|flac|aac|vtt)$/i.test(
					relPath,
				)
			) {
				throw new NodeRequestError({ code: "permission_denied", message: `${relPath} is not allowed in a page preview.` });
			}
			const proposedTextFile = sourceFiles(doc).find((f) => f.path === relPath && f.text);
			if (proposedTextFile?.text) {
				return { bytes: encoder.encode(proposedTextFile.text.toString()), mimeType: mimeOfPath(relPath) };
			}
		}
		if (!files) {
			throw new Error(
				modeType === "web"
					? "The machine is offline, so images and fonts cannot be loaded right now."
					: "The machine is offline, so images cannot be loaded right now.",
			);
		}
		if (modeType === "web" && !files.canReadWebPage) {
			throw new Error(`Update Pika on ${nodeName ?? "this machine"} to preview web pages.`);
		}
		if (!files.canReadBytes) {
			throw new Error(
				modeType === "web"
					? `Update Pika on ${nodeName ?? "this machine"} to load images and fonts in web folders.`
					: `Update Pika on ${nodeName ?? "this machine"} to load images in Typst folders.`,
			);
		}
		const { bytes } = await files.readBytes(fullPath, { root: copyRoot, ...(modeType === "web" ? { webPage: true } : {}) });
		return { bytes, mimeType: mimeOfPath(relPath) };
	};

	const dirty = createStore<boolean>(false);
	const saving = createStore<boolean>(false);
	const summary = baseSession.summary.get();

	const mainWebEntry =
		modeType === "web"
			? {
					path: baseSession.openedRelPath,
					fullPath: normalizePosixPath(joinPath(copyRoot, baseSession.openedRelPath)),
					key: `file:${normalizePosixPath(joinPath(copyRoot, baseSession.openedRelPath))}`,
					id: "main",
				}
			: undefined;

	return {
		kind: "folder",
		modeType,
		root: copyRoot,
		openedFileId: baseSession.openedFileId,
		openedRelPath: baseSession.openedRelPath,
		id: compileId,
		summary: createStore(summary ? { ...summary, id: compileId } : undefined),
		doc,
		localOrigin,
		awareness,
		readOnly: true,
		connection: baseSession.connection,
		presence: createStore([]),
		threads: createStore([]),
		changes: createStore([]),
		batches: createStore([]),
		assets: {
			upload: noAssets,
			get: modeType === "typst" || modeType === "web" ? getProposedFolderAsset : noAssets,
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
		activeTab: createStore(undefined),
		activePath: createStore<string | undefined>(undefined),
		branch: baseSession.branch,
		mainAbsent: createStore<boolean>(false),
		attentionTabs: createStore([]),
		folderNotice: createStore(undefined),
		dirty,
		saving,
		setActiveFileId() {},
		entryById(id) {
			if (mainWebEntry && id === "main") return mainWebEntry;
			const file = sourceFiles(doc).find((f) => f.id === id);
			if (!file) return undefined;
			const fullPath = normalizePosixPath(joinPath(copyRoot, file.path));
			return { path: file.path, fullPath, key: `file:${fullPath}`, id: file.id };
		},
		entryByPath(relPath) {
			const safe = safeCleanPath(relPath) ?? relPath;
			if (mainWebEntry && safe === mainWebEntry.path) return mainWebEntry;
			const file = sourceFiles(doc).find((f) => f.path === safe);
			if (!file) return undefined;
			const fullPath = normalizePosixPath(joinPath(copyRoot, file.path));
			return { path: file.path, fullPath, key: `file:${fullPath}`, id: file.id };
		},
		trackedKeys() {
			return [];
		},
		async saveAll() {},
		compile: {
			root: copyRoot,
			compileId,
			dirty,
			waitingPaths: createStore<readonly string[]>([]),
			diskVersion: createStore<number>(0),
			diskOverride: () => undefined,
			overlays: () => ({ overlays: overlayEntries, warnings: overlayWarnings }),
			hasUnsavedOverlays: () => baseSession.compile.hasUnsavedOverlays(),
			folderWarnings: () => [...staleAssetWarnings, ...overlayWarnings.map((message) => ({ message }))],
			unreadableResources: () => rejectedWebMap,
		},
		async refresh() {},
		undoStep() {},
		keepMarks() {},
		keepChange() {},
		async revertChange() {
			return { ok: false, reason: "conflict", detail: "Proposed preview is read-only." };
		},
		async restoreLocalText() {
			throw new Error("Proposed preview is read-only.");
		},
		listVersions: never("versions"),
		createVersion: never("versions"),
		nameVersion: never("versions"),
		openVersion: never("versions"),
		restoreVersion: never("versions"),
		stored: never("comments"),
		async flush() {},
		close() {
			awareness.destroy();
			doc.destroy();
		},
	};
}
