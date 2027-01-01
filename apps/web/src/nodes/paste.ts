const CONTROLS = /[\x00-\x1f\x7f-\x9f]/;
/** Characters no POSIX shell, fish included, treats specially. */
const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** A path as one shell word: as it is when it is safe, else in single quotes (`'` as `'\''`). */
export function shellQuote(path: string): string {
	if (SHELL_SAFE.test(path)) return path;
	return `'${path.replaceAll("'", `'\\''`)}'`;
}

export interface PasteTarget {
	/** pi reads the paste: paths go in as they are, one per line, as its own clipboard file paste inserts them. */
	pi: boolean;
}

/**
 * Pika decides how to quote uploaded paths and rejects control characters. VT.js supplies
 * the framing for the program's current paste mode through Terminal.paste().
 */
export function pasteText(paths: readonly string[], target: PasteTarget): string {
	if (paths.length === 0) return "";
	const bad = paths.find((path) => CONTROLS.test(path));
	if (bad !== undefined) throw new Error(`A path holds control characters: ${JSON.stringify(bad)}`);
	return `${target.pi ? paths.join("\n") : paths.map(shellQuote).join(" ")} `;
}

const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/bmp": "bmp",
};

/**
 * The first image on the clipboard, as pi's read tool takes it (PNG, JPEG, GIF, WebP, or BMP, detected from its
 * bytes), with a name like pi's own clipboard paste gives one. Undefined when the clipboard holds no such image.
 */
export function clipboardImage(data: DataTransfer | null, now = new Date()): { blob: Blob; name: string } | undefined {
	if (!data) return undefined;
	for (const item of Array.from(data.items)) {
		if (item.kind !== "file") continue;
		const type = item.type.split(";")[0]!.trim().toLowerCase();
		const extension = IMAGE_EXTENSIONS[type];
		if (!extension) continue;
		const blob = item.getAsFile();
		if (!blob) continue;
		const stamp = now
			.toISOString()
			.replace(/\.\d+Z$/, "")
			.replaceAll(":", "-")
			.replace("T", "-");
		return { blob, name: `pasted-${stamp}.${extension}` };
	}
	return undefined;
}
