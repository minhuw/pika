/**
 * Static Bash/POSIX command-line analyzer powered by `unbash` AST.
 * Extracts concise, ordered binary / tool names (e.g. `git`, `gh`, `pnpm`, `cargo`, `vitest`, `curl`, `rg`)
 * for compact Worklog rows without hand-rolling a shell lexer or executing shell code.
 */
import {
	type AndOr,
	type Command,
	type CommandNode,
	forEachChild,
	type Pipeline,
	type PipelineNode,
	parse,
	type Redirection,
	type SyntaxNode,
	type Word,
	type WordPart,
} from "unbash";

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Shell plumbing builtins dropped when more meaningful commands are present in the same command line. */
const PLUMBING_BUILTINS = new Set([
	"cd",
	"pushd",
	"popd",
	"echo",
	"printf",
	"true",
	"false",
	"export",
	"local",
	"declare",
	"typeset",
	"readonly",
	"set",
	"unset",
	"shopt",
	"pwd",
	"test",
	"[",
	"sleep",
	"wait",
	"exit",
	"return",
	"shift",
	"read",
	":",
	".",
	"source",
]);

/** Pipe-truncation / formatting filters dropped only when downstream of a primary command in a pipeline. */
const PIPE_FILTER_BINS = new Set(["head", "tail", "tee", "tr", "cut", "sort", "uniq", "wc", "xargs", "cat"]);

/** Shell interpreters whose `-c` inline scripts are recursively unwrapped. */
const SHELL_INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

/** Transparent wrapper binaries whose flags are skipped to reveal the underlying command. */
const WRAPPER_FLAGS_WITH_ARG: Readonly<Record<string, ReadonlySet<string>>> = {
	env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string", "-P", "-a", "--argv0"]),
	sudo: new Set(["-u", "--user", "-g", "--group", "-C", "-D", "--chdir", "-h", "-p", "-r", "-t"]),
	timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
	nice: new Set(["-n", "--adjustment"]),
	ionice: new Set(["-c", "-n", "-p"]),
	nohup: new Set(),
	command: new Set(),
	exec: new Set(["-a"]),
	stdbuf: new Set(["-i", "-o", "-e"]),
};

/** Runner CLIs whose flags are skipped to check for `exec`/`dlx`/`x`/`uv run` delegation to an inner binary. */
const DELEGATE_RUNNER_FLAGS_WITH_ARG: Readonly<Record<string, ReadonlySet<string>>> = {
	pnpm: new Set(["-C", "--dir", "-F", "--filter", "--workspace-root", "--reporter"]),
	npm: new Set(["--prefix", "-C", "--workspace", "-w"]),
	yarn: new Set(["--cwd"]),
	bun: new Set(["--cwd", "--config", "-c"]),
	uv: new Set(["--directory", "--project", "--python"]),
};

/** Subcommands that simply delegate to another binary (`pnpm exec vitest`, `pnpm dlx biome`, `uv run pytest`). */
const EXEC_DELEGATE_SUBCOMMANDS = new Set(["exec", "dlx", "x"]);
const UNWRAP_RUNNERS = new Set(["npx", "pnpx", "bunx", "uvx"]);
const MAX_INLINE_SCRIPT_DEPTH = 3;

function wordPartText(part: WordPart): string {
	switch (part.type) {
		case "Literal":
		case "Glob":
		case "SingleQuoted":
		case "AnsiCQuoted":
			return part.value;
		case "DoubleQuoted":
		case "LocaleString":
			return part.parts.map(wordPartText).join("");
		default:
			return part.text;
	}
}

function wordText(word: Word): string {
	return word.parts ? word.parts.map(wordPartText).join("") : word.value;
}

function extractCommandWords(node: Command): string[] {
	const words: string[] = [];
	if (node.name) words.push(wordText(node.name));
	for (const arg of node.args) {
		words.push(arg.type === "Word" ? wordText(arg) : arg.text);
	}
	return words;
}

function binaryName(raw: string): string {
	const cleaned = raw.replace(/^['"]|['"]$/g, "");
	const slash = cleaned.lastIndexOf("/");
	return slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
}

function findShellInlineScript(args: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!;
		if (arg === "--") return undefined;
		if (!arg.startsWith("-")) return undefined;
		if (arg === "-c" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) return args[i + 1];
		if (arg === "-o" || arg === "+o") i += 1;
	}
	return undefined;
}

function unwrapCommandWords(words: readonly string[]): string[] {
	let idx = 0;
	while (idx < words.length) {
		const bin = binaryName(words[idx]!);
		if (bin in WRAPPER_FLAGS_WITH_ARG) {
			const valuedFlags = WRAPPER_FLAGS_WITH_ARG[bin]!;
			idx += 1;
			while (idx < words.length) {
				const w = words[idx]!;
				if (w === "--") {
					idx += 1;
					break;
				}
				if (ENV_ASSIGNMENT_RE.test(w)) {
					idx += 1;
					continue;
				}
				if (w.startsWith("-")) {
					idx += !w.includes("=") && valuedFlags.has(w) ? 2 : 1;
					continue;
				}
				// `timeout <duration> <cmd>` skips the positional duration argument.
				if (bin === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(w)) {
					idx += 1;
					continue;
				}
				break;
			}
			continue;
		}
		if (UNWRAP_RUNNERS.has(bin)) {
			idx += 1;
			while (idx < words.length && words[idx]!.startsWith("-")) {
				const w = words[idx]!;
				idx += !w.includes("=") && (w === "-p" || w === "--package" || w === "--from") ? 2 : 1;
			}
			continue;
		}
		break;
	}
	return words.slice(idx);
}

function formatSimpleCommand(rawWords: readonly string[]): { label: string; bin: string } | null {
	const words = unwrapCommandWords(rawWords);
	if (words.length === 0) return null;

	const first = words[0]!;
	if (first.startsWith("$") || first.startsWith("-")) return null;
	const bin = binaryName(first);
	if (!bin || !/^[A-Za-z0-9._@+:-]+$/.test(bin)) return null;

	// `python -m pytest ...` -> `pytest`
	if (/^python\d*(?:\.\d+)?$/.test(bin) && words[1] === "-m" && words[2] && !words[2].startsWith("-")) {
		const mod = binaryName(words[2]);
		return { label: mod, bin: mod };
	}

	// `bash scripts/e2e.sh` / `sh deploy.sh` -> script basename when invoking a script file
	if (SHELL_INTERPRETERS.has(bin) && words[1] && !words[1].startsWith("-") && /\.[a-z0-9]+$/i.test(words[1])) {
		const script = binaryName(words[1]);
		return { label: script, bin };
	}

	if (bin in DELEGATE_RUNNER_FLAGS_WITH_ARG) {
		const valuedFlags = DELEGATE_RUNNER_FLAGS_WITH_ARG[bin]!;
		let subIdx = 1;
		while (subIdx < words.length) {
			const w = words[subIdx]!;
			if (w === "--") break;
			if (w.startsWith("-")) {
				subIdx += !w.includes("=") && valuedFlags.has(w) ? 2 : 1;
				continue;
			}
			break;
		}
		const sub = words[subIdx];
		if (sub && !sub.startsWith("-") && !sub.includes("/") && /^[A-Za-z0-9:_-]+$/.test(sub)) {
			if (EXEC_DELEGATE_SUBCOMMANDS.has(sub) && words[subIdx + 1]) {
				const delegated = formatSimpleCommand(words.slice(subIdx + 1));
				if (delegated) return delegated;
			}
			if (bin === "uv" && sub === "run" && words[subIdx + 1]) {
				const delegated = formatSimpleCommand(words.slice(subIdx + 1));
				if (delegated) return delegated;
			}
		}
	}

	return { label: bin, bin };
}

function pushUnique(list: string[], label: string): void {
	if (!list.includes(label)) list.push(label);
}

function collectFromScript(source: string, primary: string[], fallback: string[], declaredFunctions: Set<string>, depth: number): void {
	let ast: ReturnType<typeof parse>;
	try {
		ast = parse(source);
	} catch {
		return;
	}

	const recordCommand = (node: Command, pipedFromPrev: boolean) => {
		if (!node.name) {
			// Assignment-only statement such as `HTML=$(curl -s http://...)`: inspect RHS command expansions.
			for (const pref of node.prefix) {
				if (pref.type === "Assignment") visit(pref, false);
			}
			return;
		}
		const rawWords = extractCommandWords(node);
		const unwrapped = unwrapCommandWords(rawWords);
		const firstBin = unwrapped[0] ? binaryName(unwrapped[0]) : "";
		if (firstBin && declaredFunctions.has(firstBin)) return;

		if (depth < MAX_INLINE_SCRIPT_DEPTH && SHELL_INTERPRETERS.has(firstBin)) {
			const inline = findShellInlineScript(unwrapped.slice(1));
			if (inline) {
				const innerPrimary: string[] = [];
				const innerFallback: string[] = [];
				collectFromScript(inline, innerPrimary, innerFallback, declaredFunctions, depth + 1);
				if (innerPrimary.length > 0 || innerFallback.length > 0) {
					for (const label of innerPrimary) pushUnique(primary, label);
					for (const label of innerFallback) pushUnique(fallback, label);
					return;
				}
			}
		}

		const parsed = formatSimpleCommand(unwrapped);
		if (!parsed) return;
		const isPlumbing = PLUMBING_BUILTINS.has(parsed.bin);
		const isPipeFilter = pipedFromPrev && PIPE_FILTER_BINS.has(parsed.bin);
		pushUnique(isPlumbing || isPipeFilter ? fallback : primary, parsed.label);
	};

	const visit = (node: SyntaxNode, pipedFromPrev: boolean): void => {
		if (node.type === "Pipeline") {
			node.commands.forEach((cmd, idx) => visit(cmd, idx > 0));
			return;
		}
		if (node.type === "Command") {
			recordCommand(node, pipedFromPrev);
			return;
		}
		if (node.type === "Function") {
			declaredFunctions.add(wordText(node.name));
			visit(node.body, false);
			return;
		}
		if (node.type === "CommandExpansion" || node.type === "ProcessSubstitution") {
			if (node.script) visit(node.script, false);
			return;
		}
		forEachChild(node, (child) => visit(child, false));
	};

	visit(ast, false);
}

/**
 * Statically extracts an ordered, deduplicated list of concise CLI / binary labels from a shell command string.
 * Parses with `unbash` AST, strips shell plumbing (`cd`, `echo`, env vars, redirections, heredoc bodies) and
 * downstream pipe filters (`| head`, `| tail`) whenever primary commands are present; falls back cleanly otherwise.
 */
export function extractBashCommands(command: string): string[] {
	if (!command.trim()) return [];
	const primary: string[] = [];
	const fallback: string[] = [];
	collectFromScript(command, primary, fallback, new Set(), 0);
	return primary.length > 0 ? primary : fallback;
}

/** Curated non-red Graphite palette slots for binary-hashed CLI chips (red stays reserved for errors/deletions). */
export const CLI_TONES = ["amber", "violet", "sage", "indigo", "teal", "rust", "blue"] as const;
export type CliTone = (typeof CLI_TONES)[number];

/**
 * Deterministically assigns a Graphite chip tone from the leading binary name of a CLI label
 * (e.g. `git diff`, `git add`, and `git commit` all hash `"git"` to the exact same tone).
 */
export function cliToneForCommand(label: string): CliTone {
	const bin = (label.trim().split(/\s+/)[0] ?? label).toLowerCase();
	let h = 0x811c9dc5;
	for (let i = 0; i < bin.length; i += 1) {
		h ^= bin.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	// Murmur3 fmix32 finalizer for crisp low-bit dispersion across short binary names (`rg`, `ls`, `git`, `sed`).
	h ^= h >>> 16;
	h = Math.imul(h, 0x85ebca6b);
	h ^= h >>> 13;
	h = Math.imul(h, 0xc2b2ae35);
	h ^= h >>> 16;
	return CLI_TONES[(h >>> 0) % CLI_TONES.length]!;
}

export type BashArgKind = "flag" | "url" | "path" | "quote" | "plain";

export interface BashStepArg {
	text: string;
	kind: BashArgKind;
	/** Clean unquoted file path when `kind === "path"`. */
	pathValue?: string;
}

export interface BashStepStage {
	/** Normalized binary basename (e.g. `git`, `curl`, `sed`, `rg`). */
	binary: string;
	/** Exact original invoked command token as written in the shell (e.g. `git`, `./scripts/e2e.sh`, `/usr/bin/rg`). */
	commandText: string;
	/** Leading `KEY=VAL` environment assignments preserved verbatim. */
	envs: string[];
	/** Transparent wrapper tokens preserved verbatim (e.g. `sudo`, `timeout`, `30`). */
	wrappers: string[];
	/** Classified command arguments after the binary name. */
	args: BashStepArg[];
	/** Redirections attached to this stage (e.g. `> /tmp/out.html`, `2>&1`). */
	redirects: string[];
	/** Pipe operator connecting this stage from the previous stage in the same pipeline. */
	pipeFrom?: "|" | "|&";
}

export interface BashStepGroup {
	/** Logical or sequential operator preceding this step (`&&`, `||`, `;`). */
	operator?: "&&" | "||" | ";";
	/** Exact source slice for this step group so individual steps can be copied verbatim. */
	rawCommand: string;
	/** Pipeline stages in execution order (`stages[0]` is head, `stages[1..n]` are piped downstream). */
	stages: BashStepStage[];
}

export interface BashPlan {
	/** Working directory lifted from a leading `cd <dir> && ...` or `cd <dir>; ...` command. */
	cwd?: string;
	/** True when the script decomposes cleanly into linear steps/pipelines without compound control flow. */
	structured: boolean;
	/** Ordered step groups after lifting leading `cd`. */
	steps: BashStepGroup[];
}

const URL_ARG_RE = /^https?:\/\/\S+$/i;
const FILE_EXT_PATH_RE =
	/^[A-Za-z0-9._@-]+\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|go|css|scss|html|astro|md|mdx|json|yaml|yml|toml|sql|sh|bash|zsh|txt|log|xml|svg|lock|env|vue|svelte|c|h|cpp|hpp|java|rb|php|swift|zig|kt|dart|ex|exs)$/i;
const SED_RANGE_RE = /^\d+(?:,\d+)?[pdsq]$/;

function formatRedirect(redir: Redirection): string {
	const desc =
		redir.descriptor?.type === "FileDescriptor"
			? String(redir.descriptor.value)
			: redir.descriptor?.type === "FileDescriptorVariable"
				? `{${redir.descriptor.name}}`
				: "";
	if (redir.type === "Redirect") {
		const target = redir.target ? redir.target.text : "";
		if (redir.operator === ">&" || redir.operator === "<&") {
			return `${desc}${redir.operator}${target}`;
		}
		return `${desc}${redir.operator}${target ? ` ${target}` : ""}`;
	}
	if (redir.type === "HereString") {
		return `${desc}<<<${redir.target ? ` ${redir.target.text}` : ""}`;
	}
	return `${desc}${redir.operator}${redir.delimiter?.text ?? ""}`;
}

function classifyStepArg(word: Word): BashStepArg {
	const raw = word.text;
	const unquoted = wordText(word);
	const isQuoted =
		(raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith("$'") && raw.endsWith("'"));
	if (isQuoted) {
		return { text: raw, kind: "quote" };
	}
	if (URL_ARG_RE.test(unquoted)) {
		return { text: unquoted, kind: "url" };
	}
	if (unquoted.startsWith("-") && unquoted.length > 1) {
		return { text: raw, kind: "flag" };
	}
	if (!SED_RANGE_RE.test(unquoted) && !unquoted.startsWith("$") && !unquoted.includes("*")) {
		const looksLikePath =
			(unquoted.includes("/") && !unquoted.startsWith("http:") && !unquoted.startsWith("https:") && unquoted !== "/") ||
			FILE_EXT_PATH_RE.test(unquoted);
		if (looksLikePath) {
			return { text: raw, kind: "path", pathValue: unquoted.replace(/:\d+(?:-\d+)?$/, "") };
		}
	}
	return { text: raw, kind: "plain" };
}

function buildStageFromCommand(node: Command, pipeFrom?: "|" | "|&"): BashStepStage | null {
	if (!node.name) return null;
	if (node.redirects.some((r) => r.type === "HereDoc")) return null;

	const envs: string[] = [];
	for (const pref of node.prefix) {
		if (pref.type === "Assignment") envs.push(pref.text);
	}

	const allArgs: Array<{ kind: "word"; word: Word } | { kind: "assign"; text: string }> = [
		{ kind: "word", word: node.name },
		...node.args.map((arg) =>
			arg.type === "Word" ? ({ kind: "word", word: arg } as const) : ({ kind: "assign", text: arg.text } as const),
		),
	];

	// Separate transparent wrapper prefix tokens (`sudo`, `env`, `timeout 30`, `nohup`, etc.) while keeping them visible.
	const rawWordStrings = allArgs.map((item) => (item.kind === "word" ? wordText(item.word) : item.text));
	const unwrapped = unwrapCommandWords(rawWordStrings);
	const wrapperCount = rawWordStrings.length - unwrapped.length;
	if (unwrapped.length === 0) return null;

	const wrappers: string[] = [];
	for (let i = 0; i < wrapperCount; i += 1) {
		const item = allArgs[i]!;
		const txt = item.kind === "word" ? item.word.text : item.text;
		if (ENV_ASSIGNMENT_RE.test(txt)) envs.push(txt);
		else wrappers.push(txt);
	}

	const headItem = allArgs[wrapperCount]!;
	const headRawText = headItem.kind === "word" ? headItem.word.text : headItem.text;
	const headText = headItem.kind === "word" ? wordText(headItem.word) : headItem.text;
	if (headText.startsWith("$") || headText.startsWith("-")) return null;
	const bin = binaryName(headText);
	if (!bin || !/^[A-Za-z0-9._@+:-]+$/.test(bin)) return null;

	const args: BashStepArg[] = [];
	for (let i = wrapperCount + 1; i < allArgs.length; i += 1) {
		const item = allArgs[i]!;
		if (item.kind === "word") args.push(classifyStepArg(item.word));
		else args.push({ text: item.text, kind: "plain" });
	}

	const redirects = node.redirects.map(formatRedirect);
	return {
		binary: bin,
		commandText: headRawText,
		envs,
		wrappers,
		args,
		redirects,
		...(pipeFrom ? { pipeFrom } : {}),
	};
}

function buildStagesFromPipelineNode(node: PipelineNode): BashStepStage[] | null {
	const extractCommand = (cmdNode: CommandNode, pipeFrom?: "|" | "|&"): BashStepStage | null => {
		if (cmdNode.type !== "Command") return null;
		return buildStageFromCommand(cmdNode, pipeFrom);
	};
	if (node.type === "Command") {
		const stage = buildStageFromCommand(node);
		return stage ? [stage] : null;
	}
	if (node.type === "Pipeline") {
		const pipe = node as Pipeline;
		if (pipe.prefixes.length > 0) return null;
		const stages: BashStepStage[] = [];
		for (let i = 0; i < pipe.commands.length; i += 1) {
			const pipeOp = i > 0 ? pipe.operators[i - 1] : undefined;
			const stage = extractCommand(pipe.commands[i]!, pipeOp);
			if (!stage) return null;
			stages.push(stage);
		}
		return stages.length > 0 ? stages : null;
	}
	return null;
}

/**
 * Decomposes a shell command into a lossless structured execution plan (`cwd` + sequential steps + pipeline stages)
 * using `unbash` AST. Complex scripts (`for`/`if`/`while`/heredocs/subshells/syntax errors) return `structured: false`
 * so the UI gracefully renders the highlighted raw command instead.
 */
export function parseBashPlan(command: string): BashPlan {
	if (!command.trim()) return { structured: false, steps: [] };
	let ast: ReturnType<typeof parse>;
	try {
		ast = parse(command);
	} catch {
		return { structured: false, steps: [] };
	}
	if (ast.errors && ast.errors.length > 0) return { structured: false, steps: [] };
	if (ast.commands.length === 0) return { structured: false, steps: [] };

	const rawSteps: BashStepGroup[] = [];
	for (let sIdx = 0; sIdx < ast.commands.length; sIdx += 1) {
		const stmt = ast.commands[sIdx]!;
		if (stmt.background) return { structured: false, steps: [] };
		const body = stmt.command;
		if (body.type === "AndOr") {
			const andOr = body as AndOr;
			for (let i = 0; i < andOr.commands.length; i += 1) {
				const pipeNode = andOr.commands[i]!;
				const stages = buildStagesFromPipelineNode(pipeNode);
				if (!stages) return { structured: false, steps: [] };
				const operator = i === 0 ? (sIdx > 0 ? ";" : undefined) : andOr.operators[i - 1];
				const rawCommand = command.slice(pipeNode.pos, pipeNode.end).trim();
				rawSteps.push({ ...(operator ? { operator } : {}), rawCommand, stages });
			}
		} else {
			const stages = buildStagesFromPipelineNode(body);
			if (!stages) return { structured: false, steps: [] };
			const rawCommand = command.slice(body.pos, body.end).trim();
			rawSteps.push({ ...(sIdx > 0 ? { operator: ";" } : {}), rawCommand, stages });
		}
	}

	if (rawSteps.length === 0) return { structured: false, steps: [] };

	// Lift a clean leading `cd <dir> && ...` or `cd <dir>; ...` into `plan.cwd` when followed by real work.
	let cwd: string | undefined;
	let steps = rawSteps;
	const first = rawSteps[0]!;
	const firstStage = first.stages[0];
	if (
		rawSteps.length > 1 &&
		first.stages.length === 1 &&
		firstStage &&
		firstStage.binary === "cd" &&
		firstStage.envs.length === 0 &&
		firstStage.wrappers.length === 0 &&
		firstStage.redirects.length === 0 &&
		firstStage.args.length === 1 &&
		rawSteps[1]?.operator !== "||"
	) {
		const cdArg = firstStage.args[0]!;
		const targetDir = (cdArg.pathValue ?? cdArg.text).replace(/^['"]|['"]$/g, "");
		if (targetDir && targetDir !== "-" && !targetDir.startsWith("$")) {
			cwd = targetDir;
			steps = rawSteps.slice(1).map((step, idx) => (idx === 0 ? { rawCommand: step.rawCommand, stages: step.stages } : step));
		}
	}

	return { ...(cwd ? { cwd } : {}), structured: true, steps };
}
