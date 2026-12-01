import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

export const HOST_CONFIG_KEY = Symbol.for("pi-pika.host-config");

export interface PikaHostConfig {
	url?: string;
	token?: string;
	exclude?: string[];
	disabled?: boolean;
	spoolDir?: string;
	nodeHome?: string;
}

export interface PikaConfig {
	url: string;
	token: string;
	exclude: string[];
	spoolDir?: string;
}

export type ConfigResult =
	| { enabled: true; config: PikaConfig; file: string }
	| {
		enabled: false; reason: string; file: string;
		/** Validated server url, omitted when missing or invalid. */ url?: string;
		/** No server url or token is configured anywhere. */ unconfigured?: true;
		/** The file cannot be read or parsed; `reason` never embeds parser messages or file contents. */ unreadable?: true;
	};

function readHostConfig(): PikaHostConfig | undefined {
	const raw = (globalThis as Record<symbol, unknown>)[HOST_CONFIG_KEY];
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	return raw as PikaHostConfig;
}

/**
 * Reads Pika server credentials.
 * In hosted RFC-004 `agent-host` workers, `{ url, token }` comes strictly from
 * `Symbol.for("pi-pika.host-config")` (avoiding ambient `PIKA_TOKEN` env inheritance and legacy `pika.json` pairing).
 * When `host-config` is absent, reads `<agentDir>/pika.json` with `PIKA_URL`/`PIKA_TOKEN` overrides.
 */
export function loadConfig(agentDir: string, env: NodeJS.ProcessEnv = process.env): ConfigResult {
	const file = join(agentDir, "pika.json");
	const hostConfig = readHostConfig();
	if (hostConfig !== undefined) {
		const url = typeof hostConfig.url === "string" ? hostConfig.url.trim() : "";
		const token = typeof hostConfig.token === "string" ? hostConfig.token.trim() : "";
		let validUrl: string | undefined;
		let urlError: string | undefined;
		if (url) {
			try {
				validUrl = normalizeUrl(url);
			} catch (error) {
				urlError = (error as Error).message;
			}
		}
		const safeUrl = validUrl ? { url: validUrl } : {};
		if (env.PIKA_DISABLED === "1") return { enabled: false, reason: "PIKA_DISABLED=1 is set", file, ...safeUrl };
		if (hostConfig.disabled === true) return { enabled: false, reason: "disabled by host-config", file, ...safeUrl };
		if (!url || !token) {
			return { enabled: false, reason: "no server url and token configured in host-config", file, ...safeUrl, unconfigured: true };
		}
		if (urlError !== undefined) {
			return { enabled: false, reason: `invalid server url in host-config: ${urlError}`, file };
		}
		const exclude = Array.isArray(hostConfig.exclude)
			? hostConfig.exclude.filter((value): value is string => typeof value === "string" && value.length > 0)
			: [];
		const spoolDir =
			(typeof hostConfig.spoolDir === "string" && hostConfig.spoolDir.trim()) ||
			(typeof hostConfig.nodeHome === "string" && hostConfig.nodeHome.trim() ? join(hostConfig.nodeHome.trim(), "pika") : undefined);
		return {
			enabled: true,
			config: {
				url: validUrl!,
				token,
				exclude,
				...(spoolDir ? { spoolDir } : {}),
			},
			file,
		};
	}

	let raw: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
		else return { enabled: false, reason: `${file} is not a JSON object`, file };
	} catch (error) {
		if (error instanceof SyntaxError) {
			return { enabled: false, reason: `cannot parse ${file} as JSON; fix or remove it`, file, unreadable: true };
		}
		const code = typeof (error as NodeJS.ErrnoException)?.code === "string" ? (error as NodeJS.ErrnoException).code : undefined;
		if (code !== "ENOENT") {
			return { enabled: false, reason: code ? `cannot read ${file} (${code})` : `cannot read ${file}`, file, unreadable: true };
		}
	}
	const url = (env.PIKA_URL || (typeof raw.url === "string" ? raw.url : "")).trim();
	const token = (env.PIKA_TOKEN || (typeof raw.token === "string" ? raw.token : "")).trim();
	// Validate before returning on any disabled path so malformed URLs (credentials, query tokens, mistyped secrets) are never echoed.
	let validUrl: string | undefined;
	let urlError: string | undefined;
	if (url) {
		try {
			validUrl = normalizeUrl(url);
		} catch (error) {
			urlError = (error as Error).message;
		}
	}
	const safeUrl = validUrl ? { url: validUrl } : {};
	if (env.PIKA_DISABLED === "1") return { enabled: false, reason: "PIKA_DISABLED=1 is set", file, ...safeUrl };
	if (raw.enabled === false) return { enabled: false, reason: `"enabled" is false in ${file}`, file, ...safeUrl };
	if (!url || !token) return { enabled: false, reason: `no server url and token configured (${file}, PIKA_URL, PIKA_TOKEN)`, file, ...safeUrl, unconfigured: true };
	if (urlError !== undefined) {
		return { enabled: false, reason: `invalid server url in ${env.PIKA_URL ? "PIKA_URL" : file}: ${urlError}`, file };
	}
	const exclude = Array.isArray(raw.exclude) ? raw.exclude.filter((value): value is string => typeof value === "string" && value.length > 0) : [];
	return { enabled: true, config: { url: url.replace(/\/+$/, ""), token, exclude }, file };
}

/** The `memory` settings of `pika.json`, which control dreaming. */
export interface MemorySettings {
	/** Whether an idle top-level session starts a dream on its own. */
	autoDream: boolean;
	/** How long a session stays idle after its run settled before it asks for a dream. */
	dreamIdleMinutes: number;
	/** `<provider>/<model id>` for dreams; unset, a dream uses its session's model. */
	dreamModel?: string;
}

const MEMORY_DEFAULTS: Readonly<MemorySettings> = { autoDream: true, dreamIdleMinutes: 20 };
/** The longest idle wait, in whole minutes, that a timer can hold: Node fires delays past 2^31 - 1 ms at once. */
export const MAX_DREAM_IDLE_MINUTES = Math.floor((2 ** 31 - 1) / 60_000);

/** An object field of `<agentDir>/pika.json`; empty when the file, or the field, is missing or invalid. */
function readSection(agentDir: string, key: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(agentDir, "pika.json"), "utf8"));
		const value = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>)[key] : undefined;
		if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
	} catch { /* the defaults */ }
	return {};
}

/**
 * Reads `memory` from `<agentDir>/pika.json`; a missing or unreadable file and invalid values give the defaults, and
 * `dreamIdleMinutes` past `MAX_DREAM_IDLE_MINUTES` counts as that.
 */
export function loadMemorySettings(agentDir: string): MemorySettings {
	const { autoDream, dreamIdleMinutes, dreamModel } = readSection(agentDir, "memory");
	const model = typeof dreamModel === "string" ? dreamModel.trim() : "";
	const slash = model.indexOf("/");
	return {
		autoDream: typeof autoDream === "boolean" ? autoDream : MEMORY_DEFAULTS.autoDream,
		dreamIdleMinutes: typeof dreamIdleMinutes === "number" && Number.isFinite(dreamIdleMinutes) && dreamIdleMinutes >= 1
			? Math.min(dreamIdleMinutes, MAX_DREAM_IDLE_MINUTES) : MEMORY_DEFAULTS.dreamIdleMinutes,
		...(slash > 0 && slash < model.length - 1 ? { dreamModel: model } : {}),
	};
}

/** The `relay` settings of `pika.json`, which control side answers. */
export interface RelaySettings {
	/** Whether a busy session answers another session's waiting message from its conversation, beside the turn. */
	sideAnswers: boolean;
	/** How long such a message waits unread before that side request. */
	sideAnswerSeconds: number;
}

const RELAY_DEFAULTS: Readonly<RelaySettings> = { sideAnswers: true, sideAnswerSeconds: 60 };

/**
 * Reads `relay` from `<agentDir>/pika.json` as `loadMemorySettings` reads `memory`; any positive number of seconds is
 * valid, up to the longest delay a timer can hold.
 */
export function loadRelaySettings(agentDir: string): RelaySettings {
	const { sideAnswers, sideAnswerSeconds } = readSection(agentDir, "relay");
	return {
		sideAnswers: typeof sideAnswers === "boolean" ? sideAnswers : RELAY_DEFAULTS.sideAnswers,
		sideAnswerSeconds: typeof sideAnswerSeconds === "number" && Number.isFinite(sideAnswerSeconds) && sideAnswerSeconds > 0
			? Math.min(sideAnswerSeconds, (2 ** 31 - 1) / 1000) : RELAY_DEFAULTS.sideAnswerSeconds,
	};
}

function expandHome(pattern: string): string {
	return pattern === "~" ? homedir() : pattern.startsWith("~/") ? join(homedir(), pattern.slice(2)) : pattern;
}

function globToRegExp(glob: string): RegExp {
	let source = "";
	for (let i = 0; i < glob.length; i++) {
		const char = glob[i]!;
		if (char === "*" && glob[i + 1] === "*") { source += ".*"; i++; }
		else if (char === "*") source += "[^/\\\\]*";
		else if (char === "?") source += "[^/\\\\]";
		else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`);
}

/**
 * A cwd is excluded when a pattern is a prefix directory of it, or a glob matching it or one of its
 * ancestors. Relative patterns resolve against pi's start directory, except globs starting with `**`.
 */
export function isExcluded(cwd: string, patterns: readonly string[]): boolean {
	const target = resolve(cwd);
	for (const rawPattern of patterns) {
		const pattern = expandHome(rawPattern.trim());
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

/**
 * The server URL as pika stores it: http(s) only, without credentials, a query, or a fragment, and
 * with the server's base path kept but no trailing slash. Messages never repeat the input, which
 * may be a mistyped token.
 */
export function normalizeUrl(input: string): string {
	const text = input.trim();
	let url: URL;
	try { url = new URL(text); } catch { throw new Error("the server URL is not a valid URL"); }
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("the server URL must start with http:// or https://");
	if (url.username || url.password) throw new Error("the server URL must not contain credentials");
	if (url.search || url.hash || /[?#]/.test(text)) throw new Error("the server URL must not have a query or fragment");
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}
