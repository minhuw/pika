import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { _electron, type ElectronApplication, type Page } from "playwright";
import { type WebSocket, WebSocketServer } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = resolve(here, "../..");
export const REPO_ROOT = resolve(here, "../../../..");
export const MAIN_ENTRY = resolve(APP_ROOT, "out/main/index.js");
export const PIKA_NODE_BIN = resolve(REPO_ROOT, "packages/pika-node/bin/pika-node");
export const PIKA_NODE_RUN_URL = pathToFileURL(resolve(REPO_ROOT, "packages/pika-node/src/run.ts")).href;
export const PIKA_NODE_PATHS_URL = pathToFileURL(resolve(REPO_ROOT, "packages/pika-node/src/paths.ts")).href;
export const MOCK_AGENT_HOST = resolve(REPO_ROOT, "packages/pika-node/tests/fixtures/mock-agent-host.mjs");

export function resolvePikaBin(): string {
	const fromEnv = process.env.PIKA_BIN ?? process.env.PIKA_E2E_BIN;
	if (fromEnv && existsSync(fromEnv)) return fromEnv;
	const candidates = [
		resolve(REPO_ROOT, "target/debug/pika"),
		resolve(REPO_ROOT, "crates/pika-server/target/debug/pika"),
		"/tmp/pika-target/debug/pika",
		join(homedir(), ".cache/pika-target/debug/pika"),
	];
	const found = candidates.find((c) => existsSync(c));
	if (found) return found;
	throw new Error(`pika binary not found (tried ${candidates.join(", ")}; set PIKA_BIN)`);
}

export function makeTempDir(prefix: string): string {
	const base = process.env.PIKA_DESKTOP_TEST_TMP_BASE || tmpdir();
	mkdirSync(base, { recursive: true });
	return mkdtempSync(join(base, prefix));
}

export function freePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const srv = createServer();
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			srv.close((err) => (err ? reject(err) : resolvePort(port)));
		});
		srv.on("error", reject);
	});
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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
			else if (entry.isFile()) out.push(full);
		}
	};
	visit(dir);
	return out;
}

export async function startInlineHttpServer(
	handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: HttpServer; port: number; origin: string; close(): Promise<void> }> {
	const server = createHttpServer(handler);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;
	return {
		server,
		port,
		origin: `http://127.0.0.1:${port}`,
		close: () => new Promise<void>((r) => server.close(() => r())),
	};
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

export async function startPikaServer(
	opts: { basePath?: string; auth?: "password" | "none"; password?: string; nodes?: boolean; nodesInsecure?: boolean; relay?: boolean } = {},
): Promise<StartedPikaServer> {
	const bin = resolvePikaBin();
	const workDir = makeTempDir("pika-srv-");
	const dataDir = join(workDir, "data");
	const logFile = join(workDir, "server.log");
	const pidFile = join(workDir, "server.pid");
	const port = await freePort();
	const basePath = opts.basePath ?? "/";
	const auth = opts.auth ?? "password";
	const password = opts.password ?? "desktop-e2e-secret";
	const origin = `http://127.0.0.1:${port}`;
	const url = `${origin}${basePath === "/" ? "" : basePath.replace(/\/+$/, "")}`;

	const healthy = async () => {
		try {
			return (await fetch(`${url}/api/health`)).status === 200;
		} catch {
			return false;
		}
	};

	const start = async () => {
		mkdirSync(dataDir, { recursive: true });
		const out = openSync(logFile, "a");
		const args = [
			"serve", "--data-dir", dataDir, "--bind", `127.0.0.1:${port}`, "--base-path", basePath, "--auth", auth, "--prices", "off",
			...(auth === "password" ? ["--password", password] : []),
			...(opts.nodes ?? true ? ["--nodes"] : []),
			...(opts.nodesInsecure ? ["--nodes-insecure"] : []),
			...(opts.relay ?? true ? ["--relay"] : []),
		];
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
		throw new Error(`pika failed to start on ${url}: ${existsSync(logFile) ? readFileSync(logFile, "utf8") : ""}`);
	};

	const stop = async () => {
		const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : 0;
		if (pid <= 0) return;
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			// already exited
		}
		await waitFor(
			() => {
				try {
					process.kill(pid, 0);
					return false;
				} catch {
					return true;
				}
			},
			10_000,
			"pika server stop",
			50,
		).catch(() => {});
		writeFileSync(pidFile, "");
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
			const res = spawnSync(bin, ["--data-dir", dataDir, "node", "create", name], { encoding: "utf8" });
			if (res.status !== 0) throw new Error(`pika node create failed: ${res.stderr}`);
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
	clientsAdd(prefix: string, admin?: boolean): void;
	cleanup(): Promise<void>;
}

export async function startPikaNode(serverUrl: string, nodeToken: string): Promise<StartedPikaNode> {
	const nodeHome = makeTempDir("pika-node-");
	const env = { ...process.env, PIKA_NODE_HOME: nodeHome };
	const setSrv = spawnSync(PIKA_NODE_BIN, ["server", serverUrl], { input: `${nodeToken}\n`, encoding: "utf8", env });
	if (setSrv.status !== 0) throw new Error(`pika-node server failed: ${setSrv.stderr}`);

	const bootScript = `
		import { runDaemon } from ${JSON.stringify(PIKA_NODE_RUN_URL)};
		import { paths } from ${JSON.stringify(PIKA_NODE_PATHS_URL)};
		await runDaemon(paths(), { exitOnStop: true, daemonOptions: { agentOptions: { workerPath: ${JSON.stringify(MOCK_AGENT_HOST)} } } });
	`;
	const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "--input-type=module", "-e", bootScript], {
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	await waitFor(() => existsSync(join(nodeHome, "run", "daemon.pid")), 15_000, "pika-node daemon.pid", 50);

	return {
		nodeHome,
		clientsAdd(prefix: string, admin = false) {
			const addRes = spawnSync(PIKA_NODE_BIN, ["clients", "add", prefix, ...(admin ? ["--admin"] : [])], { encoding: "utf8", env });
			if (addRes.status !== 0) throw new Error(`pika-node clients add ${prefix} failed: ${addRes.stderr}`);
		},
		async cleanup() {
			spawnSync(PIKA_NODE_BIN, ["stop"], { encoding: "utf8", env });
			if (child.exitCode === null) child.kill("SIGKILL");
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
	if (!res.ok) throw new Error(`server login failed (${res.status}): ${await res.text()}`);
	const setCookies = res.headers.getSetCookie?.() ?? [];
	const raw = setCookies.length ? setCookies.join("; ") : (res.headers.get("set-cookie") ?? "");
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

export async function launchDesktop(opts: { serverUrl?: string; userDataDir?: string; env?: Record<string, string>; args?: string[] } = {}): Promise<LaunchedDesktop> {
	const userDataDir = opts.userDataDir ?? makeTempDir("pika-electron-ud-");
	mkdirSync(userDataDir, { recursive: true });
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") env[k] = v;
	Object.assign(env, {
		PIKA_USER_DATA_DIR: userDataDir,
		PIKA_DESKTOP_DISABLE_OPEN_EXTERNAL: "1",
		PIKA_DESKTOP_HEADLESS: "1",
		...(opts.serverUrl ? { PIKA_URL: opts.serverUrl } : {}),
		...(opts.env ?? {}),
	});

	const app = await _electron.launch({ args: [...(opts.args ?? []), MAIN_ENTRY], env });
	const page = await app.firstWindow();
	await page.waitForLoadState("domcontentloaded");
	const consoleErrors: string[] = [];
	const pageErrors: string[] = [];
	page.on("console", (msg) => msg.type() === "error" && consoleErrors.push(msg.text()));
	page.on("pageerror", (err) => pageErrors.push(err.message));

	return {
		app,
		page,
		userDataDir,
		consoleErrors,
		pageErrors,
		close: async () => void (await app.close().catch(() => {})),
	};
}

export function getMainGlobal<T = unknown>(desktop: LaunchedDesktop, key: string): Promise<T> {
	return desktop.app.evaluate((_e, k) => (globalThis as Record<string, unknown>)[k] as T, key);
}

export function waitForLastExternalUrl(desktop: LaunchedDesktop, label = "PKCE __lastExternalUrl"): Promise<string> {
	return waitFor(async () => {
		const url = await getMainGlobal<unknown>(desktop, "__lastExternalUrl");
		return typeof url === "string" ? url : null;
	}, 10_000, label);
}

export async function approveServerAuthorize(authUrl: string, cookie: string): Promise<string> {
	const getResp = await fetch(authUrl, { headers: { cookie } });
	if (!getResp.ok) throw new Error(`GET /auth/client/authorize failed: ${getResp.status}`);
	const html = await getResp.text();
	const csrfMatch =
		/name=["']csrf_token["'][^>]+value=["']([^"']+)["']/i.exec(html) ??
		/name=["']_?csrf["'][^>]+value=["']([^"']+)["']/i.exec(html);
	const postResp = await fetch(authUrl, {
		method: "POST",
		headers: { cookie, "content-type": csrfMatch ? "application/x-www-form-urlencoded" : "application/json" },
		body: csrfMatch ? new URLSearchParams({ approve: "1", csrf_token: csrfMatch[1]! }).toString() : JSON.stringify({ approve: true }),
		redirect: "manual",
	});
	const location = postResp.headers.get("location");
	if (!location) throw new Error(`POST /auth/client/authorize missing redirect location (status ${postResp.status})`);
	return location;
}

export async function pairDesktopWithServer(desktop: LaunchedDesktop, serverUrl: string, password: string): Promise<{ pkoId: string }> {
	const cookie = await loginServerCookie(serverUrl, password);
	await desktop.page.waitForSelector('button:has-text("Sign in with browser")', { timeout: 15_000 });
	await desktop.page.click('button:has-text("Sign in with browser")');
	const authUrl = await waitForLastExternalUrl(desktop);
	const location = await approveServerAuthorize(authUrl, cookie);
	const cbResp = await fetch(location);
	if (!cbResp.ok) throw new Error(`Loopback callback failed: ${cbResp.status} ${await cbResp.text()}`);

	const pkoId = await waitFor(async () => {
		const res = await fetch(`${serverUrl}/api/v1/auth/clients`, { headers: { cookie } });
		if (!res.ok) return null;
		return ((await res.json()) as { items: Array<{ id: string }> }).items[0]?.id ?? null;
	}, 10_000, "registered pko_ client on server");
	return { pkoId };
}

export type MockRpcMessage = { type: string; id?: string; [key: string]: unknown };
export type MockNodeEvent = { type: string; [key: string]: unknown };

export interface MockNodeHub {
	url: string;
	origin: string;
	nodeId: string;
	nodeName: string;
	nodeFingerprint: string;
	receivedRpc: MockRpcMessage[];
	httpRequests: Array<{ method: string; url: string; reqId: string | null; auth: string | null }>;
	wsUrls: string[];
	pingCount: number;
	emitNodeEvent(event: MockNodeEvent): Promise<void>;
	close(): Promise<void>;
}

const protoSubtle = () => globalThis.crypto.subtle;
const protoEncoder = new TextEncoder();
const protoUtf8 = (text: string): Uint8Array<ArrayBuffer> => protoEncoder.encode(text) as Uint8Array<ArrayBuffer>;
const protoToB64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const protoFromB64Url = (encoded: string): Uint8Array<ArrayBuffer> => {
	const buf = Buffer.from(encoded, "base64url");
	const out = new Uint8Array(new ArrayBuffer(buf.length));
	out.set(buf);
	return out;
};
const protoConcat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
	const out = new Uint8Array(new ArrayBuffer(parts.reduce((s, p) => s + p.length, 0)));
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
};
const protoLp = (part: Uint8Array | string): Uint8Array<ArrayBuffer> => {
	const bytes = typeof part === "string" ? protoUtf8(part) : part;
	const out = new Uint8Array(new ArrayBuffer(4 + bytes.length));
	new DataView(out.buffer).setUint32(0, bytes.length);
	out.set(bytes, 4);
	return out;
};
const protoHex = (buf: ArrayBuffer): string => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

interface MockNodeSession {
	seal(plaintext: string): Promise<{ t: "rec"; n: number; ct: string }>;
	open(rec: { t: "rec"; n: number; ct: string }): Promise<string>;
	sendQueue: Promise<void>;
}

function createMockNodeSession(channel: string, sendKey: CryptoKey, recvKey: CryptoKey): MockNodeSession {
	const aad = protoUtf8(`pika-node/1 rec|${channel}`);
	let sent = 0;
	const iv = (n: number): Uint8Array<ArrayBuffer> => {
		const out = new Uint8Array(new ArrayBuffer(12));
		new DataView(out.buffer).setBigUint64(4, BigInt(n));
		return out;
	};
	return {
		sendQueue: Promise.resolve(),
		async seal(plaintext: string) {
			const n = sent++;
			const ct = await protoSubtle().encrypt({ name: "AES-GCM", iv: iv(n), additionalData: aad }, sendKey, protoUtf8(plaintext));
			return { t: "rec", n, ct: protoToB64Url(new Uint8Array(ct)) };
		},
		async open(rec) {
			const plain = await protoSubtle().decrypt({ name: "AES-GCM", iv: iv(rec.n), additionalData: aad }, recvKey, protoFromB64Url(rec.ct));
			return new TextDecoder("utf-8", { fatal: true }).decode(plain);
		},
	};
}

const DEFAULT_TELEMETRY = {
	days: 30,
	generatedAtMs: Date.parse("2026-12-01T12:00:00Z"),
	storage: {
		doSqlite: { dbSizeBytes: 7_500_000_000, capBytes: 10_000_000_000, pctOf10Gb: 75.0, slopeBytesPerDay7d: 50_000_000, projectedDaysTo10Gb: 50, warn: true, tableRows: { sessions: 120, nodes: 1 }, provenance: { unit: "bytes", observer: "do_sqlite", quality: "exact" } },
		committedR2: { pjlBytes: 100_000_000, pdxBytes: 5_000_000, pixBytes: 20_000_000, pposBytes: 3_000_000, pdcBytes: 1_000_000, stagedBytes: 2_000_000, documentBytes: 500_000, totalBytes: 131_500_000, rawJsonlBytes: 420_000_000, bytesUnmeasuredCount: 0, provenance: { unit: "bytes", observer: "r2_commit", quality: "exact" } },
		reconciledR2: { physicalR2Bytes: 135_000_000, stagingBytes: 2_500_000, retiredBytes: 1_000_000, reconciledAtMs: Date.parse("2026-12-01T06:00:00Z"), provenance: { unit: "bytes", observer: "r2_reconcile", quality: "best_effort" } },
		ratios: { transcriptCompression: 3.2, searchIndexMultiplier: 0.24, compactionWriteAmplification: 1.12, stagingRetiredShare: 0.026 },
	},
	compute: {
		queryTags: {},
		doWakesTotal: { wsClient: 10, wsNode: 5, wsRelay: 2, httpIngest: 20, httpQuery: 15, alarmGc: 1, alarmWs: 2, provenance: { unit: "wakes", observer: "do_runtime", quality: "exact" } },
		doActiveWallMs: 30_000,
		doActiveGbS: 3.8,
		workerCpuMs: { value: 900, provenance: { unit: "ms", observer: "worker_cpu", quality: "estimated" } },
		queueCpuMs: { value: 400, provenance: { unit: "ms", observer: "queue_cpu", quality: "estimated" } },
		queueBatchesOk: 25,
		queueRetries: 0,
		memPoolShed503Total: 0,
		heapPeakKb: { value: 24_576, provenance: { unit: "kb", observer: "cap_alloc", quality: "exact" } },
		wasmMb: { value: 32, provenance: { unit: "mb", observer: "wasm_mem", quality: "exact" } },
	},
	network: {
		wsFramesIn: { node: 400, client: 200, relay: 80, billedDoRequests20To1: 34 },
		wsFramesOut: { node: 380, client: 220, relay: 75 },
		wsBytesIn: { node: 100_000, client: 50_000, relay: 20_000 },
		wsBytesOut: { node: 90_000, client: 60_000, relay: 18_000 },
		wsDrops: { code1008: 0, code4429: 0 },
		r2ClassAOps: 300,
		r2ClassBOps: 1500,
		isolateFooterCacheHitRatio: 0.96,
		rtcP2pBytes: 12_000_000,
		rtcTurnBytes: 500_000,
	},
	latency: {
		traceOwnerMs: { count: 10, p50Ms: 11, p95Ms: 28, p99Ms: 42 },
		tracePublicMs: { count: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0 },
		searchTotalMs: { count: 10, p50Ms: 20, p95Ms: 48, p99Ms: 65 },
		searchCollectMs: { count: 10, p50Ms: 12, p95Ms: 30, p99Ms: 40 },
		searchProjectMs: { count: 10, p50Ms: 8, p95Ms: 18, p99Ms: 25 },
		ingestStageR2Ms: { count: 10, p50Ms: 15, p95Ms: 32, p99Ms: 45 },
		nodeSessionRehydrateMs: { count: 5, p50Ms: 30, p95Ms: 60, p99Ms: 80 },
	},
	topProjects: [{ project: "pika", sessions: 12, cost: 3.45, entries: 800 }],
	anomalies: [{ seq: 1, atMs: Date.parse("2026-12-01T11:45:00Z"), kind: "slow_query", entry: "GET /api/v1/search", detail: { req_id: "req_desktop_e2e1", status: 200, wall_ms: 640, rows_read: 5000 } }],
	costEstimate: {
		ratesEffectiveDate: "2026-12-01",
		netUsdEnabled: false,
		grossUsd: 2.34,
		netUsd: 0.75,
		breakdownGrossUsd: { doDuration: 0.5, doSqlRead: 0.2, doSqlWrite: 0.14, r2Storage: 0.3, r2Ops: 0.2, workerQueueCpu: 0.5, rtcTurn: 0.5 },
		provenance: { unit: "usd", observer: "estimator", quality: "estimated" },
	},
	series: [],
};

const DEFAULT_RPC_REPLIES: Record<string, unknown> = {
	"term.list": { terminals: [] },
	"checkouts.list": { checkouts: [], truncated: false },
	"agent.list": { agents: [] },
	"agent.models": { providers: [] },
	"clients.list": { clients: [], pending: [] },
	"fs.readDir": { entries: [], truncated: false },
	"fs.unwatch": {},
	"fs.list": { paths: [], truncated: false, source: "walk" },
	"git.status": { top: "/home/mock", branch: "main", entries: [], truncated: false },
	"node.diagnostics": {
		os: "linux", arch: "x64", nodeVersion: "v24.16.0", daemonVersion: "0.9.0", uptimeMs: 60_000, daemonRssBytes: 64 * 1024 * 1024,
		disks: [], workers: [], activeProcessesCount: 0,
	},
	"models.status": { providers: [{ providerId: "anthropic", name: "Anthropic", configured: false, authTypes: ["api_key", "oauth"] }] },
};

export async function startMockNodeHub(opts: {
	nodeId?: string;
	nodeName?: string;
	telemetry?: Record<string, unknown>;
	onRpc?: (msg: MockRpcMessage, reply: (result: unknown) => Promise<void>, emit: (ev: MockNodeEvent) => Promise<void>) => Promise<boolean> | boolean;
} = {}): Promise<MockNodeHub> {
	const nodeId = opts.nodeId ?? "11111111-1111-4111-8111-111111111111";
	const nodeName = opts.nodeName ?? "mock-node";
	const nodeKeyPair = await protoSubtle().generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
	const nodeSpki = new Uint8Array(await protoSubtle().exportKey("spki", nodeKeyPair.publicKey));
	const nodeFingerprint = protoHex(await protoSubtle().digest("SHA-256", nodeSpki));
	const nodePublicKey = protoToB64Url(nodeSpki);
	const receivedRpc: MockRpcMessage[] = [];
	const httpRequests: Array<{ method: string; url: string; reqId: string | null; auth: string | null }> = [];
	const wsUrls: string[] = [];
	let pingCount = 0;

	const activeChannels = new Map<string, { ws: WebSocket; session: MockNodeSession }>();
	const sendInner = (ws: WebSocket, channel: string, session: MockNodeSession, msg: Record<string, unknown>): Promise<void> => {
		const next = session.sendQueue.then(async () => {
			if (ws.readyState !== ws.OPEN) return;
			const body = await session.seal(JSON.stringify(msg));
			if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "frame", channel, body }));
		});
		session.sendQueue = next.catch(() => {});
		return next;
	};
	const emitNodeEvent = async (event: MockNodeEvent): Promise<void> => {
		for (const [channel, entry] of activeChannels.entries()) await sendInner(entry.ws, channel, entry.session, event);
	};

	const httpRoutes: Record<string, unknown> = {
		"/api/health": { ok: true, version: "0.9.0", basePath: "/", features: ["inline_timing_v1", "relay", "nodes", "agent", "public"] },
		"/api/v1/me": { authenticated: true, passwordRequired: false, authMode: "none" },
		"/api/v1/nodes": { items: [{ id: nodeId, name: nodeName, readAccess: false, online: true, host: "mock.local", publicKey: nodePublicKey, createdAt: "2026-12-01T00:00:00.000Z", lastSeenAt: "2026-12-01T12:00:00.000Z" }] },
		"/api/v1/telemetry": opts.telemetry ?? DEFAULT_TELEMETRY,
		"/api/v1/statistics": { totals: { sessions: 0, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0 }, byDay: [], byModel: [], byProject: [] },
		"/api/v1/facets": { devices: [], projects: [], models: [], repositories: [] },
		"/api/v1/workspace/projects": { projects: [] },
		"/api/v1/workspace/project-keys": { keys: [] },
		"/api/v1/sessions": { items: [] },
		"/api/v1/relay/sessions": { items: [] },
		"/api/v1/relay/events": { items: [] },
		"/api/v1/auth/sessions": { items: [] },
		"/api/v1/settings/providers": { vaultConfigured: true, revision: 0, snapshotRev: 0, updatedAt: null, providers: [], nodes: [] },
	};

	const server: HttpServer = createHttpServer((req, res) => {
		const url = req.url ?? "/";
		const pathname = url.split("?")[0] ?? "/";
		httpRequests.push({
			method: req.method ?? "GET",
			url,
			reqId: (req.headers["x-pika-req-id"] as string | undefined) ?? null,
			auth: req.headers.authorization ?? null,
		});
		if (req.method === "OPTIONS") return void res.writeHead(204).end();
		const body = pathname === "/api/v1/nodes" && req.method !== "GET" ? { ok: true, items: [] } : (httpRoutes[pathname] ?? { ok: true, items: [] });
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	});

	const wss = new WebSocketServer({ server, path: "/api/v1/node/connect" });
	let chanSeq = 0;
	let watchSeq = 0;

	wss.on("connection", (ws, req) => {
		wsUrls.push(req.url ?? "");
		ws.send(JSON.stringify({ type: "welcome", serverVersion: "0.9.0", transportVersion: 2, limits: { heartbeatSeconds: 20, maxFrameBytes: 2 * 1024 * 1024, maxChannels: 16 } }));
		ws.send(JSON.stringify({ type: "nodes", items: [{ id: nodeId, name: nodeName, host: "mock.local", online: true, version: "0.9.0", publicKey: nodePublicKey }] }));

		const pendingByChan = new Map<string, { ephPrivate: CryptoKey; peerEph: CryptoKey; th: Uint8Array<ArrayBuffer> }>();
		const sessionByChan = new Map<string, MockNodeSession>();

		ws.on("message", async (raw) => {
			const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
			if (msg.type === "ping") return pingCount++, void ws.send(JSON.stringify({ type: "pong" }));
			if (msg.type === "open") return void ws.send(JSON.stringify({ type: "opened", ref: msg.ref, channel: `ch-${++chanSeq}`, node: msg.node }));
			if (msg.type === "close") {
				const ch = String(msg.channel ?? "");
				pendingByChan.delete(ch);
				sessionByChan.delete(ch);
				activeChannels.delete(ch);
				return;
			}
			if (msg.type !== "frame") return;
			const ch = String(msg.channel ?? "");
			const body = msg.body as Record<string, unknown>;
			if (body.t === "hs1") {
				const clientSpki = protoFromB64Url(String(body.clientKey));
				const clientEphRaw = protoFromB64Url(String(body.eph));
				const peerEph = await protoSubtle().importKey("raw", clientEphRaw, { name: "ECDH", namedCurve: "P-256" }, true, []);
				const eph = await protoSubtle().generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
				const ephRaw = new Uint8Array(await protoSubtle().exportKey("raw", eph.publicKey));
				const th = new Uint8Array(
					await protoSubtle().digest(
						"SHA-256",
						protoConcat(
							protoLp("pika-node/1 handshake"),
							protoLp(ch),
							protoLp(nodeId),
							protoLp(clientSpki),
							protoLp(clientEphRaw),
							protoLp(typeof body.label === "string" ? body.label : ""),
							protoLp(nodeSpki),
							protoLp(ephRaw),
						),
					),
				);
				const sig = new Uint8Array(await protoSubtle().sign({ name: "ECDSA", hash: "SHA-256" }, nodeKeyPair.privateKey, protoConcat(protoUtf8("pika-node/1 node-sig"), th)));
				pendingByChan.set(ch, { ephPrivate: eph.privateKey, peerEph, th });
				ws.send(JSON.stringify({ type: "frame", channel: ch, body: { t: "hs2", v: 1, nodeKey: nodePublicKey, eph: protoToB64Url(ephRaw), sig: protoToB64Url(sig) } }));
			} else if (body.t === "hs3") {
				const pending = pendingByChan.get(ch);
				if (!pending) return;
				pendingByChan.delete(ch);
				const base = await protoSubtle().importKey("raw", await protoSubtle().deriveBits({ name: "ECDH", public: pending.peerEph }, pending.ephPrivate, 256), "HKDF", false, ["deriveKey"]);
				const derive = (info: string, usage: KeyUsage) =>
					protoSubtle().deriveKey({ name: "HKDF", hash: "SHA-256", salt: pending.th, info: protoUtf8(info) }, base, { name: "AES-GCM", length: 256 }, false, [usage]);
				const [sendKey, recvKey] = await Promise.all([derive("pika-node/1 n2c", "encrypt"), derive("pika-node/1 c2n", "decrypt")]);
				const session = createMockNodeSession(ch, sendKey, recvKey);
				sessionByChan.set(ch, session);
				activeChannels.set(ch, { ws, session });
				await sendInner(ws, ch, session, {
					type: "welcome",
					node: nodeId,
					name: nodeName,
					host: "mock.local",
					home: "/home/mock",
					version: "0.9.0",
					buildNumber: 2,
					activeRuns: 0,
					protocolVersion: 1,
					role: "admin",
					capabilities: ["terminal", "files", "agent", "bots", "browser", "desktop", "rtc"],
					limits: { maxRecordBytes: 1024 * 1024, maxSnapshotBytes: 2 * 1024 * 1024, maxReadBytes: 512 * 1024, maxUploadBytes: 50 * 1024 * 1024, maxUploadChunkBytes: 256 * 1024 },
				});
			} else if (body.t === "rec") {
				const session = sessionByChan.get(ch);
				if (!session) return;
				const clientMsg = JSON.parse(await session.open(body as { t: "rec"; n: number; ct: string })) as MockRpcMessage;
				receivedRpc.push(clientMsg);
				const reply = async (result: unknown) => {
					if (typeof clientMsg.id === "string") await sendInner(ws, ch, session, { type: "reply", id: clientMsg.id, result });
				};
				const emit = (ev: MockNodeEvent) => sendInner(ws, ch, session, ev);
				if (opts.onRpc && (await opts.onRpc(clientMsg, reply, emit))) return;
				if (typeof clientMsg.id === "string") {
					await reply(clientMsg.type === "fs.watch" ? { watch: `w-${++watchSeq}` } : (DEFAULT_RPC_REPLIES[clientMsg.type] ?? {}));
				}
			}
		});

		ws.on("close", () => {
			for (const ch of sessionByChan.keys()) activeChannels.delete(ch);
		});
	});

	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	return {
		url: origin,
		origin,
		nodeId,
		nodeName,
		nodeFingerprint,
		receivedRpc,
		httpRequests,
		wsUrls,
		get pingCount() {
			return pingCount;
		},
		emitNodeEvent,
		async close() {
			for (const client of wss.clients) client.terminate();
			await new Promise<void>((r) => wss.close(() => r()));
			await new Promise<void>((r) => server.close(() => r()));
		},
	};
}
