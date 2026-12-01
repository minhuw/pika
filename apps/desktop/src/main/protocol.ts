import { readFile, stat } from "node:fs/promises";
import { extname, posix, resolve, sep } from "node:path";
import type { DesktopConfig } from "../shared/ipc";
import { buildCspHeader, isWithinAppOrigin, normalizeBasePath } from "./security";

const MIME_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".wasm": "application/wasm",
	".txt": "text/plain; charset=utf-8",
	".map": "application/json; charset=utf-8",
};

function escapeHtmlAttr(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

export function injectDesktopMeta(html: string, config: DesktopConfig): string {
	const basePath = normalizeBasePath(config.basePath);
	const apiBase =
		config.paired && config.origin
			? basePath === "/"
				? config.origin
				: `${config.origin}${basePath}`
			: "";

	const cleaned = html
		.replace(/(src|href)=(["'])\.\//gi, "$1=$2/")
		.replace(/<meta\s+name=["']pika-base["'][^>]*>\s*/gi, "")
		.replace(/<meta\s+name=["']pika-storage-base["'][^>]*>\s*/gi, "")
		.replace(/<meta\s+name=["']pika-api-base["'][^>]*>\s*/gi, "");

	const metas = [
		`<meta name="pika-base" content="/" />`,
		`<meta name="pika-storage-base" content="${escapeHtmlAttr(basePath)}" />`,
		...(apiBase ? [`<meta name="pika-api-base" content="${escapeHtmlAttr(apiBase)}" />`] : []),
	].join("\n\t\t");

	if (/<head[^>]*>/i.test(cleaned)) {
		return cleaned.replace(/<head([^>]*)>/i, `<head$1>\n\t\t${metas}`);
	}
	return `${metas}\n${cleaned}`;
}

export function resolveSafeDistFile(webDistDir: string, urlPathname: string): string | null {
	if (urlPathname.includes("\0")) return null;
	let decoded: string;
	try {
		decoded = decodeURIComponent(urlPathname);
	} catch {
		return null;
	}
	if (decoded.includes("\0") || decoded.includes("\\")) return null;
	if (decoded.split("/").some((segment) => segment === "..")) return null;
	const normalized = posix.normalize(decoded.startsWith("/") ? decoded : `/${decoded}`);
	if (normalized.includes("..")) return null;
	const rel = normalized.replace(/^\/+/, "");
	const root = resolve(webDistDir);
	const candidate = rel ? resolve(root, rel) : resolve(root, "index.html");
	if (candidate !== root && !candidate.startsWith(root + sep)) return null;
	return candidate;
}

async function isRegularFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

export async function handleAppProtocolRequest(
	request: Request,
	webDistDir: string,
	getConfig: () => DesktopConfig,
): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("Method Not Allowed", {
			status: 405,
			headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" },
		});
	}

	let parsed: URL;
	try {
		parsed = new URL(request.url);
	} catch {
		return new Response("Bad Request", { status: 400 });
	}
	if (!isWithinAppOrigin(request.url)) {
		return new Response("Not Found", { status: 404 });
	}

	const config = getConfig();
	const csp = buildCspHeader(config.origin);
	const baseHeaders: Record<string, string> = {
		"content-security-policy": csp,
		"x-content-type-options": "nosniff",
	};

	const safePath = resolveSafeDistFile(webDistDir, parsed.pathname);
	if (!safePath) {
		return new Response("Forbidden", { status: 403, headers: baseHeaders });
	}

	const isAssetRoute = parsed.pathname === "/assets" || parsed.pathname.startsWith("/assets/");
	if (await isRegularFile(safePath)) {
		const ext = extname(safePath).toLowerCase();
		const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
		if (ext === ".html") {
			const html = injectDesktopMeta(await readFile(safePath, "utf8"), config);
			return new Response(request.method === "HEAD" ? null : html, {
				status: 200,
				headers: { ...baseHeaders, "content-type": contentType, "cache-control": "no-store" },
			});
		}
		const bytes = await readFile(safePath);
		return new Response(request.method === "HEAD" ? null : bytes, {
			status: 200,
			headers: {
				...baseHeaders,
				"content-type": contentType,
				"cache-control": isAssetRoute ? "public, max-age=31536000, immutable" : "no-store",
			},
		});
	}

	// Never fall back missing /assets/* to index.html.
	if (isAssetRoute) {
		return new Response("Not Found", {
			status: 404,
			headers: { ...baseHeaders, "content-type": "text/plain; charset=utf-8" },
		});
	}

	const indexPath = resolve(webDistDir, "index.html");
	if (!(await isRegularFile(indexPath))) {
		return new Response("Renderer bundle missing", {
			status: 500,
			headers: { ...baseHeaders, "content-type": "text/plain; charset=utf-8" },
		});
	}
	const html = injectDesktopMeta(await readFile(indexPath, "utf8"), config);
	return new Response(request.method === "HEAD" ? null : html, {
		status: 200,
		headers: {
			...baseHeaders,
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store",
		},
	});
}
