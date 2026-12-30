/** What Typst and web documents share: reading and editing plain source text on behalf of an agent. */
import {
	type AgentOp,
	type AssetRef,
	DocumentError,
	findUnique,
	normalizeNewlines,
	type ReadRequest,
	type ReadResult,
	replaceText,
} from "@pika/documents";
import type * as Y from "yjs";

/**
 * The text of an imported file: UTF-8 without a byte order mark, with "\n" as line end, and otherwise unchanged.
 * Another encoding is refused, because guessing would store wrong characters.
 */
export function decodeSource(bytes: Uint8Array, name: string): string {
	try {
		return normalizeNewlines(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		throw new DocumentError("invalid_request", `${name} is not a UTF-8 text file. Save it as UTF-8 and try again.`);
	}
}

/** Puts imported content in the place of everything in a text, such as the first content of a new document. */
export function replaceAll(text: Y.Text, source: string): void {
	text.delete(0, text.length);
	text.insert(0, normalizeNewlines(source));
}

/** A short fingerprint of a content, given out by `read` and accepted as `base`. It detects change, nothing more. */
export function revisionOf(content: string): string {
	let a = 0x811c9dc5;
	let b = 0x1b873593;
	for (let i = 0; i < content.length; i++) {
		const code = content.charCodeAt(i);
		a = Math.imul(a ^ code, 0x01000193);
		b = Math.imul(b ^ code, 0x85ebca6b) + i;
	}
	return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

const encoder = new TextEncoder();

/** One page of a long answer, cut after a line where possible and never inside a character. */
export function readPage(content: string, { cursor, maxBytes }: ReadRequest): ReadResult {
	const from = cursor === undefined ? 0 : Number(cursor);
	if (!Number.isInteger(from) || from < 0 || from > content.length) {
		throw new DocumentError("invalid_request", `The cursor "${cursor}" is not from an earlier read`);
	}
	const target = new Uint8Array(Math.max(4, maxBytes));
	const rest = content.slice(from, from + target.length);
	let read = encoder.encodeInto(rest, target).read;
	if (from + read >= content.length) return { content: content.slice(from) };
	const line = rest.lastIndexOf("\n", read - 1);
	if (line > 0) read = line + 1;
	return { content: rest.slice(0, read), next: String(from + read) };
}

export function stringField(op: AgentOp, name: string): string {
	const value = op[name];
	if (typeof value !== "string") throw new DocumentError("invalid_operation", `${op.op} needs the text field "${name}"`);
	return normalizeNewlines(value);
}

/** The offsets of the lines `first` to `last`, counted from 1, without the last line end. */
export function lineRange(content: string, first: number, last: number): { from: number; to: number } | null {
	if (first < 1 || last < first) return null;
	let from = 0;
	for (let line = 1; line < first; line++) {
		from = content.indexOf("\n", from) + 1;
		if (from === 0) return null;
	}
	let to = from;
	for (let line = first; ; line++) {
		const end = content.indexOf("\n", to);
		if (end < 0) return line === last ? { from, to: content.length } : null;
		if (line === last) return { from, to: end };
		to = end + 1;
	}
}

export function lineOf(content: string, offset: number): number {
	let line = 1;
	for (let at = content.indexOf("\n"); at >= 0 && at < offset; at = content.indexOf("\n", at + 1)) line++;
	return line;
}

/** Above this many compared pairs of lines, a rewrite replaces the changed middle as one piece. */
const MAX_DIFF_CELLS = 4_000_000;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
/** Letters of scripts that separate words with spaces, matching `@pika/documents`'s `replaceText`. */
const WORD = /[0-9A-Za-z_\u00c0-\u052f]/;
const MAX_WORD = 64;

function splitsWord(text: string, at: number): boolean {
	if (at <= 0 || at >= text.length) return false;
	return isLowSurrogate(text.charCodeAt(at)) || (WORD.test(text[at - 1]!) && WORD.test(text[at]!));
}

/** Tight changed `[from, to)` span in `wantedText` between `oldMiddle` and `newMiddle` starting at `base`. */
function tightChangedRange(wantedText: string, base: number, oldMiddle: string, newMiddle: string): { from: number; to: number } {
	if (oldMiddle === newMiddle) return { from: 0, to: 0 };
	let start = 0;
	while (start < oldMiddle.length && start < newMiddle.length && oldMiddle[start] === newMiddle[start]) start++;
	for (let i = 0; i < MAX_WORD && (splitsWord(oldMiddle, start) || splitsWord(newMiddle, start)); i++) start--;
	if (start > 0 && (isLowSurrogate(oldMiddle.charCodeAt(start)) || isLowSurrogate(newMiddle.charCodeAt(start)))) start--;
	let end = 0;
	while (
		end < oldMiddle.length - start &&
		end < newMiddle.length - start &&
		oldMiddle[oldMiddle.length - 1 - end] === newMiddle[newMiddle.length - 1 - end]
	) {
		end++;
	}
	for (let i = 0; i < MAX_WORD && end > 0 && (splitsWord(oldMiddle, oldMiddle.length - end) || splitsWord(newMiddle, newMiddle.length - end)); i++) end--;
	if (
		end > 0 &&
		(isLowSurrogate(oldMiddle.charCodeAt(oldMiddle.length - end)) || isLowSurrogate(newMiddle.charCodeAt(newMiddle.length - end)))
	) {
		end--;
	}
	let from = base + start;
	const to = base + newMiddle.length - end;
	// Appending a new line to text without a trailing newline starts with the inserted `\n` at the end of the unchanged line; step onto the new line.
	if (from > 0 && wantedText[from - 1] !== "\n" && to > from + 1 && wantedText[from] === "\n") from++;
	return { from, to };
}

/** Turns the text into `next`, line by line, so that places in lines that stay keep their identity. Returns the tight changed span in the post-edit text. */
export function rewriteText(text: Y.Text, next: string): { from: number; to: number } {
	const wantedText = normalizeNewlines(next);
	const old = text.toString().split(/(?<=\n)/);
	const wanted = wantedText.split(/(?<=\n)/);
	let head = 0;
	while (head < old.length && head < wanted.length && old[head] === wanted[head]) head++;
	let tail = 0;
	while (tail < old.length - head && tail < wanted.length - head && old[old.length - 1 - tail] === wanted[wanted.length - 1 - tail]) tail++;
	const a = old.slice(head, old.length - tail);
	const b = wanted.slice(head, wanted.length - tail);
	const base = old.slice(0, head).join("").length;
	const oldMiddle = a.join("");
	const newMiddle = b.join("");
	const range = tightChangedRange(wantedText, base, oldMiddle, newMiddle);
	if (a.length * b.length > MAX_DIFF_CELLS) {
		replaceText(text, base, base + oldMiddle.length, newMiddle);
		return range;
	}
	const width = b.length + 1;
	const common = new Uint32Array((a.length + 1) * width);
	for (let i = a.length - 1; i >= 0; i--) {
		for (let j = b.length - 1; j >= 0; j--) {
			common[i * width + j] =
				a[i] === b[j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
		}
	}
	const edits: { from: number; to: number; content: string }[] = [];
	let [i, j, at] = [0, 0, base];
	while (i < a.length || j < b.length) {
		if (i < a.length && j < b.length && a[i] === b[j]) {
			at += a[i]!.length;
			i++;
			j++;
			continue;
		}
		const from = at;
		let content = "";
		while (i < a.length || j < b.length) {
			if (i < a.length && j < b.length && a[i] === b[j]) break;
			if (j >= b.length || (i < a.length && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) at += a[i++]!.length;
			else content += b[j++]!;
		}
		edits.push({ from, to: at, content });
	}
	for (const edit of edits.reverse()) replaceText(text, edit.from, edit.to, edit.content);
	return range;
}

export function checkBase(op: AgentOp, address: string, current: string): void {
	if (op.expected === undefined && op.base === undefined) {
		throw new DocumentError("expected_required", `${op.op} needs "base", the revision that read shows, or "expected"`, { address });
	}
	const matches = op.base === undefined ? normalizeNewlines(op.expected!) === current : op.base === revisionOf(current);
	if (!matches) {
		throw DocumentError.conflict(`${address} changed since it was read`, [
			{ address, expected: (op.base ?? op.expected!).slice(0, 2_000), current: current.slice(0, 8_000) },
		]);
	}
}

/** The text operations of both types. Returns the changed range, or null when `op` is not one of them. */
export function applyTextOp(text: Y.Text, op: AgentOp, area: { address: string; from: number; to: number }): { from: number; to: number } | null {
	const content = text.toString();
	switch (op.op) {
		case "replace": {
			if (typeof op.expected !== "string") throw new DocumentError("expected_required", 'replace needs "expected", the text to replace');
			const expected = normalizeNewlines(op.expected);
			const next = stringField(op, "content");
			const from = findUnique(content, expected, area);
			replaceText(text, from, from + expected.length, next);
			return { from, to: from + next.length };
		}
		case "insert": {
			const next = stringField(op, "content");
			if ((op.before === undefined) === (op.after === undefined)) {
				throw new DocumentError("invalid_operation", 'insert needs either "before" or "after", a text that occurs once');
			}
			const needle = stringField(op, op.before === undefined ? "after" : "before");
			const at = findUnique(content, needle, area) + (op.before === undefined ? needle.length : 0);
			text.insert(at, next);
			return { from: at, to: at + next.length };
		}
		case "rewrite": {
			const next = stringField(op, "content");
			checkBase(op, area.address, content);
			return rewriteText(text, next);
		}
		default:
			return null;
	}
}

/** The asset an operation names: the three values that `document_upload` returns. */
export function assetField(op: AgentOp): AssetRef {
	const { asset, mimeType, size } = op;
	if (typeof asset !== "string" || !/^[0-9a-f]{64}$/.test(asset) || typeof mimeType !== "string" || typeof size !== "number") {
		throw new DocumentError("invalid_operation", `${op.op} needs "asset", "mimeType" and "size" as document_upload returned them`);
	}
	return { id: asset, mimeType, size };
}
