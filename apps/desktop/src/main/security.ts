import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, posix } from "node:path";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const isLoopbackHost = (hostname: string): boolean => {
	const host = hostname.trim().toLowerCase();
	return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
};
const EXCLUDED_REL_PREFIXES = [
	"/auth",
	"/api/node",
	"/api/public/webhooks",
	"/api/v1/login",
	"/api/v1/logout",
	"/__internal",
] as const;
const NODE_CONNECT_REL_PATH = "/api/v1/node/connect";

export interface PikaTarget {
	origin: string;
	basePath: string;
}

export type ParsedServerUrl =
	| { ok: true; origin: string; basePath: string; serverUrl: string }
	| { ok: false; error: string };

const hasUserInfo = (url: URL): boolean => Boolean(url.username || url.password);

function parseCleanUrl(raw: string | undefined | null): URL | null {
	const trimmed = (raw ?? "").trim();
	if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
	try {
		return new URL(trimmed);
	} catch {
		return null;
	}
}

/** Normalizes a base path to "/" or "/prefix" without a trailing slash. */
export function normalizeBasePath(value: string | null | undefined): string {
	const trimmed = (value ?? "").trim();
	if (!trimmed) return "/";
	const stripped = (trimmed.startsWith("/") ? trimmed : `/${trimmed}`).replace(/\/{2,}/g, "/").replace(/\/+$/, "");
	return stripped || "/";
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
	const parsed = parseCleanUrl(trimmed);
	if (!parsed) return { ok: false, error: "Invalid server URL." };
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { ok: false, error: "Server URL must use http:// or https://." };
	}
	if (hasUserInfo(parsed)) return { ok: false, error: "Server URL must not include embedded credentials." };
	const basePath = normalizeBasePath(parsed.pathname);
	return { ok: true, origin: parsed.origin, basePath, serverUrl: formatServerUrl(parsed.origin, basePath) };
}

export function isAllowedExternalUrl(raw: string): boolean {
	const parsed = parseCleanUrl(raw);
	if (!parsed || hasUserInfo(parsed)) return false;
	if (parsed.protocol === "https:") return true;
	// Allow loopback HTTP preview servers (e.g. http://localhost:5173) to open in the user's browser.
	return parsed.protocol === "http:" && isLoopbackHost(parsed.hostname) && Boolean(parsed.port);
}

export function isWithinAppOrigin(raw: string): boolean {
	const parsed = parseCleanUrl(raw);
	return Boolean(parsed && parsed.protocol === "app:" && parsed.hostname === "pika" && !parsed.port && !hasUserInfo(parsed));
}

/** Validates an opt-in loopback Vite dev server URL (`PIKA_DESKTOP_DEV_URL`) when unpackaged. */
export function resolveDevRendererUrl(raw: string | undefined | null, isPackaged: boolean): string | null {
	if (isPackaged) return null;
	const parsed = parseCleanUrl(raw);
	if (!parsed || parsed.protocol !== "http:" || !isLoopbackHost(parsed.hostname) || !parsed.port || hasUserInfo(parsed)) {
		return null;
	}
	return parsed.origin;
}

/** Checks whether a navigation or permission origin belongs to the app's trusted renderer. */
export function isAllowedRendererUrl(raw: string, devOrigin?: string | null): boolean {
	if (isWithinAppOrigin(raw)) return true;
	if (!devOrigin) return false;
	const parsed = parseCleanUrl(raw);
	return Boolean(parsed && !hasUserInfo(parsed) && parsed.origin === devOrigin);
}

function normalizePathname(rawPath: string): string | null {
	if (rawPath.includes("\0") || rawPath.includes("\\")) return null;
	const collapsed = (rawPath.startsWith("/") ? rawPath : `/${rawPath}`).replace(/\/{2,}/g, "/");
	if (collapsed.split("/").includes("..")) return null;
	const normalized = posix.normalize(collapsed);
	return normalized.split("/").includes("..") ? null : normalized;
}

const canonicalRel = (rel: string): string => rel.replace(/\/+$/, "").toLowerCase() || "/";

function isExcludedRelPath(rel: string, allowPublicApi: boolean): boolean {
	const p = canonicalRel(rel);
	if (!allowPublicApi && (p === "/api/public" || p.startsWith("/api/public/"))) return true;
	return EXCLUDED_REL_PREFIXES.some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
}

/**
 * Matches only requests targeting `<PIKA_ORIGIN><basePath>/*` for owner-authenticated routes.
 * Rejects sibling prefixes, `/api/public/*`, `/api/node/*`, `/auth/*`, login/logout, credentials, and traversal.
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
	if (hasUserInfo(reqUrl) || hasUserInfo(targetUrl) || reqUrl.host !== targetUrl.host) return false;
	const expectedHttp = targetUrl.protocol;
	const expectedWs = expectedHttp === "https:" ? "wss:" : expectedHttp === "http:" ? "ws:" : null;
	if (!expectedWs || (reqUrl.protocol !== expectedHttp && reqUrl.protocol !== expectedWs)) return false;

	const normRaw = normalizePathname(reqUrl.pathname);
	let decodedPath: string;
	try {
		decodedPath = decodeURIComponent(reqUrl.pathname);
	} catch {
		return false;
	}
	const normDecoded = normalizePathname(decodedPath);
	if (!normRaw || !normDecoded) return false;

	const basePath = normalizeBasePath(target.basePath);
	const matchesBase = (p: string): boolean => basePath === "/" || p === basePath || p.startsWith(`${basePath}/`);
	if (!matchesBase(normRaw) || !matchesBase(normDecoded)) return false;

	const extractRel = (p: string): string => (basePath === "/" ? p : p.slice(basePath.length) || "/");
	const relRaw = extractRel(normRaw);
	const relDecoded = extractRel(normDecoded);
	const allowPublicApi = Boolean(options.allowPublicApi);
	if (isExcludedRelPath(relRaw, allowPublicApi) || isExcludedRelPath(relDecoded, allowPublicApi)) return false;

	if (canonicalRel(relRaw) === NODE_CONNECT_REL_PATH || canonicalRel(relDecoded) === NODE_CONNECT_REL_PATH) {
		if (reqUrl.hash) return false;
		if (reqUrl.search) {
			const entries = [...reqUrl.searchParams.entries()];
			if (entries.length !== 1 || entries[0]?.[0] !== "v" || entries[0]?.[1] !== "2") return false;
		}
	}
	return true;
}

export function buildCspHeader(pikaOrigin?: string | null): string {
	const parsed = pikaOrigin ? parseServerUrl(pikaOrigin) : null;
	const origin = parsed?.ok ? parsed.origin : null;
	const wsOrigin = origin ? origin.replace(/^http/i, "ws") : null;
	return [
		"default-src 'self'",
		"script-src 'self' 'wasm-unsafe-eval'",
		"style-src 'self' 'unsafe-inline'",
		`img-src ${origin ? `'self' data: blob: ${origin}` : "'self' data: blob:"}`,
		"media-src 'self' blob:",
		"font-src 'self' data:",
		`connect-src ${origin && wsOrigin ? `'self' ${origin} ${wsOrigin}` : "'self'"}`,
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
	const parsedUpdate = parseCleanUrl(updateUrlRaw);
	if (!parsedUpdate || parsedUpdate.protocol !== "https:" || hasUserInfo(parsedUpdate)) return null;
	if (pikaOrigin) {
		const parsedPika = parseServerUrl(pikaOrigin);
		if (parsedPika.ok) {
			const pikaHost = new URL(parsedPika.origin).hostname.toLowerCase();
			if (parsedUpdate.origin === parsedPika.origin || parsedUpdate.hostname.toLowerCase() === pikaHost) {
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
	if (!allowed && deps.allowConfiguredHttpOrigin) {
		const parsed = parseCleanUrl(rawUrl);
		allowed = Boolean(
			parsed &&
				parsed.protocol === "http:" &&
				!hasUserInfo(parsed) &&
				parsed.origin === deps.allowConfiguredHttpOrigin &&
				isLoopbackHost(parsed.hostname),
		);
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
