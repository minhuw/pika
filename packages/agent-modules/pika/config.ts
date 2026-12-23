import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { AgentHostConfig, AgentHostContext, DaemonIpcBridge } from "../host-context.ts";
import { isRecord, omitUndefined, withoutCredentials } from "./util.ts";

export type PikaHostConfig = AgentHostConfig;

export interface PikaConfig {
	serverUrl?: string;
	exclude: string[];
}

export type ConfigResult =
	| { enabled: true; config: PikaConfig }
	| { enabled: false; reason: string; serverUrl?: string; unconfigured?: true };

export interface MemorySettings { autoDream: boolean; dreamIdleMinutes: number; dreamModel?: string }
export interface RelaySettings { sideAnswers: boolean; sideAnswerSeconds: number }

export type DaemonAccessResult =
	| { ok: true; daemon: DaemonIpcBridge; config: PikaConfig; serverUrl: string }
	| { ok: false; kind: "disabled"; cause: string }
	| { ok: false; kind: "unconfigured" | "excluded"; cause?: undefined };

const MAX_TIMER_MS = 2 ** 31 - 1;
export const MAX_DREAM_IDLE_MINUTES = Math.floor(MAX_TIMER_MS / 60_000);
const MEMORY_DEFAULTS: Readonly<MemorySettings> = { autoDream: true, dreamIdleMinutes: 20 };
const RELAY_DEFAULTS: Readonly<RelaySettings> = { sideAnswers: true, sideAnswerSeconds: 60 };

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0) : []);
const bounded = (v: unknown, min: number, exclusive: boolean, max: number, fallback: number): number =>
	typeof v === "number" && Number.isFinite(v) && (exclusive ? v > min : v >= min) ? Math.min(v, max) : fallback;

/** Loads Pika worker runtime config from `host` (zero credentials / zero `pkn_`), respecting `PIKA_DISABLED=1`. */
export function loadConfig(host?: AgentHostContext, env: NodeJS.ProcessEnv = process.env): ConfigResult {
	const hostConfig = host?.config;
	const rawUrl = str(hostConfig?.serverUrl);
	let validUrl: string | undefined;
	let urlError: string | undefined;
	if (rawUrl) {
		try { validUrl = normalizeUrl(rawUrl); } catch (error) { urlError = (error as Error).message; }
	}
	const safeUrl = validUrl ? { serverUrl: validUrl } : {};

	if (env.PIKA_DISABLED === "1") return { enabled: false, reason: "PIKA_DISABLED=1 is set", ...safeUrl };
	if (hostConfig?.disabled === true) return { enabled: false, reason: "disabled by host-config", ...safeUrl };
	if (urlError !== undefined) return { enabled: false, reason: `invalid server url in host-config: ${urlError}` };
	if (!host?.daemon) return { enabled: false, reason: "no daemon IPC bridge provided by pika-node", ...safeUrl, unconfigured: true };

	return {
		enabled: true,
		config: omitUndefined({
			serverUrl: validUrl,
			exclude: strList(hostConfig?.exclude),
		}),
	};
}

export function checkDaemonAccess(host: AgentHostContext | undefined, cwd: string, env: NodeJS.ProcessEnv = process.env): DaemonAccessResult {
	const cfg = loadConfig(host, env);
	if (!cfg.enabled) {
		return cfg.unconfigured
			? { ok: false, kind: "unconfigured" }
			: { ok: false, kind: "disabled", cause: withoutCredentials(cfg.reason) };
	}
	if (isExcluded(cwd, cfg.config.exclude)) return { ok: false, kind: "excluded" };
	return { ok: true, daemon: host!.daemon!, config: cfg.config, serverUrl: cfg.config.serverUrl ?? "pika server" };
}

export function requireDaemonAccess(host: AgentHostContext | undefined, cwd: string, feature: string): { daemon: DaemonIpcBridge; serverUrl: string } {
	const access = checkDaemonAccess(host, cwd);
	if (access.ok) return { daemon: access.daemon, serverUrl: access.serverUrl };
	if (access.kind === "disabled") throw new Error(`${feature} is off because pika is disabled: ${access.cause}. Tell the user; /pika shows why.`);
	if (access.kind === "unconfigured") throw new Error(`${feature} needs pika-node connected to a pika server, and it is not configured.`);
	throw new Error(`pika's exclude list covers this session's working directory (${cwd}), so ${feature} is off in this session.`);
}

export function loadMemorySettings(host?: AgentHostContext): MemorySettings {
	const raw = host?.config.memory;
	const { autoDream, dreamIdleMinutes, dreamModel } = isRecord(raw) ? raw : {};
	const model = str(dreamModel);
	const slash = model.indexOf("/");
	return omitUndefined({
		autoDream: typeof autoDream === "boolean" ? autoDream : MEMORY_DEFAULTS.autoDream,
		dreamIdleMinutes: bounded(dreamIdleMinutes, 1, false, MAX_DREAM_IDLE_MINUTES, MEMORY_DEFAULTS.dreamIdleMinutes),
		dreamModel: slash > 0 && slash < model.length - 1 ? model : undefined,
	});
}

export function loadRelaySettings(host?: AgentHostContext): RelaySettings {
	const raw = host?.config.relay;
	const { sideAnswers, sideAnswerSeconds } = isRecord(raw) ? raw : {};
	return {
		sideAnswers: typeof sideAnswers === "boolean" ? sideAnswers : RELAY_DEFAULTS.sideAnswers,
		sideAnswerSeconds: bounded(sideAnswerSeconds, 0, true, MAX_TIMER_MS / 1000, RELAY_DEFAULTS.sideAnswerSeconds),
	};
}

const expandHome = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

/** `path` with its symbolic links resolved, as far as it exists. */
function realPath(path: string): string {
	try { return realpathSync.native(path); } catch {
		const parent = dirname(path);
		return parent === path ? path : join(realPath(parent), basename(path));
	}
}

const withSep = (dir: string) => (dir.endsWith(sep) ? dir : dir + sep);

/** Matches `glob` below `directory`, whose own characters are all literal. */
function globToRegExp(glob: string, directory = ""): RegExp {
	let source = directory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i]!;
		if (c === "*" && glob[i + 1] === "*") { source += ".*"; i++; }
		else if (c === "*") source += "[^/\\\\]*";
		else if (c === "?") source += "[^/\\\\]";
		else source += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`);
}

function matchesSelfOrAncestor(path: string, regexp: RegExp): boolean {
	for (let dir = path; ; ) {
		if (regexp.test(dir)) return true;
		const parent = resolve(dir, "..");
		if (parent === dir) return false;
		dir = parent;
	}
}

/**
 * True when `cwd` is under a plain prefix pattern or `cwd`/an ancestor matches a glob pattern.
 * Both are compared as written and with symbolic links resolved (for globs, the literal prefix before the first wildcard).
 */
export function isExcluded(cwd: string, patterns: readonly string[]): boolean {
	const target = resolve(cwd);
	const realTarget = realPath(target);
	for (const raw of patterns) {
		const pattern = expandHome(raw.trim());
		if (!pattern) continue;
		if (/[*?]/.test(pattern)) {
			const glob = pattern.startsWith("**") || isAbsolute(pattern) ? pattern : resolve(pattern);
			if (matchesSelfOrAncestor(target, globToRegExp(glob))) return true;
			const lead = glob.slice(0, glob.lastIndexOf(sep, glob.search(/[*?]/)) + 1);
			if (matchesSelfOrAncestor(realTarget, globToRegExp(glob.slice(lead.length), lead && withSep(realPath(lead))))) return true;
			continue;
		}
		const prefix = resolve(pattern);
		if (withSep(target).startsWith(withSep(prefix)) || withSep(realTarget).startsWith(withSep(realPath(prefix)))) return true;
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
