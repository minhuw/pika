import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { getHostConfig, RUNTIME_REGISTRY_KEYS, type RuntimeHostConfig } from "../runtime-registry.ts";
import { isRecord, omitUndefined } from "./util.ts";

export const HOST_CONFIG_KEY = RUNTIME_REGISTRY_KEYS.hostConfig;
export type PikaHostConfig = RuntimeHostConfig;

export interface PikaConfig { url: string; token: string; exclude: string[]; spoolDir?: string }
export type ConfigResult =
	| { enabled: true; config: PikaConfig }
	| { enabled: false; reason: string; url?: string; unconfigured?: true };
export interface MemorySettings { autoDream: boolean; dreamIdleMinutes: number; dreamModel?: string }
export interface RelaySettings { sideAnswers: boolean; sideAnswerSeconds: number }

const MAX_TIMER_MS = 2 ** 31 - 1;
export const MAX_DREAM_IDLE_MINUTES = Math.floor(MAX_TIMER_MS / 60_000);
const MEMORY_DEFAULTS: Readonly<MemorySettings> = { autoDream: true, dreamIdleMinutes: 20 };
const RELAY_DEFAULTS: Readonly<RelaySettings> = { sideAnswers: true, sideAnswerSeconds: 60 };

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : []);
const bounded = (v: unknown, min: number, exclusive: boolean, max: number, fallback: number): number =>
	typeof v === "number" && Number.isFinite(v) && (exclusive ? v > min : v >= min) ? Math.min(v, max) : fallback;

/** Loads Pika runtime config strictly from `getHostConfig()`, respecting `PIKA_DISABLED=1`. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ConfigResult {
	const hostConfig = getHostConfig();
	if (hostConfig === undefined) {
		if (env.PIKA_DISABLED === "1") return { enabled: false, reason: "PIKA_DISABLED=1 is set" };
		return { enabled: false, reason: "no host-config provided by pika-node", unconfigured: true };
	}

	const rawUrl = str(hostConfig.url);
	const token = str(hostConfig.token);
	const nodeHome = str(hostConfig.nodeHome);
	let validUrl: string | undefined;
	let urlError: string | undefined;
	if (rawUrl) {
		try { validUrl = normalizeUrl(rawUrl); } catch (error) { urlError = (error as Error).message; }
	}
	const safeUrl = validUrl ? { url: validUrl } : {};

	if (env.PIKA_DISABLED === "1") return { enabled: false, reason: "PIKA_DISABLED=1 is set", ...safeUrl };
	if (hostConfig.disabled === true) return { enabled: false, reason: "disabled by host-config", ...safeUrl };
	if (!rawUrl || !token) return { enabled: false, reason: "no server url and token configured in host-config", ...safeUrl, unconfigured: true };
	if (urlError !== undefined) return { enabled: false, reason: `invalid server url in host-config: ${urlError}` };

	return {
		enabled: true,
		config: omitUndefined({
			url: validUrl!,
			token,
			exclude: strList(hostConfig.exclude),
			spoolDir: str(hostConfig.spoolDir) || (nodeHome ? join(nodeHome, "pika") : undefined),
		}),
	};
}

export function loadMemorySettings(): MemorySettings {
	const raw = getHostConfig()?.memory;
	const { autoDream, dreamIdleMinutes, dreamModel } = isRecord(raw) ? raw : {};
	const model = str(dreamModel);
	const slash = model.indexOf("/");
	return omitUndefined({
		autoDream: typeof autoDream === "boolean" ? autoDream : MEMORY_DEFAULTS.autoDream,
		dreamIdleMinutes: bounded(dreamIdleMinutes, 1, false, MAX_DREAM_IDLE_MINUTES, MEMORY_DEFAULTS.dreamIdleMinutes),
		dreamModel: slash > 0 && slash < model.length - 1 ? model : undefined,
	});
}

export function loadRelaySettings(): RelaySettings {
	const raw = getHostConfig()?.relay;
	const { sideAnswers, sideAnswerSeconds } = isRecord(raw) ? raw : {};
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
