import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session, WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

const openExternalMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("electron", () => ({
	dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
	ipcMain: { handle: vi.fn(), on: vi.fn() },
	shell: { openExternal: openExternalMock },
}));

import { buildAuthorizeUrl, generatePkcePair, PkcePairingController, verifyStateEqual } from "../../src/main/auth";
import { DesktopStateController } from "../../src/main/ipc";
import type { MacOsIntegration } from "../../src/main/macos";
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
import { TokenStore, type SafeStorageAdapter } from "../../src/main/tokenStore";
import { IPC_CHANNELS, type WsBridgeEvent } from "../../src/shared/ipc";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("PKCE S256 & state verification", () => {
	it("generates 32-byte base64url verifier, matching S256 challenge, and verifies state in constant time", () => {
		const pair = generatePkcePair();
		expect(pair.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
		const expectedChallenge = createHash("sha256").update(pair.codeVerifier).digest("base64url");
		expect(pair.codeChallenge).toBe(expectedChallenge);
		expect(pair.state.length).toBeGreaterThanOrEqual(20);

		expect(verifyStateEqual(pair.state, pair.state)).toBe(true);
		expect(verifyStateEqual(pair.state + "x", pair.state)).toBe(false);
		expect(verifyStateEqual("wrong-state", pair.state)).toBe(false);
		expect(verifyStateEqual("", pair.state)).toBe(false);
		expect(verifyStateEqual(null, pair.state)).toBe(false);
	});

	it("builds authorize URL respecting basePath", () => {
		const url = buildAuthorizeUrl({
			origin: "https://hub.example.com",
			basePath: "/u/alice",
			codeChallenge: "abc123",
			redirectUri: "http://127.0.0.1:43210/callback",
			state: "state-xyz",
			clientName: "pika Desktop",
		});
		const parsed = new URL(url);
		expect(parsed.origin).toBe("https://hub.example.com");
		expect(parsed.pathname).toBe("/u/alice/auth/client/authorize");
		expect(parsed.searchParams.get("response_type")).toBe("code");
		expect(parsed.searchParams.get("code_challenge")).toBe("abc123");
		expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
		expect(parsed.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:43210/callback");
		expect(parsed.searchParams.get("state")).toBe("state-xyz");
		expect(parsed.searchParams.get("client_name")).toBe("pika Desktop");
	});
});

describe("CSP builder", () => {
	it("restricts connect-src to 'self' when PIKA_URL is unset and includes media-src 'self' blob: with zero unsafe-eval", () => {
		const csp = buildCspHeader(undefined);
		expect(csp).toContain("default-src 'self'");
		expect(csp).toContain("script-src 'self'");
		expect(csp).toContain("img-src 'self' data: blob:;");
		expect(csp).toContain("media-src 'self' blob:;");
		expect(csp).toContain("connect-src 'self';");
		expect(csp).toContain("object-src 'none'");
		expect(csp).toContain("base-uri 'none'");
		expect(csp).toContain("frame-ancestors 'none'");
		expect(csp).not.toContain("unsafe-eval");
	});

	it("includes configured PIKA_ORIGIN and its WebSocket origin in connect-src and img-src while preserving media-src 'self' blob:", () => {
		const csp = buildCspHeader("https://pika.example.com:8443/u/alice");
		expect(csp).toContain("img-src 'self' data: blob: https://pika.example.com:8443;");
		expect(csp).toContain("media-src 'self' blob:;");
		expect(csp).toContain("connect-src 'self' https://pika.example.com:8443 wss://pika.example.com:8443;");
		expect(csp).toContain("script-src 'self'");
		expect(csp).toContain("object-src 'none'");
		expect(csp).toContain("base-uri 'none'");
		expect(csp).toContain("frame-ancestors 'none'");
		expect(csp).not.toContain("unsafe-eval");
	});
});

describe("Strict origin + basePath authorization scope", () => {
	it("matches exact origin and basePath boundary for HTTP and WebSocket URLs", () => {
		const target = { origin: "http://127.0.0.1:4123", basePath: "/u/alice" };
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/api/v1/sessions", target)).toBe(true);
		expect(isAuthorizedPikaUrl("ws://127.0.0.1:4123/u/alice/api/v1/node/connect", target)).toBe(true);

		// Reject sibling basePath prefix
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice2/api/v1/sessions", target)).toBe(false);
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/bob/api/v1/sessions", target)).toBe(false);

		// Reject public and non-owner auth/device endpoints
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/api/public/v1/sessions", target)).toBe(false);
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/auth/client/authorize", target)).toBe(false);
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/api/v1/auth/clients/token", target)).toBe(false);

		// Reject different port / third-party origins / scheme mismatch
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4999/u/alice/api/v1/sessions", target)).toBe(false);
		expect(isAuthorizedPikaUrl("https://evil.example/u/alice/api/v1/sessions", target)).toBe(false);
		expect(isAuthorizedPikaUrl("https://127.0.0.1:4123/u/alice/api/v1/sessions", target)).toBe(false);
	});

	it("rejects /api/public/v1/ under root basePath '/'", () => {
		const rootTarget = { origin: "https://pika.example.com", basePath: "/" };
		expect(isAuthorizedPikaUrl("https://pika.example.com/api/v1/me", rootTarget)).toBe(true);
		expect(isAuthorizedPikaUrl("wss://pika.example.com/api/v1/node/connect", rootTarget)).toBe(true);
		expect(isAuthorizedPikaUrl("https://pika.example.com/api/public/v1/statistics", rootTarget)).toBe(false);
	});

	it("blocks double-slash, uppercase, trailing-slash, percent-encoded, and userinfo exclusion bypasses", () => {
		const target = { origin: "http://127.0.0.1:4123", basePath: "/u/alice" };

		// Double-slash collapse + normalization
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice//api/public/v1/sessions", target)).toBe(false);
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice//api/v1/sessions", target)).toBe(true);
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/api/./public/v1/sessions", target)).toBe(false);

		// Case-insensitive excluded prefixes
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/API/PUBLIC/v1/sessions", target)).toBe(false);
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/API/V1/LOGIN", target)).toBe(false);
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/API/ADMIN/users", target)).toBe(false);

		// Trailing slashes on excluded routes
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/api/v1/auth/clients/token/", target)).toBe(false);
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/api/v1/login/", target)).toBe(false);
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/auth/client/authorize/", target)).toBe(false);

		// Encoded slashes & traversal
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/api%2fpublic%2fv1/sessions", target)).toBe(false);
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/%2e%2e/api/v1/me", target)).toBe(false);

		// Other excluded routes
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/api/pair/v1/start", target)).toBe(false);
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/api/admin/gc", target)).toBe(false);
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/api/node/v1/connect", target)).toBe(false);
		expect(isAuthorizedPikaUrl("http://127.0.0.1:4123/u/alice/api/relay/v1/rooms", target)).toBe(false);

		// Embedded userinfo rejected on request and target
		expect(isAuthorizedPikaUrl("http://user:pass@127.0.0.1:4123/u/alice/api/v1/me", target)).toBe(false);
		expect(
			isAuthorizedPikaUrl("https://pika.example.com/u/alice/api/v1/me", {
				origin: "https://user:pass@pika.example.com",
				basePath: "/u/alice",
			}),
		).toBe(false);
	});

	it("allows ?v=2 query on /api/v1/node/connect while rejecting unexpected query params, fragments, and excluded v2/join routes", () => {
		const target = { origin: "https://pika.example.com", basePath: "/u/alice" };
		const rootTarget = { origin: "http://127.0.0.1:4123", basePath: "/" };

		// Allowed: /api/v1/node/connect with no query or strictly ?v=2
		expect(isAuthorizedPikaUrl("wss://pika.example.com/u/alice/api/v1/node/connect", target)).toBe(true);
		expect(isAuthorizedPikaUrl("wss://pika.example.com/u/alice/api/v1/node/connect?v=2", target)).toBe(true);
		expect(isAuthorizedPikaUrl("ws://127.0.0.1:4123/api/v1/node/connect?v=2", rootTarget)).toBe(true);

		// Rejected: unexpected query params, unsupported versions, duplicate params, fragments, wrong host/basePath
		expect(isAuthorizedPikaUrl("wss://pika.example.com/u/alice/api/v1/node/connect?v=1", target)).toBe(false);
		expect(isAuthorizedPikaUrl("wss://pika.example.com/u/alice/api/v1/node/connect?v=3", target)).toBe(false);
		expect(isAuthorizedPikaUrl("wss://pika.example.com/u/alice/api/v1/node/connect?v=2&extra=1", target)).toBe(false);
		expect(isAuthorizedPikaUrl("wss://pika.example.com/u/alice/api/v1/node/connect?v=2&v=2", target)).toBe(false);
		expect(isAuthorizedPikaUrl("wss://pika.example.com/u/alice/api/v1/node/connect?token=evil", target)).toBe(false);
		expect(isAuthorizedPikaUrl("wss://pika.example.com/u/alice/api/v1/node/connect?v=2#frag", target)).toBe(false);
		expect(isAuthorizedPikaUrl("wss://evil.example/u/alice/api/v1/node/connect?v=2", target)).toBe(false);
		expect(isAuthorizedPikaUrl("wss://pika.example.com/u/bob/api/v1/node/connect?v=2", target)).toBe(false);

		// Node-only v2 relay & unauthenticated node join remain excluded, while normal API queries stay allowed
		expect(isAuthorizedPikaUrl("wss://pika.example.com/u/alice/api/relay/v2/connect", target)).toBe(false);
		expect(isAuthorizedPikaUrl("https://pika.example.com/u/alice/api/v1/nodes/join", target)).toBe(false);
		expect(isAuthorizedPikaUrl("https://pika.example.com/u/alice/api/v1/sessions?limit=50", target)).toBe(true);
		expect(isAuthorizedPikaUrl("https://pika.example.com/u/alice/api/v1/telemetry?days=30", target)).toBe(true);
	});
});

describe("TokenStore safeStorage custody & basic_text refusal", () => {
	const fakeEncryptedAdapter: SafeStorageAdapter = {
		isEncryptionAvailable: () => true,
		getSelectedStorageBackend: () => "gnome_libsecret",
		encryptString: (text) => Buffer.from(`ENC:${Buffer.from(text, "utf8").toString("base64")}`, "utf8"),
		decryptString: (buf) => {
			const s = buf.toString("utf8");
			if (!s.startsWith("ENC:")) throw new Error("bad cipher");
			return Buffer.from(s.slice(4), "base64").toString("utf8");
		},
	};

	it("persists encrypted token without plaintext pko_ on disk and restores on reload", () => {
		const dir = makeTempDir("pika-store-enc-");
		const token = "pko_" + "a".repeat(43);

		const store1 = new TokenStore(dir, fakeEncryptedAdapter, {
			initialServerUrl: "https://pika.example.com/u/alice",
		});
		store1.load();
		expect(store1.getStorageStatus().persistenceRefused).toBe(false);
		store1.setToken(token);

		const encPath = join(dir, "owner-credential.enc");
		expect(existsSync(encPath)).toBe(true);
		expect(readFileSync(encPath, "utf8")).not.toContain("pko_");
		if (process.platform !== "win32") {
			expect(statSync(encPath).mode & 0o777).toBe(0o600);
		}

		const store2 = new TokenStore(dir, fakeEncryptedAdapter, {
			initialServerUrl: "https://pika.example.com/u/alice",
		});
		store2.load();
		expect(store2.getToken()).toBe(token);
	});

	it("refuses disk persistence when backend is basic_text or encryption is unavailable", () => {
		const dir = makeTempDir("pika-store-basic-");
		const token = "pko_" + "b".repeat(43);

		const store = new TokenStore(dir, fakeEncryptedAdapter, {
			platform: "linux",
			forcedBackend: "basic_text",
			initialServerUrl: "http://127.0.0.1:4123",
		});
		store.load();
		expect(store.getStorageStatus().persistenceRefused).toBe(true);
		expect((globalThis as Record<string, unknown>).__pikaPersistedPlaintextToken).toBe(false);

		store.setToken(token);
		expect(store.getToken()).toBe(token);
		expect(existsSync(join(dir, "owner-credential.enc"))).toBe(false);
		expect((globalThis as Record<string, unknown>).__pikaPersistedPlaintextToken).toBe(false);

		// Verify unavailability via isEncryptionAvailable() === false as well
		const dir2 = makeTempDir("pika-store-unavail-");
		const unavailStore = new TokenStore(
			dir2,
			{ ...fakeEncryptedAdapter, isEncryptionAvailable: () => false },
			{ initialServerUrl: "http://127.0.0.1:4123" },
		);
		unavailStore.setToken(token);
		expect(unavailStore.getStorageStatus().persistenceRefused).toBe(true);
		expect(existsSync(join(dir2, "owner-credential.enc"))).toBe(false);
	});
});

describe("Update origin guard & URL/navigation security filters", () => {
	it("refuses update origin equal to PIKA_URL origin and rejects non-https update URLs", () => {
		expect(resolveSafeUpdateOrigin("https://compromised-hub.test/updates", "https://compromised-hub.test")).toBeNull();
		expect(resolveSafeUpdateOrigin("https://pika.example.com/updates", "http://pika.example.com")).toBeNull();
		expect(resolveSafeUpdateOrigin("https://PIKA.EXAMPLE.COM/updates", "http://pika.example.com:4123")).toBeNull();
		expect(resolveSafeUpdateOrigin("https://user:pass@updates.example.com/rel", "https://pika.example.com")).toBeNull();
		expect(resolveSafeUpdateOrigin("http://updates.example.com/rel", "https://pika.example.com")).toBeNull();
		expect(resolveSafeUpdateOrigin(undefined, "https://pika.example.com")).toBeNull();
		expect(resolveSafeUpdateOrigin("https://github.com/org/pika/releases", "https://pika.example.com")).toBe(
			"https://github.com",
		);
	});

	it("allows only https: for external URLs and app://pika for internal navigation", async () => {
		expect(isAllowedExternalUrl("https://docs.example.com/guide")).toBe(true);
		expect(isAllowedExternalUrl("https://user:pass@docs.example.com/guide")).toBe(false);
		expect(isAllowedExternalUrl("http://insecure.example.com")).toBe(false);
		expect(isAllowedExternalUrl("file:///etc/passwd")).toBe(false);
		expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
		expect(isAllowedExternalUrl("data:text/html,hi")).toBe(false);

		expect(isWithinAppOrigin("app://pika/workspace")).toBe(true);
		expect(isWithinAppOrigin("app://pika:8080/workspace")).toBe(false);
		expect(isWithinAppOrigin("app://user:pass@pika/workspace")).toBe(false);
		expect(isWithinAppOrigin("app://other/workspace")).toBe(false);
		expect(isWithinAppOrigin("https://example.com")).toBe(false);
		expect(isWithinAppOrigin("file:///etc/passwd")).toBe(false);

		expect(resolveDevRendererUrl("http://127.0.0.1:5173/workspace", false)).toBe("http://127.0.0.1:5173");
		expect(resolveDevRendererUrl("http://localhost:5173", false)).toBe("http://localhost:5173");
		expect(resolveDevRendererUrl("http://127.0.0.1:5173", true)).toBeNull();
		expect(resolveDevRendererUrl("http://127.0.0.1", false)).toBeNull();
		expect(resolveDevRendererUrl("https://localhost:5173", false)).toBeNull();
		expect(resolveDevRendererUrl("http://evil.example:5173", false)).toBeNull();
		expect(resolveDevRendererUrl("http://user:pass@127.0.0.1:5173", false)).toBeNull();
		expect(isAllowedRendererUrl("app://pika/workspace", null)).toBe(true);
		expect(isAllowedRendererUrl("http://127.0.0.1:5173/workspace", null)).toBe(false);
		expect(isAllowedRendererUrl("http://127.0.0.1:5173/workspace", "http://127.0.0.1:5173")).toBe(true);
		expect(isAllowedRendererUrl("http://127.0.0.1:9999/workspace", "http://127.0.0.1:5173")).toBe(false);

		const logFile = join(makeTempDir("ext-log-"), "ext.log");
		expect(await safeOpenExternal("http://bad.example", { logPath: logFile })).toBe(false);
		expect(await safeOpenExternal("https://user:pass@bad.example/docs", { logPath: logFile })).toBe(false);
		expect(await safeOpenExternal("javascript:alert(1)", { logPath: logFile })).toBe(false);
		expect(await safeOpenExternal("https://good.example/docs", { logPath: logFile })).toBe(true);
		expect(readFileSync(logFile, "utf8")).toBe("https://good.example/docs\n");
	});

	it("normalizes server URLs and rejects embedded credentials or non-http schemes", () => {
		expect(normalizeBasePath("/u/alice/")).toBe("/u/alice");
		expect(normalizeBasePath("/u//alice///")).toBe("/u/alice");
		expect(normalizeBasePath("///")).toBe("/");
		expect(normalizeBasePath("")).toBe("/");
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
	it("serves assets, 404s missing /assets/*, prevents path traversal, and injects desktop meta on SPA fallback", async () => {
		const dist = makeTempDir("pika-dist-");
		mkdirSync(join(dist, "assets"), { recursive: true });
		writeFileSync(join(dist, "index.html"), "<!doctype html><html><head><title>pika</title></head><body></body></html>");
		writeFileSync(join(dist, "assets", "app.js"), "console.log('ok');");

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
		expect(await assetResp.text()).toBe("console.log('ok');");

		const missingAsset = await handleAppProtocolRequest(new Request("app://pika/assets/missing.js"), dist, cfg);
		expect(missingAsset.status).toBe(404);

		const badMethod = await handleAppProtocolRequest(new Request("app://pika/", { method: "POST" }), dist, cfg);
		expect(badMethod.status).toBe(405);

		const badHost = await handleAppProtocolRequest(new Request("app://other/"), dist, cfg);
		expect(badHost.status).toBe(404);

		const badPort = await handleAppProtocolRequest(new Request("app://pika:8080/workspace"), dist, cfg);
		expect(badPort.status).toBe(404);

		const injected = injectDesktopMeta(
			'<head><meta name="pika-base" content="/old"><script src="./boot.js"></script><script type="module" src="./assets/index.js"></script></head>',
			{
				origin: "",
				basePath: "/",
				paired: false,
			},
		);
		expect(injected).not.toContain("/old");
		expect(injected).not.toContain("pika-api-base");
		expect(injected).toContain('src="/boot.js"');
		expect(injected).toContain('src="/assets/index.js"');
	});
});

describe("PkcePairingController DoS isolation & cancel handling", () => {
	it("returns 400 on malformed HTTP requests without aborting active pairing", async () => {
		const tokenServer: Server = createServer((req, res) => {
			if (req.url === "/api/v1/auth/clients/token" && req.method === "POST") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ id: "c-1", name: "pika Desktop", token: "pko_" + "x".repeat(43) }));
				return;
			}
			res.writeHead(404).end();
		});
		await new Promise<void>((r) => tokenServer.listen(0, "127.0.0.1", r));
		const srvPort = (tokenServer.address() as AddressInfo).port;

		const ctrl = new PkcePairingController();
		let capturedAuthUrl = "";
		try {
			const pairingPromise = ctrl.startPairing({
				origin: `http://127.0.0.1:${srvPort}`,
				basePath: "/",
				clientName: "pika Desktop",
				openExternal: (url) => {
					capturedAuthUrl = url;
				},
			});

			// Wait until loopback listener is bound and auth URL was emitted
			for (let i = 0; i < 50 && !capturedAuthUrl; i++) {
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(capturedAuthUrl).not.toBe("");
			const authParsed = new URL(capturedAuthUrl);
			const redirectUri = authParsed.searchParams.get("redirect_uri")!;
			const state = authParsed.searchParams.get("state")!;
			const cbPort = Number(new URL(redirectUri).port);

			// Send malformed HTTP request-target directly over raw TCP
			const rawResponse = await new Promise<string>((resolveRaw, rejectRaw) => {
				const sock = createConnection(cbPort, "127.0.0.1", () => {
					sock.write("GET http://[::1/callback HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
				});
				let buf = "";
				sock.on("data", (chunk) => {
					buf += chunk.toString("utf8");
				});
				sock.on("end", () => resolveRaw(buf));
				sock.on("error", rejectRaw);
			});
			expect(rawResponse).toMatch(/^HTTP\/1\.1 400 /);

			// Active pairing must still be alive and accept the real callback
			const cbResp = await fetch(`${redirectUri}?code=good-code&state=${encodeURIComponent(state)}`);
			expect(cbResp.status).toBe(200);
			const outcome = await pairingPromise;
			expect(outcome).toEqual({
				ok: true,
				id: "c-1",
				name: "pika Desktop",
				token: "pko_" + "x".repeat(43),
			});
		} finally {
			ctrl.cancel();
			await new Promise<void>((r) => tokenServer.close(() => r()));
		}
	});

	it("returns 409 when cancelled during in-flight exchange and revokes late minted tokens", async () => {
		const mintedToken = "pko_" + "z".repeat(43);
		let revokedAuth: string | undefined;
		let tokenDelayMs = 250;

		const tokenServer: Server = createServer((req, res) => {
			if (req.url === "/api/v1/auth/clients/token" && req.method === "POST") {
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
				res.writeHead(204).end();
				return;
			}
			res.writeHead(404).end();
		});
		await new Promise<void>((r) => tokenServer.listen(0, "127.0.0.1", r));
		const srvPort = (tokenServer.address() as AddressInfo).port;

		const ctrl = new PkcePairingController();
		try {
			// Case 1: Abort during slow token exchange -> 409 HTML and cancelled outcome
			let authUrl1 = "";
			const p1 = ctrl.startPairing({
				origin: `http://127.0.0.1:${srvPort}`,
				basePath: "/",
				clientName: "pika Desktop",
				openExternal: (url) => {
					authUrl1 = url;
				},
			});
			for (let i = 0; i < 50 && !authUrl1; i++) {
				await new Promise((r) => setTimeout(r, 10));
			}
			const u1 = new URL(authUrl1);
			const cbPromise1 = fetch(
				`${u1.searchParams.get("redirect_uri")}?code=c1&state=${encodeURIComponent(u1.searchParams.get("state")!)}`,
			);
			await new Promise((r) => setTimeout(r, 40));
			ctrl.cancel();

			const [cbRes1, outcome1] = await Promise.all([cbPromise1, p1]);
			expect(outcome1).toEqual({ ok: false, error: "Pairing cancelled." });
			expect(cbRes1.status).toBe(409);
			expect(await cbRes1.text()).toContain("Pairing cancelled");

			// Case 2: Token minted just as cancel() fires -> 409 HTML + DELETE /api/v1/auth/clients/self
			tokenDelayMs = 0;
			const realFetch = globalThis.fetch;
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
				const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				const resp = await realFetch(input, init);
				if (urlStr.endsWith("/api/v1/auth/clients/token")) {
					const origJson = resp.json.bind(resp);
					resp.json = async () => {
						ctrl.cancel();
						return origJson();
					};
				}
				return resp;
			});
			try {
				let authUrl2 = "";
				const p2 = ctrl.startPairing({
					origin: `http://127.0.0.1:${srvPort}`,
					basePath: "/",
					clientName: "pika Desktop",
					openExternal: (url) => {
						authUrl2 = url;
					},
				});
				for (let i = 0; i < 50 && !authUrl2; i++) {
					await new Promise((r) => setTimeout(r, 10));
				}
				const u2 = new URL(authUrl2);
				const cbRes2 = await realFetch(
					`${u2.searchParams.get("redirect_uri")}?code=c2&state=${encodeURIComponent(u2.searchParams.get("state")!)}`,
				);
				const outcome2 = await p2;
				expect(outcome2).toEqual({ ok: false, error: "Pairing cancelled." });
				expect(cbRes2.status).toBe(409);
				expect(await cbRes2.text()).toContain("Pairing cancelled");
				for (let i = 0; i < 50 && !revokedAuth; i++) {
					await new Promise((r) => setTimeout(r, 10));
				}
				expect(revokedAuth).toBe(`Bearer ${mintedToken}`);
			} finally {
				fetchSpy.mockRestore();
			}
		} finally {
			ctrl.cancel();
			await new Promise<void>((r) => tokenServer.close(() => r()));
		}
	});
});

describe("WebSocketBridge close & closeAll lifecycle", () => {
	it("emits close WsBridgeEvent and empties sockets map on client-initiated close", async () => {
		const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		wss.on("connection", (ws) => {
			ws.send("welcome-frame");
		});
		await new Promise<void>((r) => wss.once("listening", r));
		const port = (wss.address() as AddressInfo).port;
		const origin = `http://127.0.0.1:${port}`;
		const wsUrl = `ws://127.0.0.1:${port}/u/alice/api/v1/node/connect`;

		const dir = makeTempDir("pika-ws-bridge-");
		const store = new TokenStore(dir, {
			isEncryptionAvailable: () => false,
			getSelectedStorageBackend: () => "basic_text",
			encryptString: (t) => Buffer.from(t),
			decryptString: (b) => b.toString("utf8"),
		}, {
			initialServerUrl: `${origin}/u/alice`,
		});
		store.load();

		const bridge = new WebSocketBridge(store, vi.fn());
		const events: WsBridgeEvent[] = [];
		const sender = {
			isDestroyed: () => false,
			send: (channel: string, event: WsBridgeEvent) => {
				if (channel === IPC_CHANNELS.wsEvent) {
					events.push(event);
				}
			},
		} as unknown as WebContents;

		try {
			bridge.open("ws-1", wsUrl, sender);
			for (let i = 0; i < 100; i++) {
				if (events.some((e) => e.id === "ws-1" && e.kind === "message")) break;
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(events.some((e) => e.id === "ws-1" && e.kind === "open")).toBe(true);
			expect(events.some((e) => e.id === "ws-1" && e.kind === "message" && e.data === "welcome-frame")).toBe(true);
			expect(bridge.size).toBe(1);

			bridge.close("ws-1", 1000, "bye");
			for (let i = 0; i < 100; i++) {
				if (events.some((e) => e.id === "ws-1" && e.kind === "close")) break;
				await new Promise((r) => setTimeout(r, 10));
			}

			const closeEv = events.find((e) => e.id === "ws-1" && e.kind === "close");
			expect(closeEv).toEqual({
				id: "ws-1",
				kind: "close",
				code: 1000,
				reason: "bye",
				wasClean: true,
			});
			expect(bridge.size).toBe(0);

			// Also verify immediate close while CONNECTING emits close cleanly and leaves size 0
			bridge.open("ws-2", wsUrl, sender);
			bridge.close("ws-2", 1000, "early");
			for (let i = 0; i < 100; i++) {
				if (events.some((e) => e.id === "ws-2" && e.kind === "close")) break;
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(events.some((e) => e.id === "ws-2" && e.kind === "close")).toBe(true);
			expect(bridge.size).toBe(0);
		} finally {
			bridge.closeAll(1000, "cleanup");
			await new Promise<void>((r) => wss.close(() => r()));
		}
	});
});

describe("DesktopStateController setServerUrl + concurrent startPairing race", () => {
	it("awaits in-flight authMode=none probe so concurrent startPairing(undefined) skips PKCE loopback and openExternal", async () => {
		const slowNoneServer: Server = createServer((req, res) => {
			if (req.url === "/api/v1/me") {
				const timer = setTimeout(() => {
					if (!res.writableEnded) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ authenticated: true, passwordRequired: false, authMode: "none" }));
					}
				}, 180);
				req.on("close", () => clearTimeout(timer));
				return;
			}
			res.writeHead(404).end();
		});
		await new Promise<void>((r) => slowNoneServer.listen(0, "127.0.0.1", r));
		const urlNone = `http://127.0.0.1:${(slowNoneServer.address() as AddressInfo).port}`;

		const dir = makeTempDir("pika-race-none-");
		const store = new TokenStore(dir, {
			isEncryptionAvailable: () => false,
			getSelectedStorageBackend: () => "basic_text",
			encryptString: (t) => Buffer.from(t),
			decryptString: (b) => b.toString("utf8"),
		});
		store.load();

		const pairing = new PkcePairingController();
		const wsBridge = new WebSocketBridge(store, vi.fn());
		const macos = {
			setBadgeCount: vi.fn(),
			notify: vi.fn(),
			closeNotification: vi.fn(),
		} as unknown as MacOsIntegration;
		const stateCtrl = new DesktopStateController(store, pairing, wsBridge, macos, () => null);

		openExternalMock.mockClear();
		(globalThis as Record<string, unknown>).__pikaLoopbackPort = 0;

		try {
			const setPromise = stateCtrl.setServerUrl(urlNone);
			await new Promise((r) => setTimeout(r, 25));
			const pairPromise = stateCtrl.startPairing(undefined);

			const [setRes, pairRes] = await Promise.all([setPromise, pairPromise]);
			expect(setRes.ok).toBe(true);
			expect(setRes.config?.paired).toBe(true);
			expect(pairRes).toMatchObject({ ok: true, config: { paired: true } });
			expect((globalThis as Record<string, unknown>).__pikaLoopbackPort).toBe(0);
			expect(openExternalMock).not.toHaveBeenCalled();
		} finally {
			pairing.cancel();
			wsBridge.closeAll(1000, "cleanup");
			await new Promise<void>((r) => slowNoneServer.close(() => r()));
		}
	});

	it("aborts startPairing(undefined) when cancelPairing() fires mid-probe on authMode=none", async () => {
		const slowNoneServer: Server = createServer((req, res) => {
			if (req.url === "/api/v1/me") {
				const timer = setTimeout(() => {
					if (!res.writableEnded) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ authenticated: true, passwordRequired: false, authMode: "none" }));
					}
				}, 200);
				req.on("close", () => clearTimeout(timer));
				return;
			}
			res.writeHead(404).end();
		});
		await new Promise<void>((r) => slowNoneServer.listen(0, "127.0.0.1", r));
		const urlNone = `http://127.0.0.1:${(slowNoneServer.address() as AddressInfo).port}`;

		const dir = makeTempDir("pika-race-cancel-none-");
		const store = new TokenStore(dir, {
			isEncryptionAvailable: () => false,
			getSelectedStorageBackend: () => "basic_text",
			encryptString: (t) => Buffer.from(t),
			decryptString: (b) => b.toString("utf8"),
		});
		store.load();

		const pairing = new PkcePairingController();
		const wsBridge = new WebSocketBridge(store, vi.fn());
		const macos = {
			setBadgeCount: vi.fn(),
			notify: vi.fn(),
			closeNotification: vi.fn(),
		} as unknown as MacOsIntegration;
		const stateCtrl = new DesktopStateController(store, pairing, wsBridge, macos, () => null);

		openExternalMock.mockClear();
		(globalThis as Record<string, unknown>).__pikaLoopbackPort = 0;

		try {
			const setPromise = stateCtrl.setServerUrl(urlNone);
			await new Promise((r) => setTimeout(r, 25));
			const pairPromise = stateCtrl.startPairing(undefined);
			await new Promise((r) => setTimeout(r, 25));
			stateCtrl.cancelPairing();

			const [setRes, pairRes] = await Promise.all([setPromise, pairPromise]);
			expect(setRes.ok).toBe(true);
			expect(pairRes).toMatchObject({ ok: false, error: "Pairing cancelled." });
			expect((globalThis as Record<string, unknown>).__pikaLoopbackPort).toBe(0);
			expect(openExternalMock).not.toHaveBeenCalled();
		} finally {
			pairing.cancel();
			wsBridge.closeAll(1000, "cleanup");
			await new Promise<void>((r) => slowNoneServer.close(() => r()));
		}
	});

	it("aborts startPairing(slowPasswordUrl) when cancelPairing() or concurrent setServerUrl fires mid-probe", async () => {
		const slowPwServer: Server = createServer((req, res) => {
			if (req.url === "/api/v1/me") {
				const timer = setTimeout(() => {
					if (!res.writableEnded) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(JSON.stringify({ authenticated: false, passwordRequired: true, authMode: "password" }));
					}
				}, 200);
				req.on("close", () => clearTimeout(timer));
				return;
			}
			res.writeHead(404).end();
		});
		const fastPwServer: Server = createServer((req, res) => {
			if (req.url === "/api/v1/me") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ authenticated: false, passwordRequired: true, authMode: "password" }));
				return;
			}
			res.writeHead(404).end();
		});
		await Promise.all([
			new Promise<void>((r) => slowPwServer.listen(0, "127.0.0.1", r)),
			new Promise<void>((r) => fastPwServer.listen(0, "127.0.0.1", r)),
		]);
		const slowPwUrl = `http://127.0.0.1:${(slowPwServer.address() as AddressInfo).port}`;
		const fastPwUrl = `http://127.0.0.1:${(fastPwServer.address() as AddressInfo).port}`;

		const dir = makeTempDir("pika-race-cancel-pw-");
		const store = new TokenStore(dir, {
			isEncryptionAvailable: () => false,
			getSelectedStorageBackend: () => "basic_text",
			encryptString: (t) => Buffer.from(t),
			decryptString: (b) => b.toString("utf8"),
		});
		store.load();

		const pairing = new PkcePairingController();
		const wsBridge = new WebSocketBridge(store, vi.fn());
		const macos = {
			setBadgeCount: vi.fn(),
			notify: vi.fn(),
			closeNotification: vi.fn(),
		} as unknown as MacOsIntegration;
		const stateCtrl = new DesktopStateController(store, pairing, wsBridge, macos, () => null);

		openExternalMock.mockClear();
		(globalThis as Record<string, unknown>).__pikaLoopbackPort = 0;

		try {
			// Case 1: startPairing(slow_password_url) + cancelPairing() mid-probe
			const pairPromise = stateCtrl.startPairing(slowPwUrl);
			await new Promise((r) => setTimeout(r, 30));
			stateCtrl.cancelPairing();

			const pairRes = await pairPromise;
			expect(pairRes).toMatchObject({ ok: false, error: "Pairing cancelled." });
			expect((globalThis as Record<string, unknown>).__pikaLoopbackPort).toBe(0);
			expect(openExternalMock).not.toHaveBeenCalled();

			// Case 2: startPairing(slow_urlA) overtaken by setServerUrl(fast_urlB) mid-probe
			const overtakenPairPromise = stateCtrl.startPairing(slowPwUrl);
			await new Promise((r) => setTimeout(r, 30));
			const switchRes = await stateCtrl.setServerUrl(fastPwUrl);
			const overtakenRes = await overtakenPairPromise;
			expect(switchRes.ok).toBe(true);
			expect(overtakenRes.ok).toBe(false);
			expect(stateCtrl.getConfig().origin).toBe(fastPwUrl);
			expect((globalThis as Record<string, unknown>).__pikaLoopbackPort).toBe(0);
			expect(openExternalMock).not.toHaveBeenCalled();
		} finally {
			pairing.cancel();
			wsBridge.closeAll(1000, "cleanup");
			await Promise.all([
				new Promise<void>((r) => slowPwServer.close(() => r())),
				new Promise<void>((r) => fastPwServer.close(() => r())),
			]);
		}
	});

	it("does not disturb active pairing when startPairing(invalidUrl) is called concurrently (G4.1)", async () => {
		const mintedToken = "pko_" + "v".repeat(43);
		let revokedAuth: string | undefined;
		const validServer: Server = createServer((req, res) => {
			if (req.url === "/api/v1/me") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ authenticated: false, passwordRequired: true, authMode: "password" }));
				return;
			}
			if (req.url === "/api/v1/auth/clients/token" && req.method === "POST") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ id: "c-valid", name: "pika Desktop", token: mintedToken }));
				return;
			}
			if (req.url === "/api/v1/auth/clients/self" && req.method === "DELETE") {
				revokedAuth = req.headers.authorization;
				res.writeHead(204).end();
				return;
			}
			res.writeHead(404).end();
		});
		await new Promise<void>((r) => validServer.listen(0, "127.0.0.1", r));
		const validUrl = `http://127.0.0.1:${(validServer.address() as AddressInfo).port}`;

		const dir = makeTempDir("pika-invalid-url-race-");
		const store = new TokenStore(dir, {
			isEncryptionAvailable: () => false,
			getSelectedStorageBackend: () => "basic_text",
			encryptString: (t) => Buffer.from(t),
			decryptString: (b) => b.toString("utf8"),
		});
		store.load();

		const pairing = new PkcePairingController();
		const wsBridge = new WebSocketBridge(store, vi.fn());
		const macos = {
			setBadgeCount: vi.fn(),
			notify: vi.fn(),
			closeNotification: vi.fn(),
		} as unknown as MacOsIntegration;
		const stateCtrl = new DesktopStateController(store, pairing, wsBridge, macos, () => null);

		openExternalMock.mockClear();
		(globalThis as Record<string, unknown>).__lastExternalUrl = null;

		try {
			const validPromise = stateCtrl.startPairing(validUrl);
			for (let i = 0; i < 100 && !(globalThis as Record<string, unknown>).__lastExternalUrl; i++) {
				await new Promise((r) => setTimeout(r, 10));
			}
			const authUrl = (globalThis as Record<string, unknown>).__lastExternalUrl as string;
			expect(authUrl).toBeTruthy();

			// Concurrent invalid URL call must reject cleanly without bumping startPairingSeq
			const invalidRes = await stateCtrl.startPairing("not-a-valid-url");
			expect(invalidRes.ok).toBe(false);
			expect(invalidRes.error).toBeTruthy();

			// Complete the valid pairing callback
			const u = new URL(authUrl);
			const cbResp = await fetch(
				`${u.searchParams.get("redirect_uri")}?code=ok-code&state=${encodeURIComponent(u.searchParams.get("state")!)}`,
			);
			expect(cbResp.status).toBe(200);

			const validRes = await validPromise;
			expect(validRes).toMatchObject({ ok: true, config: { paired: true, origin: validUrl } });
			expect(revokedAuth).toBeUndefined();
		} finally {
			pairing.cancel();
			wsBridge.closeAll(1000, "cleanup");
			await new Promise<void>((r) => validServer.close(() => r()));
		}
	});

	it("settles startPairing cleanly without unhandledRejection when openExternal rejects (G4.2)", async () => {
		const ctrl = new PkcePairingController();
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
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

describe("setupNetworkAuth CORS & bearer injection for packaged app://pika and unpackaged dev:hmr", () => {
	function createFakeSession() {
		let beforeSend: ((details: { url: string; requestHeaders: Record<string, string> }, cb: (res: { requestHeaders: Record<string, string> }) => void) => void) | null = null;
		let headersReceived:
			| ((
					details: { url: string; method: string; responseHeaders?: Record<string, string[]> },
					cb: (res: { statusLine?: string; responseHeaders?: Record<string, string[]> }) => void,
			  ) => void)
			| null = null;
		const fakeSession = {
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
			session: fakeSession,
			runBeforeSend(url: string, requestHeaders: Record<string, string> = {}) {
				let out: { requestHeaders: Record<string, string> } = { requestHeaders };
				beforeSend?.({ url, requestHeaders }, (res) => {
					out = res;
				});
				return out;
			},
			runHeadersReceived(url: string, method = "GET", responseHeaders: Record<string, string[]> = {}) {
				let out: { statusLine?: string; responseHeaders?: Record<string, string[]> } = { responseHeaders };
				headersReceived?.({ url, method, responseHeaders }, (res) => {
					out = res;
				});
				return out;
			},
		};
	}

	it("allows app://pika by default and allows explicit loopback devOrigin in unpackaged dev:hmr without leaking to third-party origins", () => {
		const fakeTokenStore = {
			getToken: () => "pko_secret_token",
			getServerConfig: () => ({ origin: "https://pika-dev.minhuw.dev", basePath: "/" }),
		} as unknown as TokenStore;

		// 1. Default packaged mode -> strictly app://pika
		const packaged = createFakeSession();
		setupNetworkAuth(packaged.session, fakeTokenStore);
		const pkgGet = packaged.runHeadersReceived("https://pika-dev.minhuw.dev/api/v1/me", "GET");
		expect(pkgGet.responseHeaders?.["Access-Control-Allow-Origin"]).toEqual(["app://pika"]);

		// 2. Unpackaged dev:hmr mode -> reflects explicit loopback devOrigin for target server API & OPTIONS preflight
		const devHmr = createFakeSession();
		setupNetworkAuth(devHmr.session, fakeTokenStore, "http://127.0.0.1:5173");

		const authReq = devHmr.runBeforeSend("https://pika-dev.minhuw.dev/api/v1/me");
		expect(authReq.requestHeaders.Authorization).toBe("Bearer pko_secret_token");

		const hmrGet = devHmr.runHeadersReceived("https://pika-dev.minhuw.dev/api/v1/me", "GET");
		expect(hmrGet.responseHeaders?.["Access-Control-Allow-Origin"]).toEqual(["http://127.0.0.1:5173"]);

		const hmrOpt = devHmr.runHeadersReceived("https://pika-dev.minhuw.dev/api/v1/sessions", "OPTIONS");
		expect(hmrOpt.statusLine).toBe("HTTP/1.1 204 No Content");
		expect(hmrOpt.responseHeaders?.["Access-Control-Allow-Origin"]).toEqual(["http://127.0.0.1:5173"]);

		// 3. Unrelated third-party origin receives neither Authorization nor injected CORS header
		const otherReq = devHmr.runBeforeSend("https://evil.example/api/v1/me");
		expect(otherReq.requestHeaders.Authorization).toBeUndefined();
		const otherResp = devHmr.runHeadersReceived("https://evil.example/api/v1/me", "GET");
		expect(otherResp.responseHeaders?.["Access-Control-Allow-Origin"]).toBeUndefined();
	});

	it("skips duplicate localJoinTicket enrollment when local pika-node is already registered for the same server", async () => {
		const mintedToken = `pko_${"q".repeat(43)}`;
		let seenTokenBody = "";
		const server: Server = createServer((req, res) => {
			if (req.url === "/api/v1/me") {
				res.writeHead(401).end();
				return;
			}
			if (req.url === "/api/v1/auth/clients/token" && req.method === "POST") {
				req.on("data", (chunk) => {
					seenTokenBody += String(chunk);
				});
				req.on("end", () => {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ id: "c-dup", name: "pika Desktop", token: mintedToken }));
				});
				return;
			}
			res.writeHead(404).end();
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const srvUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

		const dir = makeTempDir("pika-dedup-node-");
		const store = new TokenStore(dir, {
			isEncryptionAvailable: () => false,
			getSelectedStorageBackend: () => "basic_text",
			encryptString: (t) => Buffer.from(t),
			decryptString: (b) => b.toString("utf8"),
		});
		store.load();

		const pairing = new PkcePairingController();
		const wsBridge = new WebSocketBridge(store, vi.fn());
		const macos = {
			setBadgeCount: vi.fn(),
			notify: vi.fn(),
			closeNotification: vi.fn(),
		} as unknown as MacOsIntegration;

		const redeemLocalJoinTicket = vi.fn();
		const bootstrapLocalAdminKey = vi.fn(async () => ({
			ok: true,
			fingerprint: "fp-admin-1",
			publicKey: "spki-1",
			label: "pika Desktop",
			clientsPath: join(dir, "clients.json"),
		}));
		const ensureRunning = vi.fn(async () => ({ ok: true }));
		const fakeLocalNode = {
			isRegisteredForServer: vi.fn((url: string) => url === srvUrl),
			redeemLocalJoinTicket,
			bootstrapLocalAdminKey,
			ensureRunning,
		} as unknown as import("../../src/main/localNode").LocalNodeController;

		const stateCtrl = new DesktopStateController(store, pairing, wsBridge, macos, () => null, fakeLocalNode, {
			autoStartLocalNode: false,
		});
		(globalThis as Record<string, unknown>).__lastExternalUrl = null;

		try {
			const pairPromise = stateCtrl.startPairing(srvUrl);
			for (let i = 0; i < 100 && !(globalThis as Record<string, unknown>).__lastExternalUrl; i++) {
				await new Promise((r) => setTimeout(r, 10));
			}
			const authUrl = (globalThis as Record<string, unknown>).__lastExternalUrl as string;
			const u = new URL(authUrl);
			const cbResp = await fetch(
				`${u.searchParams.get("redirect_uri")}?code=ok-code&state=${encodeURIComponent(u.searchParams.get("state")!)}`,
			);
			expect(cbResp.status).toBe(200);

			const res = await pairPromise;
			expect(res.ok).toBe(true);
			expect(res.localNodeBootstrap).toMatchObject({ ok: true, adminKeyFingerprint: "fp-admin-1" });
			expect(seenTokenBody).not.toContain('"requestLocalJoinTicket":true');
			expect(redeemLocalJoinTicket).not.toHaveBeenCalled();
			expect(bootstrapLocalAdminKey).toHaveBeenCalledTimes(1);
			expect(ensureRunning).not.toHaveBeenCalled();
		} finally {
			pairing.cancel();
			wsBridge.closeAll(1000, "cleanup");
			await new Promise<void>((r) => server.close(() => r()));
		}
	});
});
