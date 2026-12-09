/**
 * Shared symlink-safe path canonicalization, git-root discovery, and `unbash` AST helpers
 * deduplicated across `packages/agent-modules/bot/policy.ts` and `packages/agent-modules/scratch/policy.ts`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type Command, type HereDoc, parse, type Word, type WordPart } from "unbash";

export const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
export const GITDIR_RE = /^gitdir:\s*(.+?)\s*$/m;
export const SHELL_BINARIES: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

export interface GitRepoInfo {
	readonly toplevel: string;
	readonly commonDir: string;
}

export function tryStat(targetPath: string): fs.Stats | undefined {
	try {
		return fs.statSync(targetPath);
	} catch {
		return undefined;
	}
}

export function expandHomeTokens(input: string): string {
	const home = os.homedir();
	let expanded = input.trim();
	if ((expanded.startsWith('"') && expanded.endsWith('"')) || (expanded.startsWith("'") && expanded.endsWith("'"))) {
		expanded = expanded.slice(1, -1);
	}
	if (expanded === "~") expanded = home;
	else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) expanded = path.join(home, expanded.slice(2));
	return expanded.replace(/\$\{HOME\}|\$HOME(?=$|[\\/])/g, home);
}

/** Resolves symlinks in absolute `absPath` via the deepest existing ancestor on disk; link targets are read literally. */
export function resolveSymlinks(absPath: string, seen: Set<string> = new Set()): string {
	const trailing: string[] = [];
	let current = absPath;

	while (true) {
		try {
			const real = fs.realpathSync.native(current);
			return trailing.length > 0 ? path.join(real, ...trailing) : real;
		} catch {
			try {
				const stat = fs.lstatSync(current);
				if (stat.isSymbolicLink() && !seen.has(current)) {
					seen.add(current);
					const linkDir = resolveSymlinks(path.dirname(current), seen);
					const target = resolveSymlinks(path.resolve(linkDir, fs.readlinkSync(current)), seen);
					return trailing.length > 0 ? path.join(target, ...trailing) : target;
				}
			} catch {
				// Not an existing broken symlink; keep walking up.
			}
		}

		const parent = path.dirname(current);
		if (parent === current) return absPath;
		trailing.unshift(path.basename(current));
		current = parent;
	}
}

/** Resolves `targetPath` to its canonical real path, following symlinks via the deepest existing ancestor. */
export function canonicalPath(targetPath: string, seen = new Set<string>()): string {
	return resolveSymlinks(path.resolve(targetPath), seen);
}

/** Expands home tokens & quotes, resolves against optional `baseCwd`, and follows symlinks via the deepest ancestor. */
export function resolveCanonicalPath(targetPath: string, baseCwd?: string, seen = new Set<string>()): string {
	const expanded = expandHomeTokens(targetPath);
	const resolved =
		baseCwd !== undefined
			? path.resolve(resolveCanonicalPath(baseCwd, undefined, seen), expanded)
			: path.resolve(expanded);
	return resolveSymlinks(resolved, seen);
}

/** Resolves `targetPath` against `baseCwd` literally: no trimming, quote stripping, or `~`/`$HOME` expansion. */
export function resolveLiteralPath(targetPath: string, baseCwd: string): string {
	return resolveSymlinks(path.resolve(resolveCanonicalPath(baseCwd), targetPath), new Set<string>());
}

/** Normalizes a `write`/`edit` tool `path` as Pi's file tools do (Unicode spaces, single leading `@`, `~`, `file://`). */
export function normalizeFileToolPath(rawPath: string): string {
	let normalized = rawPath.replace(UNICODE_SPACES, " ");
	if (normalized.startsWith("@")) normalized = normalized.slice(1);
	if (normalized === "~") return os.homedir();
	if (normalized.startsWith("~/")) return path.join(os.homedir(), normalized.slice(2));
	return /^file:\/\//.test(normalized) ? fileURLToPath(normalized) : normalized;
}

/** Resolves a `write`/`edit` tool path against `cwd` identically to Pi's file tools, then canonicalizes it. */
export function resolveToolPath(raw: string, cwd: string): string | undefined {
	const trimmed = raw.replace(UNICODE_SPACES, " ").trim();
	if (!trimmed) return undefined;
	let normalized: string;
	try {
		normalized = normalizeFileToolPath(trimmed);
	} catch {
		return undefined;
	}
	if (!normalized) return undefined;
	return canonicalPath(path.resolve(canonicalPath(cwd), normalized));
}

/** Whether the canonical path `candidate` is `parent` or lies under it. */
export function containsPath(parent: string, candidate: string): boolean {
	if (candidate === parent) return true;
	const rel = path.relative(parent, candidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !rel.startsWith("../") && !path.isAbsolute(rel);
}

export function isSubpath(parentPath: string, candidatePath: string): boolean {
	return containsPath(resolveCanonicalPath(parentPath), resolveCanonicalPath(candidatePath));
}

/** Discovers the enclosing git repository's `toplevel` and `commonDir` without spawning git. */
export function findGitRepoInfo(dir: string): GitRepoInfo | undefined {
	let current = canonicalPath(dir);
	for (;;) {
		const dotGit = path.join(current, ".git");
		const stat = tryStat(dotGit);
		if (stat?.isDirectory()) {
			return { toplevel: current, commonDir: canonicalPath(dotGit) };
		}
		if (stat?.isFile()) {
			try {
				const raw = fs.readFileSync(dotGit, "utf8");
				const match = GITDIR_RE.exec(raw);
				if (match?.[1]) {
					const gitDir = canonicalPath(path.resolve(current, match[1]));
					const commonDirFile = path.join(gitDir, "commondir");
					let commonDir = gitDir;
					if (tryStat(commonDirFile)?.isFile()) {
						const relCommon = fs.readFileSync(commonDirFile, "utf8").split(/\r?\n/, 1)[0]?.trim();
						if (relCommon) commonDir = canonicalPath(path.resolve(gitDir, relCommon));
					}
					return { toplevel: current, commonDir };
				}
			} catch {
				return undefined;
			}
		}
		const parent = path.dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

// ---------------------------------------------------------------------------
// Shared `unbash` AST helpers

const EMPTY_FLAGS: ReadonlySet<string> = new Set();

export function isHomeExpansion(part: WordPart): boolean {
	if (part.type === "SimpleExpansion") return part.text === "$HOME";
	return part.type === "ParameterExpansion" && part.parameter === "HOME" && !part.operation && !part.prefix && !part.index;
}

export function wordPartText(part: WordPart, expandHome = false): string {
	switch (part.type) {
		case "Literal":
		case "Glob":
		case "SingleQuoted":
		case "AnsiCQuoted":
			return part.value;
		case "DoubleQuoted":
		case "LocaleString":
			return part.parts.map((child) => wordPartText(child, expandHome)).join("");
		default:
			return expandHome && isHomeExpansion(part) ? os.homedir() : part.text;
	}
}

export function joinContinuedLines(word: Word): Word {
	if (!word.text.includes("\\\n")) return word;
	const respell = (text: string, continued: string): string =>
		text.replace(/\\([\s\S])/g, (pair, next: string) => (next === "\n" ? continued : pair));
	const join = (part: WordPart): string =>
		part.type === "SingleQuoted" ? part.text : respell(part.text, part.type === "AnsiCQuoted" ? "\\\\\n" : "");
	const source = word.parts ? word.parts.map(join).join("") : respell(word.text, "");
	const command = parse(`: ${source}`).commands[0]?.command;
	const joined = command?.type === "Command" && command.args.length === 1 ? command.args[0] : undefined;
	return joined?.type === "Word" ? joined : word;
}

export function wordText(source: Word, expandHome = false): string {
	const word = expandHome ? joinContinuedLines(source) : source;
	const value = word.parts ? word.parts.map((part) => wordPartText(part, expandHome)).join("") : word.value;
	if (!expandHome) return value;
	const tilde = /^(?:[A-Za-z_][A-Za-z0-9_]*=)?~(?=\/|$)/.exec(word.text);
	return tilde ? value.slice(0, tilde[0].length - 1) + os.homedir() + value.slice(tilde[0].length) : value;
}

export function hereDocText(node: HereDoc): string {
	const { text, parts } = node.body;
	if (node.delimiter?.quoted) return text;
	return parts
		? parts.map((part) => wordPartText(part, true)).join("")
		: text.replace(/\\([$`\\\n])/g, (_pair, next: string) => (next === "\n" ? "" : next));
}

export function extractCommandWords(node: Command, expandHome = false): string[] {
	const words: string[] = [];
	if (node.name?.type === "Word") words.push(wordText(node.name, expandHome));
	for (const arg of node.args) {
		if (arg.type === "Word") words.push(wordText(arg, expandHome));
	}
	return words;
}

export function findShellInlineScript(args: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") return undefined;
		if (!arg.startsWith("-")) return undefined;
		if (arg === "-c" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
			return args[i + 1];
		}
	}
	return undefined;
}

interface WrapperOptionConfig {
	exactMatch?: boolean;
	valueShort: ReadonlySet<string>;
	valueLong: ReadonlySet<string>;
	chdirShort?: string;
	chdirLong?: string;
	allowBareDash?: boolean;
	splitStringShort?: string;
	splitStringLong?: string;
	stopOnShort?: ReadonlySet<string>;
	skipLeadingPositional?: boolean;
	isPrivilegeWrapper?: boolean;
}

const WRAPPER_CONFIGS: Readonly<Record<string, WrapperOptionConfig>> = {
	env: {
		valueShort: new Set(["u", "C", "S", "P", "a"]),
		valueLong: new Set(["--unset", "--chdir", "--split-string", "--argv0"]),
		chdirShort: "C",
		chdirLong: "--chdir",
		allowBareDash: true,
		splitStringShort: "S",
		splitStringLong: "--split-string",
	},
	sudo: {
		isPrivilegeWrapper: true,
		valueShort: new Set(["u", "g", "C", "D", "h", "p", "r", "t", "T", "U", "R", "a", "c"]),
		valueLong: new Set([
			"--user",
			"--group",
			"--close-from",
			"--chdir",
			"--host",
			"--prompt",
			"--role",
			"--type",
			"--command-timeout",
			"--other-user",
			"--chroot",
			"--auth-type",
			"--login-class",
		]),
		chdirShort: "D",
		chdirLong: "--chdir",
	},
	command: { exactMatch: true, valueShort: EMPTY_FLAGS, valueLong: EMPTY_FLAGS, stopOnShort: new Set(["v", "V"]) },
	nohup: { valueShort: EMPTY_FLAGS, valueLong: EMPTY_FLAGS },
	nice: { valueShort: new Set(["n"]), valueLong: new Set(["--adjustment"]) },
	timeout: { valueShort: new Set(["k", "s"]), valueLong: new Set(["--kill-after", "--signal"]), skipLeadingPositional: true },
	time: { valueShort: EMPTY_FLAGS, valueLong: EMPTY_FLAGS },
	exec: { valueShort: new Set(["a"]), valueLong: EMPTY_FLAGS },
};

function splitEnvString(value: string, expandHome: boolean): string[] {
	try {
		const parsed = parse(`: ${value}`);
		const first = parsed.commands[0]?.command;
		if (parsed.commands.length === 1 && first?.type === "Command") {
			return first.args.filter((arg): arg is Word => arg.type === "Word").map((w) => wordText(w, expandHome));
		}
	} catch {
		// Unparseable -S payload: ignore rather than breaking inspection of following words.
	}
	return [];
}

function consumeWrapperOptions(
	tokens: string[],
	startIdx: number,
	config: WrapperOptionConfig,
	baseCwd: string,
	expandHome: boolean,
): { idx: number; effectiveCwd: string; aborted?: boolean } {
	let idx = startIdx;
	let effectiveCwd = baseCwd;
	let usedSplitString = false;

	const applyOption = (value: string | undefined, isChdir: boolean, isSplit: boolean) => {
		if (!value) return;
		if (isChdir) effectiveCwd = resolveSymlinks(path.resolve(effectiveCwd, value));
		if (isSplit && !usedSplitString) {
			usedSplitString = true;
			const extra = splitEnvString(value, expandHome);
			if (extra.length > 0) tokens.splice(idx, 0, ...extra);
		}
	};

	while (idx < tokens.length) {
		const token = tokens[idx]!;
		if (token === "--") {
			idx++;
			break;
		}
		if (token === "-") {
			if (!config.allowBareDash) break;
			idx++;
			continue;
		}
		if (!token.startsWith("-")) break;

		if (token.startsWith("--")) {
			const eq = token.indexOf("=");
			if (eq >= 0) {
				const name = token.slice(0, eq);
				idx++;
				applyOption(token.slice(eq + 1), name === config.chdirLong, name === config.splitStringLong);
				continue;
			}
			if (config.valueLong.has(token)) {
				const value = tokens[idx + 1];
				idx += value !== undefined ? 2 : 1;
				applyOption(value, token === config.chdirLong, token === config.splitStringLong);
				continue;
			}
			idx++;
			continue;
		}

		if (config.stopOnShort && [...token.slice(1)].some((ch) => config.stopOnShort!.has(ch))) {
			return { idx: startIdx - 1, effectiveCwd: baseCwd, aborted: true };
		}
		let consumedValue = false;
		for (let j = 1; j < token.length; j++) {
			const ch = token[j]!;
			if (!config.valueShort.has(ch)) continue;
			const attached = token.slice(j + 1);
			const value = attached.length > 0 ? attached : tokens[idx + 1];
			idx += attached.length > 0 || value === undefined ? 1 : 2;
			applyOption(value, ch === config.chdirShort, ch === config.splitStringShort);
			consumedValue = true;
			break;
		}
		if (!consumedValue) idx++;
	}

	if (config.skipLeadingPositional && idx < tokens.length) idx++;
	return { idx, effectiveCwd };
}

export interface UnwrapCommandOptions {
	/** Unwrap `sudo` so callers inspecting target file paths see the underlying command (default: false). */
	unwrapPrivilegeWrappers?: boolean;
	/** Expand `~` / `$HOME` and line continuations when reading shell words (default: false). */
	expandHome?: boolean;
}

/**
 * Unwraps leading env assignments and wrapper commands (`env`, `command`, `nohup`, `nice`, `timeout`, `time`, `exec`,
 * and optionally `sudo`), tracking `-C`/`--chdir` effective working directory updates.
 */
export function unwrapCommand(
	command: Command,
	baseCwd: string,
	options: UnwrapCommandOptions = {},
): { words: string[]; effectiveCwd: string } {
	const expandHome = options.expandHome === true;
	const tokens = extractCommandWords(command, expandHome);
	let idx = 0;
	let effectiveCwd = baseCwd;
	while (idx < tokens.length) {
		const word = tokens[idx]!;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
			idx++;
			continue;
		}
		const base = path.basename(word);
		const config = Object.hasOwn(WRAPPER_CONFIGS, base) ? WRAPPER_CONFIGS[base] : undefined;
		if (!config) break;
		if (config.isPrivilegeWrapper && !options.unwrapPrivilegeWrappers) break;
		if (config.exactMatch && word !== base) break;
		const next = consumeWrapperOptions(tokens, idx + 1, config, effectiveCwd, expandHome);
		if (next.aborted) break;
		idx = next.idx;
		effectiveCwd = next.effectiveCwd;
	}
	return { words: tokens.slice(idx), effectiveCwd };
}
