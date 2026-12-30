/**
 * A CSV file as UTF-8, which is all the server reads. Excel in Chinese saves GB18030, and other programs UTF-16, so the
 * encoding is found and the file is decoded here, piece by piece: it is never one string.
 */
import { DocumentError } from "@pika/documents";
import { TABLE_LIMITS } from "@pika/documents/table";

export const ENCODINGS = [
	{ value: "utf-8", label: "UTF-8" },
	{ value: "gb18030", label: "GB18030 (Chinese)" },
	{ value: "big5", label: "Big5 (Traditional Chinese)" },
	{ value: "shift_jis", label: "Shift JIS (Japanese)" },
	{ value: "euc-kr", label: "EUC-KR (Korean)" },
	{ value: "windows-1252", label: "Windows-1252 (Western)" },
	{ value: "utf-16le", label: "UTF-16 LE" },
	{ value: "utf-16be", label: "UTF-16 BE" },
] as const;
export type Encoding = (typeof ENCODINGS)[number]["value"];

const READ_BYTES = 1024 * 1024;
/** Of the file, for the preview. As UTF-8 it is at most three times as long, which is below what the server takes. */
const HEAD_BYTES = 256 * 1024;
/** No encoding here needs more than twice the bytes of UTF-8. */
const MAX_FILE_BYTES = 2 * TABLE_LIMITS.importBytes;
const REPLACEMENT = /\ufffd/;
const encoder = new TextEncoder();

export interface CsvSource {
	file: File;
	encoding: Encoding;
	/** Bytes of the file as UTF-8: what is sent, and what the limit counts. */
	bytes: number;
	/** Some characters could not be read in this encoding. */
	damaged: boolean;
	/** The first lines as UTF-8. */
	head: Uint8Array;
}

const bytesAt = async (file: File, from: number, to: number): Promise<Uint8Array> =>
	new Uint8Array(await file.slice(from, to).arrayBuffer());

/** The text of the file without its byte order mark. With `strict` it throws a `TypeError` where the encoding does not fit. */
async function* textOf(
	file: File,
	encoding: Encoding,
	{ strict = false, signal }: { strict?: boolean; signal?: AbortSignal } = {},
): AsyncGenerator<string> {
	const decoder = new TextDecoder(encoding, { fatal: strict });
	for (let at = 0; at < file.size; at += READ_BYTES) {
		signal?.throwIfAborted();
		const text = decoder.decode(await bytesAt(file, at, at + READ_BYTES), { stream: true });
		if (text) yield text;
	}
	const rest = decoder.decode();
	if (rest) yield rest;
}

/** What `importCsv` sends. */
export async function* utf8Chunks({ file, encoding }: Pick<CsvSource, "file" | "encoding">): AsyncGenerator<Uint8Array> {
	for await (const text of textOf(file, encoding)) yield encoder.encode(text);
}

const tooLarge = () =>
	new DocumentError("too_large", `The file is too large. A table takes at most ${TABLE_LIMITS.importBytes / 1024 / 1024} MB at once.`);

async function measure(
	file: File,
	encoding: Encoding,
	options: { strict?: boolean; signal?: AbortSignal },
): Promise<{ bytes: number; damaged: boolean }> {
	let bytes = 0;
	let damaged = false;
	for await (const text of textOf(file, encoding, options)) {
		bytes += encoder.encode(text).byteLength;
		if (bytes > TABLE_LIMITS.importBytes) throw tooLarge();
		damaged ||= REPLACEMENT.test(text);
	}
	return { bytes, damaged };
}

function markedEncoding(start: Uint8Array): Encoding | undefined {
	if (start[0] === 0xef && start[1] === 0xbb && start[2] === 0xbf) return "utf-8";
	if (start[0] === 0xff && start[1] === 0xfe) return "utf-16le";
	if (start[0] === 0xfe && start[1] === 0xff) return "utf-16be";
	return undefined;
}

async function headOf(file: File, encoding: Encoding): Promise<Uint8Array> {
	// `stream`: a character cut at the end is left out.
	const text = new TextDecoder(encoding).decode(await bytesAt(file, 0, HEAD_BYTES), { stream: true });
	// A line cut in the middle would show half a number.
	const end = file.size > HEAD_BYTES ? text.lastIndexOf("\n") + 1 : 0;
	return encoder.encode(end > 0 ? text.slice(0, end) : text);
}

/**
 * Reads the file through once. Without `wanted`: the byte order mark says the encoding, else it is UTF-8 if every byte fits, else
 * GB18030 if every byte fits, else Windows-1252, in which everything can be read.
 */
export async function openCsv(file: File, { wanted, signal }: { wanted?: Encoding; signal?: AbortSignal } = {}): Promise<CsvSource> {
	if (file.size === 0) throw new DocumentError("invalid_request", "The file is empty.");
	if (file.size > MAX_FILE_BYTES) throw tooLarge();
	const start = await bytesAt(file, 0, 4);
	if (start[0] === 0x50 && start[1] === 0x4b && start[2] === 3 && start[3] === 4) {
		throw new DocumentError("invalid_request", "This is an Excel workbook or a ZIP file. Save it as CSV first.");
	}
	const result = async (encoding: Encoding, strict: boolean): Promise<CsvSource> => {
		const measured = await measure(file, encoding, { strict, ...(signal && { signal }) });
		return { file, encoding, ...measured, head: await headOf(file, encoding) };
	};
	const said = wanted ?? markedEncoding(start);
	if (said) return result(said, false);
	for (const encoding of ["utf-8", "gb18030"] as const) {
		try {
			return await result(encoding, true);
		} catch (error) {
			// Only what a strict decoder throws means "another encoding".
			if (!(error instanceof TypeError)) throw error;
		}
	}
	return result("windows-1252", false);
}
