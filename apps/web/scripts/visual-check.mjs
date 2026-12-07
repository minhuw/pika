#!/usr/bin/env node
/**
 * Real-browser Playwright visual capture script for the dev-only `/__design` Live Studio.
 *
 * Usage:
 *   node apps/web/scripts/visual-check.mjs [--url http://127.0.0.1:5173] [--out ./visual-out]
 *   pnpm --filter @pika/web run visual:check -- --out /tmp/pika-visual
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(webDir, "../..");

const SHOTS = [
	{
		file: "01-thread-messy-light.png",
		width: 1440,
		height: 900,
		query: "preset=messy&theme=light&state=idle",
		readySelector: "[data-composer-frame]",
	},
	{
		file: "02-thread-messy-dark.png",
		width: 1440,
		height: 900,
		query: "preset=messy&theme=dark&state=idle",
		readySelector: "[data-composer-frame]",
	},
	{
		file: "03-model-picker-unmatched-light.png",
		width: 1440,
		height: 900,
		query: "preset=messy&theme=light&state=model-unmatched",
		readySelector: "[data-model-picker-popover] [data-picker-layout='single']",
	},
	{
		file: "04-model-picker-benchmark-light.png",
		width: 1440,
		height: 900,
		query: "preset=dense&theme=light&state=model-benchmark",
		readySelector: "[data-model-picker-popover] [data-picker-layout='split'] [data-model-chart-svg]",
	},
	{
		file: "05-telemetry-popover-light.png",
		width: 1440,
		height: 900,
		query: "preset=messy&theme=light&state=telemetry",
		readySelector: "[data-hud-telemetry-popover][data-open='true']",
	},
	{
		file: "06-inspector-floating-light.png",
		width: 1440,
		height: 900,
		query: "preset=messy&theme=light&state=inspector",
		readySelector: "[data-floating-highlights]",
	},
	{
		file: "07-narrow-1100-light.png",
		width: 1100,
		height: 760,
		query: "preset=messy&theme=light&state=idle",
		readySelector: "[data-composer-frame]",
	},
];

function parseArgs(argv) {
	let url = "http://127.0.0.1:5173";
	let outDir = path.join(webDir, ".visual-check");

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--") continue;
		if (arg === "--url" && argv[i + 1]) {
			url = argv[i + 1];
			i += 1;
		} else if (arg.startsWith("--url=")) {
			url = arg.slice("--url=".length);
		} else if (arg === "--out" && argv[i + 1]) {
			outDir = argv[i + 1];
			i += 1;
		} else if (arg.startsWith("--out=")) {
			outDir = arg.slice("--out=".length);
		} else if (arg === "-h" || arg === "--help") {
			console.log("Usage: node apps/web/scripts/visual-check.mjs [--url http://127.0.0.1:5173] [--out <dir>]");
			process.exit(0);
		}
	}

	return {
		baseUrl: url.replace(/\/+$/, ""),
		outDir: path.resolve(outDir),
	};
}

function loadPlaywright() {
	const candidateBases = [
		path.join(repoRoot, "apps/desktop/package.json"),
		path.join(repoRoot, "e2e/package.json"),
		path.join(repoRoot, "package.json"),
	];

	for (const base of candidateBases) {
		if (!fs.existsSync(base)) continue;
		const req = createRequire(base);
		for (const pkg of ["playwright", "playwright-core"]) {
			try {
				return req(pkg);
			} catch {
				// Try next candidate.
			}
		}
	}
	throw new Error("Could not resolve Playwright from workspace dependencies (apps/desktop, e2e, or root).");
}

async function isServerListening(url) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 1200);
	try {
		const res = await fetch(url, { method: "GET", signal: controller.signal });
		return res.status < 500;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

async function waitForServer(url, timeoutMs = 25_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await isServerListening(url)) return true;
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	return false;
}

function spawnViteDevServer(baseUrl) {
	const parsed = new URL(baseUrl);
	const host = parsed.hostname || "127.0.0.1";
	const port = parsed.port || "5173";

	const child = spawn(
		"pnpm",
		["--filter", "@pika/web", "exec", "vite", "--host", host, "--port", port, "--strictPort"],
		{
			cwd: repoRoot,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, BROWSER: "none" },
		},
	);

	let stderr = "";
	child.stderr?.on("data", (chunk) => {
		stderr += String(chunk);
	});

	return {
		child,
		getStderr: () => stderr,
		stop: async () => {
			if (child.exitCode !== null || child.killed) return;
			child.kill("SIGTERM");
			await new Promise((resolve) => {
				const timer = setTimeout(() => {
					if (child.exitCode === null) child.kill("SIGKILL");
					resolve();
				}, 3000);
				child.once("exit", () => {
					clearTimeout(timer);
					resolve();
				});
			});
		},
	};
}

function isExecutableFile(filePath) {
	if (!filePath) return false;
	try {
		fs.accessSync(filePath, fs.constants.X_OK);
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function findChromeExecutable() {
	const home = os.homedir();
	const candidates = [
		process.env.PIKA_CHROME,
		process.env.PIKA_E2E_CHROME,
		process.env.CHROME_PATH,
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/Applications/Chromium.app/Contents/MacOS/Chromium",
		path.join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
	];

	const agentBrowsersDir = path.join(home, ".agent-browser/browsers");
	if (fs.existsSync(agentBrowsersDir)) {
		try {
			const entries = fs.readdirSync(agentBrowsersDir).sort().reverse();
			for (const entry of entries) {
				if (!entry.startsWith("chrome-")) continue;
				candidates.push(
					path.join(
						agentBrowsersDir,
						entry,
						"Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
					),
					path.join(agentBrowsersDir, entry, "chrome-linux64/chrome"),
					path.join(agentBrowsersDir, entry, "chrome"),
				);
			}
		} catch {
			// Ignore unreadable cache dirs.
		}
	}

	candidates.push(
		"/usr/bin/google-chrome",
		"/usr/bin/google-chrome-stable",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
		"/snap/bin/chromium",
		"/opt/google/chrome/chrome",
	);

	for (const candidate of candidates) {
		if (isExecutableFile(candidate)) return candidate;
	}
	return undefined;
}

async function launchChromium(playwright) {
	const explicitChrome = findChromeExecutable();
	if (explicitChrome) {
		return await playwright.chromium.launch({ headless: true, executablePath: explicitChrome });
	}
	try {
		return await playwright.chromium.launch({ headless: true });
	} catch (firstErr) {
		try {
			return await playwright.chromium.launch({ headless: true, channel: "chrome" });
		} catch {
			throw firstErr;
		}
	}
}

async function main() {
	const { baseUrl, outDir } = parseArgs(process.argv.slice(2));
	fs.mkdirSync(outDir, { recursive: true });

	const playwright = loadPlaywright();
	let viteServer = null;
	let browser = null;

	try {
		const probeUrl = `${baseUrl}/__design`;
		const alreadyUp = await isServerListening(probeUrl);
		if (!alreadyUp) {
			console.log(`[visual-check] Starting temporary Vite dev server at ${baseUrl}…`);
			viteServer = spawnViteDevServer(baseUrl);
			const ready = await waitForServer(probeUrl, 25_000);
			if (!ready) {
				throw new Error(
					`Timed out waiting for Vite dev server at ${probeUrl}.\n${viteServer.getStderr()}`,
				);
			}
		} else {
			console.log(`[visual-check] Reusing running Vite dev server at ${baseUrl}`);
		}

		browser = await launchChromium(playwright);
		const failures = [];

		for (const shot of SHOTS) {
			const context = await browser.newContext({
				viewport: { width: shot.width, height: shot.height },
				deviceScaleFactor: 2,
			});
			const page = await context.newPage();
			const consoleErrors = [];
			const pageErrors = [];

			page.on("console", (msg) => {
				if (msg.type() === "error") {
					consoleErrors.push(msg.text());
				}
			});
			page.on("pageerror", (err) => {
				pageErrors.push(err instanceof Error ? err.stack || err.message : String(err));
			});

			const targetUrl = `${baseUrl}/__design?${shot.query}`;
			await page.goto(targetUrl, { waitUntil: "networkidle", timeout: 25_000 });
			await page.waitForSelector("[data-design-playground][data-design-ready='true']", { timeout: 15_000 });
			await page.waitForSelector(shot.readySelector, { state: "visible", timeout: 15_000 });
			await page.evaluate(async () => {
				if (document.fonts && "ready" in document.fonts) {
					await document.fonts.ready;
				}
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
			});
			await page.waitForTimeout(240);

			const outPath = path.join(outDir, shot.file);
			await page.screenshot({ path: outPath, fullPage: false });
			await context.close();

			if (consoleErrors.length > 0 || pageErrors.length > 0) {
				failures.push({ file: shot.file, consoleErrors, pageErrors });
				console.error(`[visual-check] FAIL ${shot.file}: ${consoleErrors.length} console errors, ${pageErrors.length} page errors`);
			} else {
				console.log(`[visual-check] OK   ${shot.file} (${shot.width}x${shot.height}@2x) -> ${outPath}`);
			}
		}

		if (failures.length > 0) {
			for (const fail of failures) {
				console.error(`\n--- ${fail.file} ---`);
				for (const msg of fail.consoleErrors) console.error(`  [console.error] ${msg}`);
				for (const msg of fail.pageErrors) console.error(`  [pageerror] ${msg}`);
			}
			process.exitCode = 1;
		} else {
			console.log(`\n[visual-check] Captured ${SHOTS.length}/${SHOTS.length} screenshots cleanly in ${outDir}`);
		}
	} finally {
		if (browser) {
			await browser.close().catch(() => {});
		}
		if (viteServer) {
			await viteServer.stop();
		}
	}
}

main().catch((err) => {
	console.error("[visual-check] Fatal error:", err);
	process.exit(1);
});
