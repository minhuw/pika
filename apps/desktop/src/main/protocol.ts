import { createReadStream, type Stats } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, posix, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import type { DesktopConfig } from "../shared/ipc";
import { buildCspHeader, formatServerUrl, isWithinAppOrigin, normalizeBasePath } from "./security";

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

const escapeHtmlAttr = (value: string): string =>
	value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function injectDesktopMeta(html: string, config: DesktopConfig): string {
	const basePath = normalizeBasePath(config.basePath);
	const apiBase = config.paired ? formatServerUrl(config.origin, basePath) : "";
	const cleaned = html
		.replace(/(src|href)=(["'])\.\//gi, "$1=$2/")
		.replace(/<meta\s+name=["']pika-(?:base|storage-base|api-base)["'][^>]*>\s*/gi, "");
	const metas = [
		`<meta name="pika-base" content="/" />`,
		`<meta name="pika-storage-base" content="${escapeHtmlAttr(basePath)}" />`,
		...(apiBase ? [`<meta name="pika-api-base" content="${escapeHtmlAttr(apiBase)}" />`] : []),
	].join("\n\t\t");
	return /<head[^>]*>/i.test(cleaned) ? cleaned.replace(/<head([^>]*)>/i, `<head$1>\n\t\t${metas}`) : `${metas}\n${cleaned}`;
}

export function resolveSafeDistFile(webDistDir: string, urlPathname: string): string | null {
	if (urlPathname.includes("\0")) return null;
	let decoded: string;
	try {
		decoded = decodeURIComponent(urlPathname);
	} catch {
		return null;
	}
	if (decoded.includes("\0") || decoded.includes("\\") || decoded.split("/").includes("..")) return null;
	const normalized = posix.normalize(decoded.startsWith("/") ? decoded : `/${decoded}`);
	if (normalized.includes("..")) return null;
	const rel = normalized.replace(/^\/+/, "");
	const root = resolve(webDistDir);
	const candidate = rel ? resolve(root, rel) : resolve(root, "index.html");
	return candidate === root || candidate.startsWith(root + sep) ? candidate : null;
}

async function statRegularFile(filePath: string): Promise<Stats | null> {
	try {
		const info = await stat(filePath);
		return info.isFile() ? info : null;
	} catch {
		return null;
	}
}

async function serveHtml(filePath: string, method: string, config: DesktopConfig, baseHeaders: Record<string, string>): Promise<Response> {
	const html = injectDesktopMeta(await readFile(filePath, "utf8"), config);
	return new Response(method === "HEAD" ? null : html, {
		status: 200,
		headers: {
			...baseHeaders,
			"content-type": "text/html; charset=utf-8",
			"content-length": String(Buffer.byteLength(html, "utf8")),
			"cache-control": "no-store",
		},
	});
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
	if (!isWithinAppOrigin(request.url)) return new Response("Not Found", { status: 404 });

	const config = getConfig();
	const baseHeaders: Record<string, string> = {
		"content-security-policy": buildCspHeader(config.origin),
		"x-content-type-options": "nosniff",
	};
	const textError = (body: string, status: number) =>
		new Response(body, { status, headers: { ...baseHeaders, "content-type": "text/plain; charset=utf-8" } });

	const safePath = resolveSafeDistFile(webDistDir, parsed.pathname);
	if (!safePath) return new Response("Forbidden", { status: 403, headers: baseHeaders });

	const isAssetRoute = parsed.pathname === "/assets" || parsed.pathname.startsWith("/assets/");
	const fileStat = await statRegularFile(safePath);
	if (fileStat) {
		const ext = extname(safePath).toLowerCase();
		if (ext === ".html") return serveHtml(safePath, request.method, config, baseHeaders);
		const headers: Record<string, string> = {
			...baseHeaders,
			"content-type": MIME_TYPES[ext] ?? "application/octet-stream",
			"content-length": String(fileStat.size),
			"cache-control": isAssetRoute ? "public, max-age=31536000, immutable" : "no-store",
		};
		if (request.method === "HEAD") {
			return new Response(null, { status: 200, headers });
		}
		const body = Readable.toWeb(createReadStream(safePath)) as unknown as BodyInit;
		return new Response(body, { status: 200, headers });
	}

	// Never fall back missing /assets/* to index.html.
	if (isAssetRoute) return textError("Not Found", 404);
	const indexPath = resolve(webDistDir, "index.html");
	if (!(await statRegularFile(indexPath))) return textError("Renderer bundle missing", 500);
	return serveHtml(indexPath, request.method, config, baseHeaders);
}
