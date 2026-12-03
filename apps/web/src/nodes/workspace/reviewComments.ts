/**
 * Pure line-level Diff Hunk Keep/Revert and Batched Inline Review Comments helpers
 * (`docs/specs/DESIGN.workspace.v2.md` §4.2).
 */

export interface ReviewComment {
	id: string;
	file: string;
	startLine: number;
	endLine: number;
	snippet?: string;
	text: string;
	createdAt: number;
}

export interface DiffHunk {
	id: string;
	index: number;
	oldStart: number;
	oldCount: number;
	newStart: number;
	newCount: number;
	oldLines: string[];
	newLines: string[];
}

interface SplitDocument {
	lines: string[];
	trailingNewline: boolean;
	eol: "\n" | "\r\n";
}

type EditOp = { kind: "equal"; oldIdx: number; newIdx: number } | { kind: "delete"; oldIdx: number } | { kind: "insert"; newIdx: number };

const MAX_MYERS_EDIT_DISTANCE = 1500;

function splitDocument(text: string): SplitDocument {
	const eol: "\n" | "\r\n" = text.includes("\r\n") ? "\r\n" : "\n";
	if (text.length === 0) {
		return { lines: [], trailingNewline: false, eol };
	}
	const normalized = text.replace(/\r\n/g, "\n");
	const trailingNewline = normalized.endsWith("\n");
	const body = trailingNewline ? normalized.slice(0, -1) : normalized;
	const lines = body.split("\n");
	return { lines, trailingNewline, eol };
}

function linesEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function linesMatchAt(lines: readonly string[], startIdx: number, expected: readonly string[]): boolean {
	if (startIdx < 0 || startIdx + expected.length > lines.length) return false;
	for (let i = 0; i < expected.length; i += 1) {
		if (lines[startIdx + i] !== expected[i]) return false;
	}
	return true;
}

/**
 * Deterministic Myers O((N+M)D) minimal edit script on trimmed slices `a` and `b`.
 * Falls back cleanly to a single block replacement if edit distance exceeds `MAX_MYERS_EDIT_DISTANCE`.
 */
function myersDiff(a: readonly string[], b: readonly string[]): EditOp[] {
	const n = a.length;
	const m = b.length;
	if (n === 0 && m === 0) return [];
	if (n === 0) {
		return Array.from({ length: m }, (_, newIdx): EditOp => ({ kind: "insert", newIdx }));
	}
	if (m === 0) {
		return Array.from({ length: n }, (_, oldIdx): EditOp => ({ kind: "delete", oldIdx }));
	}

	const max = n + m;
	const maxD = Math.min(max, MAX_MYERS_EDIT_DISTANCE);
	const offset = max;
	const v = new Int32Array(2 * max + 1);
	const trace: Int32Array[] = [];
	let foundD = -1;

	for (let d = 0; d <= maxD; d += 1) {
		const snapshot = new Int32Array(2 * d + 1);
		for (let k = -d; k <= d; k += 2) {
			let x: number;
			if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
				x = v[offset + k + 1];
			} else {
				x = v[offset + k - 1] + 1;
			}
			let y = x - k;
			while (x < n && y < m && a[x] === b[y]) {
				x += 1;
				y += 1;
			}
			v[offset + k] = x;
			snapshot[k + d] = x;
			if (x === n && y === m) {
				foundD = d;
				break;
			}
		}
		trace.push(snapshot);
		if (foundD >= 0) break;
	}

	if (foundD < 0) {
		const fallback: EditOp[] = [];
		for (let oldIdx = 0; oldIdx < n; oldIdx += 1) fallback.push({ kind: "delete", oldIdx });
		for (let newIdx = 0; newIdx < m; newIdx += 1) fallback.push({ kind: "insert", newIdx });
		return fallback;
	}

	const reversed: EditOp[] = [];
	let x = n;
	let y = m;

	for (let d = foundD; d > 0; d -= 1) {
		const prevV = trace[d - 1];
		const k = x - y;
		const prevK = k === -d || (k !== d && prevV[k - 1 + (d - 1)] < prevV[k + 1 + (d - 1)]) ? k + 1 : k - 1;
		const prevX = prevV[prevK + (d - 1)];
		const prevY = prevX - prevK;

		while (x > prevX && y > prevY) {
			x -= 1;
			y -= 1;
			reversed.push({ kind: "equal", oldIdx: x, newIdx: y });
		}

		if (x === prevX) {
			y -= 1;
			reversed.push({ kind: "insert", newIdx: y });
		} else {
			x -= 1;
			reversed.push({ kind: "delete", oldIdx: x });
		}
	}

	while (x > 0 && y > 0) {
		x -= 1;
		y -= 1;
		reversed.push({ kind: "equal", oldIdx: x, newIdx: y });
	}

	reversed.reverse();
	return reversed;
}

/**
 * Computes deterministic minimal line-level diff hunks between `original` and `modified`.
 * Line numbers (`oldStart`, `newStart`) are 1-based anchor positions (matching Monaco line numbers).
 */
export function computeDiffHunks(original: string, modified: string): DiffHunk[] {
	if (original === modified) return [];

	const origDoc = splitDocument(original);
	const modDoc = splitDocument(modified);
	const oldAll = origDoc.lines;
	const newAll = modDoc.lines;

	// Trim matching prefix and suffix lines so large files with small edits diff instantaneously.
	let prefixLen = 0;
	const minLen = Math.min(oldAll.length, newAll.length);
	while (prefixLen < minLen && oldAll[prefixLen] === newAll[prefixLen]) {
		prefixLen += 1;
	}

	let suffixLen = 0;
	while (suffixLen < minLen - prefixLen && oldAll[oldAll.length - 1 - suffixLen] === newAll[newAll.length - 1 - suffixLen]) {
		suffixLen += 1;
	}

	const oldMid = oldAll.slice(prefixLen, oldAll.length - suffixLen);
	const newMid = newAll.slice(prefixLen, newAll.length - suffixLen);
	if (oldMid.length === 0 && newMid.length === 0) return [];

	const ops = myersDiff(oldMid, newMid);
	const hunks: DiffHunk[] = [];

	let curOldPos = prefixLen;
	let curNewPos = prefixLen;
	let pendingOldStart = -1;
	let pendingNewStart = -1;
	let pendingOldLines: string[] = [];
	let pendingNewLines: string[] = [];

	const flush = () => {
		if (pendingOldLines.length === 0 && pendingNewLines.length === 0) return;
		const index = hunks.length;
		const oldStart = pendingOldStart + 1;
		const oldCount = pendingOldLines.length;
		const newStart = pendingNewStart + 1;
		const newCount = pendingNewLines.length;
		hunks.push({
			id: `hunk-${index}-${oldStart}-${oldCount}-${newStart}-${newCount}`,
			index,
			oldStart,
			oldCount,
			newStart,
			newCount,
			oldLines: pendingOldLines,
			newLines: pendingNewLines,
		});
		pendingOldStart = -1;
		pendingNewStart = -1;
		pendingOldLines = [];
		pendingNewLines = [];
	};

	for (const op of ops) {
		if (op.kind === "equal") {
			flush();
			curOldPos += 1;
			curNewPos += 1;
			continue;
		}
		if (pendingOldStart < 0) {
			pendingOldStart = curOldPos;
			pendingNewStart = curNewPos;
		}
		if (op.kind === "delete") {
			pendingOldLines.push(oldMid[op.oldIdx]);
			curOldPos += 1;
		} else {
			pendingNewLines.push(newMid[op.newIdx]);
			curNewPos += 1;
		}
	}
	flush();

	return hunks;
}

/**
 * Reverts a single `DiffHunk` back to its `original` lines while preserving all other hunks in `modified`.
 */
export function revertSingleHunk(original: string, modified: string, hunk: DiffHunk): string {
	if (hunk.oldCount === 0 && hunk.newCount === 0) return modified;

	const origDoc = splitDocument(original);
	const modDoc = splitDocument(modified);

	let targetStart = hunk.newStart <= 0 ? 0 : Math.min(modDoc.lines.length, hunk.newStart - 1);
	let targetNewCount = hunk.newCount;
	let targetOldLines = hunk.oldLines;

	if (!linesMatchAt(modDoc.lines, targetStart, hunk.newLines) || hunk.newLines.length !== hunk.newCount) {
		// Fallback: locate the matching live hunk if sibling hunks shifted line numbers.
		const liveHunks = computeDiffHunks(original, modified);
		const matched =
			liveHunks.find((candidate) => candidate.id === hunk.id) ??
			liveHunks
				.filter((candidate) => linesEqual(candidate.oldLines, hunk.oldLines) && linesEqual(candidate.newLines, hunk.newLines))
				.sort((a, b) => Math.abs(a.newStart - hunk.newStart) - Math.abs(b.newStart - hunk.newStart))[0];
		if (!matched) return modified;
		targetStart = matched.newStart <= 0 ? 0 : Math.min(modDoc.lines.length, matched.newStart - 1);
		targetNewCount = matched.newCount;
		targetOldLines = matched.oldLines;
	}

	const nextLines = [...modDoc.lines.slice(0, targetStart), ...targetOldLines, ...modDoc.lines.slice(targetStart + targetNewCount)];

	if (linesEqual(nextLines, origDoc.lines)) {
		return original;
	}
	if (nextLines.length === 0) {
		return "";
	}

	const eol = modified.length > 0 ? modDoc.eol : origDoc.eol;
	const trailingNewline = modified.length > 0 ? modDoc.trailingNewline : origDoc.trailingNewline;
	return nextLines.join(eol) + (trailingNewline ? eol : "");
}

function chooseCodeFence(content: string): string {
	const matches = content.match(/`{3,}/g);
	if (!matches) return "```";
	let longest = 3;
	for (const run of matches) {
		if (run.length >= longest) longest = run.length + 1;
	}
	return "`".repeat(longest);
}

function formatLineLabel(file: string, startLine: number, endLine: number): string {
	const start = Math.max(1, Math.trunc(startLine));
	const end = Math.max(start, Math.trunc(endLine));
	if (end > start) {
		return `Lines ${start}–${end} (\`${file}:${start}-${end}\`)`;
	}
	return `Line ${start} (\`${file}:${start}\`)`;
}

/**
 * Formats 1..N batched inline review comments across 1..N files into one crisp, structured prompt
 * for the bound Agent. Returns `""` when there are no comments with non-empty text.
 */
export function formatReviewCommentsPrompt(comments: readonly ReviewComment[]): string {
	const valid = comments.filter((c) => c.file.trim().length > 0 && c.text.trim().length > 0);
	if (valid.length === 0) return "";

	// Group by file preserving first-seen order; sort comments within each file top-to-bottom.
	const byFile = new Map<string, ReviewComment[]>();
	for (const comment of valid) {
		const file = comment.file.trim();
		const list = byFile.get(file);
		if (list) list.push(comment);
		else byFile.set(file, [comment]);
	}

	const fileCount = byFile.size;
	const commentCount = valid.length;
	const header =
		commentCount === 1
			? "Please address this inline review comment:"
			: fileCount === 1
				? `Please address these ${commentCount} inline review comments:`
				: `Please address these ${commentCount} inline review comments across ${fileCount} files:`;

	const sections: string[] = [header];

	for (const [file, list] of byFile) {
		const sorted = [...list].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine || a.createdAt - b.createdAt);
		const fileLines: string[] = [`### \`${file}\``];

		sorted.forEach((comment, idx) => {
			const loc = formatLineLabel(file, comment.startLine, comment.endLine);
			const body = comment.text.trim();
			const snippet = comment.snippet?.replace(/\r\n?/g, "\n").trim();

			if (snippet) {
				const fence = chooseCodeFence(snippet);
				fileLines.push(`${idx + 1}. **${loc}**\n${fence}\n${snippet}\n${fence}\n${body}`);
			} else {
				fileLines.push(`${idx + 1}. **${loc}**\n${body}`);
			}
		});

		sections.push(fileLines.join("\n\n"));
	}

	return sections.join("\n\n");
}
