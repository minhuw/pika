import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { type AddressInfo, createConnection } from "node:net";
import { join } from "node:path";
import type { BrowserWindow, MessageChannelMain, MessagePortMain, Session, WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { FRAME_HEADERS } from "../../../web/src/documents/modes/web/policy";

const electronMocks = vi.hoisted(() => {
	const openExternalMock = vi.fn(async () => {});
	const ipcOn = vi.fn<(channel: string, listener: (event: unknown, value: unknown) => void) => void>();
	const setBadgeCount = vi.fn();
	const createdNotifications: Array<{
		title: string;
		body: string;
		shown: boolean;
		closed: boolean;
		listeners: Map<string, Set<(...args: unknown[]) => void>>;
		emit(event: string, ...args: unknown[]): void;
	}> = [];
	class MockNotification {
		static isSupported = vi.fn(() => true);
		readonly title: string;
		readonly body: string;
		shown = false;
		closed = false;
		readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
		constructor(opts: { title: string; body?: string }) {
			this.title = opts.title;
			this.body = opts.body ?? "";
			createdNotifications.push(this);
		}
		on(event: string, fn: (...args: unknown[]) => void) {
			let set = this.listeners.get(event);
			if (!set) {
				set = new Set();
				this.listeners.set(event, set);
			}
			set.add(fn);
			return this;
		}
		removeAllListeners() {
			this.listeners.clear();
		}
		emit(event: string, ...args: unknown[]) {
			for (const fn of [...(this.listeners.get(event) ?? [])]) fn(...args);
		}
		show() {
			this.shown = true;
		}
		close() {
			this.closed = true;
		}
	}
	return { openExternalMock, createdNotifications, MockNotification, ipcOn, setBadgeCount };
});
const openExternalMock = electronMocks.openExternalMock;

vi.mock("electron", () => ({
	app: { name: "pika", focus: vi.fn(), setBadgeCount: electronMocks.setBadgeCount },
	dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
	globalShortcut: { register: vi.fn(), unregisterAll: vi.fn() },
	ipcMain: { handle: vi.fn(), on: electronMocks.ipcOn },
	Menu: { buildFromTemplate: vi.fn(() => ({})), setApplicationMenu: vi.fn() },
	Notification: electronMocks.MockNotification,
	shell: { openExternal: electronMocks.openExternalMock },
}));

import { buildAuthorizeUrl, generatePkcePair, PkcePairingController, probeServerAuthMode, verifyStateEqual } from "../../src/main/auth";
import type { LocalNodeController } from "../../src/main/localNode";
import { MacOsIntegration, MAX_TRACKED_NOTIFICATIONS } from "../../src/main/macos";
import { setupNetworkAuth, WebSocketBridge } from "../../src/main/network";
import { handleAppProtocolRequest, injectDesktopMeta, resolveSafeDistFile } from "../../src/main/protocol";
import {
	buildCspHeader,
	isAllowedExternalUrl,
	isAllowedRendererUrl,
	isAuthorizedPikaUrl,
	isWithinAppOrigin,
	normalizeBasePath,
	parseServerUrl,
	resolveDevRendererUrl,
	resolveSafeUpdateOrigin,
	safeOpenExternal,
} from "../../src/main/security";
import { TokenStore } from "../../src/main/tokenStore";
import { IPC_CHANNELS, type WsBridgeEvent } from "../../src/shared/ipc";
import {
	BASIC_TEXT_STORAGE,
	completeCallback,
	createDesktopHarness,
	createTempDirTracker,
	FAKE_ENCRYPTED_STORAGE,
	startMeServer,
	startTestHttpServer,
	waitUntil,
} from "./support";

const { makeTempDir, cleanupTempDirs } = createTempDirTracker();
const g = globalThis as Record<string, unknown>;

afterEach(() => {
	cleanupTempDirs();
});

describe("PKCE S256 & state verification", () => {
	it("generates 32-byte base64url verifier, matching S256 challenge, and verifies state in constant time", () => {
		const pair = generatePkcePair();
		expect(pair.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(pair.codeChallenge).toBe(createHash("sha256").update(pair.codeVerifier).digest("base64url"));
		expect(pair.state.length).toBeGreaterThanOrEqual(20);
		expect(verifyStateEqual(pair.state, pair.state)).toBe(true);
		for (const bad of [`${pair.state}x`, "wrong-state", "", null]) {
			expect(verifyStateEqual(bad, pair.state)).toBe(false);
		}
	});

	it("builds authorize URL respecting basePath", () => {
		const parsed = new URL(
			buildAuthorizeUrl({
				origin: "https://hub.example.com",
				basePath: "/u/alice",
				codeChallenge: "abc123",
				redirectUri: "http://127.0.0.1:43210/callback",
				state: "state-xyz",
				clientName: "pika Desktop",
			}),
		);
		expect(parsed.origin).toBe("https://hub.example.com");
		expect(parsed.pathname).toBe("/u/alice/auth/client/authorize");
		expect(Object.fromEntries(parsed.searchParams.entries())).toEqual({
			response_type: "code",
			code_challenge: "abc123",
			code_challenge_method: "S256",
			redirect_uri: "http://127.0.0.1:43210/callback",
			state: "state-xyz",
			client_name: "pika Desktop",
		});
	});
});

describe("probeServerAuthMode", () => {
	it.each([
		["proxy authenticated with passwordRequired:false", { authMode: "proxy", passwordRequired: false, authenticated: true }, "proxy"],
		["proxy unauthenticated", { authMode: "proxy", passwordRequired: false, authenticated: false }, "password"],
		["explicit none", { authMode: "none", passwordRequired: false, authenticated: true }, "none"],
		["missing authMode defaults to password", { passwordRequired: false, authenticated: true }, "password"],
		["password mode", { authMode: "password", passwordRequired: true, authenticated: false }, "password"],
	])("classifies %s", async (_label, body, expected) => {
		const srv = await startTestHttpServer((req, res) => {
			if (req.url !== "/api/v1/me") return void res.writeHead(404).end();
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
		});
		try {
			await expect(probeServerAuthMode(srv.url, "/")).resolves.toBe(expected);
		} finally {
			await srv.close();
		}
	});
});

describe("CSP builder", () => {
	it.each([
		[
			"unset PIKA_URL",
			undefined,
			["default-src 'self'", "img-src 'self' data: blob:;", "connect-src 'self';"],
		],
		[
			"configured PIKA_ORIGIN",
			"https://pika.example.com:8443/u/alice",
			[
				"img-src 'self' data: blob: https://pika.example.com:8443;",
				"connect-src 'self' https://pika.example.com:8443 wss://pika.example.com:8443;",
			],
		],
	])("builds strict CSP with wasm-unsafe-eval, media-src 'self' blob:, and zero JS 'unsafe-eval' (%s)", (_label, origin, required) => {
		const csp = buildCspHeader(origin);
		for (const part of ["script-src 'self' 'wasm-unsafe-eval';", "media-src 'self' blob:;", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", ...required]) {
			expect(csp).toContain(part);
		}
		expect(csp).not.toContain("'unsafe-eval'");
	});
});

describe("Strict origin + basePath authorization scope", () => {
	const localAlice = { origin: "http://127.0.0.1:4123", basePath: "/u/alice" };
	const httpsAlice = { origin: "https://pika.example.com", basePath: "/u/alice" };
	const httpsRoot = { origin: "https://pika.example.com", basePath: "/" };
	const localRoot = { origin: "http://127.0.0.1:4123", basePath: "/" };

	it.each([
		// Exact origin + basePath boundary & sibling/origin/scheme rejections
		["http://127.0.0.1:4123/u/alice/api/v1/sessions", localAlice, true],
		["ws://127.0.0.1:4123/u/alice/api/v1/node/connect", localAlice, true],
		["http://127.0.0.1:4123/u/alice2/api/v1/sessions", localAlice, false],
		["http://127.0.0.1:4123/u/bob/api/v1/sessions", localAlice, false],
		["http://127.0.0.1:4123/u/alice/api/public/sessions", localAlice, false],
		["http://127.0.0.1:4123/u/alice/api/public/webhooks/wh_1", localAlice, false],
		["http://127.0.0.1:4123/u/alice/auth/client/authorize", localAlice, false],
		["http://127.0.0.1:4123/u/alice/auth/clients/token", localAlice, false],
		["http://127.0.0.1:4999/u/alice/api/v1/sessions", localAlice, false],
		["https://evil.example/u/alice/api/v1/sessions", localAlice, false],
		["https://127.0.0.1:4123/u/alice/api/v1/sessions", localAlice, false],
		// Root basePath '/'
		["https://pika.example.com/api/v1/me", httpsRoot, true],
		["wss://pika.example.com/api/v1/node/connect", httpsRoot, true],
		["https://pika.example.com/api/public/statistics", httpsRoot, false],
		// Double-slash, uppercase, trailing-slash, percent-encoded, excluded routes, userinfo
		["http://127.0.0.1:4123/u/alice//api/public/sessions", localAlice, false],
		["http://127.0.0.1:4123/u/alice//api/v1/sessions", localAlice, true],
		["http://127.0.0.1:4123/u/alice/api/./public/sessions", localAlice, false],
		["http://127.0.0.1:4123/u/alice/API/PUBLIC/sessions", localAlice, false],
		["http://127.0.0.1:4123/u/alice/API/V1/LOGIN", localAlice, false],
		["http://127.0.0.1:4123/u/alice/API/V1/LOGOUT", localAlice, false],
		["http://127.0.0.1:4123/u/alice/auth/clients/token/", localAlice, false],
		["http://127.0.0.1:4123/u/alice/api/v1/login/", localAlice, false],
		["http://127.0.0.1:4123/u/alice/api/v1/logout/", localAlice, false],
		["http://127.0.0.1:4123/u/alice/auth/client/authorize/", localAlice, false],
		["http://127.0.0.1:4123/u/alice/api%2fpublic/sessions", localAlice, false],
		["http://127.0.0.1:4123/u/alice/%2e%2e/api/v1/me", localAlice, false],
		["http://127.0.0.1:4123/u/alice/api/node/ws", localAlice, false],
		["http://127.0.0.1:4123/u/alice/api/node/join", localAlice, false],
		["http://127.0.0.1:4123/u/alice/api/node/ingest/batch", localAlice, false],
		["http://127.0.0.1:4123/u/alice/api/node/sync/bots", localAlice, false],
		["http://127.0.0.1:4123/u/alice/api/node/agent/memory", localAlice, false],
		["http://127.0.0.1:4123/u/alice/__internal/tail-ingest", localAlice, false],
		["http://user:pass@127.0.0.1:4123/u/alice/api/v1/me", localAlice, false],
		["https://pika.example.com/u/alice/api/v1/me", { origin: "https://user:pass@pika.example.com", basePath: "/u/alice" }, false],
		// ?v=2 strict query lock on /api/v1/node/connect & node namespace exclusions
		["wss://pika.example.com/u/alice/api/v1/node/connect", httpsAlice, true],
		["wss://pika.example.com/u/alice/api/v1/node/connect?v=2", httpsAlice, true],
		["ws://127.0.0.1:4123/api/v1/node/connect?v=2", localRoot, true],
		["wss://pika.example.com/u/alice/api/v1/node/connect?v=1", httpsAlice, false],
		["wss://pika.example.com/u/alice/api/v1/node/connect?v=3", httpsAlice, false],
		["wss://pika.example.com/u/alice/api/v1/node/connect?v=2&extra=1", httpsAlice, false],
		["wss://pika.example.com/u/alice/api/v1/node/connect?v=2&v=2", httpsAlice, false],
		["wss://pika.example.com/u/alice/api/v1/node/connect?token=evil", httpsAlice, false],
		["wss://pika.example.com/u/alice/api/v1/node/connect?v=2#frag", httpsAlice, false],
		["wss://evil.example/u/alice/api/v1/node/connect?v=2", httpsAlice, false],
		["wss://pika.example.com/u/bob/api/v1/node/connect?v=2", httpsAlice, false],
		["wss://pika.example.com/u/alice/api/node/ws", httpsAlice, false],
		["https://pika.example.com/u/alice/api/node/join", httpsAlice, false],
		["https://pika.example.com/u/alice/api/v1/sessions?limit=50", httpsAlice, true],
		["https://pika.example.com/u/alice/api/v1/telemetry?days=30", httpsAlice, true],
	])("isAuthorizedPikaUrl(%s) -> %s", (url, target, expected) => {
		expect(isAuthorizedPikaUrl(url, target)).toBe(expected);
	});
});

describe("TokenStore safeStorage custody & basic_text refusal", () => {
	it("persists encrypted token without plaintext pko_ on disk and restores on reload", () => {
		const dir = makeTempDir("pika-store-enc-");
		const token = `pko_${"a".repeat(43)}`;

		const store1 = new TokenStore(dir, FAKE_ENCRYPTED_STORAGE, { initialServerUrl: "https://pika.example.com/u/alice" });
		store1.load();
		expect(store1.getStorageStatus().persistenceRefused).toBe(false);
		store1.setToken(token);

		const encPath = join(dir, "owner-credential.enc");
		expect(existsSync(encPath)).toBe(true);
		expect(readFileSync(encPath, "utf8")).not.toContain("pko_");
		if (process.platform !== "win32") expect(statSync(encPath).mode & 0o777).toBe(0o600);

		const store2 = new TokenStore(dir, FAKE_ENCRYPTED_STORAGE, { initialServerUrl: "https://pika.example.com/u/alice" });
		store2.load();
		expect(store2.getToken()).toBe(token);
	});

	it("refuses disk persistence when backend is basic_text or encryption is unavailable", () => {
		const token = `pko_${"b".repeat(43)}`;
		const cases = [
			{
				adapter: FAKE_ENCRYPTED_STORAGE,
				opts: { platform: "linux" as const, forcedBackend: "basic_text", initialServerUrl: "http://127.0.0.1:4123" },
			},
			{
				adapter: { ...FAKE_ENCRYPTED_STORAGE, isEncryptionAvailable: () => false },
				opts: { initialServerUrl: "http://127.0.0.1:4123" },
			},
		];
		for (const c of cases) {
			const dir = makeTempDir("pika-store-refuse-");
			const store = new TokenStore(dir, c.adapter, c.opts);
			store.load();
			expect(store.getStorageStatus().persistenceRefused).toBe(true);
			expect(g.__pikaPersistedPlaintextToken).toBe(false);
			store.setToken(token);
			expect(store.getToken()).toBe(token);
			expect(existsSync(join(dir, "owner-credential.enc"))).toBe(false);
			expect(g.__pikaPersistedPlaintextToken).toBe(false);
		}
	});
});

describe("Update origin guard & URL/navigation security filters", () => {
	it.each([
		["https://compromised-hub.test/updates", "https://compromised-hub.test", null],
		["https://pika.example.com/updates", "http://pika.example.com", null],
		["https://PIKA.EXAMPLE.COM/updates", "http://pika.example.com:4123", null],
		["https://user:pass@updates.example.com/rel", "https://pika.example.com", null],
		["http://updates.example.com/rel", "https://pika.example.com", null],
		[undefined, "https://pika.example.com", null],
		["https://github.com/org/pika/releases", "https://pika.example.com", "https://github.com"],
	])("resolveSafeUpdateOrigin(%s, %s) -> %s", (updateUrl, pikaOrigin, expected) => {
		expect(resolveSafeUpdateOrigin(updateUrl, pikaOrigin)).toBe(expected);
	});

	it("allows only https: for external URLs and app://pika or explicit loopback dev origin for renderer navigation", async () => {
		for (const [url, expected] of [
			["https://docs.example.com/guide", true],
			["https://user:pass@docs.example.com/guide", false],
			["http://insecure.example.com", false],
			["file:///etc/passwd", false],
			["javascript:alert(1)", false],
			["data:text/html,hi", false],
		] as const) {
			expect(isAllowedExternalUrl(url)).toBe(expected);
		}
		for (const [url, expected] of [
			["app://pika/workspace", true],
			["app://pika:8080/workspace", false],
			["app://user:pass@pika/workspace", false],
			["app://other/workspace", false],
			["https://example.com", false],
			["file:///etc/passwd", false],
		] as const) {
			expect(isWithinAppOrigin(url)).toBe(expected);
		}
		for (const [raw, isPackaged, expected] of [
			["http://127.0.0.1:5173/workspace", false, "http://127.0.0.1:5173"],
			["http://localhost:5173", false, "http://localhost:5173"],
			["http://127.0.0.1:5173", true, null],
			["http://127.0.0.1", false, null],
			["https://localhost:5173", false, null],
			["http://evil.example:5173", false, null],
			["http://user:pass@127.0.0.1:5173", false, null],
		] as const) {
			expect(resolveDevRendererUrl(raw, isPackaged)).toBe(expected);
		}
		for (const [raw, devOrigin, expected] of [
			["app://pika/workspace", null, true],
			["http://127.0.0.1:5173/workspace", null, false],
			["http://127.0.0.1:5173/workspace", "http://127.0.0.1:5173", true],
			["http://127.0.0.1:9999/workspace", "http://127.0.0.1:5173", false],
		] as const) {
			expect(isAllowedRendererUrl(raw, devOrigin)).toBe(expected);
		}

		const logFile = join(makeTempDir("ext-log-"), "ext.log");
		for (const [url, expected] of [
			["http://bad.example", false],
			["https://user:pass@bad.example/docs", false],
			["javascript:alert(1)", false],
			["https://good.example/docs", true],
		] as const) {
			expect(await safeOpenExternal(url, { logPath: logFile })).toBe(expected);
		}
		expect(readFileSync(logFile, "utf8")).toBe("https://good.example/docs\n");
	});

	it("allows loopback HTTP preview URLs externally while rejecting non-loopback http and javascript URLs", async () => {
		for (const [url, expected] of [
			["http://localhost:5173", true],
			["http://127.0.0.1:5173/workspace", true],
			["http://[::1]:5173/preview", true],
			["http://localhost", false],
			["http://evil.example", false],
			["http://evil.example:5173", false],
			["javascript:alert(1)", false],
			["file:///etc/passwd", false],
			["https://docs.example.com/guide", true],
		] as const) {
			expect(isAllowedExternalUrl(url), url).toBe(expected);
		}
		const logFile = join(makeTempDir("loopback-ext-log-"), "ext.log");
		for (const [url, expected] of [
			["http://localhost:5173", true],
			["http://evil.example", false],
			["javascript:alert(1)", false],
		] as const) {
			expect(await safeOpenExternal(url, { logPath: logFile }), url).toBe(expected);
		}
		expect(readFileSync(logFile, "utf8")).toBe("http://localhost:5173\n");
	});

	it("normalizes server URLs and rejects embedded credentials or non-http schemes", () => {
		for (const [raw, norm] of [
			["/u/alice/", "/u/alice"],
			["/u//alice///", "/u/alice"],
			["///", "/"],
			["", "/"],
		] as const) {
			expect(normalizeBasePath(raw)).toBe(norm);
		}
		expect(parseServerUrl("https://user:pass@pika.example.com").ok).toBe(false);
		expect(parseServerUrl("file:///etc/passwd").ok).toBe(false);
		expect(parseServerUrl("https://pika.example.com/u/alice/")).toEqual({
			ok: true,
			origin: "https://pika.example.com",
			basePath: "/u/alice",
			serverUrl: "https://pika.example.com/u/alice",
		});
	});
});

describe("app://pika protocol & SPA fallback", () => {
	it("serves the web document frame with its own policy, and nothing else with it", async () => {
		const dist = makeTempDir("pika-doc-frame-");
		writeFileSync(join(dist, "index.html"), "<!doctype html><html><head></head><body>app</body></html>");
		const cfg = () => ({ origin: "https://pika.example.com", basePath: "/", paired: true });
		const get = (path: string) => handleAppProtocolRequest(new Request(`app://pika${path}`), dist, cfg);
		// Without the file: an error, never the app in the frame.
		expect((await get("/doc-frame.html")).status).toBe(404);
		const file = "<!doctype html><html><head></head><body>frame</body></html>";
		writeFileSync(join(dist, "doc-frame.html"), file);
		const frame = await get("/doc-frame.html");
		expect(frame.status).toBe(200);
		expect(await frame.text()).toBe(file);
		for (const [name, value] of Object.entries(FRAME_HEADERS)) expect(frame.headers.get(name)).toBe(value);
		for (const path of ["/", "/doc-frame", "/doc-frame.html/", "/x/doc-frame.html"]) {
			const other = await get(path);
			expect(other.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
			expect(other.headers.get("connection-allowlist")).toBeNull();
		}
	});

	it("serves assets, 404s missing /assets/*, prevents path traversal, and injects desktop meta on SPA fallback", async () => {
		const dist = makeTempDir("pika-dist-");
		mkdirSync(join(dist, "assets"), { recursive: true });
		writeFileSync(join(dist, "index.html"), "<!doctype html><html><head><title>pika</title></head><body></body></html>");
		writeFileSync(join(dist, "assets", "app.js"), "console.log('ok');");
		const minimalWasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
		writeFileSync(join(dist, "assets", "terminal.wasm"), minimalWasm);

		expect(resolveSafeDistFile(dist, "/../../etc/passwd")).toBeNull();
		expect(resolveSafeDistFile(dist, "/%2e%2e/secret")).toBeNull();

		const cfg = () => ({ origin: "https://pika.example.com", basePath: "/u/alice", paired: true });
		const spaResp = await handleAppProtocolRequest(new Request("app://pika/s/nonexistent"), dist, cfg);
		expect(spaResp.status).toBe(200);
		expect(spaResp.headers.get("content-security-policy")).toContain("connect-src 'self' https://pika.example.com wss://pika.example.com");
		const html = await spaResp.text();
		expect(html).toContain('<meta name="pika-base" content="/" />');
		expect(html).toContain('<meta name="pika-storage-base" content="/u/alice" />');
		expect(html).toContain('<meta name="pika-api-base" content="https://pika.example.com/u/alice" />');

		const assetResp = await handleAppProtocolRequest(new Request("app://pika/assets/app.js"), dist, cfg);
		expect(assetResp.status).toBe(200);
		expect(assetResp.headers.get("content-length")).toBe(String(Buffer.byteLength("console.log('ok');", "utf8")));
		expect(assetResp.body).not.toBeNull();
		expect(await assetResp.text()).toBe("console.log('ok');");

		const headAssetResp = await handleAppProtocolRequest(new Request("app://pika/assets/terminal.wasm", { method: "HEAD" }), dist, cfg);
		expect(headAssetResp.status).toBe(200);
		expect(headAssetResp.headers.get("content-type")).toBe("application/wasm");
		expect(headAssetResp.headers.get("content-length")).toBe(String(minimalWasm.length));
		expect(headAssetResp.body).toBeNull();

		const wasmResp = await handleAppProtocolRequest(new Request("app://pika/assets/terminal.wasm"), dist, cfg);
		expect(wasmResp.status).toBe(200);
		expect(wasmResp.headers.get("content-type")).toBe("application/wasm");
		expect(wasmResp.headers.get("content-length")).toBe(String(minimalWasm.length));
		expect(wasmResp.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
		expect(wasmResp.headers.get("x-content-type-options")).toBe("nosniff");
		expect(new Uint8Array(await wasmResp.arrayBuffer())).toEqual(new Uint8Array(minimalWasm));

		for (const [req, status] of [
			[new Request("app://pika/assets/missing.js"), 404],
			[new Request("app://pika/", { method: "POST" }), 405],
			[new Request("app://other/"), 404],
			[new Request("app://pika:8080/workspace"), 404],
		] as const) {
			expect((await handleAppProtocolRequest(req, dist, cfg)).status).toBe(status);
		}

		const injected = injectDesktopMeta(
			'<head><meta name="pika-base" content="/old"><script src="./boot.js"></script><script type="module" src="./assets/index.js"></script></head>',
			{ origin: "", basePath: "/", paired: false },
		);
		expect(injected).not.toContain("/old");
		expect(injected).not.toContain("pika-api-base");
		expect(injected).toContain('src="/boot.js"');
		expect(injected).toContain('src="/assets/index.js"');
	});
});

describe("PkcePairingController DoS isolation & cancel handling", () => {
	it("returns 400 on malformed HTTP requests without aborting active pairing", async () => {
		const token = `pko_${"x".repeat(43)}`;
		const srv = await startTestHttpServer((req, res) => {
			if (req.url === "/auth/clients/token" && req.method === "POST") {
				res.writeHead(200, { "content-type": "application/json" });
				return void res.end(JSON.stringify({ id: "c-1", name: "pika Desktop", token }));
			}
			res.writeHead(404).end();
		});
		const ctrl = new PkcePairingController();
		let capturedAuthUrl = "";
		try {
			const pairingPromise = ctrl.startPairing({
				origin: srv.url,
				basePath: "/",
				clientName: "pika Desktop",
				openExternal: (url) => {
					capturedAuthUrl = url;
				},
			});
			await waitUntil(() => capturedAuthUrl !== "", 50);
			expect(capturedAuthUrl).not.toBe("");
			const cbPort = Number(new URL(new URL(capturedAuthUrl).searchParams.get("redirect_uri")!).port);

			const rawResponse = await new Promise<string>((resolveRaw, rejectRaw) => {
				const sock = createConnection(cbPort, "127.0.0.1", () => {
					sock.write("GET http://[::1/callback HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
				});
				let buf = "";
				sock.on("data", (c) => (buf += c.toString("utf8")));
				sock.on("end", () => resolveRaw(buf));
				sock.on("error", rejectRaw);
			});
			expect(rawResponse).toMatch(/^HTTP\/1\.1 400 /);

			expect((await completeCallback(capturedAuthUrl, "good-code")).status).toBe(200);
			expect(await pairingPromise).toEqual({ ok: true, id: "c-1", name: "pika Desktop", token });
		} finally {
			ctrl.cancel();
			await srv.close();
		}
	});

	it("returns 409 when cancelled during in-flight exchange and revokes late minted tokens", async () => {
		const mintedToken = `pko_${"z".repeat(43)}`;
		let revokedAuth: string | undefined;
		let tokenDelayMs = 250;
		const srv = await startTestHttpServer((req, res) => {
			if (req.url === "/auth/clients/token" && req.method === "POST") {
				const timer = setTimeout(() => {
					if (!res.writableEnded) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ id: "c-2", name: "pika Desktop", token: mintedToken }));
					}
				}, tokenDelayMs);
				req.on("close", () => clearTimeout(timer));
				return;
			}
			if (req.url === "/api/v1/auth/clients/self" && req.method === "DELETE") {
				revokedAuth = req.headers.authorization;
				return void res.writeHead(204).end();
			}
			res.writeHead(404).end();
		});

		const ctrl = new PkcePairingController();
		const begin = async () => {
			let authUrl = "";
			const promise = ctrl.startPairing({
				origin: srv.url,
				basePath: "/",
				clientName: "pika Desktop",
				openExternal: (u) => {
					authUrl = u;
				},
			});
			await waitUntil(() => authUrl !== "", 50);
			return { authUrl, promise };
		};
		try {
			// Case 1: Abort during slow token exchange -> 409 HTML and cancelled outcome
			const r1 = await begin();
			const cbPromise1 = completeCallback(r1.authUrl, "c1");
			await new Promise((r) => setTimeout(r, 40));
			ctrl.cancel();
			const [cbRes1, outcome1] = await Promise.all([cbPromise1, r1.promise]);
			expect(outcome1).toEqual({ ok: false, error: "Pairing cancelled." });
			expect(cbRes1.status).toBe(409);
			expect(await cbRes1.text()).toContain("Pairing cancelled");

			// Case 2: Token minted just as cancel() fires -> 409 HTML + DELETE /api/v1/auth/clients/self
			tokenDelayMs = 0;
			const realFetch = globalThis.fetch;
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				const resp = await realFetch(input, init);
				if (urlStr.endsWith("/auth/clients/token")) {
					const origJson = resp.json.bind(resp);
					resp.json = async () => {
						ctrl.cancel();
						return origJson();
					};
				}
				return resp;
			});
			try {
				const r2 = await begin();
				const cbRes2 = await completeCallback(r2.authUrl, "c2", realFetch);
				expect(await r2.promise).toEqual({ ok: false, error: "Pairing cancelled." });
				expect(cbRes2.status).toBe(409);
				expect(await cbRes2.text()).toContain("Pairing cancelled");
				await waitUntil(() => Boolean(revokedAuth), 50);
				expect(revokedAuth).toBe(`Bearer ${mintedToken}`);
			} finally {
				fetchSpy.mockRestore();
			}
		} finally {
			ctrl.cancel();
			await srv.close();
		}
	});
});

describe("WebSocketBridge close & closeAll lifecycle", () => {
	it("emits close WsBridgeEvent and empties sockets map on client-initiated close", async () => {
		const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		wss.on("connection", (ws) => ws.send("welcome-frame"));
		await new Promise<void>((r) => wss.once("listening", r));
		const port = (wss.address() as AddressInfo).port;
		const wsUrl = `ws://127.0.0.1:${port}/u/alice/api/v1/node/connect`;

		const store = new TokenStore(makeTempDir("pika-ws-bridge-"), BASIC_TEXT_STORAGE, {
			initialServerUrl: `http://127.0.0.1:${port}/u/alice`,
		});
		store.load();
		const bridge = new WebSocketBridge(store, vi.fn());
		const events: WsBridgeEvent[] = [];
		const sender = {
			isDestroyed: () => false,
			send: (ch: string, ev: WsBridgeEvent) => ch === IPC_CHANNELS.wsEvent && events.push(ev),
		} as unknown as WebContents;

		try {
			bridge.open("ws-1", wsUrl, sender);
			await waitUntil(() => events.some((e) => e.id === "ws-1" && e.kind === "message"));
			expect(events.some((e) => e.id === "ws-1" && e.kind === "open")).toBe(true);
			expect(events.some((e) => e.id === "ws-1" && e.kind === "message" && e.data === "welcome-frame")).toBe(true);
			expect(bridge.size).toBe(1);

			bridge.close("ws-1", 1000, "bye");
			await waitUntil(() => events.some((e) => e.id === "ws-1" && e.kind === "close"));
			expect(events.find((e) => e.id === "ws-1" && e.kind === "close")).toEqual({
				id: "ws-1",
				kind: "close",
				code: 1000,
				reason: "bye",
				wasClean: true,
			});
			expect(bridge.size).toBe(0);

			bridge.open("ws-2", wsUrl, sender);
			bridge.close("ws-2", 1000, "early");
			await waitUntil(() => events.some((e) => e.id === "ws-2" && e.kind === "close"));
			expect(events.some((e) => e.id === "ws-2" && e.kind === "close")).toBe(true);
			expect(bridge.size).toBe(0);
		} finally {
			bridge.closeAll(1000, "cleanup");
			await new Promise<void>((r) => wss.close(() => r()));
		}
	});

	it("cleans up sockets on WebContents destroyed, render-process-gone, main-frame navigation (ignoring same-document), win closed, and destroyed emitEvent", async () => {
		const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		let serverCloseCount = 0;
		const serverSockets = new Set<import("ws").WebSocket>();
		wss.on("connection", (ws) => {
			serverSockets.add(ws);
			ws.on("close", () => {
				serverSockets.delete(ws);
				serverCloseCount++;
			});
		});
		await new Promise<void>((r) => wss.once("listening", r));
		const port = (wss.address() as AddressInfo).port;
		const wsUrl = `ws://127.0.0.1:${port}/u/alice/api/v1/node/connect`;

		const store = new TokenStore(makeTempDir("pika-ws-lifecycle-"), BASIC_TEXT_STORAGE, {
			initialServerUrl: `http://127.0.0.1:${port}/u/alice`,
		});
		store.load();
		const bridge = new WebSocketBridge(store, vi.fn(), { maxSocketsPerSender: 2 });

		const makeSender = (id: number) => {
			const ee = new EventEmitter();
			let destroyed = false;
			const events: WsBridgeEvent[] = [];
			const sender = {
				id,
				isDestroyed: () => destroyed,
				on: ee.on.bind(ee),
				once: ee.once.bind(ee),
				send: (ch: string, ev: WsBridgeEvent) => ch === IPC_CHANNELS.wsEvent && events.push(ev),
			} as unknown as WebContents;
			return {
				sender,
				ee,
				events,
				destroy: () => {
					destroyed = true;
				},
			};
		};

		try {
			const s1 = makeSender(101);
			const s2 = makeSender(202);

			// Open 2 sockets for s1 (hits maxSocketsPerSender = 2); 3rd is refused with close 1006.
			bridge.open("s1-a", wsUrl, s1.sender);
			bridge.open("s1-b", wsUrl, s1.sender);
			await waitUntil(() => s1.events.filter((e) => e.kind === "open").length === 2);
			expect(bridge.socketCountForSender(101)).toBe(2);

			bridge.open("s1-overflow", wsUrl, s1.sender);
			expect(s1.events.some((e) => e.id === "s1-overflow" && e.kind === "close" && e.code === 1006)).toBe(true);
			expect(bridge.socketCountForSender(101)).toBe(2);

			// Open 1 socket for s2 to verify sender isolation.
			bridge.open("s2-a", wsUrl, s2.sender);
			await waitUntil(() => s2.events.some((e) => e.id === "s2-a" && e.kind === "open"));

			// Same-document SPA navigation and sub-frame navigation MUST NOT terminate sockets.
			s1.ee.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true, url: "app://pika/settings" });
			s1.ee.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false, url: "app://pika/iframe" });
			expect(bridge.socketCountForSender(101)).toBe(2);

			// Real main-frame document navigation terminates only s1's sockets, leaving s2 intact.
			s1.ee.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false, url: "app://pika/" });
			expect(bridge.socketCountForSender(101)).toBe(0);
			expect(bridge.socketCountForSender(202)).toBe(1);

			// render-process-gone terminates s2.
			s2.ee.emit("render-process-gone");
			expect(bridge.socketCountForSender(202)).toBe(0);

			// destroyed event terminates sockets.
			bridge.open("s1-c", wsUrl, s1.sender);
			await waitUntil(() => s1.events.some((e) => e.id === "s1-c" && e.kind === "open"));
			s1.ee.emit("destroyed");
			expect(bridge.size).toBe(0);

			// emitEvent sees sender.isDestroyed() -> immediately terminates & removes socket.
			const s3 = makeSender(303);
			bridge.open("s3-a", wsUrl, s3.sender);
			await waitUntil(() => s3.events.some((e) => e.id === "s3-a" && e.kind === "open"));
			s3.destroy();
			for (const srvWs of serverSockets) srvWs.send("trigger-emit");
			await waitUntil(() => bridge.size === 0);
			expect(bridge.size).toBe(0);
			await waitUntil(() => serverCloseCount >= 5);
		} finally {
			bridge.closeAll(1000, "cleanup");
			await new Promise<void>((r) => wss.close(() => r()));
		}
	});

	it("enforces maxPayload, MessageChannelMain single-hop delivery, inbound pause/resume backpressure, and outbound bufferedAmount cap", async () => {
		const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		const serverClients: import("ws").WebSocket[] = [];
		wss.on("connection", (ws) => {
			serverClients.push(ws);
		});
		await new Promise<void>((r) => wss.once("listening", r));
		const port = (wss.address() as AddressInfo).port;
		const wsUrl = `ws://127.0.0.1:${port}/u/alice/api/v1/node/connect`;

		const store = new TokenStore(makeTempDir("pika-ws-bp-"), BASIC_TEXT_STORAGE, {
			initialServerUrl: `http://127.0.0.1:${port}/u/alice`,
		});
		store.load();

		const makeMockChannelPair = () => {
			const ee1 = new EventEmitter();
			const ee2 = new EventEmitter();
			const port1 = {
				on: ee1.on.bind(ee1),
				start: vi.fn(),
				close: vi.fn(() => ee1.emit("close")),
				postMessage: (data: unknown) => ee2.emit("message", { data }),
			} as unknown as MessagePortMain;
			const port2 = {
				on: ee2.on.bind(ee2),
				start: vi.fn(),
				close: vi.fn(() => ee2.emit("close")),
				postMessage: (data: unknown) => ee1.emit("message", { data }),
			} as unknown as MessagePortMain;
			return { port1, port2, ee2 };
		};

		let attachedPort2: MessagePortMain | null = null;
		let port2Events: WsBridgeEvent[] = [];
		const bridge = new WebSocketBridge(store, vi.fn(), {
			maxPayloadBytes: 256,
			inboundHighWaterBytes: 100,
			inboundLowWaterBytes: 40,
			maxOutboundBufferedBytes: 64,
			createMessageChannel: () => {
				const pair = makeMockChannelPair();
				pair.ee2.on("message", (ev: { data: WsBridgeEvent }) => port2Events.push(ev.data));
				return { port1: pair.port1, port2: pair.port2 } as unknown as MessageChannelMain;
			},
		});

		const senderEe = new EventEmitter();
		const sender = {
			id: 77,
			isDestroyed: () => false,
			on: senderEe.on.bind(senderEe),
			once: senderEe.once.bind(senderEe),
			send: vi.fn(),
			postMessage: (_ch: string, _msg: unknown, transfer?: MessagePortMain[]) => {
				attachedPort2 = transfer?.[0] ?? null;
			},
		} as unknown as WebContents;

		try {
			expect(bridge.attachPort(sender)).toBe(true);
			expect(attachedPort2).not.toBeNull();

			// Open over MessageChannelMain port -> zero sender.send fallback traffic.
			attachedPort2!.postMessage({ type: "wsOpen", id: "mc-1", url: wsUrl });
			await waitUntil(() => port2Events.some((e) => e.id === "mc-1" && e.kind === "open"));
			expect((sender.send as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();

			// Spy on underlying socket pause/resume for inbound backpressure.
			const internalEntry = (bridge as unknown as { sockets: Map<string, { ws: { _socket?: { pause: () => void; resume: () => void } } }> }).sockets.get("mc-1");
			const pauseSpy = vi.spyOn(internalEntry!.ws._socket!, "pause");
			const resumeSpy = vi.spyOn(internalEntry!.ws._socket!, "resume");

			// Server sends 120 bytes (> 100 byte high-water mark) -> triggers _socket.pause().
			serverClients[0]!.send("a".repeat(120));
			await waitUntil(() => port2Events.some((e) => e.id === "mc-1" && e.kind === "message"));
			expect(pauseSpy).toHaveBeenCalledTimes(1);
			const msgEv = port2Events.find((e) => e.id === "mc-1" && e.kind === "message") as Extract<WsBridgeEvent, { kind: "message" }>;
			expect(msgEv.bytes).toBe(120);

			// Renderer sends wsAck over port -> inflight drops to 0 (<= 40 byte low-water) -> _socket.resume().
			attachedPort2!.postMessage({ type: "wsAck", id: "mc-1", bytes: 120 });
			expect(resumeSpy).toHaveBeenCalledTimes(1);

			// Server sends payload exceeding maxPayload (256 bytes) -> ws emits max-payload error and closes.
			serverClients[0]!.send("z".repeat(400));
			await waitUntil(() => port2Events.some((e) => e.id === "mc-1" && e.kind === "close"));
			expect(
				port2Events.some((e) => e.id === "mc-1" && e.kind === "error" && e.message?.includes("Max payload size exceeded")),
			).toBe(true);
			const closeEv = port2Events.find((e) => e.id === "mc-1" && e.kind === "close") as Extract<WsBridgeEvent, { kind: "close" }>;
			expect([1006, 1009]).toContain(closeEv.code);

			// Outbound bufferedAmount cap terminates socket when exceeded.
			port2Events = [];
			attachedPort2!.postMessage({ type: "wsOpen", id: "mc-2", url: wsUrl });
			await waitUntil(() => port2Events.some((e) => e.id === "mc-2" && e.kind === "open"));
			attachedPort2!.postMessage({ type: "wsSend", id: "mc-2", data: "b".repeat(128) });
			await waitUntil(() => port2Events.some((e) => e.id === "mc-2" && e.kind === "close"));
			expect(port2Events.some((e) => e.id === "mc-2" && e.kind === "error")).toBe(true);
		} finally {
			bridge.closeAll(1000, "cleanup");
			await new Promise<void>((r) => wss.close(() => r()));
		}
	});

	it("runs main-process RFC-006 keepalive pings and terminates dead half-open sockets on powerMonitor resume within deadline", async () => {
		let answerPing = true;
		let pingCount = 0;
		const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		wss.on("connection", (ws) => {
			ws.on("message", (raw) => {
				if (raw.toString("utf8") === '{"type":"ping"}') {
					pingCount++;
					if (answerPing) ws.send('{"type":"pong"}');
				}
			});
		});
		await new Promise<void>((r) => wss.once("listening", r));
		const port = (wss.address() as AddressInfo).port;
		const wsUrl = `ws://127.0.0.1:${port}/u/alice/api/v1/node/connect?v=2`;

		const store = new TokenStore(makeTempDir("pika-ws-keepalive-"), BASIC_TEXT_STORAGE, {
			initialServerUrl: `http://127.0.0.1:${port}/u/alice`,
		});
		store.load();
		const bridge = new WebSocketBridge(store, vi.fn(), {
			heartbeatMs: 80,
			deadAfterMs: 400,
			resumeProbeTimeoutMs: 120,
		});
		const events: WsBridgeEvent[] = [];
		const sender = {
			id: 909,
			isDestroyed: () => false,
			send: (ch: string, ev: WsBridgeEvent) => ch === IPC_CHANNELS.wsEvent && events.push(ev),
		} as unknown as WebContents;

		try {
			bridge.open("ka-1", wsUrl, sender);
			await waitUntil(() => events.some((e) => e.id === "ka-1" && e.kind === "open"));

			// Main-process keepalive sends RFC-006 `{"type":"ping"}` automatically even without renderer pings.
			await waitUntil(() => pingCount >= 1 && events.some((e) => e.id === "ka-1" && e.kind === "message" && e.data === '{"type":"pong"}'));
			expect(pingCount).toBeGreaterThanOrEqual(1);
			expect(bridge.size).toBe(1);

			// Suspend + resume with responsive server -> stays alive.
			const pingsBeforeResume = pingCount;
			bridge.handleSystemSuspend();
			bridge.handleSystemResume();
			await waitUntil(() => pingCount > pingsBeforeResume);
			await new Promise((r) => setTimeout(r, 160));
			expect(bridge.size).toBe(1);

			// Suspend + resume with blackholed/half-open server -> terminated within resumeProbeTimeoutMs (120ms).
			answerPing = false;
			bridge.handleSystemSuspend();
			bridge.handleSystemResume();
			await waitUntil(() => events.some((e) => e.id === "ka-1" && e.kind === "close"));
			expect(bridge.size).toBe(0);
		} finally {
			bridge.closeAll(1000, "cleanup");
			await new Promise<void>((r) => wss.close(() => r()));
		}
	});
});

describe("Startup first-paint unblock", () => {
	it("loads local auth synchronously without network I/O and pushes configChanged + auto-starts local node in background startup", async () => {
		const srv = await startMeServer("none", 40);
		const sentConfigs: unknown[] = [];
		const fakeWindow = {
			isDestroyed: () => false,
			webContents: {
				send: (ch: string, payload: unknown) => {
					if (ch === IPC_CHANNELS.configChanged) sentConfigs.push(payload);
				},
			},
		} as unknown as BrowserWindow;
		const ensureRunning = vi.fn(async () => ({ ok: true }));
		const fakeLocalNode = { ensureRunning } as unknown as LocalNodeController;

		const h = createDesktopHarness({
			userDataDir: makeTempDir("pika-startup-unblock-"),
			initialServerUrl: srv.url,
			mainWindow: fakeWindow,
			localNode: fakeLocalNode,
			controllerOptions: { autoStartLocalNode: true },
		});
		try {
			// Synchronous local load exposes server origin immediately without waiting for network.
			h.stateCtrl.loadLocalAuthState();
			expect(h.stateCtrl.getConfig()).toMatchObject({ origin: srv.url, paired: false });
			expect(sentConfigs).toEqual([]);

			// Background startup probes authMode=none, emits live configChanged, and starts local node.
			await h.stateCtrl.startBackgroundStartup();
			expect(h.stateCtrl.getConfig()).toMatchObject({ origin: srv.url, paired: true });
			expect(sentConfigs).toHaveLength(1);
			expect(sentConfigs[0]).toMatchObject({ origin: srv.url, paired: true });
			expect(ensureRunning).toHaveBeenCalledTimes(1);
		} finally {
			h.cleanup();
			await srv.close();
		}
	});
});

describe("Desktop notifications and Dock badge", () => {
	const payload = { id: "n1", title: "Review requested", body: "Check the plan", target: "/workspace?attention=review%3A1" };
	const agentTarget = "/workspace/My%20Mac/agent:run%2F1?alert=1";
	const { createdNotifications, ipcOn, setBadgeCount } = electronMocks;

	function makeWindow() {
		return {
			isDestroyed: vi.fn(() => false),
			isFocused: vi.fn(() => false),
			isMinimized: vi.fn(() => false),
			restore: vi.fn(),
			show: vi.fn(),
			focus: vi.fn(),
			webContents: { mainFrame: { url: "app://pika/workspace" }, send: vi.fn() },
		};
	}

	beforeEach(() => {
		createdNotifications.length = 0;
		ipcOn.mockClear();
		setBadgeCount.mockClear();
	});

	it("only shows supported notifications for a live, unfocused window", () => {
		const win = makeWindow();
		const macos = new MacOsIntegration(() => win as unknown as BrowserWindow);
		new MacOsIntegration(() => null).notify(payload);
		win.isDestroyed.mockReturnValueOnce(true);
		macos.notify(payload);
		win.isFocused.mockReturnValueOnce(true);
		macos.notify(payload);
		electronMocks.MockNotification.isSupported.mockReturnValueOnce(false);
		macos.notify(payload);
		expect(createdNotifications).toHaveLength(0);
		macos.notify(payload);
		expect(createdNotifications).toHaveLength(1);
		expect(createdNotifications[0]).toMatchObject({ title: payload.title, body: payload.body, shown: true });
	});

	it.each([payload.target, agentTarget])("restores, focuses and navigates once to %s", (target) => {
		const win = makeWindow();
		win.isMinimized.mockReturnValue(true);
		const macos = new MacOsIntegration(() => win as unknown as BrowserWindow);
		macos.notify({ ...payload, target });
		const notification = createdNotifications[0]!;
		notification.emit("click");
		notification.emit("click");
		expect(win.restore).toHaveBeenCalledTimes(1);
		expect(win.show).toHaveBeenCalledTimes(1);
		expect(win.focus).toHaveBeenCalledTimes(1);
		expect(win.webContents.send.mock.calls).toEqual([[IPC_CHANNELS.navigate, target]]);
		expect(notification.listeners.size).toBe(0);
		expect(macos.notificationCount).toBe(0);
	});

	it("drops clicks from dismissed notifications and a previous window", () => {
		let win = makeWindow();
		const macos = new MacOsIntegration(() => win as unknown as BrowserWindow);
		macos.notify(payload);
		createdNotifications[0]!.emit("close");
		expect(macos.notificationCount).toBe(0);
		macos.notify(payload);
		createdNotifications[0]!.emit("click");
		expect(win.focus).not.toHaveBeenCalled();
		expect(macos.notificationCount).toBe(1);
		win = makeWindow();
		createdNotifications[1]!.emit("click");
		expect(win.focus).not.toHaveBeenCalled();
		expect(win.webContents.send).not.toHaveBeenCalled();
	});

	it("clamps each absolute badge count to a nonnegative native integer", () => {
		const macos = new MacOsIntegration(() => null);
		for (const count of [5, 2.9, -7, Number.MAX_SAFE_INTEGER, 0]) macos.setBadgeCount(count);
		expect(setBadgeCount.mock.calls).toEqual([[5], [2], [0], [0x7fffffff], [0]]);
	});

	it("cleans up failures, evicts the oldest at capacity and clears all notifications and the badge on reset", () => {
		const win = makeWindow();
		const macos = new MacOsIntegration(() => win as unknown as BrowserWindow, { maxNotifications: 3 });
		expect(MAX_TRACKED_NOTIFICATIONS).toBe(50);

		macos.notify(payload);
		macos.notify({ ...payload, id: "n2" });
		macos.notify({ ...payload, id: "n3" });
		expect(macos.notificationCount).toBe(3);

		// Failed notification removes itself from tracked map.
		createdNotifications[1]!.emit("failed");
		expect(createdNotifications[1]!.listeners.size).toBe(0);
		expect(macos.notificationCount).toBe(2);

		// Inserting beyond FIFO cap evicts and closes the oldest tracked notification (n1).
		macos.notify({ ...payload, id: "n4" });
		macos.notify({ ...payload, id: "n5" });
		expect(macos.notificationCount).toBe(3);
		expect(createdNotifications).toHaveLength(5);
		expect(createdNotifications[0]!.closed).toBe(true);

		macos.resetNotifications();
		expect(macos.notificationCount).toBe(0);
		expect(setBadgeCount).toHaveBeenCalledWith(0);
		for (const notification of createdNotifications.slice(2)) {
			expect(notification.closed).toBe(true);
			expect(notification.listeners.size).toBe(0);
			notification.emit("click");
		}
		expect(win.focus).not.toHaveBeenCalled();
	});

	function notificationIpc() {
		const win = makeWindow();
		const h = createDesktopHarness({ userDataDir: makeTempDir("pika-notifications-"), mainWindow: win as unknown as BrowserWindow });
		h.stateCtrl.registerIpcHandlers();
		const handlers = new Map(ipcOn.mock.calls);
		return {
			h,
			win,
			event: { sender: win.webContents, senderFrame: win.webContents.mainFrame },
			badge: handlers.get(IPC_CHANNELS.setBadgeCount)!,
			notify: handlers.get(IPC_CHANNELS.notify)!,
			close: handlers.get(IPC_CHANNELS.closeNotification)!,
		};
	}

	it("accepts only the paired main renderer and resets on sign-out before ignoring late IPC", async () => {
		const { h, win, event, badge, notify, close } = notificationIpc();
		const send = (source: unknown) => {
			badge(source, 4);
			notify(source, payload);
			close(source, payload.id);
		};
		try {
			send(event);
			h.store.setToken("pko_test");
			send({ ...event, sender: { ...win.webContents } });
			send({ ...event, senderFrame: { ...event.senderFrame } });
			send({ ...event, senderFrame: null });
			event.senderFrame.url = "https://example.com/";
			send(event);
			event.senderFrame.url = "app://pika/";
			win.isDestroyed.mockReturnValue(true);
			send(event);
			win.isDestroyed.mockReturnValue(false);
			expect(h.macos.setBadgeCount).not.toHaveBeenCalled();
			expect(h.macos.notify).not.toHaveBeenCalled();
			expect(h.macos.closeNotification).not.toHaveBeenCalled();

			send(event);
			await h.stateCtrl.signOut();
			expect(h.macos.resetNotifications).toHaveBeenCalledTimes(1);
			send(event);
			expect(h.macos.setBadgeCount).toHaveBeenCalledExactlyOnceWith(4);
			expect(h.macos.notify).toHaveBeenCalledExactlyOnceWith(payload);
			expect(h.macos.closeNotification).toHaveBeenCalledExactlyOnceWith(payload.id);
		} finally {
			h.cleanup();
		}
	});

	it("rejects malformed IPC instead of coercing fields or navigating outside the two workspace routes", () => {
		const { h, event, badge, notify, close } = notificationIpc();
		try {
			h.store.setToken("pko_test");
			for (const count of ["3", null, false, Number.NaN, Infinity, -Infinity]) badge(event, count);
			for (const id of [123, " ", "a".repeat(513), "bad\nkey"]) {
				notify(event, { ...payload, id });
				close(event, id);
			}
			for (const fields of [{ title: " " }, { title: 2 }, { title: "a".repeat(257) }, { body: null }, { body: "a".repeat(1025) }]) {
				notify(event, { ...payload, ...fields });
			}
			for (const target of [
				undefined, "https://example.com/", "//example.com/", "/settings", "/workspace?attention=", "/workspace?attention=%FF",
				"/workspace?attention=one&other=2", "/workspace?attention=bad%00id", `/workspace?attention=${"a".repeat(4096)}`,
				"/workspace/../agent:run?alert=1", "/workspace/node/agent:run", "/workspace/node/agent:run?alert=1#extra",
			]) notify(event, { ...payload, target });
			expect(h.macos.setBadgeCount).not.toHaveBeenCalled();
			expect(h.macos.closeNotification).not.toHaveBeenCalled();
			expect(h.macos.notify).not.toHaveBeenCalled();
			notify(event, { ...payload, target: agentTarget });
			expect(h.macos.notify).toHaveBeenCalledExactlyOnceWith({ ...payload, target: agentTarget });
		} finally {
			h.cleanup();
		}
	});
});

describe("DesktopStateController setServerUrl + concurrent startPairing race", () => {
	it.each([
		["awaits in-flight authMode=none probe and skips PKCE", false, { ok: true, config: { paired: true } }],
		["aborts startPairing(undefined) when cancelPairing() fires mid-probe on authMode=none", true, { ok: false, error: "Pairing cancelled." }],
	])("%s", async (_label, shouldCancel, expectedPairRes) => {
		const srv = await startMeServer("none", 190);
		const h = createDesktopHarness({ userDataDir: makeTempDir("pika-race-none-") });
		openExternalMock.mockClear();
		g.__pikaLoopbackPort = 0;
		try {
			const setPromise = h.stateCtrl.setServerUrl(srv.url);
			await new Promise((r) => setTimeout(r, 25));
			const pairPromise = h.stateCtrl.startPairing(undefined);
			if (shouldCancel) {
				await new Promise((r) => setTimeout(r, 25));
				h.stateCtrl.cancelPairing();
			}
			const [setRes, pairRes] = await Promise.all([setPromise, pairPromise]);
			expect(setRes.ok).toBe(true);
			if (!shouldCancel) expect(setRes.config?.paired).toBe(true);
			expect(pairRes).toMatchObject(expectedPairRes);
			expect(g.__pikaLoopbackPort).toBe(0);
			expect(openExternalMock).not.toHaveBeenCalled();
		} finally {
			h.cleanup();
			await srv.close();
		}
	});

	it("aborts startPairing(slowPasswordUrl) when cancelPairing() or concurrent setServerUrl fires mid-probe", async () => {
		const [slowPw, fastPw] = await Promise.all([startMeServer("password", 200), startMeServer("password", 0)]);
		const h = createDesktopHarness({ userDataDir: makeTempDir("pika-race-cancel-pw-") });
		openExternalMock.mockClear();
		g.__pikaLoopbackPort = 0;
		try {
			const pairPromise = h.stateCtrl.startPairing(slowPw.url);
			await new Promise((r) => setTimeout(r, 30));
			h.stateCtrl.cancelPairing();
			expect(await pairPromise).toMatchObject({ ok: false, error: "Pairing cancelled." });
			expect(g.__pikaLoopbackPort).toBe(0);
			expect(openExternalMock).not.toHaveBeenCalled();

			const overtakenPairPromise = h.stateCtrl.startPairing(slowPw.url);
			await new Promise((r) => setTimeout(r, 30));
			const switchRes = await h.stateCtrl.setServerUrl(fastPw.url);
			expect(switchRes.ok).toBe(true);
			expect((await overtakenPairPromise).ok).toBe(false);
			expect(h.stateCtrl.getConfig().origin).toBe(fastPw.url);
			expect(g.__pikaLoopbackPort).toBe(0);
			expect(openExternalMock).not.toHaveBeenCalled();
		} finally {
			h.cleanup();
			await Promise.all([slowPw.close(), fastPw.close()]);
		}
	});

	it("does not disturb active pairing when startPairing(invalidUrl) is called concurrently (G4.1)", async () => {
		const mintedToken = `pko_${"v".repeat(43)}`;
		let revokedAuth: string | undefined;
		const srv = await startTestHttpServer((req, res) => {
			if (req.url === "/api/v1/me") {
				res.writeHead(200, { "content-type": "application/json" });
				return void res.end(JSON.stringify({ authenticated: false, passwordRequired: true, authMode: "password" }));
			}
			if (req.url === "/auth/clients/token" && req.method === "POST") {
				res.writeHead(200, { "content-type": "application/json" });
				return void res.end(JSON.stringify({ id: "c-valid", name: "pika Desktop", token: mintedToken }));
			}
			if (req.url === "/api/v1/auth/clients/self" && req.method === "DELETE") {
				revokedAuth = req.headers.authorization;
				return void res.writeHead(204).end();
			}
			res.writeHead(404).end();
		});
		const h = createDesktopHarness({ userDataDir: makeTempDir("pika-invalid-url-race-") });
		openExternalMock.mockClear();
		g.__lastExternalUrl = null;
		try {
			const validPromise = h.stateCtrl.startPairing(srv.url);
			await waitUntil(() => Boolean(g.__lastExternalUrl));
			const authUrl = g.__lastExternalUrl as string;
			expect(authUrl).toBeTruthy();

			const invalidRes = await h.stateCtrl.startPairing("not-a-valid-url");
			expect(invalidRes.ok).toBe(false);
			expect(invalidRes.error).toBeTruthy();

			expect((await completeCallback(authUrl, "ok-code")).status).toBe(200);
			expect(await validPromise).toMatchObject({ ok: true, config: { paired: true, origin: srv.url } });
			expect(revokedAuth).toBeUndefined();
		} finally {
			h.cleanup();
			await srv.close();
		}
	});

	it("settles startPairing cleanly without unhandledRejection when openExternal rejects (G4.2)", async () => {
		const ctrl = new PkcePairingController();
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const outcome = await ctrl.startPairing({
				origin: "http://127.0.0.1:41234",
				basePath: "/",
				clientName: "pika Desktop",
				openExternal: async () => {
					throw new Error("xdg-open failed");
				},
			});
			await new Promise((r) => setTimeout(r, 30));
			expect(outcome).toEqual({ ok: false, error: "xdg-open failed" });
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			ctrl.cancel();
		}
	});
});

describe("DesktopStateController isAuthModeNone", () => {
	it("is true only after the current server answers `none`, and false after a reset or any other answer", async () => {
		let answer: { status: number; body: string } | "drop" = { status: 200, body: "" };
		const say = (authMode: string, authenticated = true) => {
			answer = { status: 200, body: JSON.stringify({ authenticated, authMode }) };
		};
		const srv = await startTestHttpServer((req, res) => {
			if (answer === "drop") return void req.socket.destroy();
			res.writeHead(answer.status, { "content-type": "application/json" }).end(answer.body);
		});
		const h = createDesktopHarness({ userDataDir: makeTempDir("pika-auth-none-"), initialServerUrl: srv.url });
		const confirm = async () => {
			say("none");
			await h.stateCtrl.setServerUrl(srv.url);
			expect(h.stateCtrl.isAuthModeNone()).toBe(true);
		};
		try {
			expect(h.stateCtrl.isAuthModeNone()).toBe(false);
			say("none");
			await h.stateCtrl.initializeAuthState();
			expect(h.stateCtrl.isAuthModeNone()).toBe(true);

			h.stateCtrl.loadLocalAuthState();
			expect(h.stateCtrl.isAuthModeNone()).toBe(false);

			await confirm();
			await h.stateCtrl.signOut();
			expect(h.stateCtrl.isAuthModeNone()).toBe(false);

			await confirm();
			h.stateCtrl.handleAuthRevoked();
			expect(h.stateCtrl.isAuthModeNone()).toBe(false);

			const others: Array<[string, () => void]> = [
				["password", () => say("password", false)],
				["proxy", () => say("proxy")],
				["an unknown mode", () => say("something-new")],
				["an error", () => (answer = { status: 500, body: JSON.stringify({ authMode: "none" }) })],
				["no JSON", () => (answer = { status: 200, body: "<html>" })],
				["a dropped connection", () => (answer = "drop")],
			];
			for (const [label, set] of others) {
				await confirm();
				set();
				await h.stateCtrl.setServerUrl(srv.url);
				expect(h.stateCtrl.isAuthModeNone(), label).toBe(false);
			}
		} finally {
			h.cleanup();
			await srv.close();
		}
	});

	it("is false as soon as the server changes, and a late answer of an earlier server does not set it", async () => {
		const [none, slowNone, password] = await Promise.all([startMeServer("none"), startMeServer("none", 150), startMeServer("password")]);
		const h = createDesktopHarness({ userDataDir: makeTempDir("pika-auth-none-stale-") });
		try {
			await h.stateCtrl.setServerUrl(none.url);
			expect(h.stateCtrl.isAuthModeNone()).toBe(true);

			const late = h.stateCtrl.setServerUrl(slowNone.url);
			expect(h.stateCtrl.getConfig().origin).toBe(slowNone.url);
			expect(h.stateCtrl.isAuthModeNone()).toBe(false);
			await h.stateCtrl.setServerUrl(password.url);
			expect(h.stateCtrl.isAuthModeNone()).toBe(false);
			await late;
			expect(h.stateCtrl.getConfig().origin).toBe(password.url);
			expect(h.stateCtrl.isAuthModeNone()).toBe(false);

			const lateAfterSignOut = h.stateCtrl.setServerUrl(slowNone.url);
			await h.stateCtrl.signOut();
			await lateAfterSignOut;
			expect(h.stateCtrl.isAuthModeNone()).toBe(false);
		} finally {
			h.cleanup();
			await Promise.all([none.close(), slowNone.close(), password.close()]);
		}
	});
});

describe("setupNetworkAuth CORS & bearer injection for packaged app://pika and unpackaged dev:hmr", () => {
	function createFakeSession() {
		let beforeSend: ((d: { url: string; requestHeaders: Record<string, string> }, cb: (r: { requestHeaders: Record<string, string> }) => void) => void) | null = null;
		let headersReceived: ((d: { url: string; method: string; responseHeaders?: Record<string, string[]> }, cb: (r: { statusLine?: string; responseHeaders?: Record<string, string[]> }) => void) => void) | null = null;
		const session = {
			webRequest: {
				onBeforeSendHeaders(fn: NonNullable<typeof beforeSend>) {
					beforeSend = fn;
				},
				onHeadersReceived(fn: NonNullable<typeof headersReceived>) {
					headersReceived = fn;
				},
			},
		} as unknown as Session;
		return {
			session,
			runBeforeSend(url: string, requestHeaders: Record<string, string> = {}) {
				let out = { requestHeaders };
				beforeSend?.({ url, requestHeaders }, (res) => (out = res));
				return out;
			},
			runHeadersReceived(url: string, method = "GET", responseHeaders: Record<string, string[]> = {}) {
				let out: { statusLine?: string; responseHeaders?: Record<string, string[]> } = { responseHeaders };
				headersReceived?.({ url, method, responseHeaders }, (res) => (out = res));
				return out;
			},
		};
	}

	it("allows app://pika by default and allows explicit loopback devOrigin in unpackaged dev:hmr without leaking to third-party origins", () => {
		const fakeTokenStore = {
			getToken: () => "pko_secret_token",
			getServerConfig: () => ({ origin: "https://pika-dev.minhuw.dev", basePath: "/" }),
		} as unknown as TokenStore;

		const packaged = createFakeSession();
		setupNetworkAuth(packaged.session, fakeTokenStore, () => false);
		expect(packaged.runHeadersReceived("https://pika-dev.minhuw.dev/api/v1/me", "GET").responseHeaders?.["Access-Control-Allow-Origin"]).toEqual(["app://pika"]);

		const devHmr = createFakeSession();
		setupNetworkAuth(devHmr.session, fakeTokenStore, () => false, "http://127.0.0.1:5173");
		expect(devHmr.runBeforeSend("https://pika-dev.minhuw.dev/api/v1/me").requestHeaders.Authorization).toBe("Bearer pko_secret_token");
		expect(devHmr.runHeadersReceived("https://pika-dev.minhuw.dev/api/v1/me", "GET").responseHeaders?.["Access-Control-Allow-Origin"]).toEqual(["http://127.0.0.1:5173"]);
		const hmrOpt = devHmr.runHeadersReceived("https://pika-dev.minhuw.dev/api/v1/sessions", "OPTIONS");
		expect(hmrOpt.statusLine).toBe("HTTP/1.1 204 No Content");
		expect(hmrOpt.responseHeaders?.["Access-Control-Allow-Origin"]).toEqual(["http://127.0.0.1:5173"]);

		expect(devHmr.runBeforeSend("https://evil.example/api/v1/me").requestHeaders.Authorization).toBeUndefined();
		expect(devHmr.runHeadersReceived("https://evil.example/api/v1/me", "GET").responseHeaders?.["Access-Control-Allow-Origin"]).toBeUndefined();
	});

	it("speaks for the app's own page to a server without sign-in, and for no other page or server", () => {
		const SERVER = "http://127.0.0.1:7171";
		const at = (token: string | null, devOrigin?: string) => {
			const fake = createFakeSession();
			setupNetworkAuth(fake.session, { getToken: () => token, getServerConfig: () => ({ origin: SERVER, basePath: "/u/alice" }) } as unknown as TokenStore, () => true, devOrigin);
			return (url: string, headers: Record<string, string>) => fake.runBeforeSend(url, headers).requestHeaders;
		};
		const reads = `${SERVER}/u/alice/api/v1/agent-reads`;
		const fromApp = { Origin: "app://pika", "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" };
		const noAuth = at(null);
		expect(noAuth(reads, fromApp)).toEqual({ Origin: SERVER, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" });
		expect(noAuth(reads, { origin: "app://pika", "sec-fetch-site": "cross-site" })).toEqual({ Origin: SERVER, "Sec-Fetch-Site": "same-origin" });

		// Another page, a sandboxed frame, and a request without an origin keep what the browser said about them.
		for (const origin of ["https://evil.example", "null", "app://pika.evil", "http://127.0.0.1:5173"]) {
			const headers = { Origin: origin, "Sec-Fetch-Site": "cross-site" };
			expect(noAuth(reads, headers)).toEqual(headers);
		}
		expect(noAuth(reads, { "Sec-Fetch-Site": "cross-site" })).toEqual({ "Sec-Fetch-Site": "cross-site" });
		// Another server, another user of this one, and paths the app has no business with.
		for (const url of ["http://127.0.0.1:9999/u/alice/api/v1/agent-reads", `${SERVER}/u/bob/api/v1/agent-reads`, `${SERVER}/u/alice/api/node/ws`])
			expect(noAuth(url, fromApp)).toEqual(fromApp);

		// The development page counts only where the app was started with it; a bearer needs no origin.
		const dev = { Origin: "http://127.0.0.1:5173", "Sec-Fetch-Site": "same-site" };
		expect(at(null, "http://127.0.0.1:5173")(reads, dev)).toEqual({ Origin: SERVER, "Sec-Fetch-Site": "same-origin" });
		expect(at("pko_secret_token")(reads, fromApp)).toEqual({ ...fromApp, Authorization: "Bearer pko_secret_token" });
	});

	it("asks for each request whether the server is confirmed to have no sign-in, and otherwise leaves the origin alone", () => {
		const SERVER = "http://127.0.0.1:7171";
		const reads = `${SERVER}/api/v1/agent-reads`;
		const fromApp = { Origin: "app://pika", "Sec-Fetch-Site": "cross-site" };
		const vouched = { Origin: SERVER, "Sec-Fetch-Site": "same-origin" };
		let confirmedNone = false;
		const fake = createFakeSession();
		setupNetworkAuth(
			fake.session,
			{ getToken: () => null, getServerConfig: () => ({ origin: SERVER, basePath: "/" }) } as unknown as TokenStore,
			() => confirmedNone,
		);
		const send = () => fake.runBeforeSend(reads, fromApp).requestHeaders;
		expect(send()).toEqual(fromApp);
		confirmedNone = true;
		expect(send()).toEqual(vouched);
		confirmedNone = false;
		expect(send()).toEqual(fromApp);
	});

	it("passes tokenless requests through to an unconfirmed server, a password server, and a server after sign-out", async () => {
		const [none, password] = await Promise.all([startMeServer("none"), startMeServer("password")]);
		const h = createDesktopHarness({ userDataDir: makeTempDir("pika-origin-gate-"), initialServerUrl: none.url });
		const fake = createFakeSession();
		setupNetworkAuth(fake.session, h.store, () => h.stateCtrl.isAuthModeNone());
		const originAt = (server: string) =>
			fake.runBeforeSend(`${server}/api/v1/agent-reads`, { Origin: "app://pika", "Sec-Fetch-Site": "cross-site" }).requestHeaders;
		const unchanged = { Origin: "app://pika", "Sec-Fetch-Site": "cross-site" };
		try {
			h.stateCtrl.loadLocalAuthState();
			expect(originAt(none.url)).toEqual(unchanged);
			await h.stateCtrl.startBackgroundStartup();
			expect(originAt(none.url)).toEqual({ Origin: none.url, "Sec-Fetch-Site": "same-origin" });

			await h.stateCtrl.setServerUrl(password.url);
			expect(originAt(password.url)).toEqual(unchanged);
			h.store.setToken("pko_secret_token");
			expect(originAt(password.url)).toEqual({ ...unchanged, Authorization: "Bearer pko_secret_token" });
			h.stateCtrl.handleAuthRevoked();
			expect(originAt(password.url)).toEqual(unchanged);

			await h.stateCtrl.setServerUrl(none.url);
			expect(originAt(none.url).Origin).toBe(none.url);
			await h.stateCtrl.signOut();
			expect(originAt(none.url)).toEqual(unchanged);
		} finally {
			h.cleanup();
			await Promise.all([none.close(), password.close()]);
		}
	});

	it("includes Idempotency-Key allow header and X-Pika-Export-* expose headers strictly on authorized origins", () => {
		const fakeTokenStore = {
			getToken: () => "pko_secret_token",
			getServerConfig: () => ({ origin: "https://pika-dev.minhuw.dev", basePath: "/u/alice" }),
		} as unknown as TokenStore;

		const sess = createFakeSession();
		setupNetworkAuth(sess.session, fakeTokenStore, () => false);

		const exportResp = sess.runHeadersReceived("https://pika-dev.minhuw.dev/u/alice/api/v1/cloud/conversations/cc_1/export", "GET");
		expect(exportResp.responseHeaders?.["Access-Control-Allow-Origin"]).toEqual(["app://pika"]);
		expect(exportResp.responseHeaders?.["Access-Control-Allow-Headers"]).toEqual([
			"Authorization, Content-Type, Accept, X-Pika-Req-Id, Idempotency-Key",
		]);
		expect(exportResp.responseHeaders?.["Access-Control-Expose-Headers"]).toEqual([
			"X-Pika-Export-Sealed-Entry-Id, X-Pika-Export-Count, X-Pika-Export-Sha256, X-Pika-Export-Incomplete",
		]);

		const preflight = sess.runHeadersReceived("https://pika-dev.minhuw.dev/u/alice/api/v1/cloud/conversations", "OPTIONS");
		expect(preflight.statusLine).toBe("HTTP/1.1 204 No Content");
		expect(preflight.responseHeaders?.["Access-Control-Allow-Headers"]).toEqual([
			"Authorization, Content-Type, Accept, X-Pika-Req-Id, Idempotency-Key",
		]);
		expect(preflight.responseHeaders?.["Access-Control-Expose-Headers"]).toEqual([
			"X-Pika-Export-Sealed-Entry-Id, X-Pika-Export-Count, X-Pika-Export-Sha256, X-Pika-Export-Incomplete",
		]);

		// Must NOT inject CORS headers on unauthorized origins, mismatched schemes, or credentialed URLs.
		for (const unauthorizedUrl of [
			"https://evil.example/api/v1/cloud/conversations/cc_1/export",
			"http://pika-dev.minhuw.dev/u/alice/api/v1/cloud/conversations",
			"https://user:pass@pika-dev.minhuw.dev/u/alice/api/v1/cloud/conversations",
		]) {
			const res = sess.runHeadersReceived(unauthorizedUrl, "GET", { "X-Origin-Test": ["1"] });
			expect(res.responseHeaders?.["Access-Control-Allow-Origin"]).toBeUndefined();
			expect(res.responseHeaders?.["Access-Control-Allow-Headers"]).toBeUndefined();
			expect(res.responseHeaders?.["Access-Control-Expose-Headers"]).toBeUndefined();
		}

		// Must NOT inject CORS headers when server origin is unset.
		const unconfigured = createFakeSession();
		setupNetworkAuth(unconfigured.session, {
			getToken: () => null,
			getServerConfig: () => ({ origin: "", basePath: "/" }),
		} as unknown as TokenStore, () => false);
		const unsetRes = unconfigured.runHeadersReceived("https://pika-dev.minhuw.dev/api/v1/cloud/conversations", "GET");
		expect(unsetRes.responseHeaders?.["Access-Control-Allow-Headers"]).toBeUndefined();
		expect(unsetRes.responseHeaders?.["Access-Control-Expose-Headers"]).toBeUndefined();
	});

	it("skips duplicate localJoinTicket enrollment when local pika-node is already registered for the same server", async () => {
		const mintedToken = `pko_${"q".repeat(43)}`;
		let seenTokenBody = "";
		const srv = await startTestHttpServer((req, res) => {
			if (req.url === "/api/v1/me") return void res.writeHead(401).end();
			if (req.url === "/auth/clients/token" && req.method === "POST") {
				req.on("data", (chunk) => (seenTokenBody += String(chunk)));
				req.on("end", () => {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ id: "c-dup", name: "pika Desktop", token: mintedToken }));
				});
				return;
			}
			res.writeHead(404).end();
		});

		const dir = makeTempDir("pika-dedup-node-");
		const redeemLocalJoinTicket = vi.fn();
		const bootstrapLocalAdminKey = vi.fn(async () => ({
			ok: true,
			fingerprint: "fp-admin-1",
			publicKey: "spki-1",
			label: "pika Desktop",
			clientsPath: join(dir, "node.sqlite"),
		}));
		const ensureRunning = vi.fn(async () => ({ ok: true }));
		const fakeLocalNode = {
			isRegisteredForServer: vi.fn((url: string) => url === srv.url),
			redeemLocalJoinTicket,
			bootstrapLocalAdminKey,
			ensureRunning,
		} as unknown as LocalNodeController;

		const h = createDesktopHarness({ userDataDir: dir, localNode: fakeLocalNode, controllerOptions: { autoStartLocalNode: false } });
		g.__lastExternalUrl = null;
		try {
			const pairPromise = h.stateCtrl.startPairing(srv.url);
			await waitUntil(() => Boolean(g.__lastExternalUrl));
			expect((await completeCallback(g.__lastExternalUrl as string, "ok-code")).status).toBe(200);
			const res = await pairPromise;
			expect(res.ok).toBe(true);
			expect(res.localNodeBootstrap).toMatchObject({ ok: true, adminKeyFingerprint: "fp-admin-1" });
			expect(seenTokenBody).not.toContain('"requestLocalJoinTicket":true');
			expect(redeemLocalJoinTicket).not.toHaveBeenCalled();
			expect(bootstrapLocalAdminKey).toHaveBeenCalledTimes(1);
			expect(ensureRunning).not.toHaveBeenCalled();
		} finally {
			h.cleanup();
			await srv.close();
		}
	});

	it("skips localJoinTicket enrollment when autoEnrollLocalNode is false or another local node home is already registered for the server", async () => {
		const mintedToken = `pko_${"r".repeat(43)}`;
		const strayTicket = `pkt_${"s".repeat(43)}`;
		let seenTokenBodies: string[] = [];
		const srv = await startTestHttpServer((req, res) => {
			if (req.url === "/api/v1/me") return void res.writeHead(401).end();
			if (req.url === "/auth/clients/token" && req.method === "POST") {
				let body = "";
				req.on("data", (chunk) => (body += String(chunk)));
				req.on("end", () => {
					seenTokenBodies.push(body);
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ id: "c-no-enroll", name: "pika Desktop", token: mintedToken, localJoinTicket: strayTicket }));
				});
				return;
			}
			res.writeHead(404).end();
		});

		try {
			// Case 1: autoEnrollLocalNode: false (e.g. PIKA_DESKTOP_DISABLE_LOCAL_NODE_AUTOSTART=1)
			const dir1 = makeTempDir("pika-no-enroll-1-");
			const redeem1 = vi.fn();
			const fakeLocalNode1 = {
				isRegisteredForServer: vi.fn(async () => false),
				findConflictingRegisteredNodeHome: vi.fn(async () => undefined),
				redeemLocalJoinTicket: redeem1,
				bootstrapLocalAdminKey: vi.fn(),
				ensureRunning: vi.fn(),
			} as unknown as LocalNodeController;
			const h1 = createDesktopHarness({
				userDataDir: dir1,
				localNode: fakeLocalNode1,
				controllerOptions: { autoStartLocalNode: false, autoEnrollLocalNode: false },
			});
			g.__lastExternalUrl = null;
			try {
				const pairPromise = h1.stateCtrl.startPairing(srv.url);
				await waitUntil(() => Boolean(g.__lastExternalUrl));
				expect(new URL(g.__lastExternalUrl as string).searchParams.get("local_join_ticket")).toBeNull();
				expect((await completeCallback(g.__lastExternalUrl as string, "code-1")).status).toBe(200);
				const res = await pairPromise;
				expect(res.ok).toBe(true);
				expect(res.localNodeBootstrap).toBeUndefined();
				expect(redeem1).not.toHaveBeenCalled();
			} finally {
				h1.cleanup();
			}

			// Case 2: autoEnrollLocalNode: true, but another node home is already registered for srv.url
			const dir2 = makeTempDir("pika-no-enroll-2-");
			const redeem2 = vi.fn();
			const fakeLocalNode2 = {
				isRegisteredForServer: vi.fn(async () => false),
				findConflictingRegisteredNodeHome: vi.fn(async () => "/Users/test/.pika-node"),
				redeemLocalJoinTicket: redeem2,
				bootstrapLocalAdminKey: vi.fn(),
				ensureRunning: vi.fn(),
			} as unknown as LocalNodeController;
			const h2 = createDesktopHarness({
				userDataDir: dir2,
				localNode: fakeLocalNode2,
				controllerOptions: { autoStartLocalNode: false, autoEnrollLocalNode: true },
			});
			g.__lastExternalUrl = null;
			try {
				const pairPromise = h2.stateCtrl.startPairing(srv.url);
				await waitUntil(() => Boolean(g.__lastExternalUrl));
				expect(new URL(g.__lastExternalUrl as string).searchParams.get("local_join_ticket")).toBeNull();
				expect((await completeCallback(g.__lastExternalUrl as string, "code-2")).status).toBe(200);
				const res = await pairPromise;
				expect(res.ok).toBe(true);
				expect(redeem2).not.toHaveBeenCalled();
			} finally {
				h2.cleanup();
			}

			expect(seenTokenBodies.every((b) => !b.includes('"localJoinTicket":true'))).toBe(true);
		} finally {
			await srv.close();
		}
	});
});
