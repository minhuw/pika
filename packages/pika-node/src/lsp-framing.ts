/**
 * Pure byte-level LSP framing, UTF-16 incremental document math, lone-surrogate-safe slicing,
 * BOM/EOL normalization (matching Monaco 0.57.0 `defaultEOL = LF`), and POSIX process-group probes
 * (RFC-011 §4.1.1, §4.1.3, §4.1.4).
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { LspContentChange, LspPosition, LspRange } from "@pika/protocol/protocol";

export const LSP_MAX_HEADER_BYTES = 8_192;
export const LSP_MAX_PARSE_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB
export const LSP_MAX_SKIP_BODY_BYTES = 128 * 1024 * 1024; // 128 MiB
export const LSP_FRAME_IDLE_TIMEOUT_MS = 10_000;
export const LSP_FRAME_MAX_DURATION_MS = 30_000;

const HEADER_CONTENT_LENGTH_RE = /^[1-9]\d{0,8}$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

export const sha256Hex = (data: string | Buffer): string =>
	createHash("sha256").update(data).digest("hex");

/** Truncates a UTF-8 display string to `<= maxBytes` without splitting multi-byte UTF-8 or surrogate pairs. */
export function truncateUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0 || text.length === 0) return "";
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const buf = Buffer.from(text, "utf8");
	let end = Math.min(buf.length, maxBytes);
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
	let out = buf.subarray(0, end).toString("utf8");
	// Avoid trailing replacement char from partial code point if any.
	while (out.length > 0 && Buffer.byteLength(out, "utf8") > maxBytes) {
		out = out.slice(0, -1);
	}
	return out;
}

/** Strips control characters, trims, and bounds to `<= maxUnits` UTF-16 units; returns `undefined` if blank. */
export function sanitizeOptionalLabel(raw: unknown, maxUnits = 64): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = raw.replace(CONTROL_CHARS_RE, " ").trim();
	if (cleaned.length === 0) return undefined;
	return cleaned.length <= maxUnits ? cleaned : cleaned.slice(0, maxUnits).trim() || undefined;
}

/** Clamps server trigger characters to `<= 32` entries each `<= 4` UTF-8 bytes. */
export function sanitizeTriggerChars(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string" || item.length === 0) continue;
		if (Buffer.byteLength(item, "utf8") > 4) continue;
		if (seen.has(item)) continue;
		seen.add(item);
		out.push(item);
		if (out.length >= 32) break;
	}
	return out.length > 0 ? out : undefined;
}

/**
 * Copies a UTF-16 substring into an independent flat string without retaining the parent V8 string
 * AND without corrupting lone UTF-16 surrogates (unlike `Buffer.from` which turns them into U+FFFD).
 */
export function copyFlatUtf16(src: string, start = 0, end = src.length): string {
	const s = Math.max(0, Math.min(src.length, start));
	const e = Math.max(s, Math.min(src.length, end));
	if (e <= s) return "";
	const len = e - s;
	const codes = new Array<number>(len);
	for (let i = 0; i < len; i++) {
		codes[i] = src.charCodeAt(s + i);
	}
	// Process in chunks to avoid call-stack limits on large copies.
	if (len <= 4_096) return String.fromCharCode(...codes);
	let out = "";
	for (let i = 0; i < len; i += 4_096) {
		out += String.fromCharCode(...codes.slice(i, i + 4_096));
	}
	return out;
}

/** Fatal UTF-8 + zero-NUL text check matching `files.ts:56-62`. */
export function decodeUtf8TextStrict(raw: Buffer): string | undefined {
	if (raw.includes(0)) return undefined;
	try {
		return UTF8_FATAL_DECODER.decode(raw);
	} catch {
		return undefined;
	}
}

/**
 * Strips at most ONE leading UTF-8 BOM and applies Monaco 0.57.0's exact `_getEOL` rule with
 * `defaultEOL` pinned to LF (`"\n"`), matching `apps/web/src/nodes/editor.ts` & `CodeEditor.tsx`.
 */
export function normalizeDiskTextForLsp(rawText: string): { hasLeadingBom: boolean; normalizedText: string; eol: "\n" | "\r\n" } {
	const hasLeadingBom = rawText.charCodeAt(0) === 0xfeff;
	const bodyText = hasLeadingBom ? rawText.slice(1) : rawText;
	let cr = 0;
	let lf = 0;
	let crlf = 0;
	for (let i = 0; i < bodyText.length; i++) {
		const ch = bodyText.charCodeAt(i);
		if (ch === 13) {
			if (i + 1 < bodyText.length && bodyText.charCodeAt(i + 1) === 10) {
				crlf += 1;
				i += 1;
			} else {
				cr += 1;
			}
		} else if (ch === 10) {
			lf += 1;
		}
	}
	const totalEOLCount = cr + lf + crlf;
	const totalCRCount = cr + crlf;
	const useCrlf = totalEOLCount > 0 && totalCRCount > totalEOLCount / 2;
	const eol: "\n" | "\r\n" = useCrlf ? "\r\n" : "\n";
	const needsReplace = useCrlf ? cr > 0 || lf > 0 : cr > 0 || crlf > 0;
	const normalizedText = needsReplace ? bodyText.replace(/\r\n|\r|\n/g, eol) : bodyText;
	return { hasLeadingBom, normalizedText, eol };
}

/** Computes line start offsets in UTF-16 code units for a normalized document string (`\n` or `\r\n`). */
export function computeLineStarts(text: string): number[] {
	const starts = [0];
	for (let i = 0; i < text.length; i++) {
		const ch = text.charCodeAt(i);
		if (ch === 13) {
			if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) i += 1;
			starts.push(i + 1);
		} else if (ch === 10) {
			starts.push(i + 1);
		}
	}
	return starts;
}

/** Returns `[start, endExclEol]` UTF-16 offsets for 0-based `line`. */
export function lineBoundsUtf16(text: string, lineStarts: readonly number[], line: number): { start: number; end: number } | undefined {
	if (!Number.isSafeInteger(line) || line < 0 || line >= lineStarts.length) return undefined;
	const start = lineStarts[line]!;
	let end = line + 1 < lineStarts.length ? lineStarts[line + 1]! : text.length;
	if (end > start && text.charCodeAt(end - 1) === 10) end--;
	if (end > start && text.charCodeAt(end - 1) === 13) end--;
	return { start, end };
}

/** Returns true if offset `idx` splits a UTF-16 surrogate pair in `text`. */
export function splitsSurrogatePair(text: string, idx: number): boolean {
	if (idx <= 0 || idx >= text.length) return false;
	const prev = text.charCodeAt(idx - 1);
	const next = text.charCodeAt(idx);
	return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

/** Converts a 0-based UTF-16 `LspPosition` into a string offset, rejecting out-of-bounds or surrogate-splitting positions. */
export function positionToOffsetUtf16(text: string, lineStarts: readonly number[], pos: LspPosition): number | undefined {
	const bounds = lineBoundsUtf16(text, lineStarts, pos.line);
	if (!bounds) return undefined;
	const lineLen = bounds.end - bounds.start;
	if (!Number.isSafeInteger(pos.character) || pos.character < 0 || pos.character > lineLen) return undefined;
	const offset = bounds.start + pos.character;
	if (splitsSurrogatePair(text, offset)) return undefined;
	return offset;
}

/** Compares two 0-based positions; returns `<0`, `0`, or `>0`. */
export function compareLspPos(a: LspPosition, b: LspPosition): number {
	return a.line !== b.line ? a.line - b.line : a.character - b.character;
}

/** Strictly projects any range into 4 plain finite numbers (never retaining raw parsed wire objects). */
export function projectRange4(range: LspRange): LspRange {
	return {
		start: { line: range.start.line, character: range.start.character },
		end: { line: range.end.line, character: range.end.character },
	};
}

/** Validates a range against `text` (non-reversed, in-bounds, non-surrogate-splitting) and returns `[startOff, endOff]`. */
export function validateRangeOffsetsUtf16(
	text: string,
	lineStarts: readonly number[],
	range: LspRange,
): { startOffset: number; endOffset: number } | undefined {
	if (compareLspPos(range.start, range.end) > 0) return undefined;
	const startOffset = positionToOffsetUtf16(text, lineStarts, range.start);
	const endOffset = positionToOffsetUtf16(text, lineStarts, range.end);
	if (startOffset === undefined || endOffset === undefined || startOffset > endOffset) return undefined;
	return { startOffset, endOffset };
}

/**
 * Applies sequential LSP `TextDocumentContentChangeEvent[]` incrementally (in order, just like LSP servers!),
 * enforcing non-reversed, in-bounds, non-surrogate-splitting UTF-16 coordinates on every change.
 */
export function applyIncrementalChangesUtf16(baseText: string, changes: readonly LspContentChange[]): string | undefined {
	let text = baseText;
	for (const change of changes) {
		const starts = computeLineStarts(text);
		const offsets = validateRangeOffsetsUtf16(text, starts, change.range);
		if (!offsets) return undefined;
		text = text.slice(0, offsets.startOffset) + change.text + text.slice(offsets.endOffset);
	}
	return text;
}

/** Validates a batch of non-overlapping single-file `TextEdit[]` ranges against `text`. */
export function validateDisjointEditsUtf16(
	text: string,
	edits: readonly { range: LspRange; newText: string }[],
): boolean {
	if (edits.length === 0) return false;
	const starts = computeLineStarts(text);
	const spans: Array<{ start: number; end: number }> = [];
	for (const edit of edits) {
		const off = validateRangeOffsetsUtf16(text, starts, edit.range);
		if (!off) return false;
		spans.push({ start: off.startOffset, end: off.endOffset });
	}
	spans.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));
	for (let i = 1; i < spans.length; i++) {
		if (spans[i]!.start < spans[i - 1]!.end) return false;
	}
	return true;
}

const SINGLE_LINE_IDENT_RE = /^[A-Za-z0-9_$]*$/;

/** True when an incremental change stays on one line and only inserts/deletes identifier characters. */
export function isSingleLineIdentChange(change: LspContentChange): boolean {
	if (change.range.start.line !== change.range.end.line) return false;
	if (change.text.includes("\n") || change.text.includes("\r")) return false;
	return SINGLE_LINE_IDENT_RE.test(change.text);
}

/** Frames an LSP JSON-RPC payload with exact `Content-Length: <utf8Bytes>\r\n\r\n<body>`. */
export function encodeLspFrame(message: object): Buffer {
	const body = Buffer.from(JSON.stringify(message), "utf8");
	const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
	return Buffer.concat([header, body]);
}

export interface LspFrameParserCallbacks {
	onMessage: (message: unknown, bodyBytes: number) => void;
	onSkippedOversized: (bodyBytes: number) => void;
	onProtocolError: (reason: string) => void;
}

export interface LspFrameParserOptions {
	idleTimeoutMs?: number;
	maxFrameDurationMs?: number;
	maxHeaderBytes?: number;
	maxParseBodyBytes?: number;
	maxSkipBodyBytes?: number;
}

/**
 * Strict byte-level LSP `Content-Length` stdio stream parser (RFC-011 §4.1.4 #4):
 * - Header block `<= 8,192` B inclusive of delimiter (`8,188` pre-delim for `\r\n\r\n`, `8,190` for `\n\n`).
 * - Rejects duplicate `Content-Length`, invalid/zero lengths, and lengths `> 128 MiB`.
 * - Parses `1 .. 4 MiB` bodies normally; skips `(4 MiB .. 128 MiB]` bodies in O(1) memory (`onSkippedOversized`).
 * - Dual deadlines (`10 s` per-byte idle, `30 s` absolute frame duration) armed STRICTLY on byte 1 of a frame
 *   and cleared cleanly on frame completion (so idle servers survive arbitrarily long between frames!).
 */
export class LspFrameParser {
	#callbacks: LspFrameParserCallbacks;
	#idleTimeoutMs: number;
	#maxFrameDurationMs: number;
	#maxHeaderBytes: number;
	#maxParseBodyBytes: number;
	#maxSkipBodyBytes: number;

	#mode: "header" | "body" | "skip" = "header";
	#headerBuf: Buffer = Buffer.alloc(0);
	#bodyChunks: Buffer[] = [];
	#bodyReceived = 0;
	#bodyExpected = 0;
	#frameActive = false;
	#idleTimer: NodeJS.Timeout | undefined;
	#maxTimer: NodeJS.Timeout | undefined;
	#failed = false;

	constructor(callbacks: LspFrameParserCallbacks, options: LspFrameParserOptions = {}) {
		this.#callbacks = callbacks;
		this.#idleTimeoutMs = options.idleTimeoutMs ?? LSP_FRAME_IDLE_TIMEOUT_MS;
		this.#maxFrameDurationMs = options.maxFrameDurationMs ?? LSP_FRAME_MAX_DURATION_MS;
		this.#maxHeaderBytes = options.maxHeaderBytes ?? LSP_MAX_HEADER_BYTES;
		this.#maxParseBodyBytes = options.maxParseBodyBytes ?? LSP_MAX_PARSE_BODY_BYTES;
		this.#maxSkipBodyBytes = options.maxSkipBodyBytes ?? LSP_MAX_SKIP_BODY_BYTES;
	}

	dispose(): void {
		this.#clearTimers();
		this.#failed = true;
		this.#headerBuf = Buffer.alloc(0);
		this.#bodyChunks = [];
	}

	push(chunk: Buffer): void {
		if (this.#failed || chunk.length === 0) return;
		let offset = 0;

		while (offset < chunk.length && !this.#failed) {
			if (!this.#frameActive) {
				this.#armFrameTimers();
			} else {
				this.#refreshIdleTimer();
			}

			if (this.#mode === "header") {
				const remaining = chunk.subarray(offset);
				const combined = this.#headerBuf.length > 0 ? Buffer.concat([this.#headerBuf, remaining]) : remaining;
				const delim = this.#findHeaderDelimiter(combined);
				if (!delim) {
					if (combined.length > this.#maxHeaderBytes) {
						this.#fail(`LSP header exceeds ${this.#maxHeaderBytes} bytes`);
						return;
					}
					this.#headerBuf = combined.length === remaining.length ? Buffer.from(remaining) : combined;
					return;
				}
				const totalHeaderBytes = delim.index + delim.length;
				if (totalHeaderBytes > this.#maxHeaderBytes) {
					this.#fail(`LSP header exceeds ${this.#maxHeaderBytes} bytes`);
					return;
				}
				const headerText = combined.subarray(0, delim.index).toString("latin1");
				const consumedFromChunk = totalHeaderBytes - this.#headerBuf.length;
				this.#headerBuf = Buffer.alloc(0);
				offset += consumedFromChunk;

				const contentLength = this.#parseContentLength(headerText);
				if (contentLength === undefined) {
					this.#fail("invalid or duplicate Content-Length header");
					return;
				}
				if (contentLength > this.#maxSkipBodyBytes) {
					this.#fail(`Content-Length ${contentLength} exceeds ${this.#maxSkipBodyBytes} bytes`);
					return;
				}
				this.#bodyExpected = contentLength;
				this.#bodyReceived = 0;
				this.#bodyChunks = [];
				this.#mode = contentLength > this.#maxParseBodyBytes ? "skip" : "body";
				continue;
			}

			const needed = this.#bodyExpected - this.#bodyReceived;
			const take = Math.min(needed, chunk.length - offset);
			if (this.#mode === "body") {
				this.#bodyChunks.push(Buffer.from(chunk.subarray(offset, offset + take)));
			}
			this.#bodyReceived += take;
			offset += take;

			if (this.#bodyReceived === this.#bodyExpected) {
				const expected = this.#bodyExpected;
				const wasSkip = this.#mode === "skip";
				const payload = wasSkip
					? undefined
					: this.#bodyChunks.length === 1
						? this.#bodyChunks[0]!
						: Buffer.concat(this.#bodyChunks, expected);
				this.#mode = "header";
				this.#bodyChunks = [];
				this.#bodyReceived = 0;
				this.#bodyExpected = 0;
				this.#clearTimers();

				if (wasSkip) {
					this.#callbacks.onSkippedOversized(expected);
				} else {
					let parsed: unknown;
					try {
						parsed = JSON.parse(payload!.toString("utf8"));
					} catch {
						this.#fail("malformed JSON-RPC body");
						return;
					}
					this.#callbacks.onMessage(parsed, expected);
				}
			}
		}
	}

	#findHeaderDelimiter(buf: Buffer): { index: number; length: number } | undefined {
		const crlf = buf.indexOf("\r\n\r\n");
		const lf = buf.indexOf("\n\n");
		if (crlf >= 0 && (lf < 0 || crlf < lf)) return { index: crlf, length: 4 };
		if (lf >= 0) return { index: lf, length: 2 };
		return undefined;
	}

	#parseContentLength(headerText: string): number | undefined {
		let found: number | undefined;
		for (const rawLine of headerText.split(/\r?\n/)) {
			if (rawLine.length === 0) continue;
			const colon = rawLine.indexOf(":");
			if (colon <= 0) return undefined;
			const name = rawLine.slice(0, colon).trim().toLowerCase();
			const val = rawLine.slice(colon + 1).trim();
			if (name === "content-length") {
				if (found !== undefined) return undefined; // duplicate Content-Length!
				if (!HEADER_CONTENT_LENGTH_RE.test(val)) return undefined;
				found = Number.parseInt(val, 10);
			}
		}
		return found;
	}

	#armFrameTimers(): void {
		this.#frameActive = true;
		this.#refreshIdleTimer();
		this.#maxTimer = setTimeout(() => {
			this.#fail(`LSP frame exceeded max duration (${this.#maxFrameDurationMs} ms)`);
		}, this.#maxFrameDurationMs);
		this.#maxTimer.unref?.();
	}

	#refreshIdleTimer(): void {
		if (this.#idleTimer) clearTimeout(this.#idleTimer);
		this.#idleTimer = setTimeout(() => {
			this.#fail(`LSP frame idle timeout (${this.#idleTimeoutMs} ms)`);
		}, this.#idleTimeoutMs);
		this.#idleTimer.unref?.();
	}

	#clearTimers(): void {
		this.#frameActive = false;
		if (this.#idleTimer) {
			clearTimeout(this.#idleTimer);
			this.#idleTimer = undefined;
		}
		if (this.#maxTimer) {
			clearTimeout(this.#maxTimer);
			this.#maxTimer = undefined;
		}
	}

	#fail(reason: string): void {
		if (this.#failed) return;
		this.#failed = true;
		this.#clearTimers();
		this.#headerBuf = Buffer.alloc(0);
		this.#bodyChunks = [];
		this.#callbacks.onProtocolError(reason);
	}
}

// ---------------------------------------------------------------------------------------------------------------
// POSIX process-group liveness (non-zombie) & `-pgid` group RSS sampling

function killGroupExists(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/**
 * Checks whether POSIX process group `pgid` has at least one live non-zombie process.
 * Matches `lsp-watchdog.mjs`'s exact fail-closed semantics: treats zombie-only groups as dead
 * ONLY when `members.length > 0 && members.every(Z/X)`, and fails closed (`true`) on probe timeout/error.
 */
export async function groupAliveNonZombie(pgid: number, probeDeadlineAt: number): Promise<boolean> {
	if (!Number.isSafeInteger(pgid) || pgid <= 0) return false;
	if (!killGroupExists(pgid)) return false;
	const remainingMs = probeDeadlineAt - Date.now();
	if (remainingMs <= 0) return true;

	if (process.platform === "linux") {
		try {
			const entries = readdirSync("/proc");
			const states: string[] = [];
			for (const entry of entries) {
				if (Date.now() >= probeDeadlineAt) return true;
				if (!/^\d+$/.test(entry)) continue;
				let stat: string;
				try {
					stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				} catch {
					continue;
				}
				const rparen = stat.lastIndexOf(")");
				if (rparen < 0) continue;
				const fields = stat.slice(rparen + 2).split(" ");
				const state = fields[0];
				const pgrp = Number.parseInt(fields[2] ?? "", 10);
				if (pgrp === pgid && state) states.push(state);
			}
			if (states.length > 0 && states.every((s) => s === "Z" || s === "X")) return false;
			if (states.length === 0) return killGroupExists(pgid);
			return true;
		} catch {
			return true;
		}
	}

	if (process.platform === "darwin") {
		const timeout = Math.max(1, Math.min(100, remainingMs));
		return await new Promise<boolean>((resolvePromise) => {
			const child = execFile("/bin/ps", ["-eo", "pgid=,stat="], { encoding: "utf8", timeout }, (err, stdout) => {
				if (err || typeof stdout !== "string") {
					resolvePromise(true);
					return;
				}
				const states: string[] = [];
				for (const line of stdout.split("\n")) {
					const m = /^\s*(\d+)\s+(\S+)/.exec(line);
					if (m && Number.parseInt(m[1]!, 10) === pgid) states.push(m[2]!);
				}
				if (states.length > 0 && states.every((s) => s.startsWith("Z"))) {
					resolvePromise(false);
					return;
				}
				if (states.length === 0) {
					resolvePromise(killGroupExists(pgid));
					return;
				}
				resolvePromise(true);
			});
			child.unref?.();
		});
	}

	return true;
}

/**
 * Terminates a POSIX process group `-pgid` within `deadlineMs` (`<= 800 ms`, `SIGTERM` then `SIGKILL`).
 * Returns `true` if confirmed non-zombie exited, `false` if `"stuck"`.
 */
export async function terminateProcessGroup(pgid: number, deadlineMs = 800): Promise<boolean> {
	if (!Number.isSafeInteger(pgid) || pgid <= 0) return true;
	const startedAt = Date.now();
	const probeDeadlineAt = startedAt + Math.max(100, deadlineMs - 100);
	const termUntil = Math.min(startedAt + 350, probeDeadlineAt);

	let alive = await groupAliveNonZombie(pgid, probeDeadlineAt);
	if (alive) {
		try { process.kill(-pgid, "SIGTERM"); } catch { /* ESRCH */ }
		while (alive && Date.now() < termUntil) {
			await new Promise((r) => setTimeout(r, Math.min(50, Math.max(1, termUntil - Date.now()))));
			alive = await groupAliveNonZombie(pgid, probeDeadlineAt);
		}
	}
	if (alive && Date.now() < probeDeadlineAt) {
		try { process.kill(-pgid, "SIGKILL"); } catch { /* ESRCH */ }
		while (alive && Date.now() < probeDeadlineAt) {
			await new Promise((r) => setTimeout(r, Math.min(50, Math.max(1, probeDeadlineAt - Date.now()))));
			alive = await groupAliveNonZombie(pgid, probeDeadlineAt);
		}
	}
	return !alive;
}

/**
 * Samples total RSS bytes across ALL processes belonging to each requested `pgid` (`ps -eo pgid=,rss=`).
 * Returns a map `pgid -> rssBytes`.
 */
export async function sampleProcessGroupRssBytes(pgids: ReadonlySet<number>, timeoutMs = 500): Promise<Map<number, number>> {
	const result = new Map<number, number>();
	if (pgids.size === 0 || (process.platform !== "darwin" && process.platform !== "linux")) return result;
	return await new Promise<Map<number, number>>((resolvePromise) => {
		const child = execFile("/bin/ps", ["-eo", "pgid=,rss="], { encoding: "utf8", timeout: timeoutMs }, (err, stdout) => {
			if (err || typeof stdout !== "string") {
				resolvePromise(result);
				return;
			}
			for (const line of stdout.split("\n")) {
				const m = /^\s*(\d+)\s+(\d+)/.exec(line);
				if (!m) continue;
				const pgid = Number.parseInt(m[1]!, 10);
				if (!pgids.has(pgid)) continue;
				const kb = Number.parseInt(m[2]!, 10);
				if (Number.isFinite(kb) && kb > 0) {
					result.set(pgid, (result.get(pgid) ?? 0) + kb * 1024);
				}
			}
			resolvePromise(result);
		});
		child.unref?.();
	});
}
