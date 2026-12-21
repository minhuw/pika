import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { expect, vi } from "vitest";
import { PkcePairingController } from "../../src/main/auth";
import { DesktopStateController, type DesktopStateControllerOptions } from "../../src/main/ipc";
import type { LocalNodeController, StoredP256Identity } from "../../src/main/localNode";
import type { MacOsIntegration } from "../../src/main/macos";
import { WebSocketBridge } from "../../src/main/network";
import { type SafeStorageAdapter, TokenStore } from "../../src/main/tokenStore";

export const BASIC_TEXT_STORAGE: SafeStorageAdapter = {
	isEncryptionAvailable: () => false,
	getSelectedStorageBackend: () => "basic_text",
	encryptString: (t) => Buffer.from(t),
	decryptString: (b) => b.toString("utf8"),
};

export const FAKE_ENCRYPTED_STORAGE: SafeStorageAdapter = {
	isEncryptionAvailable: () => true,
	getSelectedStorageBackend: () => "gnome_libsecret",
	encryptString: (text) => Buffer.from(`ENC:${Buffer.from(text, "utf8").toString("base64")}`, "utf8"),
	decryptString: (buf) => {
		const s = buf.toString("utf8");
		if (!s.startsWith("ENC:")) throw new Error("bad cipher");
		return Buffer.from(s.slice(4), "base64").toString("utf8");
	},
};

export function createTempDirTracker() {
	const dirs: string[] = [];
	return {
		makeTempDir(prefix: string): string {
			const dir = mkdtempSync(join(tmpdir(), prefix));
			dirs.push(dir);
			return dir;
		},
		cleanupTempDirs(): void {
			while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
		},
	};
}

export function createFakeMacos(): MacOsIntegration {
	return { setBadgeCount: vi.fn(), notify: vi.fn(), closeNotification: vi.fn(), closeAllNotifications: vi.fn() } as unknown as MacOsIntegration;
}

export function createDesktopHarness(opts: {
	userDataDir: string;
	initialServerUrl?: string;
	storage?: SafeStorageAdapter;
	mainWindow?: BrowserWindow | null;
	localNode?: LocalNodeController;
	controllerOptions?: DesktopStateControllerOptions;
}) {
	const store = new TokenStore(opts.userDataDir, opts.storage ?? BASIC_TEXT_STORAGE, {
		...(opts.initialServerUrl ? { initialServerUrl: opts.initialServerUrl } : {}),
	});
	store.load();
	const pairing = new PkcePairingController();
	const wsBridge = new WebSocketBridge(store, vi.fn());
	const macos = createFakeMacos();
	const stateCtrl = new DesktopStateController(
		store,
		pairing,
		wsBridge,
		macos,
		() => opts.mainWindow ?? null,
		opts.localNode,
		opts.controllerOptions,
	);
	return {
		store,
		pairing,
		wsBridge,
		macos,
		stateCtrl,
		cleanup() {
			pairing.cancel();
			wsBridge.closeAll(1000, "cleanup");
		},
	};
}

export interface StartedTestHttpServer {
	server: Server;
	port: number;
	url: string;
	close(): Promise<void>;
}

export async function startTestHttpServer(
	handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<StartedTestHttpServer> {
	const server = createServer(handler);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;
	return {
		server,
		port,
		url: `http://127.0.0.1:${port}`,
		close: () => new Promise<void>((r) => server.close(() => r())),
	};
}

export function startMeServer(authMode: "none" | "password", delayMs = 0): Promise<StartedTestHttpServer> {
	const payload = JSON.stringify(
		authMode === "none"
			? { authenticated: true, passwordRequired: false, authMode: "none" }
			: { authenticated: false, passwordRequired: true, authMode: "password" },
	);
	return startTestHttpServer((req, res) => {
		if (req.url !== "/api/v1/me") return void res.writeHead(404).end();
		const send = () => {
			if (!res.writableEnded) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(payload);
			}
		};
		if (delayMs <= 0) return send();
		const timer = setTimeout(send, delayMs);
		req.on("close", () => clearTimeout(timer));
	});
}

export async function waitUntil(pred: () => boolean, maxAttempts = 100, stepMs = 10): Promise<void> {
	for (let i = 0; i < maxAttempts && !pred(); i++) {
		await new Promise((r) => setTimeout(r, stepMs));
	}
}

export function completeCallback(authUrl: string, code: string, fetchImpl: typeof fetch = fetch): Promise<Response> {
	const u = new URL(authUrl);
	return fetchImpl(`${u.searchParams.get("redirect_uri")}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(u.searchParams.get("state")!)}`);
}

export async function generateP256TestIdentity(): Promise<{
	publicKey: string;
	privateKey: JsonWebKey;
	fingerprint: string;
}> {
	const pair = await globalThis.crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
	const spki = new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", pair.publicKey));
	return {
		publicKey: Buffer.from(spki).toString("base64url"),
		privateKey: await globalThis.crypto.subtle.exportKey("jwk", pair.privateKey),
		fingerprint: createHash("sha256").update(spki).digest("hex"),
	};
}

export async function verifyStoredP256Identity(stored: StoredP256Identity): Promise<string> {
	expect(stored.version).toBe(1);
	const spki = new Uint8Array(Buffer.from(stored.publicKey, "base64url"));
	const pub = await globalThis.crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
	const priv = await globalThis.crypto.subtle.importKey("jwk", stored.privateKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
	const probe = new TextEncoder().encode("pika-node/1 identity-check");
	const sig = await globalThis.crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, priv, probe);
	expect(await globalThis.crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, sig, probe)).toBe(true);
	return createHash("sha256").update(spki).digest("hex");
}
