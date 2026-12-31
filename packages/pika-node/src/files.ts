/**
 * Files (NODE.md §4 "Files"): directory listings, reads, writes if unchanged,
 * watches, and uploads. Paths are absolute and not limited to the roots: an allowed client already has a shell.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, type Hash } from "node:crypto";
import { constants, existsSync, renameSync, statSync, watch as watchPath, type BigIntStats, type FSWatcher } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { configuredFilterArgs, execGit, gitEnv, hardenedGitArgs, type GitBytesResult } from "./checkouts.ts";
import type { Peer } from "./daemon.ts";
import { DraftHistory, type DraftHead } from "./draft-history.ts";
import { asNodeError, NodeError } from "./errors.ts";
import type { FffHost } from "./fff-host.ts";
import { replaceInFiles, searchFiles } from "./search.ts";
import { assertAllowedNodePath, resolveRealPathForPolicy, type PathPolicyOptions } from "./store.ts";
import {
    formatGitLogCursor, fromBase64Url, GIT_LOG_DEFAULT_LIMIT, GIT_LOG_MAX_OFFSET, LATEX_LIMITS, LIMITS, parseGitLogCursor,
    producerJsonBudgetForFrame, timing, toBase64Url, utf8Length,
    type DirEntry, type DraftListResult, type DraftReadResult, type DraftSnapshotResult, type Encoding, type Expected,
    type GitLogEntry, type GitLogResult, type GitRef, type GitStatus, type GitStatusEntry, type Request, type Stat,
} from "@pika/protocol/protocol";

interface Watch {
    id: string;
    peer: Peer;
    path: string;
    file: boolean;
    watcher: FSWatcher;
    timer: NodeJS.Timeout | undefined;
    kind: "change" | "rename" | undefined;
    needsRearm: boolean;
}
interface Upload { id: string; peer: Peer; path: string; partial: string; size: number; received: number; hash: Hash; idle: NodeJS.Timeout }

export interface FilesOptions {
    /** Default upload directory parent (`~/.pika-node/uploads`). */
    uploads: string;
    /** Node home directory protected by RFC-004 §3.2 path deny policy (except `uploads`). */
    nodeHome?: string;
    /** User home directory whose `.pi/agent` is protected by RFC-004 §3.2 path deny policy. */
    userHome?: string;
    /** Optional dynamic producer inner JSON byte budget (defaults to `producerJsonBudgetForFrame()`, `<= 700 KiB`). */
    maxJsonBytes?: (peer?: Peer) => number;
    /** Optional callback fired after a successful `fs.write` (used by LSP symlink-chain revalidation). */
    onFileWritten?: (requestedPath: string) => void;
    /** Optional shared daemon `FffHost` used as a built-in Rust search fallback when host `rg` is absent. */
    fffHost?: FffHost;
    /** Optional override for ripgrep binary path (`null` skips `rg`, useful in tests). */
    rgPath?: string | null;
    /** Ephemeral post-HEAD draft snapshot store (`$PIKA_NODE_HOME/draft-history`); defaults beside `uploads`. */
    draftHistoryDir?: string;
    /** Optional test overrides for deterministic watch concurrency & rename-rearm testing. */
    statFn?: typeof stat;
    watchFn?: typeof watchPath;
    log: (line: string) => void;
}

const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

async function statOf(path: string, withHash: boolean): Promise<Stat | undefined> {
    let info;
    try { info = await stat(path); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
    }
    if (info.isDirectory()) throw new NodeError("is_a_directory", `${path} is a directory`);
    const result: Stat = { size: info.size, mtimeMs: Math.floor(info.mtimeMs) };
    if (withHash) result.hash = sha256(await readFile(path));
    return result;
}

/** `ctime` changes with every write, also when a program sets the other times back. */
const sameFile = (a: BigIntStats | undefined, b: BigIntStats | undefined): boolean =>
    a === undefined || b === undefined ? a === b : a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

/** A file that changes during every one of so many looks is not saved over. */
const MAX_LOOKS = 20;
const MAX_LINKS = 40;

/**
 * The real path a write to `path` lands on, through symbolic links, also when the file does not exist yet: then its
 * directory is resolved, and a link whose target is missing is followed to that target.
 */
export async function writeTarget(path: string): Promise<string> {
    let cursor = path;
    for (let links = 0; links <= MAX_LINKS; links++) {
        try { return await realpath(cursor); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const place = join(await realpath(dirname(cursor)), basename(cursor));
        let target: string;
        try { target = await readlink(place); }
        catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            // Not there, or created as an ordinary file since `realpath` looked.
            if (code === "ENOENT" || code === "EINVAL") return place;
            throw error;
        }
        cursor = resolve(dirname(place), target);
    }
    throw new NodeError("invalid", `${path} is a chain of more than ${MAX_LINKS} symbolic links`);
}

function decode(encoding: Encoding, data: string): Buffer {
    if (encoding === "utf8") return Buffer.from(data, "utf8");
    const bytes = fromBase64Url(data);
    if (!bytes) throw new NodeError("invalid", "data is not base64url");
    return Buffer.from(bytes);
}

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

function isText(data: Buffer): boolean {
    if (data.includes(0)) return false;
    try { utf8FatalDecoder.decode(data); return true; }
    catch { return false; }
}

const REPLY_CONTENT_SLACK = 1_024;
const MAX_REPLY_ID_PLACEHOLDER = "x".repeat(64);

function encodeContent(
    content: Buffer,
    label: string,
    maxJsonBytes: number = producerJsonBudgetForFrame(),
): { encoding: Encoding; data: string } {
    const text = isText(content);
    const data = text ? content.toString("utf8") : toBase64Url(content);
    if (utf8Length(JSON.stringify(data)) + REPLY_CONTENT_SLACK > maxJsonBytes) {
        throw new NodeError("too_large", `${label} does not fit one frame`);
    }
    return { encoding: text ? "utf8" : "base64", data };
}

async function gitTopLevel(dir: string, subject = dir): Promise<string> {
    const result = await execGit(["-c", "core.quotepath=false", "--no-optional-locks", "-C", dir, "rev-parse", "--show-toplevel"], { timeout: 5_000 });
    if (result.code !== 0) throw new NodeError("not_found", `${subject} is not in a git work tree`);
    try { return await realpath(result.stdout.toString("utf8").trim()); }
    catch { throw new NodeError("not_found", `${subject} is not in a git work tree`); }
}

/** `fs.list` without a `limit`. */
const LIST_DEFAULT = 20_000;
/** Directories a walk never enters: git's own, and dependency trees no one opens by name. */
const WALK_SKIP = new Set([".git", "node_modules"]);
/** Strict resource allowlist for `fs.readBytes(..., webPage: true)`: CSS, JS, data (JSON/CSV/TXT/SVG), pictures, fonts, media. */
const WEB_PAGE_EXT =
    /\.(?:css|m?js|cjs|json|csv|txt|png|jpe?g|gif|webp|avif|ico|svg|bmp|woff2?|ttf|otf|eot|mp3|mp4|webm|ogg|oga|ogv|wav|m4a|m4v|flac|aac|vtt)$/i;

function checkWebPageRel(baseDir: string, targetPath: string, labelPath: string, labelRoot: string): string {
    const rel = relative(baseDir, targetPath).split(sep).join("/");
    if (!rel || rel === ".." || rel.startsWith("../") || rel.startsWith("/")) {
        throw new NodeError("outside_roots", `${labelPath} is not inside ${labelRoot}`);
    }
    const segments = rel.split("/");
    if (segments.some((seg) => seg.startsWith(".") || seg === "node_modules")) {
        throw new NodeError("permission_denied", `${labelPath} is not allowed in a web page preview`);
    }
    if (!WEB_PAGE_EXT.test(rel)) {
        throw new NodeError("permission_denied", `${labelPath} is not an allowed web page resource`);
    }
    return rel;
}
/** A walk stops after reading this many directories, or after this long, and answers `truncated`. */
const WALK_DIRS = 10_000;
const WALK_MS = 5_000;

/** Splits `count` space-separated fields off the front of `record`; the rest (a path, which may hold spaces) is last. */
function fieldsOf(record: string, count: number): string[] | undefined {
    const parts: string[] = [];
    let at = 0;
    for (let i = 0; i < count; i++) {
        const space = record.indexOf(" ", at);
        if (space < 0) return undefined;
        parts.push(record.slice(at, space));
        at = space + 1;
    }
    parts.push(record.slice(at));
    return parts;
}

const STATUS_CHAR = /^[.MTADRCU]$/;
const MAX_STREAM_GIT_STATUS_BYTES = 16 * 1024 * 1024;
const MAX_STREAM_GIT_LIST_BYTES = 8 * 1024 * 1024;
const MAX_STREAM_GIT_LIST_PATHS = Math.max(LIMITS.maxListEntries * 2, 40_000);
const READDIR_LSTAT_CONCURRENCY = 32;

interface GitStatusParseState {
    branch?: string;
    oid?: string;
    entries: GitStatusEntry[];
    bytes: number;
    truncated: boolean;
    pendingRename?: { entry: GitStatusEntry; rawRecord: string };
}

function badGitStatusRecord(record: string): NodeError {
    return new NodeError("io", `unexpected git status record: ${JSON.stringify(record.slice(0, 80))}`);
}

function feedGitStatusRecord(state: GitStatusParseState, record: string, cap: number, maxBytes: number = LIMITS.maxListBytes): boolean {
    if (state.pendingRename) {
        if (!record) throw badGitStatusRecord(state.pendingRename.rawRecord);
        const entry = state.pendingRename.entry;
        entry.from = record;
        state.pendingRename = undefined;
        const size = utf8Length(JSON.stringify(entry)) + (state.entries.length > 0 ? 1 : 0);
        if (state.entries.length >= cap || state.bytes + size > maxBytes) {
            state.truncated = true;
            return false;
        }
        state.entries.push(entry);
        state.bytes += size;
        return true;
    }
    let entry: GitStatusEntry;
    if (record.startsWith("# ")) {
        if (record.startsWith("# branch.head ")) {
            const head = record.slice("# branch.head ".length);
            const nextBranch = head === "(detached)" ? undefined : head;
            if (nextBranch && !state.branch) {
                state.bytes += utf8Length(JSON.stringify(nextBranch)) + 10;
            }
            state.branch = nextBranch;
        } else if (record.startsWith("# branch.oid ")) state.oid = record.slice("# branch.oid ".length);
        return true;
    } else if (record.startsWith("? ")) {
        entry = { path: record.slice(2), x: "?", y: "?" };
    } else if (record.startsWith("! ")) {
        return true;
    } else {
        const kind = record[0];
        // 1 XY sub mH mI mW hH hI path | 2 XY sub mH mI mW hH hI Xscore path | u XY sub m1 m2 m3 mW h1 h2 h3 path
        const parts = kind === "1" ? fieldsOf(record, 8) : kind === "2" ? fieldsOf(record, 9) : kind === "u" ? fieldsOf(record, 10) : undefined;
        const xy = parts?.[1];
        if (!parts || !xy || xy.length !== 2 || !STATUS_CHAR.test(xy[0]!) || !STATUS_CHAR.test(xy[1]!) || !parts.at(-1)) throw badGitStatusRecord(record);
        entry = { path: parts.at(-1)!, x: xy[0]!, y: xy[1]! };
        if (kind === "u") entry.conflict = true;
        else entry.indexHash = parts[7]!;
        if (parts[2]!.startsWith("S")) entry.submodule = true;
        if (kind === "2") {
            state.pendingRename = { entry, rawRecord: record };
            return true;
        }
    }
    const size = utf8Length(JSON.stringify(entry)) + (state.entries.length > 0 ? 1 : 0);
    if (state.entries.length >= cap || state.bytes + size > maxBytes) {
        state.truncated = true;
        return false;
    }
    state.entries.push(entry);
    state.bytes += size;
    return true;
}

/**
 * Parses `git status --porcelain=v2 -z --branch` (paths relative to the top level). Ordinary (`1`), renamed or copied
 * (`2`, whose source is the next NUL-separated field), unmerged (`u`), and untracked (`?`) records become entries, in
 * git's order: tracked changes first. Stops at `cap` entries or `maxBytes` of them and says `truncated`. Output it
 * does not understand throws, rather than showing a wrong status.
 */
export function parseGitStatus(
    text: string,
    cap: number = LIMITS.maxStatusEntries,
    maxBytes: number = LIMITS.maxListBytes,
): { branch?: string; entries: GitStatusEntry[]; truncated: boolean } {
    const records = text.split("\0");
    if (records.at(-1) === "") records.pop();
    const state: GitStatusParseState = { entries: [], bytes: 0, truncated: false };
    for (let i = 0; i < records.length; i++) {
        if (!feedGitStatusRecord(state, records[i]!, cap, maxBytes)) {
            return { ...(state.branch ? { branch: state.branch } : {}), entries: state.entries, truncated: true };
        }
    }
    if (state.pendingRename) throw badGitStatusRecord(state.pendingRename.rawRecord);
    return { ...(state.branch ? { branch: state.branch } : {}), entries: state.entries, truncated: false };
}

/** Runs git with NUL-delimited stdout streaming so large repos never buffer 64 MiB before truncating. */
async function streamGitNul(
    args: string[],
    options: {
        timeoutMs: number;
        maxBytes: number;
        onRecord: (record: string) => boolean;
    },
): Promise<{ code: number | null; stoppedEarly: boolean; exceededMaxBytes: boolean; timedOut: boolean; stderr: string; error?: Error }> {
    return new Promise((resolvePromise) => {
        const child = spawn("git", hardenedGitArgs(args), { env: gitEnv(), stdio: ["ignore", "pipe", "pipe"] });
        let tail: Buffer = Buffer.alloc(0);
        let stdoutBytes = 0;
        let stderrBytes = 0;
        const stderrChunks: Buffer[] = [];
        let stoppedEarly = false;
        let exceededMaxBytes = false;
        let timedOut = false;
        let handlerError: Error | undefined;
        let settled = false;

        const stopChild = () => {
            try { child.stdout?.destroy(); } catch { /* ignore */ }
            try { child.kill(); } catch { /* ignore */ }
        };

        const timer = setTimeout(() => {
            timedOut = true;
            stopChild();
        }, options.timeoutMs);
        timer.unref?.();

        const finish = (code: number | null, err?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const stderr = Buffer.concat(stderrChunks).toString("utf8");
            resolvePromise({
                code,
                stoppedEarly,
                exceededMaxBytes,
                timedOut,
                stderr,
                ...(err ?? handlerError ? { error: err ?? handlerError } : {}),
            });
        };

        child.stderr?.on("data", (chunk: Buffer) => {
            if (stderrBytes >= 8 * 1024) return;
            const take = chunk.subarray(0, 8 * 1024 - stderrBytes);
            stderrChunks.push(take);
            stderrBytes += take.length;
        });

        child.stdout?.on("data", (chunk: Buffer) => {
            if (stoppedEarly || exceededMaxBytes || handlerError) return;
            stdoutBytes += chunk.length;
            if (stdoutBytes > options.maxBytes) {
                exceededMaxBytes = true;
                stopChild();
                return;
            }
            const buf = tail.length > 0 ? Buffer.concat([tail, chunk]) : chunk;
            let start = 0;
            for (;;) {
                const nul = buf.indexOf(0, start);
                if (nul < 0) break;
                const record = buf.subarray(start, nul).toString("utf8");
                start = nul + 1;
                try {
                    if (!options.onRecord(record)) {
                        stoppedEarly = true;
                        stopChild();
                        return;
                    }
                } catch (error) {
                    handlerError = error instanceof Error ? error : new Error(String(error));
                    stopChild();
                    return;
                }
            }
            tail = start < buf.length ? Buffer.from(buf.subarray(start)) : Buffer.alloc(0);
        });

        child.on("error", (err) => finish(null, err));
        child.on("close", (code) => {
            if (!stoppedEarly && !exceededMaxBytes && !timedOut && !handlerError && code === 0 && tail.length > 0) {
                try {
                    if (!options.onRecord(tail.toString("utf8"))) stoppedEarly = true;
                } catch (error) {
                    handlerError = error instanceof Error ? error : new Error(String(error));
                }
            }
            finish(code);
        });
    });
}

const day = (now: Date): string => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

const GIT_COMMIT_RE = /^[0-9a-fA-F]{7,40}$/;
const GIT_FULL_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_STREAM_GIT_LOG_BYTES = 16 * 1024 * 1024;
const MAX_GIT_LOG_AUTHOR_CHARS = 256;
const MAX_GIT_LOG_SUBJECT_CHARS = 2048;
const DRAFT_ID_RE = /^[0-9a-f]{16}$/;

type GitTopProbe =
    | { kind: "repo"; top: string }
    | { kind: "none" }
    | { kind: "error"; message: string };
type GitRepoProbe =
    | { kind: "repo"; top: string; rel: string }
    | { kind: "none" }
    | { kind: "error"; message: string };
type GitHeadProbe =
    | { kind: "commit"; sha: string }
    | { kind: "none" }
    | { kind: "error"; message: string };

function gitFailureMessage(label: string, result: GitBytesResult): string {
    if (result.timedOut) return `${label} timed out`;
    if (result.errorCode) return `${label} failed: ${result.message ?? result.errorCode}`;
    const stderr = result.stderr.toString("utf8").trim();
    return `${label} failed: ${stderr || result.message || (result.code === null ? "git did not run" : `git exited with ${result.code}`)}`;
}

/** Repository-relative path (`/` separated): never absolute, empty, `.` or `..`, leading `-`, or `:` object-spec injection. */
function checkRepoRelPath(value: string): string {
    if (
        typeof value !== "string" || value.length === 0 || value.length > LIMITS.maxPathBytes ||
        value.includes("\0") || value.startsWith("/") || value.startsWith("-") || value.includes(":") ||
        value.split("/").some(part => part === "" || part === "." || part === "..")
    ) {
        throw new NodeError("invalid", "invalid repository path");
    }
    return value;
}

const cleanGitLogText = (value: string, max: number): string => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, max);

/**
 * Parses `git log --follow --format=%x1e%H%x00%ct%x00%an%x00%s --name-status -z` records incrementally so the child
 * can be stopped as soon as the requested page (plus one look-ahead row) is complete. Each commit's `path` is its
 * path at that commit (the rename destination for `R`/`C` records).
 */
function createGitLogParser(options: { offset: number; limit: number; fallbackPath: string }) {
    const entries: GitLogEntry[] = [];
    let seen = 0;
    let done = false;
    let stage: "idle" | "ct" | "author" | "subject" | "entries" | "oldPath" | "newPath" = "idle";
    let commit: string | undefined;
    let timestamp: number | undefined;
    let author: string | undefined;
    let subject: string | undefined;
    let pathAtCommit: string | undefined;
    let lastPath: string | undefined;

    const finalize = (): void => {
        if (commit === undefined) return;
        const sha = commit;
        const ct = timestamp ?? 0;
        const who = cleanGitLogText(author ?? "", MAX_GIT_LOG_AUTHOR_CHARS);
        const what = cleanGitLogText(subject ?? "", MAX_GIT_LOG_SUBJECT_CHARS);
        const path = pathAtCommit ?? lastPath ?? options.fallbackPath;
        commit = undefined;
        timestamp = undefined;
        author = undefined;
        subject = undefined;
        pathAtCommit = undefined;
        stage = "idle";
        if (!GIT_FULL_RE.test(sha)) throw new NodeError("io", "unexpected git log commit id");
        lastPath = path;
        seen++;
        if (seen <= options.offset) return;
        entries.push({ commit: sha, timestamp: ct, author: who, subject: what, path });
        if (entries.length > options.limit) done = true;
    };

    const feed = (record: string): boolean => {
        if (done) return false;
        if (record.startsWith("\x1e")) {
            if (stage === "entries") finalize();
            else if (stage !== "idle") throw new NodeError("io", "unexpected git log record");
            if (done) return false;
            commit = record.slice(1);
            stage = "ct";
            return true;
        }
        switch (stage) {
            case "idle":
                throw new NodeError("io", "unexpected git log record");
            case "ct": {
                if (!/^[0-9]+$/.test(record)) throw new NodeError("io", "unexpected git log timestamp");
                const seconds = Number(record);
                if (!Number.isSafeInteger(seconds)) throw new NodeError("io", "unexpected git log timestamp");
                timestamp = seconds * 1000;
                stage = "author";
                return true;
            }
            case "author":
                author = record;
                stage = "subject";
                return true;
            case "subject":
                subject = record;
                stage = "entries";
                return true;
            case "entries": {
                const status = record.startsWith("\n") ? record.slice(1) : record;
                if (!status || !/^[A-Z][0-9]*$/.test(status)) throw new NodeError("io", "unexpected git log status");
                stage = status.startsWith("R") || status.startsWith("C") ? "oldPath" : "newPath";
                return true;
            }
            case "oldPath":
                stage = "newPath";
                return true;
            case "newPath":
                if (pathAtCommit === undefined) pathAtCommit = record;
                stage = "entries";
                return true;
        }
    };

    const finish = (): { entries: GitLogEntry[]; hasMore: boolean } => {
        if (stage !== "idle" && stage !== "entries") throw new NodeError("io", "unexpected end of git log output");
        if (stage === "entries") finalize();
        const hasMore = entries.length > options.limit;
        return { entries: entries.slice(0, options.limit), hasMore };
    };

    return { feed, finish };
}

export class Files {
    #options: FilesOptions;
    #drafts: DraftHistory;
    #watches = new Map<string, Watch>();
    #pendingWatchCounts = new Map<Peer, number>();
    #closedPeers = new WeakSet<Peer>();
    #disposed = false;
    #uploads = new Map<string, Upload>();
    #searches = new Map<Peer, Set<AbortController>>();
    /** The last write queued for each real path. */
    #writes = new Map<string, Promise<unknown>>();

    constructor(options: FilesOptions) {
        this.#options = options;
        this.#drafts = new DraftHistory({
            dir: options.draftHistoryDir ?? join(dirname(options.uploads), "draft-history"),
            headOf: (real, withBlob) => this.#draftHead(real, withBlob),
            log: options.log,
        });
    }

    /** Active registered watches across all peers (useful for tests & diagnostics). */
    get activeWatchCount(): number { return this.#watches.size; }

    /** Active in-flight upload destination and partial paths (raw and canonical) protected from GC. */
    activeUploadPaths(): ReadonlySet<string> {
        const paths = new Set<string>();
        for (const upload of this.#uploads.values()) {
            paths.add(upload.path);
            paths.add(resolveRealPathForPolicy(upload.path));
            paths.add(upload.partial);
            paths.add(resolveRealPathForPolicy(upload.partial));
        }
        return paths;
    }

    #assertAllowed(path: string): void {
        if (!this.#options.nodeHome) return;
        const policy: PathPolicyOptions = {
            nodeHome: this.#options.nodeHome,
            uploadsDir: this.#options.uploads,
            ...(this.#options.userHome ? { userHome: this.#options.userHome } : {}),
        };
        assertAllowedNodePath(path, policy);
    }

    #budget(peer?: Peer): number {
        return this.#options.maxJsonBytes?.(peer) ?? producerJsonBudgetForFrame();
    }

    async request(peer: Peer, request: Request): Promise<object> {
        const budget = this.#budget(peer);
        switch (request.type) {
            case "fs.readDir": return this.readDir(request.path, budget);
            case "fs.read": return this.read(request.path, budget);
            case "fs.readBytes": return this.readBytes(request.path, request.offset, request.length, request.root, budget, request.webPage);
            case "fs.write": return { stat: await this.write(request.path, decode(request.encoding, request.data), request.expected, request.mode) };
            case "fs.watch": return { watch: await this.watch(peer, request.path) };
            case "fs.gitShow": return request.commit !== undefined
                ? this.gitShow(request.path, undefined, budget, {
                    commit: request.commit,
                    ...(request.pathAtCommit !== undefined ? { pathAtCommit: request.pathAtCommit } : {}),
                })
                : this.gitShow(request.path, request.ref ?? "HEAD", budget);
            case "git.log": return this.gitLog(request.path, request.cursor, request.limit);
            case "fs.draftList": return this.draftList(request.path);
            case "fs.draftSnapshot": return this.draftSnapshot(request.path, request.content, request.summary, request.actor, budget);
            case "fs.draftRead": return this.draftRead(request.path, request.draftId, budget);
            case "fs.list": return this.list(request.root, request.limit ?? LIST_DEFAULT, budget);
            case "fs.search": return this.#runPeerSearch(peer, (signal) =>
                searchFiles(request, {
                    assertAllowed: (p) => this.#assertAllowed(p),
                    ...(this.#options.fffHost ? { fffHost: this.#options.fffHost } : {}),
                    ...(this.#options.rgPath !== undefined ? { rgPath: this.#options.rgPath } : {}),
                    signal,
                    maxJsonBytes: budget,
                }),
            );
            case "fs.replace": return this.#runPeerSearch(peer, (signal) =>
                replaceInFiles(request, {
                    assertAllowed: (p) => this.#assertAllowed(p),
                    ...(this.#options.fffHost ? { fffHost: this.#options.fffHost } : {}),
                    ...(this.#options.onFileWritten ? { onFileWritten: this.#options.onFileWritten } : {}),
                    ...(this.#options.rgPath !== undefined ? { rgPath: this.#options.rgPath } : {}),
                    signal,
                    maxJsonBytes: budget,
                }),
            );
            case "git.status": return this.gitStatus(request.root, budget);
            case "fs.unwatch": {
                const watch = this.#watches.get(request.watch);
                if (!watch || watch.peer !== peer) throw new NodeError("not_found", `no watch ${request.watch}`);
                this.#endWatch(watch);
                return {};
            }
            case "fs.uploadStart": return this.uploadStart(peer, request.name, request.size, request.dir);
            case "fs.uploadChunk": return this.uploadChunk(this.#upload(peer, request.upload), request.offset, request.data);
            case "fs.uploadFinish": return this.uploadFinish(this.#upload(peer, request.upload), request.hash);
            case "fs.uploadCancel": {
                await this.#cancelUpload(this.#upload(peer, request.upload));
                return {};
            }
            default: throw new NodeError("unsupported", `unknown request ${(request as { type: string }).type}`);
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Reads and writes

    async readDir(path: string, maxJsonBytes?: number): Promise<{ entries: DirEntry[]; truncated: boolean }> {
        this.#assertAllowed(path);
        const info = await stat(path);
        if (!info.isDirectory()) throw new NodeError("not_a_directory", `${path} is not a directory`);
        const names = (await readdir(path)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
        let truncated = names.length > LIMITS.maxReadDirEntries;
        const slice = names.slice(0, LIMITS.maxReadDirEntries);
        const results = new Array<DirEntry | undefined>(slice.length);
        let cursor = 0;
        const concurrency = Math.min(READDIR_LSTAT_CONCURRENCY, slice.length);
        await Promise.all(
            Array.from({ length: concurrency }, async () => {
                while (cursor < slice.length) {
                    const idx = cursor++;
                    const name = slice[idx]!;
                    try {
                        const entry = await lstat(join(path, name));
                        const kind = entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other";
                        results[idx] = { name, kind, size: entry.size, mtimeMs: Math.floor(entry.mtimeMs) };
                    } catch { /* vanished while listing */ }
                }
            }),
        );
        const budget = maxJsonBytes ?? this.#budget();
        const envelopeBytes = utf8Length(
            JSON.stringify({ type: "reply", id: MAX_REPLY_ID_PLACEHOLDER, result: { entries: [], truncated: true } }),
        );
        const entries: DirEntry[] = [];
        let totalBytes = envelopeBytes;
        for (const entry of results) {
            if (!entry) continue;
            const itemBytes = utf8Length(JSON.stringify(entry)) + (entries.length > 0 ? 1 : 0);
            if (totalBytes + itemBytes > budget) {
                truncated = true;
                break;
            }
            totalBytes += itemBytes;
            entries.push(entry);
        }
        return { entries, truncated };
    }

    async read(path: string, maxJsonBytes?: number): Promise<{ encoding: Encoding; data: string; stat: Stat; realPath?: string }> {
        this.#assertAllowed(path);
        const info = await stat(path);
        if (info.isDirectory()) throw new NodeError("is_a_directory", `${path} is a directory`);
        if (info.size > LIMITS.maxReadBytes) throw new NodeError("too_large", `${path} is over ${LIMITS.maxReadBytes} bytes`);
        const content = await readFile(path);
        if (content.length > LIMITS.maxReadBytes) throw new NodeError("too_large", `${path} is over ${LIMITS.maxReadBytes} bytes`);
        const budget = maxJsonBytes ?? this.#budget();
        const encoded = encodeContent(content, path, budget);
        const realPath = await realpath(path).catch(() => path);
        const result = {
            ...encoded,
            stat: { size: content.length, mtimeMs: Math.floor(info.mtimeMs), ctimeMs: Math.floor(info.ctimeMs), hash: sha256(content) },
            ...(realPath !== path ? { realPath } : {}),
        };
        const replyBytes = utf8Length(JSON.stringify({ type: "reply", id: MAX_REPLY_ID_PLACEHOLDER, result }));
        if (replyBytes > budget) throw new NodeError("too_large", `${path} does not fit one frame`);
        return result;
    }

    /**
     * Ranged binary read (up to 384 KiB per chunk, files up to 20 MiB), optionally confined strictly inside `root`
     * (and when `webPage === true`, enforced against the web-page extension/dotfile/git-list allowlist).
     * Opens canonical `realPath` with `O_NOFOLLOW | O_NONBLOCK` so symlinks cannot escape `root` or `pathPolicy`
     * and FIFOs/devices never block the daemon.
     */
    async readBytes(
        path: string,
        offset: number,
        length?: number,
        root?: string,
        maxJsonBytes?: number,
        webPage?: boolean,
    ): Promise<{ data: string; offset: number; size: number; eof: boolean; stat: Stat }> {
        if (webPage && root === undefined) {
            throw new NodeError("invalid", "webPage requires root");
        }
        this.#assertAllowed(path);
        let realRoot: string | undefined;
        let rawRel: string | undefined;
        if (root !== undefined) {
            this.#assertAllowed(root);
            realRoot = await realpath(root);
            this.#assertAllowed(realRoot);
            const rootInfo = await stat(realRoot);
            if (!rootInfo.isDirectory()) throw new NodeError("not_a_directory", `${root} is not a directory`);
            if (webPage) {
                rawRel = checkWebPageRel(resolve(root), resolve(path), path, root);
            }
        }
        const realPath = await realpath(path);
        this.#assertAllowed(realPath);
        if (realRoot !== undefined) {
            if (webPage) {
                const realRel = checkWebPageRel(realRoot, realPath, path, root!);
                const checkPaths = rawRel && rawRel !== realRel ? [rawRel, realRel] : [realRel];
                const gitListed = await execGit(
                    ["--literal-pathspecs", "-C", realRoot, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...checkPaths],
                    { timeout: 5_000 },
                );
                if (gitListed.code === 0) {
                    const entries = new Set(gitListed.stdout.toString("utf8").split("\0").filter(Boolean));
                    if (!entries.has(realRel) || (rawRel && rawRel !== realRel && !entries.has(rawRel))) {
                        throw new NodeError("permission_denied", `${path} is not in git's file list for ${root}`);
                    }
                } else if (gitListed.code !== 128 && gitListed.errorCode !== "ENOENT") {
                    throw new NodeError("permission_denied", `${path} could not be verified against git's file list for ${root}`);
                }
            } else {
                const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
                if (realPath === realRoot || !realPath.startsWith(prefix)) {
                    throw new NodeError("outside_roots", `${path} is not inside ${root}`);
                }
            }
        }
        let handle;
        try {
            handle = await open(realPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ELOOP") throw new NodeError("outside_roots", `${path} changed to a symbolic link`);
            if (code === "EISDIR") throw new NodeError("io", `${path} is not a regular file`);
            throw error;
        }
        try {
            const info = await handle.stat();
            if (!info.isFile()) throw new NodeError("io", `${path} is not a regular file`);
            if (info.size > LATEX_LIMITS.fileBytes) {
                throw new NodeError("too_large", `${path} is over ${LATEX_LIMITS.fileBytes} bytes`);
            }
            const fileStat: Stat = {
                size: info.size,
                mtimeMs: Math.floor(info.mtimeMs),
                ctimeMs: Math.floor(info.ctimeMs),
            };
            if (offset >= info.size) {
                return { data: "", offset, size: info.size, eof: true, stat: fileStat };
            }
            const budget = maxJsonBytes ?? this.#budget();
            const budgetRawCap = Math.max(1, Math.floor((Math.max(0, budget - 512) * 3) / 4));
            const maxChunk = Math.min(length ?? LATEX_LIMITS.chunkBytes, LATEX_LIMITS.chunkBytes, budgetRawCap);
            const toRead = Math.min(maxChunk, info.size - offset);
            const buf = Buffer.allocUnsafe(toRead);
            let totalRead = 0;
            while (totalRead < toRead) {
                const { bytesRead } = await handle.read(buf, totalRead, toRead - totalRead, offset + totalRead);
                if (bytesRead === 0) break;
                totalRead += bytesRead;
            }
            const data = toBase64Url(buf.subarray(0, totalRead));
            const eof = totalRead === 0 || offset + totalRead >= info.size;
            return { data, offset, size: info.size, eof, stat: fileStat };
        } finally {
            await handle.close();
        }
    }

    /**
     * Writes `path` if it is still as `expected`. Writes of one real path run one after another: the check and the
     * rename are separate steps, so two at once would both pass the check and the later would drop the earlier.
     * A symbolic link stays a link: its target is written, if the path policy allows that place too.
     */
    async write(path: string, content: Buffer, expected: Expected, mode?: number): Promise<Stat> {
        this.#assertAllowed(path);
        const real = await writeTarget(path);
        this.#assertAllowed(real);
        const stat = await this.#inTurn(real, () => this.#write(real, content, expected, mode));
        try {
            this.#options.onFileWritten?.(path);
        } catch (error) {
            this.#options.log(`onFileWritten hook failed for ${path}: ${asNodeError(error).message}`);
        }
        return stat;
    }

    async #inTurn<T>(real: string, run: () => Promise<T>): Promise<T> {
        const turn = (this.#writes.get(real) ?? Promise.resolve()).then(run, run);
        this.#writes.set(real, turn);
        try { return await turn; }
        finally { if (this.#writes.get(real) === turn) this.#writes.delete(real); }
    }

    /**
     * The new content is complete beside the file before the last look at it, and between that look and the rename
     * this process does nothing else. A program that writes in those microseconds is still overwritten: no system call
     * replaces a file only if it is unchanged.
     */
    async #write(path: string, content: Buffer, expected: Expected, mode?: number): Promise<Stat> {
        // First without a trace in the directory, where most refusals end.
        const first = await this.#unchanged(path, expected);
        const keepMode = first ? Number(first.mode) & 0o7777 : mode ?? 0o644;
        const temporary = join(dirname(path), `.${basename(path)}.pika-${randomBytes(6).toString("hex")}.tmp`);
        try {
            await writeFile(temporary, content, { mode: keepMode, flag: "wx" });
            await chmod(temporary, keepMode);
            for (let looks = 1; ; looks++) {
                const seen = await this.#unchanged(path, expected);
                if (sameFile(seen, statSync(path, { bigint: true, throwIfNoEntry: false }))) break;
                if (looks === MAX_LOOKS) throw new NodeError("conflict", `${path} keeps changing`, await statOf(path, true));
            }
            renameSync(temporary, path);
        } catch (error) {
            await rm(temporary, { force: true });
            throw error;
        }
        const info = await stat(path);
        return { size: info.size, mtimeMs: Math.floor(info.mtimeMs), ctimeMs: Math.floor(info.ctimeMs), hash: sha256(content) };
    }

    /** What the file is, when it is as `expected`: undefined for one that is absent. Refuses the write otherwise. */
    async #unchanged(path: string, expected: Expected): Promise<BigIntStats | undefined> {
        // The stat comes first, so that a change while the content is read shows in the next one.
        const seen = statSync(path, { bigint: true, throwIfNoEntry: false });
        const current = await statOf(path, "hash" in expected);
        const matches = "absent" in expected ? current === undefined
            : current !== undefined && ("hash" in expected ? current.hash === expected.hash : current.mtimeMs === expected.mtimeMs && current.size === expected.size);
        if (matches) return seen;
        const full = current && !current.hash ? await statOf(path, true) : current;
        throw new NodeError("conflict", current ? `${path} changed` : `${path} does not exist`, full);
    }

    // -----------------------------------------------------------------------------------------------------------
    // Watches

    #peerWatchCount(peer: Peer): number {
        let count = this.#pendingWatchCounts.get(peer) ?? 0;
        for (const watch of this.#watches.values()) {
            if (watch.peer === peer) count++;
        }
        return count;
    }

    async watch(peer: Peer, path: string): Promise<string> {
        this.#assertAllowed(path);
        if (this.#disposed || peer.closed || this.#closedPeers.has(peer)) {
            throw new NodeError("exited", "peer closed or files service shut down");
        }
        if (this.#peerWatchCount(peer) >= LIMITS.maxWatchesPerChannel) {
            throw new NodeError("limit", `at most ${LIMITS.maxWatchesPerChannel} watches per channel`);
        }
        this.#pendingWatchCounts.set(peer, (this.#pendingWatchCounts.get(peer) ?? 0) + 1);
        let reserved = true;
        const releaseReservation = () => {
            if (!reserved) return;
            reserved = false;
            const next = (this.#pendingWatchCounts.get(peer) ?? 1) - 1;
            if (next <= 0) this.#pendingWatchCounts.delete(peer);
            else this.#pendingWatchCounts.set(peer, next);
        };
        try {
            const info = await (this.#options.statFn ?? stat)(path);
            if (this.#disposed || peer.closed || this.#closedPeers.has(peer)) {
                throw new NodeError("exited", "peer closed or files service shut down");
            }
            const id = randomBytes(9).toString("base64url");
            const watcher = (this.#options.watchFn ?? watchPath)(path, { persistent: false });
            if (this.#disposed || peer.closed || this.#closedPeers.has(peer)) {
                try { watcher.close(); } catch { /* ignore */ }
                throw new NodeError("exited", "peer closed or files service shut down");
            }
            const watch: Watch = { id, peer, path, file: !info.isDirectory(), watcher, timer: undefined, kind: undefined, needsRearm: false };
            this.#attach(watch, watcher);
            this.#watches.set(id, watch);
            releaseReservation();
            return id;
        } finally {
            releaseReservation();
        }
    }

    /**
     * A file watch follows its path, not its inode. kqueue and inotify watch the inode, so a file replaced by a rename
     * (as `fs.write` and most editors save) would go silent after its first event; the watch moves to the new file.
     */
    #arm(watch: Watch): void {
        const watcher = (this.#options.watchFn ?? watchPath)(watch.path, { persistent: false });
        watch.watcher = watcher;
        this.#attach(watch, watcher);
    }

    #attach(watch: Watch, watcher: FSWatcher): void {
        watcher.on("change", (event: string) => {
            if (watch.watcher !== watcher || !this.#watches.has(watch.id)) return;
            if (this.#disposed || watch.peer.closed || this.#closedPeers.has(watch.peer)) {
                this.#endWatch(watch);
                return;
            }
            watch.kind = watch.kind === "rename" || event === "rename" ? "rename" : "change";
            watch.timer ??= setTimeout(() => this.#fire(watch), timing.watchCoalesceMs);
            if (event === "rename" && watch.file) {
                if (existsSync(watch.path)) {
                    watcher.close();
                    try {
                        this.#arm(watch);
                        watch.needsRearm = false;
                    } catch {
                        // Gone momentarily between existsSync and watchPath; retry cleanly in #fire.
                        watch.needsRearm = true;
                    }
                } else {
                    // Transient ENOENT (unlink + recreate); re-arm in #fire if the file reappears.
                    watch.needsRearm = true;
                }
            }
        });
        watcher.on("error", () => {
            if (watch.watcher !== watcher || !this.#watches.has(watch.id)) return;
            this.#fire(watch, true);
        });
    }

    #fire(watch: Watch, failed = false): void {
        watch.timer = undefined;
        if (!this.#watches.has(watch.id)) return;
        if (this.#disposed || watch.peer.closed || this.#closedPeers.has(watch.peer)) {
            this.#endWatch(watch);
            return;
        }
        let gone = failed || !existsSync(watch.path);
        if (!gone && watch.file && watch.needsRearm) {
            try { watch.watcher.close(); } catch { /* ignore */ }
            try {
                this.#arm(watch);
                watch.needsRearm = false;
            } catch {
                gone = true;
            }
        }
        watch.peer.send({ type: "fs.changed", watch: watch.id, path: watch.path, kind: gone ? "gone" : watch.kind ?? "change" });
        watch.kind = undefined;
        if (gone) this.#endWatch(watch);
    }

    #endWatch(watch: Watch): void {
        this.#watches.delete(watch.id);
        if (watch.timer) {
            clearTimeout(watch.timer);
            watch.timer = undefined;
        }
        try { watch.watcher.close(); } catch { /* ignore */ }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Git

    /** Real path of `path`, or of its parent joined with its basename when a deleted file is absent. */
    async #resolveReal(path: string): Promise<string> {
        try { return await realpath(path); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            try { return join(await realpath(dirname(path)), basename(path)); }
            catch (inner) {
                if ((inner as NodeJS.ErrnoException).code === "ENOENT") throw new NodeError("not_found", `${path} does not exist`);
                throw inner;
            }
        }
    }

    /**
     * Real repository top level holding `dir`. `none` is reserved for git's definitive not-a-repository /
     * not-a-work-tree answers; timeouts, spawn failures, and unrecognized failures return `error` so callers never
     * mistake them for a non-Git path.
     */
    async #gitTop(dir: string): Promise<GitTopProbe> {
        const result = await execGit(["-c", "core.quotepath=false", "--no-optional-locks", "-C", dir, "rev-parse", "--show-toplevel"], { timeout: 5_000, maxBuffer: 64 * 1024 });
        if (result.timedOut || result.errorCode) {
            return { kind: "error", message: gitFailureMessage("git rev-parse --show-toplevel", result) };
        }
        if (result.code === 0) {
            const top = result.stdout.toString("utf8").trim();
            if (!top) return { kind: "error", message: "git rev-parse --show-toplevel returned no path" };
            try { return { kind: "repo", top: await realpath(top) }; }
            catch (error) { return { kind: "error", message: `git rev-parse --show-toplevel returned an unusable path: ${(error as Error).message}` }; }
        }
        const lower = result.stderr.toString("utf8").trim().toLowerCase();
        if (lower.includes("not a git repository") || lower.includes("this operation must be run in a work tree")) return { kind: "none" };
        return { kind: "error", message: gitFailureMessage("git rev-parse --show-toplevel", result) };
    }

    /**
     * Current `HEAD` commit of `top`. `none` is reserved for git's definitive unborn / unknown-revision answers; a
     * timeout, spawn failure, or unrecognized git failure returns `error` so drafts are never purged by accident.
     */
    async #gitHead(top: string): Promise<GitHeadProbe> {
        const result = await execGit(["-c", "core.quotepath=false", "--no-optional-locks", "-C", top, "rev-parse", "--verify", "HEAD"], { timeout: 5_000, maxBuffer: 4 * 1024 });
        if (result.timedOut || result.errorCode) {
            return { kind: "error", message: gitFailureMessage("git rev-parse HEAD", result) };
        }
        if (result.code === 0) {
            const sha = result.stdout.toString("utf8").trim().toLowerCase();
            if (!GIT_FULL_RE.test(sha)) return { kind: "error", message: "git rev-parse HEAD returned an invalid commit id" };
            return { kind: "commit", sha };
        }
        const lower = result.stderr.toString("utf8").trim().toLowerCase();
        if (
            lower.includes("ambiguous argument 'head'") || lower.includes("ambiguous argument \"head\"") ||
            lower.includes("needed a single revision") || lower.includes("unknown revision") || lower.includes("bad revision")
        ) return { kind: "none" };
        return { kind: "error", message: gitFailureMessage("git rev-parse HEAD", result) };
    }

    /** Repository top level and repo-relative path for a canonical file path. */
    async #gitRepoFor(real: string): Promise<GitRepoProbe> {
        const probe = await this.#gitTop(dirname(real));
        if (probe.kind !== "repo") return probe;
        const inside = relative(probe.top, real);
        if (!inside || inside === ".." || inside.startsWith(`..${sep}`)) throw new NodeError("outside_roots", `${real} is not inside ${probe.top}`);
        return { kind: "repo", top: probe.top, rel: inside.split(sep).join("/") };
    }

    /** Current `HEAD` plus, when asked, the SHA-256 of the file's blob at `HEAD` (for draft dedup). */
    async #draftHead(real: string, withBlob: boolean): Promise<DraftHead> {
        const probe = await this.#gitTop(dirname(real));
        if (probe.kind === "none") return { kind: "none" };
        if (probe.kind === "error") return { kind: "error", message: probe.message };
        const inside = relative(probe.top, real);
        if (!inside || inside === ".." || inside.startsWith(`..${sep}`)) {
            return { kind: "error", message: `${real} is not inside ${probe.top}` };
        }
        const head = await this.#gitHead(probe.top);
        if (head.kind !== "commit") return head;
        if (!withBlob) return { kind: "commit", sha: head.sha };
        const rel = inside.split(sep).join("/");
        const blob = await execGit(["-c", "core.quotepath=false", "--no-optional-locks", "-C", probe.top, "cat-file", "blob", `${head.sha}:${rel}`], {
            maxBuffer: LIMITS.maxDraftSnapshotBytes, timeout: 10_000,
        });
        if (blob.code === 0) return { kind: "commit", sha: head.sha, blobSha256: sha256(blob.stdout) };
        return { kind: "commit", sha: head.sha };
    }

    /**
     * A file's content at `HEAD` or in the index, for diffs, or at a historical commit (`commit`, with optional
     * `pathAtCommit` for a pre-rename path). The path's real path must lie inside its repository's real top level, so
     * a symlink cannot name another repository's file; a deleted file resolves through its parent.
     */
    async gitShow(
        path: string,
        ref: GitRef | undefined,
        maxJsonBytes?: number,
        commit?: { commit: string; pathAtCommit?: string },
    ): Promise<{ encoding: Encoding; data: string }> {
        this.#assertAllowed(path);
        let real: string;
        try { real = await realpath(path); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            real = join(await realpath(dirname(path)), basename(path));
        }
        this.#assertAllowed(real);
        const probe = await this.#gitTop(dirname(real));
        if (probe.kind === "none") throw new NodeError("not_found", `${path} is not in a git work tree`);
        if (probe.kind === "error") throw new NodeError("io", probe.message);
        const top = probe.top;
        let object: string;
        let labelRef: string;
        if (commit !== undefined) {
            if (!GIT_COMMIT_RE.test(commit.commit)) throw new NodeError("invalid", "invalid commit hash");
            const sha = commit.commit.toLowerCase();
            let rel: string;
            if (commit.pathAtCommit !== undefined) {
                rel = checkRepoRelPath(commit.pathAtCommit);
            } else {
                const inside = relative(top, real);
                if (!inside || inside === ".." || inside.startsWith(`..${sep}`)) throw new NodeError("outside_roots", `${path} is not inside ${top}`);
                rel = inside.split(sep).join("/");
            }
            object = `${sha}:${rel}`;
            labelRef = sha;
        } else {
            const resolvedRef = ref ?? "HEAD";
            const inside = relative(top, real);
            if (!inside || inside === ".." || inside.startsWith(`..${sep}`)) throw new NodeError("outside_roots", `${path} is not inside ${top}`);
            object = `${resolvedRef === "HEAD" ? "HEAD" : ""}:${inside.split(sep).join("/")}`;
            labelRef = resolvedRef;
        }
        const result = await execGit(["-c", "core.quotepath=false", "--no-optional-locks", "-C", top, "cat-file", "blob", object], { maxBuffer: LIMITS.maxReadBytes, timeout: 10_000 });
        if (result.errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new NodeError("too_large", `${path} at ${labelRef} is over ${LIMITS.maxReadBytes} bytes`);
        if (result.code !== 0) throw new NodeError("not_found", `${path} is not in ${labelRef}`);
        const budget = maxJsonBytes ?? this.#budget();
        const encoded = encodeContent(result.stdout, `${path} at ${labelRef}`, budget);
        const replyBytes = utf8Length(JSON.stringify({ type: "reply", id: MAX_REPLY_ID_PLACEHOLDER, result: encoded }));
        if (replyBytes > budget) throw new NodeError("too_large", `${path} at ${labelRef} does not fit one frame`);
        return encoded;
    }

    /**
     * Read-only Git history for a file: `git log --follow` with NUL-delimited output, pinned to the cursor's starting
     * `HEAD` and read without optional locks so it never touches the user's index, refs, or branches. A path outside a
     * work tree, an unborn repository, or an untracked file answers a clean empty result.
     */
    async gitLog(path: string, cursor?: string, limit?: number): Promise<GitLogResult> {
        this.#assertAllowed(path);
        const requested = typeof limit === "number" && Number.isFinite(limit) ? Math.trunc(limit) : GIT_LOG_DEFAULT_LIMIT;
        const cap = Math.min(Math.max(requested, 1), LIMITS.maxGitLogLimit);
        let pinnedHead: string | undefined;
        let offset = 0;
        if (cursor !== undefined) {
            const parsed = parseGitLogCursor(cursor);
            if (!parsed) throw new NodeError("invalid", "invalid history cursor");
            if (parsed.offset > GIT_LOG_MAX_OFFSET) throw new NodeError("invalid", "invalid history cursor");
            pinnedHead = parsed.headCommit;
            offset = parsed.offset;
        }
        const real = await this.#resolveReal(path);
        this.#assertAllowed(real);
        let info;
        try { info = await stat(real); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (info?.isDirectory()) throw new NodeError("is_a_directory", `${path} is a directory`);
        const repo = await this.#gitRepoFor(real);
        if (repo.kind === "error") throw new NodeError("io", repo.message);
        if (repo.kind === "none") {
            if (!info) throw new NodeError("not_found", `${path} does not exist`);
            return { ok: true, inRepo: false, headCommit: null, entries: [] };
        }
        const rel = repo.rel;
        const head = await this.#gitHead(repo.top);
        if (head.kind === "error") throw new NodeError("io", head.message);
        const headCommit = head.kind === "commit" ? head.sha : null;
        const startCommit = pinnedHead ?? headCommit;
        if (!startCommit) return { ok: true, inRepo: true, headCommit, entries: [] };
        const parser = createGitLogParser({ offset, limit: cap, fallbackPath: rel });
        const result = await streamGitNul(
            [
                "-c", "core.quotepath=false", "--no-optional-locks", "--literal-pathspecs", "-C", repo.top, "log", "--follow",
                "--format=%x1e%H%x00%ct%x00%an%x00%s", "--name-status", "-z",
                startCommit, "--", rel,
            ],
            { timeoutMs: 10_000, maxBytes: MAX_STREAM_GIT_LOG_BYTES, onRecord: record => parser.feed(record) },
        );
        if (result.error && !result.stoppedEarly) throw result.error;
        if (result.exceededMaxBytes) throw new NodeError("too_large", `git log in ${repo.top} printed over ${Math.round(MAX_STREAM_GIT_LOG_BYTES / (1024 * 1024))} MiB`);
        if (result.timedOut) throw new NodeError("io", `git log in ${repo.top} timed out`);
        if (!result.stoppedEarly && result.code !== 0) {
            if (cursor !== undefined) throw new NodeError("invalid", "history cursor is not valid in this repository");
            throw new NodeError("io", `git log in ${repo.top} failed: ${result.stderr.trim() || result.error?.message || (result.code === null ? "git did not run" : `git exited with ${result.code}`)}`);
        }
        const parsed = parser.finish();
        const nextOffset = offset + cap;
        return {
            ok: true,
            inRepo: true,
            headCommit,
            entries: parsed.entries,
            ...(parsed.hasMore && nextOffset <= GIT_LOG_MAX_OFFSET ? { nextCursor: formatGitLogCursor(startCommit, nextOffset) } : {}),
        };
    }

    // -----------------------------------------------------------------------------------------------------------
    // Ephemeral post-HEAD draft snapshots

    async draftList(path: string): Promise<DraftListResult> {
        this.#assertAllowed(path);
        const real = await this.#resolveReal(path);
        this.#assertAllowed(real);
        let info;
        try { info = await stat(real); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (info?.isDirectory()) throw new NodeError("is_a_directory", `${path} is a directory`);
        return this.#drafts.list(real);
    }

    async draftSnapshot(path: string, content?: string, summary?: string, actor?: string, maxReplyBytes?: number): Promise<DraftSnapshotResult> {
        this.#assertAllowed(path);
        const real = await this.#resolveReal(path);
        this.#assertAllowed(real);
        let info;
        try { info = await stat(real); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (info?.isDirectory()) throw new NodeError("is_a_directory", `${path} is a directory`);
        let bytes: Buffer;
        if (content !== undefined) {
            bytes = Buffer.from(content, "utf8");
        } else {
            if (!info) throw new NodeError("not_found", `${path} does not exist`);
            if (info.size > LIMITS.maxDraftSnapshotBytes) throw new NodeError("too_large", `${path} is over ${LIMITS.maxDraftSnapshotBytes} bytes`);
            bytes = await readFile(real);
        }
        if (bytes.length > LIMITS.maxDraftSnapshotBytes) throw new NodeError("too_large", `${path} is over ${LIMITS.maxDraftSnapshotBytes} bytes`);
        if (!isText(bytes)) throw new NodeError("invalid", `${path} is not a UTF-8 text file`);
        return this.#drafts.snapshot(real, bytes, summary, actor, maxReplyBytes ?? this.#budget());
    }

    async draftRead(path: string, draftId: string, maxReplyBytes?: number): Promise<DraftReadResult> {
        this.#assertAllowed(path);
        if (!DRAFT_ID_RE.test(draftId)) throw new NodeError("invalid", "invalid draft id");
        const real = await this.#resolveReal(path);
        this.#assertAllowed(real);
        return this.#drafts.read(real, draftId, maxReplyBytes ?? this.#budget());
    }

    /**
     * The status of the work tree holding `root`: `git status --porcelain=v2 -z --branch --untracked-files=all`, run
     * without optional locks so polling it never holds `index.lock` against the user's own git, and capped.
     */
    async gitStatus(root: string, maxJsonBytes?: number): Promise<GitStatus> {
        this.#assertAllowed(root);
        const info = await stat(root);
        if (!info.isDirectory()) throw new NodeError("not_a_directory", `${root} is not a directory`);
        const top = await gitTopLevel(root);
        const budget = maxJsonBytes ?? this.#budget();
        const envelopeBytes = utf8Length(
            JSON.stringify({ type: "reply", id: MAX_REPLY_ID_PLACEHOLDER, result: { top, entries: [], truncated: true } }),
        );
        const entriesByteBudget = Math.min(LIMITS.maxListBytes, Math.max(0, budget - envelopeBytes));
        const state: GitStatusParseState = { entries: [], bytes: 0, truncated: false };
        const filterArgs = await configuredFilterArgs(top);
        const result = await streamGitNul(
            [...filterArgs, "--no-optional-locks", "-C", top, "status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"],
            {
                timeoutMs: 10_000,
                maxBytes: MAX_STREAM_GIT_STATUS_BYTES,
                onRecord: (record) => feedGitStatusRecord(state, record, LIMITS.maxStatusEntries, entriesByteBudget),
            },
        );
        if (result.error && !result.stoppedEarly) throw result.error;
        if (result.exceededMaxBytes) throw new NodeError("too_large", `git status in ${top} printed over ${Math.round(MAX_STREAM_GIT_STATUS_BYTES / (1024 * 1024))} MiB`);
        if (!result.stoppedEarly && (result.timedOut || result.code !== 0)) {
            throw new NodeError("io", `git status in ${top} failed: ${result.stderr.trim() || result.error?.message || (result.code === null ? "git did not run or timed out" : `git exited with ${result.code}`)}`);
        }
        if (!result.stoppedEarly && state.pendingRename) throw badGitStatusRecord(state.pendingRename.rawRecord);
        return { top, ...(state.branch ? { branch: state.branch } : state.oid ? { head: state.oid } : {}), entries: state.entries, truncated: state.truncated };
    }

    // -----------------------------------------------------------------------------------------------------------
    // Listing (quick open)

    /**
     * The files under `root`, relative to it, for a fuzzy finder: `git ls-files` (tracked and untracked, without
     * ignored files) when `root` is in a work tree, else a breadth-first walk that skips `.git` and `node_modules`.
     * Cut at `limit` paths or serialized JSON budget (`<= min(maxListBytes, 700 KiB)`), whichever comes first.
     */
    async list(root: string, limit: number, maxJsonBytes?: number): Promise<{ paths: string[]; truncated: boolean; source: "git" | "walk"; realRoot: string }> {
        this.#assertAllowed(root);
        const realRoot = await realpath(root);
        this.#assertAllowed(realRoot);
        const info = await stat(realRoot);
        if (!info.isDirectory()) throw new NodeError("not_a_directory", `${root} is not a directory`);
        const cap = Math.min(limit, LIMITS.maxListEntries);
        const budget = maxJsonBytes ?? this.#budget();
        const envelopeBytes = utf8Length(
            JSON.stringify({ type: "reply", id: MAX_REPLY_ID_PLACEHOLDER, result: { paths: [], truncated: true, source: "walk", realRoot } }),
        );
        const listBudget = Math.min(LIMITS.maxListBytes, Math.max(0, budget - envelopeBytes));
        const paths: string[] = [];
        let bytes = 0;
        /** False once the list is full. */
        const add = (path: string): boolean => {
            const size = utf8Length(JSON.stringify(path)) + (paths.length > 0 ? 1 : 0);
            if (paths.length >= cap || bytes + size > listBudget) return false;
            paths.push(path);
            bytes += size;
            return true;
        };
        const collected = new Set<string>();
        let streamTruncated = false;
        const filterArgs = await configuredFilterArgs(realRoot);
        const listed = await streamGitNul(
            [...filterArgs, "-C", realRoot, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
            {
                timeoutMs: 10_000,
                maxBytes: MAX_STREAM_GIT_LIST_BYTES,
                onRecord: (path) => {
                    if (!path) return true;
                    if (collected.size >= MAX_STREAM_GIT_LIST_PATHS) {
                        streamTruncated = true;
                        return false;
                    }
                    collected.add(path);
                    return true;
                },
            },
        );
        if (listed.exceededMaxBytes) streamTruncated = true;
        if ((listed.code === 0 && !listed.timedOut) || listed.stoppedEarly || listed.exceededMaxBytes) {
            let truncated = streamTruncated;
            const sorted = [...collected].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
            for (const path of sorted) {
                if (!add(path)) { truncated = true; break; }
            }
            return { paths, truncated, source: "git", realRoot };
        }
        const started = Date.now();
        const queue = [""];
        let queueHead = 0;
        let dirs = 0;
        while (queueHead < queue.length) {
            if (dirs++ >= WALK_DIRS || Date.now() - started > WALK_MS) return { paths, truncated: true, source: "walk", realRoot };
            const dir = queue[queueHead++]!;
            let entries;
            try { entries = await readdir(dir ? join(realRoot, dir) : realRoot, { withFileTypes: true }); }
            catch { continue; }
            entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
            for (const entry of entries) {
                const path = dir ? `${dir}/${entry.name}` : entry.name;
                // Symlinked directories are listed, not followed, so a link loop cannot hold the walk.
                if (entry.isDirectory()) { if (!WALK_SKIP.has(entry.name)) queue.push(path); }
                else if ((entry.isFile() || entry.isSymbolicLink()) && !add(path)) return { paths, truncated: true, source: "walk", realRoot };
            }
        }
        return { paths, truncated: false, source: "walk", realRoot };
    }

    // -----------------------------------------------------------------------------------------------------------
    // Uploads

    #upload(peer: Peer, id: string): Upload {
        const upload = this.#uploads.get(id);
        if (!upload || upload.peer !== peer) throw new NodeError("not_found", `no upload ${id}`);
        upload.idle.refresh();
        return upload;
    }

    async uploadStart(peer: Peer, name: string, size: number, dir?: string): Promise<{ upload: string; path: string }> {
        if (this.#uploads.size >= 64) throw new NodeError("limit", "too many uploads in progress");
        const target = dir ?? join(this.#options.uploads, day(new Date()));
        this.#assertAllowed(target);
        await mkdir(target, { recursive: true, mode: 0o700 });
        const extension = extname(name);
        const stem = extension ? name.slice(0, -extension.length) : name;
        const id = randomBytes(9).toString("base64url");
        for (let n = 1; n < 1_000; n++) {
            const path = join(target, n === 1 ? name : `${stem} (${n})${extension}`);
            try { await writeFile(path, "", { flag: "wx", mode: 0o600 }); }
            catch (error) {
                if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
                throw error;
            }
            const partial = join(target, `.${basename(path)}.${id}.part`);
            await writeFile(partial, "", { flag: "wx", mode: 0o600 });
            const upload: Upload = { id, peer, path, partial, size, received: 0, hash: createHash("sha256"), idle: setTimeout(() => void this.#cancelUpload(upload), timing.uploadIdleMs) };
            upload.idle.unref();
            this.#uploads.set(id, upload);
            return { upload: id, path };
        }
        throw new NodeError("exists", `too many files named like ${name}`);
    }

    async uploadChunk(upload: Upload, offset: number, data: string): Promise<{ received: number }> {
        if (offset !== upload.received) throw new NodeError("invalid", `offset ${offset} is not ${upload.received}`);
        const bytes = Buffer.from(fromBase64Url(data)!);
        if (upload.received + bytes.length > upload.size) throw new NodeError("too_large", "more data than the announced size");
        upload.received += bytes.length;
        upload.hash.update(bytes);
        const handle = await open(upload.partial, "a");
        try { await handle.write(bytes); }
        finally { await handle.close(); }
        return { received: upload.received };
    }

    async uploadFinish(upload: Upload, hash: string): Promise<{ path: string; stat: Stat }> {
        if (upload.received !== upload.size) throw new NodeError("invalid", `received ${upload.received} of ${upload.size} bytes`);
        const digest = upload.hash.digest("hex");
        if (digest !== hash) {
            await this.#cancelUpload(upload);
            throw new NodeError("conflict", "the upload's SHA-256 does not match");
        }
        this.#uploads.delete(upload.id);
        clearTimeout(upload.idle);
        await rename(upload.partial, upload.path);
        const info = await stat(upload.path);
        return { path: upload.path, stat: { size: info.size, mtimeMs: Math.floor(info.mtimeMs), hash: digest } };
    }

    async #cancelUpload(upload: Upload): Promise<void> {
        if (!this.#uploads.delete(upload.id)) return;
        clearTimeout(upload.idle);
        try {
            await rm(upload.partial, { force: true });
            await rm(upload.path, { force: true });
        } catch (error) { this.#options.log(`upload ${upload.id}: cleanup failed: ${asNodeError(error).message}`); }
    }

    async #runPeerSearch<T>(peer: Peer, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
        let active = this.#searches.get(peer);
        if (!active) {
            active = new Set();
            this.#searches.set(peer, active);
        }
        if (active.size >= 8) throw new NodeError("busy", "too many concurrent searches");
        const controller = new AbortController();
        active.add(controller);
        try {
            return await run(controller.signal);
        } finally {
            active.delete(controller);
            if (active.size === 0) this.#searches.delete(peer);
        }
    }

    /** A channel closed: its watches end and its uploads are deleted. */
    closePeer(peer: Peer): void {
        this.#closedPeers.add(peer);
        const active = this.#searches.get(peer);
        if (active) {
            for (const ctrl of active) ctrl.abort();
            this.#searches.delete(peer);
        }
        for (const watch of [...this.#watches.values()]) if (watch.peer === peer) this.#endWatch(watch);
        for (const upload of [...this.#uploads.values()]) if (upload.peer === peer) void this.#cancelUpload(upload);
    }

    shutdown(): void {
        this.#disposed = true;
        for (const active of this.#searches.values()) {
            for (const ctrl of active) ctrl.abort();
        }
        this.#searches.clear();
        for (const watch of [...this.#watches.values()]) this.#endWatch(watch);
        for (const upload of [...this.#uploads.values()]) void this.#cancelUpload(upload);
    }
}
