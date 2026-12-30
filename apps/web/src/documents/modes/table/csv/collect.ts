/** The whole export in one Blob, or an error: a part of a file is never given out. */
export async function collectCsv(
	parts: AsyncIterable<Uint8Array>,
	{ signal, onBytes }: { signal: AbortSignal; onBytes: (bytes: number) => void },
): Promise<Blob> {
	const iterator = parts[Symbol.asyncIterator]();
	// The contract has no signal: a cancel must not wait for a server that does not answer.
	const stopped = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
	stopped.catch(() => {});
	const kept: BlobPart[] = [];
	let bytes = 0;
	try {
		signal.throwIfAborted();
		for (;;) {
			const next = await Promise.race([iterator.next(), stopped]);
			// An export that was stopped ends like a complete one.
			signal.throwIfAborted();
			if (next.done) return new Blob(kept, { type: "text/csv;charset=utf-8" });
			kept.push(next.value as Uint8Array<ArrayBuffer>);
			bytes += next.value.byteLength;
			onBytes(bytes);
		}
	} finally {
		// Tells the server to stop. Not awaited, and the reason for leaving is thrown already.
		iterator.return?.().catch(() => {});
	}
}

/** Most systems take 255 bytes for a name, and a Chinese character has three. A browser may add a number. */
const TITLE_BYTES = 120;
const VIEW_BYTES = 80;
/** Without what file names do not allow, what nobody sees, and dots at the start, which hide a file. */
function namePart(text: string, bytes: number, otherwise: string): string {
	const clean = text
		.replace(/[\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, "")
		.replace(/[\s\u0000-\u001f\u007f-\u009f\\/:*?"<>|]+/g, " ")
		.replace(/^[ .]+/, "");
	const encoder = new TextEncoder();
	let name = "";
	let size = 0;
	// Whole characters as they are seen, so that none is cut in half.
	for (const { segment } of new Intl.Segmenter().segment(clean)) {
		size += encoder.encode(segment).byteLength;
		if (size > bytes) break;
		name += segment;
	}
	return name.trim() || otherwise;
}
/** `view`: its name, when only its rows are written. So both files can be kept beside each other. */
export function csvFilename(title: string, view?: string): string {
	const name = namePart(title, TITLE_BYTES, "Table");
	return `${view === undefined ? name : `${name} - ${namePart(view, VIEW_BYTES, "View")}`}.csv`;
}
