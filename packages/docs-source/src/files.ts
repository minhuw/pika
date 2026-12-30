/** What document types made of files share: a main file, further source files, and figures. No DOM, no Node. */
import {
	type AgentOp,
	type AssetRef,
	type DocAnchor,
	DocumentError,
	type DocumentTypeModule,
	encodeTextRange,
	type KnownDocumentType,
	normalizeNewlines,
	resolveTextRange,
	type TextRangeData,
	textProposalPlace,
} from "@pika/documents";
import * as Y from "yjs";
import { applyTextOp, assetField, checkBase, lineOf, lineRange, readPage, revisionOf, stringField } from "./source.ts";

export interface SourceFile {
	id: string;
	path: string;
	text?: Y.Text;
	asset?: AssetRef;
}

const filesMap = (doc: Y.Doc) => doc.getMap<Y.Map<unknown>>("files");

/** Files by path. Of two files with one path, which only a merge can produce, the one with the smaller id counts. */
export function sourceFiles(doc: Y.Doc): SourceFile[] {
	const files: SourceFile[] = [];
	for (const [id, entry] of [...filesMap(doc).entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
		const [path, text, asset] = [entry.get("path"), entry.get("text"), entry.get("asset")];
		if (typeof path !== "string") continue;
		files.push({ id, path, ...(text instanceof Y.Text && { text }), ...(asset ? { asset: asset as AssetRef } : {}) });
	}
	return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function cleanPath(raw: string): string {
	const path = raw.trim().replace(/^\.?\/+/, "");
	const parts = path.split("/");
	if (!path || path.length > 200 || /[\\:\0-\x1f]/.test(path) || parts.some((part) => part === "" || part === "." || part === "..")) {
		throw new DocumentError("invalid_operation", `"${raw}" is not a usable file name`);
	}
	return path;
}

function freePath(doc: Y.Doc, raw: string, except?: string): string {
	const path = cleanPath(raw);
	if (sourceFiles(doc).some((file) => file.path === path && file.id !== except)) {
		throw new DocumentError("invalid_operation", `A file "${path}" already exists`);
	}
	return path;
}

/** Throws when the file cannot have this name, or is gone. Without `id`, for a new file. */
export function checkSourceName(doc: Y.Doc, name: string, id?: string): void {
	if (id !== undefined && !filesMap(doc).has(id)) throw new DocumentError("not_found", "the file was deleted");
	freePath(doc, name, id);
}

/** The functions below change the document. Call them in a transaction with the session's local origin. */
export function addSourceFile(doc: Y.Doc, path: string, content: string | AssetRef, id: string = crypto.randomUUID()): string {
	const entry = new Y.Map<unknown>([["path", freePath(doc, path)]]);
	if (typeof content === "string") entry.set("text", new Y.Text(normalizeNewlines(content)));
	else entry.set("asset", content);
	filesMap(doc).set(id, entry);
	return id;
}
export function renameSourceFile(doc: Y.Doc, id: string, path: string): void {
	filesMap(doc).get(id)?.set("path", freePath(doc, path, id));
}
export interface FileAnchorData extends TextRangeData {
	file: string;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** A non-empty range at a pure deletion site on the same line (when possible), so `resolveTextRange` stays attached. */
function deletionAnchorRange(content: string, at: number): { from: number; to: number } | null {
	if (content.length === 0) return null;
	const clamped = Math.max(0, Math.min(content.length, at));
	const prevNl = clamped > 0 ? content.lastIndexOf("\n", clamped - 1) : -1;
	const lineStart = prevNl < 0 ? 0 : prevNl + 1;
	const nextNl = content.indexOf("\n", clamped);
	const lineEnd = nextNl < 0 ? content.length : nextNl;
	if (clamped < lineEnd) {
		const from = clamped > lineStart && isLowSurrogate(content.charCodeAt(clamped)) ? clamped - 1 : clamped;
		const to = from + (from + 1 < lineEnd && isHighSurrogate(content.charCodeAt(from)) ? 2 : 1);
		return { from, to };
	}
	if (lineEnd > lineStart) {
		const to = lineEnd;
		const from = to - (to - 2 >= lineStart && isLowSurrogate(content.charCodeAt(to - 1)) ? 2 : 1);
		return { from, to };
	}
	if (clamped < content.length) {
		return { from: clamped, to: clamped + 1 };
	}
	return { from: content.length - 1, to: content.length };
}

export function fileAnchor(file: SourceFile, from: number, to: number): DocAnchor {
	if (!file.text) throw new Error(`${file.path} has no text`);
	const content = file.text.toString();
	const line = lineOf(content, from);
	const data: FileAnchorData = { ...encodeTextRange(file.text, from, to), file: file.id };
	return { kind: "range", data, quote: content.slice(from, Math.min(to, from + 2_000)), label: `${file.path}, line ${line}` };
}

export function resolveFileAnchor(doc: Y.Doc, anchor: DocAnchor): { file: SourceFile; from: number; to: number } | null {
	const data = anchor.data as FileAnchorData;
	const file = sourceFiles(doc).find((item) => item.id === data?.file);
	if (anchor.kind !== "range" || !file?.text) return null;
	const range = resolveTextRange(doc, file.text, data, anchor.quote);
	return range && { file, ...range };
}

/** `path` or `path:first-last`. */
function locate(doc: Y.Doc, address: string): { file: SourceFile; lines?: { from: number; to: number } } {
	const match = /^(.*?)(?::(\d+)(?:-(\d+))?)?$/s.exec(address)!;
	const path = match[1]!.replace(/^\.?\/+/, "");
	const file = sourceFiles(doc).find((item) => item.path === path);
	if (!file) throw new DocumentError("address_not_found", `There is no file "${path}"`, { address });
	if (!match[2]) return { file };
	const lines = file.text && lineRange(file.text.toString(), Number(match[2]), Number(match[3] ?? match[2]));
	if (!lines) throw new DocumentError("address_not_found", `${path} has no lines ${match[2]}-${match[3] ?? match[2]}`, { address });
	return { file, lines };
}

const describe = (file: SourceFile, main: SourceFile | undefined) =>
	file.text
		? `${file.path}${file.id === main?.id ? " (main)" : ""} base=${revisionOf(file.text.toString())}`
		: `${file.path} (${file.asset?.mimeType}, ${file.asset?.size} bytes) base=${file.asset?.id}`;

export interface FilesType<T extends KnownDocumentType> {
	type: T;
	/** "Typst" */
	label: string;
	/** The root with the settings; stored documents depend on it. */
	settingsRoot: string;
	mainName: string;
	extension: string;
	firstContent(title: string): string;
	/** Whether a source file can be the main one. */
	canBeMain?(path: string): boolean;
	/** Chooses the main file when none is set. */
	guessMain?(candidates: readonly SourceFile[]): SourceFile | undefined;
	help: string;
	/** Set for a type that is compiled outside the document. */
	compiled?: boolean;
}

export interface FilesDocument<T extends KnownDocumentType> {
	module: DocumentTypeModule & { readonly type: T };
	/** The main file; if it was deleted, another source file. */
	mainOf(doc: Y.Doc): SourceFile | undefined;
	/** These two change the document, as `addSourceFile` does. */
	remove(doc: Y.Doc, id: string): void;
	setMain(doc: Y.Doc, id: string): void;
}

export function filesDocument<T extends KnownDocumentType>(options: FilesType<T>): FilesDocument<T> {
	const { type, label, settingsRoot, mainName, extension, firstContent, canBeMain = () => true, guessMain, help, compiled } = options;
	const settings = (doc: Y.Doc) => doc.getMap<string>(settingsRoot);
	const mainOf = (doc: Y.Doc): SourceFile | undefined => {
		const candidates = sourceFiles(doc).filter((file) => file.text && canBeMain(file.path));
		const main = settings(doc).get("main");
		return candidates.find((file) => file.id === main) ?? guessMain?.(candidates) ?? candidates[0];
	};
	const remove = (doc: Y.Doc, id: string): void => {
		if (mainOf(doc)?.id === id) throw new DocumentError("invalid_operation", "The main file cannot be deleted; choose another main file first");
		filesMap(doc).delete(id);
	};
	const setMain = (doc: Y.Doc, id: string): void => {
		const file = sourceFiles(doc).find((item) => item.id === id && item.text);
		if (!file) throw new DocumentError("invalid_operation", "Only a source file can be the main file");
		if (!canBeMain(file.path)) throw new DocumentError("invalid_operation", `${file.path} cannot be the main file`);
		settings(doc).set("main", id);
	};
	const module: DocumentTypeModule & { readonly type: T } = {
		type,
		schemaVersion: 1,
		roots: { files: "map", [settingsRoot]: "map" },

		initialize(doc, { title, source }) {
			// A fixed id, so that two clients that fill the same new document do not make two main files.
			addSourceFile(doc, mainName, source ?? firstContent(title), "main");
			settings(doc).set("main", "main");
		},

		validate(doc) {
			const files = sourceFiles(doc);
			const problems = mainOf(doc) ? [] : ["The document has no source file"];
			files.forEach((file, i) => {
				if (file.path === files[i + 1]?.path) problems.push(`Two files are named ${file.path}; only one of them is used`);
			});
			return problems;
		},

		proposalPlace(live, after) {
			const before = new Map(sourceFiles(live).map((f) => [f.id, f]));
			const now = new Map(sourceFiles(after).map((f) => [f.id, f]));
			for (const id of new Set([...before.keys(), ...now.keys()])) {
				const a = before.get(id),
					b = now.get(id);
				if (!a && b) return { kind: "inserted", label: b.path, after: { text: b.text?.toString() ?? b.path } };
				if (!b && a) return { kind: "deleted", label: a.path, before: { text: a.text?.toString() ?? a.path } };
				if (!a || !b) continue;
				if (a.path !== b.path) return { kind: "replaced", label: a.path, before: { text: a.path }, after: { text: b.path } };
				if (a.text && b.text) {
					const place = textProposalPlace(a.text, b.text.toString(), a.path, "range", id);
					if (place) return place;
				}
			}
			const was = mainOf(live)?.path ?? "",
				is = mainOf(after)?.path ?? "";
			if (was !== is) return { kind: "replaced", label: "Main file", before: { text: was }, after: { text: is } };
		},
		read(doc, request) {
			if (request.address) {
				const { file, lines } = locate(doc, request.address);
				if (!file.text) return { content: describe(file, undefined) };
				const content = file.text.toString();
				return readPage(lines ? content.slice(lines.from, lines.to) : content, request);
			}
			const files = sourceFiles(doc);
			const main = mainOf(doc);
			const list = `Files:\n${files.map((file) => `- ${describe(file, main)}`).join("\n")}\n`;
			const texts = files.filter((file) => file.text).sort((a, b) => Number(b.id === main?.id) - Number(a.id === main?.id));
			return readPage(list + texts.map((file) => `\n===== ${file.path} =====\n${file.text!.toString()}`).join("\n"), request);
		},

		apply(doc, ops) {
			const anchors: DocAnchor[] = [];
			const done: string[] = [];
			const one = (op: AgentOp): string => {
				if (op.op === "create_file") {
					const path = cleanPath(stringField(op, "address"));
					const id = addSourceFile(doc, path, stringField(op, "content"));
					const file = sourceFiles(doc).find((item) => item.id === id)!;
					if (file.text!.length > 0) anchors.push(fileAnchor(file, 0, file.text!.length));
					return `Created ${path}`;
				}
				if (op.op === "add_image" || op.op === "add_file") {
					const path = cleanPath(stringField(op, "address"));
					addSourceFile(doc, path, assetField(op));
					return `Added ${path}`;
				}
				const { file, lines } = locate(doc, op.address ?? mainOf(doc)?.path ?? "");
				const { path } = file;
				switch (op.op) {
					case "rename_file": {
						const next = cleanPath(stringField(op, "path"));
						renameSourceFile(doc, file.id, next);
						return `Renamed ${path} to ${next}`;
					}
					case "delete_file":
						if (file.asset) {
							if (op.base === undefined) throw new DocumentError("expected_required", 'delete_file needs "base"');
							if (op.base !== file.asset.id) throw DocumentError.conflict(`${path} changed`, [{ address: path, expected: op.base, current: file.asset.id }]);
						} else checkBase(op, path, file.text?.toString() ?? "");
						remove(doc, file.id);
						return `Deleted ${path}`;
					case "set_main":
						setMain(doc, file.id);
						return `Made ${path} the main file`;
				}
				if (!file.text) throw new DocumentError("invalid_operation", `${path} is not a source file`);
				const beforeLength = file.text.length;
				const range = applyTextOp(file.text, op, { address: op.address ?? path, ...(lines ?? { from: 0, to: file.text.length }) });
				if (!range) throw new DocumentError("invalid_operation", `${label} documents have no operation "${op.op}"`);
				const content = file.text.toString();
				if (range.to > range.from) anchors.push(fileAnchor(file, range.from, range.to));
				else if (content.length < beforeLength) {
					const deletion = deletionAnchorRange(content, range.from);
					if (deletion) anchors.push(fileAnchor(file, deletion.from, deletion.to));
				}
				return `Edited ${path}, line ${lineOf(content, range.from)}`;
			};
			for (const op of ops) done.push(one(op));
			return {
				summary: done.length === 1 ? done[0]! : `${done.length} edits: ${[...new Set(done)].slice(0, 3).join("; ")}`,
				anchors,
				output: `${done.join("\n")}\n\n${sourceFiles(doc).map((file) => describe(file, mainOf(doc))).join("\n")}`,
			};
		},

		resolveAnchor(doc, anchor) {
			const place = resolveFileAnchor(doc, anchor);
			if (!place) return { state: "detached" };
			const content = place.file.text!.toString();
			const [first, last] = [lineOf(content, place.from), lineOf(content, Math.max(place.from, place.to - 1))];
			const before = sourceFiles(doc).findIndex((file) => file.id === place.file.id);
			return {
				state: "attached",
				order: before * 1e9 + place.from,
				address: `${place.file.path}:${first}-${last}`,
				label: `${place.file.path}, line ${first}`,
				excerpt: content.slice(place.from, Math.min(place.to, place.from + 2_000)),
			};
		},

		exportFormats: [extension],
		async export(doc) {
			return { bytes: new TextEncoder().encode(mainOf(doc)?.text?.toString() ?? ""), mimeType: "text/plain", extension };
		},
		...(compiled && {
			outputRevision: (doc) => revisionOf(JSON.stringify([mainOf(doc)?.path, sourceFiles(doc).map(({ path, text, asset }) => [path, text?.toString() ?? asset?.id])])),
		}),
		help,
	};
	return { module, mainOf, remove, setMain };
}
