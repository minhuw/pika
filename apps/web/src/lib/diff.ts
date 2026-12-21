export interface DiffLine {
	kind: "context" | "add" | "del";
	text: string;
}

/** Max half-edit-distance searched by linear-space Myers before falling back to delete-then-add for a subrange. */
const MAX_MYERS_HALF_D = 2048;

function splitLines(text: string): string[] {
	if (text === "") return [];
	const lines = text.split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	return lines;
}

interface MiddleSnake {
	x: number;
	y: number;
	u: number;
	v: number;
}

/**
 * Finds the middle snake of an optimal edit script between `a[aStart..aStart+n)` and `b[bStart..bStart+m)`
 * in O((n + m) * D) time and O(maxD) space (Myers 1986 §4b). Returns `null` if edit distance exceeds `2 * maxD`.
 */
function findMiddleSnake(
	a: readonly string[],
	aStart: number,
	n: number,
	b: readonly string[],
	bStart: number,
	m: number,
	vf: Int32Array,
	vb: Int32Array,
	offset: number,
	maxD: number,
): MiddleSnake | null {
	const delta = n - m;
	const odd = (delta & 1) !== 0;

	vf[offset + 1] = 0;
	vb[offset + 1] = 0;

	for (let d = 0; d <= maxD; d++) {
		// Forward search along diagonals k in [-d, d] step 2.
		for (let k = -d; k <= d; k += 2) {
			let x: number;
			if (k === -d || (k !== d && vf[offset + k - 1]! < vf[offset + k + 1]!)) {
				x = vf[offset + k + 1]!;
			} else {
				x = vf[offset + k - 1]! + 1;
			}
			let y = x - k;
			const x0 = x;
			const y0 = y;
			while (x < n && y < m && a[aStart + x] === b[bStart + y]) {
				x++;
				y++;
			}
			vf[offset + k] = x;

			if (odd && k >= delta - (d - 1) && k <= delta + (d - 1)) {
				const revK = delta - k;
				if (x + vb[offset + revK]! >= n) {
					return { x: x0, y: y0, u: x, v: y };
				}
			}
		}

		// Reverse search along reversed diagonals c in [-d, d] step 2 (c = delta - k).
		for (let c = -d; c <= d; c += 2) {
			let rx: number;
			if (c === -d || (c !== d && vb[offset + c - 1]! < vb[offset + c + 1]!)) {
				rx = vb[offset + c + 1]!;
			} else {
				rx = vb[offset + c - 1]! + 1;
			}
			let ry = rx - c;
			const rx0 = rx;
			const ry0 = ry;
			while (rx < n && ry < m && a[aStart + n - 1 - rx] === b[bStart + m - 1 - ry]) {
				rx++;
				ry++;
			}
			vb[offset + c] = rx;

			if (!odd && c >= delta - d && c <= delta + d) {
				const fwdK = delta - c;
				if (vf[offset + fwdK]! + rx >= n) {
					return { x: n - rx, y: m - ry, u: n - rx0, v: m - ry0 };
				}
			}
		}
	}
	return null;
}

function myersRecurse(
	a: readonly string[],
	aStart: number,
	aEnd: number,
	b: readonly string[],
	bStart: number,
	bEnd: number,
	vf: Int32Array,
	vb: Int32Array,
	offset: number,
	out: DiffLine[],
): void {
	// Trim common prefix.
	let prefix = 0;
	while (aStart + prefix < aEnd && bStart + prefix < bEnd && a[aStart + prefix] === b[bStart + prefix]) {
		out.push({ kind: "context", text: a[aStart + prefix]! });
		prefix++;
	}
	aStart += prefix;
	bStart += prefix;

	// Trim common suffix (collected after middle).
	let suffix = 0;
	while (aEnd - suffix > aStart && bEnd - suffix > bStart && a[aEnd - 1 - suffix] === b[bEnd - 1 - suffix]) {
		suffix++;
	}
	const midAEnd = aEnd - suffix;
	const midBEnd = bEnd - suffix;
	const n = midAEnd - aStart;
	const m = midBEnd - bStart;

	if (n === 0) {
		for (let j = bStart; j < midBEnd; j++) out.push({ kind: "add", text: b[j]! });
	} else if (m === 0) {
		for (let i = aStart; i < midAEnd; i++) out.push({ kind: "del", text: a[i]! });
	} else {
		const maxD = Math.min(Math.ceil((n + m) / 2), offset - 1);
		const snake = findMiddleSnake(a, aStart, n, b, bStart, m, vf, vb, offset, maxD);
		if (
			!snake ||
			(snake.x === 0 && snake.y === 0 && snake.u === 0 && snake.v === 0) ||
			(snake.x === n && snake.y === m && snake.u === n && snake.v === m)
		) {
			for (let i = aStart; i < midAEnd; i++) out.push({ kind: "del", text: a[i]! });
			for (let j = bStart; j < midBEnd; j++) out.push({ kind: "add", text: b[j]! });
		} else {
			myersRecurse(a, aStart, aStart + snake.x, b, bStart, bStart + snake.y, vf, vb, offset, out);
			for (let i = snake.x; i < snake.u; i++) out.push({ kind: "context", text: a[aStart + i]! });
			myersRecurse(a, aStart + snake.u, midAEnd, b, bStart + snake.v, midBEnd, vf, vb, offset, out);
		}
	}

	for (let k = suffix - 1; k >= 0; k--) {
		out.push({ kind: "context", text: a[aEnd - 1 - k]! });
	}
}

/** Line diff of two texts by linear-space Myers O((N+M)D) algorithm; pathological edits fall back cleanly to delete-then-add. */
export function diffLines(oldText: string, newText: string): DiffLine[] {
	if (oldText === newText) {
		const lines = splitLines(oldText);
		return lines.map((text) => ({ kind: "context", text }));
	}
	const a = splitLines(oldText);
	const b = splitLines(newText);

	let prefix = 0;
	while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
	let suffix = 0;
	while (
		suffix < a.length - prefix &&
		suffix < b.length - prefix &&
		a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
	) {
		suffix++;
	}

	const out: DiffLine[] = [];
	for (let i = 0; i < prefix; i++) out.push({ kind: "context", text: a[i]! });

	const midAStart = prefix;
	const midAEnd = a.length - suffix;
	const midBStart = prefix;
	const midBEnd = b.length - suffix;
	const n = midAEnd - midAStart;
	const m = midBEnd - midBStart;

	if (n === 0) {
		for (let j = midBStart; j < midBEnd; j++) out.push({ kind: "add", text: b[j]! });
	} else if (m === 0) {
		for (let i = midAStart; i < midAEnd; i++) out.push({ kind: "del", text: a[i]! });
	} else {
		const maxD = Math.min(Math.ceil((n + m) / 2), MAX_MYERS_HALF_D);
		const offset = maxD + 1;
		const size = 2 * offset + 1;
		const vf = new Int32Array(size);
		const vb = new Int32Array(size);
		myersRecurse(a, midAStart, midAEnd, b, midBStart, midBEnd, vf, vb, offset, out);
	}

	for (let i = a.length - suffix; i < a.length; i++) out.push({ kind: "context", text: a[i]! });
	return out;
}

/** Counts added and removed lines from an already-computed `DiffLine[]` without re-diffing. */
export function summarizeDiffLines(lines: readonly DiffLine[]): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of lines) {
		if (line.kind === "add") added += 1;
		else if (line.kind === "del") removed += 1;
	}
	return { added, removed };
}

/** Collapses an already-computed `DiffLine[]` to `context` lines around each change. */
export function unifiedDiffFromLines(lines: readonly DiffLine[], context = 3): DiffLine[] {
	const keep = new Uint8Array(lines.length);
	for (let index = 0; index < lines.length; index++) {
		if (lines[index]!.kind === "context") continue;
		const start = Math.max(0, index - context);
		const end = Math.min(lines.length - 1, index + context);
		for (let k = start; k <= end; k++) keep[k] = 1;
	}
	const out: DiffLine[] = [];
	let skipped = 0;
	for (let index = 0; index < lines.length; index++) {
		if (keep[index]) {
			if (skipped) out.push({ kind: "context", text: `⋯ ${skipped} unchanged line${skipped === 1 ? "" : "s"}` });
			skipped = 0;
			out.push(lines[index]!);
		} else {
			skipped++;
		}
	}
	if (skipped && out.length) out.push({ kind: "context", text: `⋯ ${skipped} unchanged line${skipped === 1 ? "" : "s"}` });
	return out;
}

/** Unified-diff text for one replacement, with `context` lines kept around each change. */
export function unifiedDiff(oldText: string, newText: string, context = 3): DiffLine[] {
	return unifiedDiffFromLines(diffLines(oldText, newText), context);
}
