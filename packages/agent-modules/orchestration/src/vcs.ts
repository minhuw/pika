import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep, win32 } from "node:path";
import { errorMessage, isPlainObject } from "./types.ts";

export const HERDER_DIR = "herder";
export const REF_ROOT = "refs/herder";
export const MIN_GIT_VERSION = "2.38.0";

export class GitError extends Error {
	readonly args: string[];
	readonly status: number | null;
	readonly stderr: string;
	constructor(args: string[], status: number | null, stderr: string) {
		super(`git ${args.join(" ")} failed (${status === null ? "not run" : `exit ${status}`})${stderr ? `: ${stderr}` : ""}`);
		this.name = "GitError";
		this.args = args;
		this.status = status;
		this.stderr = stderr;
	}
}

export class RefConflictError extends Error {
	readonly ref: string;
	readonly expected: string | null;
	readonly actual: string | null;
	constructor(ref: string, expected: string | null, actual: string | null) {
		super(`ref ${ref} is at ${actual ?? "(missing)"}, expected ${expected ?? "(missing)"}`);
		this.name = "RefConflictError";
		this.ref = ref;
		this.expected = expected;
		this.actual = actual;
	}
}

export interface MergeTreeResult {
	clean: boolean;
	tree: string;
	conflicts: string[];
}

export interface Vcs {
	commonDir(): string;
	topLevel(): string;
	head(): string;
	currentBranch(): string | null;
	isClean(path?: string): boolean;
	dirtyFiles(path?: string): string[];
	worktreeHead(path: string): string;
	checkoutTree(): string;
	addWorktree(path: string, commit: string, branch?: string): void;
	resetWorktree(path: string, commit: string): void;
	removeWorktree(path: string): void;
	deleteBranch(branch: string): void;
	snapshot(path: string, message: string, base?: string): string | null;
	readRef(ref: string): string | null;
	updateRef(ref: string, value: string, expectedOld?: string | null): void;
	deleteRefs(prefix: string): void;
	resolve(rev: string): string;
	treeOf(commit: string): string;
	parentsOf(commit: string): string[];
	trailers(commit: string): Record<string, string>;
	message(commit: string): string;
	mergeTree(ours: string, theirs: string, mergeBase?: string): MergeTreeResult;
	commitTree(tree: string, parents: string[], message: string): string;
	revList(range: string): string[];
	diffStat(range: string): string;
	changedFiles(from: string, to: string): string[];
	changedLines(range: string): number;
	ignoredCollisions(from: string, to: string): string[];
	fastForward(commit: string): void;
	applyDiff(from: string, to: string, options?: { checkOnly?: boolean }): boolean;
}

const LOCATION_VARS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_PREFIX",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_NAMESPACE",
];
const MAX_BUFFER = 1 << 30;
const HOOK_EVENTS = [
	"applypatch-msg",
	"pre-applypatch",
	"post-applypatch",
	"pre-commit",
	"pre-merge-commit",
	"prepare-commit-msg",
	"commit-msg",
	"post-commit",
	"pre-rebase",
	"post-checkout",
	"post-merge",
	"pre-push",
	"pre-receive",
	"update",
	"proc-receive",
	"post-receive",
	"post-update",
	"reference-transaction",
	"push-to-checkout",
	"pre-auto-gc",
	"post-rewrite",
	"sendemail-validate",
	"fsmonitor-watchman",
	"post-index-change",
];
const NO_HOOKS = ["-c", `core.hooksPath=${devNull}`, "-c", "core.fsmonitor=false", ...HOOK_EVENTS.flatMap((event) => ["-c", `hook.${event}.enabled=false`])];
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--find-renames", "--submodule=short"];
const FALLBACK_IDENTITY = { name: "Pika Orchestration", email: "orchestration@localhost" };
const LOCK_CONTENTION = /Unable to create '[^']*\.lock'|could not lock config file/i;
const LOCK_RETRY_DELAYS_MS = [10, 25, 50, 100, 200];

interface Output {
	status: number | null;
	stdout: Buffer;
	stderr: string;
}
interface RunOptions {
	input?: string | Buffer;
	env?: NodeJS.ProcessEnv;
	ok?: number[];
	hooks?: boolean;
}

function gitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
	for (const name of LOCATION_VARS) delete env[name];
	return env;
}

let gitVersion: string | undefined;

function disableNamedHooks(cwd: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	if (!gitVersion?.startsWith("2.54.")) return env;
	const found = spawnSync("git", ["config", "-z", "--name-only", "--get-regexp", "^hook\\..+\\.command$"], { cwd, env, maxBuffer: MAX_BUFFER });
	if (found.error || (found.status !== 0 && found.status !== 1)) {
		throw new GitError(["config", "--get-regexp", "hook"], found.status, found.stderr?.toString("utf8").trim() ?? "");
	}
	const names = found.stdout
		.toString("utf8")
		.split("\0")
		.filter(Boolean)
		.map((key) => key.slice("hook.".length, -".command".length));
	if (!names.length) return env;
	const result = { ...env };
	let count = Number(env.GIT_CONFIG_COUNT ?? 0);
	for (const name of names) {
		result[`GIT_CONFIG_KEY_${count}`] = `hook.${name}.enabled`;
		result[`GIT_CONFIG_VALUE_${count++}`] = "false";
	}
	result.GIT_CONFIG_COUNT = String(count);
	return result;
}

const sleepSync = (delayMs: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);

function spawnGit(cwd: string, args: string[], options: RunOptions = {}): Output {
	const baseEnv = options.env ?? gitEnv();
	const gitArgs = options.hooks ? args : [...NO_HOOKS, ...args];
	const env = options.hooks ? baseEnv : disableNamedHooks(cwd, baseEnv);
	for (let attempt = 0; ; attempt++) {
		const result = spawnSync("git", gitArgs, { cwd, env, input: options.input ?? "", maxBuffer: MAX_BUFFER });
		if (result.error) throw new GitError(args, null, result.error.message);
		const stderr = result.stderr.toString("utf8").trim();
		if (result.status !== 0 && attempt < LOCK_RETRY_DELAYS_MS.length && LOCK_CONTENTION.test(stderr)) {
			sleepSync(LOCK_RETRY_DELAYS_MS[attempt]!);
			continue;
		}
		return { status: result.status, stdout: result.stdout, stderr };
	}
}

function runGit(cwd: string, args: string[], options: RunOptions = {}): Output {
	const output = spawnGit(cwd, args, options);
	if (output.status === null || !(options.ok ?? [0]).includes(output.status)) throw new GitError(args, output.status, output.stderr);
	return output;
}

const textGit = (cwd: string, args: string[], options?: RunOptions) => runGit(cwd, args, options).stdout.toString("utf8").trimEnd();
const lines = (value: string) => value.split("\n").filter(Boolean);

export function checkGitVersion(output: string): string {
	const found = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output);
	if (!found) throw new Error(`Git >= ${MIN_GIT_VERSION} required; cannot parse version from ${JSON.stringify(output.trim())}`);
	const version = [found[1], found[2], found[3] ?? "0"].map(Number);
	const minimum = MIN_GIT_VERSION.split(".").map(Number);
	const order = version.map((part, i) => part - (minimum[i] ?? 0)).find((diff) => diff !== 0) ?? 0;
	if (order < 0) throw new Error(`Git >= ${MIN_GIT_VERSION} required (for merge-tree --write-tree); found ${version.join(".")}`);
	return version.join(".");
}

export function requireGit(): string {
	if (gitVersion) return gitVersion;
	let output: string;
	try {
		output = textGit(tmpdir(), ["--version"]);
	} catch (error) {
		throw new Error(`Git >= ${MIN_GIT_VERSION} required, but git could not be run: ${errorMessage(error)}`, { cause: error });
	}
	return (gitVersion = checkGitVersion(output));
}

function canonical(path: string): string {
	const absolute = resolve(path);
	try {
		return realpathSync(absolute);
	} catch {
		const parent = dirname(absolute);
		return parent === absolute ? absolute : join(canonical(parent), basename(absolute));
	}
}

const within = (path: string, parent: string) => path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep);

function commitEnv(cwd: string): NodeJS.ProcessEnv {
	const env = gitEnv();
	const configured = new Set(
		lines(textGit(cwd, ["config", "--get-regexp", "^(user|author|committer)\\.(name|email)$"], { ok: [0, 1] })).map((l) =>
			l.split(" ")[0]!.toLowerCase(),
		),
	);
	for (const role of ["author", "committer"]) {
		for (const field of ["name", "email"] as const) {
			const variable = `GIT_${role.toUpperCase()}_${field.toUpperCase()}`;
			if (env[variable] || (field === "email" && env.EMAIL) || configured.has(`${role}.${field}`) || configured.has(`user.${field}`)) continue;
			env[variable] = FALLBACK_IDENTITY[field];
		}
	}
	return env;
}

const createCommit = (cwd: string, tree: string, parents: string[], message: string) =>
	textGit(cwd, ["commit-tree", "--no-gpg-sign", ...parents.flatMap((p) => ["-p", p]), tree], {
		input: message.endsWith("\n") ? message : `${message}\n`,
		env: commitEnv(cwd),
	});

export const hasHerderTrailer = (message: string) => /^herder-[\w-]*\s*:/im.test(message);

const validName = (name: string): string | undefined =>
	!name.trim() || name === "." || name === ".." || /[/\\\u0000-\u001f\u007f-\u009f]/u.test(name) || Buffer.byteLength(name, "utf8") > 255
		? undefined
		: name;

export function repositoryName(commonDir: string): string | undefined {
	const base = win32.basename(commonDir);
	return validName(base === ".git" ? win32.basename(win32.dirname(commonDir)) : base.replace(/\.git$/, ""));
}

export function projectNameFromConfig(source: string): string | undefined {
	let value: unknown;
	try {
		value = JSON.parse(source.replace(/^\uFEFF/, ""));
	} catch {
		return undefined;
	}
	return isPlainObject(value) && typeof value.project === "string" ? validName(value.project) : undefined;
}

export function savedProjectName(commonDir: string): string | undefined {
	if (win32.basename(commonDir) !== ".git") return undefined;
	try {
		return projectNameFromConfig(readFileSync(join(dirname(commonDir), ".pi", "pika", "project.json"), "utf8"));
	} catch {
		return undefined;
	}
}

export function parsePorcelainZPaths(raw: string): string[] {
	const tokens = raw.split("\0");
	const paths = new Set<string>();
	for (let i = 0; i < tokens.length; i++) {
		const entry = tokens[i];
		if (!entry || entry.length < 4) continue;
		const status = entry.slice(0, 2);
		const filePath = entry.slice(3);
		if (filePath) paths.add(filePath);
		// Rename/copy entries carry an extra NUL-terminated original path right after.
		if (status.includes("R") || status.includes("C")) {
			const orig = tokens[++i];
			if (orig) paths.add(orig);
		}
	}
	return [...paths].sort();
}

export function openVcs(cwd: string): Vcs {
	requireGit();
	let top: string;
	let common: string;
	try {
		top = realpathSync(textGit(cwd, ["rev-parse", "--show-toplevel"]));
		common = realpathSync(textGit(top, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
	} catch (error) {
		throw new Error(`Orchestration VCS needs a git working tree: ${errorMessage(error)}`, { cause: error });
	}

	const git = (args: string[], options?: RunOptions) => textGit(top, args, options);
	const optionalText = (args: string[]) => {
		const found = runGit(top, args, { ok: [0, 1] });
		return found.status === 0 ? found.stdout.toString("utf8").trim() : null;
	};
	const resolveCommit = (rev: string) => {
		const found = spawnGit(top, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`]);
		if (found.status !== 0) throw new Error(`not a commit: ${rev}`);
		return found.stdout.toString("utf8").trim();
	};
	const resolveTreeish = (rev: string) => {
		const found = spawnGit(top, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{tree}`]);
		if (found.status !== 0) throw new Error(`not a tree-ish: ${rev}`);
		return found.stdout.toString("utf8").trim();
	};
	const readRef = (ref: string) => optionalText(["rev-parse", "--verify", "--quiet", "--end-of-options", ref]);
	const treeOf = (commit: string) => git(["rev-parse", "--verify", "--end-of-options", `${commit}^{tree}`]);
	const worktrees = () =>
		runGit(top, ["worktree", "list", "--porcelain", "-z"])
			.stdout.toString("utf8")
			.split("\0")
			.filter((line) => line.startsWith("worktree "))
			.map((line) => canonical(line.slice("worktree ".length)));

	const requireRef = (ref: string) => {
		if (!/^refs\/[^\s*?[\\]+$/.test(ref)) throw new Error(`refusing to touch ${JSON.stringify(ref)}: only full names under refs/ are allowed`);
	};
	const requireOid = (value: string) => {
		if (!OID.test(value)) throw new Error(`refusing ${JSON.stringify(value)}: not a full object id`);
	};
	const admin = join(common, "worktrees");
	const worktreeOfAdminEntry = (entryDir: string): string | undefined => {
		const gitdir = join(entryDir, "gitdir");
		return existsSync(gitdir) ? canonical(dirname(resolve(entryDir, readFileSync(gitdir, "utf8").trim()))) : undefined;
	};
	const requirePoolPath = (path: string) => {
		const root = canonical(join(common, HERDER_DIR, "worktrees"));
		const target = canonical(path);
		if (target === root || !within(target, root)) {
			throw new Error(`refusing ${JSON.stringify(path)}: orchestration only operates on worktrees inside ${root}`);
		}
		return target;
	};
	const requireWorktree = (path: string) => {
		const dir = requirePoolPath(path);
		const [root, dirCommon, gitDir] = lines(
			textGit(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--absolute-git-dir"]),
		).map(canonical);
		const entry = gitDir !== undefined && dirname(gitDir) === admin ? worktreeOfAdminEntry(gitDir) : undefined;
		if (root !== dir || dirCommon !== common || entry !== dir) throw new Error(`${dir} is not an orchestration worktree of ${top}`);
		return dir;
	};
	const registeredUnder = (target: string) =>
		(existsSync(admin) ? readdirSync(admin) : []).flatMap((name) => {
			const entry = join(admin, name);
			const worktree = worktreeOfAdminEntry(entry);
			return worktree && within(worktree, target) ? [{ entry, worktree }] : [];
		});

	return {
		commonDir: () => common,
		topLevel: () => top,
		head: () => git(["rev-parse", "--verify", "HEAD"]),
		currentBranch: () => optionalText(["symbolic-ref", "--quiet", "--short", "HEAD"]),
		isClean: (path) =>
			textGit(path === undefined ? top : requireWorktree(path), [
				"status",
				"--porcelain",
				"--untracked-files=all",
				"--ignore-submodules=none",
			]) === "",
		dirtyFiles(path) {
			const dir = path === undefined ? top : requireWorktree(path);
			const raw = runGit(dir, ["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none"]).stdout.toString("utf8");
			return parsePorcelainZPaths(raw);
		},
		worktreeHead: (path) => textGit(requireWorktree(path), ["rev-parse", "--verify", "HEAD"]),
		checkoutTree() {
			const dir = mkdtempSync(join(tmpdir(), "pika-orch-index-"));
			try {
				const env = { ...gitEnv(), GIT_INDEX_FILE: join(dir, "index") };
				textGit(top, ["read-tree", "HEAD"], { env });
				textGit(top, ["add", "-A"], { env });
				return textGit(top, ["write-tree"], { env });
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
		addWorktree(path, commit, branch) {
			const target = requirePoolPath(path);
			const sha = resolveCommit(commit);
			mkdirSync(dirname(target), { recursive: true });
			if (branch) {
				git(["worktree", "add", "--quiet", "-B", branch, target, sha]);
			} else {
				git(["worktree", "add", "--detach", "--quiet", target, sha]);
			}
		},
		resetWorktree(path, commit) {
			const dir = requireWorktree(path);
			const sha = resolveCommit(commit);
			textGit(dir, ["clean", "-ffdx", "--quiet"]);
			textGit(dir, ["checkout", "-f", "--detach", "--quiet", sha]);
			textGit(dir, ["clean", "-ffdx", "--quiet"]);
		},
		removeWorktree(path) {
			const target = requirePoolPath(path);
			for (const { worktree } of registeredUnder(target)) spawnGit(top, ["worktree", "remove", "--force", "--force", worktree]);
			rmSync(target, { recursive: true, force: true });
			for (const { entry } of registeredUnder(target)) rmSync(entry, { recursive: true, force: true });
			if (worktrees().some((w) => within(w, target))) throw new Error(`could not unregister worktree ${target}`);
		},
		deleteBranch(branch) {
			if (!branch.startsWith("pika/worker/")) {
				throw new Error(`refusing to delete branch ${JSON.stringify(branch)}: only pika/worker/* branches may be auto-deleted`);
			}
			const ref = `refs/heads/${branch}`;
			if (readRef(ref) !== null) {
				git(["update-ref", "-d", ref]);
			}
		},
		snapshot(path, message, base) {
			const dir = requireWorktree(path);
			textGit(dir, ["add", "-A"]);
			const tree = textGit(dir, ["write-tree"]);
			const parent = base === undefined ? textGit(dir, ["rev-parse", "--verify", "HEAD"]) : resolveCommit(base);
			if (tree === treeOf(parent)) return null;
			const commit = createCommit(dir, tree, [parent], message);
			const symRef = spawnGit(dir, ["symbolic-ref", "--quiet", "HEAD"]);
			const targetRef = symRef.status === 0 ? symRef.stdout.toString("utf8").trim() : "HEAD";
			textGit(dir, ["update-ref", "--no-deref", "-m", "orchestration snapshot", targetRef, commit, ...(base === undefined ? [parent] : [])]);
			return commit;
		},
		readRef,
		updateRef(ref, value, expectedOld) {
			requireRef(ref);
			requireOid(value);
			if (typeof expectedOld === "string") requireOid(expectedOld);
			const command =
				expectedOld === undefined
					? `update ${ref} ${value}`
					: expectedOld === null
						? `create ${ref} ${value}`
						: `update ${ref} ${value} ${expectedOld}`;
			const output = spawnGit(top, ["update-ref", "--stdin"], { input: `${command}\n` });
			if (output.status === 0) return;
			if (expectedOld !== undefined) {
				const actual = readRef(ref);
				if (expectedOld === null ? actual !== null : actual !== expectedOld) throw new RefConflictError(ref, expectedOld, actual);
			}
			throw new GitError(["update-ref", "--stdin", command], output.status, output.stderr);
		},
		deleteRefs(prefix) {
			const pattern = prefix.replace(/\/+$/, "");
			const segments = pattern.startsWith(`${REF_ROOT}/`) ? pattern.slice(REF_ROOT.length + 1).split("/") : [];
			if (!segments.length || segments.some((s) => !/^[^\s*?[\\]+$/.test(s) || s === "." || s === "..")) {
				throw new Error(`refusing to delete ${JSON.stringify(prefix)}: only ${REF_ROOT}/<runId>[/...] prefixes are allowed`);
			}
			const refs = lines(git(["for-each-ref", "--format=%(refname)", pattern]));
			if (refs.length) git(["update-ref", "--stdin"], { input: refs.map((ref) => `delete ${ref}\n`).join("") });
		},
		resolve: resolveCommit,
		treeOf,
		parentsOf: (commit) => git(["rev-list", "--parents", "-n", "1", "--end-of-options", resolveCommit(commit)]).split(" ").slice(1),
		trailers(commit) {
			const output = git([
				"-c",
				"trailer.separators=:",
				"log",
				"-1",
				"--no-show-signature",
				"--format=%(trailers:only,unfold,separator=%x1e,key_value_separator=%x1f)",
				resolveCommit(commit),
			]);
			const result: Record<string, string> = {};
			for (const trailer of output.split("\x1e")) {
				const at = trailer.indexOf("\x1f");
				if (at > 0) result[trailer.slice(0, at).toLowerCase()] = trailer.slice(at + 1);
			}
			return result;
		},
		message(commit) {
			const raw = runGit(top, ["cat-file", "commit", resolveCommit(commit)]).stdout;
			const at = raw.indexOf("\n\n");
			return at < 0 ? "" : raw.subarray(at + 2).toString("utf8");
		},
		mergeTree(ours, theirs, mergeBase) {
			let left = resolveCommit(ours);
			let right = resolveCommit(theirs);
			if (mergeBase !== undefined) {
				const base = resolveCommit(mergeBase);
				left = createCommit(top, treeOf(left), [base], "orchestration merge side\n");
				right = createCommit(top, treeOf(right), [base], "orchestration merge side\n");
			}
			const output = runGit(top, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", left, right], { ok: [0, 1] });
			const [tree, ...paths] = output.stdout.toString("utf8").split("\0").filter(Boolean);
			if (!tree) throw new GitError(["merge-tree", left, right], output.status, "no tree in output");
			return { clean: output.status === 0, tree, conflicts: [...new Set(paths)] };
		},
		commitTree: (tree, parents, message) => createCommit(top, tree, parents, message),
		revList: (range) => lines(git(["rev-list", "--reverse", "--topo-order", "--end-of-options", range])),
		diffStat: (range) => git(["diff", ...DIFF_FLAGS, "--stat", "--end-of-options", range]),
		changedFiles(from, to) {
			const raw = runGit(top, ["diff", "--name-only", "-z", ...DIFF_FLAGS, resolveTreeish(from), resolveTreeish(to)]).stdout.toString("utf8");
			return raw.split("\0").filter(Boolean);
		},
		changedLines(range) {
			let total = 0;
			for (const line of lines(git(["diff", ...DIFF_FLAGS, "--numstat", "--end-of-options", range]))) {
				const [added, deleted] = line.split("\t");
				total += added === "-" ? 1 : Number(added) + Number(deleted);
			}
			return total;
		},
		ignoredCollisions(from, to) {
			const added = git(["diff-tree", "-r", "-z", "--name-only", "--diff-filter=A", resolveTreeish(from), resolveTreeish(to)])
				.split("\0")
				.filter(Boolean);
			const present = new Set<string>();
			for (const path of added) {
				const parts = path.split("/");
				for (let depth = 1; depth <= parts.length; depth++) {
					const entry = parts.slice(0, depth).join("/");
					try {
						if (lstatSync(join(top, entry)).isDirectory()) continue;
					} catch {
						break;
					}
					present.add(entry);
					break;
				}
			}
			if (!present.size) return [];
			const ignored = spawnGit(top, ["check-ignore", "-z", "--stdin"], { input: [...present].map((p) => `./${p}\0`).join("") });
			return ignored.status === 0 ? ignored.stdout.toString("utf8").split("\0").filter(Boolean).map((p) => p.slice(2)) : [];
		},
		fastForward(commit) {
			git(["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--quiet", resolveCommit(commit)], { hooks: true });
		},
		applyDiff(from, to, options = {}) {
			const patch = runGit(top, [
				"diff",
				"--binary",
				...DIFF_FLAGS,
				"--src-prefix=a/",
				"--dst-prefix=b/",
				resolveTreeish(from),
				resolveTreeish(to),
			]).stdout;
			if (patch.length === 0) return true;
			const args = options.checkOnly ? ["apply", "--check", "--whitespace=nowarn"] : ["apply", "--whitespace=nowarn"];
			const out = spawnGit(top, args, { input: patch });
			if (options.checkOnly) return out.status === 0;
			if (out.status !== 0) throw new GitError(args, out.status, out.stderr);
			return true;
		},
	};
}
