/**
 * Checkouts on the node (NODE.md §4 "Checkouts"): every path the daemon considers (configured, a repository under a
 * root, a live terminal's cwd) folded into the checkout of its git common dir's real path, or a configured folder; the
 * list every browser shares, kept fresh by watching git's files; the edits `config.json` keeps (`checkouts`,
 * `hiddenCheckouts`, `checkoutNames`, `checkoutSettings`); and git worktrees made and removed in a checkout.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { watch as watchPath, type FSWatcher } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep, win32 } from "node:path";
import { NodeError } from "./errors.ts";
import type { DirectoryRemovalLease } from "./directory-lease.ts";
import { isCloneUrl, LIMITS, producerJsonBudgetForFrame, utf8Length, type BranchRemoval, type Checkout, type CheckoutSettings, type Worktree } from "@pika/protocol/protocol";
import {
    decideRepository,
    deriveProjectIdentity,
    listRemotes,
    parseProjectConfig,
    PROJECT_CONFIG,
    projectFromCommonDir,
    type ProjectIdentity,
} from "./repository.ts";
import { assertAllowedNodePath, resolveRealPathForPolicy, roots, type Config, type PathPolicyOptions } from "./store.ts";

export interface CheckoutList { checkouts: Checkout[]; truncated: boolean }

/** Watched changes are folded into one scan this long after the last. */
const WATCH_DEBOUNCE_MS = 300;
/** Roots (and everything else) are scanned again this often. */
const RESCAN_MS = 60_000;
/** Room for the reply or event around the checkouts in one record. */
const RECORD_SLACK = 512;
/** git processes one scan runs at once. */
const GIT_CONCURRENCY = 8;

// ---------------------------------------------------------------------------------------------------------------
// git

interface GitResult { code: number | null; stdout: string; stderr: string }
export interface GitBytesResult { code: number | null; errorCode?: string; timedOut?: boolean; message?: string; stdout: Buffer; stderr: Buffer }

/** Host-Git hardening flags applied to every git invocation (RFC-013 §6.2): no hooks, no fsmonitor, no LFS smudge. */
export const HARDENED_GIT_CONFIG_ARGS: readonly string[] = [
    "-c", "core.fsmonitor=false",
    "-c", "core.hooksPath=/dev/null",
    "-c", "filter.lfs.smudge=",
    "-c", "filter.lfs.clean=",
    "-c", "filter.lfs.process=",
    "-c", "filter.lfs.required=false",
];

/**
 * The environment for git: no prompts, nothing that points it at another repository than the cwd's, and C-locale
 * diagnostics (inherited LC_ALL is dropped) so stderr classification is locale-independent while UTF-8 path/content
 * bytes stay intact (callers pair this with `-c core.quotepath=false`).
 */
export function gitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(process.env)) {
        if (name.startsWith("GIT_") || name === "LANG" || name === "LANGUAGE" || name.startsWith("LC_")) continue;
        env[name] = value;
    }
    env.LANG = "C";
    env.LC_MESSAGES = "C";
    env.LANGUAGE = "C";
    env.GIT_TERMINAL_PROMPT = "0";
    env.GIT_LFS_SKIP_SMUDGE = "1";
    return env;
}

/** Hardened environment for `checkout.clone` (RFC-004 §3.3.3): allow only https/ssh, disable interactive prompts and ssh batch prompts. */
export function cloneGitEnv(): NodeJS.ProcessEnv {
    return {
        ...gitEnv(),
        GIT_ALLOW_PROTOCOL: "https:ssh",
        GIT_TERMINAL_PROMPT: "0",
        GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    };
}

/** Prepends host-Git hardening flags unless the caller already supplied them. */
export function hardenedGitArgs(args: readonly string[]): string[] {
    const hasHardening = args.includes("core.hooksPath=/dev/null") && args.includes("core.fsmonitor=false");
    return hasHardening ? [...args] : [...HARDENED_GIT_CONFIG_ARGS, ...args];
}

/** Runs git with `gitEnv()`, returning raw stdout/stderr without rejecting. `code` is null when git could not run, timed out, or exceeded `maxBuffer`; `timedOut` distinguishes a timeout kill from an ordinary failure. */
export function execGit(args: string[], options: { timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {}): Promise<GitBytesResult> {
    return new Promise(resolvePromise => {
        execFile("git", hardenedGitArgs(args), { env: options.env ?? gitEnv(), timeout: options.timeout ?? 10_000, maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024, encoding: "buffer" }, (error, stdout, stderr) => {
            const code = error ? typeof error.code === "number" ? error.code : null : 0;
            const errorCode = error && typeof error.code === "string" ? error.code : undefined;
            const timedOut = Boolean(error && (error as { killed?: boolean }).killed === true && errorCode === undefined);
            resolvePromise({ code, ...(errorCode ? { errorCode } : {}), ...(timedOut ? { timedOut } : {}), ...(error ? { message: error.message } : {}), stdout, stderr });
        });
    });
}

type GitRunner = (cwd: string, args: string[], timeout?: number) => Promise<GitResult>;

/** Runs git in `cwd`; never rejects. `code` is null when git could not run or timed out. */
async function git(cwd: string, args: string[], timeout = 10_000): Promise<GitResult> {
    const result = await execGit(["-C", cwd, ...args], { timeout });
    return { code: result.code, stdout: result.stdout.toString("utf8"), stderr: result.stderr.toString("utf8") };
}

/** What git said when it failed, for an error message. */
const gitMessage = (result: GitResult): string => result.stderr.trim() || (result.code === null ? "git did not run or timed out" : `git exited with ${result.code}`);

/** Reads configured smudge/clean/process filters so a checkout cannot execute host code (RFC-013 §6.2). */
export async function configuredFilterArgs(cwd: string): Promise<string[]> {
    const config = await execGit(["-C", cwd, "config", "-z", "--name-only", "--get-regexp", "^filter\\..+\\.(smudge|clean|process|required)$"]);
    if (config.code !== 0 && config.code !== 1) return [];
    const keys = config.stdout.toString("utf8").split("\0").filter(Boolean);
    const args: string[] = [];
    for (const key of new Set(keys)) {
        args.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
    }
    return args;
}

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers

/** A checkout's id: the first 32 hex characters of the SHA-256 of its common dir's (or folder's) real path. */
export const checkoutId = (realPath: string): string => createHash("sha256").update(realPath, "utf8").digest("hex").slice(0, 32);

const UNBORN = /^0+$/;

/**
 * `git worktree list --porcelain -z`, in git's order: records of NUL-ended `key value` fields, each record ended by an
 * empty field. The main worktree comes first; a bare repository's own entry (`bare`) is no worktree and is left out.
 */
export function parseWorktrees(output: string): Worktree[] {
    const worktrees: Worktree[] = [];
    let record: string[] = [];
    let first = true;
    const flush = () => {
        if (record.length === 0) return;
        const fields = record;
        record = [];
        const main = first;
        first = false;
        const path = fields.find(field => field.startsWith("worktree "))?.slice("worktree ".length);
        if (!path || fields.includes("bare")) return;
        const head = fields.find(field => field.startsWith("HEAD "))?.slice("HEAD ".length);
        const branch = fields.find(field => field.startsWith("branch "))?.slice("branch ".length);
        const flag = (name: string) => fields.some(field => field === name || field.startsWith(`${name} `));
        worktrees.push({
            path,
            ...(branch ? { branch: branch.replace(/^refs\/heads\//, "") } : {}),
            ...(head && !UNBORN.test(head) ? { head } : {}),
            isMain: main, prunable: flag("prunable"), locked: flag("locked"), detached: flag("detached"),
        });
    };
    for (const field of output.split("\0")) {
        if (field === "") flush();
        else record.push(field);
    }
    flush();
    return worktrees;
}

/**
 * Orca's slug for a worktree's folder (`sanitizeWorktreeName`, orca `src/main/ipc/worktree-logic.ts`, MIT), as NODE.md
 * states it: each run of characters other than letters, digits, `.`, `_`, `-` becomes one `-`, and leading and trailing
 * `.` and `-` are dropped. An empty slug is `invalid`.
 */
export function worktreeSlug(name: string): string {
    const slug = name.replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[.-]+|[.-]+$/g, "");
    if (!slug) throw new NodeError("invalid", `${JSON.stringify(name)} gives no folder name`);
    return slug;
}

/**
 * Canonical path for an interactive user worktree: strictly inside `<git-common-dir>/pika/worktrees/user/<slug>`.
 * Never creates worktrees in a repository's parent directory.
 */
export const worktreeTarget = (commonDir: string, name: string): string => join(commonDir, "pika", "worktrees", "user", worktreeSlug(name));

const UNIQUE_CLAIM_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** Managed Cloud worktree root: `<git-common-dir>/pika/worktrees/cloud/<uniqueClaimId>`. */
export function cloudWorktreeTarget(commonDir: string, uniqueClaimId: string): string {
    if (!UNIQUE_CLAIM_RE.test(uniqueClaimId) || uniqueClaimId === "." || uniqueClaimId === "..") {
        throw new NodeError("invalid", "uniqueClaimId must match [A-Za-z0-9._-]{1,128}");
    }
    return join(commonDir, "pika", "worktrees", "cloud", uniqueClaimId);
}

/** Whether `path` is `dir` or lies inside it. */
export const inside = (path: string, dir: string): boolean => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

const INTERNAL_HERDER_WORKTREE_RE = /(?:^|\/)\.git\/herder\/worktrees(?:\/|$)/;

/**
 * Whether a git worktree is a Review copy or an ephemeral internal orchestration slot (Herder pooled `ro-*`/`rw-*` or
 * isolated subagent worker worktree under `<git-common-dir>/herder/worktrees/` or branch `pika/worker/*`).
 * Never matches the main worktree or user-created worktrees (including `<commonDir>/pika/worktrees/user/*`).
 */
export function isInternalOrchestrationWorktree(
    worktree: Pick<Worktree, "path" | "branch" | "isMain">,
    commonDir?: string,
): boolean {
    if (worktree.isMain) return false;
    if (worktree.branch?.startsWith("pika/worker/")) return true;
    if (commonDir && inside(worktree.path, join(commonDir, "herder", "worktrees"))) return true;
    const normalizedPath = worktree.path.replace(/\\/g, "/");
    if (/\/pika\/(?:worktrees\/)?review\/[a-f0-9-]{36}\/tree$/.test(normalizedPath)
        && (commonDir
            ? inside(worktree.path, join(commonDir, "pika", "worktrees", "review"))
                || inside(worktree.path, join(commonDir, "pika", "review"))
            : normalizedPath.includes("/.git/pika/worktrees/review/") || normalizedPath.includes("/.git/pika/review/"))) {
        return true;
    }
    return INTERNAL_HERDER_WORKTREE_RE.test(normalizedPath);
}

export interface Placement { checkoutId: string; worktreePath: string }

/**
 * The checkout and worktree holding `cwd`: of every listed checkout's worktrees (a folder's own path), the innermost
 * that holds it. Undefined when none does.
 */
export function place(cwd: string, checkouts: readonly Checkout[]): Placement | undefined {
    let best: Placement | undefined;
    for (const checkout of checkouts) {
        const paths = checkout.kind === "folder" ? [checkout.path] : checkout.worktrees.map(worktree => worktree.path);
        for (const path of paths) {
            if (inside(cwd, path) && (!best || path.length > best.worktreePath.length)) best = { checkoutId: checkout.id, worktreePath: path };
        }
    }
    return best;
}

/** Sorted by name case-insensitively, then path; at most `maxCheckouts`, and no more than fits the producer JSON budget (`<= 700 KiB`). */
export function listOf(found: Checkout[], maxWireBytes: number = producerJsonBudgetForFrame()): CheckoutList {
    const key = (checkout: Checkout) => checkout.name.toLowerCase();
    const sorted = [...found].sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const limit = Math.min(sorted.length, LIMITS.maxCheckouts);
    const envelopeBytes = utf8Length(JSON.stringify({ type: "reply", id: "x".repeat(64), result: { checkouts: [], truncated: true } })) + RECORD_SLACK;
    const checkouts: Checkout[] = [];
    let totalBytes = envelopeBytes;
    for (let i = 0; i < limit; i++) {
        const item = sorted[i]!;
        const itemBytes = utf8Length(JSON.stringify(item)) + (checkouts.length > 0 ? 1 : 0);
        if (totalBytes + itemBytes > maxWireBytes) break;
        totalBytes += itemBytes;
        checkouts.push(item);
    }
    return { checkouts, truncated: checkouts.length < sorted.length };
}

/** The folder name of a repository whose name is no valid project name, so `project` is never empty. */
const rawName = (commonDir: string): string => {
    const base = win32.basename(commonDir);
    return (base === ".git" ? win32.basename(win32.dirname(commonDir)) : base.replace(/\.git$/, "")) || commonDir;
};

// ---------------------------------------------------------------------------------------------------------------
// Locating paths

type Located =
    | { kind: "git"; commonDir: string; at: string }
    | { kind: "folder"; path: string }
    | { kind: "transient_error"; path: string };

/** A directory's real path: `not_found` when it does not exist, `not_a_directory` for anything else. */
async function realDirectory(path: string): Promise<string> {
    let real: string;
    try { real = await realpath(path); }
    catch { throw new NodeError("not_found", `no directory ${path}`); }
    if (!(await stat(real)).isDirectory()) throw new NodeError("not_a_directory", `${path} is not a directory`);
    return real;
}

/**
 * What `path` belongs to: the git common dir's real path (`at` is where to ask git about it), else the folder itself.
 * Returns `transient_error` when git timed out or failed to spawn, and `undefined` when the directory is gone.
 * `--git-common-dir` is printed relative to the cwd by git before 2.31 (and sometimes after), so it is resolved against it.
 */
async function locate(path: string, runGit: GitRunner = git): Promise<Located | undefined> {
    let real: string;
    try {
        real = await realpath(path);
        if (!(await stat(real)).isDirectory()) return undefined;
    } catch { return undefined; }
    const result = await runGit(real, ["rev-parse", "--git-common-dir"], 5_000);
    if (result.code === null) return { kind: "transient_error", path: real };
    if (result.code !== 0) return { kind: "folder", path: real };
    const printed = result.stdout.replace(/\r?\n$/, "");
    try { return { kind: "git", commonDir: await realpath(resolve(real, printed)), at: real }; }
    catch { return undefined; }
}

/** Every directory one level below a root that holds `.git` (a symlinked one too). */
async function discover(dirs: string[]): Promise<string[]> {
    const found: string[] = [];
    for (const root of dirs) {
        let entries;
        try { entries = await readdir(root, { withFileTypes: true }); }
        catch { continue; }
        const children = entries.filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => join(root, entry.name));
        const holds = await mapLimit(children, 32, async child => {
            try { await access(join(child, ".git")); return true; }
            catch { return false; }
        });
        children.forEach((child, index) => { if (holds[index]) found.push(child); });
    }
    return found;
}

async function mapLimit<T, R>(items: T[], limit: number, each: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await each(items[index]!);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

/** Watch filter for a directory: include-set, or null (watch all except optional ignored names). */
type WatchFilter = { include: Set<string> | null; ignore?: Set<string> };

/** A scanned checkout and what to watch for it. */
interface Found {
    checkout: Checkout;
    watch: Map<string, WatchFilter>;
    rawRoots: string[];
    transientFailure?: boolean;
}

const INTERNAL_WORKTREE_ADMIN_NAME_RE = /^(?:(?:ro|rw)-[0-9a-f]{8,}|w-\d+-[0-9a-f]{6,})(?:-\d+)?$/;

async function isInternalWorktreeAdminDir(
    adminEntryDir: string,
    entryName: string,
    commonDir: string,
    internalPaths: ReadonlySet<string>,
): Promise<boolean> {
    try {
        const rawGitdir = (await readFile(join(adminEntryDir, "gitdir"), "utf8")).trim();
        if (rawGitdir) {
            const wtDir = dirname(rawGitdir);
            const resolved = await realpath(wtDir).catch(() => wtDir);
            if (
                internalPaths.has(resolved) ||
                internalPaths.has(wtDir) ||
                isInternalOrchestrationWorktree({ path: resolved, isMain: false }, commonDir)
            ) {
                return true;
            }
        }
    } catch {
        /* ignore unreadable gitdir */
    }
    try {
        const head = (await readFile(join(adminEntryDir, "HEAD"), "utf8")).trim();
        if (head.startsWith("ref: refs/heads/pika/worker/")) return true;
    } catch {
        /* ignore unreadable HEAD */
    }
    return INTERNAL_WORKTREE_ADMIN_NAME_RE.test(entryName);
}

async function readProjectJson(checkout: string) {
    try { return parseProjectConfig(await readFile(join(checkout, PROJECT_CONFIG), "utf8")); }
    catch { return undefined; }
}

/** A git checkout from its common dir: worktrees, remotes, and `project.json`, by `resolveRepository`'s rules. */
async function gitCheckout(
    commonDir: string,
    at: string,
    source: Checkout["source"],
    config: Config,
    log: (line: string) => void,
    runGit: GitRunner = git,
): Promise<Found> {
    const id = checkoutId(commonDir);
    const [listed, remotes] = await Promise.all([
        runGit(at, ["worktree", "list", "--porcelain", "-z"]),
        runGit(at, ["config", "-z", "--get-regexp", "^(remote\\..*\\.url|url\\..*\\.insteadof)$"]),
    ]);
    const transientFailure = listed.code !== 0;
    if (transientFailure) log(`checkout ${commonDir}: git worktree list failed: ${gitMessage(listed)}`);
    let all = listed.code === 0 ? parseWorktrees(listed.stdout) : [];
    all = await Promise.all(all.map(async worktree => {
        try { return { ...worktree, path: await realpath(worktree.path) }; }
        catch { return worktree; }
    }));
    // Capture ALL canonical worktree roots BEFORE internal-worktree filtering and LIMITS.maxWorktrees truncation.
    const rawRootSet = new Set<string>();
    for (const worktree of all) rawRootSet.add(worktree.path);
    const internalPaths = new Set<string>();
    const visible: Worktree[] = [];
    for (const worktree of all) {
        if (isInternalOrchestrationWorktree(worktree, commonDir)) internalPaths.add(worktree.path);
        else visible.push(worktree);
    }
    const worktrees = visible.slice(0, LIMITS.maxWorktrees);
    const main = visible.find(worktree => worktree.isMain) ?? all.find(worktree => worktree.isMain);
    // The rules of resolveRepository (extensions/pika/repository.ts): `project.json` lives in the main checkout, the
    // common dir's parent for a `.git` dir.
    const checkoutDir = win32.basename(commonDir) === ".git" ? dirname(commonDir) : undefined;
    if (transientFailure) {
        rawRootSet.add(at);
        if (checkoutDir) rawRootSet.add(checkoutDir);
    }
    const projectConfig = checkoutDir ? await readProjectJson(checkoutDir) : undefined;
    const { info } = decideRepository({
        folder: projectFromCommonDir(commonDir),
        ...(checkoutDir ? { checkout: checkoutDir } : {}),
        remotes: remotes.code === 0 ? listRemotes(remotes.stdout) : [],
    }, projectConfig);
    const project = info.project ?? rawName(commonDir);
    const name = config.checkoutNames?.[id];
    const watch = new Map<string, WatchFilter>([[commonDir, { include: new Set(["HEAD", "config", "worktrees"]) }]]);
    try {
        const admin = join(commonDir, "worktrees");
        const entries = await readdir(admin, { withFileTypes: true });
        const ignoredAdminNames = new Set<string>();
        await Promise.all(
            entries.map(async (entry) => {
                if (!entry.isDirectory()) return;
                const entryDir = join(admin, entry.name);
                if (await isInternalWorktreeAdminDir(entryDir, entry.name, commonDir, internalPaths)) {
                    ignoredAdminNames.add(entry.name);
                    return;
                }
                watch.set(entryDir, { include: new Set(["HEAD", "locked", "gitdir"]) });
            }),
        );
        watch.set(admin, { include: null, ignore: ignoredAdminNames });
    } catch { /* no linked worktrees yet; the common dir's watch sees `worktrees` appear */ }
    if (checkoutDir) {
        // `.pi/pika/project.json`, watched from the deepest directory that exists so its creation is seen too.
        watch.set(checkoutDir, { include: new Set([".pi"]) });
        watch.set(join(checkoutDir, ".pi"), { include: new Set(["pika"]) });
        watch.set(join(checkoutDir, ".pi", "pika"), { include: new Set(["project.json"]) });
    }
    const checkout: Checkout = {
        id, kind: "git", path: main?.path ?? checkoutDir ?? commonDir, commonDir,
        ...(info.repository ? { repository: info.repository } : {}),
        project, name: name ?? project, ...(name ? { named: true as const } : {}),
        source, settings: config.checkoutSettings?.[id] ?? {}, worktrees,
        ...(visible.length > worktrees.length ? { truncated: true as const } : {}),
    };
    return { checkout, watch, rawRoots: [...rawRootSet], ...(transientFailure ? { transientFailure: true } : {}) };
}

function folderCheckout(path: string, source: Checkout["source"], config: Config): Found {
    const id = checkoutId(path);
    const project = basename(path) || path;
    const name = config.checkoutNames?.[id];
    return {
        checkout: { id, kind: "folder", path, project, name: name ?? project, ...(name ? { named: true as const } : {}), source, settings: {}, worktrees: [] },
        watch: new Map(),
        rawRoots: [path],
    };
}

/**
 * Resolves a coding Agent directory's canonical `ProjectIdentity` (`projectKey`, `projectName`, `projectRoot`)
 * per RFC-008 §4.1:
 * - Git repository with remote -> `repo:<normalized-url>` with `projectRoot` = main checkout realpath.
 * - Git repository without remote -> `local:<nodeId>:<sha256_16(mainCheckoutRealpath)>`.
 * - Non-git / empty directory -> `local:<nodeId>:<sha256_16(canonicalCwd)>`.
 */
export async function resolveDirectoryProjectIdentity(cwd: string, nodeId: string): Promise<ProjectIdentity> {
    let realCwd = cwd;
    try {
        realCwd = await realpath(cwd);
    } catch {
        /* keep given path if realpath fails */
    }
    const located = await locate(realCwd);
    if (!located || located.kind === "folder" || located.kind === "transient_error") {
        const root = located?.path ?? realCwd;
        return deriveProjectIdentity({
            nodeId,
            canonicalRootPath: root,
            projectName: basename(root) || root,
        });
    }
    const { commonDir, at } = located;
    const checkoutDir = win32.basename(commonDir) === ".git" ? dirname(commonDir) : undefined;
    const [remotes, projectConfig] = await Promise.all([
        git(at, ["config", "-z", "--get-regexp", "^(remote\\..*\\.url|url\\..*\\.insteadof)$"], 5_000),
        checkoutDir ? readProjectJson(checkoutDir) : Promise.resolve(undefined),
    ]);
    const { info } = decideRepository({
        folder: projectFromCommonDir(commonDir),
        ...(checkoutDir ? { checkout: checkoutDir } : {}),
        remotes: remotes.code === 0 ? listRemotes(remotes.stdout) : [],
    }, projectConfig);
    const canonicalRootPath = checkoutDir ?? commonDir;
    return deriveProjectIdentity({
        nodeId,
        canonicalRootPath,
        ...(info.repository ? { repository: info.repository } : {}),
        projectName: info.project ?? rawName(commonDir),
    });
}

export interface CheckoutsOptions {
    config: () => Config;
    save: (config: Config) => void;
    /** Live terminals' cwds (live as last seen, else start), real paths. */
    terminalCwds: () => string[];
    /** After every scan, with the list (placement may have changed without the list changing). */
    scanned: (list: CheckoutList, changed: boolean) => void;
    log: (line: string) => void;
    debounceMs?: number;
    rescanMs?: number;
    /** Protected node home for RFC-004 §3.2 path deny policy. */
    nodeHome?: string;
    uploadsDir?: string;
    userHome?: string;
    /** Optional dynamic producer inner JSON byte budget (defaults to `producerJsonBudgetForFrame()`, `<= 700 KiB`). */
    maxJsonBytes?: () => number;
    /** Optional test hook overriding `git clone` execution. */
    execClone?: (args: string[], env: NodeJS.ProcessEnv) => Promise<GitBytesResult>;
    /** Optional test hook overriding read-only scan git commands (`rev-parse`, `worktree list`, `config`). */
    execGit?: (args: string[], options?: { timeout?: number }) => Promise<GitBytesResult>;
    /** Optional daemon-owned in-process directory removal lease coordinator. */
    directoryLease?: DirectoryRemovalLease;
}

export interface WorktreeCreated { checkout: Checkout; worktree: Worktree; main: string; commonDir: string; slug: string }

export class Checkouts {
    #options: CheckoutsOptions;
    /** Every checkout the last scan found, hidden ones included, by id. */
    #all = new Map<string, Checkout>();
    #rawWorkspaceRoots = new Set<string>();
    #hasScannedOnce = false;
    #list: CheckoutList = { checkouts: [], truncated: false };
    /** The last list `scanned` reported as changed, encoded. */
    #sent: string | undefined;
    #current: Promise<CheckoutList> | undefined;
    #next: Promise<CheckoutList> | undefined;
    /** Edits one after another, so two requests cannot drop each other's change. */
    #edits: Promise<unknown> = Promise.resolve();
    /** Per-`<git-common-dir>` locks serializing worktree create/remove/prune and cloud allocations (RFC-013 §6.4 M10). */
    #repoLocks = new Map<string, Promise<unknown>>();
    #watchers = new Map<string, { watcher: FSWatcher; filter: WatchFilter }>();
    #debounce: NodeJS.Timeout | undefined;
    #rescan: NodeJS.Timeout;
    #disposed = false;

    constructor(options: CheckoutsOptions) {
        this.#options = options;
        this.#rescan = setInterval(() => this.#background(), options.rescanMs ?? RESCAN_MS);
        this.#rescan.unref();
    }

    /** The list as of the last scan. */
    get list(): CheckoutList { return this.#list; }

    /** All scanned checkouts (including hidden checkouts). */
    allCheckouts(): Checkout[] { return [...this.#all.values()]; }

    /** Acquires the global edit queue followed by the per-repo lock (`Checkouts.#edit -> withRepoLock(realCommonDir)`). */
    withEditAndRepoLock<T>(commonDir: string, fn: () => Promise<T>): Promise<T> {
        return this.#edit(async () => {
            const realCommonDir = await realpath(commonDir).catch(() => commonDir);
            return this.withRepoLock(realCommonDir, fn);
        });
    }

    /**
     * Canonical pre-truncation workspace root inventory covering all Git worktrees (including hidden
     * checkouts, internal orchestration worktrees, and linked worktrees beyond `LIMITS.maxWorktrees`)
     * plus all configured non-Git folders. Awaits the initial or currently running scan and retains
     * last-known-good roots on transient scan failures.
     */
    async rawWorkspaceRoots(): Promise<ReadonlySet<string>> {
        const inflight = this.#next ?? this.#current;
        if (inflight) {
            await inflight.catch(() => {});
        } else if (!this.#hasScannedOnce && !this.#disposed) {
            await this.scan().catch(() => {});
        }
        return new Set(this.#rawWorkspaceRoots);
    }

    #runGit: GitRunner = async (cwd, args, timeout = 10_000) => {
        const runner = this.#options.execGit ?? execGit;
        const result = await runner(["-C", cwd, ...args], { timeout });
        return { code: result.code, stdout: result.stdout.toString("utf8"), stderr: result.stderr.toString("utf8") };
    };

    /** Scans in the background (a watched change, a terminal moved), WATCH_DEBOUNCE_MS after the last call. */
    poke(): void {
        if (this.#disposed) return;
        if (this.#debounce) clearTimeout(this.#debounce);
        this.#debounce = setTimeout(() => { this.#debounce = undefined; this.#background(); }, this.#options.debounceMs ?? WATCH_DEBOUNCE_MS);
        this.#debounce.unref();
    }

    #background(): void {
        this.scan().catch((error: Error) => this.#options.log(`checkouts scan failed: ${error.message}`));
    }

    /** A scan that starts after this call (one running already is followed by one more, shared by its callers). */
    scan(): Promise<CheckoutList> {
        if (!this.#current) return this.#start();
        this.#next ??= this.#current.catch(() => {}).then(() => {
            this.#next = undefined;
            return this.#start();
        });
        return this.#next;
    }

    #start(): Promise<CheckoutList> {
        const run = this.#scanOnce().finally(() => { if (this.#current === run) this.#current = undefined; });
        this.#current = run;
        return run;
    }

    async #scanOnce(): Promise<CheckoutList> {
        const config = this.#options.config();
        const candidates: { path: string; source: Checkout["source"] }[] = [
            ...(config.checkouts ?? []).map(path => ({ path, source: "configured" as const })),
            ...(await discover(roots(config))).map(path => ({ path, source: "discovered" as const })),
            ...[...new Set(this.#options.terminalCwds())].map(path => ({ path, source: "terminal" as const })),
        ];
        const located = await mapLimit(candidates, GIT_CONCURRENCY, candidate => locate(candidate.path, this.#runGit));
        // Dedupe: every path folds into its common dir's real path (or, configured only, the folder's); the first source wins.
        const groups = new Map<string, { located: Exclude<Located, { kind: "transient_error" }>; source: Checkout["source"] }>();
        candidates.forEach((candidate, index) => {
            const found = located[index];
            if (!found || found.kind === "transient_error" || (found.kind === "folder" && candidate.source !== "configured")) return;
            const key = found.kind === "git" ? found.commonDir : found.path;
            if (!groups.has(key)) groups.set(key, { located: found, source: candidate.source });
        });
        const found = await mapLimit([...groups.values()], GIT_CONCURRENCY, async ({ located, source }) => located.kind === "git"
            ? gitCheckout(located.commonDir, located.at, source, config, this.#options.log, this.#runGit)
            : folderCheckout(located.path, source, config));
        if (this.#disposed) return this.#list;
        const hadTransientFailure =
            located.some(item => item?.kind === "transient_error") ||
            found.some(item => item.transientFailure === true);
        if (hadTransientFailure) {
            for (const item of found) {
                for (const root of item.rawRoots) this.#rawWorkspaceRoots.add(root);
            }
            located.forEach((item, index) => {
                if (item?.kind === "transient_error" && candidates[index]?.source !== "terminal") {
                    this.#rawWorkspaceRoots.add(item.path);
                }
            });
        } else {
            const nextRawRoots = new Set<string>();
            for (const item of found) {
                for (const root of item.rawRoots) nextRawRoots.add(root);
            }
            this.#rawWorkspaceRoots = nextRawRoots;
        }
        this.#hasScannedOnce = true;
        this.#all = new Map(found.map(item => [item.checkout.id, item.checkout]));
        const hidden = new Set(config.hiddenCheckouts ?? []);
        const visible = found.filter(item => !hidden.has(item.checkout.id));
        this.#list = listOf(visible.map(item => item.checkout), this.#options.maxJsonBytes?.());
        const listed = new Set(this.#list.checkouts.map(checkout => checkout.id));
        // A watch opens after this scan read what it guards, and on macOS opening or closing one restarts the loop's
        // FSEvents stream, which drops the events in flight for every watch. One more scan sees what they missed.
        if (this.#watch(visible.filter(item => listed.has(item.checkout.id)))) this.poke();
        const encoded = JSON.stringify(this.#list);
        const changed = encoded !== this.#sent;
        this.#sent = encoded;
        this.#options.scanned(this.#list, changed);
        return this.#list;
    }

    /** Watches each listed git checkout's files; closes watches no longer wanted. Whether it opened or closed one. */
    #watch(found: Found[]): boolean {
        const wanted = new Map<string, WatchFilter>();
        for (const item of found) for (const [dir, filter] of item.watch) wanted.set(dir, filter);
        let moved = false;
        for (const [dir, entry] of this.#watchers) {
            if (wanted.has(dir)) continue;
            entry.watcher.close();
            this.#watchers.delete(dir);
            moved = true;
        }
        for (const [dir, filter] of wanted) {
            const current = this.#watchers.get(dir);
            if (current) { current.filter = filter; continue; }
            let watcher: FSWatcher;
            try {
                watcher = watchPath(dir, { persistent: false }, (_event, filename) => {
                    const entry = this.#watchers.get(dir);
                    if (!entry || entry.watcher !== watcher) return;
                    const { include, ignore } = entry.filter;
                    if (include === null) {
                        if (filename && (ignore?.has(filename) || INTERNAL_WORKTREE_ADMIN_NAME_RE.test(filename))) return;
                        this.poke();
                    } else if (!filename || include.has(filename)) {
                        this.poke();
                    }
                });
            } catch { continue; /* absent (a `.pi` not yet made); the parent's watch sees it appear */ }
            watcher.on("error", () => {
                watcher.close();
                if (this.#watchers.get(dir)?.watcher === watcher) this.#watchers.delete(dir);
                this.poke();
            });
            this.#watchers.set(dir, { watcher, filter });
            moved = true;
        }
        return moved;
    }

    /** The number of directories watched (tests). */
    get watched(): number { return this.#watchers.size; }

    /** Serializes `worktree.create` / `worktree.remove` / `git worktree prune` per git common dir. */
    withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
        const previous = this.#repoLocks.get(key) ?? Promise.resolve();
        const run = previous.catch(() => {}).then(fn);
        const tail = run.catch(() => {});
        this.#repoLocks.set(key, tail);
        void tail.finally(() => {
            if (this.#repoLocks.get(key) === tail) this.#repoLocks.delete(key);
        });
        return run;
    }

    dispose(): void {
        this.#disposed = true;
        clearInterval(this.#rescan);
        if (this.#debounce) clearTimeout(this.#debounce);
        for (const entry of this.#watchers.values()) entry.watcher.close();
        this.#watchers.clear();
    }

    // -----------------------------------------------------------------------------------------------------------
    // Edits

    #edit<T>(change: () => Promise<T>): Promise<T> {
        const next = this.#edits.then(change);
        this.#edits = next.catch(() => {});
        return next;
    }

    /** Applies `change` to `config.json` and saves it, dropping emptied keys. */
    #change(change: (config: Config) => void): void {
        const config = this.#options.config();
        change(config);
        if (config.checkouts?.length === 0) delete config.checkouts;
        if (config.hiddenCheckouts?.length === 0) delete config.hiddenCheckouts;
        if (config.checkoutNames && Object.keys(config.checkoutNames).length === 0) delete config.checkoutNames;
        if (config.checkoutSettings && Object.keys(config.checkoutSettings).length === 0) delete config.checkoutSettings;
        this.#options.save(config);
    }

    /** A listed checkout, scanning again once when the last scan does not list it. */
    async #listed(id: string): Promise<Checkout> {
        const find = () => this.#list.checkouts.find(checkout => checkout.id === id);
        const checkout = find() ?? (await this.scan(), find());
        if (!checkout) throw new NodeError("not_found", `no checkout ${id}`);
        return checkout;
    }

    #listedNow(id: string): Checkout {
        const checkout = this.#list.checkouts.find(item => item.id === id) ?? this.#all.get(id);
        if (!checkout) throw new NodeError("not_found", `no checkout ${id}`);
        return checkout;
    }

    #assertAllowed(path: string): void {
        if (!this.#options.nodeHome) return;
        const policy: PathPolicyOptions = {
            nodeHome: this.#options.nodeHome,
            ...(this.#options.uploadsDir ? { uploadsDir: this.#options.uploadsDir } : {}),
            ...(this.#options.userHome ? { userHome: this.#options.userHome } : {}),
        };
        assertAllowedNodePath(path, policy);
    }

    #assertWithinRoots(targetPath: string): string {
        this.#assertAllowed(targetPath);
        const resolvedTarget = resolveRealPathForPolicy(targetPath);
        const allowedRoots = roots(this.#options.config());
        const contained = allowedRoots.some(root => inside(resolvedTarget, resolveRealPathForPolicy(root)));
        if (!contained) {
            throw new NodeError("outside_roots", `${targetPath} is outside the configured roots`);
        }
        return resolvedTarget;
    }

    async #registerCheckoutDir(
        target: string,
        opts: { resolveMainWorktree?: boolean; errorContext: string; name?: string },
    ): Promise<Checkout> {
        const real = await realDirectory(target);
        this.#assertAllowed(real);
        const located = await locate(real);
        if (!located) throw new NodeError("io", `${opts.errorContext} ${real}`);
        let id: string;
        let record: string;
        if (located.kind === "git") {
            id = checkoutId(located.commonDir);
            if (opts.resolveMainWorktree) {
                const listed = await git(located.at, ["worktree", "list", "--porcelain", "-z"]);
                if (listed.code !== 0) throw new NodeError("io", `git worktree list failed: ${gitMessage(listed)}`);
                const main = parseWorktrees(listed.stdout).find(worktree => worktree.isMain);
                record = main ? await realpath(main.path) : located.commonDir;
            } else {
                record = real;
            }
        } else {
            id = checkoutId(located.path);
            record = located.path;
        }
        this.#change(config => {
            if (!(config.checkouts ?? []).includes(record)) config.checkouts = [...(config.checkouts ?? []), record];
            config.hiddenCheckouts = config.hiddenCheckouts?.filter(item => item !== id);
            if (opts.name?.trim()) {
                config.checkoutNames = { ...(config.checkoutNames ?? {}), [id]: opts.name.trim() };
            }
        });
        await this.scan();
        return this.#listedNow(id);
    }

    /** `checkout.add`: records the main worktree (a bare repository's directory) or the folder; it leaves `hiddenCheckouts`. */
    add(path: string): Promise<Checkout> {
        return this.#edit(async () => {
            this.#assertAllowed(path);
            return this.#registerCheckoutDir(path, { resolveMainWorktree: true, errorContext: "git did not answer for" });
        });
    }

    /** `checkout.clone` (RFC-004 §3.3.3): validates URL strictly and runs `git clone` with hardened env. */
    clone(params: { url: string; targetPath: string; branch?: string }): Promise<Checkout> {
        return this.#edit(async () => {
            if (!isCloneUrl(params.url)) {
                throw new NodeError("invalid", `rejected clone URL: ${params.url}`);
            }
            if (params.branch !== undefined && (params.branch.startsWith("-") || !params.branch.trim())) {
                throw new NodeError("invalid", `invalid branch name: ${params.branch}`);
            }
            const resolvedTarget = this.#assertWithinRoots(params.targetPath);
            if (await lstat(resolvedTarget).then(() => true, () => false)) {
                throw new NodeError("exists", `${params.targetPath} already exists`);
            }
            await mkdir(dirname(resolvedTarget), { recursive: true });
            const args = ["clone", ...(params.branch ? ["--branch", params.branch] : []), "--", params.url, resolvedTarget];
            const env = cloneGitEnv();
            const result = this.#options.execClone
                ? await this.#options.execClone(args, env)
                : await execGit(args, { env, timeout: 180_000 });
            if (result.code !== 0) {
                const stderr = result.stderr.toString("utf8").trim();
                throw new NodeError("io", `git clone failed: ${stderr || result.message || `git exited with ${result.code}`}`);
            }
            return this.#registerCheckoutDir(resolvedTarget, { errorContext: "git did not answer for cloned checkout" });
        });
    }

    /** `checkout.create` (RFC-004 §3.3.3): creates a new project folder under allowed roots, optionally running `git init`. */
    create(params: { targetPath: string; name?: string; initGit?: boolean }): Promise<Checkout> {
        return this.#edit(async () => {
            const resolvedTarget = this.#assertWithinRoots(params.targetPath);
            if (await lstat(resolvedTarget).then(() => true, () => false)) {
                throw new NodeError("exists", `${params.targetPath} already exists`);
            }
            await mkdir(resolvedTarget, { recursive: true });
            if (params.initGit === true) {
                const initResult = await execGit(["init", resolvedTarget], { timeout: 15_000 });
                if (initResult.code !== 0) {
                    throw new NodeError("io", `git init failed: ${initResult.stderr.toString("utf8").trim() || initResult.message || `git exited with ${initResult.code}`}`);
                }
            }
            return this.#registerCheckoutDir(resolvedTarget, {
                errorContext: "failed to inspect created checkout",
                ...(params.name !== undefined ? { name: params.name } : {}),
            });
        });
    }

    /** `checkout.hide`: the id joins `hiddenCheckouts`; `checkouts` is left alone, so `unhide` undoes it exactly. */
    hide(id: string): Promise<void> {
        return this.#edit(async () => {
            const hidden = () => (this.#options.config().hiddenCheckouts ?? []).includes(id);
            if (hidden()) return;
            if (!this.#all.has(id)) await this.scan();
            if (!this.#all.has(id)) throw new NodeError("not_found", `no checkout ${id}`);
            this.#change(config => { config.hiddenCheckouts = [...(config.hiddenCheckouts ?? []), id]; });
            await this.scan();
        });
    }

    /** `checkout.unhide`: the id leaves `hiddenCheckouts`; `not_found` when it was not hidden or is no longer found. */
    unhide(id: string): Promise<Checkout> {
        return this.#edit(async () => {
            if (!(this.#options.config().hiddenCheckouts ?? []).includes(id)) throw new NodeError("not_found", `checkout ${id} is not hidden`);
            this.#change(config => { config.hiddenCheckouts = config.hiddenCheckouts?.filter(item => item !== id); });
            await this.scan();
            return this.#listedNow(id);
        });
    }

    /** `checkout.update`: the node's name for a listed checkout, and its settings replaced whole. */
    update(id: string, change: { name?: string | null; settings?: CheckoutSettings }): Promise<Checkout> {
        return this.#edit(async () => {
            const checkout = await this.#listed(id);
            let settings: CheckoutSettings | undefined;
            if (change.settings !== undefined) {
                if (checkout.kind === "folder") throw new NodeError("invalid", "a folder checkout takes no settings");
                settings = { ...change.settings };
            }
            this.#change(config => {
                if (change.name !== undefined) {
                    const names = { ...(config.checkoutNames ?? {}) };
                    const name = change.name?.trim();
                    if (name && name !== checkout.project) names[id] = name;
                    else delete names[id];
                    config.checkoutNames = names;
                }
                if (settings !== undefined) {
                    const all = { ...(config.checkoutSettings ?? {}) };
                    if (Object.keys(settings).length) all[id] = settings;
                    else delete all[id];
                    config.checkoutSettings = all;
                }
            });
            await this.scan();
            return this.#listedNow(id);
        });
    }

    /**
     * `worktree.create`'s git part: checks the branch, the path (`<commonDir>/pika/worktrees/user/<slug>`), and the
     * base, then `git worktree add -b <name> <path> <base>` in the main worktree under `withRepoLock`.
     */
    createWorktree(
        id: string,
        name: string,
        base?: string,
        options?: { onCreated?: (created: WorktreeCreated) => Promise<void> | void },
    ): Promise<WorktreeCreated> {
        return this.#edit(async () => {
            const checkout = await this.#listed(id);
            if (checkout.kind === "folder") throw new NodeError("invalid", "a folder checkout has no worktrees");
            const main = checkout.worktrees.find(worktree => worktree.isMain);
            if (!main) throw new NodeError("invalid", "a bare repository has no main worktree to branch from");
            const commonDir = await realpath(checkout.commonDir ?? checkout.path).catch(() => checkout.commonDir ?? checkout.path);
            // `--branch` also expands `@{-1}`, so the name must come back as given.
            const format = name.startsWith("-") ? undefined : await git(main.path, ["check-ref-format", "--branch", name]);
            if (!format || format.code !== 0 || format.stdout.replace(/\r?\n$/, "") !== name) throw new NodeError("invalid", `${JSON.stringify(name)} is not a valid branch name`);
            const branch = await git(main.path, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]);
            if (branch.code === 0) throw new NodeError("exists", `a branch named ${name} already exists`);
            const slug = worktreeSlug(name);
            const target = worktreeTarget(commonDir, name);
            this.#assertAllowed(target);
            const releaseUse = this.#options.directoryLease ? this.#options.directoryLease.tryAcquireUse(target) : undefined;
            if (this.#options.directoryLease && !releaseUse) {
                throw new NodeError("busy", `${target} is currently being removed`);
            }
            try {
                if (await lstat(target).then(() => true, () => false)) throw new NodeError("exists", `${target} already exists`);
                const from = base ?? checkout.settings.worktreeBase ?? "HEAD";
                if (from.startsWith("-")) throw new NodeError("invalid", `${JSON.stringify(from)} is not a commit`);
                const commit = await git(main.path, ["rev-parse", "--verify", "--quiet", `${from}^{commit}`]);
                if (commit.code !== 0) throw new NodeError("not_found", `no commit ${from} in ${main.path}`);
                const pinnedSha = commit.stdout.trim();
                if (!/^[0-9a-f]{40,64}$/.test(pinnedSha)) throw new NodeError("io", `git rev-parse returned an invalid commit id for ${from}`);
                const filterArgs = await configuredFilterArgs(main.path);
                const added = await this.withRepoLock(commonDir, async () => {
                    if (await lstat(target).then(() => true, () => false)) throw new NodeError("exists", `${target} already exists`);
                    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
                    return git(main.path, [...filterArgs, "worktree", "add", "-b", name, target, pinnedSha], 120_000);
                });
                if (added.code !== 0) throw new NodeError("io", `git worktree add failed: ${gitMessage(added)}`);
                const real = await realpath(target);
                await this.scan();
                const fresh = this.#listedNow(id);
                const worktree = fresh.worktrees.find(item => item.path === real);
                if (!worktree) throw new NodeError("io", `git worktree list does not show ${real}`);
                const created: WorktreeCreated = { checkout: fresh, worktree, main: main.path, commonDir, slug };
                await options?.onCreated?.(created);
                return created;
            } finally {
                releaseUse?.();
            }
        });
    }

    /**
     * RFC-015 §4.2 single-TX `worktree.create` git part: acquires the per-`<git-common-dir>` lock,
     * validates source/dest, resolves and pins `pinnedBaseSha`, runs `git worktree add` with the
     * pinned SHA under hardened quiet-Git + filter suppression, and verifies the created worktree.
     */
    async createCloudWorktree(
        id: string,
        options: { uniqueClaimId: string; base?: string; branch?: string; reuseExisting?: boolean; expectedDirIdentity?: string },
    ): Promise<{ checkout: Checkout; worktree: Worktree; main: string; commonDir: string; pinnedBaseSha: string; targetPath: string }> {
        return await this.#edit(async () => {
            const checkout = await this.#listed(id);
            if (checkout.kind === "folder") throw new NodeError("invalid", "a folder checkout has no worktrees");
            const main = checkout.worktrees.find((worktree) => worktree.isMain);
            if (!main) throw new NodeError("invalid", "a bare repository has no main worktree to branch from");
            const commonDir = await realpath(checkout.commonDir ?? checkout.path).catch(() => checkout.commonDir ?? checkout.path);
            const target = cloudWorktreeTarget(commonDir, options.uniqueClaimId);
            this.#assertAllowed(target);
            const releaseUse = this.#options.directoryLease ? this.#options.directoryLease.tryAcquireUse(target) : undefined;
            if (this.#options.directoryLease && !releaseUse) {
                throw new NodeError("busy", `${target} is currently being removed`);
            }
            try {
                const from = options.base ?? checkout.settings.worktreeBase ?? "HEAD";
                if (from.startsWith("-")) throw new NodeError("invalid", `${JSON.stringify(from)} is not a commit`);
                const commit = await git(main.path, ["rev-parse", "--verify", "--quiet", `${from}^{commit}`]);
                if (commit.code !== 0) throw new NodeError("not_found", `no commit ${from} in ${main.path}`);
                const pinnedBaseSha = commit.stdout.trim();
                if (!/^[0-9a-f]{40,64}$/.test(pinnedBaseSha)) throw new NodeError("io", `git rev-parse returned an invalid commit id for ${from}`);
                const branch = options.branch;
                if (branch !== undefined) {
                    if (branch.startsWith("-")) throw new NodeError("invalid", `${JSON.stringify(branch)} is not a valid branch name`);
                    const format = await git(main.path, ["check-ref-format", "--branch", branch]);
                    if (format.code !== 0 || format.stdout.replace(/\r?\n$/, "") !== branch) {
                        throw new NodeError("invalid", `${JSON.stringify(branch)} is not a valid branch name`);
                    }
                }
                await this.withRepoLock(commonDir, async () => {
                    // P1-8 (Astra 6.3): re-stat under the lock — a replacement human checkout at the
                    // same path/HEAD appearing between the outer check and the lock must never be
                    // claimed as the Cloud allocation.
                    const exists = await lstat(target).then(() => true, () => false);
                    if (exists) {
                        if (!options.reuseExisting) throw new NodeError("exists", `${target} already exists`);
                        const st = await lstat(target, { bigint: true });
                        const identity = `${st.dev}:${st.ino}:${st.birthtimeNs}`;
                        if (options.expectedDirIdentity && identity !== options.expectedDirIdentity) {
                            throw new NodeError("conflict", `${target} directory identity changed; refusing to claim a replacement checkout`);
                        }
                        const listed = await git(main.path, ["worktree", "list", "--porcelain"]);
                        const realTarget = await realpath(target).catch(() => target);
                        const registered = listed.code === 0 && listed.stdout.split("\n").some((line) => line === `worktree ${realTarget}`);
                        if (!registered) throw new NodeError("conflict", `${target} is not a registered worktree of this repository; refusing to claim it`);
                        const head = await git(target, ["rev-parse", "HEAD"]);
                        if (head.code !== 0 || head.stdout.trim() !== pinnedBaseSha) {
                            throw new NodeError("conflict", `${target} exists with a different HEAD than pinned base ${pinnedBaseSha}`);
                        }
                        return;
                    }
                    if (branch !== undefined) {
                        const branchExists = await git(main.path, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
                        if (branchExists.code === 0) throw new NodeError("exists", `a branch named ${branch} already exists`);
                    }
                    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
                    const filterArgs = await configuredFilterArgs(main.path);
                    const addArgs = branch !== undefined
                        ? [...filterArgs, "worktree", "add", "-b", branch, target, pinnedBaseSha]
                        : [...filterArgs, "worktree", "add", "--detach", target, pinnedBaseSha];
                    const added = await git(main.path, addArgs, 120_000);
                    if (added.code !== 0) throw new NodeError("io", `git worktree add failed: ${gitMessage(added)}`);
                    const head = await git(target, ["rev-parse", "HEAD"]);
                    if (head.code !== 0 || head.stdout.trim() !== pinnedBaseSha) {
                        throw new NodeError("io", `created worktree HEAD does not match pinned base ${pinnedBaseSha}`);
                    }
                });
                const real = await realpath(target);
                await this.scan();
                const fresh = this.#listedNow(id);
                const worktree: Worktree = fresh.worktrees.find((item) => item.path === real) ?? {
                    path: real,
                    ...(branch ? { branch } : {}),
                    head: pinnedBaseSha,
                    isMain: false,
                    prunable: false,
                    locked: false,
                    detached: branch === undefined,
                };
                return { checkout: fresh, worktree, main: main.path, commonDir, pinnedBaseSha, targetPath: real };
            } finally {
                releaseUse?.();
            }
        });
    }

    /**
     * `worktree.remove`'s git part: acquires `Checkouts.#edit -> withRepoLock(realCommonDir)`, runs
     * `ready` inside the repo lock, acquires an exclusive `DirectoryRemovalLease("remove")`, runs
     * optional `verifyUnderRemoveLease`, executes `git worktree remove` (never `--force`; git's
     * refusal is `conflict`) or `git worktree prune` for a prunable entry, runs optional `afterRemove`,
     * and optionally runs `git branch -d` with `deleteBranch`.
     */
    removeWorktree(
        id: string,
        path: string,
        options: {
            deleteBranch: boolean;
            ready: (checkout: Checkout, worktree: Worktree) => Promise<void>;
            verifyUnderRemoveLease?: (checkout: Checkout, worktree: Worktree) => Promise<void>;
            afterRemove?: (checkout: Checkout, worktree: Worktree) => Promise<void> | void;
        },
    ): Promise<{ checkout: Checkout; branch?: BranchRemoval }> {
        return this.#edit(async () => {
            const checkout = await this.#listed(id);
            const real = await realpath(path).catch(() => path);
            const worktree = checkout.worktrees.find(item => item.path === real || item.path === path);
            if (!worktree) throw new NodeError("not_found", `${path} is no worktree of ${checkout.path}`);
            if (worktree.isMain) throw new NodeError("invalid", `${path} is the main worktree`);
            const commonDir = await realpath(checkout.commonDir ?? checkout.path).catch(() => checkout.commonDir ?? checkout.path);
            await this.withRepoLock(commonDir, async () => {
                await options.ready(checkout, worktree);
                const releaseRemove = this.#options.directoryLease
                    ? this.#options.directoryLease.tryAcquireRemove(worktree.path)
                    : undefined;
                if (this.#options.directoryLease && !releaseRemove) {
                    throw new NodeError("busy", `${worktree.path} is currently in use`);
                }
                try {
                    await options.verifyUnderRemoveLease?.(checkout, worktree);
                    if (worktree.prunable) {
                        const pruned = await git(checkout.path, ["worktree", "prune"]);
                        if (pruned.code !== 0) throw new NodeError("io", `git worktree prune failed: ${gitMessage(pruned)}`);
                    } else {
                        const removed = await git(checkout.path, ["worktree", "remove", "--", worktree.path], 60_000);
                        if (removed.code !== 0) throw new NodeError("conflict", gitMessage(removed));
                    }
                    await options.afterRemove?.(checkout, worktree);
                } finally {
                    releaseRemove?.();
                }
            });
            let branch: BranchRemoval | undefined;
            if (options.deleteBranch && worktree.branch) {
                const deleted = await git(checkout.path, ["branch", "-d", worktree.branch]);
                branch = deleted.code === 0 ? { name: worktree.branch, deleted: true } : { name: worktree.branch, deleted: false, message: gitMessage(deleted) };
            }
            await this.scan();
            return { checkout: this.#listedNow(id), ...(branch ? { branch } : {}) };
        });
    }
}
