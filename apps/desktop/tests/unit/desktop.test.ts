import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { type AddressInfo, createConnection } from "node:net";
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

import { buildAuthorizeUrl, generatePkcePair, PkcePairingController, probeServerAuthMode, verifyStateEqual } from "../../src/main/auth";
import type { LocalNodeController } from "../../src/main/localNode";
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
		expect(await assetResp.text()).toBe("console.log('ok');");

		const wasmResp = await handleAppProtocolRequest(new Request("app://pika/assets/terminal.wasm"), dist, cfg);
		expect(wasmResp.status).toBe(200);
		expect(wasmResp.headers.get("content-type")).toBe("application/wasm");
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
		setupNetworkAuth(packaged.session, fakeTokenStore);
		expect(packaged.runHeadersReceived("https://pika-dev.minhuw.dev/api/v1/me", "GET").responseHeaders?.["Access-Control-Allow-Origin"]).toEqual(["app://pika"]);

		const devHmr = createFakeSession();
		setupNetworkAuth(devHmr.session, fakeTokenStore, "http://127.0.0.1:5173");
		expect(devHmr.runBeforeSend("https://pika-dev.minhuw.dev/api/v1/me").requestHeaders.Authorization).toBe("Bearer pko_secret_token");
		expect(devHmr.runHeadersReceived("https://pika-dev.minhuw.dev/api/v1/me", "GET").responseHeaders?.["Access-Control-Allow-Origin"]).toEqual(["http://127.0.0.1:5173"]);
		const hmrOpt = devHmr.runHeadersReceived("https://pika-dev.minhuw.dev/api/v1/sessions", "OPTIONS");
		expect(hmrOpt.statusLine).toBe("HTTP/1.1 204 No Content");
		expect(hmrOpt.responseHeaders?.["Access-Control-Allow-Origin"]).toEqual(["http://127.0.0.1:5173"]);

		expect(devHmr.runBeforeSend("https://evil.example/api/v1/me").requestHeaders.Authorization).toBeUndefined();
		expect(devHmr.runHeadersReceived("https://evil.example/api/v1/me", "GET").responseHeaders?.["Access-Control-Allow-Origin"]).toBeUndefined();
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
});
