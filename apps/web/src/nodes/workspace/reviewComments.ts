/** Pure line-level Diff Hunk Keep/Revert and Batched Inline Review Comments helpers (`docs/specs/DESIGN_SYSTEM.md`, "Conversations and the composer"). */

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
	if (text.length === 0) return { lines: [], trailingNewline: false, eol };
	const normalized = text.replace(/\r\n/g, "\n");
	const trailingNewline = normalized.endsWith("\n");
	return { lines: (trailingNewline ? normalized.slice(0, -1) : normalized).split("\n"), trailingNewline, eol };
}

const linesEqual = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((line, i) => line === b[i]);

function linesMatchAt(lines: readonly string[], startIdx: number, expected: readonly string[]): boolean {
	if (startIdx < 0 || startIdx + expected.length > lines.length) return false;
	for (let i = 0; i < expected.length; i += 1) if (lines[startIdx + i] !== expected[i]) return false;
	return true;
}

function myersDiff(a: readonly string[], b: readonly string[]): EditOp[] {
	const n = a.length;
	const m = b.length;
	if (n === 0 && m === 0) return [];
	if (n === 0) return Array.from({ length: m }, (_, newIdx): EditOp => ({ kind: "insert", newIdx }));
	if (m === 0) return Array.from({ length: n }, (_, oldIdx): EditOp => ({ kind: "delete", oldIdx }));

	const max = n + m;
	const maxD = Math.min(max, MAX_MYERS_EDIT_DISTANCE);
	const v = new Int32Array(2 * max + 1);
	const trace: Int32Array[] = [];
	let foundD = -1;

	for (let d = 0; d <= maxD; d += 1) {
		const snapshot = new Int32Array(2 * d + 1);
		for (let k = -d; k <= d; k += 2) {
			let x = k === -d || (k !== d && v[max + k - 1] < v[max + k + 1]) ? v[max + k + 1] : v[max + k - 1] + 1;
			let y = x - k;
			while (x < n && y < m && a[x] === b[y]) {
				x += 1;
				y += 1;
			}
			v[max + k] = x;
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
		return [
			...Array.from({ length: n }, (_, oldIdx): EditOp => ({ kind: "delete", oldIdx })),
			...Array.from({ length: m }, (_, newIdx): EditOp => ({ kind: "insert", newIdx })),
		];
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
		while (x > prevX && y > prevY) reversed.push({ kind: "equal", oldIdx: --x, newIdx: --y });
		reversed.push(x === prevX ? { kind: "insert", newIdx: --y } : { kind: "delete", oldIdx: --x });
	}
	while (x > 0 && y > 0) reversed.push({ kind: "equal", oldIdx: --x, newIdx: --y });
	return reversed.reverse();
}

export function computeDiffHunks(original: string, modified: string): DiffHunk[] {
	if (original === modified) return [];
	const oldAll = splitDocument(original).lines;
	const newAll = splitDocument(modified).lines;
	let prefixLen = 0;
	const minLen = Math.min(oldAll.length, newAll.length);
	while (prefixLen < minLen && oldAll[prefixLen] === newAll[prefixLen]) prefixLen += 1;
	let suffixLen = 0;
	while (suffixLen < minLen - prefixLen && oldAll[oldAll.length - 1 - suffixLen] === newAll[newAll.length - 1 - suffixLen]) suffixLen += 1;

	const oldMid = oldAll.slice(prefixLen, oldAll.length - suffixLen);
	const newMid = newAll.slice(prefixLen, newAll.length - suffixLen);
	if (oldMid.length === 0 && newMid.length === 0) return [];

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
		pendingOldStart = pendingNewStart = -1;
		pendingOldLines = [];
		pendingNewLines = [];
	};

	for (const op of myersDiff(oldMid, newMid)) {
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

export function revertSingleHunk(original: string, modified: string, hunk: DiffHunk): string {
	if (hunk.oldCount === 0 && hunk.newCount === 0) return modified;
	const origDoc = splitDocument(original);
	const modDoc = splitDocument(modified);
	let targetStart = hunk.newStart <= 0 ? 0 : Math.min(modDoc.lines.length, hunk.newStart - 1);
	let targetNewCount = hunk.newCount;
	let targetOldLines = hunk.oldLines;

	if (!linesMatchAt(modDoc.lines, targetStart, hunk.newLines) || hunk.newLines.length !== hunk.newCount) {
		const liveHunks = computeDiffHunks(original, modified);
		const matched =
			liveHunks.find((c) => c.id === hunk.id) ??
			liveHunks
				.filter((c) => linesEqual(c.oldLines, hunk.oldLines) && linesEqual(c.newLines, hunk.newLines))
				.sort((a, b) => Math.abs(a.newStart - hunk.newStart) - Math.abs(b.newStart - hunk.newStart))[0];
		if (!matched) return modified;
		targetStart = matched.newStart <= 0 ? 0 : Math.min(modDoc.lines.length, matched.newStart - 1);
		targetNewCount = matched.newCount;
		targetOldLines = matched.oldLines;
	}

	const nextLines = [...modDoc.lines.slice(0, targetStart), ...targetOldLines, ...modDoc.lines.slice(targetStart + targetNewCount)];
	if (linesEqual(nextLines, origDoc.lines)) return original;
	if (nextLines.length === 0) return "";
	const eol = modified.length > 0 ? modDoc.eol : origDoc.eol;
	const trailingNewline = modified.length > 0 ? modDoc.trailingNewline : origDoc.trailingNewline;
	return nextLines.join(eol) + (trailingNewline ? eol : "");
}

function chooseCodeFence(content: string): string {
	const matches = content.match(/`{3,}/g);
	if (!matches) return "```";
	return "`".repeat(Math.max(3, ...matches.map((run) => run.length + 1)));
}

function formatLineLabel(file: string, startLine: number, endLine: number): string {
	const start = Math.max(1, Math.trunc(startLine));
	const end = Math.max(start, Math.trunc(endLine));
	return end > start ? `Lines ${start}–${end} (\`${file}:${start}-${end}\`)` : `Line ${start} (\`${file}:${start}\`)`;
}

export function formatReviewCommentsPrompt(comments: readonly ReviewComment[]): string {
	const valid = comments.filter((c) => c.file.trim().length > 0 && c.text.trim().length > 0);
	if (valid.length === 0) return "";

	const byFile = new Map<string, ReviewComment[]>();
	for (const comment of valid) {
		const file = comment.file.trim();
		const list = byFile.get(file);
		if (list) list.push(comment);
		else byFile.set(file, [comment]);
	}

	const header =
		valid.length === 1
			? "Please address this inline review comment:"
			: byFile.size === 1
				? `Please address these ${valid.length} inline review comments:`
				: `Please address these ${valid.length} inline review comments across ${byFile.size} files:`;

	const sections = [header];
	for (const [file, list] of byFile) {
		const sorted = [...list].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine || a.createdAt - b.createdAt);
		const fileLines = [`### \`${file}\``];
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
