/**
 * Pure zero-Monaco helpers for Code Mode workspace Search & Replace:
 * regex compilation, VS Code Preserve Case, live inline replacement preview,
 * open-tab BOM/CRLF-preserving replacement, and focus-request coordination (`⌘⇧F` / `⌘⇧H`).
 */

export interface SearchMatchOptions {
	caseSensitive?: boolean;
	wholeWord?: boolean;
	regex?: boolean;
	preserveCase?: boolean;
}

export function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildSearchRegExp(
	query: string,
	options: { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean },
): RegExp | null {
	if (!query) return null;
	const core = options.regex ? query : escapeRegExp(query);
	const source = options.wholeWord ? `(?<!\\w)(?:${core})(?!\\w)` : core;
	const flags = options.caseSensitive ? "g" : "gi";
	try {
		return new RegExp(source, flags);
	} catch {
		return null;
	}
}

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

/** Computes the live inline replacement preview string for a matched submatch. */
export function previewMatchReplacement(
	matchedText: string,
	query: string,
	replacement: string,
	options: SearchMatchOptions,
): string {
	if (!options.regex) {
		return options.preserveCase ? applyPreserveCase(matchedText, replacement) : replacement;
	}
	const re = buildSearchRegExp(query, { caseSensitive: options.caseSensitive, regex: true });
	if (!re) return options.preserveCase ? applyPreserveCase(matchedText, replacement) : replacement;
	const m = re.exec(matchedText);
	if (!m) return options.preserveCase ? applyPreserveCase(matchedText, replacement) : replacement;
	return expandMatchReplacement(m, matchedText, replacement, options);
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

/** Replaces matches in an open `EditorStore` buffer while preserving exact per-line EOLs. */
export function replaceInOpenText(
	rawText: string,
	query: string,
	replacement: string,
	options: SearchMatchOptions & { target?: { line: number; column: number; length?: number } },
): { text: string; replacements: number } {
	const re = buildSearchRegExp(query, options);
	if (!re) return { text: rawText, replacements: 0 };

	const segments: string[] = [];
	const eols: string[] = [];
	let pos = 0;
	for (let i = 0; i < rawText.length; i++) {
		const ch = rawText[i];
		if (ch === "\n") {
			segments.push(rawText.slice(pos, i));
			eols.push("\n");
			pos = i + 1;
		} else if (ch === "\r") {
			if (rawText[i + 1] === "\n") {
				segments.push(rawText.slice(pos, i));
				eols.push("\r\n");
				i++;
				pos = i + 1;
			} else {
				segments.push(rawText.slice(pos, i));
				eols.push("\r");
				pos = i + 1;
			}
		}
	}
	segments.push(rawText.slice(pos));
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
	let rebuilt = "";
	for (let i = 0; i < segments.length; i++) {
		rebuilt += segments[i]! + eols[i]!;
	}
	return { text: rebuilt, replacements: total };
}

// ---------------------------------------------------------------------------------------------------------------
// Focus request signal for keyboard commands (`⌘⇧F` / `⌘⇧H`)

export interface SearchFocusRequest {
	seq: number;
	replace: boolean;
	query?: string;
}

let focusSeq = 0;
let currentFocusRequest: SearchFocusRequest | null = null;
const focusListeners = new Set<() => void>();

export function requestSearchFocus(options: { replace?: boolean; query?: string } = {}): void {
	currentFocusRequest = {
		seq: ++focusSeq,
		replace: options.replace === true,
		...(options.query ? { query: options.query } : {}),
	};
	for (const listener of [...focusListeners]) listener();
}

export function getSearchFocusRequest(): SearchFocusRequest | null {
	return currentFocusRequest;
}

export function subscribeSearchFocusRequest(listener: () => void): () => void {
	focusListeners.add(listener);
	return () => focusListeners.delete(listener);
}
