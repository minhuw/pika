// Blocks `bash` tool calls that background a process (a job-control `&`, or nohup/setsid/disown as a command word):
// such jobs outlive the call unobserved, so they belong in process_start. The scanner approximates shell syntax:
// quotes, backslash escapes, comments, heredoc bodies, arithmetic, `${...}`, substitutions (also inside double quotes),
// and redirections such as `2>&1` and `&>`.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const BACKGROUND_REASON =
	'Do not background in bash. Run the command in the foreground (in a top-level session it moves to the background on its own if it keeps running) or use process_start (kind "task" for one-shot jobs, except in a child session).';

const DETACHERS = new Set(["nohup", "setsid", "disown"]);
/** Words after which the next word is still in command position. */
const PREFIXES = new Set(["!", "{", "then", "do", "else", "elif", "if", "while", "until", "time", "exec", "command", "builtin", "sudo", "env", "nice"]);
const WORD_BREAK = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);

/** The backgrounding construct in `command` ("&", "nohup", ...), or undefined. */
export function findBackgrounding(command: string): string | undefined {
	const result = scan(command, 0, false);
	return typeof result === "string" ? result : undefined;
}

// The functions below return the index just past what they consumed, or the backgrounding construct found in it.

function skipQuoted(s: string, from: number, quote: string, escapes = quote !== "'"): number {
	let j = from;
	while (j < s.length && s[j] !== quote) {
		if (escapes && s[j] === "\\") j++;
		j++;
	}
	return j + 1;
}

/** Text in which only quotes and expansions matter: a double-quoted string, a `${...}` body, or parenthesized arithmetic. */
function skipText(s: string, from: number, close: '"' | "}" | ")", quoted: boolean): number | string {
	let j = from;
	while (j < s.length && s[j] !== close) {
		let end: number | string;
		if (s[j] === "\\") end = j + 2;
		else if (close === ")" && s[j] === "(") end = skipText(s, j + 1, ")", quoted);
		else end = skipNested(s, j, quoted) ?? j + 1;
		if (typeof end === "string") return end;
		j = end;
	}
	return j + 1;
}

/** The quotation or expansion starting at `i`, if any. Inside double quotes (`quoted`) a single quote is literal. */
function skipNested(s: string, i: number, quoted: boolean): number | string | undefined {
	if (s[i] === '"') return skipText(s, i + 1, '"', true);
	if (s[i] === "`") {
		const end = skipQuoted(s, i + 1, "`");
		// The shell removes one level of backslashes before it parses a backquoted body.
		const body = s.slice(i + 1, end - 1).replace(quoted ? /\\([$`\\"])/g : /\\([$`\\])/g, "$1");
		return findBackgrounding(body) ?? end;
	}
	if (s.startsWith("${", i)) return skipText(s, i + 2, "}", quoted);
	if (s.startsWith("$((", i)) return skipText(s, i + 2, ")", quoted);
	if (s.startsWith("$(", i)) return scan(s, i + 2, true);
	if (quoted) return undefined;
	if (s[i] === "'") return skipQuoted(s, i + 1, "'");
	if (s.startsWith("$'", i)) return skipQuoted(s, i + 2, "'", true);
	return undefined;
}

/** Commands up to the end of `s` or, in a `$(...)` body (`substitution`), through its closing parenthesis. */
function scan(s: string, from: number, substitution: boolean): number | string {
	let i = from;
	let commandPosition = true;
	let word = "";
	/** Open subshells and `case` commands, whose patterns end in an unpaired `)`. */
	const open: ("(" | "case")[] = [];
	const heredocs: { delimiter: string; stripTabs: boolean }[] = [];

	const endWord = (): string | undefined => {
		if (!word) return undefined;
		const current = word;
		word = "";
		if (!commandPosition) return undefined;
		const name = current.slice(current.lastIndexOf("/") + 1);
		if (DETACHERS.has(name)) return name;
		if (current === "case") open.push("case");
		else if (current === "esac") open.pop();
		// Assignments (`FOO=1 cmd`) and prefix keywords keep the next word in command position.
		if (!PREFIXES.has(current) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(current)) commandPosition = false;
		return undefined;
	};
	const readHeredocDelimiter = (from: number): number => {
		let j = from;
		const stripTabs = s[j] === "-";
		if (stripTabs) j++;
		while (s[j] === " " || s[j] === "\t") j++;
		let delimiter = "";
		while (j < s.length && !WORD_BREAK.has(s[j]!)) {
			const c = s[j]!;
			if (c === "'" || c === '"') {
				const end = skipQuoted(s, j + 1, c);
				delimiter += s.slice(j + 1, end - 1);
				j = end;
			} else {
				if (c !== "\\") delimiter += c;
				j++;
			}
		}
		if (delimiter) heredocs.push({ delimiter, stripTabs });
		return j;
	};
	const skipHeredocBodies = (from: number): number => {
		let j = from;
		for (const { delimiter, stripTabs } of heredocs.splice(0)) {
			while (j < s.length) {
				const newline = s.indexOf("\n", j);
				const end = newline === -1 ? s.length : newline;
				const line = stripTabs ? s.slice(j, end).replace(/^\t+/, "") : s.slice(j, end);
				// The shell also accepts `EOF)`, with the substitution closed on the delimiter's line.
				if (substitution && line.startsWith(`${delimiter})`)) return end - line.length + delimiter.length;
				j = Math.min(end + 1, s.length);
				if (line === delimiter) break;
			}
		}
		return j;
	};

	while (i < s.length) {
		const c = s[i]!;
		if (c === "\\") {
			if (s[i + 1] !== "\n") word += s.slice(i, i + 2);
			i += 2;
			continue;
		}
		const nested = skipNested(s, i, false);
		if (typeof nested === "string") return nested;
		if (nested !== undefined) {
			word += s.slice(i, nested);
			i = nested;
			continue;
		}
		if (c === "#" && !word) {
			const end = s.indexOf("\n", i);
			i = end === -1 ? s.length : end;
			continue;
		}
		if (!WORD_BREAK.has(c)) {
			word += c;
			i++;
			continue;
		}
		const found = endWord();
		if (found) return found;
		if (c === " " || c === "\t") {
			i++;
		} else if (c === "\n") {
			commandPosition = true;
			i = heredocs.length > 0 ? skipHeredocBodies(i + 1) : i + 1;
		} else if (c === ";" && (s[i + 1] === ";" || s[i + 1] === "&")) {
			// `case` terminators `;;`, `;&`, `;;&`
			i += s[i + 1] === ";" && s[i + 2] === "&" ? 3 : 2;
			commandPosition = true;
		} else if (c === "(" && s[i + 1] === "(" && commandPosition) {
			const end = skipText(s, i + 1, ")", false);
			if (typeof end === "string") return end;
			i = end;
			commandPosition = false;
		} else if (c === ")") {
			i++;
			if (open.length === 0 && substitution) return i;
			if (open.at(-1) === "(") open.pop();
			commandPosition = open.at(-1) === "case";
		} else if (c === ";" || c === "(") {
			if (c === "(") open.push("(");
			commandPosition = true;
			i++;
		} else if (c === "|") {
			// `|`, `||`, `|&`
			i += s[i + 1] === "|" || s[i + 1] === "&" ? 2 : 1;
			commandPosition = true;
		} else if (c === "<" || c === ">") {
			if (s.startsWith("<<<", i)) {
				i += 3;
			} else if (s.startsWith("<<", i)) {
				i = readHeredocDelimiter(i + 2);
			} else {
				i++;
				while (s[i] === ">" || s[i] === "<" || s[i] === "|") i++;
				if (s[i] === "&") i++;
			}
		} else if (c === "&") {
			if (s[i + 1] === "&") {
				i += 2;
				commandPosition = true;
			} else if (s[i + 1] === ">") {
				i += s[i + 2] === ">" ? 3 : 2;
			} else {
				return "&";
			}
		}
	}
	return endWord() ?? s.length;
}

export function registerBashGuard(pi: ExtensionAPI): void {
	pi.on("tool_call", (event) => {
		if (event.toolName !== "bash") return undefined;
		const command = (event.input as { command?: unknown }).command;
		return typeof command === "string" && findBackgrounding(command) ? { block: true, reason: BACKGROUND_REASON } : undefined;
	});
}
