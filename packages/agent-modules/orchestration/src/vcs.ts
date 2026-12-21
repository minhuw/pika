import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep, win32 } from "node:path";
import { errorMessage, isPlainObject } from "./types.ts";

export const HERDER_DIR = "herder";
export const REF_ROOT = "refs/herder";
export const MIN_GIT_VERSION = "2.38.0";

export const MAX_GIT_STDOUT_BYTES = 16 * 1024 * 1024;
export const MAX_GIT_STDERR_BYTES = 1 * 1024 * 1024;
export const DEFAULT_MAX_PATCH_BYTES = 64 * 1024 * 1024;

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

export interface ApplyDiffOptions {
	checkOnly?: boolean;
	maxPatchBytes?: number;
}

export interface Vcs {
	commonDir(): string;
	topLevel(): string;
	head(): Promise<string>;
	currentBranch(): Promise<string | null>;
	isClean(path?: string): Promise<boolean>;
	dirtyFiles(path?: string, pathspecs?: readonly string[]): Promise<string[]>;
	worktreeHead(path: string): Promise<string>;
	checkoutTree(): Promise<string>;
	addWorktree(path: string, commit: string, branch?: string): Promise<void>;
	resetWorktree(path: string, commit: string): Promise<void>;
	removeWorktree(path: string): Promise<void>;
	deleteBranch(branch: string): Promise<void>;
	snapshot(path: string, message: string, base?: string): Promise<string | null>;
	readRef(ref: string): Promise<string | null>;
	updateRef(ref: string, value: string, expectedOld?: string | null): Promise<void>;
	deleteRefs(prefix: string): Promise<void>;
	resolve(rev: string): Promise<string>;
	treeOf(commit: string): Promise<string>;
	parentsOf(commit: string): Promise<string[]>;
	trailers(commit: string): Promise<Record<string, string>>;
	message(commit: string): Promise<string>;
	mergeTree(ours: string, theirs: string, mergeBase?: string): Promise<MergeTreeResult>;
	commitTree(tree: string, parents: string[], message: string): Promise<string>;
	revList(range: string): Promise<string[]>;
	diffStat(range: string): Promise<string>;
	changedFiles(from: string, to: string): Promise<string[]>;
	changedLines(range: string): Promise<number>;
	ignoredCollisions(from: string, to: string): Promise<string[]>;
	fastForward(commit: string): Promise<void>;
	applyDiff(from: string, to: string, options?: ApplyDiffOptions): Promise<boolean>;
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
const MAX_PATHSPEC_ARGS = 256;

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
	maxStdoutBytes?: number;
}

function gitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
	for (const name of LOCATION_VARS) delete env[name];
	return env;
}

let gitVersion: string | undefined;
let gitVersionPromise: Promise<string> | undefined;

const delay = (ms: number): Promise<void> =>
	new Promise((resolvePromise) => {
		const timer = setTimeout(resolvePromise, ms);
		timer.unref?.();
	});

async function pathExists(target: string): Promise<boolean> {
	try {
		await access(target);
		return true;
	} catch {
		return false;
	}
}

function execGitOnce(cwd: string, gitArgs: string[], displayArgs: string[], env: NodeJS.ProcessEnv, options: RunOptions): Promise<Output> {
	const maxStdout = options.maxStdoutBytes ?? MAX_GIT_STDOUT_BYTES;
	const hasInput = options.input !== undefined && options.input.length > 0;
	return new Promise<Output>((resolvePromise, rejectPromise) => {
		const child = spawn("git", gitArgs, {
			cwd,
			env,
			stdio: [hasInput ? "pipe" : "ignore", "pipe", "pipe"],
		});

		const stdoutChunks: Buffer[] = [];
		let stdoutBytes = 0;
		const stderrChunks: Buffer[] = [];
		let stderrBytes = 0;
		let settled = false;
		let overflowed = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		const cleanup = () => {
			if (killTimer !== undefined) {
				clearTimeout(killTimer);
				killTimer = undefined;
			}
		};

		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			rejectPromise(err);
		};

		child.on("error", (error) => {
			fail(new GitError(displayArgs, null, error.message));
		});

		child.stdout!.on("data", (chunk: Buffer) => {
			if (overflowed) return;
			stdoutBytes += chunk.length;
			if (stdoutBytes > maxStdout) {
				overflowed = true;
				child.kill("SIGTERM");
				killTimer = setTimeout(() => {
					try {
						child.kill("SIGKILL");
					} catch {}
				}, 1_000);
				killTimer.unref?.();
				return;
			}
			stdoutChunks.push(chunk);
		});

		child.stderr!.on("data", (chunk: Buffer) => {
			if (stderrBytes >= MAX_GIT_STDERR_BYTES) return;
			const take = Math.min(chunk.length, MAX_GIT_STDERR_BYTES - stderrBytes);
			stderrChunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
			stderrBytes += take;
		});

		if (hasInput && child.stdin) {
			child.stdin.on("error", () => {
				// Ignore EPIPE when git exits before consuming all stdin.
			});
			child.stdin.end(options.input);
		}

		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (overflowed) {
				rejectPromise(new GitError(displayArgs, code, `git stdout exceeded ${maxStdout} bytes`));
				return;
			}
			resolvePromise({
				status: code,
				stdout: stdoutChunks.length === 1 ? stdoutChunks[0]! : Buffer.concat(stdoutChunks, stdoutBytes),
				stderr: Buffer.concat(stderrChunks, stderrBytes).toString("utf8").trim(),
			});
		});
	});
}

async function disableNamedHooks(cwd: string, env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
	if (!gitVersion?.startsWith("2.54.")) return env;
	const found = await execGitOnce(
		cwd,
		["config", "-z", "--name-only", "--get-regexp", "^hook\\..+\\.command$"],
		["config", "--get-regexp", "hook"],
		env,
		{},
	);
	if (found.status !== 0 && found.status !== 1) {
		throw new GitError(["config", "--get-regexp", "hook"], found.status, found.stderr);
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

async function spawnGit(cwd: string, args: string[], options: RunOptions = {}): Promise<Output> {
	const baseEnv = options.env ?? gitEnv();
	const gitArgs = options.hooks ? args : [...NO_HOOKS, ...args];
	const env = options.hooks ? baseEnv : await disableNamedHooks(cwd, baseEnv);
	for (let attempt = 0; ; attempt++) {
		const result = await execGitOnce(cwd, gitArgs, args, env, options);
		if (result.status !== 0 && attempt < LOCK_RETRY_DELAYS_MS.length && LOCK_CONTENTION.test(result.stderr)) {
			await delay(LOCK_RETRY_DELAYS_MS[attempt]!);
			continue;
		}
		return result;
	}
}

async function runGit(cwd: string, args: string[], options: RunOptions = {}): Promise<Output> {
	const output = await spawnGit(cwd, args, options);
	if (output.status === null || !(options.ok ?? [0]).includes(output.status)) throw new GitError(args, output.status, output.stderr);
	return output;
}

const textGit = async (cwd: string, args: string[], options?: RunOptions): Promise<string> =>
	(await runGit(cwd, args, options)).stdout.toString("utf8").trimEnd();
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

export async function requireGit(): Promise<string> {
	if (gitVersion) return gitVersion;
	if (!gitVersionPromise) {
		gitVersionPromise = (async () => {
			let output: string;
			try {
				output = await textGit(tmpdir(), ["--version"]);
			} catch (error) {
				gitVersionPromise = undefined;
				throw new Error(`Git >= ${MIN_GIT_VERSION} required, but git could not be run: ${errorMessage(error)}`, { cause: error });
			}
			gitVersion = checkGitVersion(output);
			return gitVersion;
		})();
	}
	return gitVersionPromise;
}

async function canonical(targetPath: string): Promise<string> {
	const absolute = resolve(targetPath);
	try {
		return await realpath(absolute);
	} catch {
		const parent = dirname(absolute);
		return parent === absolute ? absolute : join(await canonical(parent), basename(absolute));
	}
}

const within = (targetPath: string, parent: string) =>
	targetPath === parent || targetPath.startsWith(parent.endsWith(sep) ? parent : parent + sep);

async function commitEnv(cwd: string): Promise<NodeJS.ProcessEnv> {
	const env = gitEnv();
	const configured = new Set(
		lines(await textGit(cwd, ["config", "--get-regexp", "^(user|author|committer)\\.(name|email)$"], { ok: [0, 1] })).map((l) =>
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

const createCommit = async (cwd: string, tree: string, parents: string[], message: string): Promise<string> =>
	textGit(cwd, ["commit-tree", "--no-gpg-sign", ...parents.flatMap((p) => ["-p", p]), tree], {
		input: message.endsWith("\n") ? message : `${message}\n`,
		env: await commitEnv(cwd),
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

async function streamDiffApply(
	cwd: string,
	fromTree: string,
	toTree: string,
	options: ApplyDiffOptions,
): Promise<boolean> {
	const maxPatchBytes = Math.max(1, Math.floor(options.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES));
	const baseEnv = gitEnv();
	const env = await disableNamedHooks(cwd, baseEnv);
	const diffDisplayArgs = ["diff", "--binary", ...DIFF_FLAGS, "--src-prefix=a/", "--dst-prefix=b/", fromTree, toTree];
	const diffArgs = [...NO_HOOKS, ...diffDisplayArgs];
	const applyDisplayArgs = options.checkOnly ? ["apply", "--check", "--whitespace=nowarn"] : ["apply", "--whitespace=nowarn"];
	const applyArgs = [...NO_HOOKS, ...applyDisplayArgs];

	return new Promise<boolean>((resolvePromise, rejectPromise) => {
		const diffProc = spawn("git", diffArgs, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		let applyProc: ReturnType<typeof spawn> | undefined;
		let applyStdinEnded = false;
		let diffDone = false;
		let applyDone = false;
		let diffCode: number | null = null;
		let applyCode: number | null = null;
		let diffError: Error | undefined;
		let applyError: Error | undefined;
		let patchBytes = 0;
		let sizeExceeded = false;
		let applyExitedEarly = false;
		let settled = false;

		const diffStderrChunks: Buffer[] = [];
		let diffStderrBytes = 0;
		const applyStderrChunks: Buffer[] = [];
		let applyStderrBytes = 0;

		const appendErr = (chunks: Buffer[], bytesRef: { n: number }, chunk: Buffer) => {
			if (bytesRef.n >= MAX_GIT_STDERR_BYTES) return;
			const take = Math.min(chunk.length, MAX_GIT_STDERR_BYTES - bytesRef.n);
			chunks.push(take === chunk.length ? chunk : chunk.subarray(0, take));
			bytesRef.n += take;
		};

		const diffErrRef = { n: 0 };
		const applyErrRef = { n: 0 };

		const maybeFinish = () => {
			if (settled) return;
			if (!diffDone || (applyProc !== undefined && !applyDone)) return;
			settled = true;

			diffStderrBytes = diffErrRef.n;
			applyStderrBytes = applyErrRef.n;
			const diffStderr = Buffer.concat(diffStderrChunks, diffStderrBytes).toString("utf8").trim();
			const applyStderr = Buffer.concat(applyStderrChunks, applyStderrBytes).toString("utf8").trim();

			if (sizeExceeded) {
				rejectPromise(new GitError(diffDisplayArgs, diffCode, `patch size exceeded limit (${maxPatchBytes} bytes)`));
				return;
			}
			if (diffError) {
				rejectPromise(new GitError(diffDisplayArgs, null, diffError.message));
				return;
			}
			if (applyError) {
				rejectPromise(new GitError(applyDisplayArgs, null, applyError.message));
				return;
			}
			if (!applyProc) {
				if (diffCode !== 0) {
					rejectPromise(new GitError(diffDisplayArgs, diffCode, diffStderr));
					return;
				}
				resolvePromise(true);
				return;
			}
			if (diffCode !== 0 && !applyExitedEarly) {
				rejectPromise(new GitError(diffDisplayArgs, diffCode, diffStderr));
				return;
			}
			if (options.checkOnly) {
				resolvePromise(applyCode === 0);
				return;
			}
			if (applyCode !== 0) {
				rejectPromise(new GitError(applyDisplayArgs, applyCode, applyStderr));
				return;
			}
			resolvePromise(true);
		};

		const ensureApplyProc = () => {
			if (applyProc) return applyProc;
			const proc = spawn("git", applyArgs, { cwd, env, stdio: ["pipe", "ignore", "pipe"] });
			applyProc = proc;
			proc.stdin!.on("error", () => {
				// Ignore EPIPE if git apply exits early.
			});
			proc.stderr!.on("data", (chunk: Buffer) => appendErr(applyStderrChunks, applyErrRef, chunk));
			proc.on("error", (error) => {
				applyError = error;
				applyDone = true;
				if (!diffDone) {
					applyExitedEarly = true;
					diffProc.stdout!.destroy();
					diffProc.kill("SIGTERM");
				}
				maybeFinish();
			});
			proc.on("close", (code) => {
				applyCode = code;
				applyDone = true;
				if (!diffDone) {
					applyExitedEarly = true;
					diffProc.stdout!.destroy();
					diffProc.kill("SIGTERM");
				}
				maybeFinish();
			});
			return proc;
		};

		diffProc.stderr!.on("data", (chunk: Buffer) => appendErr(diffStderrChunks, diffErrRef, chunk));

		diffProc.stdout!.on("data", (chunk: Buffer) => {
			if (chunk.length === 0 || sizeExceeded || applyExitedEarly) return;
			patchBytes += chunk.length;
			if (patchBytes > maxPatchBytes) {
				sizeExceeded = true;
				diffProc.stdout!.destroy();
				diffProc.kill("SIGTERM");
				if (applyProc && !applyDone) {
					applyProc.stdin?.destroy();
					applyProc.kill("SIGTERM");
				}
				return;
			}
			const proc = ensureApplyProc();
			if (!proc.stdin || proc.stdin.destroyed) return;
			const canContinue = proc.stdin.write(chunk);
			if (!canContinue && !diffProc.stdout!.destroyed) {
				diffProc.stdout!.pause();
				proc.stdin.once("drain", () => {
					if (!diffProc.stdout!.destroyed && !sizeExceeded && !applyExitedEarly) {
						diffProc.stdout!.resume();
					}
				});
			}
		});

		diffProc.stdout!.on("end", () => {
			if (applyProc && !applyStdinEnded && applyProc.stdin && !applyProc.stdin.destroyed) {
				applyStdinEnded = true;
				applyProc.stdin.end();
			}
		});

		diffProc.on("error", (error) => {
			diffError = error;
			diffDone = true;
			if (applyProc && !applyDone) {
				applyProc.stdin?.destroy();
				applyProc.kill("SIGTERM");
			}
			maybeFinish();
		});

		diffProc.on("close", (code) => {
			diffCode = code;
			diffDone = true;
			if (applyProc && !applyStdinEnded && applyProc.stdin && !applyProc.stdin.destroyed) {
				applyStdinEnded = true;
				applyProc.stdin.end();
			}
			maybeFinish();
		});
	});
}

export async function openVcs(cwd: string): Promise<Vcs> {
	await requireGit();
	let top: string;
	let common: string;
	try {
		top = await realpath(await textGit(cwd, ["rev-parse", "--show-toplevel"]));
		common = await realpath(await textGit(top, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
	} catch (error) {
		throw new Error(`Orchestration VCS needs a git working tree: ${errorMessage(error)}`, { cause: error });
	}

	const git = (args: string[], options?: RunOptions) => textGit(top, args, options);
	const optionalText = async (args: string[]): Promise<string | null> => {
		const found = await runGit(top, args, { ok: [0, 1] });
		return found.status === 0 ? found.stdout.toString("utf8").trim() : null;
	};
	const resolveCommit = async (rev: string): Promise<string> => {
		const found = await spawnGit(top, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`]);
		if (found.status !== 0) throw new Error(`not a commit: ${rev}`);
		return found.stdout.toString("utf8").trim();
	};
	const resolveTreeish = async (rev: string): Promise<string> => {
		const found = await spawnGit(top, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{tree}`]);
		if (found.status !== 0) throw new Error(`not a tree-ish: ${rev}`);
		return found.stdout.toString("utf8").trim();
	};
	const readRef = (ref: string) => optionalText(["rev-parse", "--verify", "--quiet", "--end-of-options", ref]);
	const treeOf = (commit: string) => git(["rev-parse", "--verify", "--end-of-options", `${commit}^{tree}`]);
	const worktrees = async (): Promise<string[]> => {
		const raw = (await runGit(top, ["worktree", "list", "--porcelain", "-z"])).stdout.toString("utf8");
		const entries = raw.split("\0").filter((line) => line.startsWith("worktree "));
		return Promise.all(entries.map((line) => canonical(line.slice("worktree ".length))));
	};

	const requireRef = (ref: string) => {
		if (!/^refs\/[^\s*?[\\]+$/.test(ref)) throw new Error(`refusing to touch ${JSON.stringify(ref)}: only full names under refs/ are allowed`);
	};
	const requireOid = (value: string) => {
		if (!OID.test(value)) throw new Error(`refusing ${JSON.stringify(value)}: not a full object id`);
	};
	const admin = join(common, "worktrees");
	const worktreeOfAdminEntry = async (entryDir: string): Promise<string | undefined> => {
		const gitdir = join(entryDir, "gitdir");
		try {
			const raw = (await readFile(gitdir, "utf8")).trim();
			return await canonical(dirname(resolve(entryDir, raw)));
		} catch {
			return undefined;
		}
	};
	const requirePoolPath = async (targetPath: string): Promise<string> => {
		const root = await canonical(join(common, HERDER_DIR, "worktrees"));
		const target = await canonical(targetPath);
		if (target === root || !within(target, root)) {
			throw new Error(`refusing ${JSON.stringify(targetPath)}: orchestration only operates on worktrees inside ${root}`);
		}
		return target;
	};
	const requireWorktree = async (targetPath: string): Promise<string> => {
		const dir = await requirePoolPath(targetPath);
		const rawLines = lines(
			await textGit(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--absolute-git-dir"]),
		);
		const [root, dirCommon, gitDir] = await Promise.all(rawLines.map((line) => canonical(line)));
		const entry = gitDir !== undefined && dirname(gitDir) === admin ? await worktreeOfAdminEntry(gitDir) : undefined;
		if (root !== dir || dirCommon !== common || entry !== dir) throw new Error(`${dir} is not an orchestration worktree of ${top}`);
		return dir;
	};
	const registeredUnder = async (target: string): Promise<Array<{ entry: string; worktree: string }>> => {
		let names: string[];
		try {
			names = await readdir(admin);
		} catch {
			return [];
		}
		const found: Array<{ entry: string; worktree: string }> = [];
		for (const name of names) {
			const entry = join(admin, name);
			const worktree = await worktreeOfAdminEntry(entry);
			if (worktree && within(worktree, target)) found.push({ entry, worktree });
		}
		return found;
	};

	return {
		commonDir: () => common,
		topLevel: () => top,
		head: () => git(["rev-parse", "--verify", "HEAD"]),
		currentBranch: () => optionalText(["symbolic-ref", "--quiet", "--short", "HEAD"]),
		async isClean(targetPath) {
			const dir = targetPath === undefined ? top : await requireWorktree(targetPath);
			return (
				(await textGit(dir, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"])) === ""
			);
		},
		async dirtyFiles(targetPath, pathspecs) {
			if (pathspecs !== undefined && pathspecs.length === 0) return [];
			const dir = targetPath === undefined ? top : await requireWorktree(targetPath);
			const args = ["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none"];
			if (pathspecs !== undefined && pathspecs.length <= MAX_PATHSPEC_ARGS) {
				args.push("--", ...pathspecs.map((p) => `:(literal)${p}`));
			}
			const raw = (await runGit(dir, args)).stdout.toString("utf8");
			return parsePorcelainZPaths(raw);
		},
		async worktreeHead(targetPath) {
			return textGit(await requireWorktree(targetPath), ["rev-parse", "--verify", "HEAD"]);
		},
		async checkoutTree() {
			const dir = await mkdtemp(join(tmpdir(), "pika-orch-index-"));
			try {
				const env = { ...gitEnv(), GIT_INDEX_FILE: join(dir, "index") };
				await textGit(top, ["read-tree", "HEAD"], { env });
				await textGit(top, ["add", "-A"], { env });
				return await textGit(top, ["write-tree"], { env });
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		},
		async addWorktree(targetPath, commit, branch) {
			const target = await requirePoolPath(targetPath);
			const sha = await resolveCommit(commit);
			await mkdir(dirname(target), { recursive: true });
			if (branch) {
				await git(["worktree", "add", "--quiet", "-B", branch, target, sha]);
			} else {
				await git(["worktree", "add", "--detach", "--quiet", target, sha]);
			}
		},
		async resetWorktree(targetPath, commit) {
			const dir = await requireWorktree(targetPath);
			const sha = await resolveCommit(commit);
			await textGit(dir, ["clean", "-ffdx", "--quiet"]);
			await textGit(dir, ["checkout", "-f", "--detach", "--quiet", sha]);
			await textGit(dir, ["clean", "-ffdx", "--quiet"]);
		},
		async removeWorktree(targetPath) {
			const target = await requirePoolPath(targetPath);
			for (const { worktree } of await registeredUnder(target)) {
				await spawnGit(top, ["worktree", "remove", "--force", "--force", worktree]);
			}
			await rm(target, { recursive: true, force: true });
			for (const { entry } of await registeredUnder(target)) {
				await rm(entry, { recursive: true, force: true });
			}
			if ((await worktrees()).some((w) => within(w, target))) throw new Error(`could not unregister worktree ${target}`);
		},
		async deleteBranch(branch) {
			if (!branch.startsWith("pika/worker/")) {
				throw new Error(`refusing to delete branch ${JSON.stringify(branch)}: only pika/worker/* branches may be auto-deleted`);
			}
			const ref = `refs/heads/${branch}`;
			if ((await readRef(ref)) !== null) {
				await git(["update-ref", "-d", ref]);
			}
		},
		async snapshot(targetPath, message, base) {
			const dir = await requireWorktree(targetPath);
			await textGit(dir, ["add", "-A"]);
			const tree = await textGit(dir, ["write-tree"]);
			const parent = base === undefined ? await textGit(dir, ["rev-parse", "--verify", "HEAD"]) : await resolveCommit(base);
			if (tree === (await treeOf(parent))) return null;
			const commit = await createCommit(dir, tree, [parent], message);
			const symRef = await spawnGit(dir, ["symbolic-ref", "--quiet", "HEAD"]);
			const targetRef = symRef.status === 0 ? symRef.stdout.toString("utf8").trim() : "HEAD";
			await textGit(dir, ["update-ref", "--no-deref", "-m", "orchestration snapshot", targetRef, commit, ...(base === undefined ? [parent] : [])]);
			return commit;
		},
		readRef,
		async updateRef(ref, value, expectedOld) {
			requireRef(ref);
			requireOid(value);
			if (typeof expectedOld === "string") requireOid(expectedOld);
			const command =
				expectedOld === undefined
					? `update ${ref} ${value}`
					: expectedOld === null
						? `create ${ref} ${value}`
						: `update ${ref} ${value} ${expectedOld}`;
			const output = await spawnGit(top, ["update-ref", "--stdin"], { input: `${command}\n` });
			if (output.status === 0) return;
			if (expectedOld !== undefined) {
				const actual = await readRef(ref);
				if (expectedOld === null ? actual !== null : actual !== expectedOld) throw new RefConflictError(ref, expectedOld, actual);
			}
			throw new GitError(["update-ref", "--stdin", command], output.status, output.stderr);
		},
		async deleteRefs(prefix) {
			const pattern = prefix.replace(/\/+$/, "");
			const segments = pattern.startsWith(`${REF_ROOT}/`) ? pattern.slice(REF_ROOT.length + 1).split("/") : [];
			if (!segments.length || segments.some((s) => !/^[^\s*?[\\]+$/.test(s) || s === "." || s === "..")) {
				throw new Error(`refusing to delete ${JSON.stringify(prefix)}: only ${REF_ROOT}/<runId>[/...] prefixes are allowed`);
			}
			const refs = lines(await git(["for-each-ref", "--format=%(refname)", pattern]));
			if (refs.length) await git(["update-ref", "--stdin"], { input: refs.map((ref) => `delete ${ref}\n`).join("") });
		},
		resolve: resolveCommit,
		treeOf,
		async parentsOf(commit) {
			const resolved = await resolveCommit(commit);
			return (await git(["rev-list", "--parents", "-n", "1", "--end-of-options", resolved])).split(" ").slice(1);
		},
		async trailers(commit) {
			const resolved = await resolveCommit(commit);
			const output = await git([
				"-c",
				"trailer.separators=:",
				"log",
				"-1",
				"--no-show-signature",
				"--format=%(trailers:only,unfold,separator=%x1e,key_value_separator=%x1f)",
				resolved,
			]);
			const result: Record<string, string> = {};
			for (const trailer of output.split("\x1e")) {
				const at = trailer.indexOf("\x1f");
				if (at > 0) result[trailer.slice(0, at).toLowerCase()] = trailer.slice(at + 1);
			}
			return result;
		},
		async message(commit) {
			const raw = (await runGit(top, ["cat-file", "commit", await resolveCommit(commit)])).stdout;
			const at = raw.indexOf("\n\n");
			return at < 0 ? "" : raw.subarray(at + 2).toString("utf8");
		},
		async mergeTree(ours, theirs, mergeBase) {
			let left = await resolveCommit(ours);
			let right = await resolveCommit(theirs);
			if (mergeBase !== undefined) {
				const base = await resolveCommit(mergeBase);
				left = await createCommit(top, await treeOf(left), [base], "orchestration merge side\n");
				right = await createCommit(top, await treeOf(right), [base], "orchestration merge side\n");
			}
			const output = await runGit(top, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", left, right], { ok: [0, 1] });
			const [tree, ...paths] = output.stdout.toString("utf8").split("\0").filter(Boolean);
			if (!tree) throw new GitError(["merge-tree", left, right], output.status, "no tree in output");
			return { clean: output.status === 0, tree, conflicts: [...new Set(paths)] };
		},
		commitTree: (tree, parents, message) => createCommit(top, tree, parents, message),
		async revList(range) {
			return lines(await git(["rev-list", "--reverse", "--topo-order", "--end-of-options", range]));
		},
		diffStat: (range) => git(["diff", ...DIFF_FLAGS, "--stat", "--end-of-options", range]),
		async changedFiles(from, to) {
			const raw = (await runGit(top, ["diff", "--name-only", "-z", ...DIFF_FLAGS, await resolveTreeish(from), await resolveTreeish(to)])).stdout.toString("utf8");
			return raw.split("\0").filter(Boolean);
		},
		async changedLines(range) {
			let total = 0;
			for (const line of lines(await git(["diff", ...DIFF_FLAGS, "--numstat", "--end-of-options", range]))) {
				const [added, deleted] = line.split("\t");
				total += added === "-" ? 1 : Number(added) + Number(deleted);
			}
			return total;
		},
		async ignoredCollisions(from, to) {
			const added = (await git(["diff-tree", "-r", "-z", "--name-only", "--diff-filter=A", await resolveTreeish(from), await resolveTreeish(to)]))
				.split("\0")
				.filter(Boolean);
			const present = new Set<string>();
			for (const addedPath of added) {
				const parts = addedPath.split("/");
				for (let depth = 1; depth <= parts.length; depth++) {
					const entry = parts.slice(0, depth).join("/");
					try {
						if ((await lstat(join(top, entry))).isDirectory()) continue;
					} catch {
						break;
					}
					present.add(entry);
					break;
				}
			}
			if (!present.size) return [];
			const ignored = await spawnGit(top, ["check-ignore", "-z", "--stdin"], { input: [...present].map((p) => `./${p}\0`).join("") });
			return ignored.status === 0 ? ignored.stdout.toString("utf8").split("\0").filter(Boolean).map((p) => p.slice(2)) : [];
		},
		async fastForward(commit) {
			await git(["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--quiet", await resolveCommit(commit)], { hooks: true });
		},
		async applyDiff(from, to, options = {}) {
			const fromTree = await resolveTreeish(from);
			const toTree = await resolveTreeish(to);
			return streamDiffApply(top, fromTree, toTree, options);
		},
	};
}

export { pathExists as vcsPathExists };
