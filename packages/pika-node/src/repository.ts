/**
 * A checkout's `repository` and `project` (NODE.md "Checkouts"), by exactly the rules of `resolveRepository` in
 * `extensions/pika/repository.ts`. The functions below are copied from it verbatim (at 137c57f, Pi-free there too)
 * rather than imported, so the daemon installs on its own; keep them in step with the extension. What git says is
 * gathered by `checkouts.ts`, which runs git once per scan instead of the extension's per-cwd cache.
 */
import { createHash } from "node:crypto";
import { basename, join, win32 } from "node:path";

/** What a session's cwd says about its git repository; both fields are absent outside git. */
export interface RepositoryInfo {
    /** The repository's name: the main checkout's folder, also from a subdirectory or a linked worktree. */
    project?: string;
    /** The repository's web page, derived from its remote URL without credentials. */
    repository?: string;
}

const MAX_NAME_BYTES = 255;
const MAX_URL_BYTES = 2048;
// Whitespace, C0 and C1 controls, and DEL.
const UNSAFE = /[\s\u0000-\u001f\u007f-\u009f]/u;
const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

/** A valid project name (not blank, `.` or `..`, without C0/C1 controls or path separators, at most 255 bytes), or undefined. */
export function validProjectName(name: string): string | undefined {
    if (!name.trim() || name === "." || name === ".." || /[/\\\u0000-\u001f\u007f-\u009f]/u.test(name)) return undefined;
    return Buffer.byteLength(name) <= MAX_NAME_BYTES ? name : undefined;
}

/**
 * The repository name for git's common dir: its parent's folder for a `.git` dir, else its own name without one
 * trailing `.git`. Both `/` and `\` separate folders on every platform, as in the server's worktree-path fallback.
 * Herder's `repositoryName` follows the same rule; `docs/specs/project-names.json` holds the shared cases.
 */
export function projectFromCommonDir(commonDir: string): string | undefined {
    const base = win32.basename(commonDir);
    const name = base === ".git" ? win32.basename(win32.dirname(commonDir)) : base.replace(/\.git$/, "");
    return validProjectName(name);
}

/**
 * The browsable http(s) URL for a git remote URL, without userinfo, query, fragment, trailing `/`,
 * or `.git`; scp-like, ssh, and git URLs become https without their port. Local paths, `file://`,
 * odd hosts, and anything with whitespace or control characters give undefined.
 */
export function normalizeRemoteUrl(raw: string): string | undefined {
    if (!raw || UNSAFE.test(raw) || Buffer.byteLength(raw) > MAX_URL_BYTES) return undefined;
    let scheme: string;
    let authority: string;
    let path: string;
    const separator = raw.indexOf("://");
    if (separator >= 0) {
        const given = raw.slice(0, separator).toLowerCase();
        if (given === "https" || given === "http") scheme = given;
        else if (["ssh", "git+ssh", "ssh+git", "git"].includes(given)) scheme = "https";
        else return undefined;
        const rest = raw.slice(separator + 3);
        const slash = rest.indexOf("/");
        if (slash < 0) return undefined;
        authority = rest.slice(0, slash);
        path = rest.slice(slash).replace(/[?#].*$/s, "");
        const at = authority.lastIndexOf("@");
        if (at >= 0) authority = authority.slice(at + 1);
        const colon = authority.indexOf(":");
        if (colon >= 0) {
            const port = authority.slice(colon + 1);
            if (!/^\d{0,5}$/.test(port) || Number(port) > 65_535) return undefined;
            authority = scheme === given && port ? authority : authority.slice(0, colon);
        }
    } else {
        const colon = raw.indexOf(":");
        if (colon <= 0) return undefined;
        const before = raw.slice(0, colon);
        if (before.includes("/")) return undefined;
        const after = raw.slice(colon + 1);
        // A Windows drive path such as C:\repo or C:/repo.
        if (/^[a-z]$/i.test(before) && /^[/\\]/.test(after)) return undefined;
        scheme = "https";
        authority = before.slice(before.lastIndexOf("@") + 1);
        path = `/${after.replace(/^\/+/, "")}`;
    }
    const [host, port] = authority.toLowerCase().split(":") as [string, string | undefined];
    if (!HOSTNAME.test(host)) return undefined;
    path = path.replace(/\/+$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
    // An `@` in the path may be the rest of credentials that contained a `/`.
    if (!path.split("/").some(Boolean) || path.includes("@")) return undefined;
    const url = `${scheme}://${host}${port ? `:${port}` : ""}${path}`;
    return Buffer.byteLength(url) <= MAX_URL_BYTES ? url : undefined;
}

/** A git remote; `url` is its browsable URL after git's `insteadOf` rewriting, absent for a local path or an odd URL. */
export interface Remote { name: string; url?: string }

/**
 * The remotes in git's config order, from `git config -z --get-regexp '^(remote\..*\.url|url\..*\.insteadof)$'` output.
 * Each remote's first URL counts, rewritten by the `url.<base>.insteadOf` with the longest matching prefix, as git does.
 */
export function listRemotes(output: string): Remote[] {
    const urls = new Map<string, string>();
    const rewrites: { prefix: string; base: string }[] = [];
    for (const record of output.split("\0")) {
        const newline = record.indexOf("\n");
        if (newline < 0) continue;
        const key = record.slice(0, newline);
        const value = record.slice(newline + 1);
        const remote = /^remote\.(.+)\.url$/i.exec(key);
        if (remote) {
            if (!urls.has(remote[1]!)) urls.set(remote[1]!, value);
            continue;
        }
        const rewrite = /^url\.(.+)\.insteadof$/i.exec(key);
        if (rewrite && value) rewrites.push({ prefix: value, base: rewrite[1]! });
    }
    const expand = (url: string) => {
        let best: { prefix: string; base: string } | undefined;
        for (const rule of rewrites) if (url.startsWith(rule.prefix) && rule.prefix.length > (best?.prefix.length ?? -1)) best = rule;
        return best ? best.base + url.slice(best.prefix.length) : url;
    };
    return [...urls].map(([name, raw]) => {
        const url = normalizeRemoteUrl(expand(raw));
        return url ? { name, url } : { name };
    });
}

/** Where a repository keeps its saved identity, relative to its main checkout; `/pika project` writes it. */
export const PROJECT_CONFIG = join(".pi", "pika", "project.json");

/**
 * A repository's saved identity. `remote` names the remote whose URL identifies it; null pins it to no remote, so it
 * stays `project` on this device whatever remotes come later; absent leaves the remote to the rule (`origin`, else the
 * only remote). `project` is the name pika files it under, instead of the main checkout's folder.
 */
export interface ProjectConfig { remote?: string | null; project?: string }

/**
 * The identity a `project.json` holds, or undefined when it is no JSON object; invalid fields are left out. Herder's
 * `projectNameFromConfig` reads `project` the same way; `docs/specs/project-config.json` holds the shared cases.
 */
export function parseProjectConfig(text: string): ProjectConfig | undefined {
    let value: unknown;
    try { value = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return undefined; }
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const { remote, project } = value as { remote?: unknown; project?: unknown };
    const name = typeof project === "string" ? validProjectName(project) : undefined;
    return {
        ...(remote === null ? { remote: null } : typeof remote === "string" && remote && !UNSAFE.test(remote) ? { remote } : {}),
        ...(name ? { project: name } : {}),
    };
}

/**
 * Why pika asks the user for a repository's identity: several remotes and none named `origin` (`ambiguous`), no remote
 * with a web URL (`unnamed`), or a saved remote that is gone or has none (`stale`).
 */
export type ProjectQuestion = "ambiguous" | "unnamed" | "stale";

/** What git says about a repository, before its saved identity applies. */
export interface RepositoryFacts {
    /** The name from git's common dir (`projectFromCommonDir`); absent outside git. */
    folder?: string;
    /** The main checkout, which holds `project.json`; absent for a bare repository or a submodule. */
    checkout?: string;
    remotes: Remote[];
}

/**
 * The repository's identity from git and its saved configuration. A saved `remote` gives its URL while it has one; a
 * saved null gives none; otherwise `origin` gives it, else the only remote. The saved `project` renames it. Only a
 * repository with a main checkout, which can hold `project.json`, has a question: a saved remote that is gone or has
 * no URL (`stale`), or, with no saved remote, no URL from the rule while some remote has one (`ambiguous`) or while
 * none has one and no name is saved (`unnamed`). Until it is answered, the rule's identity applies.
 */
export function decideRepository(facts: RepositoryFacts, config: ProjectConfig | undefined): { info: RepositoryInfo; question?: ProjectQuestion } {
    if (!facts.folder) return { info: {} };
    const saved = typeof config?.remote === "string" ? facts.remotes.find((remote) => remote.name === config.remote && remote.url) : undefined;
    const automatic = facts.remotes.find((remote) => remote.name === "origin") ?? (facts.remotes.length === 1 ? facts.remotes[0] : undefined);
    const url = config?.remote === null ? undefined : (saved ?? automatic)?.url;
    const info: RepositoryInfo = { project: config?.project ?? facts.folder, ...(url ? { repository: url } : {}) };
    if (!facts.checkout) return { info };
    let question: ProjectQuestion | undefined;
    if (typeof config?.remote === "string" && !saved) question = "stale";
    else if (config?.remote === undefined && !url) {
        if (facts.remotes.some((remote) => remote.url)) question = "ambiguous";
        else if (!config?.project) question = "unnamed";
    }
    return question ? { info, question } : { info };
}

/** Canonical project attributes derived for a coding Agent's directory (RFC-008 §4.1). */
export interface ProjectIdentity {
    projectKey: string;
    projectName: string;
    projectRoot: string;
    repository?: string;
}

/** First 16 lowercase hex characters of SHA-256 over UTF-8 `value`. */
export function sha256Hex16(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

/**
 * Canonical remote project key `repo:<normalized-url>` matching `crates/pika-core/src/memory_search.rs`.
 */
export function repoProjectKey(rawUrl: string): string | undefined {
    const normalized = normalizeRemoteUrl(rawUrl.trim());
    return normalized ? `repo:${normalized}` : undefined;
}

/** Canonicalizes a project root path for stable `local:<nodeId>:<sha256_16(root)>` hashing (matching `crates/pika-core/src/util.rs`). */
export function canonicalizeProjectRoot(path: string): string {
    const trimmed = path.trim();
    if (trimmed === "/" || trimmed === "\\") return trimmed;
    if (/^[a-zA-Z]:[/\\]$/.test(trimmed)) return trimmed;
    const stripped = trimmed.replace(/[/\\]+$/, "");
    return stripped.length > 0 ? stripped : trimmed.slice(0, 1);
}

/**
 * Collision-free local project key `local:<nodeId>:<sha256_16(canonicalRootPath)>` (RFC-008 §4.1).
 */
export function localProjectKey(nodeId: string, canonicalRootPath: string): string {
    const safeNode = nodeId.trim().replace(/[\s:\u0000-\u001f\u007f-\u009f]+/gu, "_").slice(0, 128) || "local";
    const normalizedRoot = canonicalizeProjectRoot(canonicalRootPath);
    return `local:${safeNode}:${sha256Hex16(normalizedRoot)}`;
}

/**
 * Derives a coding Agent's canonical `projectKey`, display `projectName`, and `projectRoot`.
 */
export function deriveProjectIdentity(options: {
    nodeId: string;
    canonicalRootPath: string;
    repository?: string;
    projectName?: string;
}): ProjectIdentity {
    const normalizedRoot = canonicalizeProjectRoot(options.canonicalRootPath);
    const normalizedRepo = options.repository ? normalizeRemoteUrl(options.repository.trim()) : undefined;
    const projectKey = normalizedRepo
        ? `repo:${normalizedRepo}`
        : localProjectKey(options.nodeId, normalizedRoot);
    const fallbackName = basename(normalizedRoot) || normalizedRoot;
    const rawName = (options.projectName ?? fallbackName).replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").trim();
    const projectName = (rawName || fallbackName).slice(0, 1_024);
    return {
        projectKey,
        projectName,
        projectRoot: normalizedRoot,
        ...(normalizedRepo ? { repository: normalizedRepo } : {}),
    };
}
