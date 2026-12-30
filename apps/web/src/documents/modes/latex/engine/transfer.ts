/** Files to and from the machine that compiles, in pieces, checked by their SHA-256. */
import { fromBase64Url, LATEX_LIMITS, type LatexOutput, toBase64Url } from "@pika/protocol";
import type { LatexTransport } from "./latex";

export interface SentFile {
	path: string;
	hash: string;
	bytes: Uint8Array;
}

/** Pieces asked for at once: enough to fill a slow connection, too few to hold up its other traffic. */
const PARALLEL_READS = 3;

export async function hexOf(bytes: Uint8Array): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sendFile(transport: LatexTransport, document: string, { path, hash, bytes }: SentFile): Promise<void> {
	const size = bytes.length;
	// An empty file is one empty piece.
	for (let offset = 0; offset === 0 || offset < size; ) {
		const piece = bytes.subarray(offset, offset + LATEX_LIMITS.chunkBytes);
		const { received } = await transport.request("latex.put", { document, hash, size, offset, data: toBase64Url(piece) });
		// The machine has the whole file, perhaps from another window.
		if (received >= size) return;
		offset += piece.length;
		if (received !== offset) throw new Error(`${transport.machine.name} received ${received} bytes of ${path} where ${offset} were sent`);
	}
}

export async function readOutput(transport: LatexTransport, document: string, { hash, size }: LatexOutput): Promise<Uint8Array> {
	const { machine } = transport;
	if (!Number.isSafeInteger(size) || size < 0 || size > LATEX_LIMITS.pdfBytes)
		throw new Error(`${machine.name} made an output of ${size} bytes, which is too large`);
	const bytes = new Uint8Array(size);
	let next = 0;
	const read = async () => {
		while (next < size) {
			const offset = next;
			next += LATEX_LIMITS.chunkBytes;
			const { data } = await transport.request("latex.read", { document, hash, offset }).catch((error: unknown) => {
				if ((error as { code?: unknown } | null)?.code !== "not_found") throw error;
				throw new Error(
					`${machine.name} no longer has the output of this compilation. Another window may have compiled the document meanwhile; compile it again.`,
					{ cause: error },
				);
			});
			const piece = fromBase64Url(data);
			if (piece?.length !== Math.min(LATEX_LIMITS.chunkBytes, size - offset)) throw new Error(`${machine.name} sent an incomplete output`);
			bytes.set(piece, offset);
		}
	};
	await Promise.all(Array.from({ length: PARALLEL_READS }, read));
	if ((await hexOf(bytes)) !== hash) throw new Error(`The output that ${machine.name} sent is damaged`);
	return bytes;
}
