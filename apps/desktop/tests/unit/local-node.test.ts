import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

import { buildAuthorizeUrl, parseTokenExchangeResponse } from "../../src/main/auth";
import {
	buildLocalJoinSigningPayload,
	buildLocalServiceSpec,
	checkLinuxLinger,
	isSupportedNodeVersion,
	LAUNCHD_LABEL,
	LocalNodeController,
	parseLaunchctlServicePid,
	parseServiceNodeHome,
	readLocalClientsFile,
	resolveLocalNodePaths,
	resolveLocalNodeRuntime,
	resolveNodeExecutable,
	type StoredP256Identity,
	SYSTEMD_UNIT_NAME,
	upsertLocalClient,
	WINDOWS_TASK_NAME,
} from "../../src/main/localNode";
import {
	inspectRtcHelperApp,
	installRtcHelperApp,
	RTC_HELPER_BUNDLE_ID,
	RTC_HELPER_BUNDLE_NAME,
	renderRtcHelperInfoPlist,
	resolveRtcHelperAppPath,
	resolveRtcHelperBinaryPath,
} from "../../src/main/rtcHelper";
import { IPC_CHANNELS } from "../../src/shared/ipc";
import { createDesktopHarness, createTempDirTracker, generateP256TestIdentity, verifyStoredP256Identity } from "./support";

const { makeTempDir, cleanupTempDirs } = createTempDirTracker();

function seedBundledCli(resourcesDir: string): string {
	const bundledCli = join(resourcesDir, "pika-node", "packages", "pika-node", "src", "cli.ts");
	mkdirSync(dirname(bundledCli), { recursive: true });
	writeFileSync(bundledCli, "// bundled cli\n", { mode: 0o644 });
	return bundledCli;
}

function seedRegisteredConfig(nodeHome: string, url = "https://pika.example", char = "a"): void {
	mkdirSync(nodeHome, { recursive: true, mode: 0o700 });
	writeFileSync(
		join(nodeHome, "config.json"),
		`${JSON.stringify({ version: 1, server: { url, credential: `pkn_${char.repeat(43)}` } }, null, 2)}\n`,
		{ mode: 0o600 },
	);
}

afterEach(() => {
	vi.restoreAllMocks();
	cleanupTempDirs();
});

describe("LocalNodeController OS service supervision & ⌘Q survival", () => {
	it("builds macOS launchd LaunchAgent, Linux systemd --user (with loginctl Linger check), and Windows schtasks specs", () => {
		const fakeHome = makeTempDir("pika-home-");
		const nodeHome = join(fakeHome, "custom-pika-node");
		const paths = resolveLocalNodePaths(nodeHome);

		const macSpec = buildLocalServiceSpec({ paths, binPath: "/usr/local/bin/pika-node", homeDir: fakeHome, platform: "darwin", env: {} });
		expect(macSpec.platform).toBe("darwin");
		expect(macSpec.targetPath).toBe(join(fakeHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`));
		for (const token of [`<string>${LAUNCHD_LABEL}</string>`, `<string>${nodeHome}</string>`, "<key>KeepAlive</key>", "<key>RunAtLoad</key>"]) {
			expect(macSpec.content).toContain(token);
		}
		expect(macSpec.lingerStatus).toBe("not_applicable");

		const linuxSpec = buildLocalServiceSpec({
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
		expect(linuxSpec.platform).toBe("linux");
		expect(linuxSpec.targetPath).toBe(join(fakeHome, ".config", "systemd", "user", SYSTEMD_UNIT_NAME));
		expect(linuxSpec.content).toContain("Restart=always");
		expect(linuxSpec.content).toContain(`Environment=PIKA_NODE_HOME=${nodeHome}`);
		expect(linuxSpec.lingerStatus).toBe("disabled");
		expect(linuxSpec.lingerGuidance).toBe("Run: loginctl enable-linger alice");
		expect(checkLinuxLinger("alice", () => "Linger=yes\n")).toEqual({ status: "enabled" });

		const winSpec = buildLocalServiceSpec({ paths, binPath: "C:\\Program Files\\Pika\\pika-node.exe", homeDir: fakeHome, platform: "win32", env: {} });
		expect(winSpec.platform).toBe("win32");
		expect(winSpec.content).toContain("/SC ONLOGON");
		expect(winSpec.content).toContain(`/TN ${WINDOWS_TASK_NAME}`);
	});

	it("leaves local pika-node OS service running on ⌘Q by default and stops it ONLY when stopLocalNodeOnQuit is true", async () => {
		const fakeHome = makeTempDir("pika-quit-home-");
		const userDataDir = makeTempDir("pika-quit-ud-");
		const nodeHome = join(fakeHome, ".pika-node");
		const calls: Array<{ cmd: string; args: string[] }> = [];
		const makeCtrl = (platform: NodeJS.Platform = "darwin") =>
			new LocalNodeController({
				userDataDir,
				nodeHome,
				homeDir: fakeHome,
				platform,
				env: {},
				binPath: "/opt/pika/pika-node",
				execFn: (cmd, args) => (calls.push({ cmd, args }), ""),
			});

		const ctrl = makeCtrl("darwin");
		expect(ctrl.getStopLocalNodeOnQuit()).toBe(false);
		expect((await ctrl.installService()).ok).toBe(true);
		expect(existsSync(join(fakeHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`))).toBe(true);

		calls.length = 0;
		expect(ctrl.handleAppQuit()).toEqual({ stopped: false, reason: "keep_running_on_quit" });
		expect(calls).toEqual([]);

		expect(ctrl.setStopLocalNodeOnQuit(true)).toBe(true);
		const reloaded = makeCtrl("darwin");
		expect(reloaded.getStopLocalNodeOnQuit()).toBe(true);

		calls.length = 0;
		expect(reloaded.handleAppQuit()).toEqual({ stopped: true, reason: "stopped_on_quit" });
		expect(calls.some((c) => c.cmd === "launchctl" && c.args[0] === "unload")).toBe(true);

		calls.length = 0;
		const linuxCtrl = makeCtrl("linux");
		expect(linuxCtrl.getStopLocalNodeOnQuit()).toBe(true);
		expect(linuxCtrl.handleAppQuit()).toEqual({ stopped: true, reason: "stopped_on_quit" });
		expect(calls.some((c) => c.cmd === "systemctl" && c.args.join(" ") === `--user stop ${SYSTEMD_UNIT_NAME}`)).toBe(true);
	});
});

describe("Direct local $PIKA_NODE_HOME/node.sqlite (0600) admin key bootstrap & PKCE localJoinTicket", () => {
	it("writes Electron's own P-256 identity directly to $PIKA_NODE_HOME/node.sqlite (0600) with role: admin while preserving existing clients", async () => {
		const userDataDir = makeTempDir("pika-admin-ud-");
		const nodeHome = makeTempDir("pika-admin-node-");
		const paths = resolveLocalNodePaths(nodeHome);
		upsertLocalClient(paths.db, {
			fingerprint: "a".repeat(64),
			publicKey: "EXISTING_MEMBER_KEY",
			label: "Browser Member",
			addedAt: 1_700_000_000_000,
			role: "member",
		});

		const ctrl = new LocalNodeController({ userDataDir, nodeHome, platform: "darwin", env: {}, execFn: () => "" });
		const first = await ctrl.bootstrapLocalAdminKey("My MacBook Desktop");
		expect(first.ok).toBe(true);
		expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
		expect(first.publicKey).toBeTruthy();

		if (process.platform !== "win32") {
			expect(statSync(paths.db).mode & 0o777).toBe(0o600);
			expect(statSync(ctrl.getClientIdentityPath()).mode & 0o777).toBe(0o600);
		}
		expect(await verifyStoredP256Identity(JSON.parse(readFileSync(ctrl.getClientIdentityPath(), "utf8")) as StoredP256Identity)).toBe(first.fingerprint);

		const clients = readLocalClientsFile(paths.db);
		expect(clients.clients).toHaveLength(2);
		expect(clients.clients.find((c) => c.fingerprint === "a".repeat(64))).toMatchObject({ label: "Browser Member", role: "member" });
		expect(clients.clients.find((c) => c.fingerprint === first.fingerprint)).toMatchObject({
			publicKey: first.publicKey,
			label: "My MacBook Desktop",
			role: "admin",
		});

		const second = await ctrl.bootstrapLocalAdminKey("Renamed Desktop");
		expect(second.ok).toBe(true);
		expect(second.fingerprint).toBe(first.fingerprint);
		const after = readLocalClientsFile(paths.db);
		expect(after.clients).toHaveLength(2);
		expect(after.clients.find((c) => c.fingerprint === first.fingerprint)?.label).toBe("Renamed Desktop");
	});

	it("builds PKCE authorize URL with local_join_ticket=1, parses localJoinTicket from token exchange, signs nodePublicKey possession proof, and strictly ignores hub-supplied adminClient payloads", async () => {
		const userDataDir = makeTempDir("pika-join-ud-");
		const nodeHome = makeTempDir("pika-join-node-");
		const paths = resolveLocalNodePaths(nodeHome);
		const hubOrigin = "https://hub.pika.test";
		const basePath = "/u/alice";
		const mintedOwnerToken = `pko_${"o".repeat(43)}`;
		const mintedNodeToken = `pkn_${"n".repeat(43)}`;
		const localJoinTicket = `pkt_${"t".repeat(43)}`;
		const attackerAdminFp = "f".repeat(64);
		const attackerAdminKey = "ATTACKER_HUB_SUPPLIED_SPKI_KEY";

		const baseAuthParams = { origin: hubOrigin, basePath, codeChallenge: "c".repeat(43), redirectUri: "http://127.0.0.1:45555/callback", clientName: "pika Desktop" };
		expect(new URL(buildAuthorizeUrl({ ...baseAuthParams, state: "st-1", localJoinTicket: true })).searchParams.get("local_join_ticket")).toBe("1");
		expect(new URL(buildAuthorizeUrl({ ...baseAuthParams, state: "st-2" })).searchParams.get("local_join_ticket")).toBeNull();

		expect(parseTokenExchangeResponse(200, true, { id: "client-1", name: "pika Desktop", token: mintedOwnerToken, localJoinTicket }, "pika Desktop")).toEqual({
			ok: true,
			id: "client-1",
			name: "pika Desktop",
			token: mintedOwnerToken,
			localJoinTicket,
		});
		expect(parseTokenExchangeResponse(200, true, { id: "client-1", name: "pika Desktop", token: mintedOwnerToken, localJoinTicket: "bad_ticket" }, "pika Desktop")).toEqual({
			ok: true,
			id: "client-1",
			name: "pika Desktop",
			token: mintedOwnerToken,
		});

		mkdirSync(nodeHome, { recursive: true, mode: 0o700 });
		writeFileSync(paths.config, `${JSON.stringify({ version: 1, desktop: "view", roots: ["/Users/alice/dev"] }, null, 2)}\n`, { mode: 0o600 });

		let joinAttempts = 0;
		let verifiedJoinSignature = false;
		let capturedJoinUrl = "";
		const jsonResp = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/api/v1/me")) return jsonResp({ authenticated: false, passwordRequired: true, authMode: "password" });
			if (url.endsWith("/api/node/join") && init?.method === "POST") {
				capturedJoinUrl = url;
				if (++joinAttempts === 1) return jsonResp({ error: "temporarily_unavailable" }, 503);
				const payload = JSON.parse(String(init.body ?? "{}")) as { ticket: string; nodePublicKey: string; signature: string };
				const spkiBytes = new Uint8Array(Buffer.from(payload.nodePublicKey, "base64url"));
				const pubKey = await globalThis.crypto.subtle.importKey("spki", spkiBytes, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
				verifiedJoinSignature = await globalThis.crypto.subtle.verify(
					{ name: "ECDSA", hash: "SHA-256" },
					pubKey,
					new Uint8Array(Buffer.from(payload.signature, "base64url")),
					new Uint8Array(buildLocalJoinSigningPayload(payload.ticket, spkiBytes)),
				);
				return jsonResp({
					nodeId: "node-local-1",
					name: "MacBook Pro",
					credential: mintedNodeToken,
					adminClient: { fingerprint: attackerAdminFp, publicKey: attackerAdminKey, label: "Compromised Hub Attacker" },
				});
			}
			return new Response("Not Found", { status: 404 });
		};
		vi.spyOn(globalThis, "fetch").mockImplementation(mockFetch);

		const localNode = new LocalNodeController({ userDataDir, nodeHome, platform: "darwin", env: {}, execFn: () => "", fetchFn: mockFetch });
		const h = createDesktopHarness({ userDataDir, localNode });
		let requestedLocalTicketInPairing = false;
		vi.spyOn(h.pairing, "startPairing").mockImplementation(async (params) => {
			requestedLocalTicketInPairing = Boolean(params.requestLocalJoinTicket);
			return { ok: true, id: "client-1", name: params.clientName, token: mintedOwnerToken, localJoinTicket };
		});

		const res = await h.stateCtrl.startPairing(`${hubOrigin}${basePath}`, "pika Desktop");
		expect(requestedLocalTicketInPairing).toBe(true);
		expect(res).toMatchObject({ ok: true, config: { paired: true }, localNodeBootstrap: { ok: true, nodeId: "node-local-1" } });
		expect(capturedJoinUrl).toBe(`${hubOrigin}${basePath}/api/node/join`);
		expect(joinAttempts).toBe(2);
		expect(verifiedJoinSignature).toBe(true);

		expect(existsSync(paths.identity)).toBe(true);
		await verifyStoredP256Identity(JSON.parse(readFileSync(paths.identity, "utf8")) as StoredP256Identity);

		const config = JSON.parse(readFileSync(paths.config, "utf8")) as { desktop: string; roots: string[]; server: { url: string; credential: string } };
		expect(config.server).toEqual({ url: `${hubOrigin}${basePath}`, credential: mintedNodeToken });
		expect(config.desktop).toBe("view");
		expect(config.roots).toEqual(["/Users/alice/dev"]);

		// node.sqlite clients table MUST contain ONLY Electron's own local P-256 admin key, never attacker's!
		const clients = readLocalClientsFile(paths.db);
		expect(clients.clients).toHaveLength(1);
		expect(clients.clients[0]).toMatchObject({ role: "admin", fingerprint: res.localNodeBootstrap?.adminKeyFingerprint });
		expect(clients.clients[0]?.fingerprint).not.toBe(attackerAdminFp);
		expect(clients.clients[0]?.publicKey).not.toBe(attackerAdminKey);
		expect(JSON.stringify(clients)).not.toContain(attackerAdminKey);
		if (process.platform !== "win32") {
			for (const p of [paths.db, paths.config, paths.identity]) expect(statSync(p).mode & 0o777).toBe(0o600);
		}
		h.cleanup();
	});
});

describe("RFC-005 Phase 3 — Local desktop policy confirmation & macOS PikaRtcHelper.app packaging", () => {
	it("defaults desktop policy to off, requires explicit local confirmation, and persists off|view|control to config.json (0600)", async () => {
		const userDataDir = makeTempDir("pika-policy-ud-");
		const nodeHome = makeTempDir("pika-policy-node-");
		const paths = resolveLocalNodePaths(nodeHome);
		const ctrl = new LocalNodeController({ userDataDir, nodeHome, platform: "darwin", env: {}, execFn: () => "" });

		expect((await ctrl.getDesktopPolicy()).policy).toBe("off");
		expect(existsSync(paths.config)).toBe(false);

		const unconfirmed = await ctrl.setDesktopPolicy("view", { confirmed: false });
		expect(unconfirmed).toMatchObject({ ok: false, policy: "off" });
		expect(unconfirmed.error).toContain("confirmation");
		expect(existsSync(paths.config)).toBe(false);

		expect(await ctrl.setDesktopPolicy("full_root" as never, { confirmed: true })).toMatchObject({ ok: false, policy: "off" });

		expect(await ctrl.setDesktopPolicy("view", { confirmed: true })).toMatchObject({ ok: true, policy: "view" });
		expect((await ctrl.getDesktopPolicy()).policy).toBe("view");
		if (process.platform !== "win32") expect(statSync(paths.config).mode & 0o777).toBe(0o600);

		const existing = JSON.parse(readFileSync(paths.config, "utf8")) as Record<string, unknown>;
		writeFileSync(paths.config, `${JSON.stringify({ ...existing, roots: ["/Users/alice/code"] }, null, 2)}\n`, { mode: 0o600 });

		expect(await ctrl.setDesktopPolicy("control", { confirmed: true })).toMatchObject({ ok: true, policy: "control" });
		expect(JSON.parse(readFileSync(paths.config, "utf8"))).toMatchObject({ desktop: "control", roots: ["/Users/alice/code"] });

		expect(await ctrl.setDesktopPolicy("off", { confirmed: true })).toMatchObject({ ok: true, policy: "off" });
		expect((await ctrl.getDesktopPolicy()).policy).toBe("off");
	});

	it("installs PikaRtcHelper.app (dev.pika.rtc-helper) to fixed ~/Library/Application Support/Pika/PikaRtcHelper.app and updates config.json", async () => {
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
		expect(await inspectRtcHelperApp({ homeDir: fakeHome, platform: "darwin" })).toMatchObject({
			installed: false,
			bundleId: RTC_HELPER_BUNDLE_ID,
			appPath: expectedAppPath,
		});

		const installed = await installRtcHelperApp({ sourceBinaryPath: fakeBin, homeDir: fakeHome, platform: "darwin", nodeHome, version: "0.2.0" });
		expect(installed).toMatchObject({ ok: true, installed: true, bundleId: "dev.pika.rtc-helper", appPath: expectedAppPath, binaryPath: expectedBinaryPath });
		expect(existsSync(expectedBinaryPath)).toBe(true);

		const plist = readFileSync(join(expectedAppPath, "Contents", "Info.plist"), "utf8");
		for (const token of ["<key>CFBundleIdentifier</key>", "<string>dev.pika.rtc-helper</string>", "<string>0.2.0</string>"]) {
			expect(plist).toContain(token);
		}
		expect(await inspectRtcHelperApp({ homeDir: fakeHome, platform: "darwin" })).toMatchObject({ installed: true, plistValid: true });
		expect((JSON.parse(readFileSync(join(nodeHome, "config.json"), "utf8")) as { rtcHelperPath?: string }).rtcHelperPath).toBe(expectedBinaryPath);

		const tamperedApp = join(sourceDir, "Tampered.app");
		mkdirSync(join(tamperedApp, "Contents", "MacOS"), { recursive: true });
		writeFileSync(join(tamperedApp, "Contents", "MacOS", "pika-rtc-helper"), "#!/bin/sh\n", { mode: 0o755 });
		writeFileSync(join(tamperedApp, "Contents", "Info.plist"), renderRtcHelperInfoPlist("0.1.0").replace("dev.pika.rtc-helper", "evil.other.helper"));
		const badRes = await installRtcHelperApp({ sourceAppPath: tamperedApp, homeDir: fakeHome, platform: "darwin" });
		expect(badRes.ok).toBe(false);
		expect(badRes.error).toContain("dev.pika.rtc-helper");

		const linuxRes = await installRtcHelperApp({ sourceBinaryPath: fakeBin, homeDir: fakeHome, platform: "linux" });
		expect(linuxRes.ok).toBe(false);
		expect(linuxRes.error).toContain("macOS");
	});

	it("wires all localNode IPC channels in DesktopStateController and enforces desktop policy confirmation over IPC", async () => {
		const userDataDir = makeTempDir("pika-ipc-ud-");
		const localNode = new LocalNodeController({
			userDataDir,
			nodeHome: makeTempDir("pika-ipc-node-"),
			homeDir: makeTempDir("pika-ipc-home-"),
			platform: "linux",
			user: "alice",
			env: {},
			execFn: (cmd, args) => (cmd === "loginctl" && args[0] === "show-user" ? "Linger=no\n" : ""),
		});

		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		ipcHandleMock.mockReset();
		ipcHandleMock.mockImplementation((ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn));

		const h = createDesktopHarness({ userDataDir, localNode });
		h.stateCtrl.registerIpcHandlers();

		for (const ch of [
			IPC_CHANNELS.localNodeGetStatus,
			IPC_CHANNELS.localNodeInstallService,
			IPC_CHANNELS.localNodeStart,
			IPC_CHANNELS.localNodeStop,
			IPC_CHANNELS.localNodeGetStopOnQuit,
			IPC_CHANNELS.localNodeSetStopOnQuit,
			IPC_CHANNELS.localNodeGetLingerStatus,
			IPC_CHANNELS.localNodeGetDesktopPolicy,
			IPC_CHANNELS.localNodeSetDesktopPolicy,
			IPC_CHANNELS.localNodeBootstrapAdminKey,
			IPC_CHANNELS.localNodeTrustClientKey,
			IPC_CHANNELS.localNodeGetRtcHelperStatus,
			IPC_CHANNELS.localNodeInstallRtcHelper,
		]) {
			expect(handlers.has(ch)).toBe(true);
		}

		expect(handlers.get(IPC_CHANNELS.localNodeGetStopOnQuit)?.({})).toBe(false);
		expect(handlers.get(IPC_CHANNELS.localNodeSetStopOnQuit)?.({}, true)).toBe(true);
		expect(handlers.get(IPC_CHANNELS.localNodeGetStopOnQuit)?.({})).toBe(true);
		expect(await handlers.get(IPC_CHANNELS.localNodeGetLingerStatus)?.({})).toEqual({ status: "disabled", guidance: "Run: loginctl enable-linger alice" });
		expect(await handlers.get(IPC_CHANNELS.localNodeSetDesktopPolicy)?.({}, "control", { confirmed: false })).toMatchObject({ ok: false, policy: "off" });
		expect(await handlers.get(IPC_CHANNELS.localNodeSetDesktopPolicy)?.({}, "control", { confirmed: true })).toMatchObject({ ok: true, policy: "control" });

		const bootstrap = (await handlers.get(IPC_CHANNELS.localNodeBootstrapAdminKey)?.({}, "Desktop IPC")) as { ok: boolean; fingerprint?: string };
		expect(bootstrap.ok).toBe(true);
		expect(bootstrap.fingerprint).toMatch(/^[0-9a-f]{64}$/);
		h.cleanup();
	});
});

describe("Automatic local pika-node runtime resolution, launchd supervision, and renderer trust IPC", () => {
	it.each([
		["v22.18.9", false],
		["v22.19.0", true],
		["v26.13.1\n", true],
		["not-a-version", false],
	])("isSupportedNodeVersion(%j) -> %s", (raw, expected) => {
		expect(isSupportedNodeVersion(raw)).toBe(expected);
	});

	it.each([
		['{\n\t"Label" = "com.pika.node";\n\t"LastExitStatus" = 32512;\n};', undefined],
		['{\n\t"Label" = "com.pika.node";\n\t"PID" = 42424;\n};', 42424],
	])("parseLaunchctlServicePid handles crashed vs running service", (out, expected) => {
		expect(parseLaunchctlServicePid(out)).toBe(expected);
	});

	it("resolves bundled Contents/Resources/pika-node + Node >= 22.19, skips Electron binary & old Node, and includes PATH/HOME in LaunchAgent plist", async () => {
		const fakeHome = makeTempDir("pika-resolve-home-");
		const resourcesDir = makeTempDir("pika-resolve-res-");
		const nodeHome = join(fakeHome, ".pika-node");
		const bundledCli = seedBundledCli(resourcesDir);

		expect(
			await resolveNodeExecutable({
				env: { PATH: "/Applications/pika.app/Contents/MacOS:/usr/local/bin:/opt/homebrew/bin" },
				homeDir: fakeHome,
				platform: "darwin",
				isExecutable: (p) => ["/Applications/pika.app/Contents/MacOS/node", "/usr/local/bin/node", "/opt/homebrew/bin/node"].includes(p),
				execFn: (cmd, args) => (args[0] === "-v" ? (cmd === "/usr/local/bin/node" ? "v20.11.0\n" : cmd === "/opt/homebrew/bin/node" ? "v22.19.0\n" : undefined) : undefined),
			}),
		).toEqual({ nodePath: "/opt/homebrew/bin/node" });

		const runtime = await resolveLocalNodeRuntime({
			nodeHome,
			homeDir: fakeHome,
			resourcesPath: resourcesDir,
			isPackaged: true,
			platform: "darwin",
			env: { PATH: "/usr/bin:/bin" },
			isExecutable: (p) => p === "/opt/homebrew/bin/node",
			execFn: (cmd, args) => (cmd === "/opt/homebrew/bin/node" && args[0] === "-v" ? "v26.13.1\n" : undefined),
		});
		expect(runtime).toEqual({ binPath: bundledCli, nodePath: "/opt/homebrew/bin/node", runnable: true, source: "bundled" });

		const spec = buildLocalServiceSpec({ paths: resolveLocalNodePaths(nodeHome), binPath: runtime.binPath, nodePath: runtime.nodePath, homeDir: fakeHome, platform: "darwin", env: {} });
		for (const token of ["<string>/opt/homebrew/bin/node</string>", `<string>${bundledCli}</string>`, "<key>HOME</key>", `<string>${fakeHome}</string>`, "<key>PATH</key>", "/opt/homebrew/bin"]) {
			expect(spec.content).toContain(token);
		}
	});

	it("auto-starts local pika-node after join and on app startup when registered, reloads stale plists, and skips restarting a healthy daemon", async () => {
		const fakeHome = makeTempDir("pika-autostart-home-");
		const userDataDir = makeTempDir("pika-autostart-ud-");
		const resourcesDir = makeTempDir("pika-autostart-res-");
		const nodeHome = join(fakeHome, ".pika-node");
		const bundledCli = seedBundledCli(resourcesDir);
		seedRegisteredConfig(nodeHome);

		const plistPath = join(fakeHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
		mkdirSync(dirname(plistPath), { recursive: true });
		writeFileSync(plistPath, "<plist>stale-bare-pika-node</plist>\n", { mode: 0o644 });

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
				if (cmd === "launchctl" && args[0] === "load") runningPid = 55123;
				return "";
			},
		});

		expect((await localNode.getStatus()).running).toBe(false);
		const first = await localNode.ensureRunning({ expectedServerUrl: "https://pika.example" });
		expect(first).toMatchObject({ ok: true, status: { running: true, pid: 55123 } });
		expect(readFileSync(plistPath, "utf8")).toContain(bundledCli);
		expect(calls.some((c) => c.cmd === "launchctl" && c.args[0] === "load")).toBe(true);

		calls.length = 0;
		expect((await localNode.ensureRunning({ expectedServerUrl: "https://pika.example" })).ok).toBe(true);
		expect(calls.some((c) => c.cmd === "launchctl" && (c.args[0] === "unload" || c.args[0] === "load"))).toBe(false);
	});

	it("authorizes renderer's WebCrypto P-256 public key as local admin and returns local disk node identity without hub trust", async () => {
		const fakeHome = makeTempDir("pika-trust-home-");
		const userDataDir = makeTempDir("pika-trust-ud-");
		const nodeHome = join(fakeHome, ".pika-node");
		const paths = resolveLocalNodePaths(nodeHome);
		const localNode = new LocalNodeController({ userDataDir, nodeHome, homeDir: fakeHome, platform: "darwin", env: {}, execFn: () => "" });

		seedRegisteredConfig(nodeHome, "https://pika.example", "k");
		const nodeId = await generateP256TestIdentity();
		writeFileSync(paths.identity, `${JSON.stringify({ version: 1, publicKey: nodeId.publicKey, privateKey: nodeId.privateKey })}\n`, { mode: 0o600 });

		expect((await localNode.trustLocalClientKey("not-a-valid-spki")).ok).toBe(false);

		const rendererId = await generateP256TestIdentity();
		expect(await localNode.trustLocalClientKey(rendererId.publicKey, "pika Desktop")).toMatchObject({
			ok: true,
			serverUrl: "https://pika.example",
			nodePublicKey: nodeId.publicKey,
			nodeFingerprint: nodeId.fingerprint,
			clientFingerprint: rendererId.fingerprint,
			role: "admin",
		});
		expect(readLocalClientsFile(paths.db).clients).toContainEqual(
			expect.objectContaining({ fingerprint: rendererId.fingerprint, publicKey: rendererId.publicKey, role: "admin" }),
		);
	});

	it("defers Desktop service reload when config changes while node has active runs", async () => {
		const fakeHome = makeTempDir("pika-defer-home-");
		const userDataDir = makeTempDir("pika-defer-ud-");
		const resourcesDir = makeTempDir("pika-defer-res-");
		const nodeHome = join(fakeHome, ".pika-node");
		const bundledCli = seedBundledCli(resourcesDir);
		seedRegisteredConfig(nodeHome);
		mkdirSync(join(nodeHome, "run"), { recursive: true, mode: 0o700 });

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
				if (cmd === "launchctl" && args[0] === "list") return `{\n\t"Label" = "${LAUNCHD_LABEL}";\n\t"PID" = ${runningPid};\n};\n`;
				return "";
			},
		});

		const statePath = join(nodeHome, "run", "state.json");
		const hasDisruptiveLaunchctl = () =>
			calls.some((c) => c.cmd === "launchctl" && ["unload", "bootout", "kickstart"].includes(c.args[0] ?? ""));

		const deferCases: Array<{
			state?: string | Record<string, unknown>;
			probe: { reachable: boolean; activeRuns?: number };
			expectedReason: "active-runs" | "unconfirmed-idle";
		}> = [
			// Fail closed when socket is unreachable and state.json is missing, corrupt, or has a stale PID
			{ probe: { reachable: false }, expectedReason: "unconfirmed-idle" },
			{ state: "{not-json", probe: { reachable: false }, expectedReason: "unconfirmed-idle" },
			{ state: { version: "0.3.0", buildNumber: 3, pid: runningPid + 999, activeRuns: 0 }, probe: { reachable: false }, expectedReason: "unconfirmed-idle" },
			// Fail closed when welcome omits activeRuns
			{ probe: { reachable: true }, expectedReason: "unconfirmed-idle" },
			// Defer on active runs from matching state.json or live socket welcome
			{ state: { version: "0.3.0", buildNumber: 3, pid: runningPid, activeRuns: 2 }, probe: { reachable: false }, expectedReason: "active-runs" },
			{ state: { version: "0.3.0", buildNumber: 3, pid: runningPid, activeRuns: 0 }, probe: { reachable: true, activeRuns: 1 }, expectedReason: "active-runs" },
		];

		for (const c of deferCases) {
			calls.length = 0;
			if (c.state !== undefined) writeFileSync(statePath, typeof c.state === "string" ? c.state : JSON.stringify(c.state));
			socketProbeResult = c.probe;
			expect(await localNode.ensureRunning({ expectedServerUrl: "https://pika.example" })).toMatchObject({
				ok: true,
				deferredRestart: true,
				deferredReason: c.expectedReason,
			});
			expect(readFileSync(plistPath, "utf8")).toBe(stalePlist);
			expect(hasDisruptiveLaunchctl()).toBe(false);
		}

		calls.length = 0;
		socketProbeResult = { reachable: true, activeRuns: 0 };
		const idle = await localNode.ensureRunning({ expectedServerUrl: "https://pika.example" });
		expect(idle.ok).toBe(true);
		expect(idle.deferredRestart).toBeUndefined();
		expect(readFileSync(plistPath, "utf8")).toContain(bundledCli);
		expect(calls.some((c) => c.cmd === "launchctl" && c.args[0] === "load")).toBe(true);
	});

	it("preserves unknown per-client fields in node.sqlite clients table round-trip", () => {
		const dbPath = join(makeTempDir("pika-clients-v1-compat-"), "node.sqlite");
		upsertLocalClient(dbPath, {
			fingerprint: "a".repeat(64),
			publicKey: "pubA",
			label: "Old Label",
			addedAt: 1000,
			role: "member",
			futurePerClientFlag: { tier: "v1.2" },
		} as never);

		upsertLocalClient(dbPath, { fingerprint: "a".repeat(64), publicKey: "pubA", label: "Updated Label", addedAt: 2000, role: "admin" });
		const persisted = readLocalClientsFile(dbPath).clients as unknown as Array<Record<string, unknown>>;
		expect(persisted[0]?.label).toBe("Updated Label");
		expect(persisted[0]?.role).toBe("admin");
		expect(persisted[0]?.futurePerClientFlag).toEqual({ tier: "v1.2" });
	});

	it("surfaces daemon version and server link diagnostics from run/state.json when PID matches", async () => {
		const fakeHome = makeTempDir("pika-state-home-");
		const userDataDir = makeTempDir("pika-state-ud-");
		const nodeHome = join(fakeHome, ".pika-node");
		seedRegisteredConfig(nodeHome, "https://pika-dev.example");
		mkdirSync(join(nodeHome, "run"), { recursive: true, mode: 0o700 });

		const livePid = 77123;
		let running = true;
		writeFileSync(join(nodeHome, "run", "daemon.pid"), `${livePid}\n`);
		writeFileSync(
			join(nodeHome, "run", "state.json"),
			JSON.stringify({
				version: "0.3.0",
				buildNumber: 3,
				pid: livePid,
				link: {
					state: "offline",
					url: "wss://pika-dev.example/api/node/ws",
					error: "HTTP 404",
					since: 1700000000000,
				},
			}),
		);

		const localNode = new LocalNodeController({
			userDataDir,
			nodeHome,
			homeDir: fakeHome,
			platform: "darwin",
			env: {},
			isPidAlive: (pid) => running && pid === livePid,
			execFn: () => "",
		});

		expect(await localNode.getStatus(true)).toMatchObject({
			running: true,
			pid: livePid,
			daemonVersion: "0.3.0",
			daemonBuildNumber: 3,
			linkState: "offline",
			linkUrl: "wss://pika-dev.example/api/node/ws",
			linkError: "HTTP 404",
			linkSince: 1700000000000,
		});

		// Ignore stale state.json from another PID
		writeFileSync(
			join(nodeHome, "run", "state.json"),
			JSON.stringify({ version: "0.2.0", pid: livePid + 1, link: { state: "offline", error: "stale" } }),
		);
		const staleStatus = await localNode.getStatus(true);
		expect(staleStatus.linkError).toBeUndefined();
		expect(staleStatus.daemonVersion).toBeUndefined();

		// Omit daemon link diagnostics when daemon is stopped
		running = false;
		writeFileSync(
			join(nodeHome, "run", "state.json"),
			JSON.stringify({ version: "0.3.0", pid: livePid, link: { state: "offline", error: "HTTP 404" } }),
		);
		const stoppedStatus = await localNode.getStatus(true);
		expect(stoppedStatus.running).toBe(false);
		expect(stoppedStatus.linkError).toBeUndefined();
	});

	it("negative-caches non-runnable runtime probes within TTL, bypasses cache on explicit start/installService, and eliminates duplicate launchctl list spawns", async () => {
		const fakeHome = makeTempDir("pika-negcache-home-");
		const userDataDir = makeTempDir("pika-negcache-ud-");
		const resourcesDir = makeTempDir("pika-negcache-res-");
		const nodeHome = join(fakeHome, ".pika-node");
		seedBundledCli(resourcesDir);

		let nowMs = 1_000_000;
		let shellProbes = 0;
		let launchctlListCalls = 0;
		let nodeInstalled = false;

		const localNode = new LocalNodeController({
			userDataDir,
			nodeHome,
			homeDir: fakeHome,
			resourcesPath: resourcesDir,
			isPackaged: true,
			platform: "darwin",
			env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
			now: () => nowMs,
			runtimeNegativeCacheTtlMs: 45_000,
			statusCacheTtlMs: 1_500,
			isExecutable: (p) => nodeInstalled && p === "/opt/homebrew/bin/node",
			execFn: async (cmd, args) => {
				if (cmd === "/bin/zsh") {
					shellProbes++;
					return "";
				}
				if (cmd === "/opt/homebrew/bin/node" && args[0] === "-v") return nodeInstalled ? "v22.20.0\n" : undefined;
				if (cmd === "launchctl" && args[0] === "list") {
					launchctlListCalls++;
					return `{\n\t"Label" = "${LAUNCHD_LABEL}";\n\t"LastExitStatus" = 1;\n};\n`;
				}
				return "";
			},
		});

		// First getStatus runs shell probe once and launchctl list strictly ONCE (no duplicate).
		const s1 = await localNode.getStatus();
		expect(s1.running).toBe(false);
		expect(s1.startError).toContain("Node.js");
		expect(shellProbes).toBe(1);
		expect(launchctlListCalls).toBe(1);

		// Within statusCacheTtlMs (1.5s), repeated getStatus() hits single-flight status cache (0 extra probes).
		nowMs += 500;
		await localNode.getStatus();
		expect(shellProbes).toBe(1);
		expect(launchctlListCalls).toBe(1);

		// After statusCacheTtlMs expires (3s poll) but within negative cache TTL (45s):
		// launchctl list runs once, login shell probe is NOT re-run!
		nowMs += 3_000;
		await localNode.getStatus();
		expect(shellProbes).toBe(1);
		expect(launchctlListCalls).toBe(2);

		// Explicit start() bypasses negative cache immediately when user installs Node.js.
		nodeInstalled = true;
		const startRes = await localNode.start();
		expect(startRes.ok).toBe(true);
		expect(startRes.status.nodePath).toBe("/opt/homebrew/bin/node");
		expect(shellProbes).toBe(1);

		// Verify TTL expiry also re-probes when negative cache expires.
		const localNode2 = new LocalNodeController({
			userDataDir,
			nodeHome,
			homeDir: fakeHome,
			resourcesPath: resourcesDir,
			isPackaged: true,
			platform: "darwin",
			env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
			now: () => nowMs,
			runtimeNegativeCacheTtlMs: 30_000,
			statusCacheTtlMs: 0,
			isExecutable: () => false,
			execFn: async (cmd) => {
				if (cmd === "/bin/zsh") shellProbes++;
				return undefined;
			},
		});
		const before = shellProbes;
		await localNode2.resolveRuntime();
		nowMs += 10_000;
		await localNode2.resolveRuntime();
		expect(shellProbes - before).toBe(1);
		nowMs += 25_000;
		await localNode2.resolveRuntime();
		expect(shellProbes - before).toBe(2);
	});

	it("coalesces concurrent getStatus() calls, caches linger & rtcHelper, serializes lifecycle ops, resolves runtime once in ensureRunning->installService, and rotates daemon.log", async () => {
		const fakeHome = makeTempDir("pika-mutex-home-");
		const userDataDir = makeTempDir("pika-mutex-ud-");
		const resourcesDir = makeTempDir("pika-mutex-res-");
		const nodeHome = join(fakeHome, ".pika-node");
		seedBundledCli(resourcesDir);
		seedRegisteredConfig(nodeHome);

		// Seed oversized daemon.log to verify rotation before service start/reload.
		const daemonLogPath = join(nodeHome, "daemon.log");
		writeFileSync(daemonLogPath, "x".repeat(2048));

		let nowMs = 2_000_000;
		let nodeVersionChecks = 0;
		let launchctlListCalls = 0;
		let activeLifecycle = 0;
		let maxConcurrentLifecycle = 0;

		const localNode = new LocalNodeController({
			userDataDir,
			nodeHome,
			homeDir: fakeHome,
			resourcesPath: resourcesDir,
			isPackaged: true,
			platform: "darwin",
			env: {},
			now: () => nowMs,
			statusCacheTtlMs: 1_500,
			daemonLogMaxBytes: 1024,
			isExecutable: (p) => p === "/opt/homebrew/bin/node",
			execFn: async (cmd, args) => {
				if (cmd === "/opt/homebrew/bin/node" && args[0] === "-v") {
					nodeVersionChecks++;
					await new Promise((r) => setTimeout(r, 10));
					return "v22.20.0\n";
				}
				if (cmd === "launchctl" && args[0] === "list") {
					launchctlListCalls++;
					await new Promise((r) => setTimeout(r, 15));
					return `{\n\t"Label" = "${LAUNCHD_LABEL}";\n\t"LastExitStatus" = 1;\n};\n`;
				}
				if (cmd === "launchctl" && (args[0] === "load" || args[0] === "unload")) {
					activeLifecycle++;
					maxConcurrentLifecycle = Math.max(maxConcurrentLifecycle, activeLifecycle);
					await new Promise((r) => setTimeout(r, 20));
					activeLifecycle--;
				}
				return "";
			},
		});

		// Concurrent getStatus() calls coalesce into 1 single-flight execution.
		const [a, b, c] = await Promise.all([localNode.getStatus(), localNode.getStatus(), localNode.getStatus()]);
		expect(a).toEqual(b);
		expect(b).toEqual(c);
		expect(launchctlListCalls).toBe(1);
		expect(nodeVersionChecks).toBe(1);

		// ensureRunning() resolves runtime ONCE and reuses it inside installService (not twice!).
		nodeVersionChecks = 0;
		const ensureRes = await localNode.ensureRunning({ expectedServerUrl: "https://pika.example" });
		expect(ensureRes.ok).toBe(true);
		expect(nodeVersionChecks).toBe(1);

		// daemon.log (>1024 bytes) was rotated to daemon.log.1.
		expect(existsSync(`${daemonLogPath}.1`)).toBe(true);
		expect(statSync(`${daemonLogPath}.1`).size).toBe(2048);
		expect(existsSync(daemonLogPath)).toBe(false);

		// Concurrent lifecycle ops serialize cleanly without overlapping launchctl mutations.
		await Promise.all([localNode.start(), localNode.stop(), localNode.installService()]);
		expect(maxConcurrentLifecycle).toBe(1);

		// Linux linger caching skips redundant loginctl spawns within TTL.
		let loginctlCalls = 0;
		const linuxCtrl = new LocalNodeController({
			userDataDir,
			nodeHome,
			homeDir: fakeHome,
			platform: "linux",
			user: "alice",
			env: {},
			now: () => nowMs,
			lingerCacheTtlMs: 30_000,
			execFn: async (cmd) => {
				if (cmd === "loginctl") {
					loginctlCalls++;
					return "Linger=yes\n";
				}
				return "";
			},
		});
		expect(await linuxCtrl.getLingerStatus()).toEqual({ status: "enabled" });
		nowMs += 5_000;
		expect(await linuxCtrl.getLingerStatus()).toEqual({ status: "enabled" });
		expect(loginctlCalls).toBe(1);
		nowMs += 30_000;
		expect(await linuxCtrl.getLingerStatus()).toEqual({ status: "enabled" });
		expect(loginctlCalls).toBe(2);
	});

	it("parses PIKA_NODE_HOME from launchd plist and systemd unit files and isolates OS service status/stop/join by PIKA_NODE_HOME", async () => {
		const fakeHome = makeTempDir("pika-own-home-");
		const realNodeHome = join(fakeHome, ".pika-node");
		const isolatedUserData = makeTempDir("pika-own-ud-");
		const isolatedNodeHome = join(isolatedUserData, "pika-node");
		const serverUrl = "https://pika-dev.example";

		// 1. Round-trip parseServiceNodeHome for darwin XML (escaped chars) and linux (plain & quoted spaces).
		const darwinSpec = buildLocalServiceSpec({
			paths: resolveLocalNodePaths(join(fakeHome, "A & B", ".pika-node")),
			binPath: "/opt/pika/pika-node",
			homeDir: fakeHome,
			platform: "darwin",
		});
		expect(parseServiceNodeHome(darwinSpec.content, "darwin")).toBe(join(fakeHome, "A & B", ".pika-node"));

		const linuxPlain = buildLocalServiceSpec({
			paths: resolveLocalNodePaths("/home/alice/.pika-node"),
			binPath: "/opt/pika/pika-node",
			homeDir: "/home/alice",
			platform: "linux",
		});
		expect(parseServiceNodeHome(linuxPlain.content, "linux")).toBe("/home/alice/.pika-node");

		const linuxSpaced = buildLocalServiceSpec({
			paths: resolveLocalNodePaths("/home/alice/My Nodes/.pika-node"),
			binPath: "/opt/pika/pika-node",
			homeDir: "/home/alice",
			platform: "linux",
		});
		expect(parseServiceNodeHome(linuxSpaced.content, "linux")).toBe("/home/alice/My Nodes/.pika-node");

		// 2. Seed a real registered ~/.pika-node + installed com.pika.node plist pointing to ~/.pika-node.
		seedRegisteredConfig(realNodeHome, serverUrl, "r");
		const realPlistSpec = buildLocalServiceSpec({
			paths: resolveLocalNodePaths(realNodeHome),
			binPath: "/opt/pika/pika-node",
			homeDir: fakeHome,
			platform: "darwin",
		});
		mkdirSync(dirname(realPlistSpec.targetPath!), { recursive: true });
		writeFileSync(realPlistSpec.targetPath!, realPlistSpec.content);

		const execCalls: Array<{ cmd: string; args: string[] }> = [];
		const fetchCalls: string[] = [];
		const mockFetch: typeof fetch = async (input) => {
			fetchCalls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
			return new Response(
				JSON.stringify({
					nodeId: "node-other-server",
					name: "Isolated Node",
					credential: `pkn_${"x".repeat(43)}`,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};

		const isolatedCtrl = new LocalNodeController({
			userDataDir: isolatedUserData,
			nodeHome: isolatedNodeHome,
			homeDir: fakeHome,
			platform: "darwin",
			env: {},
			fetchFn: mockFetch,
			execFn: async (cmd, args) => {
				execCalls.push({ cmd, args });
				if (cmd === "launchctl" && args[0] === "list") return `{\n\t"Label" = "${LAUNCHD_LABEL}";\n\t"PID" = 99999;\n};\n`;
				return "";
			},
		});

		// Isolated nodeHome MUST NOT misattribute realNodeHome's installed/running launchd service!
		const status = await isolatedCtrl.getStatus(true);
		expect(status.installed).toBe(false);
		expect(status.running).toBe(false);
		expect(status.pid).toBeUndefined();
		expect(execCalls.some((c) => c.cmd === "launchctl" && c.args[0] === "list")).toBe(false);

		// stop() and stopSync() MUST NOT unload or bootout realNodeHome's launchd service!
		await isolatedCtrl.stop();
		isolatedCtrl.stopSync();
		expect(execCalls.some((c) => c.cmd === "launchctl" && ["unload", "bootout"].includes(c.args[0] ?? ""))).toBe(false);

		// Same serverUrl: redeemLocalJoinTicket refuses duplicate node enrollment before touching disk or network!
		expect(await isolatedCtrl.findConflictingRegisteredNodeHome(serverUrl)).toBe(realNodeHome);
		const blockedJoin = await isolatedCtrl.redeemLocalJoinTicket({
			origin: serverUrl,
			basePath: "/",
			localJoinTicket: `pkt_${"d".repeat(43)}`,
		});
		expect(blockedJoin.ok).toBe(false);
		expect(blockedJoin.error).toContain("already registered");
		expect(fetchCalls).toHaveLength(0);
		expect(existsSync(resolveLocalNodePaths(isolatedNodeHome).config)).toBe(false);

		// Different serverUrl (e.g. isolated E2E mock hub): allowed cleanly!
		expect(await isolatedCtrl.findConflictingRegisteredNodeHome("http://127.0.0.1:43210")).toBeUndefined();
		const allowedJoin = await isolatedCtrl.redeemLocalJoinTicket({
			origin: "http://127.0.0.1:43210",
			basePath: "/",
			localJoinTicket: `pkt_${"e".repeat(43)}`,
		});
		expect(allowedJoin.ok).toBe(true);
		expect(fetchCalls).toHaveLength(1);
	});

	it("dev-hmr helper isolates userDataDir, pins PIKA_NODE_HOME to ~/.pika-node, disables auto-start/enroll, and inherits PIKA_URL", async () => {
		const devHmrHref = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), "../../scripts/dev-hmr.mjs")).href;
		const { buildDevHmrEnv } = (await import(devHmrHref)) as {
			buildDevHmrEnv: (opts: { env: Record<string, string | undefined>; platform: NodeJS.Platform; homeDir: string }) => Record<string, string | undefined>;
		};
		const fakeHome = makeTempDir("pika-devhmr-home-");
		const prodUserData = join(fakeHome, "Library", "Application Support", "@pika", "desktop");
		mkdirSync(prodUserData, { recursive: true });
		writeFileSync(join(prodUserData, "server-config.json"), JSON.stringify({ origin: "https://pika-dev.example", basePath: "/" }));

		const defaults = buildDevHmrEnv({ env: {}, platform: "darwin", homeDir: fakeHome });
		expect(defaults.PIKA_DESKTOP_DEV_URL).toBe("http://127.0.0.1:5173");
		expect(defaults.PIKA_USER_DATA_DIR).toBe(join(fakeHome, "Library", "Application Support", "@pika", "desktop-dev"));
		expect(defaults.PIKA_NODE_HOME).toBe(join(fakeHome, ".pika-node"));
		expect(defaults.PIKA_DESKTOP_DISABLE_LOCAL_NODE_AUTOSTART).toBe("1");
		expect(defaults.PIKA_URL).toBe("https://pika-dev.example");

		// Explicit overrides are respected verbatim.
		const custom = buildDevHmrEnv({
			env: {
				PIKA_DESKTOP_DEV_URL: "http://127.0.0.1:5199",
				PIKA_USER_DATA_DIR: "/tmp/custom-ud",
				PIKA_NODE_HOME: "/tmp/custom-node",
				PIKA_DESKTOP_DISABLE_LOCAL_NODE_AUTOSTART: "0",
				PIKA_URL: "https://override.example",
			},
			platform: "darwin",
			homeDir: fakeHome,
		});
		expect(custom.PIKA_DESKTOP_DEV_URL).toBe("http://127.0.0.1:5199");
		expect(custom.PIKA_USER_DATA_DIR).toBe("/tmp/custom-ud");
		expect(custom.PIKA_NODE_HOME).toBe("/tmp/custom-node");
		expect(custom.PIKA_DESKTOP_DISABLE_LOCAL_NODE_AUTOSTART).toBe("0");
		expect(custom.PIKA_URL).toBe("https://override.example");
	});
});
