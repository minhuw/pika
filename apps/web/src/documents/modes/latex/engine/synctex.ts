/**
 * Reads SyncTeX version 1: which source line made what on a page. TeX writes no place for letters, only for the spaces,
 * formulas and boxes between them, so a word belongs to the space after it, whose position is where that space ends.
 */

/** Unpacked. A book of 1000 pages has about a tenth of this. */
const MAX_BYTES = 256 * 1024 * 1024;
const MAX_PAGES = 20_000;
/** Scaled points of TeX (65536 for 1/72.27 inch) in one point of a PDF (1/72 inch). */
const UNITS_PER_POINT = 65_781.76;
/** Higher than a line of text, a box that only holds other boxes is a frame, such as the columns of a page. In points. */
const FRAME = 24;
/** A click farther away than this from every line is on nothing. In points. */
const REACH = 24;

export interface SourceLine {
	path: string;
	/** From 1. */
	line: number;
}
export interface PageRect {
	page: number;
	x: number;
	y: number;
	width: number;
	height: number;
}
export interface SyncTex {
	readonly pages: number;
	/** The line that made what is at a point, in points from the top left of a page, which counts from 0. */
	hit(page: number, x: number, y: number): SourceLine | null;
	/** What lines `first` to `last` made, in reading order. */
	locate(path: string, first: number, last: number, limit: number): PageRect[];
}

/** The end of a space, a formula or a box in a horizontal box: what lies before it came from its line. */
interface Mark {
	x: number;
	file: number;
	line: number;
}
interface Box {
	left: number;
	top: number;
	right: number;
	bottom: number;
	file: number;
	line: number;
	marks: Mark[];
	/** From left to right, the vertical boxes in it: columns, minipages, tables. Their lines tell more than this box. */
	inner: { left: number; right: number; height: number }[];
}
interface Page {
	/** Where TeX was when the page was full: headers and footers name this line, though it did not make them. */
	end: { file: number; line: number } | undefined;
	boxes: Box[];
}

/** The path in the document of an absolute one on the machine that compiled: the longest end that names a file. */
export function documentPath(raw: string, files: ReadonlySet<string>): string | undefined {
	const parts: string[] = [];
	for (const part of raw.replaceAll("\\", "/").split("/")) {
		if (part === "..") parts.pop();
		else if (part !== "." && part !== "") parts.push(part);
	}
	for (let from = 0; from < parts.length; from++) {
		const candidate = parts.slice(from).join("/");
		if (files.has(candidate)) return candidate;
	}
	return undefined;
}

async function unpack(bytes: Uint8Array): Promise<string> {
	if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return new TextDecoder().decode(bytes);
	const reader = new Response(bytes as Uint8Array<ArrayBuffer>).body!.pipeThrough(new DecompressionStream("gzip")).getReader();
	const decoder = new TextDecoder();
	const texts: string[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return texts.join("") + decoder.decode();
		size += value.length;
		if (size > MAX_BYTES) {
			await reader.cancel();
			throw new Error("The SyncTeX file is too large");
		}
		texts.push(decoder.decode(value, { stream: true }));
	}
}

export async function readSyncTex(bytes: Uint8Array, files: Iterable<string>): Promise<SyncTex> {
	return parseSyncTex(await unpack(bytes), files);
}

const code = (char: string) => char.charCodeAt(0);
const [OPEN_H, CLOSE_H, OPEN_V, CLOSE_V, OPEN_PAGE, CLOSE_PAGE, OPEN_FORM, CLOSE_FORM] = ["(", ")", "[", "]", "{", "}", "<", ">"].map(
	code,
) as [number, number, number, number, number, number, number, number];
const [VOID_H, VOID_V, KERN, GLUE, RULE, MATH, CURRENT] = ["h", "v", "k", "g", "r", "$", "x"].map(code) as [
	number,
	number,
	number,
	number,
	number,
	number,
	number,
];

/** Lines that make no sense are skipped, so that a damaged file gives fewer places and never wrong pages or an error. */
export function parseSyncTex(text: string, files: Iterable<string>): SyncTex {
	const known = new Set(files);
	/** Paths of the document, by their number here, and those numbers by the tags of the file. */
	const paths: string[] = [];
	const byTag = new Map<number, number>();
	const pages: (Page | undefined)[] = [];
	const header = { unit: 1, magnification: 1000, x: 0, y: 0 };

	let at = 0;
	let end = 0;
	/** The last vertical position; "=" repeats it. */
	let lastV = 0;
	const number = (): number => {
		let value = 0;
		const negative = text.charCodeAt(at) === 45;
		if (negative) at++;
		const from = at;
		for (let digit = text.charCodeAt(at) - 48; at < end && digit >= 0 && digit <= 9; digit = text.charCodeAt(at) - 48) {
			value = value * 10 + digit;
			at++;
		}
		return at === from ? Number.NaN : negative ? -value : value;
	};
	/** After a colon or comma. */
	const next = (separator: number): number => {
		if (text.charCodeAt(at) !== separator || at >= end) return Number.NaN;
		at++;
		return number();
	};

	let page: Page | undefined;
	/** The boxes that are open, a vertical one as null. */
	let open: (Box | null)[] = [];
	let inForm = 0;
	for (let start = 0; start < text.length; start = end + 1) {
		end = text.indexOf("\n", start);
		if (end < 0) end = text.length;
		const kind = text.charCodeAt(start);
		at = start + 1;
		if (kind === OPEN_FORM) inForm++;
		else if (kind === CLOSE_FORM) inForm = Math.max(0, inForm - 1);
		// A form has its own coordinates, and TeX does not say where it is used.
		else if (inForm > 0) continue;
		else if (kind === OPEN_PAGE) {
			const count = number();
			page = count >= 1 && count <= MAX_PAGES ? (pages[count - 1] = { end: undefined, boxes: [] }) : undefined;
			open = [];
		} else if (kind === CLOSE_PAGE) page = undefined;
		else if (!page) {
			const line = text.slice(start, end);
			const input = /^Input:(\d+):(.+)$/.exec(line);
			if (input) addInput(Number(input[1]), input[2]!);
			else readHeader(line);
		} else if (kind === CLOSE_H || kind === CLOSE_V) open.pop();
		else if (kind === 73) {
			const input = /^Input:(\d+):(.+)$/.exec(text.slice(start, end));
			if (input) addInput(Number(input[1]), input[2]!);
		} else record(kind, page);
	}

	function addInput(tag: number, raw: string): void {
		const path = documentPath(raw.trim(), known);
		if (path === undefined) return void byTag.delete(tag);
		let index = paths.indexOf(path);
		if (index < 0) index = paths.push(path) - 1;
		byTag.set(tag, index);
	}
	function readHeader(line: string): void {
		const match = /^(Unit|Magnification|X Offset|Y Offset):(-?\d+)$/.exec(line);
		if (!match) return;
		const value = Number(match[2]);
		if (match[1] === "X Offset") header.x = value;
		else if (match[1] === "Y Offset") header.y = value;
		else if (value > 0) header[match[1] === "Unit" ? "unit" : "magnification"] = value;
	}
	function record(kind: number, page: Page): void {
		const opens = kind === OPEN_H || kind === OPEN_V;
		const isMark =
			kind === KERN || kind === GLUE || kind === RULE || kind === MATH || kind === CURRENT || kind === VOID_H || kind === VOID_V;
		if (!opens && !isMark) return;
		const file = byTag.get(number()) ?? -1;
		const line = next(44);
		// A column may follow.
		if (text.charCodeAt(at) === 44) next(44);
		const x = next(58);
		let y = Number.NaN;
		if (text.charCodeAt(at) === 44 && text.charCodeAt(at + 1) === 61) {
			at += 2;
			y = lastV;
		} else y = next(44);
		if (Number.isNaN(line + x + y)) {
			// Its end will come all the same.
			if (opens) open.push(null);
			return;
		}
		lastV = y;
		if (opens || kind === VOID_H || kind === VOID_V || kind === RULE) {
			const [width, height, depth] = [next(58), next(44), next(44)];
			page.end ??= { file, line };
			const valid = !Number.isNaN(width + height + depth);
			if (valid && (kind === OPEN_H || (kind === VOID_H && width > 0 && height + depth > 0))) {
				const box = {
					left: Math.min(x, x + width),
					right: Math.max(x, x + width),
					top: y - height,
					bottom: y + depth,
					file,
					line,
					marks: [],
					inner: [],
				};
				page.boxes.push(box);
				if (kind === OPEN_H) return void open.push(box);
			} else if (opens) {
				if (valid && width > 0 && height + depth > 0)
					for (const box of open) box?.inner.push({ left: x, right: x + width, height: height + depth });
				return void open.push(null);
			}
			// A strut names the line that was read when the page was full, and shows nothing.
			if (kind === RULE && width === 0) return;
			if (valid && kind !== RULE) return void open.at(-1)?.marks.push({ x: x + width, file, line });
		}
		open.at(-1)?.marks.push({ x, file, line });
	}

	const scale = (header.unit * header.magnification) / 1000 / UNITS_PER_POINT;
	const toX = (x: number) => (x + header.x) * scale;
	const toY = (y: number) => (y + header.y) * scale;
	for (const page of pages) if (page) finish(page);

	function finish(page: Page): void {
		for (const box of page.boxes) {
			[box.left, box.right, box.top, box.bottom] = [toX(box.left), toX(box.right), toY(box.top), toY(box.bottom)];
			for (const mark of box.marks) mark.x = toX(mark.x);
			for (const inner of box.inner) [inner.left, inner.right] = [toX(inner.left), toX(inner.right)];
			box.inner.sort((a, b) => a.left - b.left);
			// The space that fills the last line of a paragraph names the line that ended it, often an empty one.
			const fill = box.marks.findIndex((mark) => mark.x >= box.right - 0.01);
			const before = box.marks[fill - 1];
			if (before && before.file === box.file && box.marks.slice(fill).every((mark) => mark.file === box.file && mark.line === box.line)) {
				for (const mark of box.marks.slice(fill)) mark.line = before.line;
			}
		}
		// TeX made it where the page was full, so the line it names is only the one that happened to be read then.
		page.boxes = page.boxes.filter(
			(box) => box.bottom - box.top <= FRAME || !box.inner.some(({ height }) => height * scale > 0.9 * (box.bottom - box.top)),
		);
		const { end } = page;
		if (!end) return;
		const ofEnd = (box: Box) =>
			box.file === end.file &&
			box.line === end.line &&
			box.marks.every((mark) => mark.file < 0 || (mark.file === end.file && mark.line === end.line));
		let [top, bottom] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
		for (const box of page.boxes) {
			if (ofEnd(box)) continue;
			top = Math.min(top, box.top);
			bottom = Math.max(bottom, box.bottom);
		}
		// Headers and footers.
		if (top <= bottom) page.boxes = page.boxes.filter((box) => !ofEnd(box) || (box.bottom > top && box.top < bottom));
	}

	return {
		pages: pages.length,
		hit(number, x, y) {
			let best: Box | undefined;
			let [bestDistance, bestArea] = [REACH, Number.POSITIVE_INFINITY];
			for (const box of pages[number]?.boxes ?? []) {
				if (box.inner.some(({ left, right }) => x >= left && x <= right)) continue;
				// Boxes without height are only links and anchors, and struts.
				if (box.right <= box.left || box.bottom <= box.top) continue;
				const distance = Math.hypot(Math.max(0, box.left - x, x - box.right), Math.max(0, box.top - y, y - box.bottom));
				const area = (box.right - box.left) * (box.bottom - box.top);
				if (distance > bestDistance || (distance === bestDistance && area >= bestArea)) continue;
				[best, bestDistance, bestArea] = [box, distance, area];
			}
			// Also of a file that is not the document's, such as the bibliography that BibTeX wrote.
			if (!best || (best.file < 0 && !best.marks.some((mark) => mark.file >= 0))) return null;
			let after: Mark | undefined;
			let before: Mark | undefined;
			for (const mark of best.marks) {
				if (mark.file < 0) continue;
				if (mark.x >= x) {
					if (!after || mark.x < after.x) after = mark;
				} else if (!before || mark.x >= before.x) before = mark;
			}
			const { file, line } = after ?? before ?? best;
			return { path: paths[file]!, line };
		},
		locate(path, first, last, limit) {
			const file = paths.indexOf(path);
			if (file < 0) return [];
			const found: PageRect[] = [];
			const isIn = (item: { file: number; line: number }) => item.file === file && item.line >= first && item.line <= last;
			for (const [index, page] of pages.entries()) {
				for (const box of page?.boxes ?? []) {
					if (box.bottom <= box.top) continue;
					const spans: [number, number][] = [];
					const add = (left: number, right: number) => {
						const span = spans.at(-1);
						if (span?.[1] === left) span[1] = right;
						else if (right > left) spans.push([left, right]);
					};
					let from = box.left;
					for (const mark of box.marks) {
						if (isIn(mark) && mark.x > from) {
							for (const { left, right } of box.inner) {
								if (right <= from || left >= mark.x) continue;
								add(from, left);
								from = Math.max(from, right);
							}
							add(from, mark.x);
						}
						from = mark.x;
					}
					if (box.marks.length === 0 && box.inner.length === 0 && isIn(box)) spans.push([box.left, box.right]);
					for (const [left, right] of spans) {
						if (right - left < 0.5) continue;
						// A box comes before those in it, which say the same again.
						if (
							found.some(
								(rect) =>
									rect.page === index &&
									rect.x <= left &&
									rect.x + rect.width >= right &&
									rect.y <= box.top &&
									rect.y + rect.height >= box.bottom,
							)
						)
							continue;
						const same = found.find((rect) => rect.page === index && rect.x === left && rect.y === box.top);
						if (same) {
							same.width = Math.max(same.width, right - left);
							same.height = Math.max(same.height, box.bottom - box.top);
							continue;
						}
						found.push({ page: index, x: left, y: box.top, width: right - left, height: box.bottom - box.top });
						if (found.length >= limit) return found;
					}
				}
			}
			return found;
		},
	};
}
