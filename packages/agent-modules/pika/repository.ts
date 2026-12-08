import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve as resolvePath, win32 } from "node:path";
import { isRecord, omitUndefined } from "./util.ts";

export interface RepositoryInfo { project?: string; repository?: string }
export interface Remote { name: string; url?: string }
export interface ProjectConfig { remote?: string | null; project?: string }
export type ProjectQuestion = "ambiguous" | "unnamed" | "stale";
export interface RepositoryFacts { folder?: string; checkout?: string; remotes: Remote[] }
export interface RepositoryState extends RepositoryFacts { info: RepositoryInfo; config?: ProjectConfig; question?: ProjectQuestion }

export const PROJECT_CONFIG = join(".pi", "pika", "project.json");
const GIT_TIMEOUT_MS = 2_000;
const MAX_NAME_BYTES = 255;
const MAX_URL_BYTES = 2048;
const UNSAFE = /[\s\u0000-\u001f\u007f-\u009f]/u;
const HOSTNAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

function gitEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
	env.GIT_TERMINAL_PROMPT = "0";
	return env;
}

function git(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS): Promise<{ stdout?: string; answered: boolean }> {
	return new Promise((resolve) => {
		try {
			execFile(
				"git", ["-C", cwd, ...args], { env: gitEnv(), timeout, maxBuffer: 256 * 1024, windowsHide: true, encoding: "utf8" },
				(error, stdout) => resolve(error ? { answered: typeof error.code === "number" } : { stdout, answered: true }),
			);
		} catch { resolve({ answered: false }); }
	});
}

export function validProjectName(name: string): string | undefined {
	if (!name.trim() || name === "." || name === ".." || /[/\\\u0000-\u001f\u007f-\u009f]/u.test(name)) return undefined;
	return Buffer.byteLength(name) <= MAX_NAME_BYTES ? name : undefined;
}

export function projectFromCommonDir(commonDir: string): string | undefined {
	const base = win32.basename(commonDir);
	return validProjectName(base === ".git" ? win32.basename(win32.dirname(commonDir)) : base.replace(/\.git$/, ""));
}

/** Normalizes a git remote URL to a browsable http(s) URL without userinfo, query, fragment, trailing `/`, or `.git`. */
export function normalizeRemoteUrl(raw: string): string | undefined {
	if (!raw || UNSAFE.test(raw) || Buffer.byteLength(raw) > MAX_URL_BYTES) return undefined;
	let scheme: string;
	let authority: string;
	let path: string;
	const sep = raw.indexOf("://");
	if (sep >= 0) {
		const given = raw.slice(0, sep).toLowerCase();
		if (given === "https" || given === "http") scheme = given;
		else if (["ssh", "git+ssh", "ssh+git", "git"].includes(given)) scheme = "https";
		else return undefined;
		const rest = raw.slice(sep + 3);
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
		const after = raw.slice(colon + 1);
		if (before.includes("/") || (/^[a-z]$/i.test(before) && /^[/\\]/.test(after))) return undefined;
		scheme = "https";
		authority = before.slice(before.lastIndexOf("@") + 1);
		path = `/${after.replace(/^\/+/, "")}`;
	}
	const [host, port] = authority.toLowerCase().split(":") as [string, string | undefined];
	if (!HOSTNAME.test(host)) return undefined;
	path = path.replace(/\/$/, "").replace(/\.git$/, "");
	if (!path.split("/").some(Boolean) || path.includes("@")) return undefined;
	const url = `${scheme}://${host}${port ? `:${port}` : ""}${path}`;
	return Buffer.byteLength(url) <= MAX_URL_BYTES ? url : undefined;
}

export function listRemotes(output: string): Remote[] {
	const urls = new Map<string, string>();
	const rewrites: { prefix: string; base: string }[] = [];
	for (const record of output.split("\0")) {
		const nl = record.indexOf("\n");
		if (nl < 0) continue;
		const key = record.slice(0, nl);
		const value = record.slice(nl + 1);
		const remote = /^remote\.(.+)\.url$/i.exec(key);
		if (remote) { if (!urls.has(remote[1]!)) urls.set(remote[1]!, value); continue; }
		const rewrite = /^url\.(.+)\.insteadof$/i.exec(key);
		if (rewrite && value) rewrites.push({ prefix: value, base: rewrite[1]! });
	}
	const expand = (url: string) => {
		let best: { prefix: string; base: string } | undefined;
		for (const rule of rewrites) if (url.startsWith(rule.prefix) && rule.prefix.length > (best?.prefix.length ?? -1)) best = rule;
		return best ? best.base + url.slice(best.prefix.length) : url;
	};
	return [...urls].map(([name, raw]) => omitUndefined<Remote>({ name, url: normalizeRemoteUrl(expand(raw)) }));
}

export function parseProjectConfig(text: string): ProjectConfig | undefined {
	let value: unknown;
	try { value = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return undefined; }
	if (!isRecord(value)) return undefined;
	const { remote, project } = value;
	return omitUndefined<ProjectConfig>({
		remote: remote === null ? null : typeof remote === "string" && remote && !UNSAFE.test(remote) ? remote : undefined,
		project: typeof project === "string" ? validProjectName(project) : undefined,
	});
}

async function readProjectConfig(checkout: string): Promise<ProjectConfig | undefined> {
	try { return parseProjectConfig(await readFile(join(checkout, PROJECT_CONFIG), "utf8")); } catch { return undefined; }
}

export function decideRepository(facts: RepositoryFacts, config: ProjectConfig | undefined): { info: RepositoryInfo; question?: ProjectQuestion } {
	if (!facts.folder) return { info: {} };
	const saved = typeof config?.remote === "string" ? facts.remotes.find((r) => r.name === config.remote && r.url) : undefined;
	const automatic = facts.remotes.find((r) => r.name === "origin") ?? (facts.remotes.length === 1 ? facts.remotes[0] : undefined);
	const url = config?.remote === null ? undefined : (saved ?? automatic)?.url;
	const info: RepositoryInfo = omitUndefined({ project: config?.project ?? facts.folder, repository: url });
	if (!facts.checkout) return { info };
	let question: ProjectQuestion | undefined;
	if (typeof config?.remote === "string" && !saved) question = "stale";
	else if (config?.remote === undefined && !url) question = facts.remotes.some((r) => r.url) ? "ambiguous" : !config?.project ? "unnamed" : undefined;
	return question ? { info, question } : { info };
}

async function commonDir(cwd: string): Promise<{ dir?: string; answered: boolean }> {
	const started = Date.now();
	const abs = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	if (abs.stdout !== undefined) return { dir: abs.stdout.replace(/\r?\n$/, "") || undefined, answered: true };
	const left = GIT_TIMEOUT_MS - (Date.now() - started);
	if (left <= 0) return { answered: false };
	const rel = await git(cwd, ["rev-parse", "--git-common-dir"], left);
	const dir = rel.stdout?.replace(/\r?\n$/, "");
	return { dir: dir ? resolvePath(cwd, dir) : undefined, answered: rel.answered };
}

async function resolve(cwd: string): Promise<{ facts: RepositoryFacts; final: boolean }> {
	try {
		const [common, config] = await Promise.all([
			commonDir(cwd),
			git(cwd, ["config", "-z", "--get-regexp", "^(remote\\..*\\.url|url\\..*\\.insteadof)$"]),
		]);
		if (!common.dir) return { facts: { remotes: [] }, final: common.answered };
		const real = await realpath(common.dir).catch(() => common.dir!);
		const folder = projectFromCommonDir(real);
		if (!folder) return { facts: { remotes: [] }, final: true };
		const checkout = win32.basename(real) === ".git" ? dirname(real) : undefined;
		const remotes = config.stdout === undefined ? [] : listRemotes(config.stdout);
		return { facts: omitUndefined<RepositoryFacts>({ folder, checkout, remotes }), final: config.answered };
	} catch { return { facts: { remotes: [] }, final: false }; }
}

const cache = new Map<string, Promise<RepositoryFacts>>();

function facts(cwd: string): Promise<RepositoryFacts> {
	let pending = cache.get(cwd);
	if (!pending) {
		const resolving: Promise<RepositoryFacts> = resolve(cwd).then(({ facts: f, final }) => {
			if (!final && cache.get(cwd) === resolving) cache.delete(cwd);
			return f;
		});
		cache.set(cwd, (pending = resolving));
	}
	return pending;
}

export async function inspectRepository(cwd: string): Promise<RepositoryState> {
	const known = await facts(cwd);
	const config = known.checkout ? await readProjectConfig(known.checkout) : undefined;
	return omitUndefined<RepositoryState>({ ...known, config, ...decideRepository(known, config) });
}

export const resolveRepository = async (cwd: string): Promise<RepositoryInfo> => (await inspectRepository(cwd)).info;
