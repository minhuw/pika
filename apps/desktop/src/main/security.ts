import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, posix } from "node:path";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

const EXCLUDED_REL_PREFIXES = [
	"/auth/client/authorize",
	"/api/v1/auth/clients/token",
	"/api/v1/nodes/join",
	"/api/v1/login",
	"/api/ingest",
	"/api/agent",
	"/api/relay/v1",
	"/api/relay/v2",
	"/api/node/v1",
	"/api/pair/v1",
	"/api/admin",
] as const;

const NODE_CONNECT_REL_PATH = "/api/v1/node/connect";

export interface PikaTarget {
	origin: string;
	basePath: string;
}

export type ParsedServerUrl =
	| { ok: true; origin: string; basePath: string; serverUrl: string }
	| { ok: false; error: string };

/** Normalizes a base path to "/" or "/prefix" without a trailing slash. */
export function normalizeBasePath(value: string | null | undefined): string {
	const trimmed = (value ?? "").trim();
	if (!trimmed) return "/";
	const withLead = (trimmed.startsWith("/") ? trimmed : `/${trimmed}`).replace(/\/{2,}/g, "/");
	const stripped = withLead.replace(/\/+$/, "");
	return stripped === "" ? "/" : stripped;
}

/** Formats an origin and normalized basePath as a full server URL, or `""` if origin is empty. */
export function formatServerUrl(origin: string, basePath: string): string {
	if (!origin) return "";
	return basePath === "/" ? origin : `${origin}${basePath}`;
}

export function parseServerUrl(raw: string | undefined | null): ParsedServerUrl {
	const trimmed = (raw ?? "").trim();
	if (!trimmed) return { ok: false, error: "Server URL is required." };
	if (CONTROL_CHAR_RE.test(trimmed)) return { ok: false, error: "Server URL contains invalid characters." };
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { ok: false, error: "Invalid server URL." };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { ok: false, error: "Server URL must use http:// or https://." };
	}
	if (parsed.username || parsed.password) {
		return { ok: false, error: "Server URL must not include embedded credentials." };
	}
	const basePath = normalizeBasePath(parsed.pathname);
	return { ok: true, origin: parsed.origin, basePath, serverUrl: formatServerUrl(parsed.origin, basePath) };
}

export function isAllowedExternalUrl(raw: string): boolean {
	if (!raw || CONTROL_CHAR_RE.test(raw)) return false;
	try {
		const parsed = new URL(raw);
		return parsed.protocol === "https:" && !parsed.username && !parsed.password;
	} catch {
		return false;
	}
}

export function isWithinAppOrigin(raw: string): boolean {
	if (!raw || CONTROL_CHAR_RE.test(raw)) return false;
	try {
		const parsed = new URL(raw);
		return (
			parsed.protocol === "app:" &&
			parsed.hostname === "pika" &&
			!parsed.port &&
			!parsed.username &&
			!parsed.password
		);
	} catch {
		return false;
	}
}

/**
 * Validates an opt-in local Vite dev server URL (`PIKA_DESKTOP_DEV_URL`) for unpackaged development HMR.
 * Always returns `null` when packaged, and accepts only explicit-port `http://127.0.0.1:<port>` or
 * `http://localhost:<port>` without credentials.
 */
export function resolveDevRendererUrl(raw: string | undefined | null, isPackaged: boolean): string | null {
	if (isPackaged) return null;
	const trimmed = (raw ?? "").trim();
	if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:") return null;
	if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return null;
	if (!parsed.port || parsed.username || parsed.password) return null;
	return parsed.origin;
}

/**
 * Checks whether a navigation or permission origin belongs to the app's trusted renderer (`app://pika`, or
 * an explicit unpackaged loopback dev origin from `resolveDevRendererUrl`).
 */
export function isAllowedRendererUrl(raw: string, devOrigin?: string | null): boolean {
	if (isWithinAppOrigin(raw)) return true;
	if (!devOrigin || !raw || CONTROL_CHAR_RE.test(raw)) return false;
	try {
		const parsed = new URL(raw);
		return !parsed.username && !parsed.password && parsed.origin === devOrigin;
	} catch {
		return false;
	}
}

function normalizePathname(rawPath: string): string | null {
	if (rawPath.includes("\0") || rawPath.includes("\\")) return null;
	const collapsed = (rawPath.startsWith("/") ? rawPath : `/${rawPath}`).replace(/\/{2,}/g, "/");
	if (collapsed.split("/").includes("..")) return null;
	const normalized = posix.normalize(collapsed);
	if (normalized.split("/").includes("..")) return null;
	return normalized;
}

function isExcludedRelPath(rel: string, allowPublicApi: boolean): boolean {
	const p = rel.replace(/\/+$/, "").toLowerCase() || "/";
	if (!allowPublicApi && (p === "/api/public/v1" || p.startsWith("/api/public/v1/"))) {
		return true;
	}
	for (const prefix of EXCLUDED_REL_PREFIXES) {
		if (p === prefix || p.startsWith(`${prefix}/`)) {
			return true;
		}
	}
	return false;
}

/**
 * Matches only requests targeting `<PIKA_ORIGIN><basePath>/*` for owner-authenticated routes.
 * Rejects sibling prefixes (e.g. `/u/alice2` when basePath is `/u/alice`), `/api/public/v1/*`,
 * PKCE authorize/token endpoints, embedded credentials, path traversal, and third-party origins.
 */
export function isAuthorizedPikaUrl(
	rawUrl: string,
	target: PikaTarget | null | undefined,
	options: { allowPublicApi?: boolean } = {},
): boolean {
	if (!target?.origin) return false;
	let reqUrl: URL;
	let targetUrl: URL;
	try {
		reqUrl = new URL(rawUrl);
		targetUrl = new URL(target.origin);
	} catch {
		return false;
	}
	if (reqUrl.username || reqUrl.password || targetUrl.username || targetUrl.password) return false;
	if (reqUrl.host !== targetUrl.host) return false;
	const expectedHttp = targetUrl.protocol;
	const expectedWs = expectedHttp === "https:" ? "wss:" : expectedHttp === "http:" ? "ws:" : null;
	if (!expectedWs) return false;
	if (reqUrl.protocol !== expectedHttp && reqUrl.protocol !== expectedWs) return false;

	const normRaw = normalizePathname(reqUrl.pathname);
	if (!normRaw) return false;
	let decodedPath: string;
	try {
		decodedPath = decodeURIComponent(reqUrl.pathname);
	} catch {
		return false;
	}
	const normDecoded = normalizePathname(decodedPath);
	if (!normDecoded) return false;

	const basePath = normalizeBasePath(target.basePath);
	const matchesBase = (p: string): boolean => basePath === "/" || p === basePath || p.startsWith(`${basePath}/`);
	if (!matchesBase(normRaw) || !matchesBase(normDecoded)) {
		return false;
	}

	const extractRel = (p: string): string => (basePath === "/" ? p : p.slice(basePath.length) || "/");
	const relRaw = extractRel(normRaw);
	const relDecoded = extractRel(normDecoded);
	const allowPublicApi = Boolean(options.allowPublicApi);

	if (isExcludedRelPath(relRaw, allowPublicApi) || isExcludedRelPath(relDecoded, allowPublicApi)) {
		return false;
	}

	const normRelRaw = relRaw.replace(/\/+$/, "").toLowerCase() || "/";
	const normRelDecoded = relDecoded.replace(/\/+$/, "").toLowerCase() || "/";
	if (normRelRaw === NODE_CONNECT_REL_PATH || normRelDecoded === NODE_CONNECT_REL_PATH) {
		if (reqUrl.hash) return false;
		if (reqUrl.search) {
			const entries = [...reqUrl.searchParams.entries()];
			if (entries.length !== 1 || entries[0]?.[0] !== "v" || entries[0]?.[1] !== "2") {
				return false;
			}
		}
	}

	return true;
}

export function buildCspHeader(pikaOrigin?: string | null): string {
	const parsed = pikaOrigin ? parseServerUrl(pikaOrigin) : null;
	const origin = parsed?.ok ? parsed.origin : null;
	const wsOrigin = origin ? origin.replace(/^http/i, "ws") : null;
	const imgSrc = origin ? `'self' data: blob: ${origin}` : "'self' data: blob:";
	const connectSrc = origin && wsOrigin ? `'self' ${origin} ${wsOrigin}` : "'self'";
	return [
		"default-src 'self'",
		"script-src 'self'",
		"style-src 'self' 'unsafe-inline'",
		`img-src ${imgSrc}`,
		"media-src 'self' blob:",
		"font-src 'self' data:",
		`connect-src ${connectSrc}`,
		"worker-src 'self' blob:",
		"object-src 'none'",
		"base-uri 'none'",
		"frame-ancestors 'none'",
	].join("; ");
}

export function resolveSafeUpdateOrigin(
	updateUrlRaw: string | undefined | null,
	pikaOrigin: string | undefined | null,
): string | null {
	const trimmed = (updateUrlRaw ?? "").trim();
	if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
	let parsedUpdate: URL;
	try {
		parsedUpdate = new URL(trimmed);
	} catch {
		return null;
	}
	if (parsedUpdate.protocol !== "https:") return null;
	if (parsedUpdate.username || parsedUpdate.password) return null;
	if (pikaOrigin) {
		const parsedPika = parseServerUrl(pikaOrigin);
		if (parsedPika.ok) {
			const parsedPikaOrigin = new URL(parsedPika.origin);
			if (
				parsedUpdate.origin === parsedPika.origin ||
				parsedUpdate.hostname.toLowerCase() === parsedPikaOrigin.hostname.toLowerCase()
			) {
				return null;
			}
		}
	}
	return parsedUpdate.origin;
}

export interface OpenExternalDeps {
	openExternal?: (url: string) => Promise<void> | void;
	logPath?: string;
	disableOpenExternal?: boolean;
	allowConfiguredHttpOrigin?: string;
}

export async function safeOpenExternal(rawUrl: string, deps: OpenExternalDeps = {}): Promise<boolean> {
	let allowed = isAllowedExternalUrl(rawUrl);
	if (!allowed && deps.allowConfiguredHttpOrigin && rawUrl && !CONTROL_CHAR_RE.test(rawUrl)) {
		try {
			const parsed = new URL(rawUrl);
			allowed =
				parsed.protocol === "http:" &&
				!parsed.username &&
				!parsed.password &&
				parsed.origin === deps.allowConfiguredHttpOrigin &&
				(parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
		} catch {
			allowed = false;
		}
	}
	if (!allowed) return false;

	if (deps.logPath) {
		mkdirSync(dirname(deps.logPath), { recursive: true });
		appendFileSync(deps.logPath, `${rawUrl}\n`, "utf8");
	}
	if (!deps.disableOpenExternal && !deps.logPath && deps.openExternal) {
		await deps.openExternal(rawUrl);
	}
	return true;
}

export function openExternalWithEnv(
	rawUrl: string,
	openExternal: (url: string) => Promise<void> | void,
	allowConfiguredHttpOrigin?: string,
): Promise<boolean> {
	return safeOpenExternal(rawUrl, {
		openExternal,
		logPath: process.env.PIKA_DESKTOP_TEST_OPEN_EXTERNAL_LOG,
		disableOpenExternal: process.env.PIKA_DESKTOP_DISABLE_OPEN_EXTERNAL === "1",
		...(allowConfiguredHttpOrigin ? { allowConfiguredHttpOrigin } : {}),
	});
}
