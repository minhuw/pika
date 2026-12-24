#!/usr/bin/env node
/**
 * Safe Electron + Vite HMR preview launcher (`pnpm run dev:hmr` / `pnpm --filter @pika/desktop run dev:hmr`).
 *
 * Prevents three common desktop preview pitfalls:
 * 1. Isolates `PIKA_USER_DATA_DIR` to a dedicated persistent dev profile (`@pika/desktop-dev`) so it
 *    never collides with a running packaged `pika.app`'s Chromium `SingletonLock`.
 * 2. Explicitly pins `PIKA_NODE_HOME` to `~/.pika-node` (unless overridden) instead of letting
 *    `resolveDesktopNodeHome` create a fresh empty `<PIKA_USER_DATA_DIR>/pika-node` directory.
 * 3. Defaults `PIKA_DESKTOP_DISABLE_LOCAL_NODE_AUTOSTART=1` so the preview window never silently
 *    enrolls duplicate local nodes or restarts/overwrites the installed OS `com.pika.node` daemon.
 * 4. Reuses an already-running Vite server on `PIKA_DESKTOP_DEV_URL`, or spawns one automatically
 *    and tears it down when the Electron preview exits.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_DEV_URL = "http://127.0.0.1:5173";

/** Resolves the platform-standard Electron `userData` parent directory for `@pika/desktop*`. */
export function resolveElectronAppDataRoot(platform = process.platform, homeDir = homedir(), env = process.env) {
	if (platform === "darwin") return join(homeDir, "Library", "Application Support");
	if (platform === "win32") return env.APPDATA?.trim() || join(homeDir, "AppData", "Roaming");
	return env.XDG_CONFIG_HOME?.trim() || join(homeDir, ".config");
}

/** Resolves the dedicated dev preview `PIKA_USER_DATA_DIR` (`@pika/desktop-dev`). */
export function resolveDefaultDevUserDataDir(platform = process.platform, homeDir = homedir(), env = process.env) {
	return join(resolveElectronAppDataRoot(platform, homeDir, env), "@pika", "desktop-dev");
}

/** Reads non-secret `server-config.json` (`origin` + `basePath`) from an Electron `userData` dir. */
export function readDesktopServerUrl(userDataDir) {
	const configPath = join(userDataDir, "server-config.json");
	if (!existsSync(configPath)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(configPath, "utf8"));
		if (!raw || typeof raw !== "object" || typeof raw.origin !== "string" || !raw.origin.trim()) return undefined;
		const origin = raw.origin.trim().replace(/\/+$/, "");
		const basePath = typeof raw.basePath === "string" && raw.basePath.trim() && raw.basePath.trim() !== "/" ? raw.basePath.trim() : "";
		return `${origin}${basePath}`;
	} catch {
		return undefined;
	}
}

/** Builds the safe HMR environment without clobbering explicit user overrides. */
export function buildDevHmrEnv(options = {}) {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const homeDir = options.homeDir ?? homedir();

	const devUrl = env.PIKA_DESKTOP_DEV_URL?.trim() || DEFAULT_DEV_URL;
	const userDataDir = env.PIKA_USER_DATA_DIR?.trim() || resolveDefaultDevUserDataDir(platform, homeDir, env);
	const nodeHome = env.PIKA_NODE_HOME?.trim() || join(homeDir, ".pika-node");
	const disableAutostart = env.PIKA_DESKTOP_DISABLE_LOCAL_NODE_AUTOSTART?.trim() || "1";

	let pikaUrl = env.PIKA_URL?.trim() || undefined;
	if (!pikaUrl && !readDesktopServerUrl(userDataDir)) {
		const standardUserDataDir = join(resolveElectronAppDataRoot(platform, homeDir, env), "@pika", "desktop");
		pikaUrl = readDesktopServerUrl(standardUserDataDir);
	}

	return {
		...env,
		PIKA_DESKTOP_DEV_URL: devUrl,
		PIKA_USER_DATA_DIR: userDataDir,
		PIKA_NODE_HOME: nodeHome,
		PIKA_DESKTOP_DISABLE_LOCAL_NODE_AUTOSTART: disableAutostart,
		...(pikaUrl ? { PIKA_URL: pikaUrl } : {}),
	};
}

async function isUrlReachable(url, timeoutMs = 1_000) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(url, { method: "GET", signal: controller.signal });
		return res.ok || res.status < 500;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

async function waitForUrl(url, timeoutMs = 25_000, isChildExited = () => false) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (isChildExited()) return false;
		if (await isUrlReachable(url, 800)) return true;
		await new Promise((r) => setTimeout(r, 250));
	}
	return false;
}

async function main() {
	const args = process.argv.slice(2);
	const noWeb = args.includes("--no-web");
	const here = dirname(fileURLToPath(import.meta.url));
	const desktopDir = resolve(here, "..");
	const repoRoot = resolve(desktopDir, "../..");

	const env = buildDevHmrEnv();
	const devUrl = env.PIKA_DESKTOP_DEV_URL;
	let parsed;
	try {
		parsed = new URL(devUrl);
	} catch {
		console.error(`[dev:hmr] Invalid PIKA_DESKTOP_DEV_URL: ${devUrl}`);
		process.exit(1);
	}

	const pnpmCmd = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
	let viteChild = null;
	let viteExited = false;

	const cleanup = () => {
		if (viteChild && !viteExited && !viteChild.killed) {
			try {
				viteChild.kill("SIGTERM");
			} catch {
				// Ignore cleanup errors.
			}
		}
	};

	const alreadyRunning = await isUrlReachable(devUrl);
	if (!alreadyRunning && !noWeb) {
		const host = parsed.hostname || "127.0.0.1";
		const port = parsed.port || "5173";
		console.log(`[dev:hmr] Starting Vite HMR server on ${devUrl} ...`);
		viteChild = spawn(pnpmCmd, ["--filter", "@pika/web", "exec", "vite", "--host", host, "--port", port, "--strictPort"], {
			cwd: repoRoot,
			env,
			stdio: "inherit",
		});
		viteChild.on("exit", () => {
			viteExited = true;
		});
		const ready = await waitForUrl(devUrl, 25_000, () => viteExited);
		if (!ready) {
			cleanup();
			console.error(`[dev:hmr] Timed out waiting for Vite HMR server at ${devUrl}`);
			process.exit(1);
		}
	} else if (alreadyRunning) {
		console.log(`[dev:hmr] Reusing existing Vite HMR server at ${devUrl}`);
	}

	console.log(`[dev:hmr] Launching Electron HMR (profile: ${env.PIKA_USER_DATA_DIR}, nodeHome: ${env.PIKA_NODE_HOME})`);
	const electronChild = spawn(pnpmCmd, ["exec", "electron-vite", "dev"], {
		cwd: desktopDir,
		env,
		stdio: "inherit",
	});

	const forwardSignal = (sig) => {
		try {
			electronChild.kill(sig);
		} catch {
			// Ignore signal errors.
		}
		cleanup();
	};
	process.on("SIGINT", () => forwardSignal("SIGINT"));
	process.on("SIGTERM", () => forwardSignal("SIGTERM"));

	electronChild.on("exit", (code, signal) => {
		cleanup();
		if (signal) process.kill(process.pid, signal);
		process.exit(code ?? 0);
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	void main();
}
