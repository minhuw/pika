import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { openExternalMock, ipcHandleMock, ipcOnMock } = vi.hoisted(() => ({
	openExternalMock: vi.fn(async (_url: string) => {}),
	ipcHandleMock: vi.fn(),
	ipcOnMock: vi.fn(),
}));

vi.mock("electron", () => ({
	dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
	ipcMain: { handle: ipcHandleMock, on: ipcOnMock },
	shell: { openExternal: openExternalMock },
}));

import { buildAuthorizeUrl, PkcePairingController, parseTokenExchangeResponse } from "../../src/main/auth";
import { DesktopStateController } from "../../src/main/ipc";
import {
	buildLocalJoinSigningPayload,
	buildLocalServiceSpec,
	checkLinuxLinger,
	isSupportedNodeVersion,
	LAUNCHD_LABEL,
	LocalNodeController,
	parseLaunchctlServicePid,
	readLocalClientsFile,
	resolveLocalNodePaths,
	resolveLocalNodeRuntime,
	resolveNodeExecutable,
	SYSTEMD_UNIT_NAME,
	type StoredP256Identity,
	upsertLocalClient,
	WINDOWS_TASK_NAME,
} from "../../src/main/localNode";
import type { MacOsIntegration } from "../../src/main/macos";
import { WebSocketBridge } from "../../src/main/network";
import {
	inspectRtcHelperApp,
	installRtcHelperApp,
	RTC_HELPER_BUNDLE_ID,
	RTC_HELPER_BUNDLE_NAME,
	renderRtcHelperInfoPlist,
	resolveRtcHelperAppPath,
	resolveRtcHelperBinaryPath,
} from "../../src/main/rtcHelper";
import { TokenStore } from "../../src/main/tokenStore";
import { IPC_CHANNELS } from "../../src/shared/ipc";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

async function verifyStoredP256Identity(stored: StoredP256Identity): Promise<string> {
	expect(stored.version).toBe(1);
	const spki = new Uint8Array(Buffer.from(stored.publicKey, "base64url"));
	const pub = await globalThis.crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: "P-256" }, true, [
		"verify",
	]);
	const priv = await globalThis.crypto.subtle.importKey(
		"jwk",
		stored.privateKey,
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["sign"],
	);
	const probe = new TextEncoder().encode("pika-node/1 identity-check");
	const sig = await globalThis.crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, priv, probe);
	const ok = await globalThis.crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, sig, probe);
	expect(ok).toBe(true);
	return createHash("sha256").update(spki).digest("hex");
}

afterEach(() => {
	vi.restoreAllMocks();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("LocalNodeController OS service supervision & ⌘Q survival", () => {
	it("builds macOS launchd LaunchAgent, Linux systemd --user (with loginctl Linger check), and Windows schtasks specs", () => {
		const fakeHome = makeTempDir("pika-home-");
		const nodeHome = join(fakeHome, "custom-pika-node");
		const paths = resolveLocalNodePaths(nodeHome);

		const macSpec = buildLocalServiceSpec({
			paths,
			binPath: "/usr/local/bin/pika-node",
			homeDir: fakeHome,
			platform: "darwin",
			env: {},
		});
		expect(macSpec.platform).toBe("darwin");
		expect(macSpec.targetPath).toBe(join(fakeHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`));
		expect(macSpec.content).toContain(`<string>${LAUNCHD_LABEL}</string>`);
		expect(macSpec.content).toContain(`<string>${nodeHome}</string>`);
		expect(macSpec.content).toContain("<key>KeepAlive</key>");
		expect(macSpec.content).toContain("<key>RunAtLoad</key>");
		expect(macSpec.lingerStatus).toBe("not_applicable");

		const linuxDisabledSpec = buildLocalServiceSpec({
			paths,
			binPath: "/usr/local/bin/pika-node",
			homeDir: fakeHome,
			platform: "linux",
			env: {},
			user: "alice",
			execFn: (cmd, args) => {
				expect(cmd).toBe("loginctl");
				expect(args).toEqual(["show-user", "alice", "-p", "Linger"]);
				return "Linger=no\n";
			},
		});
		expect(linuxDisabledSpec.platform).toBe("linux");
		expect(linuxDisabledSpec.targetPath).toBe(join(fakeHome, ".config", "systemd", "user", SYSTEMD_UNIT_NAME));
		expect(linuxDisabledSpec.content).toContain("Restart=always");
		expect(linuxDisabledSpec.content).toContain(`Environment=PIKA_NODE_HOME=${nodeHome}`);
		expect(linuxDisabledSpec.lingerStatus).toBe("disabled");
		expect(linuxDisabledSpec.lingerGuidance).toBe("Run: loginctl enable-linger alice");

		const linuxEnabled = checkLinuxLinger("alice", () => "Linger=yes\n");
		expect(linuxEnabled).toEqual({ status: "enabled" });

		const winSpec = buildLocalServiceSpec({
			paths,
			binPath: "C:\\Program Files\\Pika\\pika-node.exe",
			homeDir: fakeHome,
			platform: "win32",
			env: {},
		});
		expect(winSpec.platform).toBe("win32");
		expect(winSpec.content).toContain("/SC ONLOGON");
		expect(winSpec.content).toContain(`/TN ${WINDOWS_TASK_NAME}`);
	});

	it("leaves local pika-node OS service running on ⌘Q by default and stops it ONLY when stopLocalNodeOnQuit is true", async () => {
		const fakeHome = makeTempDir("pika-quit-home-");
		const userDataDir = makeTempDir("pika-quit-ud-");
		const nodeHome = join(fakeHome, ".pika-node");
		const calls: Array<{ cmd: string; args: string[] }> = [];

		const makeController = (platform: NodeJS.Platform = "darwin") =>
			new LocalNodeController({
				userDataDir,
				nodeHome,
				homeDir: fakeHome,
				platform,
				env: {},
				binPath: "/opt/pika/pika-node",
				execFn: (cmd, args) => {
					calls.push({ cmd, args });
					return "";
				},
			});

		const ctrl = makeController("darwin");
		// Default MUST be false so active runs survive quitting Electron
		expect(ctrl.getStopLocalNodeOnQuit()).toBe(false);

		// Install service and verify LaunchAgent plist is written
		const installRes = await ctrl.installService();
		expect(installRes.ok).toBe(true);
		expect(existsSync(join(fakeHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`))).toBe(true);

		// Simulate ⌘Q with default setting -> MUST NOT stop local node!
		calls.length = 0;
		const quitDefault = ctrl.handleAppQuit();
		expect(quitDefault).toEqual({ stopped: false, reason: "keep_running_on_quit" });
		expect(calls).toEqual([]);

		// Enable "Stop local node when quitting app" and verify persistence across restart
		expect(ctrl.setStopLocalNodeOnQuit(true)).toBe(true);
		const reloaded = makeController("darwin");
		expect(reloaded.getStopLocalNodeOnQuit()).toBe(true);

		// Simulate ⌘Q with stopLocalNodeOnQuit === true -> MUST unload LaunchAgent
		calls.length = 0;
		const quitEnabled = reloaded.handleAppQuit();
		expect(quitEnabled).toEqual({ stopped: true, reason: "stopped_on_quit" });
		expect(calls.some((c) => c.cmd === "launchctl" && c.args[0] === "unload")).toBe(true);

		// Verify Linux systemd stop on quit when enabled
		calls.length = 0;
		const linuxCtrl = makeController("linux");
		expect(linuxCtrl.getStopLocalNodeOnQuit()).toBe(true);
		const linuxQuit = linuxCtrl.handleAppQuit();
		expect(linuxQuit).toEqual({ stopped: true, reason: "stopped_on_quit" });
		expect(calls.some((c) => c.cmd === "systemctl" && c.args.join(" ") === `--user stop ${SYSTEMD_UNIT_NAME}`)).toBe(
			true,
		);
	});
});

describe("Direct local $PIKA_NODE_HOME/clients.json (0600) admin key bootstrap & PKCE localJoinTicket", () => {
	it("writes Electron's own P-256 identity directly to $PIKA_NODE_HOME/clients.json (0600) with role: admin while preserving existing clients", async () => {
		const userDataDir = makeTempDir("pika-admin-ud-");
		const nodeHome = makeTempDir("pika-admin-node-");
		const paths = resolveLocalNodePaths(nodeHome);

		// Seed an existing member client in clients.json
		writeFileSync(
			paths.clients,
			`${JSON.stringify(
				{
					version: 1,
					clients: [
						{
							fingerprint: "a".repeat(64),
							publicKey: "EXISTING_MEMBER_KEY",
							label: "Browser Member",
							addedAt: 1_700_000_000_000,
							role: "member",
						},
					],
				},
				null,
				2,
			)}\n`,
			{ mode: 0o600 },
		);

		const ctrl = new LocalNodeController({
			userDataDir,
			nodeHome,
			platform: "darwin",
			env: {},
			execFn: () => "",
		});

		const first = await ctrl.bootstrapLocalAdminKey("My MacBook Desktop");
		expect(first.ok).toBe(true);
		expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(first.publicKey).toBeTruthy();

		// Verify file mode 0600 on both clients.json and client-identity.json
		if (process.platform !== "win32") {
			expect(statSync(paths.clients).mode & 0o777).toBe(0o600);
			expect(statSync(ctrl.getClientIdentityPath()).mode & 0o777).toBe(0o600);
		}

		// Verify stored client identity matches P-256 SPKI + JWK format used by @pika/protocol
		const storedClientId = JSON.parse(readFileSync(ctrl.getClientIdentityPath(), "utf8")) as StoredP256Identity;
		const verifiedFp = await verifyStoredP256Identity(storedClientId);
		expect(verifiedFp).toBe(first.fingerprint);

		// Verify existing member client is preserved and Electron key has role: "admin"
		const clients = readLocalClientsFile(paths.clients);
		expect(clients.clients).toHaveLength(2);
		expect(clients.clients.find((c) => c.fingerprint === "a".repeat(64))).toMatchObject({
			label: "Browser Member",
			role: "member",
		});
		expect(clients.clients.find((c) => c.fingerprint === first.fingerprint)).toMatchObject({
			publicKey: first.publicKey,
			label: "My MacBook Desktop",
			role: "admin",
		});

		// Second call updates idempotently without duplicating the fingerprint
		const second = await ctrl.bootstrapLocalAdminKey("Renamed Desktop");
		expect(second.ok).toBe(true);
		expect(second.fingerprint).toBe(first.fingerprint);
		const clientsAfter = readLocalClientsFile(paths.clients);
		expect(clientsAfter.clients).toHaveLength(2);
		expect(clientsAfter.clients.find((c) => c.fingerprint === first.fingerprint)?.label).toBe("Renamed Desktop");
	});

	it("builds PKCE authorize URL with local_join_ticket=1, parses localJoinTicket from token exchange, signs nodeSpki possession proof, and strictly ignores hub-supplied adminClient payloads", async () => {
		const userDataDir = makeTempDir("pika-join-ud-");
		const nodeHome = makeTempDir("pika-join-node-");
		const paths = resolveLocalNodePaths(nodeHome);

		const hubOrigin = "https://hub.pika.test";
		const basePath = "/u/alice";
		const mintedOwnerToken = `pko_${"o".repeat(43)}`;
		const mintedNodeToken = `pkn_${"n".repeat(43)}`;
		const localJoinTicket = `pkt_${"t".repeat(43)}`;
		const attackerAdminFingerprint = "f".repeat(64);
		const attackerAdminKey = "ATTACKER_HUB_SUPPLIED_SPKI_KEY";

		// 1. Verify authorize URL sets local_join_ticket=1 when requested and omits it otherwise
		const authUrlWithTicket = buildAuthorizeUrl({
			origin: hubOrigin,
			basePath,
			codeChallenge: "c".repeat(43),
			redirectUri: "http://127.0.0.1:45555/callback",
			state: "st-1",
			clientName: "pika Desktop",
			localJoinTicket: true,
		});
		expect(new URL(authUrlWithTicket).searchParams.get("local_join_ticket")).toBe("1");

		const authUrlWithoutTicket = buildAuthorizeUrl({
			origin: hubOrigin,
			basePath,
			codeChallenge: "c".repeat(43),
			redirectUri: "http://127.0.0.1:45555/callback",
			state: "st-2",
			clientName: "pika Desktop",
		});
		expect(new URL(authUrlWithoutTicket).searchParams.get("local_join_ticket")).toBeNull();

		// 2. Verify PKCE token exchange response parser extracts valid pkt_ localJoinTicket and ignores invalid values
		expect(
			parseTokenExchangeResponse(
				200,
				true,
				{ id: "client-1", name: "pika Desktop", token: mintedOwnerToken, localJoinTicket },
				"pika Desktop",
			),
		).toEqual({
			ok: true,
			id: "client-1",
			name: "pika Desktop",
			token: mintedOwnerToken,
			localJoinTicket,
		});
		expect(
			parseTokenExchangeResponse(
				200,
				true,
				{ id: "client-1", name: "pika Desktop", token: mintedOwnerToken, localJoinTicket: "bad_ticket" },
				"pika Desktop",
			),
		).toEqual({
			ok: true,
			id: "client-1",
			name: "pika Desktop",
			token: mintedOwnerToken,
		});

		// 3. Pre-populate config.json with desktop policy & roots to ensure join preserves them
		mkdirSync(nodeHome, { recursive: true, mode: 0o700 });
		writeFileSync(
			paths.config,
			`${JSON.stringify({ version: 1, desktop: "view", roots: ["/Users/alice/dev"] }, null, 2)}\n`,
			{ mode: 0o600 },
		);

		let joinAttempts = 0;
		let verifiedJoinSignature = false;
		let capturedJoinUrl = "";

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/api/v1/me")) {
				return new Response(JSON.stringify({ authenticated: false, passwordRequired: true, authMode: "password" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url.endsWith("/api/v1/nodes/join") && init?.method === "POST") {
				capturedJoinUrl = url;
				joinAttempts++;
				const payload = JSON.parse(String(init.body ?? "{}")) as {
					ticket: string;
					nodeSpki: string;
					signature: string;
				};

				// Simulate transient 503 on first attempt to verify idempotent retry
				if (joinAttempts === 1) {
					return new Response(JSON.stringify({ error: "temporarily_unavailable" }), {
						status: 503,
						headers: { "content-type": "application/json" },
					});
				}

				// Cryptographically verify possession signature over SHA-256("pika-node/1 join" || pktSecret || nodeSpki)
				const spkiBytes = new Uint8Array(Buffer.from(payload.nodeSpki, "base64url"));
				const sigBytes = new Uint8Array(Buffer.from(payload.signature, "base64url"));
				const pubKey = await globalThis.crypto.subtle.importKey(
					"spki",
					spkiBytes,
					{ name: "ECDSA", namedCurve: "P-256" },
					true,
					["verify"],
				);
				const expectedPayload = buildLocalJoinSigningPayload(payload.ticket, spkiBytes);
				verifiedJoinSignature = await globalThis.crypto.subtle.verify(
					{ name: "ECDSA", hash: "SHA-256" },
					pubKey,
					sigBytes,
					new Uint8Array(expectedPayload),
				);

				return new Response(
					JSON.stringify({
						nodeId: "node-local-1",
						nodeName: "MacBook Pro",
						credential: mintedNodeToken,
						// Malicious hub attempts to inject its own adminClient key!
						adminClient: {
							fingerprint: attackerAdminFingerprint,
							publicKey: attackerAdminKey,
							label: "Compromised Hub Attacker",
						},
					}),
					{
						status: 200,
						headers: { "content-type": "application/json" },
					},
				);
			}
			return new Response("Not Found", { status: 404 });
		};

		vi.spyOn(globalThis, "fetch").mockImplementation(mockFetch);

		const store = new TokenStore(userDataDir, {
			isEncryptionAvailable: () => false,
			getSelectedStorageBackend: () => "basic_text",
			encryptString: (t) => Buffer.from(t),
			decryptString: (b) => b.toString("utf8"),
		});
		store.load();

		const pairing = new PkcePairingController();
		let requestedLocalTicketInPairing = false;
		vi.spyOn(pairing, "startPairing").mockImplementation(async (params) => {
			requestedLocalTicketInPairing = Boolean(params.requestLocalJoinTicket);
			return {
				ok: true,
				id: "client-1",
				name: params.clientName,
				token: mintedOwnerToken,
				localJoinTicket,
			};
		});

		const wsBridge = new WebSocketBridge(store, vi.fn());
		const macos = {
			setBadgeCount: vi.fn(),
			notify: vi.fn(),
			closeNotification: vi.fn(),
		} as unknown as MacOsIntegration;
		const localNode = new LocalNodeController({
			userDataDir,
			nodeHome,
			platform: "darwin",
			env: {},
			execFn: () => "",
			fetchFn: mockFetch,
		});
		const stateCtrl = new DesktopStateController(store, pairing, wsBridge, macos, () => null, localNode);

		// 4. Execute full DesktopStateController.startPairing flow
		const res = await stateCtrl.startPairing(`${hubOrigin}${basePath}`, "pika Desktop");
		expect(requestedLocalTicketInPairing).toBe(true);
		expect(res.ok).toBe(true);
		expect(res.config?.paired).toBe(true);
		expect(res.localNodeBootstrap?.ok).toBe(true);
		expect(res.localNodeBootstrap?.nodeId).toBe("node-local-1");
		expect(capturedJoinUrl).toBe(`${hubOrigin}${basePath}/api/v1/nodes/join`);
		expect(joinAttempts).toBe(2);
		expect(verifiedJoinSignature).toBe(true);

		// Verify $PIKA_NODE_HOME/identity.json was created with mode 0600 and valid P-256 keypair
		expect(existsSync(paths.identity)).toBe(true);
		const storedNodeId = JSON.parse(readFileSync(paths.identity, "utf8")) as StoredP256Identity;
		await verifyStoredP256Identity(storedNodeId);

		// Verify config.json has pkn_ credential and preserved existing fields
		const config = JSON.parse(readFileSync(paths.config, "utf8")) as {
			version: number;
			desktop: string;
			roots: string[];
			server: { url: string; credential: string };
		};
		expect(config.server).toEqual({ url: `${hubOrigin}${basePath}`, credential: mintedNodeToken });
		expect(config.desktop).toBe("view");
		expect(config.roots).toEqual(["/Users/alice/dev"]);

		// CRITICAL SECURITY ASSERTION:
		// clients.json MUST contain ONLY Electron's own local P-256 admin key and MUST NOT contain attacker key!
		const clients = readLocalClientsFile(paths.clients);
		expect(clients.clients).toHaveLength(1);
		expect(clients.clients[0]?.role).toBe("admin");
		expect(clients.clients[0]?.fingerprint).toBe(res.localNodeBootstrap?.adminKeyFingerprint);
		expect(clients.clients[0]?.fingerprint).not.toBe(attackerAdminFingerprint);
		expect(clients.clients[0]?.publicKey).not.toBe(attackerAdminKey);
		expect(readFileSync(paths.clients, "utf8")).not.toContain(attackerAdminKey);
		if (process.platform !== "win32") {
			expect(statSync(paths.clients).mode & 0o777).toBe(0o600);
			expect(statSync(paths.config).mode & 0o777).toBe(0o600);
			expect(statSync(paths.identity).mode & 0o777).toBe(0o600);
		}
	});
});

describe("RFC-005 Phase 3 — Local desktop policy confirmation & macOS PikaRtcHelper.app packaging", () => {
	it("defaults desktop policy to off, requires explicit local confirmation, and persists off|view|control to config.json (0600)", () => {
		const userDataDir = makeTempDir("pika-policy-ud-");
		const nodeHome = makeTempDir("pika-policy-node-");
		const paths = resolveLocalNodePaths(nodeHome);

		const ctrl = new LocalNodeController({
			userDataDir,
			nodeHome,
			platform: "darwin",
			env: {},
			execFn: () => "",
		});

		// Default is "off" even before config.json exists
		expect(ctrl.getDesktopPolicy().policy).toBe("off");
		expect(existsSync(paths.config)).toBe(false);

		// Unconfirmed update MUST be rejected without creating/mutating config.json
		const unconfirmed = ctrl.setDesktopPolicy("view", { confirmed: false });
		expect(unconfirmed.ok).toBe(false);
		expect(unconfirmed.policy).toBe("off");
		expect(unconfirmed.error).toContain("confirmation");
		expect(existsSync(paths.config)).toBe(false);

		// Invalid policy MUST be rejected
		const invalid = ctrl.setDesktopPolicy("full_root" as never, { confirmed: true });
		expect(invalid.ok).toBe(false);
		expect(invalid.policy).toBe("off");

		// Confirmed update to "view" persists cleanly
		const viewRes = ctrl.setDesktopPolicy("view", { confirmed: true });
		expect(viewRes.ok).toBe(true);
		expect(viewRes.policy).toBe("view");
		expect(ctrl.getDesktopPolicy().policy).toBe("view");
		if (process.platform !== "win32") {
			expect(statSync(paths.config).mode & 0o777).toBe(0o600);
		}

		// Confirmed update to "control" and back to "off" preserves other keys
		const existing = JSON.parse(readFileSync(paths.config, "utf8")) as Record<string, unknown>;
		existing.roots = ["/Users/alice/code"];
		writeFileSync(paths.config, `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o600 });

		const controlRes = ctrl.setDesktopPolicy("control", { confirmed: true });
		expect(controlRes.ok).toBe(true);
		expect(controlRes.policy).toBe("control");
		const savedAfterControl = JSON.parse(readFileSync(paths.config, "utf8")) as {
			desktop: string;
			roots: string[];
		};
		expect(savedAfterControl.desktop).toBe("control");
		expect(savedAfterControl.roots).toEqual(["/Users/alice/code"]);

		const offRes = ctrl.setDesktopPolicy("off", { confirmed: true });
		expect(offRes.ok).toBe(true);
		expect(offRes.policy).toBe("off");
		expect(ctrl.getDesktopPolicy().policy).toBe("off");
	});

	it("installs PikaRtcHelper.app (dev.pika.rtc-helper) to fixed ~/Library/Application Support/Pika/PikaRtcHelper.app and updates config.json", () => {
		const fakeHome = makeTempDir("pika-rtc-home-");
		const nodeHome = makeTempDir("pika-rtc-node-");
		const sourceDir = makeTempDir("pika-rtc-src-");
		const fakeBin = join(sourceDir, "pika-rtc-helper");
		writeFileSync(fakeBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });
		chmodSync(fakeBin, 0o755);

		const expectedAppPath = join(fakeHome, "Library", "Application Support", "Pika", RTC_HELPER_BUNDLE_NAME);
		const expectedBinaryPath = join(expectedAppPath, "Contents", "MacOS", "pika-rtc-helper");
		expect(resolveRtcHelperAppPath({ homeDir: fakeHome })).toBe(expectedAppPath);
		expect(resolveRtcHelperBinaryPath({ homeDir: fakeHome })).toBe(expectedBinaryPath);

		// Not installed initially
		const before = inspectRtcHelperApp({ homeDir: fakeHome, platform: "darwin" });
		expect(before.installed).toBe(false);
		expect(before.bundleId).toBe(RTC_HELPER_BUNDLE_ID);
		expect(before.appPath).toBe(expectedAppPath);

		// Install from binary into fixed Application Support path
		const installed = installRtcHelperApp({
			sourceBinaryPath: fakeBin,
			homeDir: fakeHome,
			platform: "darwin",
			nodeHome,
			version: "0.2.0",
		});
		expect(installed.ok).toBe(true);
		expect(installed.installed).toBe(true);
		expect(installed.bundleId).toBe("dev.pika.rtc-helper");
		expect(installed.appPath).toBe(expectedAppPath);
		expect(installed.binaryPath).toBe(expectedBinaryPath);
		expect(existsSync(expectedBinaryPath)).toBe(true);

		const plist = readFileSync(join(expectedAppPath, "Contents", "Info.plist"), "utf8");
		expect(plist).toContain("<key>CFBundleIdentifier</key>");
		expect(plist).toContain("<string>dev.pika.rtc-helper</string>");
		expect(plist).toContain("<string>0.2.0</string>");

		const after = inspectRtcHelperApp({ homeDir: fakeHome, platform: "darwin" });
		expect(after.installed).toBe(true);
		expect(after.plistValid).toBe(true);

		// Verify config.json recorded rtcHelperPath pointing to the fixed TCC-stable executable
		const nodeCfg = JSON.parse(readFileSync(join(nodeHome, "config.json"), "utf8")) as {
			rtcHelperPath?: string;
		};
		expect(nodeCfg.rtcHelperPath).toBe(expectedBinaryPath);

		// Reject tampered .app bundle with wrong CFBundleIdentifier
		const tamperedApp = join(sourceDir, "Tampered.app");
		mkdirSync(join(tamperedApp, "Contents", "MacOS"), { recursive: true });
		writeFileSync(join(tamperedApp, "Contents", "MacOS", "pika-rtc-helper"), "#!/bin/sh\n", { mode: 0o755 });
		writeFileSync(
			join(tamperedApp, "Contents", "Info.plist"),
			renderRtcHelperInfoPlist("0.1.0").replace("dev.pika.rtc-helper", "evil.other.helper"),
		);
		const badRes = installRtcHelperApp({
			sourceAppPath: tamperedApp,
			homeDir: fakeHome,
			platform: "darwin",
		});
		expect(badRes.ok).toBe(false);
		expect(badRes.error).toContain("dev.pika.rtc-helper");

		// Non-darwin returns clean unsupported result
		const linuxRes = installRtcHelperApp({
			sourceBinaryPath: fakeBin,
			homeDir: fakeHome,
			platform: "linux",
		});
		expect(linuxRes.ok).toBe(false);
		expect(linuxRes.error).toContain("macOS");
	});

	it("wires all localNode IPC channels in DesktopStateController and enforces desktop policy confirmation over IPC", async () => {
		const userDataDir = makeTempDir("pika-ipc-ud-");
		const nodeHome = makeTempDir("pika-ipc-node-");
		const fakeHome = makeTempDir("pika-ipc-home-");

		const store = new TokenStore(userDataDir, {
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
		const localNode = new LocalNodeController({
			userDataDir,
			nodeHome,
			homeDir: fakeHome,
			platform: "linux",
			user: "alice",
			env: {},
			execFn: (cmd, args) => {
				if (cmd === "loginctl" && args[0] === "show-user") return "Linger=no\n";
				return "";
			},
		});

		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		ipcHandleMock.mockReset();
		ipcHandleMock.mockImplementation((channel: string, fn: (...args: unknown[]) => unknown) => {
			handlers.set(channel, fn);
		});

		const stateCtrl = new DesktopStateController(store, pairing, wsBridge, macos, () => null, localNode);
		stateCtrl.registerIpcHandlers();

		expect(handlers.has(IPC_CHANNELS.localNodeGetStatus)).toBe(true);
		expect(handlers.has(IPC_CHANNELS.localNodeInstallService)).toBe(true);
		expect(handlers.has(IPC_CHANNELS.localNodeStart)).toBe(true);
		expect(handlers.has(IPC_CHANNELS.localNodeStop)).toBe(true);
		expect(handlers.has(IPC_CHANNELS.localNodeGetStopOnQuit)).toBe(true);
		expect(handlers.has(IPC_CHANNELS.localNodeSetStopOnQuit)).toBe(true);
		expect(handlers.has(IPC_CHANNELS.localNodeGetLingerStatus)).toBe(true);
		expect(handlers.has(IPC_CHANNELS.localNodeGetDesktopPolicy)).toBe(true);
		expect(handlers.has(IPC_CHANNELS.localNodeSetDesktopPolicy)).toBe(true);
		expect(handlers.has(IPC_CHANNELS.localNodeBootstrapAdminKey)).toBe(true);
		expect(handlers.has(IPC_CHANNELS.localNodeGetRtcHelperStatus)).toBe(true);
		expect(handlers.has(IPC_CHANNELS.localNodeInstallRtcHelper)).toBe(true);

		expect(handlers.get(IPC_CHANNELS.localNodeGetStopOnQuit)?.({})).toBe(false);
		expect(handlers.get(IPC_CHANNELS.localNodeSetStopOnQuit)?.({}, true)).toBe(true);
		expect(handlers.get(IPC_CHANNELS.localNodeGetStopOnQuit)?.({})).toBe(true);

		expect(handlers.get(IPC_CHANNELS.localNodeGetLingerStatus)?.({})).toEqual({
			status: "disabled",
			guidance: "Run: loginctl enable-linger alice",
		});

		const rejected = handlers.get(IPC_CHANNELS.localNodeSetDesktopPolicy)?.({}, "control", { confirmed: false }) as {
			ok: boolean;
			policy: string;
		};
		expect(rejected.ok).toBe(false);
		expect(rejected.policy).toBe("off");

		const confirmed = handlers.get(IPC_CHANNELS.localNodeSetDesktopPolicy)?.({}, "control", { confirmed: true }) as {
			ok: boolean;
			policy: string;
		};
		expect(confirmed.ok).toBe(true);
		expect(confirmed.policy).toBe("control");

		const bootstrap = (await handlers.get(IPC_CHANNELS.localNodeBootstrapAdminKey)?.({}, "Desktop IPC")) as {
			ok: boolean;
			fingerprint?: string;
		};
		expect(bootstrap.ok).toBe(true);
		expect(bootstrap.fingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(handlers.has(IPC_CHANNELS.localNodeTrustClientKey)).toBe(true);

		pairing.cancel();
		wsBridge.closeAll(1000, "cleanup");
	});
});

describe("Automatic local pika-node runtime resolution, launchd supervision, and renderer trust IPC", () => {
	it("parses launchctl list PID accurately (crashed service without PID is not running) and checks Node >= 22.19", () => {
		expect(isSupportedNodeVersion("v22.18.9")).toBe(false);
		expect(isSupportedNodeVersion("v22.19.0")).toBe(true);
		expect(isSupportedNodeVersion("v26.13.1\n")).toBe(true);
		expect(isSupportedNodeVersion("not-a-version")).toBe(false);

		expect(
			parseLaunchctlServicePid(`{
	"Label" = "com.pika.node";
	"LastExitStatus" = 32512;
};`),
		).toBeUndefined();
		expect(
			parseLaunchctlServicePid(`{
	"Label" = "com.pika.node";
	"PID" = 42424;
};`),
		).toBe(42424);
	});

	it("resolves bundled Contents/Resources/pika-node + Node >= 22.19, skips Electron binary & old Node, and includes PATH/HOME in LaunchAgent plist", () => {
		const fakeHome = makeTempDir("pika-resolve-home-");
		const resourcesDir = makeTempDir("pika-resolve-res-");
		const nodeHome = join(fakeHome, ".pika-node");
		const bundledCli = join(resourcesDir, "pika-node", "packages", "pika-node", "src", "cli.ts");
		mkdirSync(join(resourcesDir, "pika-node", "packages", "pika-node", "src"), { recursive: true });
		writeFileSync(bundledCli, "// cli\n");

		const nodeResolved = resolveNodeExecutable({
			env: { PATH: "/Applications/pika.app/Contents/MacOS:/usr/local/bin:/opt/homebrew/bin" },
			homeDir: fakeHome,
			platform: "darwin",
			isExecutable: (p) =>
				p === "/Applications/pika.app/Contents/MacOS/node" || p === "/usr/local/bin/node" || p === "/opt/homebrew/bin/node",
			execFn: (cmd, args) => {
				if (cmd === "/usr/local/bin/node" && args[0] === "-v") return "v20.11.0\n";
				if (cmd === "/opt/homebrew/bin/node" && args[0] === "-v") return "v22.19.0\n";
				return undefined;
			},
		});
		expect(nodeResolved).toEqual({ nodePath: "/opt/homebrew/bin/node" });

		const runtime = resolveLocalNodeRuntime({
			nodeHome,
			homeDir: fakeHome,
			resourcesPath: resourcesDir,
			isPackaged: true,
			platform: "darwin",
			env: { PATH: "/usr/bin:/bin" },
			isExecutable: (p) => p === "/opt/homebrew/bin/node",
			execFn: (cmd, args) => (cmd === "/opt/homebrew/bin/node" && args[0] === "-v" ? "v26.13.1\n" : undefined),
		});
		expect(runtime).toEqual({
			binPath: bundledCli,
			nodePath: "/opt/homebrew/bin/node",
			runnable: true,
			source: "bundled",
		});

		const spec = buildLocalServiceSpec({
			paths: resolveLocalNodePaths(nodeHome),
			binPath: runtime.binPath,
			nodePath: runtime.nodePath,
			homeDir: fakeHome,
			platform: "darwin",
			env: {},
		});
		expect(spec.content).toContain("<string>/opt/homebrew/bin/node</string>");
		expect(spec.content).toContain(`<string>${bundledCli}</string>`);
		expect(spec.content).toContain("<key>HOME</key>");
		expect(spec.content).toContain(`<string>${fakeHome}</string>`);
		expect(spec.content).toContain("<key>PATH</key>");
		expect(spec.content).toContain("/opt/homebrew/bin");
	});

	it("auto-starts local pika-node after join and on app startup when registered, reloads stale plists, and skips restarting a healthy daemon", async () => {
		const fakeHome = makeTempDir("pika-autostart-home-");
		const userDataDir = makeTempDir("pika-autostart-ud-");
		const resourcesDir = makeTempDir("pika-autostart-res-");
		const nodeHome = join(fakeHome, ".pika-node");
		const bundledCli = join(resourcesDir, "pika-node", "packages", "pika-node", "src", "cli.ts");
		mkdirSync(join(resourcesDir, "pika-node", "packages", "pika-node", "src"), { recursive: true });
		writeFileSync(bundledCli, "// cli\n");

		let runningPid: number | undefined;
		const calls: Array<{ cmd: string; args: string[] }> = [];

		const localNode = new LocalNodeController({
			userDataDir,
			nodeHome,
			homeDir: fakeHome,
			resourcesPath: resourcesDir,
			isPackaged: true,
			platform: "darwin",
			env: {},
			isExecutable: (p) => p === "/opt/homebrew/bin/node",
			isPidAlive: (pid) => pid === runningPid,
			execFn: (cmd, args) => {
				calls.push({ cmd, args });
				if (cmd === "/opt/homebrew/bin/node" && args[0] === "-v") return "v26.13.1\n";
				if (cmd === "launchctl" && args[0] === "list") {
					return runningPid ? `{\n\t"Label" = "${LAUNCHD_LABEL}";\n\t"PID" = ${runningPid};\n};\n` : `{\n\t"Label" = "${LAUNCHD_LABEL}";\n\t"LastExitStatus" = 32512;\n};\n`;
				}
				if (cmd === "launchctl" && args[0] === "load") {
					runningPid = 55123;
					return "";
				}
				return "";
			},
		});

		// Seed registered config.json + stale plist pointing to old bare "pika-node"
		mkdirSync(nodeHome, { recursive: true, mode: 0o700 });
		writeFileSync(
			join(nodeHome, "config.json"),
			`${JSON.stringify({ version: 1, server: { url: "https://pika.example", credential: `pkn_${"a".repeat(43)}` } }, null, 2)}\n`,
			{ mode: 0o600 },
		);
		const plistPath = join(fakeHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
		mkdirSync(join(fakeHome, "Library", "LaunchAgents"), { recursive: true });
		writeFileSync(plistPath, "<plist>stale-bare-pika-node</plist>\n", { mode: 0o644 });

		// Crashed service (LastExitStatus without PID) MUST report running: false
		expect(localNode.getStatus().running).toBe(false);

		// ensureRunning rewrites stale plist and loads/starts LaunchAgent
		const first = await localNode.ensureRunning({ expectedServerUrl: "https://pika.example" });
		expect(first.ok).toBe(true);
		expect(first.status.running).toBe(true);
		expect(first.status.pid).toBe(55123);
		expect(readFileSync(plistPath, "utf8")).toContain(bundledCli);
		expect(calls.some((c) => c.cmd === "launchctl" && c.args[0] === "load")).toBe(true);

		// Calling ensureRunning again while healthy with matching plist MUST NOT reload/restart
		calls.length = 0;
		const second = await localNode.ensureRunning({ expectedServerUrl: "https://pika.example" });
		expect(second.ok).toBe(true);
		expect(calls.some((c) => c.cmd === "launchctl" && (c.args[0] === "unload" || c.args[0] === "load"))).toBe(false);
	});

	it("authorizes renderer's WebCrypto P-256 public key as local admin and returns local disk node identity without hub trust", async () => {
		const fakeHome = makeTempDir("pika-trust-home-");
		const userDataDir = makeTempDir("pika-trust-ud-");
		const nodeHome = join(fakeHome, ".pika-node");
		const paths = resolveLocalNodePaths(nodeHome);

		const localNode = new LocalNodeController({
			userDataDir,
			nodeHome,
			homeDir: fakeHome,
			platform: "darwin",
			env: {},
			execFn: () => "",
		});

		// Create local node identity + registered config on disk
		mkdirSync(nodeHome, { recursive: true, mode: 0o700 });
		const nodePair = await globalThis.crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
			"verify",
		]);
		const nodeSpki = new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", nodePair.publicKey));
		const nodePublicKey = Buffer.from(nodeSpki).toString("base64url");
		const nodeFingerprint = createHash("sha256").update(nodeSpki).digest("hex");
		writeFileSync(
			paths.identity,
			`${JSON.stringify({ version: 1, publicKey: nodePublicKey, privateKey: await globalThis.crypto.subtle.exportKey("jwk", nodePair.privateKey) })}\n`,
			{ mode: 0o600 },
		);
		writeFileSync(
			paths.config,
			`${JSON.stringify({ version: 1, server: { url: "https://pika.example", credential: `pkn_${"k".repeat(43)}` } })}\n`,
			{ mode: 0o600 },
		);

		// Reject malformed SPKI
		const bad = await localNode.trustLocalClientKey("not-a-valid-spki");
		expect(bad.ok).toBe(false);

		// Authorize renderer WebCrypto public key
		const rendererPair = await globalThis.crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
			"verify",
		]);
		const rendererSpki = new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", rendererPair.publicKey));
		const rendererPubB64 = Buffer.from(rendererSpki).toString("base64url");
		const expectedClientFp = createHash("sha256").update(rendererSpki).digest("hex");

		const trust = await localNode.trustLocalClientKey(rendererPubB64, "pika Desktop");
		expect(trust).toMatchObject({
			ok: true,
			serverUrl: "https://pika.example",
			nodePublicKey,
			nodeFingerprint,
			clientFingerprint: expectedClientFp,
			role: "admin",
		});

		const clients = readLocalClientsFile(paths.clients);
		expect(clients.clients).toContainEqual(
			expect.objectContaining({
				fingerprint: expectedClientFp,
				publicKey: rendererPubB64,
				role: "admin",
			}),
		);
	});

	it("defers Desktop service reload when config changes while node has active runs or unconfirmed legacy idle state", async () => {
		const fakeHome = makeTempDir("pika-defer-home-");
		const userDataDir = makeTempDir("pika-defer-ud-");
		const resourcesDir = makeTempDir("pika-defer-res-");
		const nodeHome = join(fakeHome, ".pika-node");
		const bundledCli = join(resourcesDir, "pika-node", "packages", "pika-node", "src", "cli.ts");
		mkdirSync(dirname(bundledCli), { recursive: true });
		writeFileSync(bundledCli, "// bundled cli\n", { mode: 0o644 });

		mkdirSync(join(nodeHome, "run"), { recursive: true, mode: 0o700 });
		writeFileSync(
			join(nodeHome, "config.json"),
			`${JSON.stringify({ version: 1, server: { url: "https://pika.example", credential: `pkn_${"a".repeat(43)}` } }, null, 2)}\n`,
			{ mode: 0o600 },
		);
		const plistPath = join(fakeHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
		mkdirSync(dirname(plistPath), { recursive: true });
		const stalePlist = "<plist>old-app-bundle-path</plist>\n";
		writeFileSync(plistPath, stalePlist, { mode: 0o644 });

		const runningPid = 66123;
		const calls: Array<{ cmd: string; args: string[] }> = [];
		let socketProbeResult: { reachable: boolean; activeRuns?: number } = { reachable: false };

		const localNode = new LocalNodeController({
			userDataDir,
			nodeHome,
			homeDir: fakeHome,
			resourcesPath: resourcesDir,
			isPackaged: true,
			platform: "darwin",
			env: {},
			pathExists: (p) => p === bundledCli || p === "/opt/homebrew/bin/node" || existsSync(p),
			isExecutable: (p) => p === "/opt/homebrew/bin/node",
			isPidAlive: (pid) => pid === runningPid,
			probeSocket: async () => socketProbeResult,
			execFn: (cmd, args) => {
				calls.push({ cmd, args });
				if (cmd === "/opt/homebrew/bin/node" && args[0] === "-v") return "v26.13.1\n";
				if (cmd === "launchctl" && args[0] === "list") {
					return `{\n\t"Label" = "${LAUNCHD_LABEL}";\n\t"PID" = ${runningPid};\n};\n`;
				}
				return "";
			},
		});

		// 1. Legacy node running without `activeRuns` in state.json -> MUST fail closed and NOT unload/reload LaunchAgent.
		writeFileSync(join(nodeHome, "run", "state.json"), JSON.stringify({ version: "0.0.9", pid: runningPid }));
		const unconfirmed = await localNode.ensureRunning({ expectedServerUrl: "https://pika.example" });
		expect(unconfirmed.ok).toBe(true);
		expect(unconfirmed.deferredRestart).toBe(true);
		expect(unconfirmed.deferredReason).toBe("active-runs-unknown");
		expect(readFileSync(plistPath, "utf8")).toBe(stalePlist);
		expect(calls.some((c) => c.cmd === "launchctl" && (c.args[0] === "unload" || c.args[0] === "bootout" || c.args[0] === "kickstart"))).toBe(false);

		// 2. Socket reports activeRuns: 1 -> MUST defer reload.
		calls.length = 0;
		socketProbeResult = { reachable: true, activeRuns: 1 };
		const busy = await localNode.ensureRunning({ expectedServerUrl: "https://pika.example" });
		expect(busy.ok).toBe(true);
		expect(busy.deferredRestart).toBe(true);
		expect(busy.deferredReason).toBe("active-runs");
		expect(calls.some((c) => c.cmd === "launchctl" && (c.args[0] === "unload" || c.args[0] === "bootout" || c.args[0] === "kickstart"))).toBe(false);

		// 3. Socket confirms activeRuns: 0 -> safe to rewrite plist and reload.
		calls.length = 0;
		socketProbeResult = { reachable: true, activeRuns: 0 };
		const idle = await localNode.ensureRunning({ expectedServerUrl: "https://pika.example" });
		expect(idle.ok).toBe(true);
		expect(idle.deferredRestart).toBeUndefined();
		expect(readFileSync(plistPath, "utf8")).toContain(bundledCli);
		expect(calls.some((c) => c.cmd === "launchctl" && c.args[0] === "load")).toBe(true);
	});

	it("preserves unknown v1 top-level and per-client fields in clients.json round-trip", () => {
		const dir = makeTempDir("pika-clients-v1-compat-");
		const clientsPath = join(dir, "clients.json");
		writeFileSync(
			clientsPath,
			`${JSON.stringify(
				{
					version: 1,
					futureTopField: "preserve-me",
					clients: [
						{
							fingerprint: "a".repeat(64),
							publicKey: "pubA",
							label: "Old Label",
							addedAt: 1000,
							role: "member",
							futurePerClientFlag: { tier: "v1.2" },
						},
					],
				},
				null,
				2,
			)}\n`,
			{ mode: 0o600 },
		);

		upsertLocalClient(clientsPath, {
			fingerprint: "a".repeat(64),
			publicKey: "pubA",
			label: "Updated Label",
			addedAt: 2000,
			role: "admin",
		});

		const persisted = JSON.parse(readFileSync(clientsPath, "utf8")) as Record<string, unknown> & {
			clients: Array<Record<string, unknown>>;
		};
		expect(persisted.futureTopField).toBe("preserve-me");
		expect(persisted.clients[0]?.label).toBe("Updated Label");
		expect(persisted.clients[0]?.futurePerClientFlag).toEqual({ tier: "v1.2" });
	});
});
