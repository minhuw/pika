/** Runs one confined process to its end, or stops it when it takes too long, too much memory, or prints too much. */
import { execFile, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import type { Launch } from "./confine.ts";

export type StopReason = "timeout" | "memory" | "output" | "cancelled" | "unmeasured" | "caller";

export interface RunResult {
    code: number | null;
    signal: NodeJS.Signals | null;
    /** Set when the process did not end by itself. */
    stopped?: StopReason;
    /** Standard output and error in the order they came, cut at `maxOutputBytes`. */
    output: string;
    milliseconds: number;
}

export interface RunOptions {
    timeoutMs: number;
    memoryBytes: number;
    maxOutputBytes: number;
    signal?: AbortSignal;
    /** Called for every line; returning true stops the process with `caller`. */
    onLine?: (line: string) => boolean | void;
}

export interface ProcessSample {
    pid: number;
    ppid: number;
    pgid: number;
    rssBytes: number;
}

export interface ProcessTreeSample {
    /** Total resident bytes across `rootPid`, its PGID, and all transitive descendants across sessions/PGIDs. */
    rssBytes: number;
    /** All matched PIDs in the tree. */
    pids: number[];
    /** Owned PGIDs (`rootPid` plus any group-leader descendant created via `setsid()`/`setpgid()`). */
    pgids: number[];
}

const MEASURE_MS = 200;
/** This many samples in a row without a size mean that the memory limit is not in force. */
const MAX_UNMEASURED = 10;

/** Parses `ps -eo pid=,ppid=,pgid=,rss=` output into process samples (`rss` in KiB -> bytes). */
export function parsePsTreeOutput(stdout: string): ProcessSample[] {
    const samples: ProcessSample[] = [];
    for (const line of stdout.split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
        if (!match) continue;
        const pid = Number.parseInt(match[1]!, 10);
        const ppid = Number.parseInt(match[2]!, 10);
        const pgid = Number.parseInt(match[3]!, 10);
        const rssKb = Number.parseInt(match[4]!, 10);
        if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgid) || !Number.isFinite(rssKb)) {
            continue;
        }
        samples.push({ pid, ppid, pgid, rssBytes: Math.max(0, rssKb) * 1024 });
    }
    return samples;
}

/** Parses Linux `/proc/<pid>/stat` (tolerating spaces and parentheses in `comm`) into `{ pid, ppid, pgid }`. */
export function parseProcStatLine(stat: string): { pid: number; ppid: number; pgid: number } | undefined {
    const lparen = stat.indexOf("(");
    const rparen = stat.lastIndexOf(")");
    if (lparen <= 0 || rparen <= lparen) return undefined;
    const pid = Number.parseInt(stat.slice(0, lparen).trim(), 10);
    const fields = stat.slice(rparen + 2).trim().split(/\s+/);
    const ppid = Number.parseInt(fields[1] ?? "", 10);
    const pgid = Number.parseInt(fields[2] ?? "", 10);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0 || !Number.isSafeInteger(pgid) || pgid < 0) {
        return undefined;
    }
    return { pid, ppid, pgid };
}

/** Extracts `VmRSS` bytes from Linux `/proc/<pid>/status` (page-size independent). */
export function parseProcStatusRssBytes(status: string): number {
    const match = /^VmRSS:\s+(\d+)\s+kB\b/m.exec(status);
    if (!match) return 0;
    const kb = Number.parseInt(match[1]!, 10);
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : 0;
}

/**
 * Walks the process table from `rootPid` across session/PGID boundaries (such as `bwrap --new-session`),
 * returning total RSS bytes plus every matched PID and owned PGID. Returns `undefined` when no process matches.
 */
export function collectProcessTree(samples: readonly ProcessSample[], rootPid: number): ProcessTreeSample | undefined {
    if (!Number.isSafeInteger(rootPid) || rootPid <= 1) return undefined;
    const byPid = new Map<number, ProcessSample>();
    const byPpid = new Map<number, number[]>();
    const byPgid = new Map<number, number[]>();
    for (const sample of samples) {
        if (!Number.isSafeInteger(sample.pid) || sample.pid <= 1) continue;
        byPid.set(sample.pid, sample);
        let children = byPpid.get(sample.ppid);
        if (!children) byPpid.set(sample.ppid, (children = []));
        children.push(sample.pid);
        if (sample.pgid > 1) {
            let members = byPgid.get(sample.pgid);
            if (!members) byPgid.set(sample.pgid, (members = []));
            members.push(sample.pid);
        }
    }

    const visited = new Set<number>();
    const queue: number[] = [];
    const ownedPgids = new Set<number>([rootPid]);
    const enqueue = (pid: number) => {
        if (pid <= 1 || visited.has(pid) || !byPid.has(pid)) return;
        visited.add(pid);
        queue.push(pid);
    };

    enqueue(rootPid);
    for (const pid of byPgid.get(rootPid) ?? []) enqueue(pid);
    for (const pid of byPpid.get(rootPid) ?? []) enqueue(pid);

    for (let i = 0; i < queue.length; i++) {
        const pid = queue[i]!;
        for (const childPid of byPpid.get(pid) ?? []) enqueue(childPid);
        const sample = byPid.get(pid);
        // A descendant that became its own process-group leader (e.g. via `setsid()` in `bwrap --new-session`)
        // owns that PGID; include its group members too so reparented grandchildren remain accounted for.
        if (sample && sample.pgid === sample.pid && sample.pgid > 1) {
            ownedPgids.add(sample.pgid);
            for (const memberPid of byPgid.get(sample.pgid) ?? []) enqueue(memberPid);
        }
    }

    if (visited.size === 0) return undefined;
    let rssBytes = 0;
    for (const pid of visited) rssBytes += Math.max(0, byPid.get(pid)!.rssBytes);
    return { rssBytes, pids: [...visited], pgids: [...ownedPgids] };
}

function readLinuxProcSamples(): ProcessSample[] | undefined {
    try {
        const entries = readdirSync("/proc");
        const samples: ProcessSample[] = [];
        for (const entry of entries) {
            if (!/^\d+$/.test(entry)) continue;
            let stat: string;
            try {
                stat = readFileSync(`/proc/${entry}/stat`, "utf8");
            } catch {
                continue;
            }
            const parsed = parseProcStatLine(stat);
            if (!parsed) continue;
            let rssBytes = 0;
            try {
                rssBytes = parseProcStatusRssBytes(readFileSync(`/proc/${entry}/status`, "utf8"));
            } catch {
                // Process exited or unreadable status; keep parent/group edge with 0 RSS.
            }
            samples.push({ ...parsed, rssBytes });
        }
        return samples;
    } catch {
        return undefined;
    }
}

function readPsSamples(timeoutMs: number): Promise<ProcessSample[] | undefined> {
    return new Promise((resolve) => {
        const child = execFile("/bin/ps", ["-eo", "pid=,ppid=,pgid=,rss="], { encoding: "utf8", timeout: timeoutMs }, (err, stdout) => {
            if (err || typeof stdout !== "string") {
                resolve(undefined);
                return;
            }
            resolve(parsePsTreeOutput(stdout));
        });
        child.unref?.();
    });
}

/** Samples RSS and live PIDs/PGIDs for `rootPid` and all transitive descendants across sessions/PGIDs. */
export async function sampleProcessTree(rootPid: number, timeoutMs = 2_000): Promise<ProcessTreeSample | undefined> {
    if (!Number.isSafeInteger(rootPid) || rootPid <= 1) return undefined;
    if (process.platform === "linux") {
        const procSamples = readLinuxProcSamples();
        if (procSamples !== undefined) return collectProcessTree(procSamples, rootPid);
    }
    if (process.platform !== "darwin" && process.platform !== "linux") return undefined;
    const psSamples = await readPsSamples(timeoutMs);
    return psSamples ? collectProcessTree(psSamples, rootPid) : undefined;
}

function mergeTrees(a: ProcessTreeSample | undefined, b: ProcessTreeSample | undefined): ProcessTreeSample | undefined {
    if (!a) return b;
    if (!b) return a;
    return {
        rssBytes: Math.max(a.rssBytes, b.rssBytes),
        pids: [...new Set([...a.pids, ...b.pids])],
        pgids: [...new Set([...a.pgids, ...b.pgids])],
    };
}

/** Terminates all descendant PIDs and owned descendant PGIDs before killing the launcher PGID `-rootPid`. */
export function killProcessTree(rootPid: number, tree?: ProcessTreeSample): void {
    const selfPid = process.pid;
    let unexpectedError: unknown;
    const tryKill = (target: number) => {
        try {
            process.kill(target, "SIGKILL");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH" && unexpectedError === undefined) {
                unexpectedError = error;
            }
        }
    };
    // Kill descendant sessions/groups and individual descendant PIDs BEFORE the launcher so children cannot be reparented first.
    if (tree) {
        for (const pgid of tree.pgids) {
            if (pgid > 1 && pgid !== rootPid && pgid !== selfPid) tryKill(-pgid);
        }
        for (const pid of tree.pids) {
            if (pid > 1 && pid !== rootPid && pid !== selfPid) tryKill(pid);
        }
    }
    if (rootPid > 1 && rootPid !== selfPid) {
        tryKill(-rootPid);
        tryKill(rootPid);
    }
    if (unexpectedError !== undefined) throw unexpectedError;
}

export function runLimited(launch: Launch, options: RunOptions): Promise<RunResult> {
    const { timeoutMs, memoryBytes, maxOutputBytes, signal, onLine } = options;
    return new Promise((resolve, reject) => {
        const started = performance.now();
        // A group of its own, so that everything it might have started is stopped with it.
        const child = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        const chunks: Buffer[] = [];
        let bytes = 0;
        let rest = "";
        let stopped: StopReason | undefined;
        let ended = false;
        let unmeasured = 0;
        let lastTree: ProcessTreeSample | undefined;
        const stop = (reason: StopReason, freshTree?: ProcessTreeSample) => {
            if (stopped || ended) return;
            stopped = reason;
            const pid = child.pid;
            if (!pid) return;
            const terminate = (tree?: ProcessTreeSample) => {
                try {
                    killProcessTree(pid, mergeTrees(lastTree, tree));
                } catch (error) {
                    // Already gone: `close` follows.
                    if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error);
                }
            };
            if (freshTree) {
                terminate(freshTree);
                return;
            }
            // Snapshot live descendants across sessions/PGIDs (e.g. `bwrap --new-session`) before killing the launcher.
            void sampleProcessTree(pid, 300).then(terminate, () => terminate());
        };
        const timer = setTimeout(() => stop("timeout"), timeoutMs);
        let sampling = false;
        const sampler = setInterval(async () => {
            if (sampling || !child.pid) return;
            sampling = true;
            const tree = await sampleProcessTree(child.pid, 2_000);
            sampling = false;
            if (ended || stopped) return;
            if (tree) lastTree = tree;
            unmeasured = tree === undefined ? unmeasured + 1 : 0;
            if (tree !== undefined && tree.rssBytes > memoryBytes) stop("memory", tree);
            else if (unmeasured >= MAX_UNMEASURED) stop("unmeasured");
        }, MEASURE_MS);
        const onAbort = () => stop("cancelled");
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
        const finish = () => {
            ended = true;
            clearTimeout(timer);
            clearInterval(sampler);
            signal?.removeEventListener("abort", onAbort);
        };
        const receive = (chunk: Buffer) => {
            if (stopped) return;
            const room = maxOutputBytes - bytes;
            chunks.push(chunk.subarray(0, room));
            bytes += chunk.length;
            if (bytes > maxOutputBytes) return stop("output");
            if (!onLine) return;
            const lines = (rest + chunk.toString("utf8")).split("\n");
            rest = lines.pop()!;
            for (const line of lines) if (onLine(line)) return stop("caller");
        };
        child.stdout.on("data", receive);
        child.stderr.on("data", receive);
        child.on("error", (error) => {
            finish();
            reject(error);
        });
        child.on("close", (code, killedBy) => {
            finish();
            resolve({ code, signal: killedBy, ...(stopped && { stopped }), output: Buffer.concat(chunks).toString("utf8"), milliseconds: Math.round(performance.now() - started) });
        });
    });
}
