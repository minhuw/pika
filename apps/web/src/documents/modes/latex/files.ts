/** LaTeX sources in and out: a .zip as Overleaf exports it or single files, and the .zip of a document. */
import { addSourceFile, chooseLatexMain, cleanPath, setLatexMain, sourceFiles } from "@pika/docs-source";
import { type ASSET_MIME_TYPES, type AssetRef, DOCUMENT_LIMITS, type DocumentSession, normalizeNewlines } from "@pika/documents";
import { LATEX_LIMITS } from "@pika/protocol";
import { strToU8, unzipSync, zipSync } from "fflate";
import type * as Y from "yjs";

type AssetType = (typeof ASSET_MIME_TYPES)[number];
export interface LatexFiles {
	/** With "\n" at the end of lines and without a byte order mark. */
	texts: { path: string; text: string }[];
	binaries: { path: string; bytes: Uint8Array; mimeType: string }[];
	/** The path of the main file, one of `texts`. */
	main: string;
	/** Files that were left out although the paper may need them. Files of the system and of earlier compilations are not named. */
	skipped: { path: string; reason: string }[];
}

const MB = 1024 * 1024;
/** Files that are ignored count too. */
const MAX_ENTRIES = 10_000;
const MAX_FILE = Math.min(LATEX_LIMITS.fileBytes, DOCUMENT_LIMITS.assetBytes);
const MAX_TOTAL = Math.min(LATEX_LIMITS.documentBytes, DOCUMENT_LIMITS.assetBytesPerDocument);
/** All texts arrive as one update of the document. The rest is room for paths and the like. */
const MAX_TEXT = DOCUMENT_LIMITS.updateBytes - 256 * 1024;
const PARALLEL_UPLOADS = 4;

const MIME_TYPES: Readonly<Record<string, AssetType>> = {
	pdf: "application/pdf",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	svg: "image/svg+xml",
	ttf: "font/ttf",
	otf: "font/otf",
	woff: "font/woff",
	woff2: "font/woff2",
	mp3: "audio/mpeg",
	mp4: "video/mp4",
	webm: "video/webm",
};
const OLD_ENCODINGS = /\.(?:tex|bib|sty|cls|bst)$/i;
const BUILD_OUTPUT = /\.(?:aux|log|out|blg|toc|lof|lot|fls|fdb_latexmk|synctex\.gz)$/i;

const extensionOf = (path: string) => /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
const isJunk = (parts: readonly string[]) =>
	parts.some((part) => part === "__MACOSX" || (part.startsWith(".") && part !== "." && part !== ".."));

/** Zip programs that do not mark a name as UTF-8 often write UTF-8 all the same. */
function readName(name: string): string {
	if (!/[\x80-\xff]/.test(name) || /[^\0-\xff]/.test(name)) return name;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(name, (char) => char.charCodeAt(0)));
	} catch {
		return name;
	}
}

interface Entry {
	path: string;
	bytes: Uint8Array;
}

function unpack(name: string, zip: Uint8Array): { entries: Entry[]; skipped: LatexFiles["skipped"] } {
	const skipped: LatexFiles["skipped"] = [];
	let count = 0;
	let total = 0;
	const wanted = (path: string, size: number): boolean => {
		if (++count > MAX_ENTRIES) throw new Error(`${name} has more than ${MAX_ENTRIES} entries.`);
		if (path.endsWith("/") || isJunk(path.split("/"))) return false;
		if (size > MAX_FILE) {
			skipped.push({ path, reason: `It is larger than ${MAX_FILE / MB} MB.` });
			return false;
		}
		total += size;
		// The unpacker makes no file larger than the sizes it announces.
		if (total > MAX_TOTAL) throw new Error(`The files in ${name} are larger than ${MAX_TOTAL / MB} MB together.`);
		return true;
	};
	const pathOf = (raw: string) => readName(raw).replaceAll("\\", "/").normalize("NFC");
	let files: Record<string, Uint8Array>;
	let refusal: unknown;
	try {
		files = unzipSync(zip, {
			filter: (file) => {
				try {
					return wanted(pathOf(file.name), Math.max(file.originalSize, file.size));
				} catch (error) {
					refusal = error;
					throw error;
				}
			},
		});
	} catch (error) {
		throw (
			refusal ??
			new Error(`${name} is not a readable .zip file: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
		);
	}
	return { entries: Object.entries(files).map(([raw, bytes]) => ({ path: pathOf(raw), bytes })), skipped };
}

function readText(path: string, bytes: Uint8Array): string | undefined {
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		if (!text.includes("\0")) return normalizeNewlines(text);
	} catch {
		// Not UTF-8. Old papers are often in Latin-1, in which any bytes are a text, so ask for the name.
		if (OLD_ENCODINGS.test(path) && !bytes.includes(0)) return normalizeNewlines(new TextDecoder("latin1").decode(bytes));
	}
	return undefined;
}

export async function readLatexFiles(files: File[]): Promise<LatexFiles> {
	const skipped: LatexFiles["skipped"] = [];
	let entries: Entry[] = [];
	for (const file of files) {
		if (file.size > MAX_TOTAL) throw new Error(`${file.name} is larger than ${MAX_TOTAL / MB} MB.`);
		const bytes = new Uint8Array(await file.arrayBuffer());
		if (/\.zip$/i.test(file.name)) {
			const unpacked = unpack(file.name, bytes);
			entries.push(...unpacked.entries);
			skipped.push(...unpacked.skipped);
		} else if (bytes.length > MAX_FILE) skipped.push({ path: file.name, reason: `It is larger than ${MAX_FILE / MB} MB.` });
		else entries.push({ path: file.name.normalize("NFC"), bytes });
	}

	const safe: Entry[] = [];
	for (const { path, bytes } of entries) {
		const isUnsafe = path.startsWith("/") || path.split("/").includes("..");
		try {
			if (isUnsafe) throw new Error("outside");
			safe.push({
				path: cleanPath(
					path
						.split("/")
						.filter((part) => part !== ".")
						.join("/"),
				),
				bytes,
			});
		} catch {
			skipped.push({ path, reason: isUnsafe ? "Its name points outside the document." : "Its name cannot be used here." });
		}
	}
	entries = safe;
	const top = entries[0]?.path.split("/")[0];
	if (entries.length > 0 && entries.every(({ path }) => path.startsWith(`${top}/`))) {
		const strip = (path: string) => (path.startsWith(`${top}/`) ? path.slice(top!.length + 1) : path);
		entries = entries.map(({ path, bytes }) => ({ path: strip(path), bytes }));
		for (const item of skipped) item.path = strip(item.path);
	}

	const hasBibliography = entries.some(({ path }) => /\.bib$/i.test(path));
	const texts: LatexFiles["texts"] = [];
	let binaries: LatexFiles["binaries"] = [];
	const names = new Map<string, string>();
	for (const { path, bytes } of entries) {
		if (BUILD_OUTPUT.test(path) || (hasBibliography && /\.bbl$/i.test(path))) continue;
		const twin = names.get(path.toLowerCase());
		if (twin !== undefined) {
			skipped.push({
				path,
				reason: twin === path ? "Two files have this name." : `Its name differs from ${twin} only in upper and lower case.`,
			});
			continue;
		}
		const extension = extensionOf(path);
		const mimeType = Object.hasOwn(MIME_TYPES, extension) ? MIME_TYPES[extension] : undefined;
		if (extension === "eps" || extension === "ps") {
			skipped.push({ path, reason: "EPS figures cannot be used here. Convert it to PDF." });
			continue;
		}
		if (mimeType) {
			if (bytes.length === 0) {
				skipped.push({ path, reason: "It is empty." });
				continue;
			}
			binaries.push({ path, bytes, mimeType });
		} else {
			const text = readText(path, bytes);
			if (text === undefined) {
				skipped.push({
					path,
					reason: OLD_ENCODINGS.test(path) ? "It is not a text file." : "Files of this kind cannot be part of a LaTeX document here.",
				});
				continue;
			}
			texts.push({ path, text });
		}
		names.set(path.toLowerCase(), path);
	}

	const main = chooseLatexMain(texts);
	if (!main) throw new Error("There is no .tex file.");
	const result = main.replace(/\.tex$/i, ".pdf").toLowerCase();
	binaries = binaries.filter(({ path }) => path.toLowerCase() !== result);
	if (texts.length + binaries.length > LATEX_LIMITS.files) throw new Error(`There are more than ${LATEX_LIMITS.files} files.`);
	const encoder = new TextEncoder();
	if (texts.reduce((sum, { text }) => sum + encoder.encode(text).length, 0) > MAX_TEXT)
		throw new Error(`The text files are larger than ${MAX_TEXT / MB} MB together.`);
	return { texts, binaries, main, skipped };
}

/** Replaces the content of a new document. Uploads first, so that a failure leaves the document as it was. */
export async function fillLatexDocument(doc: Y.Doc, session: DocumentSession, read: LatexFiles): Promise<void> {
	const assets = new Map<string, AssetRef>();
	const left = [...read.binaries];
	const upload = async () => {
		for (let file = left.shift(); file; file = left.shift()) assets.set(file.path, await session.assets.upload(file.bytes, file.mimeType));
	};
	await Promise.all(Array.from({ length: PARALLEL_UPLOADS }, upload));
	doc.transact(() => {
		doc.getMap("files").clear();
		// The id that every new document gives its main file.
		for (const { path, text } of read.texts) addSourceFile(doc, path, text, path === read.main ? "main" : undefined);
		for (const [path, asset] of assets) addSourceFile(doc, path, asset);
		setLatexMain(doc, "main");
	}, session.localOrigin);
}

/** All files as they are in the document. */
export async function zipSources(session: DocumentSession): Promise<Blob> {
	const files: Record<string, [Uint8Array, { level: 0 | 6 }]> = {};
	for (const { path, text, asset } of sourceFiles(session.doc)) {
		// Of two files with one path the first is the one in use.
		if (Object.hasOwn(files, path)) continue;
		if (text) files[path] = [strToU8(text.toString()), { level: 6 }];
		// Figures are compressed already.
		else if (asset) files[path] = [(await session.assets.get(asset.id)).bytes, { level: 0 }];
	}
	return new Blob([zipSync(files) as Uint8Array<ArrayBuffer>], { type: "application/zip" });
}
