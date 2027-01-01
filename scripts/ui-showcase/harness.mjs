/**
 * Shared boot helpers for the Real-App 11-View Pika Lookbook harness.
 *
 * Starts Vite for the exact `@pika/web` sources, hosts the showcase HTML entry that mounts the production
 * `<App />`, serves the in-memory fixture backend (HTTP + node WebSocket protocol), and launches headless
 * Chrome at 1920×1080 @ 2x (3840×2160 Retina). Imported by `capture.mjs`; never bundled into `@pika/web`.
 */
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(scriptDir, "../..");
export const webDir = path.join(repoRoot, "apps/web");

const requireFromE2E = createRequire(path.join(repoRoot, "e2e/package.json"));
const requireFromDesktop = createRequire(path.join(repoRoot, "apps/desktop/package.json"));

export const VIEWPORT = { width: 1920, height: 1080 };
export const DEVICE_SCALE_FACTOR = 2;

function freePort() {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.once("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const { port } = srv.address();
			srv.close(() => resolve(port));
		});
	});
}

async function startVite(port) {
	const viteEntry = path.join(webDir, "node_modules/vite/dist/node/index.js");
	const { createServer } = await import(pathToFileURL(viteEntry).href);
	const silentLogger = {
		hasWarned: false,
		info() {},
		warn() {},
		warnOnce() {},
		error(...args) {
			console.error(...args);
		},
		clearScreen() {},
		hasErrorLogged() {
			return false;
		},
	};
	const server = await createServer({
		root: webDir,
		configFile: path.join(webDir, "vite.config.ts"),
		clearScreen: false,
		customLogger: silentLogger,
		logLevel: "error",
		server: {
			host: "127.0.0.1",
			port,
			strictPort: true,
			hmr: false,
			fs: { allow: [repoRoot] },
		},
	});
	await server.listen();
	return server;
}

function proxyToVite(req, res, vitePort, attempt = 0) {
	const headers = { ...req.headers, host: `127.0.0.1:${vitePort}` };
	const body = [];
	if (attempt === 0) req.on("data", (chunk) => body.push(chunk));
	const send = () => {
		const payload = body.length > 0 ? Buffer.concat(body) : undefined;
		const upstream = http.request(
			{ hostname: "127.0.0.1", port: vitePort, path: req.url, method: req.method, headers },
			(upRes) => {
				if (upRes.statusCode === 504 || upRes.statusCode === 502) {
					upRes.resume();
					if (attempt < 4) return setTimeout(() => proxyToVite(req, res, vitePort, attempt + 1), 200);
				}
				res.writeHead(upRes.statusCode ?? 502, upRes.headers);
				upRes.pipe(res);
			},
		);
		upstream.on("error", (error) => {
			if (attempt < 4) return setTimeout(() => proxyToVite(req, res, vitePort, attempt + 1), 200);
			res.writeHead(502, { "Content-Type": "text/plain" });
			res.end(`vite proxy error: ${error.message}`);
		});
		upstream.end(payload);
	};
	if (attempt === 0) {
		req.on("end", () => {
			if (res.writableEnded) return;
			send();
		});
		req.on("error", () => res.destroy());
	} else {
		send();
	}
}

const SHOWCASE_HTML = `<!doctype html>
<html lang="en">
	<head>
		<meta charset="UTF-8" />
		<meta name="viewport" content="width=device-width, initial-scale=1.0" />
		<meta name="pika-base" content="/" />
		<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>" />
		<title>pika · ui showcase</title>
		<script type="module" src="/@fs/${path.join(scriptDir, "entry.tsx")}"></script>
	</head>
	<body>
		<div id="root"></div>
	</body>
</html>
`;

function isHtmlNavigation(req) {
	if (req.method !== "GET" && req.method !== "HEAD") return false;
	const url = req.url ?? "/";
	const pathname = url.split("?")[0];
	if (pathname.startsWith("/api/") || pathname.startsWith("/__showcase/")) return false;
	if (pathname.startsWith("/@") || pathname.startsWith("/src/") || pathname.startsWith("/node_modules/")) return false;
	if (pathname.startsWith("/assets/") || pathname.startsWith("/public/")) return false;
	const accept = String(req.headers.accept ?? "");
	if (accept.includes("text/html")) return true;
	const last = pathname.split("/").pop() ?? "";
	return !last.includes(".");
}

async function startAppServer(vitePort, backend) {
	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		try {
			if (url.pathname === "/__showcase" || isHtmlNavigation(req)) {
				res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
				res.end(SHOWCASE_HTML);
				return;
			}
			if (url.pathname.startsWith("/api/") || url.pathname === "/__showcase/pins") {
				const chunks = [];
				for await (const chunk of req) chunks.push(chunk);
				const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
				const init = { method: req.method, headers: req.headers };
				if (body && req.method !== "GET" && req.method !== "HEAD") init.body = body;
				const request = new Request(url.href, init);
				const response = await backend.fetch(request);
				const headers = {};
				response.headers.forEach((value, key) => {
					headers[key] = value;
				});
				res.writeHead(response.status, headers);
				res.end(Buffer.from(await response.arrayBuffer()));
				return;
			}
			proxyToVite(req, res, vitePort);
		} catch (error) {
			res.writeHead(500, { "Content-Type": "text/plain" });
			res.end(error instanceof Error ? (error.stack ?? error.message) : String(error));
		}
	});
	return server;
}

function findChrome() {
	const candidates = [
		process.env.PIKA_CHROME,
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/Applications/Chromium.app/Contents/MacOS/Chromium",
	];
	for (const candidate of candidates) if (candidate && fs.existsSync(candidate)) return candidate;
	return undefined;
}

export async function launchBrowser(playwright) {
	const executablePath = findChrome();
	const options = {
		headless: true,
		args: ["--force-color-profile=srgb", "--font-render-hinting=none"],
		ignoreDefaultArgs: ["--hide-scrollbars"],
	};
	if (executablePath) {
		try {
			return await playwright.chromium.launch({ ...options, executablePath });
		} catch (error) {
			console.warn(`[ui-showcase] could not launch ${executablePath}: ${error.message}`);
		}
	}
	return await playwright.chromium.launch(options);
}

export function convertToWebp(pngPath, webpPath) {
	try {
		execFileSync("cwebp", ["-q", "90", "-m", "6", "-metadata", "none", pngPath, "-o", webpPath], { stdio: "pipe" });
		return true;
	} catch {
		return false;
	}
}

export async function settle(page) {
	await page.evaluate(async () => {
		if (document.fonts && "ready" in document.fonts) await document.fonts.ready;
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
	});
	await page.waitForTimeout(350);
}

export async function assertClean(page, label) {
	const state = await page.evaluate(() => {
		const errors = [];
		for (const sel of ["[data-workspace-error]", "[role='alert']", ".error-boundary"]) {
			for (const node of document.querySelectorAll(sel)) {
				const style = getComputedStyle(node);
				if (style.display === "none" || style.visibility === "hidden") continue;
				const text = (node.textContent ?? "").trim().slice(0, 120);
				// Empty `role="alert"` nodes are live regions (toast stacks, status announcers), not rendered errors.
				if (!text) continue;
				if (sel === "[role='alert']" && text.startsWith("Client settings")) continue;
				errors.push(`${sel}: ${text}`);
			}
		}
		const loading = document.querySelector(
			"[aria-busy='true'][aria-label^='Loading'], [data-cloud-loading-detail], [data-cloud-conversations-loading], [data-documents-loading]",
		);
		return { errors, loading: Boolean(loading), text: document.body.textContent?.length ?? 0 };
	});
	if (state.errors.length > 0) throw new Error(`${label}: rendered error UI: ${state.errors.join(" | ")}`);
	if (state.loading) throw new Error(`${label}: stuck loading skeleton`);
	if (state.text < 400) throw new Error(`${label}: page looks empty (${state.text} chars)`);
}

export async function bootShowcase({ verbose = false } = {}) {
	const vitePort = await freePort();
	const appPort = await freePort();
	const webUrl = `http://127.0.0.1:${appPort}`;

	const vite = await startVite(vitePort);
	const backendEntry = path.join(scriptDir, "backend.ts");
	const backendModule = await vite.ssrLoadModule(`/@fs/${backendEntry}`);
	const backend = await backendModule.createShowcaseBackend();
	const server = await startAppServer(vitePort, backend);
	await new Promise((resolve) => server.listen(appPort, "127.0.0.1", resolve));

	const { WebSocketServer } = requireFromE2E("ws");
	const wss = new WebSocketServer({ noServer: true });
	server.on("upgrade", (request, socket, head) => {
		const url = new URL(request.url ?? "/", webUrl);
		if (url.pathname !== "/api/v1/node/connect") {
			const upstream = net.connect(vitePort, "127.0.0.1", () => {
				let raw = `${request.method} ${request.url} HTTP/1.1\r\n`;
				for (const [key, value] of Object.entries(request.headers)) {
					if (Array.isArray(value)) for (const item of value) raw += `${key}: ${item}\r\n`;
					else if (value !== undefined) raw += `${key}: ${value}\r\n`;
				}
				raw += "\r\n";
				upstream.write(raw);
				if (head && head.length > 0) upstream.write(head);
				upstream.pipe(socket);
				socket.pipe(upstream);
			});
			upstream.on("error", () => socket.destroy());
			socket.on("error", () => upstream.destroy());
			return;
		}
		wss.handleUpgrade(request, socket, head, (ws) => {
			backend.attachWebSocket({
				send: (data) => ws.readyState === 1 && ws.send(data),
				close: () => ws.close(),
				onMessage: (cb) => ws.on("message", (data) => cb(String(data))),
				onClose: (cb) => ws.on("close", cb),
			});
		});
	});

	const playwright = requireFromDesktop("playwright");
	const browser = await launchBrowser(playwright);

	const close = async () => {
		await browser.close().catch(() => {});
		await vite.close().catch(() => {});
		await new Promise((resolve) => server.close(resolve));
	};

	return { webUrl, backend, vite, server, browser, close, verbose };
}

export async function openViewPage(browser, webUrl, theme, { verbose = false } = {}) {
	const context = await browser.newContext({
		viewport: VIEWPORT,
		deviceScaleFactor: DEVICE_SCALE_FACTOR,
		colorScheme: theme === "dark" ? "dark" : "light",
		locale: "en-US",
		userAgent:
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
	});
	const page = await context.newPage();
	const consoleErrors = [];
	const pageErrors = [];
	page.on("response", (response) => {
		if (response.status() >= 400 && verbose) console.error(`[http ${response.status()}] ${response.url()}`);
	});
	page.on("console", (msg) => {
		if (msg.type() === "error") consoleErrors.push(msg.text());
	});
	page.on("pageerror", (err) => {
		pageErrors.push(err instanceof Error ? err.stack || err.message : String(err));
	});
	await page.addInitScript(
		({ themeName }) => {
			try {
				localStorage.setItem("pika-theme", themeName);
			} catch {
				// ignore
			}
		},
		{ themeName: theme },
	);
	return { context, page, base: `${webUrl}/__showcase`, webUrl, consoleErrors, pageErrors };
}
