/**
 * Fuzzy path matching for quick open, after fzy's scoring: the query's characters must appear in order; matches at
 * the start of a path segment or a word, and runs of consecutive matches, score high; gaps cost a little. A query
 * found within the base name ranks above one spread over directories.
 */

const GAP_LEADING = -0.005;
const GAP_TRAILING = -0.005;
const GAP_INNER = -0.01;
const CONSECUTIVE = 1.0;
const AFTER_SLASH = 0.9;
const AFTER_WORD = 0.8;
const CAPITAL = 0.7;
const AFTER_DOT = 0.6;
/** Added when the whole query lies within the base name, and again when it starts it. */
const IN_BASENAME = 1.5;
const MAX_PATH = 1_024;

// Reusable single-threaded DP scratch buffers (zero per-call Float64Array allocations across 50k paths).
const BONUS_BUF = new Float64Array(MAX_PATH);
const ROW_D_A = new Float64Array(MAX_PATH);
const ROW_D_B = new Float64Array(MAX_PATH);
const ROW_M_A = new Float64Array(MAX_PATH);
const ROW_M_B = new Float64Array(MAX_PATH);

function isUpper(code: number, ch: string): boolean {
	if (code < 128) return code >= 65 && code <= 90;
	return ch.toLowerCase() !== ch;
}

function isLowerOrNonUpper(code: number, ch: string): boolean {
	if (code < 128) return !(code >= 65 && code <= 90);
	return ch.toLowerCase() === ch;
}

function fillBonuses(path: string, length: number): void {
	let prevCode = 47; // "/"
	let prevChar = "/";
	for (let i = 0; i < length; i++) {
		const code = path.charCodeAt(i);
		const ch = code < 128 ? "" : path[i]!;
		BONUS_BUF[i] =
			prevCode === 47
				? AFTER_SLASH
				: prevCode === 45 || prevCode === 95 || prevCode === 32
					? AFTER_WORD
					: prevCode === 46
						? AFTER_DOT
						: isLowerOrNonUpper(prevCode, prevChar) && isUpper(code, ch)
							? CAPITAL
							: 0;
		prevCode = code;
		prevChar = ch;
	}
}

/** Whether `query`'s characters appear in `text` in order starting at `start` (both lower case). */
function subsequenceFrom(query: string, text: string, start: number): boolean {
	let at = start;
	for (let i = 0; i < query.length; i++) {
		at = text.indexOf(query[i]!, at);
		if (at < 0) return false;
		at++;
	}
	return true;
}

function scoreNormalized(q: string, path: string): number | undefined {
	const m = path.length;
	const n = q.length;
	if (n === 0) return 0;
	if (n > m || m > MAX_PATH) return undefined;
	const p = path.toLowerCase();
	if (p.length !== m || !subsequenceFrom(q, p, 0)) return undefined;

	fillBonuses(path, m);
	let prevD = ROW_D_A;
	let prevM = ROW_M_A;
	let currD = ROW_D_B;
	let currM = ROW_M_B;

	for (let i = 0; i < n; i++) {
		const qCode = q.charCodeAt(i);
		const gap = i === n - 1 ? GAP_TRAILING : GAP_INNER;
		let best = -Infinity;
		for (let j = 0; j < m; j++) {
			if (qCode === p.charCodeAt(j)) {
				let score = -Infinity;
				if (i === 0) score = j * GAP_LEADING + BONUS_BUF[j]!;
				else if (j > 0) score = Math.max(prevM[j - 1]! + BONUS_BUF[j]!, prevD[j - 1]! + CONSECUTIVE);
				currD[j] = score;
				best = Math.max(score, best + gap);
			} else {
				currD[j] = -Infinity;
				best += gap;
			}
			currM[j] = best;
		}
		const tmpD = prevD;
		prevD = currD;
		currD = tmpD;
		const tmpM = prevM;
		prevM = currM;
		currM = tmpM;
	}

	let score = prevM[m - 1]!;
	if (!Number.isFinite(score)) return undefined;
	const baseStart = p.lastIndexOf("/") + 1;
	if (subsequenceFrom(q, p, baseStart)) score += IN_BASENAME;
	if (p.startsWith(q, baseStart)) score += IN_BASENAME;
	return score;
}

/** The score of `path` for `query` (case-insensitive, spaces ignored), or undefined when it does not match. */
export function fuzzyScore(query: string, path: string): number | undefined {
	const q = query.replace(/\s+/g, "").toLowerCase();
	if (!q) return 0;
	return scoreNormalized(q, path);
}

export interface Ranked {
	path: string;
	score: number;
}

interface HeapItem {
	path: string;
	score: number;
	order: number;
}

/** Returns true when `a` ranks strictly ahead of `b` (higher score, then shorter path, then earlier index). */
function isBetterRanked(a: HeapItem, b: HeapItem): boolean {
	if (a.score !== b.score) return a.score > b.score;
	if (a.path.length !== b.path.length) return a.path.length < b.path.length;
	return a.order < b.order;
}

function heapSiftUp(heap: HeapItem[], index: number): void {
	let i = index;
	while (i > 0) {
		const parent = (i - 1) >> 1;
		// Min-heap ordered by worst item at index 0: keep the worse item higher in the tree.
		if (!isBetterRanked(heap[parent]!, heap[i]!)) break;
		const tmp = heap[parent]!;
		heap[parent] = heap[i]!;
		heap[i] = tmp;
		i = parent;
	}
}

function heapSiftDown(heap: HeapItem[], index: number): void {
	let i = index;
	const len = heap.length;
	for (;;) {
		const left = i * 2 + 1;
		const right = left + 1;
		let worst = i;
		if (left < len && isBetterRanked(heap[worst]!, heap[left]!)) worst = left;
		if (right < len && isBetterRanked(heap[worst]!, heap[right]!)) worst = right;
		if (worst === i) break;
		const tmp = heap[i]!;
		heap[i] = heap[worst]!;
		heap[worst] = tmp;
		i = worst;
	}
}

/** The best `limit` matches, best first; equal scores put the shorter path, then the earlier one, first. */
export function rankPaths(query: string, paths: readonly string[], limit = 50): Ranked[] {
	if (limit <= 0) return [];
	const q = query.replace(/\s+/g, "").toLowerCase();
	if (!q) return paths.slice(0, limit).map((path) => ({ path, score: 0 }));

	const heap: HeapItem[] = [];
	for (let order = 0; order < paths.length; order++) {
		const path = paths[order]!;
		const score = scoreNormalized(q, path);
		if (score === undefined) continue;
		if (heap.length < limit) {
			heap.push({ path, score, order });
			heapSiftUp(heap, heap.length - 1);
		} else {
			const candidate: HeapItem = { path, score, order };
			if (isBetterRanked(candidate, heap[0]!)) {
				heap[0] = candidate;
				heapSiftDown(heap, 0);
			}
		}
	}
	heap.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.order - b.order);
	return heap.map(({ path, score }) => ({ path, score }));
}
