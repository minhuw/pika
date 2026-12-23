/**
 * Workspace full-text search & atomic replace for `pika-node` (`fs.search`, `fs.replace`).
 *
 * Engine hierarchy:
 * 1. `rg --json` (exact VS Code ripgrep semantics, with automatic `--pcre2` retry for lookarounds)
 * 2. Shared daemon `FffHost` (`@ff-labs/fff-node` Rust sidecar) when `rg` is absent
 * 3. Pure-Node streaming filesystem walk fallback
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import {
	LIMITS,
	producerJsonBudgetForFrame,
	utf8Length,
	type FsReplaceResult,
	type FsReplaceSkipped,
	type FsReplaceTarget,
	type FsSearchFileResult,
	type FsSearchLineMatch,
	type FsSearchResult,
	type FsSearchSubmatch,
} from "@pika/protocol/protocol";
import { NodeError } from "./errors.ts";
import type { FffHost } from "./fff-host.ts";

const SEARCH_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESULTS = 2_000;
const DEFAULT_MAX_FILES = 500;
const MAX_MATCHES_PER_FILE = 200;
const MAX_SUBMATCHES_PER_LINE = 32;
const MAX_LINE_SNIPPET_CHARS = 360;
const MAX_WALK_FILE_BYTES = 2 * 1024 * 1024;
const MAX_REPLACE_FILE_BYTES = 10 * 1024 * 1024;
const WALK_SKIP_DEFAULT = new Set([".git", "node_modules"]);
const WALK_MAX_DIRS = 10_000;
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

export interface SearchParams {
	root: string;
	query: string;
	caseSensitive?: boolean;
	wholeWord?: boolean;
	regex?: boolean;
	include?: string;
	exclude?: string;
	useIgnoreFiles?: boolean;
	hidden?: boolean;
	maxResults?: number;
	maxFiles?: number;
}

export interface ReplaceParams {
	root: string;
	query: string;
	replacement: string;
	caseSensitive?: boolean;
	wholeWord?: boolean;
	regex?: boolean;
	preserveCase?: boolean;
	include?: string;
	exclude?: string;
	useIgnoreFiles?: boolean;
	hidden?: boolean;
	paths?: readonly string[];
	excludePaths?: readonly string[];
	target?: FsReplaceTarget;
}

export interface SearchHostDeps {
	assertAllowed: (path: string) => void;
	fffHost?: FffHost;
	onFileWritten?: (path: string) => void;
	/** Optional override for ripgrep binary path (`null` forces skipping `rg`, useful in tests). */
	rgPath?: string | null;
	/** Optional AbortSignal for cancellation (e.g. peer disconnect). */
	signal?: AbortSignal;
	maxJsonBytes?: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Pure search/replace/glob helpers

export function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compiles a JS `RegExp` matching VS Code / ripgrep `caseSensitive`, `wholeWord`, and `regex` flags.
 * Uses `(?<!\w)...(?!\w)` for `wholeWord` so patterns with leading/trailing symbols match `rg -w`.
 */
export function buildSearchRegExp(
	query: string,
	options: { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean },
): RegExp {
	if (!query) throw new NodeError("invalid", "search query must not be empty");
	const core = options.regex ? query : escapeRegExp(query);
	const source = options.wholeWord ? `(?<!\\w)(?:${core})(?!\\w)` : core;
	const flags = options.caseSensitive ? "g" : "gi";
	try {
		return new RegExp(source, flags);
	} catch (error) {
		throw new NodeError("invalid", error instanceof Error ? error.message : "invalid regular expression");
	}
}

/** Applies VS Code-style case preservation (`ALL CAPS`, `all lower`, `Title Case`). */
export function applyPreserveCase(matched: string, replacement: string): string {
	if (!matched || !replacement) return replacement;
	if (matched === matched.toUpperCase() && matched !== matched.toLowerCase()) {
		return replacement.toUpperCase();
	}
	if (matched === matched.toLowerCase() && matched !== matched.toUpperCase()) {
		return replacement.toLowerCase();
	}
	const first = matched.slice(0, 1);
	const rest = matched.slice(1);
	if (first === first.toUpperCase() && first !== first.toLowerCase() && rest === rest.toLowerCase()) {
		return replacement.slice(0, 1).toUpperCase() + replacement.slice(1).toLowerCase();
	}
	return replacement;
}

function unescapeRegexReplacement(raw: string): string {
	let out = "";
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && i + 1 < raw.length) {
			const next = raw[i + 1]!;
			if (next === "n") {
				out += "\n";
				i++;
				continue;
			}
			if (next === "r") {
				out += "\r";
				i++;
				continue;
			}
			if (next === "t") {
				out += "\t";
				i++;
				continue;
			}
			if (next === "\\") {
				out += "\\";
				i++;
				continue;
			}
		}
		out += ch;
	}
	return out;
}

export function expandMatchReplacement(
	match: RegExpExecArray,
	input: string,
	replacement: string,
	options: { regex?: boolean; preserveCase?: boolean },
): string {
	let expanded: string;
	if (!options.regex) {
		expanded = replacement;
	} else {
		const normalized = unescapeRegexReplacement(replacement);
		const matchText = match[0] ?? "";
		const start = match.index ?? 0;
		expanded = normalized.replace(/\$(?:\$|&|`|'|<([^>]+)>|(\d{1,2}))/g, (token, named, digits) => {
			if (token === "$$") return "$";
			if (token === "$&") return matchText;
			if (token === "$`") return input.slice(0, start);
			if (token === "$'") return input.slice(start + matchText.length);
			if (named !== undefined) {
				const groups = match.groups;
				return groups && Object.hasOwn(groups, named) ? (groups[named] ?? "") : "";
			}
			if (digits !== undefined) {
				const idx = Number.parseInt(digits, 10);
				if (idx >= 1 && idx < match.length) return match[idx] ?? "";
				if (digits.length === 2) {
					const single = Number.parseInt(digits[0]!, 10);
					if (single >= 1 && single < match.length) return `${match[single] ?? ""}${digits[1]}`;
				}
				return token;
			}
			return token;
		});
	}
	return options.preserveCase ? applyPreserveCase(match[0] ?? "", expanded) : expanded;
}

function replaceInLine(
	line: string,
	re: RegExp,
	replacement: string,
	options: { regex?: boolean; preserveCase?: boolean },
	targetCol0?: number,
	targetLen?: number,
): { text: string; replacements: number } {
	re.lastIndex = 0;
	let out = "";
	let lastIdx = 0;
	let count = 0;
	while (true) {
		const m = re.exec(line);
		if (!m) break;
		const start = m.index;
		const len = m[0].length;
		if (targetCol0 !== undefined) {
			if (start === targetCol0 && (targetLen === undefined || len === targetLen)) {
				const rep = expandMatchReplacement(m, line, replacement, options);
				out += line.slice(lastIdx, start) + rep;
				lastIdx = start + len;
				count = 1;
				break;
			}
			if (start > targetCol0) break;
		} else {
			const rep = expandMatchReplacement(m, line, replacement, options);
			out += line.slice(lastIdx, start) + rep;
			lastIdx = start + len;
			count++;
		}
		if (len === 0) {
			if (re.lastIndex >= line.length) break;
			re.lastIndex++;
		}
	}
	if (count === 0) return { text: line, replacements: 0 };
	return { text: out + line.slice(lastIdx), replacements: count };
}

/**
 * Replaces matches in a UTF-8 text string while preserving optional leading BOM (`\uFEFF`) and exact
 * per-line `\r\n` vs `\n` line endings. Supports single-occurrence targeting (`target`) as well as file-wide replacement.
 */
export function replaceTextContent(
	rawText: string,
	query: string,
	replacement: string,
	options: {
		caseSensitive?: boolean;
		wholeWord?: boolean;
		regex?: boolean;
		preserveCase?: boolean;
		target?: { line: number; column: number; length?: number };
	},
): { text: string; replacements: number } {
	const hasBom = rawText.startsWith("\uFEFF");
	const body = hasBom ? rawText.slice(1) : rawText;
	const re = buildSearchRegExp(query, options);

	const segments: string[] = [];
	const eols: string[] = [];
	let pos = 0;
	for (let i = 0; i < body.length; i++) {
		const ch = body[i];
		if (ch === "\n") {
			segments.push(body.slice(pos, i));
			eols.push("\n");
			pos = i + 1;
		} else if (ch === "\r") {
			if (body[i + 1] === "\n") {
				segments.push(body.slice(pos, i));
				eols.push("\r\n");
				i++;
				pos = i + 1;
			} else {
				segments.push(body.slice(pos, i));
				eols.push("\r");
				pos = i + 1;
			}
		}
	}
	segments.push(body.slice(pos));
	eols.push("");

	let total = 0;
	if (options.target) {
		const lineIdx = options.target.line - 1;
		if (lineIdx >= 0 && lineIdx < segments.length) {
			const res = replaceInLine(
				segments[lineIdx]!,
				re,
				replacement,
				options,
				Math.max(0, options.target.column - 1),
				options.target.length,
			);
			segments[lineIdx] = res.text;
			total = res.replacements;
		}
	} else {
		for (let i = 0; i < segments.length; i++) {
			const res = replaceInLine(segments[i]!, re, replacement, options);
			if (res.replacements > 0) {
				segments[i] = res.text;
				total += res.replacements;
			}
		}
	}

	if (total === 0) return { text: rawText, replacements: 0 };
	let rebuilt = hasBom ? "\uFEFF" : "";
	for (let i = 0; i < segments.length; i++) {
		rebuilt += segments[i]! + eols[i]!;
	}
	return { text: rebuilt, replacements: total };
}

/** Splits comma-separated VS Code glob strings while preserving commas inside `{a,b}` brace groups. */
export function parseGlobList(raw: string | undefined): string[] {
	if (!raw) return [];
	const out: string[] = [];
	let cur = "";
	let braceDepth = 0;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "{") {
			braceDepth++;
			cur += ch;
		} else if (ch === "}") {
			braceDepth = Math.max(0, braceDepth - 1);
			cur += ch;
		} else if (ch === "," && braceDepth === 0) {
			const trimmed = cur.trim();
			if (trimmed) out.push(trimmed);
			cur = "";
		} else {
			cur += ch;
		}
	}
	const tail = cur.trim();
	if (tail) out.push(tail);
	return out;
}

function expandBraces(pattern: string): string[] {
	const open = pattern.indexOf("{");
	if (open < 0) return [pattern];
	let depth = 0;
	let close = -1;
	const parts: string[] = [];
	let segStart = open + 1;
	for (let i = open; i < pattern.length; i++) {
		const ch = pattern[i]!;
		if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) {
				parts.push(pattern.slice(segStart, i));
				close = i;
				break;
			}
		} else if (ch === "," && depth === 1) {
			parts.push(pattern.slice(segStart, i));
			segStart = i + 1;
		}
	}
	if (close < 0 || parts.length === 0) return [pattern];
	const prefix = pattern.slice(0, open);
	const suffix = pattern.slice(close + 1);
	const results: string[] = [];
	for (const part of parts) {
		for (const tail of expandBraces(suffix)) {
			results.push(`${prefix}${part}${tail}`);
			if (results.length >= 32) return results;
		}
	}
	return results;
}

function globTokenToRegex(rawPattern: string): RegExp {
	let pat = rawPattern.replace(/\\/g, "/").replace(/^\.\//, "");
	if (pat.endsWith("/")) pat = `${pat}**`;
	const hasSlash = pat.includes("/");
	const variants = expandBraces(pat).flatMap((v) => {
		const list: string[] = [];
		if (!hasSlash && !v.startsWith("**/")) {
			list.push(`**/${v}`, v);
		} else {
			list.push(v);
		}
		if (!v.includes("*") && !v.includes("?") && !v.endsWith("/**")) {
			list.push(`${v}/**`);
			if (!hasSlash) list.push(`**/${v}/**`);
		}
		return list;
	});
	const regexes = variants.map((v) => {
		let re = "^";
		for (let i = 0; i < v.length; i++) {
			const ch = v[i]!;
			if (ch === "*" && v[i + 1] === "*") {
				if (v[i + 2] === "/") {
					re += "(?:.*/)?";
					i += 2;
				} else {
					re += ".*";
					i++;
				}
			} else if (ch === "*") {
				re += "[^/]*";
			} else if (ch === "?") {
				re += "[^/]";
			} else {
				re += escapeRegExp(ch);
			}
		}
		return `${re}$`;
	});
	return new RegExp(regexes.join("|"));
}

interface CompiledGlobFilter {
	includes: RegExp[];
	excludes: RegExp[];
}

export function compileGlobFilter(includeRaw?: string, excludeRaw?: string): CompiledGlobFilter {
	const includes: RegExp[] = [];
	const excludes: RegExp[] = [];
	for (const item of parseGlobList(includeRaw)) {
		if (item.startsWith("!") && item.length > 1) excludes.push(globTokenToRegex(item.slice(1)));
		else includes.push(globTokenToRegex(item));
	}
	for (const item of parseGlobList(excludeRaw)) {
		const clean = item.startsWith("!") ? item.slice(1) : item;
		if (clean) excludes.push(globTokenToRegex(clean));
	}
	return { includes, excludes };
}

export function matchesGlobFilter(relPosixPath: string, filter: CompiledGlobFilter): boolean {
	if (filter.excludes.some((re) => re.test(relPosixPath))) return false;
	if (filter.includes.length > 0 && !filter.includes.some((re) => re.test(relPosixPath))) return false;
	return true;
}

function toRgGlobs(includeRaw?: string, excludeRaw?: string): string[] {
	const args: string[] = ["--glob=!.git/**"];
	const expandPattern = (raw: string, negated: boolean) => {
		const clean = raw.replace(/\\/g, "/").replace(/^\.\//, "");
		if (!clean) return;
		const prefix = negated ? "!" : "";
		if (clean.endsWith("/")) {
			args.push("--glob", `${prefix}${clean}**`);
			return;
		}
		args.push("--glob", `${prefix}${clean}`);
		// Match bare directory names like `src/components` just like VS Code's files-to-include/exclude
		if (!clean.includes("*") && !clean.includes("?") && !clean.endsWith("/**")) {
			args.push("--glob", `${prefix}${clean}/**`);
		}
	};
	for (const item of parseGlobList(includeRaw)) {
		if (item.startsWith("!") && item.length > 1) expandPattern(item.slice(1), true);
		else expandPattern(item, false);
	}
	for (const item of parseGlobList(excludeRaw)) {
		const clean = item.startsWith("!") ? item.slice(1) : item;
		if (clean) expandPattern(clean, true);
	}
	return args;
}

/** Converts UTF-8 byte offsets within a single line to UTF-16 JS string indices. */
function utf8ByteRangesToUtf16(rawLine: string, byteRanges: readonly [number, number][]): Array<{ start: number; end: number }> {
	if (byteRanges.length === 0) return [];
	const buf = Buffer.from(rawLine, "utf8");
	const out: Array<{ start: number; end: number }> = [];
	for (const [bStart, bEnd] of byteRanges) {
		const safeStart = Math.max(0, Math.min(buf.length, bStart));
		const safeEnd = Math.max(safeStart, Math.min(buf.length, bEnd));
		const start = buf.subarray(0, safeStart).toString("utf8").length;
		const end = buf.subarray(0, safeEnd).toString("utf8").length;
		out.push({ start, end });
	}
	return out;
}

function buildLineMatch(
	lineNumber: number,
	rawLineWithEol: string,
	utf16Ranges: readonly { start: number; end: number }[],
): FsSearchLineMatch {
	const rawLine = rawLineWithEol.replace(/\r?\n$/, "");
	const firstStart = utf16Ranges[0]?.start ?? 0;
	const column = firstStart + 1;

	let lineOffset = 0;
	let lineText = rawLine;
	if (rawLine.length > MAX_LINE_SNIPPET_CHARS) {
		lineOffset = Math.max(0, Math.min(rawLine.length - MAX_LINE_SNIPPET_CHARS, firstStart - 60));
		lineText = rawLine.slice(lineOffset, lineOffset + MAX_LINE_SNIPPET_CHARS);
	}

	const submatches: FsSearchSubmatch[] = [];
	for (const r of utf16Ranges) {
		if (submatches.length >= MAX_SUBMATCHES_PER_LINE) break;
		const localStart = r.start - lineOffset;
		const localEnd = r.end - lineOffset;
		if (localEnd < 0 || localStart > lineText.length) continue;
		const clampedStart = Math.max(0, localStart);
		const clampedEnd = Math.max(clampedStart, Math.min(lineText.length, localEnd));
		submatches.push({
			start: clampedStart,
			end: clampedEnd,
			match: lineText.slice(clampedStart, clampedEnd),
		});
	}

	return {
		line: lineNumber,
		column,
		lineText,
		lineOffset,
		submatches,
	};
}

function isTextBuffer(data: Buffer): boolean {
	if (data.includes(0)) return false;
	try {
		utf8FatalDecoder.decode(data);
		return true;
	} catch {
		return false;
	}
}

function isPathInsideRoot(realRoot: string, candidateRealPath: string): boolean {
	if (candidateRealPath === realRoot) return true;
	const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
	return candidateRealPath.startsWith(prefix);
}

// ---------------------------------------------------------------------------------------------------------------
// Ripgrep discovery (cached across searches, checks standard Homebrew/Linux paths for launchd/systemd!)

let cachedRgPath: string | null | undefined;

async function probeBinary(candidate: string): Promise<boolean> {
	return await new Promise<boolean>((resolve) => {
		let settled = false;
		const done = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(ok);
		};
		const child = spawn(candidate, ["--version"], { stdio: ["ignore", "ignore", "ignore"] });
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			done(false);
		}, 2_000);
		timer.unref();
		child.once("error", () => done(false));
		child.once("exit", (code) => done(code === 0));
	});
}

export async function resolveRipgrepPath(override?: string | null): Promise<string | null> {
	if (override !== undefined) return override;
	if (cachedRgPath !== undefined) return cachedRgPath;
	const candidates = ["rg", "/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg"];
	for (const candidate of candidates) {
		if (candidate.startsWith("/") && !existsSync(candidate)) continue;
		if (await probeBinary(candidate)) {
			cachedRgPath = candidate;
			return candidate;
		}
	}
	cachedRgPath = null;
	return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Engine 1: Ripgrep (`rg --json`)

interface RgRunResult {
	result: FsSearchResult;
	needsPcre2: boolean;
}

async function runRipgrepOnce(
	rgBin: string,
	realRoot: string,
	params: SearchParams,
	usePcre2: boolean,
	deps: SearchHostDeps,
	startedAt: number,
): Promise<RgRunResult> {
	const maxResults = Math.min(LIMITS.maxSearchResults, Math.max(1, params.maxResults ?? DEFAULT_MAX_RESULTS));
	const maxFiles = Math.min(LIMITS.maxSearchFiles, Math.max(1, params.maxFiles ?? DEFAULT_MAX_FILES));
	const maxJsonBytes = deps.maxJsonBytes ?? producerJsonBudgetForFrame();

	const args: string[] = [
		"--json",
		"--no-heading",
		"--color=never",
		"--max-filesize=10M",
		`--max-count=${MAX_MATCHES_PER_FILE}`,
		params.caseSensitive ? "--case-sensitive" : "--ignore-case",
	];
	if (params.wholeWord) args.push("--word-regexp");
	if (!params.regex) args.push("--fixed-strings");
	if (usePcre2) args.push("--pcre2");
	if (params.useIgnoreFiles === false) args.push("--no-ignore");
	if (params.hidden) args.push("--hidden");
	args.push(...toRgGlobs(params.include, params.exclude));
	args.push("--", params.query, ".");

	const filesMap = new Map<string, FsSearchFileResult>();
	const filesList: FsSearchFileResult[] = [];
	let totalMatches = 0;
	let truncated = false;
	let approxBytes = 256;
	let stderrText = "";

	const exitCode = await new Promise<number | null>((resolve, reject) => {
		const child = spawn(rgBin, args, { cwd: realRoot, stdio: ["ignore", "pipe", "pipe"] });
		let stdoutBuf = "";
		let killedEarly = false;
		let finished = false;

		const finish = (code: number | null, err?: Error) => {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			deps.signal?.removeEventListener("abort", onAbort);
			if (err) reject(err);
			else resolve(code);
		};

		const stopEarly = () => {
			if (killedEarly) return;
			killedEarly = true;
			truncated = true;
			child.kill("SIGTERM");
		};

		const onAbort = () => {
			killedEarly = true;
			child.kill("SIGTERM");
			finish(null, new NodeError("io", "search aborted"));
		};
		if (deps.signal?.aborted) {
			onAbort();
			return;
		}
		deps.signal?.addEventListener("abort", onAbort, { once: true });

		const timer = setTimeout(() => {
			stopEarly();
		}, SEARCH_TIMEOUT_MS);
		timer.unref();

		const processLine = (line: string) => {
			if (!line || killedEarly) return;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				return;
			}
			if (!parsed || typeof parsed !== "object") return;
			const ev = parsed as { type?: string; data?: Record<string, unknown> };
			if (ev.type !== "match" || !ev.data) return;

			const rawRelPath = (ev.data.path as { text?: string } | undefined)?.text;
			const rawLineText = (ev.data.lines as { text?: string } | undefined)?.text;
			const lineNumber = typeof ev.data.line_number === "number" ? ev.data.line_number : undefined;
			const rawSubs = Array.isArray(ev.data.submatches) ? ev.data.submatches : [];
			if (!rawRelPath || rawLineText === undefined || !lineNumber) return;

			const relPosix = rawRelPath.replace(/\\/g, "/").replace(/^\.\//, "");
			const absPath = join(realRoot, ...relPosix.split("/"));
			try {
				deps.assertAllowed(absPath);
			} catch {
				return;
			}

			let fileEntry = filesMap.get(absPath);
			if (!fileEntry) {
				if (filesList.length >= maxFiles) {
					stopEarly();
					return;
				}
				const headerBytes = utf8Length(absPath) + utf8Length(relPosix) + 64;
				if (approxBytes + headerBytes > maxJsonBytes) {
					stopEarly();
					return;
				}
				fileEntry = { path: absPath, relativePath: relPosix, matches: [], matchCount: 0 };
				filesMap.set(absPath, fileEntry);
				filesList.push(fileEntry);
				approxBytes += headerBytes;
			}

			const byteRanges: [number, number][] = [];
			for (const sm of rawSubs) {
				if (sm && typeof sm === "object" && typeof (sm as { start?: unknown }).start === "number" && typeof (sm as { end?: unknown }).end === "number") {
					byteRanges.push([(sm as { start: number }).start, (sm as { end: number }).end]);
				}
			}
			const utf16Ranges = utf8ByteRangesToUtf16(rawLineText, byteRanges);
			const matchItem = buildLineMatch(lineNumber, rawLineText, utf16Ranges);
			const matchCount = Math.max(1, matchItem.submatches.length);

			if (totalMatches + matchCount > maxResults) {
				stopEarly();
				return;
			}
			const matchBytes = utf8Length(JSON.stringify(matchItem)) + 4;
			if (approxBytes + matchBytes > maxJsonBytes) {
				stopEarly();
				return;
			}

			fileEntry.matches.push(matchItem);
			fileEntry.matchCount += matchCount;
			totalMatches += matchCount;
			approxBytes += matchBytes;
		};

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (killedEarly) return;
			stdoutBuf += chunk;
			let nl = stdoutBuf.indexOf("\n");
			while (nl >= 0) {
				const line = stdoutBuf.slice(0, nl);
				stdoutBuf = stdoutBuf.slice(nl + 1);
				processLine(line);
				if (killedEarly) break;
				nl = stdoutBuf.indexOf("\n");
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			if (stderrText.length < 2_048) stderrText += chunk;
		});
		child.once("error", (error) => finish(null, error));
		child.once("close", (code) => {
			if (!killedEarly && stdoutBuf.trim()) processLine(stdoutBuf.trim());
			finish(code);
		});
	});

	if (!truncated && exitCode === 2) {
		const trimmedErr = stderrText.trim();
		if (params.regex && !usePcre2 && /look-around|backreference|PCRE2/i.test(trimmedErr)) {
			return {
				needsPcre2: true,
				result: { files: [], totalMatches: 0, totalFiles: 0, truncated: false, engine: "rg", durationMs: Date.now() - startedAt },
			};
		}
		if (trimmedErr && filesList.length === 0) {
			throw new NodeError("invalid", trimmedErr.split(/\r?\n/)[0] ?? "search failed");
		}
	}

	filesList.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
	for (const f of filesList) {
		f.matches.sort((a, b) => a.line - b.line);
	}

	return {
		needsPcre2: false,
		result: {
			files: filesList,
			totalMatches,
			totalFiles: filesList.length,
			truncated,
			engine: "rg",
			durationMs: Date.now() - startedAt,
		},
	};
}

// ---------------------------------------------------------------------------------------------------------------
// Engine 2: Shared `FffHost` (`@ff-labs/fff-node` Rust sidecar)

interface FffGrepMatchWire {
	relativePath: string;
	lineNumber: number;
	lineContent: string;
	matchRanges?: [number, number][];
}

interface FffGrepResultWire {
	ok?: boolean;
	error?: string;
	value?: {
		items?: FffGrepMatchWire[];
		nextCursor?: unknown;
		regexFallbackError?: string;
	};
}

async function searchWithFff(
	fffHost: FffHost,
	realRoot: string,
	params: SearchParams,
	deps: SearchHostDeps,
	startedAt: number,
): Promise<FsSearchResult> {
	const maxResults = Math.min(LIMITS.maxSearchResults, Math.max(1, params.maxResults ?? DEFAULT_MAX_RESULTS));
	const maxFiles = Math.min(LIMITS.maxSearchFiles, Math.max(1, params.maxFiles ?? DEFAULT_MAX_FILES));
	const maxJsonBytes = deps.maxJsonBytes ?? producerJsonBudgetForFrame();
	const globFilter = compileGlobFilter(params.include, params.exclude);

	await fffHost.call("ensure", { basePath: realRoot, kind: "workspace" });

	// Validate regex syntax eagerly and construct an exact Rust-regex pattern so `caseSensitive` & `wholeWord` match VS Code!
	buildSearchRegExp(params.query, params);
	const core = params.regex ? params.query : escapeRegExp(params.query);
	const wrapped = params.wholeWord ? `\\b(?:${core})\\b` : core;
	const fffPattern = `${params.caseSensitive ? "(?-i)" : "(?i)"}${wrapped}`;

	const filesMap = new Map<string, FsSearchFileResult>();
	const filesList: FsSearchFileResult[] = [];
	let totalMatches = 0;
	let truncated = false;
	let approxBytes = 256;
	let cursor: unknown = null;

	for (let page = 0; page < 40; page++) {
		if (deps.signal?.aborted) throw new NodeError("io", "search aborted");
		if (Date.now() - startedAt > SEARCH_TIMEOUT_MS) {
			truncated = true;
			break;
		}
		const raw = (await fffHost.call("grep", {
			root: realRoot,
			query: fffPattern,
			options: {
				mode: "regex",
				smartCase: false,
				pageSize: 100,
				maxMatchesPerFile: MAX_MATCHES_PER_FILE,
				timeBudgetMs: 3_000,
				cursor,
			},
		})) as FffGrepResultWire;

		if (!raw || raw.ok === false || !raw.value) {
			throw new NodeError("io", raw?.error ?? "fff grep failed");
		}
		if (raw.value.regexFallbackError) {
			throw new NodeError("invalid", raw.value.regexFallbackError);
		}

		for (const item of raw.value.items ?? []) {
			const relPosix = item.relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
			if (!params.hidden && relPosix.split("/").some((seg) => seg.startsWith("."))) continue;
			if (!matchesGlobFilter(relPosix, globFilter)) continue;
			const absPath = join(realRoot, ...relPosix.split("/"));
			try {
				deps.assertAllowed(absPath);
			} catch {
				continue;
			}

			let fileEntry = filesMap.get(absPath);
			if (!fileEntry) {
				if (filesList.length >= maxFiles) {
					truncated = true;
					break;
				}
				const headerBytes = utf8Length(absPath) + utf8Length(relPosix) + 64;
				if (approxBytes + headerBytes > maxJsonBytes) {
					truncated = true;
					break;
				}
				fileEntry = { path: absPath, relativePath: relPosix, matches: [], matchCount: 0 };
				filesMap.set(absPath, fileEntry);
				filesList.push(fileEntry);
				approxBytes += headerBytes;
			}

			const utf16Ranges = utf8ByteRangesToUtf16(item.lineContent, item.matchRanges ?? []);
			const matchItem = buildLineMatch(item.lineNumber, item.lineContent, utf16Ranges);
			const matchCount = Math.max(1, matchItem.submatches.length);
			if (totalMatches + matchCount > maxResults) {
				truncated = true;
				break;
			}
			const matchBytes = utf8Length(JSON.stringify(matchItem)) + 4;
			if (approxBytes + matchBytes > maxJsonBytes) {
				truncated = true;
				break;
			}
			fileEntry.matches.push(matchItem);
			fileEntry.matchCount += matchCount;
			totalMatches += matchCount;
			approxBytes += matchBytes;
		}

		if (truncated) break;
		if (!raw.value.nextCursor) break;
		cursor = raw.value.nextCursor;
	}

	filesList.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
	for (const f of filesList) {
		f.matches.sort((a, b) => a.line - b.line);
	}

	return {
		files: filesList,
		totalMatches,
		totalFiles: filesList.length,
		truncated,
		engine: "fff",
		durationMs: Date.now() - startedAt,
	};
}

// ---------------------------------------------------------------------------------------------------------------
// Engine 3: Pure-Node walk fallback

async function searchWithWalk(
	realRoot: string,
	params: SearchParams,
	deps: SearchHostDeps,
	startedAt: number,
): Promise<FsSearchResult> {
	const maxResults = Math.min(LIMITS.maxSearchResults, Math.max(1, params.maxResults ?? DEFAULT_MAX_RESULTS));
	const maxFiles = Math.min(LIMITS.maxSearchFiles, Math.max(1, params.maxFiles ?? DEFAULT_MAX_FILES));
	const maxJsonBytes = deps.maxJsonBytes ?? producerJsonBudgetForFrame();
	const globFilter = compileGlobFilter(params.include, params.exclude);
	const re = buildSearchRegExp(params.query, params);
	const useIgnore = params.useIgnoreFiles !== false;
	const showHidden = params.hidden === true;

	const filesList: FsSearchFileResult[] = [];
	let totalMatches = 0;
	let truncated = false;
	let approxBytes = 256;

	const queue: string[] = [""];
	let head = 0;
	let dirsVisited = 0;

	while (head < queue.length && !truncated) {
		if (deps.signal?.aborted) throw new NodeError("io", "search aborted");
		if (dirsVisited++ >= WALK_MAX_DIRS || Date.now() - startedAt > SEARCH_TIMEOUT_MS) {
			truncated = true;
			break;
		}
		const relDir = queue[head++]!;
		const absDir = relDir ? join(realRoot, relDir) : realRoot;
		try {
			deps.assertAllowed(absDir);
		} catch {
			continue;
		}
		let entries;
		try {
			entries = await readdir(absDir, { withFileTypes: true });
		} catch {
			continue;
		}
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

		for (const entry of entries) {
			if (truncated) break;
			if (entry.name === ".git") continue;
			if (useIgnore && WALK_SKIP_DEFAULT.has(entry.name)) continue;
			if (!showHidden && entry.name.startsWith(".")) continue;

			const relPosix = relDir ? `${relDir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				queue.push(relPosix);
				continue;
			}
			if (!entry.isFile()) continue;
			if (!matchesGlobFilter(relPosix, globFilter)) continue;

			const absPath = join(realRoot, ...relPosix.split("/"));
			try {
				deps.assertAllowed(absPath);
			} catch {
				continue;
			}

			let info;
			try {
				info = await stat(absPath);
			} catch {
				continue;
			}
			if (info.size === 0 || info.size > MAX_WALK_FILE_BYTES) continue;

			let buf: Buffer;
			try {
				buf = await readFile(absPath);
			} catch {
				continue;
			}
			if (!isTextBuffer(buf)) continue;

			const text = buf.toString("utf8").replace(/^\uFEFF/, "");
			const lines = text.split(/\r?\n/);
			let fileEntry: FsSearchFileResult | undefined;

			for (let idx = 0; idx < lines.length; idx++) {
				const line = lines[idx]!;
				re.lastIndex = 0;
				const ranges: Array<{ start: number; end: number }> = [];
				while (true) {
					const m = re.exec(line);
					if (!m) break;
					ranges.push({ start: m.index, end: m.index + m[0].length });
					if (ranges.length >= MAX_SUBMATCHES_PER_LINE) break;
					if (m[0].length === 0) {
						if (re.lastIndex >= line.length) break;
						re.lastIndex++;
					}
				}
				if (ranges.length === 0) continue;

				if (!fileEntry) {
					if (filesList.length >= maxFiles) {
						truncated = true;
						break;
					}
					const headerBytes = utf8Length(absPath) + utf8Length(relPosix) + 64;
					if (approxBytes + headerBytes > maxJsonBytes) {
						truncated = true;
						break;
					}
					fileEntry = { path: absPath, relativePath: relPosix, matches: [], matchCount: 0 };
					filesList.push(fileEntry);
					approxBytes += headerBytes;
				}

				if (fileEntry.matches.length >= MAX_MATCHES_PER_FILE) break;
				const matchItem = buildLineMatch(idx + 1, line, ranges);
				const matchCount = Math.max(1, matchItem.submatches.length);
				if (totalMatches + matchCount > maxResults) {
					truncated = true;
					break;
				}
				const matchBytes = utf8Length(JSON.stringify(matchItem)) + 4;
				if (approxBytes + matchBytes > maxJsonBytes) {
					truncated = true;
					break;
				}
				fileEntry.matches.push(matchItem);
				fileEntry.matchCount += matchCount;
				totalMatches += matchCount;
				approxBytes += matchBytes;
			}
		}
	}

	filesList.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));

	return {
		files: filesList,
		totalMatches,
		totalFiles: filesList.length,
		truncated,
		engine: "walk",
		durationMs: Date.now() - startedAt,
	};
}

// ---------------------------------------------------------------------------------------------------------------
// Public `searchFiles` & `replaceInFiles`

export async function searchFiles(params: SearchParams, deps: SearchHostDeps): Promise<FsSearchResult> {
	const startedAt = Date.now();
	deps.assertAllowed(params.root);
	let realRoot: string;
	try {
		const info = await stat(params.root);
		if (!info.isDirectory()) throw new NodeError("not_a_directory", `${params.root} is not a directory`);
		realRoot = await realpath(params.root);
	} catch (error) {
		if (error instanceof NodeError) throw error;
		throw new NodeError("not_found", `${params.root} does not exist`);
	}
	deps.assertAllowed(realRoot);

	// 1. Primary: `rg --json` (exact VS Code search engine)
	const rgBin = await resolveRipgrepPath(deps.rgPath);
	if (rgBin) {
		try {
			const first = await runRipgrepOnce(rgBin, realRoot, params, false, deps, startedAt);
			if (first.needsPcre2) {
				const retry = await runRipgrepOnce(rgBin, realRoot, params, true, deps, startedAt);
				return retry.result;
			}
			return first.result;
		} catch (error) {
			if (error instanceof NodeError) throw error;
			// Fall through to FFF / walk only on spawn/binary errors
		}
	}

	// 2. Built-in Rust `FffHost` fallback (when `rg` is unavailable and .gitignore is respected)
	if (deps.fffHost && params.useIgnoreFiles !== false) {
		try {
			return await searchWithFff(deps.fffHost, realRoot, params, deps, startedAt);
		} catch (error) {
			if (error instanceof NodeError && error.code === "invalid") throw error;
			// Fall through to pure-Node walk on sidecar failure
		}
	}

	// 3. Pure-Node walk fallback
	return await searchWithWalk(realRoot, params, deps, startedAt);
}

export async function replaceInFiles(params: ReplaceParams, deps: SearchHostDeps): Promise<FsReplaceResult> {
	deps.assertAllowed(params.root);
	let realRoot: string;
	try {
		const info = await stat(params.root);
		if (!info.isDirectory()) throw new NodeError("not_a_directory", `${params.root} is not a directory`);
		realRoot = await realpath(params.root);
	} catch (error) {
		if (error instanceof NodeError) throw error;
		throw new NodeError("not_found", `${params.root} does not exist`);
	}
	deps.assertAllowed(realRoot);

	// Validate regex eagerly before touching any file
	buildSearchRegExp(params.query, params);

	const excludeSet = new Set<string>();
	for (const p of params.excludePaths ?? []) {
		excludeSet.add(p);
		try {
			excludeSet.add(await realpath(p));
		} catch {
			// Ignore missing excluded paths
		}
	}

	let candidatePaths: string[];
	if (params.target) {
		candidatePaths = [params.target.path];
	} else if (params.paths && params.paths.length > 0) {
		candidatePaths = [...new Set(params.paths)];
	} else {
		const found = await searchFiles(
			{
				root: realRoot,
				query: params.query,
				...(params.caseSensitive !== undefined ? { caseSensitive: params.caseSensitive } : {}),
				...(params.wholeWord !== undefined ? { wholeWord: params.wholeWord } : {}),
				...(params.regex !== undefined ? { regex: params.regex } : {}),
				...(params.include !== undefined ? { include: params.include } : {}),
				...(params.exclude !== undefined ? { exclude: params.exclude } : {}),
				...(params.useIgnoreFiles !== undefined ? { useIgnoreFiles: params.useIgnoreFiles } : {}),
				...(params.hidden !== undefined ? { hidden: params.hidden } : {}),
				maxResults: LIMITS.maxSearchResults,
				maxFiles: LIMITS.maxReplacePaths,
			},
			deps,
		);
		candidatePaths = found.files.map((f) => f.path);
	}

	const files: Array<{ path: string; replacements: number }> = [];
	const skipped: FsReplaceSkipped[] = [];
	let totalReplacements = 0;

	for (const rawPath of candidatePaths) {
		if (excludeSet.has(rawPath)) continue;
		try {
			deps.assertAllowed(rawPath);
		} catch {
			skipped.push({ path: rawPath, reason: "forbidden" });
			continue;
		}

		let realFile: string;
		let fileInfo;
		try {
			realFile = await realpath(rawPath);
			fileInfo = await stat(realFile);
		} catch {
			skipped.push({ path: rawPath, reason: "not_found" });
			continue;
		}

		if (excludeSet.has(realFile)) continue;
		if (!isPathInsideRoot(realRoot, realFile)) {
			skipped.push({ path: rawPath, reason: "outside_root" });
			continue;
		}
		try {
			deps.assertAllowed(realFile);
		} catch {
			skipped.push({ path: rawPath, reason: "forbidden" });
			continue;
		}
		if (!fileInfo.isFile()) {
			skipped.push({ path: rawPath, reason: "not_a_file" });
			continue;
		}
		if (fileInfo.size > MAX_REPLACE_FILE_BYTES) {
			skipped.push({ path: rawPath, reason: "too_large" });
			continue;
		}

		let buf: Buffer;
		try {
			buf = await readFile(realFile);
		} catch {
			skipped.push({ path: rawPath, reason: "io" });
			continue;
		}
		if (!isTextBuffer(buf)) {
			skipped.push({ path: rawPath, reason: "binary" });
			continue;
		}

		const originalText = buf.toString("utf8");
		const replaced = replaceTextContent(originalText, params.query, params.replacement, {
			...(params.caseSensitive !== undefined ? { caseSensitive: params.caseSensitive } : {}),
			...(params.wholeWord !== undefined ? { wholeWord: params.wholeWord } : {}),
			...(params.regex !== undefined ? { regex: params.regex } : {}),
			...(params.preserveCase !== undefined ? { preserveCase: params.preserveCase } : {}),
			...(params.target && (params.target.path === rawPath || params.target.path === realFile)
				? { target: { line: params.target.line, column: params.target.column, length: params.target.length } }
				: {}),
		});
		if (replaced.replacements === 0) continue;

		// Atomic write preserving file mode
		const tmp = join(dirname(realFile), `.pika-replace-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
		try {
			await writeFile(tmp, replaced.text, { encoding: "utf8", mode: fileInfo.mode & 0o7777 });
			try {
				await chmod(tmp, fileInfo.mode & 0o7777);
			} catch {
				// Ignore chmod failures on non-POSIX filesystems
			}
			await rename(tmp, realFile);
		} catch (error) {
			await rm(tmp, { force: true }).catch(() => {});
			throw error;
		}
		deps.onFileWritten?.(rawPath);
		files.push({ path: rawPath, replacements: replaced.replacements });
		totalReplacements += replaced.replacements;
	}

	return {
		files,
		totalReplacements,
		totalFiles: files.length,
		skipped,
	};
}

export function normalizeRelPosix(root: string, absPath: string): string {
	return relative(root, absPath).replace(/\\/g, "/");
}
