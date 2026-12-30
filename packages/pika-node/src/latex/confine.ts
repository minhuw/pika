/**
 * Confines the typesetting engine with the operating system: Seatbelt on macOS, Bubblewrap on Linux.
 *
 * TeX reads and writes any path its process can, and `--untrusted` changes only shell escape. So the process sees
 * three places: its program, the package cache (read-only), and one working directory. It never has a network;
 * the daemon fetches packages. There is no unconfined way to run it: without a working backend, callers refuse.
 */
import { execFile } from "node:child_process";
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface Places {
    /** The only file that may be executed. */
    program: string;
    /** Readable, never writable. */
    cacheDir: string;
    /** Readable and writable. */
    workDir: string;
}

export interface Limits {
    cpuSeconds: number;
    /** Largest single file it may write. */
    fileBytes: number;
    /** Resident memory limit enforced by the runner on both macOS and Linux. */
    memoryBytes: number;
}

export interface Launch {
    file: string;
    args: string[];
    env: Record<string, string>;
    cwd: string;
}

/** Reserved for "never exists" (RFC 2606), so that the engine cannot reach a bundle by itself even without confinement. */
export const SEALED_BUNDLE_URL = "https://bundle.invalid/tlextras-2022.0r0.tar";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const BWRAP = "/usr/bin/bwrap";

/** Later rules win. Paths are parameters and never part of the text, so no path can add a rule. */
export const SEATBELT_PROFILE = `(version 1)
(deny default)
(import "system.sb")
(deny file-read* (literal "/private/etc/passwd") (literal "/private/etc/master.passwd"))
(deny network*)
(deny file-write-create (prefix "/cores/"))
(allow process-exec* (literal (param "PROGRAM")))
(allow file-read* file-map-executable (literal (param "PROGRAM")))
(allow file-read-metadata
    (path-ancestors (param "PROGRAM"))
    (path-ancestors (param "CACHE"))
    (path-ancestors (param "WORK")))
(allow file-read* (subpath (param "CACHE")))
(allow file-read* file-write* (subpath (param "WORK")))
(deny file-write-create (require-all (subpath (param "WORK")) (vnode-type SYMLINK)))
`;

function requireCanonical(path: string, kind: "file" | "directory"): void {
    const info = lstatSync(path);
    if (realpathSync.native(path) !== path || (kind === "file" ? !info.isFile() : !info.isDirectory())) {
        throw new Error(`${path} is not a canonical ${kind}`);
    }
}

function requireSystemProgram(path: string): void {
    const info = lstatSync(path);
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) !== 0 || realpathSync.native(path) !== path) {
        throw new Error(`${path} is not a program of the operating system`);
    }
    accessSync(path, constants.X_OK);
}

const overlaps = (a: string, b: string) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);

function requirePlaces({ program, cacheDir, workDir }: Places): void {
    requireCanonical(program, "file");
    requireCanonical(cacheDir, "directory");
    requireCanonical(workDir, "directory");
    // A writable place around the program or the packages would let one document change the next one.
    if (overlaps(workDir, cacheDir) || program.startsWith(workDir + sep)) throw new Error("the working directory must be apart from the program and the package cache");
}

/** Builds the confined launch specification for `platform` without probing host binaries. Call {@link confine} in production. */
export function buildConfineLaunch(places: Places, args: readonly string[], limits: Limits, extraEnv: Record<string, string> = {}, platform: NodeJS.Platform = process.platform): Launch {
    const { program, cacheDir, workDir } = places;
    // Nothing of the daemon's environment is passed on: it can hold credentials.
    const env: Record<string, string> = {
        PATH: "/usr/bin:/bin",
        HOME: "/var/empty",
        LANG: "C.UTF-8",
        TMPDIR: workDir,
        ...(platform === "linux" && {
            FONTCONFIG_FILE: join(cacheDir, "fonts.conf"),
            XDG_CACHE_HOME: join(workDir, ".cache"),
        }),
        ...extraEnv,
    };
    let inner: string[];
    if (platform === "darwin") {
        inner = [SANDBOX_EXEC, "-D", `PROGRAM=${program}`, "-D", `CACHE=${cacheDir}`, "-D", `WORK=${workDir}`, "-p", SEATBELT_PROFILE, program, ...args];
    } else if (platform === "linux") {
        inner = [
            BWRAP, "--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
            "--proc", "/proc", "--dev", "/dev", "--dir", "/var/empty",
            "--ro-bind", program, program,
            "--ro-bind", cacheDir, cacheDir,
            "--bind", workDir, workDir,
            "--remount-ro", "/",
            "--chdir", workDir,
            "--", program, ...args,
        ];
    } else {
        throw new Error(`there is no confinement for ${platform}`);
    }
    // `ulimit -f` counts blocks of 512 bytes. Virtual address space is not capped with `ulimit -v` because
    // static musl Tectonic mmap reservations can exceed RSS and trigger SIGABRT; `runLimited` enforces RSS.
    const ulimits = [
        "ulimit -c 0",
        `ulimit -t ${Math.ceil(limits.cpuSeconds)}`,
        `ulimit -f ${Math.ceil(limits.fileBytes / 512)}`,
    ];
    return { file: "/bin/sh", args: ["-c", `${ulimits.join(" && ")} && exec "$@"`, "sh", ...inner], env, cwd: workDir };
}

/** The command line that runs `program args` confined. Throws when this system has no confinement. */
export function confine(places: Places, args: readonly string[], limits: Limits, extraEnv: Record<string, string> = {}, platform: NodeJS.Platform = process.platform): Launch {
    requirePlaces(places);
    const launch = buildConfineLaunch(places, args, limits, extraEnv, platform);
    requireSystemProgram(platform === "darwin" ? SANDBOX_EXEC : BWRAP);
    return launch;
}

const PROBE_LIMITS: Limits = { cpuSeconds: 10, fileBytes: 1024 * 1024, memoryBytes: 4 * 1024 ** 3 };

async function run({ file, args, env, cwd }: Launch): Promise<{ ok: boolean; output: string }> {
    try {
        const { stdout } = await execFileAsync(file, args, { env, cwd, timeout: 15_000, encoding: "utf8" });
        return { ok: true, output: stdout };
    } catch (error) {
        const { stderr, message } = error as Error & { stderr?: string };
        return { ok: false, output: (stderr || message).trim().slice(0, 300) };
    }
}

/** Tells in its log what it could read of two files. TeX stops with an error when it reads from a file that did not open. */
export const probeDocument = (inside: string, outside: string) =>
    `\\documentclass{article}\\begin{document}\\newread\\f${[inside, outside].map((path) => `\\openin\\f=${path} \\ifeof\\f\\else\\read\\f to\\x \\typeout{\\meaning\\x}\\fi\\closein\\f`).join("")} x\\end{document}`;
export const PROBE_ARGS = ["--color", "never", "-X", "compile", "--untrusted", "--keep-logs", "--pass", "tex", "-r", "0", "-b", SEALED_BUNDLE_URL, "probe.tex"];

/** Why documents cannot be typeset safely here, or undefined when a real attempt showed that the confinement holds. */
export async function confinementProblem(program: string, cacheDir: string): Promise<string | undefined> {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pika-confine-")));
    try {
        const workDir = realpathSync.native(mkdtempSync(join(root, "work-")));
        const started = await run(confine({ program, cacheDir, workDir }, ["--version"], PROBE_LIMITS));
        if (!started.ok) return `the confined engine did not start: ${started.output}`;
        const inside = join(workDir, "inside");
        const outside = join(root, "outside");
        writeFileSync(inside, "PIKAINSIDE");
        writeFileSync(outside, "PIKAOUTSIDE");
        if (process.platform !== "darwin") {
            // No other program can start in there: it holds no system libraries. So the installed engine itself tries to read.
            mkdirSync(join(workDir, ".cache", "fontconfig"), { recursive: true });
            writeFileSync(join(workDir, "probe.tex"), probeDocument(inside, outside));
            const tried = await run(confine({ program, cacheDir, workDir }, PROBE_ARGS, PROBE_LIMITS, { TECTONIC_CACHE_DIR: cacheDir }));
            if (!tried.ok) return `the confined engine did not typeset the test document: ${tried.output}`;
            const log = readFileSync(join(workDir, "probe.log"), "utf8").replaceAll("\n", "");
            if (log.includes("PIKAOUTSIDE")) return "a confined process could read a file outside its directory";
            return log.includes("PIKAINSIDE") ? undefined : "the confined engine cannot read its own files";
        }
        const cat = { program: "/bin/cat", cacheDir, workDir };
        const allowed = await run(confine(cat, [inside], PROBE_LIMITS));
        if (allowed.output !== "PIKAINSIDE") return `the confined process cannot read its own files: ${allowed.output}`;
        const denied = await run(confine(cat, [outside], PROBE_LIMITS));
        if (denied.ok) return "a confined process could read a file outside its directory";
        return undefined;
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}
