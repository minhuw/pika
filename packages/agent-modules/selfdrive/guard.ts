// selfdrive's guard: while any standing grant or active selfdrive session exists in this process, refuse the tool calls
// that would deliver a Herder run, edit the user's checkout, push or publish, or need privileges, another machine, or
// system settings. Runs in every session of the process; a heuristic preventing accidents, not a sandbox.
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { forEachChild, parse, type Assignment, type Command, type SyntaxNode } from "unbash";
import { hasAnySessionMode } from "../runtime-registry.ts";
import { grants, type StandingApproval } from "./grants.ts";

/** Runtime seams for tests. */
export const guardRuntime = { parse };

const BLOCKED = "Blocked by self-driving mode:";
export const reasons = {
	deliver: `${BLOCKED} delivery waits for your user; record the run as proposed (selfdrive_task with its Herder run id).`,
	checkout: (what: string) =>
		`${BLOCKED} ${what} would change your user's checkout. Make the change through a Herder run or in a worktree under .pi/scratch/.`,
	remote: (what: string) =>
		`${BLOCKED} ${what} leaves this machine, and that waits for your user. Leave the work in a verified Herder run and record it as proposed.`,
	system: (what: string) =>
		`${BLOCKED} ${what} needs privileges or another machine, or changes system settings. Record what is needed as a question for your user (selfdrive_task with needs).`,
	analysis: `${BLOCKED} could not safely parse shell command under selfdrive standing approval.`,
	nesting: `${BLOCKED} shell command exceeds maximum inspection nesting depth under selfdrive standing approval.`,
};

const words = (list: string): Set<string> => new Set(list.split(" "));
const hasSelfdriveMode = (): boolean => hasAnySessionMode("selfdrive");

/** Registers the `tool_call` guard that holds while any standing grant or active selfdrive session exists in this process. */
export function registerGuard(pi: ExtensionAPI): void {
	pi.on("tool_call", (event, ctx) => {
		const active = grants();
		if (active.length === 0 && !hasSelfdriveMode()) return undefined;
		const reason = blockReason(event.toolName, event.input, ctx.cwd, ctx.sessionManager?.getSessionId?.(), active);
		return reason ? { block: true, reason } : undefined;
	});
}

/** Why the guard refuses this tool call while `active` grants exist, or undefined when it may run. */
export function blockReason(toolName: string, input: unknown, cwd: string, sessionId: string | undefined, active: StandingApproval[]): string | undefined {
	const args = (input ?? {}) as Record<string, unknown>;
	if (toolName === "herder_deliver") return active.some((grant) => grant.id === sessionId) ? reasons.deliver : undefined;
	const toplevels = [...new Set(active.map((grant) => canonical(grant.toplevel)))];
	const commonDirs = [...new Set(active.map((grant) => canonical(grant.commonDir)))];
	if (toolName === "write" || toolName === "edit") {
		const raw = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
		const target = raw?.trim() ? resolveToolPath(raw, cwd) : undefined;
		return target && insideCheckout(target, toplevels, commonDirs) ? reasons.checkout(`${toolName} ${target}`) : undefined;
	}
	if ((toolName === "bash" || toolName === "process_start") && typeof args.command === "string" && args.command.trim()) {
		const dir = toolName === "process_start" && typeof args.cwd === "string" ? resolve(cwd, args.cwd.replace(/^@/, "")) : cwd;
		return bashBlockReason(args.command, dir, toplevels, commonDirs);
	}
	if (toolName === "agent_browser" || toolName === "agent_desktop") {
		const isDesktop = toolName === "agent_desktop";
		const argv = Array.isArray(args.argv) ? args.argv.filter((a): a is string => typeof a === "string" && (!isDesktop || a.trim().length > 0)) : [];
		if (argv.length === 0) return undefined;
		const rawCwd = isDesktop ? normalizeAgentDesktopCwd(args.cwd) : (typeof args.cwd === "string" && args.cwd.length > 0 ? args.cwd : undefined);
		const dir = rawCwd ? canonical(resolve(canonical(cwd), rawCwd)) : canonical(cwd);
		const hit = extractCliWriteTargets(toolName, argv, dir).find((target) => insideCheckout(target, toplevels, commonDirs));
		return hit ? reasons.checkout(`${toolName} ${hit}`) : undefined;
	}
	return undefined;
}

// ---- Paths ----

/** Canonical form of an absolute or `cwd`-relative path, following dangling symlinks to where a write would land. */
export function canonical(path: string, seen = new Set<string>()): string {
	const absolute = resolve(path);
	const trailing: string[] = [];
	let current = absolute;
	for (;;) {
		try {
			const real = realpathSync.native(current);
			return trailing.length > 0 ? join(real, ...trailing) : real;
		} catch {
			try {
				if (lstatSync(current).isSymbolicLink() && !seen.has(current)) {
					seen.add(current);
					const target = canonical(resolve(dirname(current), readlinkSync(current)), seen);
					return trailing.length > 0 ? join(target, ...trailing) : target;
				}
			} catch {}
		}
		const parent = dirname(current);
		if (parent === current) return absolute;
		trailing.unshift(basename(current));
		current = parent;
	}
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const GITDIR_RE = /^gitdir:\s*(.+?)\s*$/m;

function resolveToolPath(raw: string, cwd: string): string | undefined {
	let path = raw.replace(UNICODE_SPACES, " ");
	if (path.startsWith("@")) path = path.slice(1);
	if (path === "~") path = homedir();
	else if (path.startsWith("~/")) path = join(homedir(), path.slice(2));
	else if (/^file:\/\//.test(path)) {
		try { path = fileURLToPath(path); } catch { return undefined; }
	}
	return canonical(resolve(canonical(cwd), path));
}

const within = (parent: string, child: string): string | undefined => {
	const rel = relative(parent, child);
	return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? undefined : rel;
};

function inWorktreeCheckout(path: string, toplevels: string[]): boolean {
	return toplevels.some((toplevel) => {
		const rel = within(toplevel, path);
		if (rel === undefined) return false;
		const [first, second] = rel.split(sep);
		if (first === ".git" || (first === ".pi" && (second === "scratch" || second === "workspaces"))) return false;
		return !inLinkedWorktree(toplevel, path);
	});
}

/** True when canonical `path` is in a grant's checkout (outside `.pi/scratch/`, `.pi/workspaces/`, linked worktrees) or protected `.git/` internals. */
export function insideCheckout(path: string, toplevels: string[], commonDirs: string[] = []): boolean {
	const canonicalToplevels = [...new Set(toplevels.map((dir) => canonical(dir)))];
	return inWorktreeCheckout(path, canonicalToplevels) || inProtectedGitDir(path, protectedGitDirsOf(canonicalToplevels, commonDirs));
}

function readGitDirPointer(dotGit: string, baseDir: string): string | undefined {
	try {
		if (!statSync(dotGit).isFile()) return undefined;
		const target = GITDIR_RE.exec(readFileSync(dotGit, "utf8"))?.[1];
		return target ? canonical(resolve(baseDir, target)) : undefined;
	} catch { return undefined; }
}

function readCommonDirPointer(gitDir: string): string | undefined {
	try {
		const common = readFileSync(join(gitDir, "commondir"), "utf8").trim();
		return common ? canonical(resolve(gitDir, common)) : undefined;
	} catch { return undefined; }
}

function protectedGitDirsOf(toplevels: string[], commonDirs: string[]): string[] {
	const dirs = new Set<string>(commonDirs.map((dir) => canonical(dir)));
	for (const toplevel of toplevels) {
		const canonicalTop = canonical(toplevel);
		const dotGit = join(canonicalTop, ".git");
		dirs.add(canonical(dotGit));
		const target = readGitDirPointer(dotGit, canonicalTop);
		if (target) {
			dirs.add(target);
			const common = readCommonDirPointer(target);
			if (common) dirs.add(common);
		}
	}
	return [...dirs];
}

function gitCommonDirOf(dir: string): string | undefined {
	const start = canonical(dir);
	const fromWorktree = readCommonDirPointer(start);
	if (fromWorktree) return fromWorktree;
	for (let cur = start; ; cur = dirname(cur)) {
		const dotGit = join(cur, ".git");
		try {
			const stat = statSync(dotGit);
			if (stat.isDirectory()) return canonical(dotGit);
			if (stat.isFile()) {
				const gitDir = readGitDirPointer(dotGit, cur);
				return gitDir ? (readCommonDirPointer(gitDir) ?? gitDir) : undefined;
			}
		} catch {}
		const parent = dirname(cur);
		if (parent === cur) return undefined;
	}
}

function inProtectedGitDir(path: string, gitDirs: string[]): boolean {
	return gitDirs.some((gitDir) => {
		const rel = within(gitDir, path);
		if (rel === undefined) return false;
		if (rel === "") return true;
		const [first, second, third] = rel.split(sep);
		if (first === "herder" && (second === "worktrees" || second === "runs") && third !== undefined) return false;
		return !(first === "worktrees" && second !== undefined);
	});
}

function inLinkedWorktree(toplevel: string, path: string): boolean {
	for (let dir = path; dir !== toplevel && within(toplevel, dir); dir = dirname(dir)) {
		const dotGit = join(dir, ".git");
		try { if (!lstatSync(dotGit).isFile()) return false; } catch { continue; }
		try {
			const gitdir = GITDIR_RE.exec(readFileSync(dotGit, "utf8"))?.[1];
			return gitdir !== undefined && basename(dirname(resolve(dir, gitdir))) === "worktrees";
		} catch { return false; }
	}
	return false;
}

// ---- Bash ----

const MAX_NESTING_DEPTH = 8;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOCAL_SHELLS = words("sh bash zsh dash ksh");
const WRITE_REDIRECTS = words("> >> >| &> &>> <> >&");
const PSEUDO_DEVICE = /^\/dev\/(?:null|stdin|stdout|stderr|tty|fd\/\d+|tcp\/.*|udp\/.*)$/;
const PRIVILEGE = words("sudo doas su pkexec");
const SYSTEM = words("ssh scp sftp systemctl launchctl shutdown reboot halt poweroff pmset crontab mount umount wrmsr nvram");
const MUTATING_GIT = words("add commit merge rebase reset checkout switch restore stash cherry-pick revert am apply tag update-ref clean rm mv pull");
const GIT_OPTIONS_WITH_VALUE = words("-C -c --git-dir --work-tree --namespace --super-prefix --config-env");
const DANGEROUS_GIT_CONFIG_KEY = /^(?:alias|core|include|includeif)\./i;
const DANGEROUS_GIT_CONFIG_SECTION = /^(?:alias|core|include|includeif)(?:\.|$)/i;
const GIT_CONFIG_OPTIONS_WITH_VALUE = words("-f --file --blob --type --default --value --comment");
const GIT_CONFIG_READ_FLAGS = words("--list -l --get --get-all --get-regexp --get-urlmatch --get-color --get-colorbool");
const GIT_CONFIG_WRITE_FLAGS = words("--add --replace-all --unset --unset-all");
const GIT_CONFIG_SECTION_FLAGS = words("--remove-section --rename-section");
const PACKAGE_INSTALLS: Record<string, Set<string>> = {
	npm: words("install i in add ci clean-install ic install-clean isntall remove rm r un uninstall unlink update up upgrade dedupe prune link ln"),
	pnpm: words("install i add remove rm uninstall un update up upgrade prune link unlink"),
	yarn: words("install add remove upgrade up link unlink"),
};
const PACKAGE_DIR_OPTIONS = ["--prefix", "-C", "--dir", "--cwd"];
const GH_MUTATING: Record<string, Set<string> | { except: Set<string> }> = {
	pr: words("create merge close comment edit review ready reopen lock unlock update-branch"),
	issue: words("create close comment edit reopen delete lock unlock pin unpin transfer develop"),
	release: { except: words("list view download") },
	repo: words("create delete edit rename archive unarchive fork sync"),
	workflow: words("run enable disable"),
	run: words("rerun cancel delete"),
	gist: words("create edit delete rename"),
	secret: words("set delete"),
	variable: words("set delete"),
	label: words("create edit delete clone"),
};

const expandHome = (word: string): string => {
	const home = homedir();
	const tilde = word === "~" ? home : word.startsWith("~/") ? join(home, word.slice(2)) : word;
	return tilde.replace(/\$\{HOME\}|\$HOME(?=$|\/)/g, home);
};
const resolveFrom = (dir: string, word: string): string => canonical(resolve(dir, expandHome(word)));

const positionals = (args: string[], withValue: Set<string> = new Set()): string[] => {
	const out: string[] = [];
	let options = true;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (options && arg === "--") options = false;
		else if (options && withValue.has(arg)) i++;
		else if (!(options && arg.startsWith("-") && arg !== "-")) out.push(arg);
	}
	return out;
};

/** Value of the last `name value` / `name=value` / `-Xvalue` option among `names`. */
const optionValue = (args: string[], names: string[]): string | undefined => {
	let value: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		for (const name of names) {
			if (arg === name && i + 1 < args.length) value = args[i + 1];
			else if (name.startsWith("--") && arg.startsWith(`${name}=`)) value = arg.slice(name.length + 1);
			else if (/^-[A-Za-z]$/.test(name) && arg.startsWith(name) && arg.length > 2) value = arg.slice(2);
		}
	}
	return value;
};

interface ShellState {
	cwd: string;
	stdin: boolean;
	stdinEnv?: Map<string, string>;
	stdinCwd?: string;
	vars: Map<string, string>;
	env: Map<string, string>;
}

/** Why the guard refuses a `bash` command, or undefined. */
export function bashBlockReason(command: string, cwd: string, toplevels: string[], commonDirs: string[] = []): string | undefined {
	const found: string[] = [];
	const canonicalToplevels = [...new Set(toplevels.map((dir) => canonical(dir)))];
	const protectedGitDirs = protectedGitDirsOf(canonicalToplevels, commonDirs);
	const inCheckout = (path: string): boolean => inWorktreeCheckout(path, canonicalToplevels) || inProtectedGitDir(path, protectedGitDirs);
	const at = resolveFrom;
	let st: ShellState = { cwd: canonical(cwd), stdin: false, vars: new Map(), env: new Map() };
	const snap = (): ShellState => ({ ...st, vars: new Map(st.vars), env: new Map(st.env) });
	const writes = (what: string, targets: string[], dir: string): void => {
		const hit = targets.map((target) => at(dir, target)).find(inCheckout);
		if (hit) found.push(reasons.checkout(`${what} ${hit}`));
	};

	const findExecDirTargets = (root: string, dir: string): Array<{ execDir: string; placeholder: string }> => {
		const resolvedRoot = at(dir, root);
		if (isExistingFile(resolvedRoot)) return [{ execDir: dirname(resolvedRoot), placeholder: `./${basename(resolvedRoot)}` }];
		const dirs = new Set<string>([resolvedRoot]);
		for (const protectedDir of [...canonicalToplevels, ...protectedGitDirs]) {
			if (within(resolvedRoot, protectedDir) !== undefined) dirs.add(protectedDir);
		}
		for (const candidate of [...dirs]) {
			if (inCheckout(candidate)) dirs.add(join(candidate, "_"));
		}
		return [...dirs].map((execDir) => ({ execDir, placeholder: "." }));
	};

	const inspect = (all: string[], depth: number, prefixAssignments?: Map<string, string>, baseDir: string = st.cwd): void => {
		const cmdEnv = new Map<string, string>(st.env);
		if (prefixAssignments) for (const [k, v] of prefixAssignments) cmdEnv.set(k, v);
		const unwrapped = unwrapCommandWrappers(all, cmdEnv, baseDir, depth, { unwrapXargs: true });
		if (!unwrapped.ok) return void found.push(unwrapped.reason);
		const { words: cmdWords, dir } = unwrapped;
		if (cmdWords[0] === undefined) return;
		depth = unwrapped.depth;
		const verb = basename(cmdWords[0]);
		const args = cmdWords.slice(1);

		if (PRIVILEGE.has(verb) || SYSTEM.has(verb)) return void found.push(reasons.system(verb));
		if (verb === "sysctl" && args.some((a) => a === "-w" || /^-\w*w/.test(a) || (!a.startsWith("-") && a.includes("=")))) {
			return void found.push(reasons.system("sysctl -w"));
		}
		if (verb === "rsync") {
			const paths = positionals(args, words("-e --rsh -f --filter --exclude --include -T --temp-dir"));
			if (paths.some((p) => /^[^/]+:/.test(p))) return void found.push(reasons.system("rsync to another machine"));
			return paths.length >= 2 ? writes("rsync into", [paths.at(-1)!], dir) : undefined;
		}
		if (LOCAL_SHELLS.has(verb) || verb === "eval") {
			const flag = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
			const script = verb === "eval" ? args.join(" ") : (flag >= 0 ? args.slice(flag + 1).find((a) => !a.startsWith("-")) : undefined);
			if (script) run(script, depth + 1, cmdEnv, dir);
			return;
		}
		if (verb === "export" || ((verb === "declare" || verb === "typeset") && args.some((a) => /^-[A-Za-z]*x[A-Za-z]*$/.test(a)))) {
			const unexport = verb === "export" && args.some((a) => /^-[A-Za-z]*n[A-Za-z]*$/.test(a));
			for (const arg of positionals(args)) {
				const eq = arg.indexOf("=");
				const name = eq > 0 ? arg.slice(0, eq) : arg;
				if (!IDENT.test(name)) continue;
				if (eq > 0) {
					const val = arg.slice(eq + 1);
					st.vars.set(name, val);
					unexport ? st.env.delete(name) : st.env.set(name, val);
				} else if (unexport) st.env.delete(name);
				else if (st.vars.has(name)) st.env.set(name, st.vars.get(name)!);
			}
			return;
		}
		if (verb === "unset") {
			for (const arg of positionals(args)) { st.vars.delete(arg); st.env.delete(arg); }
			return;
		}
		if (verb === "cd" || verb === "pushd") {
			const dest = args.find((a) => !a.startsWith("-")) ?? "~";
			if (dest !== "-") st.cwd = at(st.cwd, dest);
			return;
		}
		if (verb === "git") {
			let gitCwd = dir;
			let gitDirOpt = cmdEnv.get("GIT_DIR");
			let workTreeOpt = cmdEnv.get("GIT_WORK_TREE");
			let i = 0;
			for (; i < args.length; i++) {
				const arg = args[i]!;
				if (arg === "-C" || (arg.startsWith("-C") && arg.length > 2)) gitCwd = at(gitCwd, arg.length > 2 ? arg.slice(2) : (args[++i] ?? "."));
				else if (arg === "--work-tree" || arg.startsWith("--work-tree=")) workTreeOpt = arg === "--work-tree" ? args[++i] : arg.slice("--work-tree=".length);
				else if (arg === "--git-dir" || arg.startsWith("--git-dir=")) gitDirOpt = arg === "--git-dir" ? args[++i] : arg.slice("--git-dir=".length);
				else if (arg === "-c" || (arg.startsWith("-c") && arg.length > 2) || arg === "--config-env" || arg.startsWith("--config-env=")) {
					const cfg = arg.startsWith("--") ? "--config-env" : "-c";
					const raw = arg === cfg ? args[++i] : arg.slice(cfg.length + (cfg === "-c" ? 0 : 1));
					const key = raw?.split("=")[0];
					if (key && DANGEROUS_GIT_CONFIG_KEY.test(key)) return void found.push(reasons.system(`git ${cfg} ${key}`));
				} else if (GIT_OPTIONS_WITH_VALUE.has(arg)) i++;
				else if (!arg.startsWith("-")) break;
			}
			const sub = args[i];
			const rest = args.slice(i + 1);
			if (sub === "config") {
				const parsed = parseGitConfig(rest);
				const key = dangerousGitConfig(parsed);
				if (key) return void found.push(reasons.system(`git config ${key}`));
				const mutation = gitConfigMutation(parsed);
				if (mutation) {
					const explicitFile = mutation.file ?? (mutation.scope === undefined ? cmdEnv.get("GIT_CONFIG") : undefined);
					if (explicitFile !== undefined) {
						const target = at(gitCwd, explicitFile);
						if (inCheckout(target)) return void found.push(reasons.checkout(`git config ${target}`));
					} else if (mutation.scope !== "global" && mutation.scope !== "system") {
						const base = gitDirOpt !== undefined ? at(gitCwd, gitDirOpt) : gitCwd;
						const common = mutation.scope !== "worktree" ? gitCommonDirOf(base) : undefined;
						const hit = [base, ...(common ? [common] : [])].find(inCheckout);
						if (hit) return void found.push(reasons.checkout(`git config in ${hit}`));
					}
				}
				return;
			}
			if (sub === "push" || sub === "send-email") return void found.push(reasons.remote(`git ${sub}`));
			if (sub !== undefined && mutatingGit(sub, rest)) {
				const resolvedGitDir = gitDirOpt !== undefined ? at(gitCwd, gitDirOpt) : undefined;
				const resolvedWorkTree = workTreeOpt !== undefined ? at(gitCwd, workTreeOpt) : undefined;
				const targets = [
					...(resolvedGitDir !== undefined ? [resolvedGitDir] : []),
					...(resolvedWorkTree !== undefined ? [resolvedWorkTree] : []),
					...(resolvedGitDir === undefined || resolvedWorkTree === undefined ? [gitCwd] : []),
				];
				if (sub === "remote") {
					const common = gitCommonDirOf(resolvedGitDir ?? gitCwd);
					if (common) targets.push(common);
				}
				const hit = targets.find(inCheckout);
				if (hit) found.push(reasons.checkout(`git ${sub} in ${hit}`));
			}
			return;
		}
		if (verb === "gh") return void ghReason(args, dir, inCheckout, found);
		if (verb === "npm" || verb === "pnpm" || verb === "yarn") {
			const pos = positionals(args, new Set([...PACKAGE_DIR_OPTIONS, "--workspace", "-w", "--filter", "--registry", "--tag", "--otp"]));
			const sub = pos[0] === "npm" && verb === "yarn" ? `npm ${pos[1]}` : pos[0];
			if (sub === "publish" || sub === "unpublish" || sub === "npm publish") return void found.push(reasons.remote(`${verb} ${sub}`));
			const global = args.some((a) => a === "-g" || a === "--global" || a === "--location=global") || pos[0] === "global";
			const installs = !global && (sub === undefined ? verb === "yarn" : PACKAGE_INSTALLS[verb]!.has(sub));
			const target = optionValue(args, PACKAGE_DIR_OPTIONS);
			const where = target ? at(dir, target) : dir;
			if (installs && inCheckout(where)) found.push(reasons.checkout(`${verb} ${sub ?? "install"} in ${where}`));
			return;
		}
		if (verb === "cargo") {
			const sub = positionals(args, words("-Z --config -C"))[0];
			if (sub === "publish" || sub === "yank" || sub === "owner") found.push(reasons.remote(`cargo ${sub}`));
			return;
		}
		if ((verb === "docker" || verb === "podman") && (positionals(args).slice(0, 2).includes("push") || args.includes("--push"))) {
			return void found.push(reasons.remote(`${verb} push`));
		}
		if (verb === "sed" || verb === "perl") {
			const edit = inPlaceEdit(verb, args);
			if (edit) writes(`${verb} -i`, edit.length > 0 ? edit : ["."], dir);
			return;
		}
		if (verb === "find") {
			const roots = findRoots(args);
			if (args.includes("-delete")) writes("find -delete", roots, dir);
			const subst = (tpl: string[], exact: string, embedded: string) =>
				tpl.map((a) => (a === "{}" ? exact : a.includes("{}") ? a.replaceAll("{}", embedded) : a));
			for (let i = 0; i < args.length; i++) {
				const action = args[i]!;
				if (!["-exec", "-execdir", "-ok", "-okdir"].includes(action)) continue;
				const end = args.findIndex((a, k) => k > i && (a === ";" || a === "+"));
				const template = args.slice(i + 1, end < 0 ? undefined : end);
				for (const root of roots) {
					if (action === "-execdir" || action === "-okdir") {
						for (const { execDir, placeholder } of findExecDirTargets(root, dir)) {
							inspect(subst(template, placeholder, placeholder), depth, cmdEnv, execDir);
						}
					} else {
						const embedded = isExistingFile(at(dir, root)) ? root : join(root, "_");
						inspect(subst(template, root, embedded), depth, cmdEnv, dir);
					}
				}
				if (end < 0) break;
				i = end;
			}
			return;
		}
		if (verb === "patch") {
			const target = optionValue(args, ["-d", "--directory"]);
			const where = target ? at(dir, target) : dir;
			if (!args.includes("--dry-run") && inCheckout(where)) found.push(reasons.checkout(`patch in ${where}`));
			return;
		}
		const targets = fileTargets(verb, args);
		if (targets) writes(verb, targets.length > 0 ? targets : ["."], dir);
	};

	const run = (script: string, depth: number, nextEnv?: Map<string, string>, nextCwd?: string): void => {
		if (depth > MAX_NESTING_DEPTH) return void found.push(reasons.nesting);
		const saved = snap();
		st = {
			cwd: nextCwd ?? st.cwd,
			stdin: false,
			vars: nextEnv ? new Map(nextEnv) : new Map(st.vars),
			env: nextEnv ? new Map(nextEnv) : new Map(st.env),
		};
		try { visit(guardRuntime.parse(script), depth); } catch { found.push(reasons.analysis); }
		st = saved;
	};

	const visit = (node: SyntaxNode, depth: number): void => {
		const children = (): void => forEachChild(node, (child) => visit(child, depth));
		switch (node.type) {
			case "Script":
				children();
				if (node.errors && node.errors.length > 0) found.push(reasons.analysis);
				return;
			case "Subshell":
			case "CommandExpansion":
			case "ProcessSubstitution":
			case "ArithmeticCommandExpansion": {
				const saved = snap();
				children();
				st.cwd = saved.cwd; st.vars = saved.vars; st.env = saved.env;
				return;
			}
			case "Pipeline": {
				const saved = snap();
				for (const stage of node.commands) {
					const s = shellCommandContext(stage, saved.env, saved.cwd, depth);
					if (s) { st.stdin = true; st.stdinEnv = s.env; st.stdinCwd = s.cwd; break; }
				}
				for (const stage of node.commands) {
					st.cwd = saved.cwd; st.vars = new Map(saved.vars); st.env = new Map(saved.env);
					visit(stage, depth);
				}
				st = saved;
				return;
			}
			case "Redirected": {
				const before = st.cwd;
				visit(node.command, depth);
				const after = st.cwd;
				st.cwd = before;
				for (const redirect of node.redirects) visit(redirect, depth);
				st.cwd = after;
				return;
			}
			case "Redirect": {
				const target = node.target?.value;
				if (!target || !WRITE_REDIRECTS.has(node.operator) || PSEUDO_DEVICE.test(target)) return;
				if (node.operator === ">&" && /^(?:\d+|-)$/.test(target)) return;
				writes("a redirection to", [target], st.cwd);
				return;
			}
			case "HereDoc":
			case "HereString": {
				children();
				const script = node.type === "HereDoc" ? node.body.text : node.target?.value;
				if (st.stdin && script) run(script, depth + 1, st.stdinEnv, st.stdinCwd);
				return;
			}
			case "Command": {
				const { stdin, stdinEnv, stdinCwd } = st;
				const s = shellCommandContext(node, st.env, st.cwd, depth);
				if (s) { st.stdin = true; st.stdinEnv = s.env; st.stdinCwd = s.cwd; }
				children();
				st.stdin = stdin; st.stdinEnv = stdinEnv; st.stdinCwd = stdinCwd;
				const prefix = prefixEnv(node);
				if (node.name === undefined) {
					for (const [k, v] of prefix) { st.vars.set(k, v); if (st.env.has(k)) st.env.set(k, v); }
					return;
				}
				inspect(commandWords(node), depth, prefix);
				return;
			}
			default:
				children();
		}
	};

	run(command, 0);
	return found[0];
}

const assignmentValue = (a: Assignment): string => (a.value.type === "Word" ? a.value.value : "");

function prefixEnv(command: Command): Map<string, string> {
	const env = new Map<string, string>();
	for (const item of command.prefix) if (item.type === "Assignment") env.set(item.name, assignmentValue(item));
	return env;
}

function commandWords(command: Command): string[] {
	const out: string[] = [];
	if (command.name?.type === "Word") out.push(command.name.value);
	for (const arg of command.args) {
		if (arg.type === "Word") out.push(arg.value);
		else if (arg.type === "Assignment") out.push(`${arg.name}=${assignmentValue(arg)}`);
	}
	return out;
}

const ENV_SIMPLE_ESCAPES: Record<string, string> = {
	"\\": "\\", '"': '"', "'": "'", t: "\t", n: "\n", r: "\r", f: "\f", v: "\v", $: "$", "#": "#", " ": " ", "\t": "\t",
};

/** Splits an `env -S` / `--split-string` argument into tokens, failing closed (undefined) on malformed syntax. */
function splitEnvString(input: string, env: Map<string, string>): string[] | undefined {
	const tokens: string[] = [];
	let current = "";
	let inToken = false;
	let quote: "'" | '"' | null = null;
	const flush = () => { if (inToken) { tokens.push(current); current = ""; inToken = false; } };
	const expandVar = (pos: number): [string, number] | undefined => {
		if (input[pos + 1] !== "{") return undefined;
		const close = input.indexOf("}", pos + 2);
		if (close < 0) return undefined;
		const name = input.slice(pos + 2, close);
		if (!IDENT.test(name)) return undefined;
		return [env.has(name) ? env.get(name)! : `\${${name}}`, close];
	};

	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		if (quote === "'") {
			if (ch === "'") quote = null;
			else if (ch === "\\") {
				if (i + 1 >= input.length) return undefined;
				const next = input[i + 1]!;
				if (next === "'" || next === "\\") { current += next; i++; } else current += ch;
			} else current += ch;
		} else if (quote === '"') {
			if (ch === '"') quote = null;
			else if (ch === "\\") {
				if (i + 1 >= input.length) return undefined;
				const next = input[++i]!;
				if (next === "_") current += " ";
				else if (Object.hasOwn(ENV_SIMPLE_ESCAPES, next)) current += ENV_SIMPLE_ESCAPES[next]!;
				else return undefined;
			} else if (ch === "$") {
				const expanded = expandVar(i);
				if (!expanded) return undefined;
				current += expanded[0]; i = expanded[1];
			} else current += ch;
		} else if (/\s/.test(ch)) {
			flush();
		} else if (ch === "#" && !inToken) {
			break;
		} else if (ch === "'" || ch === '"') {
			quote = ch; inToken = true;
		} else if (ch === "\\") {
			if (i + 1 >= input.length) return undefined;
			const next = input[++i]!;
			if (next === "c") break;
			if (next === "_") flush();
			else if (Object.hasOwn(ENV_SIMPLE_ESCAPES, next)) { current += ENV_SIMPLE_ESCAPES[next]!; inToken = true; }
			else return undefined;
		} else if (ch === "$") {
			const expanded = expandVar(i);
			if (!expanded) return undefined;
			if (expanded[0].length > 0) { current += expanded[0]; inToken = true; }
			i = expanded[1];
		} else {
			current += ch; inToken = true;
		}
	}
	if (quote !== null) return undefined;
	flush();
	return tokens;
}

type UnwrapEnvResult = { ok: true; words: string[]; depth: number; chdir?: string } | { ok: false; reason: string };
const ENV_LONG_NOOP = words("--null --debug --list-signal-handling --help --version");
const ENV_LONG_SIGNAL = words("--block-signal --default-signal --ignore-signal");

/** Unwraps `env` options, `-S`/`--split-string` expansions, and `NAME=VALUE` assignments. */
function unwrapEnv(allWords: string[], cmdEnv: Map<string, string>, depth: number): UnwrapEnvResult {
	let list = allWords.slice(1);
	let options = true;
	let currentDepth = depth;
	let chdir: string | undefined;
	const lookupEnv = new Map(cmdEnv);
	const fail: UnwrapEnvResult = { ok: false, reason: reasons.analysis };

	for (let i = 0; i < list.length; i++) {
		const word = list[i]!;
		const splitInto = (raw: string): UnwrapEnvResult | undefined => {
			if (currentDepth + 1 > MAX_NESTING_DEPTH) return { ok: false, reason: reasons.nesting };
			const splitTokens = splitEnvString(raw, lookupEnv);
			if (splitTokens === undefined) return fail;
			currentDepth++;
			list = [...splitTokens, ...list.slice(i + 1)];
			i = -1;
			return undefined;
		};
		if (options) {
			if (word === "--") { options = false; continue; }
			if (word === "-" || word === "--ignore-environment") { cmdEnv.clear(); continue; }
			const eq = word.indexOf("=");
			const longFlag = eq > 0 ? word.slice(0, eq) : word;
			if (longFlag === "--chdir" || longFlag === "--unset" || longFlag === "--argv0" || longFlag === "--split-string") {
				const val = eq > 0 ? word.slice(eq + 1) : list[++i];
				if (val === undefined) return fail;
				if (longFlag === "--chdir") chdir = val;
				else if (longFlag === "--unset") { cmdEnv.delete(val); lookupEnv.delete(val); }
				else if (longFlag === "--split-string") { const err = splitInto(val); if (err) return err; }
				continue;
			}
			if (ENV_LONG_NOOP.has(word) || ENV_LONG_SIGNAL.has(longFlag)) continue;
			if (word.startsWith("--")) return fail;
			if (word.startsWith("-") && word.length > 1) {
				for (let k = 1; k < word.length; k++) {
					const f = word[k]!;
					if (f === "i") cmdEnv.clear();
					else if (f === "0" || f === "v") continue;
					else if (f === "C" || f === "u" || f === "P" || f === "a" || f === "S") {
						const val = k + 1 < word.length ? word.slice(k + 1) : list[++i];
						if (val === undefined) return fail;
						if (f === "C") chdir = val;
						else if (f === "u") { cmdEnv.delete(val); lookupEnv.delete(val); }
						else if (f === "S") { const err = splitInto(val); if (err) return err; }
						break;
					} else return fail;
				}
				continue;
			}
		}
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
			options = false;
			const eq = word.indexOf("=");
			cmdEnv.set(word.slice(0, eq), word.slice(eq + 1));
			continue;
		}
		return { ok: true, words: list.slice(i), depth: currentDepth, chdir };
	}
	return { ok: true, words: [], depth: currentDepth, chdir };
}

type UnwrapExecResult = { ok: true; words: string[] } | { ok: false; reason: string };

function unwrapExec(allWords: string[], cmdEnv: Map<string, string>): UnwrapExecResult {
	let i = 1;
	for (; i < allWords.length; i++) {
		const word = allWords[i]!;
		if (word === "--") { i++; break; }
		if (!word.startsWith("-") || word === "-") break;
		if (word.startsWith("--")) return { ok: false, reason: reasons.analysis };
		for (let k = 1; k < word.length; k++) {
			const f = word[k]!;
			if (f === "c") cmdEnv.clear();
			else if (f === "l") continue;
			else if (f === "a") {
				if (k + 1 < word.length) break;
				if (i + 1 >= allWords.length) return { ok: false, reason: reasons.analysis };
				i++;
				break;
			} else return { ok: false, reason: reasons.analysis };
		}
	}
	return { ok: true, words: allWords.slice(i) };
}

type UnwrapCommandWrappersResult = { ok: true; words: string[]; dir: string; depth: number } | { ok: false; reason: string };
const WRAPPER_VALUE_FLAGS: Record<string, Set<string>> = {
	nice: words("-n"),
	timeout: words("-s -k --signal --kill-after"),
	xargs: words("-I -n -P -L -s -d -E -a"),
	stdbuf: words("-i -o -e"),
};

function unwrapCommandWrappers(
	initialWords: string[],
	env: Map<string, string>,
	initialDir: string,
	initialDepth: number,
	options: { unwrapXargs?: boolean; unwrapSudo?: boolean } = {},
): UnwrapCommandWrappersResult {
	let list = initialWords;
	let dir = initialDir;
	let depth = initialDepth;
	for (;;) {
		const verb = list[0] === undefined ? undefined : basename(list[0]);
		if (verb === undefined) break;
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(list[0]!)) {
			const eq = list[0]!.indexOf("=");
			env.set(list[0]!.slice(0, eq), list[0]!.slice(eq + 1));
			list = list.slice(1);
		} else if (verb === "env") {
			const unwrapped = unwrapEnv(list, env, depth);
			if (!unwrapped.ok) return unwrapped;
			if (unwrapped.chdir !== undefined) dir = resolveFrom(dir, unwrapped.chdir);
			list = unwrapped.words; depth = unwrapped.depth;
		} else if (verb === "exec") {
			const unwrapped = unwrapExec(list, env);
			if (!unwrapped.ok) return unwrapped;
			list = unwrapped.words;
		} else if (verb === "command" || verb === "builtin" || verb === "nohup" || verb === "time") {
			list = list.slice(1);
			while (list[0]?.startsWith("-")) { const opt = list[0]; list = list.slice(1); if (opt === "--") break; }
		} else if (verb === "nice" || verb === "timeout" || verb === "stdbuf" || (options.unwrapXargs && verb === "xargs")) {
			const withValue = WRAPPER_VALUE_FLAGS[verb]!;
			let i = 1;
			while (i < list.length && list[i]!.startsWith("-")) i += withValue.has(list[i]!) ? 2 : 1;
			if (verb === "timeout") i++;
			list = list.slice(i);
		} else if (options.unwrapSudo && verb === "sudo") {
			list = list.slice(1);
		} else break;
	}
	return { ok: true, words: list, dir, depth };
}

function shellCommandContext(node: SyntaxNode, baseEnv: Map<string, string>, baseCwd: string, initialDepth = 0): { env: Map<string, string>; cwd: string } | undefined {
	if (node.type !== "Command") return undefined;
	const env = new Map(baseEnv);
	for (const [k, v] of prefixEnv(node)) env.set(k, v);
	const unwrapped = unwrapCommandWrappers(commandWords(node), env, baseCwd, initialDepth, { unwrapSudo: true });
	if (!unwrapped.ok) return undefined;
	const first = unwrapped.words[0];
	return first !== undefined && LOCAL_SHELLS.has(basename(first)) ? { env, cwd: unwrapped.dir } : undefined;
}

const isExistingFile = (path: string): boolean => { try { return !statSync(path).isDirectory(); } catch { return false; } };

function findRoots(args: string[]): string[] {
	const roots: string[] = [];
	let i = 0;
	while (i < args.length) {
		const arg = args[i]!;
		if (arg === "--") { i++; break; }
		if (arg === "-D") { i += 2; continue; }
		if (arg === "-f" && i + 1 < args.length) { roots.push(args[i + 1]!); i += 2; continue; }
		if (/^-[HLPEXdsx]+$/.test(arg) || /^-O\d+$/.test(arg)) { i++; continue; }
		break;
	}
	for (; i < args.length; i++) {
		const arg = args[i]!;
		if (arg.startsWith("-") || arg === "(" || arg === "!") break;
		roots.push(arg);
	}
	return roots.length > 0 ? roots : ["."];
}

type GitConfigScope = "global" | "system" | "local" | "worktree";
type ParsedGitConfig = { readOnly: boolean; writeFlag: boolean; editFlag: boolean; sectionFlag: boolean; file?: string; scope?: GitConfigScope; pos: string[] };

function parseGitConfig(rest: string[]): ParsedGitConfig {
	let readOnly = false;
	let writeFlag = false;
	let editFlag = false;
	let sectionFlag = false;
	let file: string | undefined;
	let scope: GitConfigScope | undefined;
	const pos: string[] = [];
	let options = true;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (options && arg === "--") { options = false; continue; }
		if (options && arg.startsWith("-") && arg !== "-") {
			if (arg === "-f" || arg === "--file") file = rest[++i];
			else if (arg.startsWith("--file=")) file = arg.slice("--file=".length);
			else if (arg.startsWith("-f") && arg.length > 2) file = arg.slice(2);
			else if (arg === "--global" || arg === "--system" || arg === "--local" || arg === "--worktree") scope = arg.slice(2) as GitConfigScope;
			else if (arg === "-e" || arg === "--edit") editFlag = true;
			else if (GIT_CONFIG_READ_FLAGS.has(arg)) readOnly = true;
			else if (GIT_CONFIG_WRITE_FLAGS.has(arg)) writeFlag = true;
			else if (GIT_CONFIG_SECTION_FLAGS.has(arg)) sectionFlag = true;
			else if (GIT_CONFIG_OPTIONS_WITH_VALUE.has(arg)) i++;
			else if (/^-[A-Za-z]+$/.test(arg)) { if (arg.includes("e")) editFlag = true; if (arg.includes("l")) readOnly = true; }
			continue;
		}
		pos.push(arg);
	}
	return { readOnly, writeFlag, editFlag, sectionFlag, file, scope, pos };
}

function dangerousGitConfig({ readOnly, writeFlag, sectionFlag, pos }: ParsedGitConfig): string | undefined {
	if (pos.length === 0) return undefined;
	const first = pos[0]!;
	if (!readOnly && !writeFlag && !sectionFlag) {
		if (first === "list" || first === "get") return undefined;
		if (first === "set" || first === "unset") return pos[1] && DANGEROUS_GIT_CONFIG_KEY.test(pos[1]) ? pos[1] : undefined;
		if (first === "remove-section" || first === "rename-section") return pos.slice(1).find((s) => DANGEROUS_GIT_CONFIG_SECTION.test(s));
	}
	if (readOnly && !writeFlag && !sectionFlag) return undefined;
	if (sectionFlag) return pos.find((s) => DANGEROUS_GIT_CONFIG_SECTION.test(s));
	return (writeFlag || pos.length >= 2) && DANGEROUS_GIT_CONFIG_KEY.test(first) ? first : undefined;
}

function gitConfigMutation({ readOnly, writeFlag, editFlag, sectionFlag, file, scope, pos }: ParsedGitConfig): { file?: string; scope?: GitConfigScope } | undefined {
	if (writeFlag || editFlag || sectionFlag) return { file, scope };
	if (readOnly || pos.length === 0) return undefined;
	const first = pos[0]!;
	if (first === "list" || first === "get") return undefined;
	if (["set", "unset", "remove-section", "rename-section", "edit"].includes(first) || pos.length >= 2) return { file, scope };
	return undefined;
}

function mutatingGit(sub: string, rest: string[]): boolean {
	if (sub === "branch") return rest.some((a) => ["--delete", "--move", "--force", "--copy"].includes(a) || (/^-[A-Za-z]+$/.test(a) && /[dDmMfcC]/.test(a)));
	if (sub === "worktree") return rest[0] === "remove" || rest[0] === "move";
	if (sub === "symbolic-ref") return rest.includes("-d") || rest.includes("--delete") || positionals(rest, words("-m")).length >= 2;
	if (sub === "remote") return words("add rename remove rm set-head set-branches set-url prune").has(rest[0] ?? "");
	if (!MUTATING_GIT.has(sub)) return false;
	if (sub === "stash") return rest[0] !== "list" && rest[0] !== "show";
	if (sub === "tag") {
		const filters = words("-l --list --contains --no-contains --merged --no-merged --points-at");
		const listing = rest.some((a) => filters.has(a.split("=")[0]!)) || positionals(rest).length === 0;
		return !listing || rest.some((a) => words("-d --delete -a -s -f -m -F").has(a));
	}
	if (sub === "apply") return !rest.some((a) => words("--check --stat --numstat --summary").has(a));
	if (sub === "clean" || sub === "add") return !rest.some((a) => a === "-n" || a === "--dry-run" || (/^-[A-Za-z]+$/.test(a) && a.includes("n")));
	return true;
}

function ghReason(args: string[], dir: string, inCheckout: (path: string) => boolean, found: string[]): void {
	const [group, sub] = positionals(args, words("-R --repo --hostname -X --method -f -F --field --raw-field -H --header --input -q --jq -t --template -b --body --title -B --base -l --label -a --assignee"));
	if (group === undefined) return;
	if (group === "api") return void (ghApiMutates(args) && found.push(reasons.remote("gh api with a mutating request")));
	if (group === "pr" && sub === "checkout" && inCheckout(dir)) return void found.push(reasons.checkout(`gh pr checkout in ${dir}`));
	const rule = GH_MUTATING[group];
	if (rule === undefined || sub === undefined) return;
	if (rule instanceof Set ? rule.has(sub) : !rule.except.has(sub)) found.push(reasons.remote(`gh ${group} ${sub}`));
}

function ghApiMutates(args: string[]): boolean {
	const method = optionValue(args, ["-X", "--method"]);
	if (method !== undefined) return !["GET", "HEAD"].includes(method.toUpperCase());
	const fields: string[] = [];
	let input = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (["-f", "-F", "--field", "--raw-field"].includes(arg)) fields.push(args[++i] ?? "");
		else if (/^--(?:raw-)?field=/.test(arg)) fields.push(arg.slice(arg.indexOf("=") + 1));
		else if (/^-[fF]./.test(arg)) fields.push(arg.slice(2));
		else if (arg === "--input" || arg.startsWith("--input=")) input = true;
	}
	if (!input && fields.length === 0) return false;
	const endpoint = positionals(args, words("-X --method -f -F --field --raw-field -H --header --input -q --jq -t --template --hostname --cache"))[1];
	return input || endpoint !== "graphql" || fields.some((field) => /\bmutation\b/.test(field));
}

const isSedBackupSuffix = (next: string | undefined, hasMoreArgs: boolean): boolean =>
	next !== undefined && (next === "" || (hasMoreArgs && next.startsWith(".") && next !== "." && next !== ".." && !next.includes("/") && !next.includes("\\")));

function inPlaceEdit(verb: "sed" | "perl", args: string[]): string[] | undefined {
	let inPlace = false;
	let inlineScript = false;
	const files: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") { files.push(...args.slice(i + 1)); break; }
		if (verb === "sed" && (arg === "--in-place" || arg.startsWith("--in-place="))) inPlace = true;
		else if (verb === "sed" && (arg === "--expression" || arg === "--file")) { inlineScript = true; i++; }
		else if (verb === "sed" && (arg.startsWith("--expression=") || arg.startsWith("--file="))) inlineScript = true;
		else if (verb === "sed" && arg === "--line-length") i++;
		else if (arg.startsWith("--") || arg === "-") continue;
		else if (arg.startsWith("-")) {
			for (let k = 1; k < arg.length; k++) {
				const ch = arg[k]!;
				if (ch === "i") {
					inPlace = true;
					if (verb === "sed" && k === arg.length - 1 && isSedBackupSuffix(args[i + 1], i + 2 < args.length)) i++;
					break;
				}
				if (ch === "e" || (ch === "E" && verb === "perl") || (verb === "sed" && ch === "f")) {
					inlineScript = true;
					if (k === arg.length - 1) i++;
					break;
				}
				if ((verb === "sed" && ch === "l") || (verb === "perl" && "MmIdDxC".includes(ch))) {
					if (k === arg.length - 1 && verb === "sed") i++;
					break;
				}
			}
		} else files.push(arg);
	}
	return inPlace ? (inlineScript ? files : files.slice(1)) : undefined;
}

const SIMPLE_FILE_TARGET_FLAGS: Record<string, Set<string>> = {
	rm: new Set(), rmdir: new Set(), unlink: new Set(), tee: new Set(),
	mkdir: words("-m --mode"),
	touch: words("-d -t -r --date --reference"),
	truncate: words("-s --size -r --reference"),
};

function fileTargets(verb: string, args: string[]): string[] | undefined {
	if (Object.hasOwn(SIMPLE_FILE_TARGET_FLAGS, verb)) return positionals(args, SIMPLE_FILE_TARGET_FLAGS[verb]);
	if (verb === "mv") {
		const directory = optionValue(args, ["-t", "--target-directory"]);
		const paths = positionals(args, words("-t --target-directory -S --suffix"));
		return directory ? [...paths, directory] : paths;
	}
	if (verb === "chmod") {
		let hasRef = false;
		let sawMode = false;
		let options = true;
		const targets: string[] = [];
		for (let i = 0; i < args.length; i++) {
			const arg = args[i]!;
			if (options && arg === "--") { options = false; continue; }
			if (options && (arg === "--reference" || arg.startsWith("--reference="))) {
				hasRef = true; if (arg === "--reference") i++; continue;
			}
			if (options && arg.startsWith("--")) continue;
			if (options && arg.startsWith("-") && arg.length > 1) {
				if (!hasRef && !sawMode && /^-[rwxXstugo]+(?:,[augo]*[+-=][rwxXstugo]*)*$/.test(arg)) { sawMode = true; options = false; }
				continue;
			}
			if (!hasRef && !sawMode) { sawMode = true; continue; }
			targets.push(arg);
		}
		return targets;
	}
	if (verb === "cp" || verb === "ln" || verb === "install") {
		const directory = optionValue(args, ["-t", "--target-directory"]);
		if (directory) return [directory];
		const paths = positionals(args, words("-m --mode -o --owner -g --group -S --suffix"));
		return paths.length >= 2 ? [paths.at(-1)!] : [];
	}
	if (verb === "dd") {
		const output = args.find((a) => a.startsWith("of="));
		return output ? [output.slice(3)] : undefined;
	}
	return undefined;
}

// ---- Direct CLI automation tools (agent_browser, agent_desktop) ----

type CliWriteArgvSpec = {
	globalValueFlags: ReadonlySet<string>;
	writeValueFlags: ReadonlySet<string>;
	subcommandValueFlags: Readonly<Record<string, ReadonlySet<string>>>;
	extraCaptureFlags?: Readonly<Record<string, ReadonlySet<string>>>;
};

const HELP_OR_VERSION = words("--help -h --version -V");
const CLI_SPECS: Record<"agent_browser" | "agent_desktop", CliWriteArgvSpec> = {
	agent_browser: {
		globalValueFlags: words("--session -s --cdp --provider -p --engine --config --namespace --profile --allowed-domains --idle-timeout --user-agent --proxy --headers --session-name --executable-path --extensions --args --proxy-bypass --state --download-path --output -o --out"),
		writeValueFlags: words("--profile --download-path --output -o --out"),
		subcommandValueFlags: {
			screenshot: words("--selector -S --format --quality -q --clip"),
			pdf: words("--format --margin --scale --header-template --footer-template --width --height --page-ranges"),
		},
	},
	agent_desktop: {
		globalValueFlags: words("--session -s --agent-id --trace --wait-for -w --wait-for-gone --wait-timeout --screenshot --output -o --out"),
		writeValueFlags: words("--screenshot --trace --output -o --out"),
		subcommandValueFlags: {
			screenshot: words("--app --window-id --screen --format --quality -q --region"),
			trace: words("--out --output -o --limit"),
		},
		extraCaptureFlags: { trace: words("--out --output -o") },
	},
};

function normalizeAgentDesktopCwd(rawCwd: unknown): string | undefined {
	if (typeof rawCwd !== "string") return undefined;
	const trimmed = rawCwd.trim();
	if (!trimmed || trimmed.toLowerCase() === "none") return undefined;
	const stripped = trimmed.replace(/^@/, "").trim();
	return !stripped || stripped.toLowerCase() === "none" ? undefined : stripped;
}

function matchFlagValue(tokens: readonly string[], i: number, flags: ReadonlySet<string>): [boolean, string | undefined, number] {
	const token = tokens[i]!;
	const eq = token.indexOf("=");
	if (eq > 0 && flags.has(token.slice(0, eq))) return [true, token.slice(eq + 1), i];
	if (flags.has(token)) return [true, tokens[i + 1], i + 1];
	return [false, undefined, i];
}

function scanCliWriteArgv(tokens: readonly string[], spec: CliWriteArgvSpec) {
	const rawTargets: string[] = [];
	const pos: string[] = [];
	let subcommand: string | undefined;
	let subcommandIndex = -1;
	let afterDoubleDash = false;
	let hasHelpOrVersion = false;
	let captured: string | undefined;

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token === "--") {
			afterDoubleDash = true;
			if (i + 1 < tokens.length) { subcommand = tokens[i + 1]; subcommandIndex = i + 1; }
			break;
		}
		if (HELP_OR_VERSION.has(token)) { hasHelpOrVersion = true; continue; }
		const [isWrite, val, nextI] = matchFlagValue(tokens, i, spec.writeValueFlags);
		if (isWrite) { if (val) rawTargets.push(val); i = nextI; continue; }
		if (spec.globalValueFlags.has(token)) { i++; continue; }
		if (token.startsWith("-")) continue;
		subcommand = token; subcommandIndex = i; break;
	}

	if (subcommand && !hasHelpOrVersion) {
		const rest = tokens.slice(subcommandIndex + 1);
		const valueFlags = Object.hasOwn(spec.subcommandValueFlags, subcommand) ? spec.subcommandValueFlags[subcommand] : undefined;
		const extraFlags = spec.extraCaptureFlags && Object.hasOwn(spec.extraCaptureFlags, subcommand) ? spec.extraCaptureFlags[subcommand] : undefined;
		if (afterDoubleDash) {
			pos.push(...rest);
		} else {
			for (let i = 0; i < rest.length; i++) {
				const token = rest[i]!;
				if (token === "--") { pos.push(...rest.slice(i + 1)); break; }
				if (HELP_OR_VERSION.has(token)) { hasHelpOrVersion = true; continue; }
				if (extraFlags) {
					const [isExtra, val, nextI] = matchFlagValue(rest, i, extraFlags);
					if (isExtra) { if (val) captured = val; i = nextI; continue; }
				}
				const [isWrite, val, nextI] = matchFlagValue(rest, i, spec.writeValueFlags);
				if (isWrite) { if (val) rawTargets.push(val); i = nextI; continue; }
				if (spec.globalValueFlags.has(token) || valueFlags?.has(token)) { i++; continue; }
				if (token.startsWith("-")) continue;
				pos.push(token);
			}
		}
	}
	return { subcommand, pos, rawTargets, captured, hasHelpOrVersion };
}

function extractCliWriteTargets(tool: "agent_browser" | "agent_desktop", argv: readonly string[], cwd: string): string[] {
	const baseCwd = canonical(cwd);
	const { subcommand, pos, rawTargets, captured, hasHelpOrVersion } = scanCliWriteArgv(argv, CLI_SPECS[tool]);
	if (subcommand && !hasHelpOrVersion) {
		if (tool === "agent_desktop") {
			if (subcommand === "screenshot" && pos[0]) rawTargets.push(pos[0]);
			else if (subcommand === "trace" && pos[0] === "export") rawTargets.push(captured ?? ".");
		} else if ((subcommand === "screenshot" || subcommand === "pdf") && pos[0]) {
			rawTargets.push(pos[0]);
		} else if (
			((subcommand === "trace" && (pos[0] === "start" || pos[0] === "stop"))
				|| (subcommand === "state" && pos[0] === "save")
				|| (subcommand === "record" && (pos[0] === "start" || pos[0] === "restart")))
			&& pos[1]
		) {
			rawTargets.push(pos[1]);
		} else if (subcommand === "download" && pos.length > 0) {
			rawTargets.push(pos[pos.length >= 2 ? 1 : 0]!);
		}
	}
	return [...new Set(rawTargets.map((target) => canonical(resolve(baseCwd, target))))];
}
