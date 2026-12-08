import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type Command, forEachChild, type HereDoc, parse, type SyntaxNode, type Word, type WordPart } from "unbash";

export interface ProjectPolicy {
	allowedPaths: string[];
	defaultTtlMs: number;
}

export interface PathAccessOptions {
	targetPath: string;
	cwd: string;
	/** Take `targetPath` as written, as `resolveLiteralPath` does, instead of as a shell word. */
	literal?: boolean;
	sessionAllowed?: Iterable<string>;
	projectAllowed?: Iterable<string>;
}

export interface PathAccessEvaluation {
	allowed: boolean;
	resolvedPath: string;
	matchedRoot?: string;
	reason?: string;
}

const EMPTY_POLICY: ProjectPolicy = { allowedPaths: [], defaultTtlMs: 0 };
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function expandHomeTokens(input: string): string {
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
function resolveSymlinks(absPath: string, seen: Set<string>): string {
	const trailing: string[] = [];
	let current = absPath;

	while (true) {
		try {
			const real = fs.realpathSync(current);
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

export function resolveCanonicalPath(targetPath: string, baseCwd?: string, seen = new Set<string>()): string {
	const expanded = expandHomeTokens(targetPath);
	const resolved = baseCwd !== undefined ? path.resolve(resolveCanonicalPath(baseCwd, undefined, seen), expanded) : path.resolve(expanded);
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

export function scratchDir(cwd: string): string {
	return path.join(resolveCanonicalPath(cwd), ".pi", "scratch");
}

export function legacyWorkspacesDir(cwd: string): string {
	return path.join(resolveCanonicalPath(cwd), ".pi", "workspaces");
}

export function policyFilePath(cwd: string): string {
	return path.join(scratchDir(cwd), "policy.json");
}

export function legacyPolicyFilePath(cwd: string): string {
	return path.join(legacyWorkspacesDir(cwd), "policy.json");
}

export function projectGitFilePath(cwd: string): string {
	return path.join(resolveCanonicalPath(cwd), ".git");
}

/** Ensures `<cwd>/.pi/scratch` and `<cwd>/.pi/scratch/.gitignore` (`*\n`) exist without touching `<cwd>/.gitignore`. */
export async function ensureScratchClosure(cwd: string): Promise<string> {
	const dir = scratchDir(cwd);
	await mkdir(dir, { recursive: true });
	const gitignorePath = path.join(dir, ".gitignore");
	try {
		if ((await readFile(gitignorePath, "utf8")).split(/\r?\n/).some((line) => line.trim() === "*")) return dir;
	} catch {
		// Create .gitignore below.
	}
	await writeFile(gitignorePath, "*\n", "utf8");
	return dir;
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

export function writeJsonAtomicSync(filePath: string, data: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		fs.renameSync(tempPath, filePath);
	} finally {
		try {
			fs.rmSync(tempPath, { force: true });
		} catch {
			// Ignore cleanup error.
		}
	}
}

async function parsePolicyFile(file: string, cwd: string): Promise<ProjectPolicy> {
	const raw = JSON.parse(await readFile(file, "utf8")) as { allowedPaths?: unknown; defaultTtlMs?: unknown } | null;
	const allowedPaths = Array.isArray(raw?.allowedPaths)
		? [
				...new Set(
					raw.allowedPaths
						.filter((item): item is string => typeof item === "string" && item.length > 0)
						.map((item) => resolveLiteralPath(item, cwd)),
				),
			]
		: [];
	const defaultTtlMs =
		typeof raw?.defaultTtlMs === "number" && Number.isFinite(raw.defaultTtlMs) && raw.defaultTtlMs >= 0 ? raw.defaultTtlMs : 0;
	return { allowedPaths, defaultTtlMs };
}

/** Reads `<cwd>/.pi/scratch/policy.json`, falling back to legacy `<cwd>/.pi/workspaces/policy.json`. */
export async function readProjectPolicy(cwd: string): Promise<ProjectPolicy> {
	for (const file of [policyFilePath(cwd), legacyPolicyFilePath(cwd)]) {
		if (!fs.existsSync(file)) continue;
		try {
			return await parsePolicyFile(file, cwd);
		} catch {
			return { ...EMPTY_POLICY, allowedPaths: [] };
		}
	}
	return { ...EMPTY_POLICY, allowedPaths: [] };
}

async function updateProjectPolicy(
	cwd: string,
	targetPath: string,
	literal: boolean,
	update: (allowedPaths: string[], canonical: string) => string[],
): Promise<string> {
	const canonical = literal ? resolveLiteralPath(targetPath, cwd) : resolveCanonicalPath(targetPath, cwd);
	const policy = await readProjectPolicy(cwd);
	await ensureScratchClosure(cwd);
	writeJsonAtomicSync(policyFilePath(cwd), {
		allowedPaths: update(policy.allowedPaths, canonical),
		...(policy.defaultTtlMs > 0 ? { defaultTtlMs: policy.defaultTtlMs } : {}),
	});
	return canonical;
}

export function allowProjectPath(cwd: string, targetPath: string, literal = false): Promise<string> {
	return updateProjectPolicy(cwd, targetPath, literal, (paths, canonical) => [...new Set([...paths, canonical])]);
}

export function denyProjectPath(cwd: string, targetPath: string): Promise<string> {
	return updateProjectPolicy(cwd, targetPath, false, (paths, canonical) => paths.filter((entry) => entry !== canonical));
}

function tryStat(targetPath: string): fs.Stats | undefined {
	try {
		return fs.statSync(targetPath);
	} catch {
		return undefined;
	}
}

const isExistingDirectory = (p: string): boolean => tryStat(p)?.isDirectory() ?? false;
const isExistingFile = (p: string): boolean => tryStat(p)?.isFile() ?? false;

function isValidGitCommonDir(dir: string): boolean {
	return (
		isExistingDirectory(dir) &&
		isExistingFile(path.join(dir, "HEAD")) &&
		isExistingDirectory(path.join(dir, "objects")) &&
		(isExistingDirectory(path.join(dir, "refs")) || isExistingDirectory(path.join(dir, "reftable")))
	);
}

function readCommondir(gitDir: string): string | undefined {
	const commondirFile = path.join(gitDir, "commondir");
	if (!isExistingFile(commondirFile)) return undefined;
	try {
		const firstLine = fs.readFileSync(commondirFile, "utf8").split(/\r?\n/, 1)[0]?.trim();
		return firstLine ? resolveSymlinks(path.resolve(gitDir, firstLine), new Set<string>()) : undefined;
	} catch {
		return undefined;
	}
}

function resolveValidatedGitDirs(gitDir: string): string[] {
	if (!isExistingDirectory(gitDir)) return [];
	const commonDir = readCommondir(gitDir);
	if (commonDir !== undefined && isExistingFile(path.join(gitDir, "HEAD")) && isValidGitCommonDir(commonDir)) {
		return commonDir === gitDir ? [gitDir] : [gitDir, commonDir];
	}
	return isValidGitCommonDir(gitDir) ? [gitDir] : [];
}

function resolveGitCommonDirsFromCanonical(canonicalCwd: string): string[] {
	let current = canonicalCwd;
	while (true) {
		const dotGit = path.join(current, ".git");
		const stat = tryStat(dotGit);
		if (!stat) {
			try {
				fs.lstatSync(dotGit);
				return []; // Broken symlink at .git: stop rather than walking past it.
			} catch {
				const parent = path.dirname(current);
				if (parent === current) return [];
				current = parent;
				continue;
			}
		}
		if (stat.isDirectory()) return resolveValidatedGitDirs(resolveSymlinks(dotGit, new Set<string>()));
		if (!stat.isFile()) return [];
		try {
			const firstLine = fs.readFileSync(dotGit, "utf8").split(/\r?\n/, 1)[0] ?? "";
			const rawGitDir = /^gitdir:\s*(.+)$/.exec(firstLine)?.[1]?.trim();
			return rawGitDir ? resolveValidatedGitDirs(resolveSymlinks(path.resolve(current, rawGitDir), new Set<string>())) : [];
		} catch {
			return [];
		}
	}
}

export function resolveGitCommonDirs(cwd: string): string[] {
	return resolveGitCommonDirsFromCanonical(resolveCanonicalPath(cwd));
}

function isRelativeParentTraversal(rawTarget: string, literal = false): boolean {
	const expanded = literal ? rawTarget : expandHomeTokens(rawTarget);
	return !path.isAbsolute(expanded) && (expanded === ".." || expanded.startsWith("../") || expanded.startsWith("..\\"));
}

export function evaluatePathAccess(options: PathAccessOptions): PathAccessEvaluation {
	const canonicalCwd = resolveCanonicalPath(options.cwd);
	const resolvedPath = options.literal
		? resolveLiteralPath(options.targetPath, canonicalCwd)
		: resolveCanonicalPath(options.targetPath, canonicalCwd);
	const isInside = (root: string): boolean => containsPath(root, resolvedPath);

	if (resolvedPath === "/dev/null") return { allowed: true, resolvedPath, matchedRoot: "/dev/null" };
	if (isInside(canonicalCwd)) return { allowed: true, resolvedPath, matchedRoot: canonicalCwd };

	for (const gitDir of resolveGitCommonDirsFromCanonical(canonicalCwd)) {
		if (isInside(gitDir)) return { allowed: true, resolvedPath, matchedRoot: gitDir };
	}

	for (const group of [options.sessionAllowed, options.projectAllowed]) {
		if (!group) continue;
		for (const allowedEntry of group) {
			const canonicalAllowed = resolveLiteralPath(allowedEntry, canonicalCwd);
			if (containsPath(canonicalAllowed, resolvedPath)) {
				return { allowed: true, resolvedPath, matchedRoot: canonicalAllowed };
			}
		}
	}

	// Allow /tmp and os.tmpdir() unless it is a sibling of <cwd> inside a tmpdir sandbox or a `../` traversal.
	if (!isRelativeParentTraversal(options.targetPath, options.literal)) {
		for (const tmpRoot of new Set([resolveCanonicalPath(os.tmpdir()), resolveCanonicalPath("/tmp")])) {
			if (!isInside(tmpRoot)) continue;
			if (containsPath(tmpRoot, canonicalCwd)) {
				const firstSegment = path.relative(tmpRoot, canonicalCwd).split(/[\\/]/)[0];
				if (firstSegment && isInside(path.join(tmpRoot, firstSegment))) continue;
			}
			return { allowed: true, resolvedPath, matchedRoot: tmpRoot };
		}
	}

	return {
		allowed: false,
		resolvedPath,
		reason: `Path "${resolvedPath}" is outside the project working directory "${canonicalCwd}". Use "${scratchDir(options.cwd)}" for scratch directories or "/tmp" for temporary files.`,
	};
}

/** Returns `<name>` if `targetPath` resolves inside `<cwd>/.pi/scratch/<name>` (excluding hidden/policy files). */
export function extractScratchNameFromPath(targetPath: string, cwd: string, literal = false): string | undefined {
	const root = scratchDir(cwd);
	const resolved = literal ? resolveLiteralPath(targetPath, cwd) : resolveCanonicalPath(targetPath, cwd);
	if (resolved === root || !containsPath(root, resolved)) return undefined;
	const firstSegment = path.relative(root, resolved).split(/[\\/]/)[0];
	return !firstSegment || firstSegment.startsWith(".") || firstSegment === "policy.json" ? undefined : firstSegment;
}

const LOCAL_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const WRITE_REDIRECTS = new Set([">", ">>", ">|", "&>", "&>>", "<>", ">&"]);
const SHELL_PSEUDO_DEVICE = /^\/dev\/(?:null|stdin|stdout|stderr|tty|fd\/\d+|tcp\/.*|udp\/.*)$/;
const EMPTY_FLAGS: ReadonlySet<string> = new Set();

function isHomeExpansion(part: WordPart): boolean {
	if (part.type === "SimpleExpansion") return part.text === "$HOME";
	return part.type === "ParameterExpansion" && part.parameter === "HOME" && !part.operation && !part.prefix && !part.index;
}

function partValue(part: WordPart): string {
	switch (part.type) {
		case "Literal":
		case "Glob":
		case "SingleQuoted":
		case "AnsiCQuoted":
			return part.value;
		case "DoubleQuoted":
		case "LocaleString":
			return part.parts.map(partValue).join("");
		default:
			return isHomeExpansion(part) ? os.homedir() : part.text;
	}
}

function joinContinuedLines(word: Word): Word {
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

function bashWordValue(source: Word): string {
	const word = joinContinuedLines(source);
	const value = word.parts ? word.parts.map(partValue).join("") : word.value;
	const tilde = /^(?:[A-Za-z_][A-Za-z0-9_]*=)?~(?=\/|$)/.exec(word.text);
	return tilde ? value.slice(0, tilde[0].length - 1) + os.homedir() + value.slice(tilde[0].length) : value;
}

function hereDocText(node: HereDoc): string {
	const { text, parts } = node.body;
	if (node.delimiter?.quoted) return text;
	return parts ? parts.map(partValue).join("") : text.replace(/\\([$`\\\n])/g, (_pair, next: string) => (next === "\n" ? "" : next));
}

function resolveBashWord(word: string, effectiveCwd: string): string {
	return resolveSymlinks(path.resolve(effectiveCwd, word), new Set<string>());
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
};

function splitEnvString(value: string): string[] {
	try {
		const parsed = parse(`: ${value}`);
		const first = parsed.commands[0]?.command;
		if (parsed.commands.length === 1 && first?.type === "Command") {
			return first.args.filter((arg): arg is Word => arg.type === "Word").map(bashWordValue);
		}
	} catch {
		// Unparseable -S payload: ignore it rather than breaking inspection of following words.
	}
	return [];
}

function consumeWrapperOptions(
	tokens: string[],
	startIdx: number,
	config: WrapperOptionConfig,
	baseCwd: string,
): { idx: number; effectiveCwd: string; aborted?: boolean } {
	let idx = startIdx;
	let effectiveCwd = baseCwd;
	let usedSplitString = false;

	const applyOption = (value: string | undefined, isChdir: boolean, isSplit: boolean) => {
		if (!value) return;
		if (isChdir) effectiveCwd = resolveBashWord(value, effectiveCwd);
		if (isSplit && !usedSplitString) {
			usedSplitString = true;
			const extra = splitEnvString(value);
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

function unwrapCommand(command: Command, baseCwd: string): { words: string[]; effectiveCwd: string } {
	const tokens = [command.name, ...command.args].filter((arg): arg is Word => arg?.type === "Word").map(bashWordValue);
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
		if (!config || (config.exactMatch && word !== base)) break;
		const next = consumeWrapperOptions(tokens, idx + 1, config, effectiveCwd);
		if (next.aborted) break;
		idx = next.idx;
		effectiveCwd = next.effectiveCwd;
	}
	return { words: tokens.slice(idx), effectiveCwd };
}

function isLocalShell(node: SyntaxNode, baseCwd: string): boolean {
	if (node.type !== "Command") return false;
	const verb = unwrapCommand(node, baseCwd).words[0];
	return verb !== undefined && LOCAL_SHELLS.has(path.basename(verb));
}

const MUTATING_VERBS = new Set([
	"mkdir",
	"touch",
	"rm",
	"rmdir",
	"cp",
	"mv",
	"ln",
	"install",
	"tee",
	"dd",
	"tar",
	"unzip",
	"npm",
	"pnpm",
	"yarn",
	"cargo",
]);
const MODE_VALUE_FLAGS = new Set(["-m", "--mode"]);
const GIT_CLONE_VALUE_FLAGS = new Set([
	"-b",
	"--branch",
	"-o",
	"--origin",
	"--depth",
	"--reference",
	"--separate-git-dir",
	"-c",
	"--config",
	"--upload-pack",
	"--template",
	"--jobs",
	"-j",
	"--filter",
]);
const GIT_INIT_VALUE_FLAGS = new Set(["-b", "--initial-branch", "--template", "--separate-git-dir", "--object-format", "--ref-format"]);
const GIT_WORKTREE_ADD_VALUE_FLAGS = new Set(["-b", "-B", "--reason"]);
const CP_LN_MV_OTHER_VALUE_SHORT = new Set(["S"]);
const INSTALL_OTHER_VALUE_SHORT = new Set(["B", "f", "g", "h", "l", "m", "M", "N", "o", "S", "T"]);
const TAR_OTHER_VALUE_SHORT = new Set(["b", "H", "I", "K", "L", "N", "T", "V", "X"]);

function extractPositionals(args: string[], valueFlags: ReadonlySet<string>, stopAtDoubleDash = false): string[] {
	const positionals: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const token = args[i]!;
		if (stopAtDoubleDash && token === "--") {
			positionals.push(...args.slice(i + 1));
			break;
		}
		if (valueFlags.has(token)) {
			i++;
			continue;
		}
		if (!token.startsWith("-")) positionals.push(token);
	}
	return positionals;
}

function extractGitTargets(args: string[], baseCwd: string): string[] {
	let gitCwd = baseCwd;
	let idx = 0;
	while (idx < args.length) {
		const arg = args[idx]!;
		if (arg === "-C" && args[idx + 1]) {
			gitCwd = resolveBashWord(args[idx + 1]!, gitCwd);
			idx += 2;
		} else if (arg.startsWith("-C") && arg.length > 2) {
			gitCwd = resolveBashWord(arg.slice(2), gitCwd);
			idx++;
		} else if (arg.startsWith("-")) {
			idx++;
		} else {
			break;
		}
	}

	const subcommand = args[idx];
	if (!subcommand) return [];
	const rest = args.slice(idx + 1);

	if (subcommand === "clone") {
		const pos = extractPositionals(rest, GIT_CLONE_VALUE_FLAGS);
		if (pos.length >= 2) return [resolveBashWord(pos[1]!, gitCwd)];
		if (pos.length === 1) return [resolveBashWord(path.basename(pos[0]!.replace(/\/+$/, ""), ".git") || "repo", gitCwd)];
		return [gitCwd];
	}
	if (subcommand === "init") {
		const pos = extractPositionals(rest, GIT_INIT_VALUE_FLAGS);
		return [pos[0] ? resolveBashWord(pos[0], gitCwd) : gitCwd];
	}
	if (subcommand === "worktree" && rest[0] === "add") {
		const pos = extractPositionals(rest.slice(1), GIT_WORKTREE_ADD_VALUE_FLAGS);
		return pos[0] ? [resolveBashWord(pos[0], gitCwd)] : [];
	}
	return [];
}

function optionValue(args: string[], names: string[]): string | undefined {
	let value: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		for (const name of names) {
			if (arg === name && args[i + 1]) value = args[i + 1];
			else if (name.startsWith("--") && arg.startsWith(`${name}=`)) value = arg.slice(name.length + 1);
		}
	}
	return value;
}

function scanTargetDirArgs(args: string[], otherValueShort: ReadonlySet<string>): { targetDirs: string[]; positionals: string[] } {
	const targetDirs: string[] = [];
	const positionals: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") {
			positionals.push(...args.slice(i + 1));
			break;
		}
		if (arg === "-t" || arg === "--target-directory") {
			if (args[i + 1]) targetDirs.push(args[++i]!);
			continue;
		}
		if (arg.startsWith("--target-directory=")) {
			const dir = arg.slice("--target-directory=".length);
			if (dir) targetDirs.push(dir);
			continue;
		}
		if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
			for (let j = 1; j < arg.length; j++) {
				const ch = arg[j]!;
				if (ch === "t") {
					const val = arg.slice(j + 1) || args[++i];
					if (val) targetDirs.push(val);
					break;
				}
				if (otherValueShort.has(ch)) break;
			}
			continue;
		}
		if (!arg.startsWith("-")) positionals.push(arg);
	}
	return { targetDirs, positionals };
}

/** Archive written by `tar -c/-r/-u`, or the `-C`/`--directory` extraction directories otherwise. */
function extractTarTargets(args: string[], effectiveCwd: string): string[] {
	let archive: string | undefined;
	const directories: string[] = [];
	let tarCwd = effectiveCwd;
	let writesArchive = false;
	const pushDir = (dir: string | undefined) => {
		if (!dir) return;
		tarCwd = resolveBashWord(dir, tarCwd);
		directories.push(tarCwd);
	};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") break;
		if (arg === "-C" || arg === "--directory") {
			if (args[i + 1] !== undefined) pushDir(args[++i]);
			continue;
		}
		if (arg === "-f" || arg === "--file") {
			if (args[i + 1] !== undefined) archive = args[++i];
			continue;
		}
		if (arg.startsWith("--directory=")) {
			pushDir(arg.slice("--directory=".length));
			continue;
		}
		if (arg.startsWith("--file=")) {
			archive = arg.slice("--file=".length);
			continue;
		}
		if (arg === "--create" || arg === "--append" || arg === "--update") {
			writesArchive = true;
			continue;
		}
		if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
			for (let j = 1; j < arg.length; j++) {
				const ch = arg[j]!;
				if (!/[A-Za-z]/.test(ch)) break;
				if (ch === "C" || ch === "f") {
					const val = arg.slice(j + 1) || (args[i + 1] !== undefined ? args[++i] : undefined);
					if (ch === "C") pushDir(val);
					else archive = val;
					break;
				}
				if (TAR_OTHER_VALUE_SHORT.has(ch)) break;
				if (ch === "c" || ch === "r" || ch === "u") writesArchive = true;
			}
			continue;
		}
		if (i === 0 && /^[A-Za-z]+$/.test(arg)) {
			if (/[cru]/.test(arg)) writesArchive = true;
			if (arg.endsWith("f") && args[i + 1]) archive = args[++i];
		}
	}
	if (writesArchive) return archive && archive !== "-" ? [resolveBashWord(archive, effectiveCwd)] : [];
	return directories;
}

interface BashWalkVisitor {
	command(words: string[], effectiveCwd: string): void;
	writeRedirect(target: string, effectiveCwd: string): void;
}

function walkBashCommands(command: string, canonicalCwd: string, visitor: BashWalkVisitor): void {
	let effectiveCwd = canonicalCwd;
	let shellReadsStdin = false;
	let shellStdinCwd = canonicalCwd;

	const visit = (node: SyntaxNode): void => {
		switch (node.type) {
			case "Subshell":
			case "CommandExpansion":
			case "ProcessSubstitution":
			case "ArithmeticCommandExpansion": {
				const saved = effectiveCwd;
				forEachChild(node, visit);
				effectiveCwd = saved;
				return;
			}
			case "Pipeline": {
				const saved = { cwd: effectiveCwd, shellReadsStdin, shellStdinCwd };
				const localShellStage = node.commands.find((stage) => isLocalShell(stage, effectiveCwd));
				if (localShellStage) {
					shellReadsStdin = true;
					shellStdinCwd = unwrapCommand(localShellStage as Command, effectiveCwd).effectiveCwd;
				}
				for (const stage of node.commands) {
					effectiveCwd = saved.cwd;
					visit(stage);
				}
				({ cwd: effectiveCwd, shellReadsStdin, shellStdinCwd } = saved);
				return;
			}
			case "Redirected": {
				const before = effectiveCwd;
				visit(node.command);
				const after = effectiveCwd;
				effectiveCwd = before;
				for (const redirect of node.redirects) visit(redirect);
				effectiveCwd = after;
				return;
			}
			case "Redirect": {
				const target = node.target && bashWordValue(node.target);
				if (!target || !WRITE_REDIRECTS.has(node.operator) || SHELL_PSEUDO_DEVICE.test(target)) return;
				if (node.operator === ">&" && /^(?:\d+|-)$/.test(target)) return;
				visitor.writeRedirect(target, effectiveCwd);
				return;
			}
			case "HereDoc":
			case "HereString": {
				forEachChild(node, visit);
				const script = node.type === "HereDoc" ? hereDocText(node) : node.target && bashWordValue(node.target);
				if (shellReadsStdin && script) {
					const saved = effectiveCwd;
					effectiveCwd = shellStdinCwd;
					visit(parse(script));
					effectiveCwd = saved;
				}
				return;
			}
			case "Command": {
				const unwrapped = unwrapCommand(node, effectiveCwd);
				const saved = { shellReadsStdin, shellStdinCwd };
				if (unwrapped.words[0] !== undefined && LOCAL_SHELLS.has(path.basename(unwrapped.words[0]))) {
					shellReadsStdin = true;
					shellStdinCwd = unwrapped.effectiveCwd;
				}
				forEachChild(node, visit);
				({ shellReadsStdin, shellStdinCwd } = saved);
				const [verb, ...args] = unwrapped.words;
				if (!verb) return;
				visitor.command(unwrapped.words, unwrapped.effectiveCwd);
				if (verb === "cd" || verb === "pushd") {
					const dest = args.find((a) => !a.startsWith("-")) ?? os.homedir();
					if (dest !== "-") effectiveCwd = resolveBashWord(dest, unwrapped.effectiveCwd);
				}
				return;
			}
			default:
				forEachChild(node, visit);
		}
	};

	visit(parse(command));
}

export interface BashWriteTarget {
	path: string;
	deletes: boolean;
}

export interface BashCommandInspection {
	writeTargets: BashWriteTarget[];
	namedStateFile?: string;
}

const DELETING_VERBS = new Set(["rm", "rmdir"]);
const POSITIONAL_WRITE_VERBS = new Set(["mkdir", "touch", "rm", "rmdir", "tee"]);
const READ_ONLY_VERBS = new Set(["cat", "head", "tail", "wc", "ls", "stat", "test", "[", "diff", "cmp", "jq", "grep"]);

function createBashWriteTargetCollector(canonicalCwd: string): { visitor: BashWalkVisitor; results: () => BashWriteTarget[] } {
	const targets: string[] = [];
	const written = new Set<string>();
	let deleting = false;
	const push = (target: string) => {
		targets.push(target);
		if (!deleting) written.add(target);
	};
	const pushResolved = (raw: string, cwd: string) => push(resolveBashWord(raw, cwd));

	const inspectWords = (verb: string, args: string[], effectiveCwd: string): void => {
		if (!verb || verb === "cd" || verb === "pushd") return;

		if (verb === "git") {
			for (const target of extractGitTargets(args, effectiveCwd)) push(target);
			return;
		}
		if (POSITIONAL_WRITE_VERBS.has(verb)) {
			const positionals = extractPositionals(args, MODE_VALUE_FLAGS, true);
			for (const p of positionals) pushResolved(p, effectiveCwd);
			if (positionals.length === 0 && effectiveCwd !== canonicalCwd) push(effectiveCwd);
			return;
		}
		if (verb === "cp" || verb === "ln" || verb === "install" || verb === "mv") {
			const { targetDirs, positionals } = scanTargetDirArgs(
				args,
				verb === "install" ? INSTALL_OTHER_VALUE_SHORT : CP_LN_MV_OTHER_VALUE_SHORT,
			);
			if (verb === "mv") {
				for (const p of [...positionals, ...targetDirs]) pushResolved(p, effectiveCwd);
				if (positionals.length === 0 && targetDirs.length === 0 && effectiveCwd !== canonicalCwd) push(effectiveCwd);
			} else if (targetDirs.length > 0) {
				for (const dir of targetDirs) pushResolved(dir, effectiveCwd);
			} else if (positionals.length >= 2) {
				pushResolved(positionals[positionals.length - 1]!, effectiveCwd);
			} else if (effectiveCwd !== canonicalCwd) {
				push(effectiveCwd);
			}
			return;
		}
		if (verb === "cargo" && (args[0] === "new" || args[0] === "init")) {
			const dest = args.slice(1).find((arg) => !arg.startsWith("-"));
			push(dest ? resolveBashWord(dest, effectiveCwd) : effectiveCwd);
			return;
		}
		if (verb === "tar") {
			const tarTargets = extractTarTargets(args, effectiveCwd);
			if (tarTargets.length > 0) {
				for (const target of tarTargets) push(target);
				return;
			}
		}

		const explicitTarget =
			verb === "dd"
				? args.find((arg) => arg.startsWith("of="))?.slice(3)
				: verb === "unzip"
					? (optionValue(args, ["-d"]) ?? args.find((arg) => /^-d./.test(arg))?.slice(2))
					: verb === "npm" || verb === "pnpm" || verb === "yarn"
						? optionValue(args, ["--prefix", "-C", "--dir", "--cwd"])
						: undefined;
		if (explicitTarget) pushResolved(explicitTarget, effectiveCwd);
		else if (MUTATING_VERBS.has(verb) && effectiveCwd !== canonicalCwd) push(effectiveCwd);
	};

	return {
		visitor: {
			command: (words, effectiveCwd) => {
				const verb = words[0] ? path.basename(words[0]) : "";
				deleting = DELETING_VERBS.has(verb);
				inspectWords(verb, words.slice(1), effectiveCwd);
				deleting = false;
			},
			writeRedirect: (target, effectiveCwd) => pushResolved(target, effectiveCwd),
		},
		results: () => [...new Set(targets)].map((target) => ({ path: target, deletes: !written.has(target) })),
	};
}

function wordPathForms(word: string): string[] {
	const eq = word.indexOf("=");
	const forms = eq < 0 ? [word] : [word, word.slice(eq + 1)];
	const value = forms[1];
	if (value === "~" || value?.startsWith("~/")) forms.push(os.homedir() + value.slice(1));
	return forms.filter((form) => form !== "");
}

function createBashStateFileFinder(stateFiles: readonly string[]): { visitor: BashWalkVisitor; result: () => string | undefined } {
	const states = stateFiles.map((file) => ({
		file,
		resolved: resolveCanonicalPath(file).toLowerCase(),
		dir: resolveCanonicalPath(path.dirname(file)).toLowerCase(),
		name: path.basename(file).toLowerCase(),
	}));
	let named: string | undefined;

	return {
		visitor: {
			command: (words, effectiveCwd) => {
				if (named || states.length === 0 || READ_ONLY_VERBS.has(words[0]!)) return;
				const resolved = words.map((word) => wordPathForms(word).map((form) => resolveBashWord(form, effectiveCwd).toLowerCase()));
				named = states.find(
					(state) =>
						resolved.some((forms) => forms.includes(state.resolved)) ||
						resolved.some(
							(forms, index) =>
								forms.includes(state.dir) &&
								words.some((other, otherIndex) => otherIndex !== index && path.basename(other).toLowerCase() === state.name),
						),
				)?.file;
			},
			writeRedirect: () => {},
		},
		result: () => named,
	};
}

export function inspectBashCommand(
	command: string,
	cwd: string,
	projectCwd?: string,
	stateFiles: readonly string[] = [],
): BashCommandInspection {
	const startCwd = resolveCanonicalPath(cwd);
	const canonicalCwd = projectCwd !== undefined && projectCwd !== cwd ? resolveCanonicalPath(projectCwd) : startCwd;
	const collector = createBashWriteTargetCollector(canonicalCwd);
	const finder = stateFiles.length > 0 ? createBashStateFileFinder(stateFiles) : undefined;

	walkBashCommands(command, startCwd, {
		command: (words, effectiveCwd) => {
			collector.visitor.command(words, effectiveCwd);
			finder?.visitor.command(words, effectiveCwd);
		},
		writeRedirect: (target, effectiveCwd) => collector.visitor.writeRedirect(target, effectiveCwd),
	});

	return { writeTargets: collector.results(), namedStateFile: finder?.result() };
}

interface CliWriteArgvSpec {
	globalValueFlags: ReadonlySet<string>;
	writeValueFlags: ReadonlySet<string>;
	subcommandValueFlags: Readonly<Record<string, ReadonlySet<string>>>;
	ignoreHelpFlags: boolean;
	extraCaptureFlags?: Readonly<Record<string, ReadonlySet<string>>>;
}

interface CliWriteArgvScan {
	subcommand?: string;
	positionals: string[];
	flagWriteTargets: string[];
	capturedFlags: Map<string, string>;
	helpRequested: boolean;
}

function matchFlagValue(
	tokens: readonly string[],
	index: number,
	flagNames: ReadonlySet<string>,
): { flag: string; value: string | undefined; step: number } | undefined {
	const token = tokens[index]!;
	const eq = token.indexOf("=");
	if (eq > 0) {
		const flag = token.slice(0, eq);
		if (flagNames.has(flag)) return { flag, value: token.slice(eq + 1), step: 0 };
	}
	if (flagNames.has(token)) return { flag: token, value: tokens[index + 1], step: 1 };
	return undefined;
}

function scanCliWriteArgv(tokens: readonly string[], spec: CliWriteArgvSpec): CliWriteArgvScan {
	const positionals: string[] = [];
	const flagWriteTargets: string[] = [];
	const capturedFlags = new Map<string, string>();
	let subcommand: string | undefined;
	let valueFlags: ReadonlySet<string> = EMPTY_FLAGS;
	let captureFlags: ReadonlySet<string> = EMPTY_FLAGS;
	let helpRequested = false;

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token === "--") {
			if (subcommand === undefined) {
				if (i + 1 < tokens.length) {
					subcommand = tokens[i + 1];
					if (!helpRequested) positionals.push(...tokens.slice(i + 2));
				}
			} else {
				positionals.push(...tokens.slice(i + 1));
			}
			break;
		}
		if (
			spec.ignoreHelpFlags &&
			(token === "--help" || token === "-h" || (subcommand === undefined && (token === "--version" || token === "-V")))
		) {
			helpRequested = true;
			continue;
		}
		const writeMatch = matchFlagValue(tokens, i, spec.writeValueFlags);
		if (writeMatch) {
			if (writeMatch.value) flagWriteTargets.push(writeMatch.value);
			i += writeMatch.step;
			continue;
		}
		if (captureFlags.size > 0) {
			const captureMatch = matchFlagValue(tokens, i, captureFlags);
			if (captureMatch) {
				if (captureMatch.value) capturedFlags.set(captureMatch.flag, captureMatch.value);
				i += captureMatch.step;
				continue;
			}
		}
		if (spec.globalValueFlags.has(token) || valueFlags.has(token)) {
			i++;
			continue;
		}
		if (token.startsWith("-")) continue;
		if (subcommand === undefined) {
			subcommand = token;
			if (helpRequested) break;
			valueFlags = Object.hasOwn(spec.subcommandValueFlags, subcommand) ? spec.subcommandValueFlags[subcommand]! : EMPTY_FLAGS;
			captureFlags =
				spec.extraCaptureFlags && Object.hasOwn(spec.extraCaptureFlags, subcommand) ? spec.extraCaptureFlags[subcommand]! : EMPTY_FLAGS;
		} else {
			positionals.push(token);
		}
	}

	return { subcommand, positionals, flagWriteTargets, capturedFlags, helpRequested };
}

const AGENT_BROWSER_ARGV_SPEC: CliWriteArgvSpec = {
	globalValueFlags: new Set([
		"--session",
		"-s",
		"--cdp",
		"--provider",
		"-p",
		"--engine",
		"--config",
		"--namespace",
		"--profile",
		"--allowed-domains",
		"--idle-timeout",
		"--user-agent",
		"--proxy",
		"--headers",
		"--session-name",
		"--executable-path",
		"--extensions",
		"--args",
		"--proxy-bypass",
		"--state",
		"--download-path",
	]),
	writeValueFlags: new Set(["--profile", "--download-path"]),
	subcommandValueFlags: {
		screenshot: new Set(["--selector", "-S", "--format", "--quality", "-q", "--clip"]),
		pdf: new Set(["--format", "--margin", "--scale", "--header-template", "--footer-template", "--width", "--height", "--page-ranges"]),
	},
	ignoreHelpFlags: false,
};

const AGENT_DESKTOP_ARGV_SPEC: CliWriteArgvSpec = {
	globalValueFlags: new Set([
		"--session",
		"--agent-id",
		"--trace",
		"--wait-for",
		"-w",
		"--wait-for-gone",
		"--wait-timeout",
		"--screenshot",
	]),
	writeValueFlags: new Set(["--screenshot", "--trace"]),
	subcommandValueFlags: {
		screenshot: new Set(["--app", "--window-id", "--screen", "--format", "--quality"]),
		trace: new Set(["--out", "--limit"]),
	},
	ignoreHelpFlags: true,
	extraCaptureFlags: { trace: new Set(["--out"]) },
};

export function extractAgentBrowserWriteTargets(argv: readonly string[], cwd: string): string[] {
	const { subcommand, positionals, flagWriteTargets } = scanCliWriteArgv(argv, AGENT_BROWSER_ARGV_SPEC);
	const rawTargets = [...flagWriteTargets];

	if ((subcommand === "screenshot" || subcommand === "pdf") && positionals[0]) {
		rawTargets.push(positionals[0]);
	} else if (
		((subcommand === "trace" && (positionals[0] === "start" || positionals[0] === "stop")) ||
			(subcommand === "state" && positionals[0] === "save") ||
			(subcommand === "record" && (positionals[0] === "start" || positionals[0] === "restart"))) &&
		positionals[1]
	) {
		rawTargets.push(positionals[1]);
	} else if (subcommand === "download" && positionals.length > 0) {
		rawTargets.push(positionals[positionals.length >= 2 ? 1 : 0]!);
	}

	return [...new Set(rawTargets.map((target) => resolveLiteralPath(target, cwd)))];
}

export function normalizeAgentDesktopCwd(rawCwd?: string): string | undefined {
	if (typeof rawCwd !== "string") return undefined;
	const trimmed = rawCwd.trim();
	if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
	const stripped = trimmed.replace(/^@/, "").trim();
	return !stripped || stripped.toLowerCase() === "none" ? undefined : stripped;
}

export function extractAgentDesktopWriteTargets(argv: readonly string[], cwd: string): string[] {
	const cleaned = argv.filter((arg): arg is string => typeof arg === "string" && arg.trim().length > 0);
	const { subcommand, positionals, flagWriteTargets, capturedFlags, helpRequested } = scanCliWriteArgv(cleaned, AGENT_DESKTOP_ARGV_SPEC);
	const rawTargets = [...flagWriteTargets];

	if (subcommand && !helpRequested) {
		if (subcommand === "screenshot" && positionals[0]) rawTargets.push(positionals[0]);
		else if (subcommand === "trace" && positionals[0] === "export") rawTargets.push(capturedFlags.get("--out") ?? ".");
	}

	return [...new Set(rawTargets.map((target) => resolveLiteralPath(target, cwd)))];
}
