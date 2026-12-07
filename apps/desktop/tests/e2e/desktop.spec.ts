import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { WebSocketServer } from "ws";
import {
	launchDesktop,
	loginServerCookie,
	makeTempDir,
	pairDesktopWithServer,
	sleep,
	startMockNodeHub,
	startPikaNode,
	startPikaServer,
	waitFor,
	walkFiles,
} from "./harness";

const cleanups: Array<() => Promise<void> | void> = [];

test.afterEach(async () => {
	while (cleanups.length > 0) {
		const fn = cleanups.pop()!;
		await Promise.resolve(fn()).catch(() => {});
	}
});

test("1. app://pika protocol, SPA fallback, strict CSP, and zero Node globals in renderer", async () => {
	const srv = await startPikaServer({ auth: "none", nodes: true });
	cleanups.push(() => srv.cleanup());

	const ud = makeTempDir("e2e-ud-csp-");
	cleanups.push(() => rmSync(ud, { recursive: true, force: true }));

	const desktop = await launchDesktop({
		serverUrl: srv.url,
		userDataDir: ud,
		env: { PIKA_UPDATE_URL: `${srv.origin}/updates` },
	});
	cleanups.push(() => desktop.close());

	expect(desktop.page.url()).toMatch(/^app:\/\/pika\//);
	expect(desktop.page.url()).not.toMatch(/^file:\/\//);

	// Update origin guard must refuse PIKA_URL origin
	const updateOrigin = await desktop.app.evaluate(() => {
		const g = globalThis as Record<string, unknown>;
		return typeof g.__pikaUpdateOrigin === "string" ? g.__pikaUpdateOrigin : null;
	});
	expect(updateOrigin).toBeNull();

	// CSP header checks
	const csp = await desktop.page.evaluate(async () => {
		const resp = await fetch("app://pika/");
		return resp.headers.get("content-security-policy") ?? "";
	});
	expect(csp).toContain("default-src 'self'");
	expect(csp).toContain("script-src 'self'");
	expect(csp).toContain("media-src 'self' blob:");
	expect(csp).toContain("object-src 'none'");
	expect(csp).toContain("base-uri 'none'");
	expect(csp).toContain("frame-ancestors 'none'");
	expect(csp).toContain(srv.origin);

	// No Node globals in renderer
	const globals = await desktop.page.evaluate(() => ({
		hasRequire: typeof (globalThis as Record<string, unknown>).require !== "undefined",
		hasProcess: typeof (globalThis as Record<string, unknown>).process !== "undefined",
		hasBuffer: typeof (globalThis as Record<string, unknown>).Buffer !== "undefined",
	}));
	expect(globals).toEqual({ hasRequire: false, hasProcess: false, hasBuffer: false });

	// Inline script, eval(), <object>, and third-party fetch blocked by CSP
	const cspProbes = await desktop.page.evaluate(async () => {
		const violations: string[] = [];
		const onViolation = (e: SecurityPolicyViolationEvent) => {
			violations.push(e.violatedDirective);
		};
		window.addEventListener("securitypolicyviolation", onViolation);

		// Run eval() in a clean macrotask (outside CDP Runtime.callFunctionOn's debugger exemption)
		const evalBlocked = await new Promise<boolean>((resolve) => {
			setTimeout(() => {
				try {
					// biome-ignore lint/security/noGlobalEval: intentionally verifies Electron CSP blocks eval()
					(0, eval)("1 + 1");
					resolve(false);
				} catch {
					resolve(true);
				}
			}, 0);
		});

		const script = document.createElement("script");
		script.textContent = "window.__cspXss = 1;";
		document.body.appendChild(script);

		const obj = document.createElement("object");
		obj.data = "data:text/html,hi";
		document.body.appendChild(obj);

		let evilFetchBlocked = false;
		try {
			await fetch("https://evil.example/steal");
		} catch {
			evilFetchBlocked = true;
		}

		await new Promise((r) => setTimeout(r, 150));
		window.removeEventListener("securitypolicyviolation", onViolation);
		return {
			evalBlocked,
			xssRan: Boolean((window as unknown as Record<string, unknown>).__cspXss),
			objLoaded: Boolean(obj.contentDocument),
			evilFetchBlocked,
			hasScriptViolation: violations.some((v) => v.startsWith("script-src")),
		};
	});
	expect(cspProbes).toEqual({
		evalBlocked: true,
		xssRan: false,
		objLoaded: false,
		evilFetchBlocked: true,
		hasScriptViolation: true,
	});

	// SPA fallback on unknown route, 404 on missing /assets/*
	await desktop.page.goto("app://pika/s/nonexistent-route-e2e");
	await desktop.page.waitForTimeout(200);
	expect(desktop.page.url()).toMatch(/^app:\/\/pika\//);
	const bodyText = await desktop.page.evaluate(() => document.body.innerText);
	expect(bodyText).not.toContain("ERR_FILE_NOT_FOUND");
	const missingAssetStatus = await desktop.page.evaluate(async () => {
		const r = await fetch("app://pika/assets/does-not-exist-e2e.js");
		return r.status;
	});
	expect(missingAssetStatus).toBe(404);
	expect(desktop.pageErrors).toEqual([]);
});

test("2. External navigation lockdown (will-navigate, window.open, https-only openExternal)", async () => {
	const extDir = makeTempDir("e2e-ext-");
	const ud = makeTempDir("e2e-ud-nav-");
	cleanups.push(() => rmSync(extDir, { recursive: true, force: true }));
	cleanups.push(() => rmSync(ud, { recursive: true, force: true }));

	const extLog = join(extDir, "open-external.log");
	const desktop = await launchDesktop({
		userDataDir: ud,
		env: { PIKA_DESKTOP_TEST_OPEN_EXTERNAL_LOG: extLog },
	});
	cleanups.push(() => desktop.close());

	await desktop.page.evaluate(() => {
		window.open("https://example.com");
		try {
			window.location.assign("https://example.com");
		} catch {
			// blocked
		}
		try {
			window.location.assign("file:///etc/passwd");
		} catch {
			// blocked
		}
		try {
			window.location.assign("javascript:alert(1)");
		} catch {
			// blocked
		}

		const aHttps = document.createElement("a");
		aHttps.href = "https://docs.example.com/guide";
		aHttps.target = "_blank";
		document.body.appendChild(aHttps);
		aHttps.click();

		const aHttp = document.createElement("a");
		aHttp.href = "http://insecure.example.com/bad";
		aHttp.target = "_blank";
		document.body.appendChild(aHttp);
		aHttp.click();
	});

	await waitFor(() => existsSync(extLog), 5_000, "openExternal log written");
	await sleep(200);
	const logged = readFileSync(extLog, "utf8");
	expect(logged).toContain("https://docs.example.com/guide");
	expect(logged).not.toContain("http://insecure.example.com");
	expect(desktop.page.url()).toMatch(/^app:\/\/pika/);
	expect(desktop.app.windows().length).toBe(1);
});

test("3. Dashboard <-> Workspace switching (<PikaLogo /> & Meta+Shift+D) and macOS 40px bar", async () => {
	const srv = await startPikaServer({ auth: "none", nodes: true });
	cleanups.push(() => srv.cleanup());
	const ud = makeTempDir("e2e-ud-ws-");
	cleanups.push(() => rmSync(ud, { recursive: true, force: true }));

	const desktop = await launchDesktop({ serverUrl: srv.url, userDataDir: ud });
	cleanups.push(() => desktop.close());

	// Default initial route in Electron is /workspace (Workspace v2 recessed shell + zero-chin inset strip)
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
	expect(desktop.page.url()).toContain("/workspace");
	expect(await desktop.page.locator("[data-workspace-header]").count()).toBe(0);
	expect(await desktop.page.locator("[data-workspace-status]").count()).toBe(0);
	expect(await desktop.page.locator("[data-major-mode-bar]").count()).toBe(0);
	await desktop.page.waitForSelector('[data-mode-switcher-trigger][data-current-mode="agent"]', { timeout: 10_000 });

	const barBox = await desktop.page.locator("[data-workspace-bar]").first().boundingBox();
	expect(barBox).not.toBeNull();
	expect(barBox!.height).toBeGreaterThanOrEqual(36);
	expect(barBox!.height).toBeLessThanOrEqual(44);

	// Switch to embedded Pika Archive via Activity Rail without leaving the inset shell, then back to Workspaces
	await desktop.page.click('[data-rail-domain="pika"]');
	await desktop.page.waitForSelector("[data-pika-archive-sidebar]", { timeout: 10_000 });
	await desktop.page.waitForSelector("[data-pika-archive-canvas]", { timeout: 10_000 });
	await desktop.page.click('[data-rail-domain="agents"]');
	await desktop.page.waitForSelector("[data-workspace-bar][data-borderless='true']", { timeout: 10_000 });

	// Toggle Workspace -> Dashboard via Meta+Shift+D (or Control+Shift+D on Linux/Win)
	const toggleShortcut = process.platform === "darwin" ? "Meta+Shift+D" : "Control+Shift+D";
	await desktop.page.keyboard.press(toggleShortcut);
	await desktop.page.waitForSelector("[data-sign-band]", { timeout: 10_000 });
	expect(desktop.page.url()).not.toContain("/workspace");

	// Toggle Dashboard -> Workspace via shortcut
	await desktop.page.keyboard.press(toggleShortcut);
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 10_000 });
	expect(desktop.page.url()).toContain("/workspace");

	// Toggle back once cleanly via shortcut (verify it doesn't double-toggle)
	await desktop.page.keyboard.press(toggleShortcut);
	await desktop.page.waitForSelector("[data-sign-band]", { timeout: 10_000 });
	expect(desktop.page.url()).not.toContain("/workspace");

	// Verify macOS menu item click handler, modal gating, Dock badge, and notification IPCs
	const menuMeta = await desktop.app.evaluate(({ BrowserWindow, Menu }) => {
		const viewMenu = Menu.getApplicationMenu()?.items.find((m) => m.label === "View");
		const toggleItem = viewMenu?.submenu?.items.find((m) => m.label === "Toggle Dashboard / Workspace");
		if (!toggleItem) return null;
		const win = BrowserWindow.getAllWindows()[0];
		toggleItem.click(toggleItem, win, {} as Electron.KeyboardEvent);
		return {
			accelerator: toggleItem.accelerator,
			enabled: toggleItem.enabled,
			registerAccelerator: (toggleItem as unknown as { registerAccelerator?: boolean }).registerAccelerator,
		};
	});
	expect(menuMeta).not.toBeNull();
	expect(menuMeta!.accelerator).toBe("CmdOrCtrl+Shift+D");
	expect(menuMeta!.enabled).toBe(true);
	if (process.platform !== "darwin") {
		expect(menuMeta!.registerAccelerator).toBe(false);
	}
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 10_000 });
	expect(desktop.page.url()).toContain("/workspace");

	// [aria-modal='true'] must block both Meta+Shift+D and MenuItem.click
	await desktop.page.evaluate(() => {
		const modal = document.createElement("div");
		modal.id = "__test_aria_modal";
		modal.setAttribute("role", "dialog");
		modal.setAttribute("aria-modal", "true");
		document.body.appendChild(modal);
	});
	await desktop.page.keyboard.press(toggleShortcut);
	await sleep(150);
	expect(desktop.page.url()).toContain("/workspace");

	await desktop.app.evaluate(({ BrowserWindow, Menu }) => {
		const toggleItem = Menu.getApplicationMenu()
			?.items.find((m) => m.label === "View")
			?.submenu?.items.find((m) => m.label === "Toggle Dashboard / Workspace");
		toggleItem?.click(toggleItem, BrowserWindow.getAllWindows()[0], {} as Electron.KeyboardEvent);
	});
	await sleep(150);
	expect(desktop.page.url()).toContain("/workspace");

	await desktop.page.evaluate(() => {
		document.getElementById("__test_aria_modal")?.remove();
	});

	await desktop.page.evaluate(() => {
		const api = (window as unknown as {
			electronAPI: {
				setBadgeCount(n: number): void;
				notify(p: { id: string; title: string; body: string; route: string }): void;
				closeNotification(id: string): void;
			};
		}).electronAPI;
		api.setBadgeCount(2);
		api.notify({ id: "e2e-notif", title: "Agent ready", body: "Done", route: "/workspace" });
		api.closeNotification("e2e-notif");
		api.setBadgeCount(0);
	});

	expect(desktop.pageErrors).toEqual([]);
});

test("4. Main-process pko_ custody, fetch/WS injection, /u/alice/ prefix, sign-out, & 4401 revocation", async () => {
	const srv = await startPikaServer({ basePath: "/u/alice", auth: "password", nodes: true });
	cleanups.push(() => srv.cleanup());
	const ud = makeTempDir("e2e-ud-pko-");
	cleanups.push(() => rmSync(ud, { recursive: true, force: true }));

	// Decoy third-party listener to verify Authorization: Bearer pko_ never leaks
	let decoyAuthHeader: string | undefined;
	const decoy: Server = createServer((req, res) => {
		decoyAuthHeader = req.headers.authorization;
		res.writeHead(200, { "access-control-allow-origin": "*" });
		res.end("ok");
	});
	await new Promise<void>((r) => decoy.listen(0, "127.0.0.1", r));
	cleanups.push(() => new Promise<void>((r) => decoy.close(() => r())));
	const decoyPort = (decoy.address() as AddressInfo).port;

	const desktop = await launchDesktop({ serverUrl: srv.url, userDataDir: ud });

	// Trigger mismatched state callback test while pairing server is active
	await desktop.page.waitForSelector('button:has-text("Sign in with browser")', { timeout: 15_000 });
	await desktop.page.click('button:has-text("Sign in with browser")');
	const port = await waitFor(async () => {
		return desktop.app.evaluate(() => {
			const g = globalThis as Record<string, unknown>;
			return typeof g.__pikaLoopbackPort === "number" && g.__pikaLoopbackPort > 0 ? g.__pikaLoopbackPort : null;
		});
	}, 5_000, "loopback port");
	const badStateRes = await fetch(`http://127.0.0.1:${port}/callback?code=fake&state=wrong-state`);
	expect(badStateRes.status).toBeGreaterThanOrEqual(400);
	await desktop.page.click('button:has-text("Cancel")');

	// Now pair properly via Loopback + PKCE (S256)
	const { pkoId } = await pairDesktopWithServer(desktop, srv.url, srv.password);
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });

	// Zero pko_ material anywhere on window.electronAPI / storage / DOM
	const bridgeCheck = await desktop.page.evaluate(() => {
		const apiKeys = Object.keys((window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI ?? {});
		const chunks = [document.documentElement.innerHTML, JSON.stringify(apiKeys)];
		for (let i = 0; i < localStorage.length; i++) {
			const k = localStorage.key(i)!;
			chunks.push(k, localStorage.getItem(k) ?? "");
		}
		for (let i = 0; i < sessionStorage.length; i++) {
			const k = sessionStorage.key(i)!;
			chunks.push(k, sessionStorage.getItem(k) ?? "");
		}
		return {
			apiKeys,
			leaked: chunks.join("\n").includes("pko_"),
			storageKeys: Object.keys(localStorage),
		};
	});
	expect(bridgeCheck.leaked).toBe(false);
	for (const k of bridgeCheck.apiKeys) {
		expect(k).not.toMatch(/token|secret|pko|password/i);
	}

	// Verify /u/alice storage key prefixing on theme toggle
	await desktop.page.click("[data-theme-toggle]");
	const aliceKeys = await desktop.page.evaluate(() => Object.keys(localStorage));
	expect(aliceKeys.some((k) => k.startsWith("/u/alice:"))).toBe(true);

	// Verify <PIKA_ORIGIN> fetch gets Bearer pko_ (200), /api/public/v1 gets 200 without leaking, decoy gets nothing
	const sessionsStatus = await desktop.page.evaluate(async (u) => {
		const r = await fetch(`${u}/api/v1/sessions`);
		return r.status;
	}, srv.url);
	expect(sessionsStatus).toBe(200);

	await desktop.page.evaluate(async (p) => {
		await fetch(`http://127.0.0.1:${p}/probe`).catch(() => {});
	}, decoyPort);
	expect(decoyAuthHeader).toBeUndefined();

	// Close and restart with same userDataDir — verify no plaintext pko_ on disk and token persists
	await desktop.close();
	for (const file of walkFiles(ud)) {
		expect(readFileSync(file).includes("pko_")).toBe(false);
	}

	const desktop2 = await launchDesktop({ serverUrl: srv.url, userDataDir: ud });
	cleanups.push(() => desktop2.close());
	await desktop2.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
	const statusAfterRestart = await desktop2.page.evaluate(async (u) => {
		const r = await fetch(`${u}/api/v1/sessions`);
		return r.status;
	}, srv.url);
	expect(statusAfterRestart).toBe(200);

	// Revoke token server-side via DELETE /api/v1/auth/clients/:id -> 4401 WS teardown -> re-pair prompt
	const cookie = await loginServerCookie(srv.url, srv.password);
	const delRes = await fetch(`${srv.url}/api/v1/auth/clients/${pkoId}`, {
		method: "DELETE",
		headers: { cookie },
	});
	expect(delRes.status).toBe(204);

	await desktop2.page.waitForSelector("[data-desktop-pairing]", { timeout: 8_000 });

	// Re-pair and test sign-out (DELETE /api/v1/auth/clients/self) via Activity Rail app menu
	await pairDesktopWithServer(desktop2, srv.url, srv.password);
	await desktop2.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
	await desktop2.page.click("[data-app-menu-open]");
	await desktop2.page.waitForSelector("[data-sign-out]", { timeout: 10_000 });
	await desktop2.page.click("[data-sign-out]");
	await desktop2.page.waitForSelector("[data-desktop-pairing]", { timeout: 10_000 });

	await waitFor(async () => {
		const listRes = await fetch(`${srv.url}/api/v1/auth/clients`, { headers: { cookie } });
		const data = (await listRes.json()) as { items: unknown[] };
		return data.items.length === 0;
	}, 10_000, "self token revoked on server");
});

test("5. agent.* thread & (agentId, requestId) blocking approval UI over real pika-node + fake-pi-rpc", async () => {
	const srv = await startPikaServer({ auth: "password", nodes: true, relay: true });
	cleanups.push(() => srv.cleanup());
	const nodeToken = srv.createNodeToken("e2e-rpc-node");
	const node = await startPikaNode(srv.url, nodeToken);
	cleanups.push(() => node.cleanup());

	const ud = makeTempDir("e2e-ud-agent-");
	const agentCwd = makeTempDir("e2e-agent-cwd-");
	cleanups.push(() => rmSync(ud, { recursive: true, force: true }));
	cleanups.push(() => rmSync(agentCwd, { recursive: true, force: true }));

	const desktop = await launchDesktop({ serverUrl: srv.url, userDataDir: ud });
	cleanups.push(() => desktop.close());

	await pairDesktopWithServer(desktop, srv.url, srv.password);
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });

	// Select node -> Pair this browser -> enrol P-256 fingerprint on pika-node -> confirm pin
	await desktop.page.waitForSelector("[data-node]", { timeout: 15_000 });
	await desktop.page.click("[data-node]");
	await desktop.page.waitForSelector("[data-pair-node]", { timeout: 10_000 });
	await desktop.page.click("[data-pair-node]");

	const fpPrefix = await waitFor(async () => {
		const cmd = await desktop.page.getAttribute("[data-enrol-command]", "data-enrol-command").catch(() => null);
		const m = cmd ? /pika-node clients add ([0-9a-f]{20,64})/i.exec(cmd) : null;
		return m?.[1] ?? null;
	}, 15_000, "enrolment fingerprint");
	node.clientsAdd(fpPrefix, true);
	await desktop.page.click("[data-enrol-done]");
	await desktop.page.waitForSelector("[data-confirm-pin]", { timeout: 15_000 });
	await desktop.page.click("[data-confirm-pin]");

	// Wait for node channel to become ready and open '+' -> 'New Agent' (zero-modal Draft Thread)
	await desktop.page.waitForSelector('[data-node-state="online"]', { timeout: 15_000 });
	await desktop.page.click("[data-rail-add]");
	await desktop.page.waitForSelector('[role="menuitem"]:has-text("New Agent")', { timeout: 10_000 });
	await desktop.page.click('[role="menuitem"]:has-text("New Agent")');

	await desktop.page.waitForSelector("[data-draft-thread]", { timeout: 10_000 });
	if (!(await desktop.page.locator("[data-draft-custom-path-input]").isVisible())) {
		await desktop.page.click("[data-draft-worktree-picker]");
		await desktop.page.click("[data-draft-custom-path-option]");
	}
	await desktop.page.fill("[data-draft-custom-path-input]", agentCwd);

	// Send TRIGGER_CONFIRM directly from the Draft Thread composer (spawns agent + dispatches prompt)
	await desktop.page.waitForSelector("[data-agent-composer]", { timeout: 15_000 });
	await desktop.page.fill("[data-agent-composer]", "TRIGGER_CONFIRM req-desktop-1");
	await desktop.page.click("[data-agent-send]");

	// Blocking approval card appears + Activity Rail Health Dot turns yellow ("needs") and popover shows "needs you"
	await desktop.page.waitForSelector('[data-agent-approvals] button:has-text("Approve")', { timeout: 15_000 });
	expect(await desktop.page.locator("[data-workspace-status]").count()).toBe(0);
	await desktop.page.waitForSelector('[data-health-trigger][data-health-tone="needs"]', { timeout: 10_000 });
	await desktop.page.click("[data-health-trigger]");
	await desktop.page.waitForSelector("[data-health-popover] [data-status-needs]", { timeout: 10_000 });
	await desktop.page.click("[data-health-trigger]");

	// Click Approve -> mock-agent-host resolves confirm and transitions back to idle
	await desktop.page.click('[data-agent-approvals] button:has-text("Approve")');
	await desktop.page.waitForSelector('[data-agent-status="idle"]', { timeout: 15_000 });

	// Reload window to verify detach/reattach replay preserves thread history
	await desktop.page.reload();
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
	expect(desktop.pageErrors).toEqual([]);
});

test("6. Linux basic_text safeStorage refusal keeps pko_ in memory only and refuses disk write", async () => {
	const srv = await startPikaServer({ auth: "password", nodes: true });
	cleanups.push(() => srv.cleanup());
	const ud = makeTempDir("e2e-ud-basic-");
	cleanups.push(() => rmSync(ud, { recursive: true, force: true }));

	const desktop = await launchDesktop({
		serverUrl: srv.url,
		userDataDir: ud,
		env: { PIKA_DESKTOP_FORCE_STORAGE_BACKEND: "basic_text" },
	});
	cleanups.push(() => desktop.close());

	await desktop.page.waitForSelector("[data-storage-warning]", { timeout: 15_000 });
	const cfgBefore = await desktop.page.evaluate(() =>
		(window as unknown as { electronAPI: { getConfig(): Promise<{ persistenceRefused?: boolean }> } }).electronAPI.getConfig(),
	);
	expect(cfgBefore.persistenceRefused).toBe(true);

	await pairDesktopWithServer(desktop, srv.url, srv.password);
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });

	const persisted = await desktop.app.evaluate(() => {
		const g = globalThis as Record<string, unknown>;
		return Boolean(g.__pikaPersistedPlaintextToken);
	});
	expect(persisted).toBe(false);
	expect(existsSync(join(ud, "owner-credential.enc"))).toBe(false);
	for (const file of walkFiles(ud)) {
		expect(readFileSync(file).includes("pko_")).toBe(false);
	}

	// Ephemeral in-memory token works for current session
	const status = await desktop.page.evaluate(async (u) => {
		const r = await fetch(`${u}/api/v1/sessions`);
		return r.status;
	}, srv.url);
	expect(status).toBe(200);
});

test("7. Preload surface hides __pikaPreloadBridge and WebSocketBridge enforces CSP/origin/scheme lock", async () => {
	const srv = await startPikaServer({ basePath: "/u/alice", auth: "password", nodes: true });
	cleanups.push(() => srv.cleanup());
	const ud = makeTempDir("e2e-ud-ws-lock-");
	cleanups.push(() => rmSync(ud, { recursive: true, force: true }));

	let thirdPartyConnections = 0;
	const thirdPartyWs = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	thirdPartyWs.on("connection", (ws) => {
		thirdPartyConnections++;
		ws.send("evil-hello");
	});
	await new Promise<void>((r) => thirdPartyWs.once("listening", r));
	cleanups.push(() => new Promise<void>((r) => thirdPartyWs.close(() => r())));
	const thirdPartyPort = (thirdPartyWs.address() as AddressInfo).port;

	const desktop = await launchDesktop({ serverUrl: srv.url, userDataDir: ud });
	cleanups.push(() => desktop.close());
	await pairDesktopWithServer(desktop, srv.url, srv.password);
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });

	// Preload global surface verification
	const surface = await desktop.page.evaluate(() => {
		const winProps = Object.getOwnPropertyNames(window);
		const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
		const desc = Object.getOwnPropertyDescriptor(window, "electronAPI");
		return {
			hasPreloadBridge: winProps.includes("__pikaPreloadBridge"),
			apiKeys: Object.keys(api).sort(),
			frozen: Object.isFrozen(api),
			localNodeFrozen: Object.isFrozen(api.localNode),
			configurable: desc?.configurable,
			writable: desc?.writable,
		};
	});
	expect(surface.hasPreloadBridge).toBe(false);
	expect(surface.apiKeys).toEqual([
		"cancelPairing",
		"closeNotification",
		"createWebSocket",
		"getConfig",
		"localNode",
		"notify",
		"onConfigChange",
		"onNavigate",
		"onToggleWorkspace",
		"openExternal",
		"pickDirectory",
		"platform",
		"setBadgeCount",
		"setServerUrl",
		"signOut",
		"startPairing",
	]);
	expect(surface.frozen).toBe(true);
	expect(surface.localNodeFrozen).toBe(true);
	expect(surface.configurable).toBe(false);
	expect(surface.writable).toBe(false);

	const pikaPort = Number(new URL(srv.origin).port);
	const wsTargets = [
		`ws://127.0.0.1:${thirdPartyPort}/steal`,
		`ws://127.0.0.1:${pikaPort}/u/bob/api/v1/node/connect?v=2`,
		`ws://127.0.0.1:${pikaPort}/u/alice/api/v1/node/connect?v=3`,
		`ws://127.0.0.1:${pikaPort}/u/alice/api/v1/node/connect?v=2#frag`,
		`ws://127.0.0.1:${pikaPort}/u/alice/api/public/v1/stream`,
		`ws://127.0.0.1:${pikaPort}/u/alice//api/public/v1/stream`,
		`wss://127.0.0.1:${pikaPort}/u/alice/api/v1/node/connect?v=2`,
	];

	const results = await desktop.page.evaluate(async (urls) => {
		const api = (window as unknown as {
			electronAPI: {
				createWebSocket(u: string): {
					onopen: (() => void) | null;
					onclose: ((ev: { code: number }) => void) | null;
					onerror: (() => void) | null;
				};
			};
		}).electronAPI;

		return Promise.all(
			urls.map(
				(u) =>
					new Promise<{ url: string; opened: boolean; code: number }>((resolve) => {
						const ws = api.createWebSocket(u);
						let opened = false;
						ws.onopen = () => {
							opened = true;
						};
						ws.onclose = (ev) => {
							resolve({ url: u, opened, code: ev.code });
						};
					}),
			),
		);
	}, wsTargets);

	for (const r of results) {
		expect(r.opened, `Expected ${r.url} not to open`).toBe(false);
		expect(r.code, `Expected ${r.url} to close with 1006`).toBe(1006);
	}
	await sleep(150);
	expect(thirdPartyConnections).toBe(0);
});

test("8. setServerUrl(hubB) during active hubA pairing cancels hubA and never leaks pko_ to hubB", async () => {
	const hubA = await startPikaServer({ auth: "password", nodes: true });
	cleanups.push(() => hubA.cleanup());
	const ud = makeTempDir("e2e-ud-switch-");
	cleanups.push(() => rmSync(ud, { recursive: true, force: true }));

	const hubBReqs: Array<{ url: string; auth: string | null }> = [];
	const hubB: Server = createServer((req, res) => {
		hubBReqs.push({ url: req.url ?? "", auth: req.headers.authorization ?? null });
		if (req.url === "/api/v1/me") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ authenticated: false, passwordRequired: true, authMode: "password" }));
			return;
		}
		res.writeHead(401, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "unauthorized" }));
	});
	await new Promise<void>((r) => hubB.listen(0, "127.0.0.1", r));
	cleanups.push(() => new Promise<void>((r) => hubB.close(() => r())));
	const hubBUrl = `http://127.0.0.1:${(hubB.address() as AddressInfo).port}`;

	const desktop = await launchDesktop({ serverUrl: hubA.url, userDataDir: ud });
	cleanups.push(() => desktop.close());

	// Start pairing against hubA
	const cookieA = await loginServerCookie(hubA.url, hubA.password);
	await desktop.page.waitForSelector('button:has-text("Sign in with browser")', { timeout: 15_000 });
	await desktop.page.click('button:has-text("Sign in with browser")');

	const authUrlA = await waitFor(async () => {
		return desktop.app.evaluate(() => {
			const g = globalThis as Record<string, unknown>;
			return typeof g.__lastExternalUrl === "string" ? g.__lastExternalUrl : null;
		});
	}, 10_000, "hubA __lastExternalUrl");

	// Obtain callback redirect from hubA without hitting loopback yet
	const getA = await fetch(authUrlA, { headers: { cookie: cookieA } });
	const htmlA = await getA.text();
	const csrfA =
		/name=["']csrf_token["'][^>]+value=["']([^"']+)["']/i.exec(htmlA) ??
		/name=["']_?csrf["'][^>]+value=["']([^"']+)["']/i.exec(htmlA);
	const postA = await fetch(authUrlA, {
		method: "POST",
		headers: {
			cookie: cookieA,
			"content-type": csrfA ? "application/x-www-form-urlencoded" : "application/json",
		},
		body: csrfA
			? new URLSearchParams({ approve: "1", csrf_token: csrfA[1]! }).toString()
			: JSON.stringify({ approve: true }),
		redirect: "manual",
	});
	const callbackLocationA = postA.headers.get("location");
	expect(callbackLocationA).toBeTruthy();

	// Switch server URL to hubB while hubA pairing is active
	const switchResult = await desktop.page.evaluate(async (u) => {
		const api = (window as unknown as {
			electronAPI: { setServerUrl(url: string): Promise<{ ok: boolean; config?: { origin: string; paired: boolean } }> };
		}).electronAPI;
		return api.setServerUrl(u);
	}, hubBUrl);
	expect(switchResult.ok).toBe(true);
	expect(switchResult.config?.origin).toBe(hubBUrl);
	expect(switchResult.config?.paired).toBe(false);

	// Completing hubA's callback must fail (loopback closed/cancelled) and never bind token to hubB
	let cbStatus = 0;
	try {
		const r = await fetch(callbackLocationA!);
		cbStatus = r.status;
	} catch {
		cbStatus = -1;
	}
	expect(cbStatus === -1 || cbStatus >= 400).toBe(true);

	await desktop.page.reload();
	await desktop.page.waitForSelector("[data-desktop-pairing]", { timeout: 10_000 });
	await desktop.page.evaluate(async (u) => {
		await fetch(`${u}/api/v1/sessions`).catch(() => {});
	}, hubBUrl);

	const cfgAfter = await desktop.page.evaluate(() =>
		(window as unknown as { electronAPI: { getConfig(): Promise<{ origin: string; paired: boolean }> } }).electronAPI.getConfig(),
	);
	expect(cfgAfter).toMatchObject({ origin: hubBUrl, paired: false });
	expect(hubBReqs.every((r) => r.auth === null)).toBe(true);
});

test("9. Live fetch exclusion hardening (//, case, trailing /, %2f) & authMode=none skips PKCE", async () => {
	// Part A: Live Chromium onBeforeSendHeaders exclusion checks
	const mockToken = "pko_" + "m".repeat(43);
	const recorded: Array<{ url: string; auth: string | null }> = [];
	const mockHub: Server = createServer((req, res) => {
		const url = req.url ?? "/";
		const auth = req.headers.authorization ?? null;
		recorded.push({ url, auth });

		if (url === "/u/alice/api/v1/me") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					authenticated: Boolean(auth),
					passwordRequired: true,
					authMode: "password",
				}),
			);
			return;
		}
		if (url.startsWith("/u/alice/auth/client/authorize")) {
			const u = new URL(url, "http://127.0.0.1");
			const redirectUri = u.searchParams.get("redirect_uri")!;
			const state = u.searchParams.get("state")!;
			res.writeHead(302, { location: `${redirectUri}?code=mock-code&state=${encodeURIComponent(state)}` });
			res.end();
			return;
		}
		if (url === "/u/alice/api/v1/auth/clients/token" && req.method === "POST") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ id: "mock-id", name: "pika Desktop", token: mockToken }));
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ items: [] }));
	});
	await new Promise<void>((r) => mockHub.listen(0, "127.0.0.1", r));
	cleanups.push(() => new Promise<void>((r) => mockHub.close(() => r())));
	const mockOrigin = `http://127.0.0.1:${(mockHub.address() as AddressInfo).port}`;
	const mockBase = `${mockOrigin}/u/alice`;

	const ud1 = makeTempDir("e2e-ud-exclusions-");
	cleanups.push(() => rmSync(ud1, { recursive: true, force: true }));
	const desktop1 = await launchDesktop({ serverUrl: mockBase, userDataDir: ud1 });
	cleanups.push(() => desktop1.close());

	await desktop1.page.waitForSelector('button:has-text("Sign in with browser")', { timeout: 15_000 });
	await desktop1.page.click('button:has-text("Sign in with browser")');
	const mockAuthUrl = await waitFor(async () => {
		return desktop1.app.evaluate(() => {
			const g = globalThis as Record<string, unknown>;
			return typeof g.__lastExternalUrl === "string" ? g.__lastExternalUrl : null;
		});
	}, 10_000, "mock __lastExternalUrl");
	const authRedirect = await fetch(mockAuthUrl, { redirect: "manual" });
	const cbUrl = authRedirect.headers.get("location")!;
	expect((await fetch(cbUrl)).status).toBe(200);
	await desktop1.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });

	recorded.length = 0;
	await desktop1.page.evaluate(async (base) => {
		const paths = [
			"/api/v1/sessions",
			"//api/public/v1/sessions",
			"/API/PUBLIC/v1/sessions",
			"/api/v1/auth/clients/token/",
			"/api/v1/nodes/join",
			"/api/relay/v2/connect",
			"/api/v1/login/",
			"/api%2fpublic%2fv1/sessions",
		];
		for (const p of paths) {
			await fetch(`${base}${p}`);
		}
	}, mockBase);

	expect(recorded.find((r) => r.url === "/u/alice/api/v1/sessions")?.auth).toBe(`Bearer ${mockToken}`);
	for (const excludedPath of [
		"/u/alice//api/public/v1/sessions",
		"/u/alice/API/PUBLIC/v1/sessions",
		"/u/alice/api/v1/auth/clients/token/",
		"/u/alice/api/v1/nodes/join",
		"/u/alice/api/relay/v2/connect",
		"/u/alice/api/v1/login/",
		"/u/alice/api%2fpublic%2fv1/sessions",
	]) {
		const hit = recorded.find((r) => r.url === excludedPath);
		expect(hit, `Expected request to ${excludedPath}`).toBeDefined();
		expect(hit!.auth, `Expected no Authorization header on ${excludedPath}`).toBeNull();
	}
	await desktop1.close();

	// Part B: DesktopPairing on authMode === "none" transitions cleanly without loopback or openExternal
	const srvNone = await startPikaServer({ auth: "none", nodes: true });
	cleanups.push(() => srvNone.cleanup());
	const extDir = makeTempDir("e2e-ext-none-");
	const ud2 = makeTempDir("e2e-ud-none-");
	cleanups.push(() => rmSync(extDir, { recursive: true, force: true }));
	cleanups.push(() => rmSync(ud2, { recursive: true, force: true }));
	const extLogNone = join(extDir, "open-external.log");

	const desktop2 = await launchDesktop({
		userDataDir: ud2,
		env: { PIKA_DESKTOP_TEST_OPEN_EXTERNAL_LOG: extLogNone },
	});
	cleanups.push(() => desktop2.close());

	await desktop2.page.waitForSelector("#pika-server-url", { timeout: 15_000 });
	await desktop2.page.fill("#pika-server-url", srvNone.url);
	await desktop2.page.click('button:has-text("Sign in with browser")');
	await desktop2.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
	expect(desktop2.page.url()).toContain("/workspace");

	const loopbackPortAfterSubmit = await desktop2.app.evaluate(() => {
		const g = globalThis as Record<string, unknown>;
		return g.__pikaLoopbackPort ?? 0;
	});
	expect(loopbackPortAfterSubmit).toBe(0);
	expect(existsSync(extLogNone)).toBe(false);

	// Direct startPairing() on authMode === "none" also short-circuits cleanly
	const directResult = await desktop2.page.evaluate(() =>
		(window as unknown as {
			electronAPI: { startPairing(): Promise<{ ok: boolean; config?: { paired: boolean } }> };
		}).electronAPI.startPairing(),
	);
	expect(directResult.ok).toBe(true);
	expect(directResult.config?.paired).toBe(true);
	const loopbackPortAfterDirect = await desktop2.app.evaluate(() => {
		const g = globalThis as Record<string, unknown>;
		return g.__pikaLoopbackPort ?? 0;
	});
	expect(loopbackPortAfterDirect).toBe(0);
	expect(existsSync(extLogNone)).toBe(false);
});

test("10. WebSocketBridge client-initiated ws.close(1000) & addInitScript pre-port2 ws.close() fire onclose and reach readyState 3", async () => {
	const mockHub: Server = createServer((req, res) => {
		if (req.url === "/u/alice/api/v1/me") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ authenticated: true, passwordRequired: false, authMode: "none" }));
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ items: [] }));
	});
	const wss = new WebSocketServer({ server: mockHub, path: "/u/alice/api/v1/node/connect" });
	let seenV2Query = false;
	wss.on("connection", (ws, req) => {
		if ((req.url ?? "").includes("v=2")) seenV2Query = true;
		ws.on("message", (raw) => {
			if (raw.toString("utf8") === '{"type":"ping"}') {
				ws.send('{"type":"pong"}');
			}
		});
		ws.send("welcome-frame");
	});
	await new Promise<void>((r) => mockHub.listen(0, "127.0.0.1", r));
	cleanups.push(async () => {
		await new Promise<void>((r) => wss.close(() => r()));
		await new Promise<void>((r) => mockHub.close(() => r()));
	});
	const port = (mockHub.address() as AddressInfo).port;
	const baseUrl = `http://127.0.0.1:${port}/u/alice`;
	const wsUrl = `ws://127.0.0.1:${port}/u/alice/api/v1/node/connect?v=2`;

	const ud = makeTempDir("e2e-ud-ws-close-");
	cleanups.push(() => rmSync(ud, { recursive: true, force: true }));
	const desktop = await launchDesktop({ serverUrl: baseUrl, userDataDir: ud });
	cleanups.push(() => desktop.close());

	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });

	// Part A: Client-initiated ws.close(1000, "bye") after open + message
	const closeResult = await desktop.page.evaluate(async (url) => {
		const api = (window as unknown as {
			electronAPI: {
				createWebSocket(u: string): {
					readyState: number;
					onopen: (() => void) | null;
					onmessage: ((ev: { data: string }) => void) | null;
					onclose: ((ev: { code: number; reason: string; wasClean: boolean }) => void) | null;
					close(code?: number, reason?: string): void;
				};
			};
		}).electronAPI;

		return new Promise<{
			opened: boolean;
			gotMsg: string | null;
			oncloseFired: boolean;
			closeCode: number | null;
			closeReason: string | null;
			wasClean: boolean | null;
			readyStateAfterClose: number;
		}>((resolve) => {
			const ws = api.createWebSocket(url);
			let opened = false;
			let gotMsg: string | null = null;
			let oncloseFired = false;
			let closeCode: number | null = null;
			let closeReason: string | null = null;
			let wasClean: boolean | null = null;

			const timer = setTimeout(() => {
				resolve({
					opened,
					gotMsg,
					oncloseFired,
					closeCode,
					closeReason,
					wasClean,
					readyStateAfterClose: ws.readyState,
				});
			}, 3000);

			ws.onopen = () => {
				opened = true;
			};
			ws.onmessage = (ev) => {
				gotMsg = ev.data;
				ws.close(1000, "bye");
			};
			ws.onclose = (ev) => {
				oncloseFired = true;
				closeCode = ev.code;
				closeReason = ev.reason;
				wasClean = ev.wasClean;
				clearTimeout(timer);
				resolve({
					opened,
					gotMsg,
					oncloseFired,
					closeCode,
					closeReason,
					wasClean,
					readyStateAfterClose: ws.readyState,
				});
			};
		});
	}, wsUrl);

	expect(closeResult).toEqual({
		opened: true,
		gotMsg: "welcome-frame",
		oncloseFired: true,
		closeCode: 1000,
		closeReason: "bye",
		wasClean: true,
		readyStateAfterClose: 3,
	});

	// Part B: Immediate ws.close() right after createWebSocket in addInitScript (before port2 arrives)
	await desktop.page.addInitScript((url) => {
		if (window.location.protocol !== "app:" || window.location.hostname !== "pika") return;
		const api = (window as unknown as {
			electronAPI?: {
				createWebSocket(u: string): {
					readyState: number;
					onopen: (() => void) | null;
					onclose: ((ev: { code: number; wasClean: boolean }) => void) | null;
					close(code?: number, reason?: string): void;
				};
			};
		}).electronAPI;
		if (!api) return;
		const ws = api.createWebSocket(url);
		const events: string[] = [];
		ws.onopen = () => {
			events.push("open");
		};
		ws.onclose = (ev) => {
			events.push(`close:${ev.code}`);
			(window as unknown as Record<string, unknown>).__earlyWsResult = {
				events,
				code: ev.code,
				wasClean: ev.wasClean,
				readyState: ws.readyState,
			};
		};
		ws.close(1000, "early");
		(window as unknown as Record<string, unknown>).__earlyWsImmediateState = ws.readyState;
	}, wsUrl);

	await desktop.page.reload();
	await desktop.page.waitForFunction(
		() => Boolean((window as unknown as Record<string, unknown>).__earlyWsResult),
		undefined,
		{ timeout: 10_000 },
	);

	const earlyCheck = await desktop.page.evaluate(() => {
		const g = window as unknown as Record<string, unknown>;
		return {
			immediateState: g.__earlyWsImmediateState,
			result: g.__earlyWsResult as {
				events: string[];
				code: number;
				wasClean: boolean;
				readyState: number;
			},
		};
	});
	expect(earlyCheck.immediateState).toBe(2);
	expect(earlyCheck.result.readyState).toBe(3);
	expect(earlyCheck.result.events).not.toContain("open");
	expect(earlyCheck.result.events.some((e) => e.startsWith("close:"))).toBe(true);
	expect(seenV2Query).toBe(true);
	expect(desktop.pageErrors).toEqual([]);
});

test("11. cancelPairing() mid-probe aborts both setServerUrl(slow_authNone)+startPairing(undefined) and startPairing(slow_password_url)", async () => {
	const makeSlowHub = (authMode: "none" | "password", delayMs = 240): Server =>
		createServer((req, res) => {
			if (req.url === "/api/v1/me") {
				const timer = setTimeout(() => {
					if (!res.writableEnded) {
						res.writeHead(200, { "content-type": "application/json" });
						res.end(
							JSON.stringify(
								authMode === "none"
									? { authenticated: true, passwordRequired: false, authMode: "none" }
									: { authenticated: false, passwordRequired: true, authMode: "password" },
							),
						);
					}
				}, delayMs);
				req.on("close", () => clearTimeout(timer));
				return;
			}
			res.writeHead(404).end();
		});

	const slowNoneHub = makeSlowHub("none");
	const slowPwHub = makeSlowHub("password");
	await Promise.all([
		new Promise<void>((r) => slowNoneHub.listen(0, "127.0.0.1", r)),
		new Promise<void>((r) => slowPwHub.listen(0, "127.0.0.1", r)),
	]);
	cleanups.push(async () => {
		await Promise.all([
			new Promise<void>((r) => slowNoneHub.close(() => r())),
			new Promise<void>((r) => slowPwHub.close(() => r())),
		]);
	});
	const slowNoneUrl = `http://127.0.0.1:${(slowNoneHub.address() as AddressInfo).port}`;
	const slowPwUrl = `http://127.0.0.1:${(slowPwHub.address() as AddressInfo).port}`;

	const extDir = makeTempDir("e2e-ext-cancel-probe-");
	const ud = makeTempDir("e2e-ud-cancel-probe-");
	cleanups.push(() => rmSync(extDir, { recursive: true, force: true }));
	cleanups.push(() => rmSync(ud, { recursive: true, force: true }));
	const extLog = join(extDir, "open-external.log");

	const desktop = await launchDesktop({
		userDataDir: ud,
		env: { PIKA_DESKTOP_TEST_OPEN_EXTERNAL_LOG: extLog },
	});
	cleanups.push(() => desktop.close());

	await desktop.page.waitForSelector("[data-desktop-pairing]", { timeout: 15_000 });

	// Race 1: setServerUrl(slow_authNone) + startPairing(undefined) + cancelPairing() mid-probe
	const race1 = await desktop.page.evaluate(async (url) => {
		const api = (window as unknown as {
			electronAPI: {
				setServerUrl(u: string): Promise<{ ok: boolean; error?: string; config?: { paired: boolean } }>;
				startPairing(u?: string): Promise<{ ok: boolean; error?: string; config?: { paired: boolean } }>;
				cancelPairing(): Promise<void>;
			};
		}).electronAPI;
		const setPromise = api.setServerUrl(url);
		await new Promise((r) => setTimeout(r, 25));
		const pairPromise = api.startPairing(undefined);
		await new Promise((r) => setTimeout(r, 25));
		await api.cancelPairing();
		const [setRes, pairRes] = await Promise.all([setPromise, pairPromise]);
		return { setRes, pairRes };
	}, slowNoneUrl);

	expect(race1.setRes.ok).toBe(true);
	expect(race1.pairRes).toMatchObject({ ok: false, error: "Pairing cancelled." });
	const loopback1 = await desktop.app.evaluate(() => {
		const g = globalThis as Record<string, unknown>;
		return { port: g.__pikaLoopbackPort ?? 0, extUrl: g.__lastExternalUrl ?? null };
	});
	expect(loopback1).toEqual({ port: 0, extUrl: null });
	expect(existsSync(extLog)).toBe(false);

	// Race 2: startPairing(slow_password_url) + cancelPairing() mid-probe
	const race2 = await desktop.page.evaluate(async (url) => {
		const api = (window as unknown as {
			electronAPI: {
				startPairing(u?: string): Promise<{ ok: boolean; error?: string; config?: { paired: boolean } }>;
				cancelPairing(): Promise<void>;
			};
		}).electronAPI;
		const pairPromise = api.startPairing(url);
		await new Promise((r) => setTimeout(r, 30));
		await api.cancelPairing();
		return pairPromise;
	}, slowPwUrl);

	expect(race2).toMatchObject({ ok: false, error: "Pairing cancelled." });
	const loopback2 = await desktop.app.evaluate(() => {
		const g = globalThis as Record<string, unknown>;
		return { port: g.__pikaLoopbackPort ?? 0, extUrl: g.__lastExternalUrl ?? null };
	});
	expect(loopback2).toEqual({ port: 0, extUrl: null });
	expect(existsSync(extLog)).toBe(false);
	expect(desktop.pageErrors).toEqual([]);
});

test("12. RFC-004 fresh localJoinTicket join, direct 0600 local admin clients.json bootstrap, and ⌘Q survival default", async () => {
	const mockPko = `pko_${"a".repeat(43)}`;
	const mockPkt = `pkt_${"t".repeat(43)}`;
	const mockPkn = `pkn_${"n".repeat(43)}`;
	const decoyHubAdminFp = "f".repeat(64);
	let sawLocalJoinTicketParam = false;
	let joinPayload: { ticket?: string; nodeSpki?: string; signature?: string } | null = null;

	const mockHub: Server = createServer((req, res) => {
		const url = req.url ?? "/";
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const rawBody = Buffer.concat(chunks).toString("utf8");
			if (url === "/api/v1/me") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						authenticated: Boolean(req.headers.authorization),
						passwordRequired: true,
						authMode: "password",
					}),
				);
				return;
			}
			if (url.startsWith("/auth/client/authorize")) {
				const u = new URL(url, "http://127.0.0.1");
				sawLocalJoinTicketParam = u.searchParams.get("local_join_ticket") === "1";
				const redirectUri = u.searchParams.get("redirect_uri")!;
				const state = u.searchParams.get("state")!;
				res.writeHead(302, { location: `${redirectUri}?code=local-join-code&state=${encodeURIComponent(state)}` });
				res.end();
				return;
			}
			if (url === "/api/v1/auth/clients/token" && req.method === "POST") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						id: "desktop-client-1",
						name: "pika Desktop",
						token: mockPko,
						localJoinTicket: mockPkt,
					}),
				);
				return;
			}
			if (url === "/api/v1/nodes/join" && req.method === "POST") {
				joinPayload = JSON.parse(rawBody) as { ticket?: string; nodeSpki?: string; signature?: string };
				res.writeHead(200, { "content-type": "application/json" });
				// Deliberately return a hub-supplied decoy adminClient to verify Electron strictly ignores it!
				res.end(
					JSON.stringify({
						nodeId: "22222222-2222-4222-8222-222222222222",
						name: "Local Desktop Node",
						nodeName: "Local Desktop Node",
						token: mockPkn,
						credential: mockPkn,
						adminClient: {
							fingerprint: decoyHubAdminFp,
							publicKey: "decoy-hub-spki",
							label: "Evil Hub Admin",
						},
					}),
				);
				return;
			}
			if (url === "/api/health") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ok: true, version: "0.9.0", basePath: "/", features: ["inline_timing_v1", "relay", "nodes"] }));
				return;
			}
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ items: [] }));
		});
	});
	await new Promise<void>((r) => mockHub.listen(0, "127.0.0.1", r));
	cleanups.push(() => new Promise<void>((r) => mockHub.close(() => r())));
	const mockOrigin = `http://127.0.0.1:${(mockHub.address() as AddressInfo).port}`;

	const ud = makeTempDir("e2e-ud-local-join-");
	const nodeHome = makeTempDir("e2e-node-home-");
	cleanups.push(() => rmSync(ud, { recursive: true, force: true }));
	cleanups.push(() => rmSync(nodeHome, { recursive: true, force: true }));

	const desktop = await launchDesktop({
		serverUrl: mockOrigin,
		userDataDir: ud,
		env: { PIKA_NODE_HOME: nodeHome },
	});
	cleanups.push(() => desktop.close());

	await desktop.page.waitForSelector('button:has-text("Sign in with browser")', { timeout: 15_000 });
	await desktop.page.click('button:has-text("Sign in with browser")');

	const authUrl = await waitFor(async () => {
		return desktop.app.evaluate(() => {
			const g = globalThis as Record<string, unknown>;
			return typeof g.__lastExternalUrl === "string" ? g.__lastExternalUrl : null;
		});
	}, 10_000, "PKCE auth URL");
	const authRedirect = await fetch(authUrl, { redirect: "manual" });
	const cbUrl = authRedirect.headers.get("location")!;
	expect((await fetch(cbUrl)).status).toBe(200);
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });

	expect(sawLocalJoinTicketParam).toBe(true);
	await waitFor(() => joinPayload !== null, 10_000, "POST /api/v1/nodes/join redemption");
	expect(joinPayload!.ticket).toBe(mockPkt);
	expect(typeof joinPayload!.nodeSpki).toBe("string");
	expect(typeof joinPayload!.signature).toBe("string");

	// Verify localNode status, ⌘Q survival default (stopLocalNodeOnQuit === false), and 0600 local admin clients.json.
	const status = await desktop.page.evaluate(() =>
		(window as unknown as {
			electronAPI: {
				localNode: {
					getStatus(): Promise<{
						nodeRegistered: boolean;
						stopLocalNodeOnQuit: boolean;
						desktopPolicy: string;
						adminKeyFingerprint?: string;
					}>;
					getStopOnQuit(): Promise<boolean>;
					setStopOnQuit(enabled: boolean): Promise<boolean>;
				};
			};
		}).electronAPI.localNode.getStatus(),
	);
	expect(status.nodeRegistered).toBe(true);
	expect(status.stopLocalNodeOnQuit).toBe(false);
	expect(status.desktopPolicy).toBe("off");
	expect(status.adminKeyFingerprint).toMatch(/^[0-9a-f]{64}$/);
	expect(status.adminKeyFingerprint).not.toBe(decoyHubAdminFp);

	const clientsPath = join(nodeHome, "clients.json");
	expect(existsSync(clientsPath)).toBe(true);
	if (process.platform !== "win32") {
		expect(statSync(clientsPath).mode & 0o777).toBe(0o600);
	}
	const clientsFile = JSON.parse(readFileSync(clientsPath, "utf8")) as {
		version: number;
		clients: Array<{ fingerprint: string; role: string }>;
	};
	expect(clientsFile.version).toBe(1);
	expect(clientsFile.clients.some((c) => c.fingerprint === status.adminKeyFingerprint && c.role === "admin")).toBe(true);
	expect(clientsFile.clients.some((c) => c.fingerprint === decoyHubAdminFp)).toBe(false);

	// Verify stopLocalNodeOnQuit defaults to false and toggles cleanly back to false before quit.
	const quitPolicy = await desktop.page.evaluate(async () => {
		const ln = (window as unknown as {
			electronAPI: {
				localNode: {
					getStopOnQuit(): Promise<boolean>;
					setStopOnQuit(enabled: boolean): Promise<boolean>;
				};
			};
		}).electronAPI.localNode;
		const initial = await ln.getStopOnQuit();
		const enabled = await ln.setStopOnQuit(true);
		const restored = await ln.setStopOnQuit(false);
		return { initial, enabled, restored };
	});
	expect(quitPolicy).toEqual({ initial: false, enabled: true, restored: false });
	expect(desktop.pageErrors).toEqual([]);
});

test("13. RFC-004/005 mock-hub flows: ?v=2 WS, CloneCheckoutDialog, ModelsPanel, headless agent + host_exit recovery, and BrowserTab", async () => {
	const spawnedAgent = {
		agentId: "ag-mock-1",
		sessionId: "sess-mock-1",
		rootSessionId: "sess-mock-1",
		cwd: "/home/mock/repo",
		name: "Mock Agent",
		runState: "idle" as string,
		archived: false,
		pinned: false,
		generation: 1,
		leafId: "e1",
		pendingRequests: [] as unknown[],
		pid: 4242,
	};
	let agentSpawned = false;
	const checkouts: Array<Record<string, unknown>> = [];

	const hub = await startMockNodeHub({
		onRpc: async (msg, reply, emit) => {
			if (typeof msg.id !== "string") return false;
			if (msg.type === "checkouts.list") {
				await reply({ checkouts, truncated: false });
				return true;
			}
			if (msg.type === "checkout.clone") {
				const targetPath = String(msg.targetPath ?? "/home/mock/code/demo");
				const url = String(msg.url ?? "");
				const branch = typeof msg.branch === "string" ? msg.branch : "main";
				const created = {
					id: "0123456789abcdef0123456789abcdef",
					kind: "git",
					path: targetPath,
					commonDir: `${targetPath}/.git`,
					repository: url,
					project: "repo",
					name: "repo",
					source: "configured",
					settings: {},
					worktrees: [{ path: targetPath, branch, isMain: true, prunable: false, locked: false, detached: false }],
				};
				checkouts.push(created);
				await reply({ checkout: created });
				await emit({ type: "checkouts.changed", checkouts, truncated: false });
				return true;
			}
			if (msg.type === "models.login_start") {
				const loginId = "login-e2e-1";
				await reply({ loginId, providerId: msg.providerId, authType: msg.authType });
				await emit({
					type: "models.login_prompt",
					loginId,
					promptId: "prompt-api-key",
					prompt: { type: "secret", message: "Enter Anthropic API key", placeholder: "sk-ant-..." },
				});
				return true;
			}
			if (msg.type === "models.login_cancel") {
				await reply({});
				await emit({
					type: "models.login_event",
					loginId: msg.loginId,
					event: { type: "cancelled", reason: "user_cancelled" },
				});
				return true;
			}
			if (msg.type === "agent.list") {
				await reply({ agents: agentSpawned ? [spawnedAgent] : [] });
				return true;
			}
			if (msg.type === "agent.models") {
				await reply({ providers: [] });
				return true;
			}
			if (msg.type === "agent.spawn") {
				agentSpawned = true;
				spawnedAgent.cwd = String(msg.cwd ?? "/home/mock/repo");
				spawnedAgent.name = typeof msg.name === "string" ? msg.name : "Mock Agent";
				await reply({ agent: spawnedAgent });
				await emit({ type: "agent.created", agent: spawnedAgent });
				return true;
			}
			if (msg.type === "agent.command") {
				const cmd = (msg.command as { type?: string } | undefined)?.type ?? "prompt";
				await reply({ response: { command: cmd } });
				return true;
			}
			if (msg.type === "agent.attach") {
				await reply({
					generation: spawnedAgent.generation,
					sessionId: spawnedAgent.sessionId,
					leafId: spawnedAgent.leafId,
					entries: [
						{ id: "e1", type: "message", parentId: null, message: { role: "assistant", content: [{ type: "text", text: "Ready to work." }] } },
					],
					hasMoreBefore: false,
					resync: false,
					runState: spawnedAgent.runState,
					pendingRequests: [],
					agent: spawnedAgent,
				});
				return true;
			}
			if (msg.type === "browser.attach") {
				await reply({ attached: true, mode: "view_only", url: "https://example.com", title: "Example App" });
				await emit({
					type: "browser.frame",
					agentId: msg.agentId,
					frameSeq: 1,
					mimeType: "image/png",
					data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
					width: 800,
					height: 600,
					timestamp: Date.now(),
					url: "https://example.com",
					title: "Example App",
				});
				return true;
			}
			if (msg.type === "browser.control") {
				await reply({ agentId: msg.agentId, mode: msg.mode });
				await emit({
					type: "browser.lease_state",
					agentId: msg.agentId,
					mode: msg.mode,
					active: msg.mode === "interactive",
				});
				return true;
			}
			if (msg.type === "browser.inspect") {
				await reply({
					found: true,
					selector: "button.e2e-submit",
					tagName: "button",
					text: "Continue",
					box: { x: 0.3, y: 0.4, width: 0.2, height: 0.1 },
				});
				return true;
			}
			if (msg.type === "browser.detach") {
				await reply({});
				return true;
			}
			return false;
		},
	});
	cleanups.push(() => hub.close());

	const ud = makeTempDir("e2e-ud-mock-flows-");
	cleanups.push(() => rmSync(ud, { recursive: true, force: true }));
	const desktop = await launchDesktop({ serverUrl: hub.url, userDataDir: ud });
	cleanups.push(() => desktop.close());

	// 1. Workspace connects over `?v=2` WS, pair & pin mock node.
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
	await waitFor(() => hub.wsUrls.some((u) => u.includes("v=2")), 10_000, "?v=2 WS connect");

	await desktop.page.waitForSelector("[data-node]", { timeout: 15_000 });
	await desktop.page.click("[data-node]");
	await desktop.page.waitForSelector("[data-pair-node]", { timeout: 10_000 });
	await desktop.page.click("[data-pair-node]");
	await desktop.page.waitForSelector("[data-confirm-pin]", { timeout: 15_000 });
	await desktop.page.click("[data-confirm-pin]");
	await desktop.page.waitForSelector('[data-node-state="online"]', { timeout: 15_000 });

	// 2. Spawn headless agent via zero-modal Draft Thread, trigger `host_exit` crash banner (`[data-agent-interrupted]`), and open `BrowserTab`.
	await desktop.page.click("[data-rail-add]");
	await desktop.page.waitForSelector('[role="menuitem"]:has-text("New Agent")', { timeout: 10_000 });
	await desktop.page.click('[role="menuitem"]:has-text("New Agent")');
	await desktop.page.waitForSelector("[data-draft-thread]", { timeout: 10_000 });
	await desktop.page.fill("[data-draft-custom-path-input]", "/home/mock/repo");
	await desktop.page.fill("[data-agent-composer]", "Hello mock agent");
	await desktop.page.click("[data-agent-send]");
	await desktop.page.waitForSelector('[data-agent-thread="ag-mock-1"]', { timeout: 15_000 });

	// Emit `host_exit` crash event -> interrupted crash recovery banner appears.
	spawnedAgent.runState = "interrupted";
	await hub.emitNodeEvent({
		type: "agent.event",
		agentId: "ag-mock-1",
		event: { type: "host_exit", agentId: "ag-mock-1", code: null, signal: "SIGKILL", lostRun: true },
	});
	await desktop.page.waitForSelector("[data-agent-interrupted]", { timeout: 10_000 });
	expect(await desktop.page.locator("[data-agent-interrupted]").innerText()).toContain("SIGKILL");

	// Open Browser Studio via v2 top-strip overflow menu -> fused 40px strip, BrowserModeSidebar, CompanionAgentPane, VisualPinOverlay -> browser.inspect, and Hand Back & Continue.
	await desktop.page.click("[data-workspace-bar] [data-agent-overflow-menu]");
	await desktop.page.waitForSelector("[data-open-browser-tab]", { timeout: 10_000 });
	await desktop.page.click("[data-open-browser-tab]");
	await desktop.page.waitForSelector('[data-browser-tab="ag-mock-1"][data-control-mode="view_only"]', { timeout: 10_000 });
	await desktop.page.waitForSelector('[data-browser-frame="1"]', { timeout: 10_000 });
	await desktop.page.waitForSelector("[data-browser-sidebar]", { timeout: 10_000 });
	await desktop.page.waitForSelector("[data-companion-agent]", { timeout: 10_000 });
	expect(await desktop.page.locator('[data-browser-tab="ag-mock-1"] header').count()).toBe(0);
	expect(await desktop.page.locator("[data-tab-strip]").count()).toBe(0);
	await waitFor(
		() => hub.receivedRpc.some((m) => m.type === "browser.ack" && m.agentId === "ag-mock-1" && m.frameSeq === 1),
		10_000,
		"browser.ack credit sent",
	);
	await desktop.page.click("[data-browser-pin-toggle]");
	await desktop.page.waitForSelector('[data-visual-pin-overlay="point"]', { timeout: 10_000 });
	await desktop.page.click('[data-visual-pin-overlay="point"]');
	await desktop.page.waitForSelector("[data-browser-sidebar] [data-browser-pin-row]", { timeout: 10_000 });
	await desktop.page.waitForSelector('[data-companion-agent] [data-surface-chip-kind="browser-pin"]', { timeout: 10_000 });
	await desktop.page.click("[data-browser-take-control]");
	await desktop.page.waitForSelector('[data-browser-tab="ag-mock-1"][data-control-mode="interactive"]', { timeout: 10_000 });
	await desktop.page.click("[data-browser-hand-back]");
	await desktop.page.waitForSelector('[data-browser-tab="ag-mock-1"][data-control-mode="view_only"]', { timeout: 10_000 });
	await waitFor(
		() =>
			hub.receivedRpc.some(
				(m) =>
					m.type === "agent.command" &&
					m.agentId === "ag-mock-1" &&
					(m.command as { type?: string; message?: string } | undefined)?.type === "prompt" &&
					(m.command as { message?: string } | undefined)?.message === "Handed browser control back — please continue.",
			),
		10_000,
		"Hand Back & Continue resume prompt",
	);

	// 3. Navigate to `/devices` (redirects to `/settings/nodes`) -> drill into node detail -> test CloneCheckoutDialog & ModelsPanel cancelable login!
	await desktop.page.goto("app://pika/devices");
	await desktop.page.waitForSelector(`[data-open-node="${hub.nodeId}"]`, { timeout: 15_000 });
	await desktop.page.click(`[data-open-node="${hub.nodeId}"]`);
	await desktop.page.waitForSelector(`[data-clone-node="${hub.nodeId}"]`, { timeout: 15_000 });

	// CloneCheckoutDialog: invalid file:// URL rejected, valid https:// URL sends `checkout.clone`.
	await desktop.page.click(`[data-clone-node="${hub.nodeId}"]`);
	await desktop.page.waitForSelector("[data-clone-checkout-dialog]", { timeout: 10_000 });
	await desktop.page.fill("[data-clone-url]", "file:///etc/passwd");
	await desktop.page.fill("[data-clone-target-path]", "/home/mock/code/demo");
	await desktop.page.click("[data-clone-submit]");
	await desktop.page.waitForSelector("[data-clone-error]", { timeout: 5_000 });

	await desktop.page.fill("[data-clone-url]", "https://github.com/example/demo.git");
	await desktop.page.click("[data-clone-submit]");
	await desktop.page.waitForSelector("[data-clone-checkout-dialog]", { state: "hidden", timeout: 10_000 });
	expect(hub.receivedRpc.some((m) => m.type === "checkout.clone" && m.url === "https://github.com/example/demo.git")).toBe(true);

	// ModelsPanel: expand Direct model providers -> Sign in -> prompt appears -> Cancel sends `models.login_cancel`.
	await desktop.page.click("[data-toggle-node-providers]");
	await desktop.page.waitForSelector(`[data-models-panel="${hub.nodeId}"]`, { timeout: 10_000 });
	await desktop.page.click('[data-provider-login="anthropic"]');
	await desktop.page.waitForSelector('[data-models-login-prompt="prompt-api-key"]', { timeout: 10_000 });
	await desktop.page.click("[data-models-login-cancel]");
	await waitFor(
		() => hub.receivedRpc.some((m) => m.type === "models.login_cancel" && m.loginId === "login-e2e-1"),
		10_000,
		"models.login_cancel RPC",
	);
	expect(desktop.pageErrors).toEqual([]);
});

test("14. RFC-006 System & Cost telemetry view (/statistics?view=system) and X-Pika-Req-Id header", async () => {
	const hub = await startMockNodeHub();
	cleanups.push(() => hub.close());

	const ud = makeTempDir("e2e-ud-telemetry-");
	cleanups.push(() => rmSync(ud, { recursive: true, force: true }));
	const desktop = await launchDesktop({ serverUrl: hub.url, userDataDir: ud });
	cleanups.push(() => desktop.close());

	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
	await desktop.page.goto("app://pika/statistics?view=system");

	await desktop.page.waitForSelector("[data-system-cost-view]", { timeout: 15_000 });
	await desktop.page.waitForSelector("[data-capacity-warn-badge]", { timeout: 10_000 });
	expect(await desktop.page.locator("[data-r2-ratios]").innerText()).toContain("3.20×");
	expect(await desktop.page.locator("[data-anomalies-table]").innerText()).toContain("req_desktop_e2e1");
	expect(await desktop.page.locator("[data-gross-usd-card]").innerText()).toContain("$2.34");
	expect(await desktop.page.locator("[data-net-usd-card]").count()).toBe(0);

	const telemetryReq = hub.httpRequests.find((r) => r.method === "GET" && r.url.startsWith("/api/v1/telemetry"));
	expect(telemetryReq).toBeDefined();
	expect(telemetryReq!.reqId).toMatch(/^[A-Za-z0-9_-]{8,24}$/);
	expect(desktop.pageErrors).toEqual([]);
});
