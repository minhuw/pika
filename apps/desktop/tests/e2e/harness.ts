import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron, type ElectronApplication, type Page } from "playwright";

const here = dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = resolve(here, "../..");
export const REPO_ROOT = resolve(here, "../../../..");
export const MAIN_ENTRY = resolve(APP_ROOT, "out/main/index.js");
export const PIKA_NODE_BIN = resolve(REPO_ROOT, "packages/pika-node/bin/pika-node");
export const FAKE_PI_RPC = resolve(REPO_ROOT, "packages/pika-node/tests/fixtures/fake-pi-rpc.mjs");

export function resolvePikaBin(): string {
	const fromEnv = process.env.PIKA_BIN ?? process.env.PIKA_E2E_BIN;
	if (fromEnv && existsSync(fromEnv)) return fromEnv;
	const candidates = [
		resolve(REPO_ROOT, "target/debug/pika"),
		resolve(REPO_ROOT, "crates/pika-server/target/debug/pika"),
		"/tmp/pika-target/debug/pika",
		join(homedir(), ".cache/pika-target/debug/pika"),
	];
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	throw new Error(`pika binary not found (tried ${candidates.join(", ")}; set PIKA_BIN)`);
}

export function makeTempDir(prefix: string): string {
	const base = process.env.PIKA_DESKTOP_TEST_TMP_BASE || tmpdir();
	mkdirSync(base, { recursive: true });
	return mkdtempSync(join(base, prefix));
}

export async function freePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const srv = createServer();
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			srv.close((err) => {
				if (err) reject(err);
				else resolvePort(port);
			});
		});
		srv.on("error", reject);
	});
}

export function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

export async function waitFor<T>(
	fn: () => Promise<T | false | null | undefined> | T | false | null | undefined,
	timeoutMs = 15_000,
	label = "condition",
	intervalMs = 100,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let lastErr: unknown;
	while (Date.now() < deadline) {
		try {
			const val = await fn();
			if (val !== false && val !== null && val !== undefined) return val;
		} catch (err) {
			lastErr = err;
		}
		await sleep(intervalMs);
	}
	throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${String(lastErr)}` : ""}`);
}

export function walkFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	const visit = (cur: string) => {
		for (const entry of readdirSync(cur, { withFileTypes: true })) {
			const full = join(cur, entry.name);
			if (entry.isDirectory()) visit(full);
			else out.push(full);
		}
	};
	visit(dir);
	return out;
}

export interface StartedPikaServer {
	url: string;
	origin: string;
	basePath: string;
	dataDir: string;
	password: string;
	bin: string;
	createNodeToken(name: string): string;
	stop(): Promise<void>;
	start(): Promise<void>;
	cleanup(): Promise<void>;
}

export async function startPikaServer(opts: {
	basePath?: string;
	auth?: "password" | "none";
	password?: string;
	nodes?: boolean;
	nodesInsecure?: boolean;
	relay?: boolean;
} = {}): Promise<StartedPikaServer> {
	const bin = resolvePikaBin();
	const workDir = makeTempDir("pika-srv-");
	const dataDir = join(workDir, "data");
	const logFile = join(workDir, "server.log");
	const pidFile = join(workDir, "server.pid");
	const port = await freePort();
	const basePath = opts.basePath ?? "/";
	const auth = opts.auth ?? "password";
	const password = opts.password ?? "desktop-e2e-secret";
	const normBase = basePath === "/" ? "" : basePath.replace(/\/+$/, "");
	const origin = `http://127.0.0.1:${port}`;
	const url = `${origin}${normBase}`;

	const healthy = async (): Promise<boolean> => {
		try {
			const res = await fetch(`${url}/api/health`);
			return res.status === 200;
		} catch {
			return false;
		}
	};

	const start = async () => {
		mkdirSync(dataDir, { recursive: true });
		const out = openSync(logFile, "a");
		const args = [
			"serve",
			"--data-dir",
			dataDir,
			"--bind",
			`127.0.0.1:${port}`,
			"--base-path",
			basePath,
			"--auth",
			auth,
			"--prices",
			"off",
		];
		if (auth === "password") args.push("--password", password);
		if (opts.nodes ?? true) args.push("--nodes");
		if (opts.nodesInsecure) args.push("--nodes-insecure");
		if (opts.relay ?? true) args.push("--relay");

		const child = spawn(bin, args, {
			stdio: ["ignore", out, out],
			env: {
				...process.env,
				...(auth === "password" ? { PIKA_PASSWORD: password } : {}),
				PIKA_NODES: (opts.nodes ?? true) ? "on" : "off",
				...(opts.nodesInsecure ? { PIKA_NODES_INSECURE: "on" } : {}),
				PIKA_RELAY: (opts.relay ?? true) ? "on" : "off",
			},
		});
		writeFileSync(pidFile, String(child.pid ?? ""));
		child.unref();

		for (let i = 0; i < 200; i++) {
			if (await healthy()) return;
			if (child.exitCode !== null) break;
			await sleep(50);
		}
		const logTail = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
		throw new Error(`pika failed to start on ${url}: ${logTail}`);
	};

	const stop = async () => {
		const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : 0;
		if (pid > 0) {
			try {
				process.kill(pid, "SIGTERM");
			} catch {
				// already exited
			}
			await waitFor(() => {
				try {
					process.kill(pid, 0);
					return false;
				} catch {
					return true;
				}
			}, 10_000, "pika server stop", 50).catch(() => {});
			writeFileSync(pidFile, "");
		}
	};

	await start();

	return {
		url,
		origin,
		basePath,
		dataDir,
		password,
		bin,
		createNodeToken(name: string): string {
			const res = spawnSync(bin, ["--data-dir", dataDir, "node", "create", name], {
				encoding: "utf8",
			});
			if (res.status !== 0) {
				throw new Error(`pika node create failed: ${res.stderr}`);
			}
			return res.stdout.trim();
		},
		stop,
		start,
		async cleanup() {
			await stop();
			rmSync(workDir, { recursive: true, force: true });
		},
	};
}

export interface StartedPikaNode {
	nodeHome: string;
	clientsAdd(prefix: string): void;
	cleanup(): Promise<void>;
}

export async function startPikaNode(serverUrl: string, nodeToken: string): Promise<StartedPikaNode> {
	const nodeHome = makeTempDir("pika-node-");
	const env = {
		...process.env,
		PIKA_NODE_HOME: nodeHome,
		PIKA_NODE_PI_PATH: FAKE_PI_RPC,
	};

	const setSrv = spawnSync(PIKA_NODE_BIN, ["server", serverUrl], {
		input: `${nodeToken}\n`,
		encoding: "utf8",
		env,
	});
	if (setSrv.status !== 0) {
		throw new Error(`pika-node server failed: ${setSrv.stderr}`);
	}

	const startRes = spawnSync(PIKA_NODE_BIN, ["start"], { encoding: "utf8", env });
	if (startRes.status !== 0) {
		throw new Error(`pika-node start failed: ${startRes.stderr}`);
	}

	return {
		nodeHome,
		clientsAdd(prefix: string) {
			const addRes = spawnSync(PIKA_NODE_BIN, ["clients", "add", prefix], {
				encoding: "utf8",
				env,
			});
			if (addRes.status !== 0) {
				throw new Error(`pika-node clients add ${prefix} failed: ${addRes.stderr}`);
			}
		},
		async cleanup() {
			spawnSync(PIKA_NODE_BIN, ["stop"], { encoding: "utf8", env });
			rmSync(nodeHome, { recursive: true, force: true });
		},
	};
}

export async function loginServerCookie(serverUrl: string, password: string): Promise<string> {
	const res = await fetch(`${serverUrl}/api/v1/login`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ password }),
	});
	if (!res.ok) {
		throw new Error(`server login failed (${res.status}): ${await res.text()}`);
	}
	const setCookies = res.headers.getSetCookie?.() ?? [];
	const raw = setCookies.length ? setCookies.join("; ") : res.headers.get("set-cookie") ?? "";
	const match = /pika_session=[^;]+/.exec(raw);
	if (!match) throw new Error(`missing pika_session cookie in login response: ${raw}`);
	return match[0];
}

export interface LaunchedDesktop {
	app: ElectronApplication;
	page: Page;
	userDataDir: string;
	consoleErrors: string[];
	pageErrors: string[];
	close(): Promise<void>;
}

export async function launchDesktop(opts: {
	serverUrl?: string;
	userDataDir?: string;
	env?: Record<string, string>;
} = {}): Promise<LaunchedDesktop> {
	const userDataDir = opts.userDataDir ?? makeTempDir("pika-electron-ud-");
	mkdirSync(userDataDir, { recursive: true });
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (typeof v === "string") env[k] = v;
	}
	env.PIKA_USER_DATA_DIR = userDataDir;
	env.PIKA_DESKTOP_DISABLE_OPEN_EXTERNAL = "1";
	env.PIKA_DESKTOP_HEADLESS = "1";
	if (opts.serverUrl) env.PIKA_URL = opts.serverUrl;
	if (opts.env) Object.assign(env, opts.env);

	const app = await _electron.launch({
		args: [MAIN_ENTRY],
		env,
	});
	const page = await app.firstWindow();
	const consoleErrors: string[] = [];
	const pageErrors: string[] = [];
	page.on("console", (msg) => {
		if (msg.type() === "error") consoleErrors.push(msg.text());
	});
	page.on("pageerror", (err) => {
		pageErrors.push(err.message);
	});

	return {
		app,
		page,
		userDataDir,
		consoleErrors,
		pageErrors,
		async close() {
			await app.close().catch(() => {});
		},
	};
}

export async function pairDesktopWithServer(
	desktop: LaunchedDesktop,
	serverUrl: string,
	password: string,
): Promise<{ pkoId: string }> {
	const cookie = await loginServerCookie(serverUrl, password);
	await desktop.page.waitForSelector('button:has-text("Sign in with browser")', { timeout: 15_000 });
	await desktop.page.click('button:has-text("Sign in with browser")');

	const authUrl = await waitFor(async () => {
		return desktop.app.evaluate(() => {
			const g = globalThis as Record<string, unknown>;
			return typeof g.__lastExternalUrl === "string" ? g.__lastExternalUrl : null;
		});
	}, 10_000, "PKCE __lastExternalUrl");

	const getResp = await fetch(authUrl, { headers: { cookie } });
	if (!getResp.ok) {
		throw new Error(`GET /auth/client/authorize failed: ${getResp.status}`);
	}
	const html = await getResp.text();
	const csrfMatch = /name=["']csrf_token["'][^>]+value=["']([^"']+)["']/i.exec(html) ??
		/name=["']_?csrf["'][^>]+value=["']([^"']+)["']/i.exec(html);

	const postResp = await fetch(authUrl, {
		method: "POST",
		headers: {
			cookie,
			"content-type": csrfMatch ? "application/x-www-form-urlencoded" : "application/json",
		},
		body: csrfMatch
			? new URLSearchParams({ approve: "1", csrf_token: csrfMatch[1]! }).toString()
			: JSON.stringify({ approve: true }),
		redirect: "manual",
	});
	const location = postResp.headers.get("location");
	if (!location) {
		throw new Error(`POST /auth/client/authorize missing redirect location (status ${postResp.status})`);
	}
	const cbResp = await fetch(location);
	if (!cbResp.ok) {
		throw new Error(`Loopback callback failed: ${cbResp.status} ${await cbResp.text()}`);
	}

	const clientId = await waitFor(async () => {
		const res = await fetch(`${serverUrl}/api/v1/auth/clients`, { headers: { cookie } });
		if (!res.ok) return null;
		const data = (await res.json()) as { items: Array<{ id: string }> };
		return data.items[0]?.id ?? null;
	}, 10_000, "registered pko_ client on server");

	return { pkoId: clientId };
}
