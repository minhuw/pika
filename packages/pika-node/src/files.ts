/**
 * Files (NODE.md §4 "Files"): directory listings, reads, writes if unchanged,
 * watches, and uploads. Paths are absolute and not limited to the roots: an allowed client already has a shell.
 */
import { createHash, randomBytes, type Hash } from "node:crypto";
import { existsSync, watch as watchPath, type FSWatcher } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { execGit } from "./checkouts.ts";
import type { Peer } from "./daemon.ts";
import { asNodeError, NodeError } from "./errors.ts";
import { assertAllowedNodePath, type PathPolicyOptions } from "./store.ts";
import {
    fromBase64Url, LIMITS, timing, toBase64Url, utf8Length,
    type DirEntry, type Encoding, type Expected, type GitStatus, type GitStatusEntry, type Request, type Stat,
} from "@pika/protocol/protocol";

interface Watch { id: string; peer: Peer; path: string; file: boolean; watcher: FSWatcher; timer: NodeJS.Timeout | undefined; kind: "change" | "rename" | undefined }
interface Upload { id: string; peer: Peer; path: string; partial: string; size: number; received: number; hash: Hash; idle: NodeJS.Timeout }

export interface FilesOptions {
    /** Default upload directory parent (`~/.pika-node/uploads`). */
    uploads: string;
    /** Node home directory protected by RFC-004 §3.2 path deny policy (except `uploads`). */
    nodeHome?: string;
    /** User home directory whose `.pi/agent` is protected by RFC-004 §3.2 path deny policy. */
    userHome?: string;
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

function decode(encoding: Encoding, data: string): Buffer {
    if (encoding === "utf8") return Buffer.from(data, "utf8");
    const bytes = fromBase64Url(data);
    if (!bytes) throw new NodeError("invalid", "data is not base64url");
    return Buffer.from(bytes);
}

function isText(data: Buffer): boolean {
    if (data.includes(0)) return false;
    try { new TextDecoder("utf-8", { fatal: true }).decode(data); return true; }
    catch { return false; }
}

function encodeContent(content: Buffer, label: string): { encoding: Encoding; data: string } {
    const text = isText(content);
    const data = text ? content.toString("utf8") : toBase64Url(content);
    if (utf8Length(JSON.stringify(data)) + 1_024 > LIMITS.maxRecordBytes) throw new NodeError("too_large", `${label} does not fit one record`);
    return { encoding: text ? "utf8" : "base64", data };
}

async function gitTopLevel(dir: string, subject = dir): Promise<string> {
    const result = await execGit(["-C", dir, "rev-parse", "--show-toplevel"], { timeout: 5_000 });
    if (result.code !== 0) throw new NodeError("not_found", `${subject} is not in a git work tree`);
    try { return await realpath(result.stdout.toString("utf8").trim()); }
    catch { throw new NodeError("not_found", `${subject} is not in a git work tree`); }
}

/** `fs.list` without a `limit`. */
const LIST_DEFAULT = 20_000;
/** Directories a walk never enters: git's own, and dependency trees no one opens by name. */
const WALK_SKIP = new Set([".git", "node_modules"]);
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

/**
 * Parses `git status --porcelain=v2 -z --branch` (paths relative to the top level). Ordinary (`1`), renamed or copied
 * (`2`, whose source is the next NUL-separated field), unmerged (`u`), and untracked (`?`) records become entries, in
 * git's order: tracked changes first. Stops at `cap` entries or `maxListBytes` of them and says `truncated`. Output it
 * does not understand throws, rather than showing a wrong status.
 */
export function parseGitStatus(text: string, cap: number = LIMITS.maxStatusEntries): { branch?: string; entries: GitStatusEntry[]; truncated: boolean } {
    const records = text.split("\0");
    if (records.at(-1) === "") records.pop();
    let branch: string | undefined;
    const entries: GitStatusEntry[] = [];
    let bytes = 0;
    const bad = (record: string) => new NodeError("io", `unexpected git status record: ${JSON.stringify(record.slice(0, 80))}`);
    for (let i = 0; i < records.length; i++) {
        const record = records[i]!;
        let entry: GitStatusEntry;
        if (record.startsWith("# ")) {
            if (record.startsWith("# branch.head ")) {
                const head = record.slice("# branch.head ".length);
                branch = head === "(detached)" ? undefined : head;
            }
            continue;
        } else if (record.startsWith("? ")) {
            entry = { path: record.slice(2), x: "?", y: "?" };
        } else if (record.startsWith("! ")) {
            continue;
        } else {
            const kind = record[0];
            // 1 XY sub mH mI mW hH hI path | 2 XY sub mH mI mW hH hI Xscore path | u XY sub m1 m2 m3 mW h1 h2 h3 path
            const parts = kind === "1" ? fieldsOf(record, 8) : kind === "2" ? fieldsOf(record, 9) : kind === "u" ? fieldsOf(record, 10) : undefined;
            const xy = parts?.[1];
            if (!parts || !xy || xy.length !== 2 || !STATUS_CHAR.test(xy[0]!) || !STATUS_CHAR.test(xy[1]!) || !parts.at(-1)) throw bad(record);
            entry = { path: parts.at(-1)!, x: xy[0]!, y: xy[1]! };
            if (kind === "2") {
                const from = records[++i];
                if (!from) throw bad(record);
                entry.from = from;
            }
            if (kind === "u") entry.conflict = true;
            else entry.indexHash = parts[7]!;
            if (parts[2]!.startsWith("S")) entry.submodule = true;
        }
        const size = utf8Length(JSON.stringify(entry)) + 1;
        if (entries.length >= cap || bytes + size > LIMITS.maxListBytes) return { ...(branch ? { branch } : {}), entries, truncated: true };
        entries.push(entry);
        bytes += size;
    }
    return { ...(branch ? { branch } : {}), entries, truncated: false };
}

const day = (now: Date): string => `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

export class Files {
    #options: FilesOptions;
    #watches = new Map<string, Watch>();
    #uploads = new Map<string, Upload>();

    constructor(options: FilesOptions) { this.#options = options; }

    #assertAllowed(path: string): void {
        if (!this.#options.nodeHome) return;
        const policy: PathPolicyOptions = {
            nodeHome: this.#options.nodeHome,
            uploadsDir: this.#options.uploads,
            ...(this.#options.userHome ? { userHome: this.#options.userHome } : {}),
        };
        assertAllowedNodePath(path, policy);
    }

    async request(peer: Peer, request: Request): Promise<object> {
        switch (request.type) {
            case "fs.readDir": return this.readDir(request.path);
            case "fs.read": return this.read(request.path);
            case "fs.write": return { stat: await this.write(request.path, decode(request.encoding, request.data), request.expected, request.mode) };
            case "fs.watch": return { watch: await this.watch(peer, request.path) };
            case "fs.gitShow": return this.gitShow(request.path, request.ref);
            case "fs.list": return this.list(request.root, request.limit ?? LIST_DEFAULT);
            case "git.status": return this.gitStatus(request.root);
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

    async readDir(path: string): Promise<{ entries: DirEntry[]; truncated: boolean }> {
        this.#assertAllowed(path);
        const info = await stat(path);
        if (!info.isDirectory()) throw new NodeError("not_a_directory", `${path} is not a directory`);
        const names = (await readdir(path)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
        const truncated = names.length > LIMITS.maxReadDirEntries;
        const entries: DirEntry[] = [];
        for (const name of names.slice(0, LIMITS.maxReadDirEntries)) {
            try {
                const entry = await lstat(join(path, name));
                const kind = entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other";
                entries.push({ name, kind, size: entry.size, mtimeMs: Math.floor(entry.mtimeMs) });
            } catch { /* vanished while listing */ }
        }
        return { entries, truncated };
    }

    async read(path: string): Promise<{ encoding: Encoding; data: string; stat: Stat }> {
        this.#assertAllowed(path);
        const info = await stat(path);
        if (info.isDirectory()) throw new NodeError("is_a_directory", `${path} is a directory`);
        if (info.size > LIMITS.maxReadBytes) throw new NodeError("too_large", `${path} is over ${LIMITS.maxReadBytes} bytes`);
        const content = await readFile(path);
        if (content.length > LIMITS.maxReadBytes) throw new NodeError("too_large", `${path} is over ${LIMITS.maxReadBytes} bytes`);
        return { ...encodeContent(content, path), stat: { size: content.length, mtimeMs: Math.floor(info.mtimeMs), hash: sha256(content) } };
    }

    async write(path: string, content: Buffer, expected: Expected, mode?: number): Promise<Stat> {
        this.#assertAllowed(path);
        const current = await statOf(path, "hash" in expected);
        const matches = "absent" in expected ? current === undefined
            : current !== undefined && ("hash" in expected ? current.hash === expected.hash : current.mtimeMs === expected.mtimeMs && current.size === expected.size);
        if (!matches) {
            const full = current && !current.hash ? await statOf(path, true) : current;
            throw new NodeError("conflict", current ? `${path} changed` : `${path} does not exist`, full);
        }
        const keepMode = current ? (await stat(path)).mode & 0o7777 : mode ?? 0o644;
        const temporary = join(dirname(path), `.${basename(path)}.pika-${randomBytes(6).toString("hex")}.tmp`);
        try {
            await writeFile(temporary, content, { mode: keepMode, flag: "wx" });
            await chmod(temporary, keepMode);
            await rename(temporary, path);
        } catch (error) {
            await rm(temporary, { force: true });
            throw error;
        }
        const info = await stat(path);
        return { size: info.size, mtimeMs: Math.floor(info.mtimeMs), hash: sha256(content) };
    }

    // -----------------------------------------------------------------------------------------------------------
    // Watches

    async watch(peer: Peer, path: string): Promise<string> {
        this.#assertAllowed(path);
        if ([...this.#watches.values()].filter(watch => watch.peer === peer).length >= LIMITS.maxWatchesPerChannel) {
            throw new NodeError("limit", `at most ${LIMITS.maxWatchesPerChannel} watches per channel`);
        }
        const info = await stat(path);
        const id = randomBytes(9).toString("base64url");
        const watcher = watchPath(path, { persistent: false });
        const watch: Watch = { id, peer, path, file: !info.isDirectory(), watcher, timer: undefined, kind: undefined };
        this.#attach(watch, watcher);
        this.#watches.set(id, watch);
        return id;
    }

    /**
     * A file watch follows its path, not its inode. kqueue and inotify watch the inode, so a file replaced by a rename
     * (as `fs.write` and most editors save) would go silent after its first event; the watch moves to the new file.
     */
    #arm(watch: Watch): void {
        const watcher = watchPath(watch.path, { persistent: false });
        watch.watcher = watcher;
        this.#attach(watch, watcher);
    }

    #attach(watch: Watch, watcher: FSWatcher): void {
        watcher.on("change", (event: string) => {
            watch.kind = watch.kind === "rename" || event === "rename" ? "rename" : "change";
            watch.timer ??= setTimeout(() => this.#fire(watch), timing.watchCoalesceMs);
            if (event === "rename" && watch.file && watch.watcher === watcher && existsSync(watch.path)) {
                watcher.close();
                try { this.#arm(watch); }
                catch { /* gone again: the timer reports it */ }
            }
        });
        watcher.on("error", () => this.#fire(watch, true));
    }

    #fire(watch: Watch, failed = false): void {
        watch.timer = undefined;
        if (!this.#watches.has(watch.id)) return;
        const gone = failed || !existsSync(watch.path);
        watch.peer.send({ type: "fs.changed", watch: watch.id, path: watch.path, kind: gone ? "gone" : watch.kind ?? "change" });
        watch.kind = undefined;
        if (gone) this.#endWatch(watch);
    }

    #endWatch(watch: Watch): void {
        this.#watches.delete(watch.id);
        if (watch.timer) clearTimeout(watch.timer);
        watch.watcher.close();
    }

    // -----------------------------------------------------------------------------------------------------------
    // Git

    /**
     * A file's content at `HEAD` or in the index, for diffs. The path's real path must lie inside its repository's real
     * top level, so a symlink cannot name another repository's file; a deleted file resolves through its parent.
     */
    async gitShow(path: string, ref: "HEAD" | "index"): Promise<{ encoding: Encoding; data: string }> {
        this.#assertAllowed(path);
        let real: string;
        try { real = await realpath(path); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            real = join(await realpath(dirname(path)), basename(path));
        }
        const top = await gitTopLevel(dirname(real), path);
        const inside = relative(top, real);
        if (!inside || inside === ".." || inside.startsWith(`..${sep}`)) throw new NodeError("outside_roots", `${path} is not inside ${top}`);
        const object = `${ref === "HEAD" ? "HEAD" : ""}:${inside.split(sep).join("/")}`;
        const result = await execGit(["-C", top, "cat-file", "blob", object], { maxBuffer: LIMITS.maxReadBytes, timeout: 10_000 });
        if (result.errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new NodeError("too_large", `${path} at ${ref} is over ${LIMITS.maxReadBytes} bytes`);
        if (result.code !== 0) throw new NodeError("not_found", `${path} is not in ${ref}`);
        return encodeContent(result.stdout, `${path} at ${ref}`);
    }

    /**
     * The status of the work tree holding `root`: `git status --porcelain=v2 -z --branch --untracked-files=all`, run
     * without optional locks so polling it never holds `index.lock` against the user's own git, and capped.
     */
    async gitStatus(root: string): Promise<GitStatus> {
        this.#assertAllowed(root);
        const info = await stat(root);
        if (!info.isDirectory()) throw new NodeError("not_a_directory", `${root} is not a directory`);
        const top = await gitTopLevel(root);
        const result = await execGit(["--no-optional-locks", "-C", top, "status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"], {
            maxBuffer: 64 * 1024 * 1024, timeout: 10_000,
        });
        if (result.errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new NodeError("too_large", `git status in ${top} printed over 64 MiB`);
        if (result.code !== 0) {
            throw new NodeError("io", `git status in ${top} failed: ${result.stderr.toString("utf8").trim() || result.message || (result.code === null ? "git did not run or timed out" : `git exited with ${result.code}`)}`);
        }
        return { top, ...parseGitStatus(result.stdout.toString("utf8")) };
    }

    // -----------------------------------------------------------------------------------------------------------
    // Listing (quick open)

    /**
     * The files under `root`, relative to it, for a fuzzy finder: `git ls-files` (tracked and untracked, without
     * ignored files) when `root` is in a work tree, else a breadth-first walk that skips `.git` and `node_modules`.
     * Cut at `limit` paths or `maxListBytes` of them, whichever comes first, so the reply fits one record.
     */
    async list(root: string, limit: number): Promise<{ paths: string[]; truncated: boolean; source: "git" | "walk" }> {
        this.#assertAllowed(root);
        const info = await stat(root);
        if (!info.isDirectory()) throw new NodeError("not_a_directory", `${root} is not a directory`);
        const cap = Math.min(limit, LIMITS.maxListEntries);
        const paths: string[] = [];
        let bytes = 0;
        /** False once the list is full. */
        const add = (path: string): boolean => {
            const size = utf8Length(path) + 3;
            if (paths.length >= cap || bytes + size > LIMITS.maxListBytes) return false;
            paths.push(path);
            bytes += size;
            return true;
        };
        const listed = await execGit(["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
            maxBuffer: 64 * 1024 * 1024, timeout: 10_000,
        });
        if (listed.code === 0) {
            let truncated = false;
            let last = "";
            // Tracked files come before untracked ones; sorted, a file --cached lists once per merge stage is adjacent.
            for (const path of listed.stdout.toString("utf8").split("\0").sort((a, b) => a < b ? -1 : a > b ? 1 : 0)) {
                if (!path || path === last) continue;
                last = path;
                if (!add(path)) { truncated = true; break; }
            }
            return { paths, truncated, source: "git" };
        }
        const started = Date.now();
        const queue = [""];
        let dirs = 0;
        while (queue.length > 0) {
            if (dirs++ >= WALK_DIRS || Date.now() - started > WALK_MS) return { paths, truncated: true, source: "walk" };
            const dir = queue.shift()!;
            let entries;
            try { entries = await readdir(dir ? join(root, dir) : root, { withFileTypes: true }); }
            catch { continue; }
            entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
            for (const entry of entries) {
                const path = dir ? `${dir}/${entry.name}` : entry.name;
                // Symlinked directories are listed, not followed, so a link loop cannot hold the walk.
                if (entry.isDirectory()) { if (!WALK_SKIP.has(entry.name)) queue.push(path); }
                else if ((entry.isFile() || entry.isSymbolicLink()) && !add(path)) return { paths, truncated: true, source: "walk" };
            }
        }
        return { paths, truncated: false, source: "walk" };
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

    /** A channel closed: its watches end and its uploads are deleted. */
    closePeer(peer: Peer): void {
        for (const watch of [...this.#watches.values()]) if (watch.peer === peer) this.#endWatch(watch);
        for (const upload of [...this.#uploads.values()]) if (upload.peer === peer) void this.#cancelUpload(upload);
    }

    shutdown(): void {
        for (const watch of [...this.#watches.values()]) this.#endWatch(watch);
        for (const upload of [...this.#uploads.values()]) void this.#cancelUpload(upload);
    }
}
