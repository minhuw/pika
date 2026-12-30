/** The output stored with a document: the length of a JSON header as 4 bytes, big-endian; the header; the PDF; SyncTeX. */
import { DOCUMENT_LIMITS } from "@pika/documents";

export interface StoredOutput {
	revision: string;
	at: number;
	/** "Tectonic 0.17.0" */
	engine: string;
	pdf: Uint8Array;
	synctex: Uint8Array | undefined;
}

const MAX_HEADER = 64 * 1024;

/** Null when it is larger than a document may store. */
export function packStored({ revision, at, engine, pdf, synctex }: StoredOutput): Uint8Array | null {
	const header = new TextEncoder().encode(JSON.stringify({ revision, at, engine, pdfLength: pdf.length }));
	const size = 4 + header.length + pdf.length + (synctex?.length ?? 0);
	if (size > DOCUMENT_LIMITS.outputBytes) return null;
	const bytes = new Uint8Array(size);
	new DataView(bytes.buffer).setUint32(0, header.length);
	bytes.set(header, 4);
	bytes.set(pdf, 4 + header.length);
	if (synctex) bytes.set(synctex, 4 + header.length + pdf.length);
	return bytes;
}

export function unpackStored(bytes: Uint8Array): StoredOutput {
	const damaged = () => new Error("The stored PDF of this document cannot be read");
	if (bytes.length < 4) throw damaged();
	const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
	if (length > MAX_HEADER || 4 + length > bytes.length) throw damaged();
	let header: { revision?: unknown; at?: unknown; engine?: unknown; pdfLength?: unknown } | null;
	try {
		header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length)));
	} catch {
		throw damaged();
	}
	const { revision, at, engine, pdfLength } = header ?? {};
	const start = 4 + length;
	if (
		typeof revision !== "string" ||
		typeof at !== "number" ||
		typeof engine !== "string" ||
		!Number.isSafeInteger(pdfLength) ||
		(pdfLength as number) < 0 ||
		start + (pdfLength as number) > bytes.length
	)
		throw damaged();
	const end = start + (pdfLength as number);
	return { revision, at, engine, pdf: bytes.slice(start, end), synctex: end < bytes.length ? bytes.slice(end) : undefined };
}
