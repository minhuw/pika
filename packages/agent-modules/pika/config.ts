import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { getHostConfig, RUNTIME_REGISTRY_KEYS, type RuntimeHostConfig } from "../runtime-registry.ts";
import { isRecord, omitUndefined } from "./util.ts";

export const HOST_CONFIG_KEY = RUNTIME_REGISTRY_KEYS.hostConfig;
export type PikaHostConfig = RuntimeHostConfig;

export interface PikaConfig { url: string; token: string; exclude: string[]; spoolDir?: string }
export type ConfigResult =
	| { enabled: true; config: PikaConfig; file: string }
	| { enabled: false; reason: string; file: string; url?: string; unconfigured?: true; unreadable?: true };
export interface MemorySettings { autoDream: boolean; dreamIdleMinutes: number; dreamModel?: string }
export interface RelaySettings { sideAnswers: boolean; sideAnswerSeconds: number }

const MAX_TIMER_MS = 2 ** 31 - 1;
export const MAX_DREAM_IDLE_MINUTES = Math.floor(MAX_TIMER_MS / 60_000);
const MEMORY_DEFAULTS: Readonly<MemorySettings> = { autoDream: true, dreamIdleMinutes: 20 };
const RELAY_DEFAULTS: Readonly<RelaySettings> = { sideAnswers: true, sideAnswerSeconds: 60 };

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : []);

function finalizeConfig(opts: {
	file: string; env: NodeJS.ProcessEnv; url: string; token: string; rawExclude: unknown;
	disabledReason?: string; unconfiguredReason: string; urlSource: string; preserveRawUrl?: boolean; spoolDir?: string;
}): ConfigResult {
	let validUrl: string | undefined;
	let urlError: string | undefined;
	if (opts.url) {
		try { validUrl = normalizeUrl(opts.url); } catch (error) { urlError = (error as Error).message; }
	}
	const safeUrl = validUrl ? { url: validUrl } : {};
	if (opts.env.PIKA_DISABLED === "1") return { enabled: false, reason: "PIKA_DISABLED=1 is set", file: opts.file, ...safeUrl };
	if (opts.disabledReason) return { enabled: false, reason: opts.disabledReason, file: opts.file, ...safeUrl };
	if (!opts.url || !opts.token) return { enabled: false, reason: opts.unconfiguredReason, file: opts.file, ...safeUrl, unconfigured: true };
	if (urlError !== undefined) return { enabled: false, reason: `invalid server url in ${opts.urlSource}: ${urlError}`, file: opts.file };
	return {
		enabled: true,
		config: omitUndefined({ url: opts.preserveRawUrl ? opts.url.replace(/\/+$/, "") : validUrl!, token: opts.token, exclude: strList(opts.rawExclude), spoolDir: opts.spoolDir }),
		file: opts.file,
	};
}

export function loadConfig(agentDir: string, env: NodeJS.ProcessEnv = process.env): ConfigResult {
	const file = join(agentDir, "pika.json");
	const hostConfig = getHostConfig();
	if (hostConfig !== undefined) {
		const nodeHome = str(hostConfig.nodeHome);
		return finalizeConfig({
			file, env, url: str(hostConfig.url), token: str(hostConfig.token), rawExclude: hostConfig.exclude,
			disabledReason: hostConfig.disabled === true ? "disabled by host-config" : undefined,
			unconfiguredReason: "no server url and token configured in host-config", urlSource: "host-config",
			spoolDir: str(hostConfig.spoolDir) || (nodeHome ? join(nodeHome, "pika") : undefined),
		});
	}

	let raw: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (isRecord(parsed)) raw = parsed;
		else return { enabled: false, reason: `${file} is not a JSON object`, file };
	} catch (error) {
		if (error instanceof SyntaxError) return { enabled: false, reason: `cannot parse ${file} as JSON; fix or remove it`, file, unreadable: true };
		const code = typeof (error as NodeJS.ErrnoException)?.code === "string" ? (error as NodeJS.ErrnoException).code : undefined;
		if (code !== "ENOENT") return { enabled: false, reason: code ? `cannot read ${file} (${code})` : `cannot read ${file}`, file, unreadable: true };
	}
	return finalizeConfig({
		file, env,
		url: (env.PIKA_URL || (typeof raw.url === "string" ? raw.url : "")).trim(),
		token: (env.PIKA_TOKEN || (typeof raw.token === "string" ? raw.token : "")).trim(),
		rawExclude: raw.exclude,
		disabledReason: raw.enabled === false ? `"enabled" is false in ${file}` : undefined,
		unconfiguredReason: `no server url and token configured (${file}, PIKA_URL, PIKA_TOKEN)`,
		urlSource: env.PIKA_URL ? "PIKA_URL" : file, preserveRawUrl: true,
	});
}

function readSection(agentDir: string, key: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(agentDir, "pika.json"), "utf8"));
		if (isRecord(parsed) && isRecord(parsed[key])) return parsed[key];
	} catch { /* use defaults */ }
	return {};
}

const bounded = (v: unknown, min: number, exclusive: boolean, max: number, fallback: number): number =>
	typeof v === "number" && Number.isFinite(v) && (exclusive ? v > min : v >= min) ? Math.min(v, max) : fallback;

export function loadMemorySettings(agentDir: string): MemorySettings {
	const { autoDream, dreamIdleMinutes, dreamModel } = readSection(agentDir, "memory");
	const model = str(dreamModel);
	const slash = model.indexOf("/");
	return omitUndefined({
		autoDream: typeof autoDream === "boolean" ? autoDream : MEMORY_DEFAULTS.autoDream,
		dreamIdleMinutes: bounded(dreamIdleMinutes, 1, false, MAX_DREAM_IDLE_MINUTES, MEMORY_DEFAULTS.dreamIdleMinutes),
		dreamModel: slash > 0 && slash < model.length - 1 ? model : undefined,
	});
}

export function loadRelaySettings(agentDir: string): RelaySettings {
	const { sideAnswers, sideAnswerSeconds } = readSection(agentDir, "relay");
	return {
		sideAnswers: typeof sideAnswers === "boolean" ? sideAnswers : RELAY_DEFAULTS.sideAnswers,
		sideAnswerSeconds: bounded(sideAnswerSeconds, 0, true, MAX_TIMER_MS / 1000, RELAY_DEFAULTS.sideAnswerSeconds),
	};
}

const expandHome = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

function globToRegExp(glob: string): RegExp {
	let source = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i]!;
		if (c === "*" && glob[i + 1] === "*") { source += ".*"; i++; }
		else if (c === "*") source += "[^/\\\\]*";
		else if (c === "?") source += "[^/\\\\]";
		else source += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`);
}

/** True when `cwd` is under a plain prefix pattern or `cwd`/an ancestor matches a glob pattern. */
export function isExcluded(cwd: string, patterns: readonly string[]): boolean {
	const target = resolve(cwd);
	for (const raw of patterns) {
		const pattern = expandHome(raw.trim());
		if (!pattern) continue;
		if (/[*?]/.test(pattern)) {
			const regexp = globToRegExp(pattern.startsWith("**") || isAbsolute(pattern) ? pattern : resolve(pattern));
			for (let dir = target; ; ) {
				if (regexp.test(dir)) return true;
				const parent = resolve(dir, "..");
				if (parent === dir) break;
				dir = parent;
			}
			continue;
		}
		const prefix = resolve(pattern);
		if (target === prefix || target.startsWith(prefix.endsWith(sep) ? prefix : prefix + sep)) return true;
	}
	return false;
}

/** Validates and normalizes an http(s) server URL (no credentials, query, fragment, or trailing slash). */
export function normalizeUrl(input: string): string {
	const text = input.trim();
	let url: URL;
	try { url = new URL(text); } catch { throw new Error("the server URL is not a valid URL"); }
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("the server URL must start with http:// or https://");
	if (url.username || url.password) throw new Error("the server URL must not contain credentials");
	if (url.search || url.hash || /[?#]/.test(text)) throw new Error("the server URL must not have a query or fragment");
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}
