import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { WebSocketServer } from "ws";
import type { DesktopNotificationPayload } from "../../src/shared/ipc";
import {
	approveServerAuthorize,
	getMainGlobal,
	type LaunchedDesktop,
	launchDesktop,
	loginServerCookie,
	makeTempDir,
	pairDesktopWithServer,
	sleep,
	startInlineHttpServer,
	startMockNodeHub,
	startPikaNode,
	startPikaServer,
	waitFor,
	waitForLastExternalUrl,
	walkFiles,
} from "./harness";

const cleanups: Array<() => Promise<void> | void> = [];

function trackTempDir(prefix: string): string {
	const dir = makeTempDir(prefix);
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

async function launchTracked(opts: Parameters<typeof launchDesktop>[0] = {}): Promise<LaunchedDesktop> {
	const desktop = await launchDesktop(opts);
	cleanups.push(() => desktop.close());
	return desktop;
}

async function completeRedirectPairing(desktop: LaunchedDesktop): Promise<void> {
	await desktop.page.waitForSelector('button:has-text("Sign in with browser")', { timeout: 15_000 });
	await desktop.page.click('button:has-text("Sign in with browser")');
	const authUrl = await waitForLastExternalUrl(desktop);
	const cbUrl = (await fetch(authUrl, { redirect: "manual" })).headers.get("location")!;
	expect((await fetch(cbUrl)).status).toBe(200);
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
}

async function chooseFolder(desktop: LaunchedDesktop, path: string): Promise<void> {
	await desktop.page.click("[data-draft-target-trigger]");
	await desktop.page.click("[data-draft-custom-path-toggle]");
	await desktop.page.fill("[data-draft-custom-path-input]", path);
	await desktop.page.press("[data-draft-custom-path-input]", "Enter");
	await desktop.page.waitForSelector("[data-draft-target-popover]", { state: "hidden", timeout: 10_000 });
}

test.afterEach(async () => {
	while (cleanups.length > 0) await Promise.resolve(cleanups.pop()!()).catch(() => {});
});

test("1. app://pika protocol, SPA fallback, strict CSP, and zero Node globals in renderer", async () => {
	const srv = await startPikaServer({ auth: "none", nodes: true });
	cleanups.push(() => srv.cleanup());
	const desktop = await launchTracked({
		serverUrl: srv.url,
		userDataDir: trackTempDir("e2e-ud-csp-"),
		env: { PIKA_UPDATE_URL: `${srv.origin}/updates` },
	});

	expect(desktop.page.url()).toMatch(/^app:\/\/pika\//);
	expect(desktop.page.url()).not.toMatch(/^file:\/\//);

	const updateOrigin = await getMainGlobal<unknown>(desktop, "__pikaUpdateOrigin");
	expect(typeof updateOrigin === "string" ? updateOrigin : null).toBeNull();

	const csp = await desktop.page.evaluate(async () => (await fetch("app://pika/")).headers.get("content-security-policy") ?? "");
	for (const part of ["default-src 'self'", "script-src 'self' 'wasm-unsafe-eval'", "media-src 'self' blob:", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", srv.origin]) {
		expect(csp).toContain(part);
	}
	expect(csp).not.toContain("'unsafe-eval'");

	expect(
		await desktop.page.evaluate(() => {
			const g = globalThis as Record<string, unknown>;
			return { hasRequire: typeof g.require !== "undefined", hasProcess: typeof g.process !== "undefined", hasBuffer: typeof g.Buffer !== "undefined" };
		}),
	).toEqual({ hasRequire: false, hasProcess: false, hasBuffer: false });

	const cspProbes = await desktop.page.evaluate(async () => {
		const violations: string[] = [];
		const onViolation = (e: SecurityPolicyViolationEvent) => violations.push(e.violatedDirective);
		window.addEventListener("securitypolicyviolation", onViolation);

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

		let wasmAllowed = false;
		try {
			const minimalWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
			const { instance } = await WebAssembly.instantiate(minimalWasm);
			wasmAllowed = instance instanceof WebAssembly.Instance;
		} catch {
			wasmAllowed = false;
		}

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
			wasmAllowed,
			xssRan: Boolean((window as unknown as Record<string, unknown>).__cspXss),
			objLoaded: Boolean(obj.contentDocument),
			evilFetchBlocked,
			hasScriptViolation: violations.some((v) => v.startsWith("script-src")),
		};
	});
	expect(cspProbes).toEqual({
		evalBlocked: true,
		wasmAllowed: true,
		xssRan: false,
		objLoaded: false,
		evilFetchBlocked: true,
		hasScriptViolation: true,
	});

	// Without sign-in the app has no bearer, and the server compares origins. The app's page may write; a website may not.
	// The app vouches for its page only after the server has said that it has no sign-in.
	await waitFor(
		() => desktop.page.evaluate(async () => (await (window as unknown as { electronAPI: { getConfig(): Promise<{ paired: boolean }> } }).electronAPI.getConfig()).paired),
		10_000,
		"server confirmed as --auth none",
	);
	const agentReads = { uid: "default", after: 0, reads: [] };
	srv.createNodeToken("origin-check");
	const { items: nodes } = (await (await fetch(`${srv.url}/api/v1/nodes`)).json()) as { items: Array<{ id: string; name: string }> };
	expect(nodes.map((node) => node.name)).toEqual(["origin-check"]);
	const nodeId = nodes[0]!.id;
	const fromApp = await desktop.page.evaluate(async ({ url, requests }) => {
		const answers: Array<{ method: string; status: number; error: unknown }> = [];
		for (const { method, path, body } of requests) {
			const res = await fetch(`${url}/api/v1/${path}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
			const text = await res.text();
			answers.push({ method, status: res.status, error: text ? (JSON.parse(text) as { error?: unknown }).error : undefined });
		}
		return answers;
	}, {
		url: srv.url,
		requests: [
			{ method: "POST", path: "agent-reads", body: agentReads },
			{ method: "PUT", path: `workspaces/agents/${nodeId}/no-such-agent`, body: { workspaceId: null } },
			{ method: "PATCH", path: `nodes/${nodeId}`, body: { name: "origin-check-renamed" } },
			{ method: "DELETE", path: `nodes/${nodeId}`, body: {} },
		],
	});
	// The origin is checked before the agent is looked up, so the 404 of the PUT also says that the origin was accepted.
	expect(fromApp).toEqual([
		{ method: "POST", status: 200, error: undefined },
		{ method: "PUT", status: 404, error: "not_found" },
		{ method: "PATCH", status: 200, error: undefined },
		{ method: "DELETE", status: 204, error: undefined },
	]);
	const fromSite = await fetch(`${srv.url}/api/v1/agent-reads`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
		body: JSON.stringify(agentReads),
	});
	expect([fromSite.status, await fromSite.json()]).toEqual([403, { error: "forbidden_origin" }]);
	expect(desktop.consoleErrors.filter((text) => text.includes("403"))).toEqual([]);

	await desktop.page.goto("app://pika/s/nonexistent-route-e2e");
	await desktop.page.waitForTimeout(200);
	expect(desktop.page.url()).toMatch(/^app:\/\/pika\//);
	expect(await desktop.page.evaluate(() => document.body.innerText)).not.toContain("ERR_FILE_NOT_FOUND");
	expect(await desktop.page.evaluate(async () => (await fetch("app://pika/assets/does-not-exist-e2e.js")).status)).toBe(404);
	expect(desktop.pageErrors).toEqual([]);
});

test("2. External navigation lockdown (will-navigate, window.open, https-only openExternal)", async () => {
	const extLog = join(trackTempDir("e2e-ext-"), "open-external.log");
	const desktop = await launchTracked({ userDataDir: trackTempDir("e2e-ud-nav-"), env: { PIKA_DESKTOP_TEST_OPEN_EXTERNAL_LOG: extLog } });

	await desktop.page.evaluate(() => {
		window.open("https://example.com");
		for (const u of ["https://example.com", "file:///etc/passwd", "javascript:alert(1)"]) {
			try {
				window.location.assign(u);
			} catch {
				// blocked
			}
		}
		for (const href of ["https://docs.example.com/guide", "http://insecure.example.com/bad"]) {
			const a = document.createElement("a");
			a.href = href;
			a.target = "_blank";
			document.body.appendChild(a);
			a.click();
		}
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
	const desktop = await launchTracked({ serverUrl: srv.url, userDataDir: trackTempDir("e2e-ud-ws-") });

	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
	expect(desktop.page.url()).toContain("/workspace");
	for (const removed of ["[data-workspace-header]", "[data-workspace-status]", "[data-major-mode-bar]"]) {
		expect(await desktop.page.locator(removed).count()).toBe(0);
	}
	await desktop.page.waitForSelector('[data-mode-switcher-trigger][data-current-mode="agent"]', { timeout: 10_000 });

	const barBox = await desktop.page.locator("[data-workspace-bar]").first().boundingBox();
	expect(barBox).not.toBeNull();
	expect(barBox!.height).toBeGreaterThanOrEqual(36);
	expect(barBox!.height).toBeLessThanOrEqual(44);

	await desktop.page.click('[data-rail-domain="pika"]');
	await desktop.page.waitForSelector("[data-pika-archive-sidebar]", { timeout: 10_000 });
	await desktop.page.waitForSelector("[data-pika-archive-canvas]", { timeout: 10_000 });
	await desktop.page.click('[data-rail-domain="agents"]');
	await desktop.page.waitForSelector("[data-workspace-bar][data-borderless='true']", { timeout: 10_000 });

	const toggleShortcut = process.platform === "darwin" ? "Meta+Shift+D" : "Control+Shift+D";
	for (const [sel, expectWorkspace] of [
		["[data-sign-band]", false],
		["[data-workspace-bar]", true],
		["[data-sign-band]", false],
	] as const) {
		await desktop.page.keyboard.press(toggleShortcut);
		await desktop.page.waitForSelector(sel, { timeout: 10_000 });
		if (expectWorkspace) expect(desktop.page.url()).toContain("/workspace");
		else expect(desktop.page.url()).not.toContain("/workspace");
	}

	const clickToggleMenu = () =>
		desktop.app.evaluate(({ BrowserWindow, Menu }) => {
			const item = Menu.getApplicationMenu()?.items.find((m) => m.label === "View")?.submenu?.items.find((m) => m.label === "Toggle Dashboard / Workspace");
			if (!item) return null;
			item.click(item, BrowserWindow.getAllWindows()[0], {} as Electron.KeyboardEvent);
			return { accelerator: item.accelerator, enabled: item.enabled, registerAccelerator: (item as unknown as { registerAccelerator?: boolean }).registerAccelerator };
		});

	const menuMeta = await clickToggleMenu();
	expect(menuMeta).not.toBeNull();
	expect(menuMeta!.accelerator).toBe("CmdOrCtrl+Shift+D");
	expect(menuMeta!.enabled).toBe(true);
	if (process.platform !== "darwin") expect(menuMeta!.registerAccelerator).toBe(false);
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 10_000 });
	expect(desktop.page.url()).toContain("/workspace");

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
	await clickToggleMenu();
	await sleep(150);
	expect(desktop.page.url()).toContain("/workspace");
	await desktop.page.evaluate(() => document.getElementById("__test_aria_modal")?.remove());

	await desktop.page.evaluate(() => {
		const api = (window as unknown as {
			electronAPI: { setBadgeCount(n: number): void; notify(p: DesktopNotificationPayload): void; closeNotification(id: string): void };
		}).electronAPI;
		api.setBadgeCount(2);
		api.notify({ id: "e2e-notif", title: "Agent ready", body: "Done", target: "/workspace/test/agent:example?alert=1" });
		api.closeNotification("e2e-notif");
		api.setBadgeCount(0);
	});
	expect(desktop.pageErrors).toEqual([]);
});

test("4. Main-process pko_ custody, fetch/WS injection, /u/alice/ prefix, sign-out, & 4401 revocation", async () => {
	const srv = await startPikaServer({ basePath: "/u/alice", auth: "password", nodes: true });
	cleanups.push(() => srv.cleanup());
	const ud = trackTempDir("e2e-ud-pko-");

	let decoyAuthHeader: string | undefined;
	const decoy = await startInlineHttpServer((req, res) => {
		decoyAuthHeader = req.headers.authorization;
		res.writeHead(200, { "access-control-allow-origin": "*" }).end("ok");
	});
	cleanups.push(() => decoy.close());

	const desktop = await launchDesktop({ serverUrl: srv.url, userDataDir: ud });
	await desktop.page.waitForSelector('button:has-text("Sign in with browser")', { timeout: 15_000 });
	await desktop.page.click('button:has-text("Sign in with browser")');
	const port = await waitFor(async () => {
		const p = await getMainGlobal<unknown>(desktop, "__pikaLoopbackPort");
		return typeof p === "number" && p > 0 ? p : null;
	}, 5_000, "loopback port");
	expect((await fetch(`http://127.0.0.1:${port}/callback?code=fake&state=wrong-state`)).status).toBeGreaterThanOrEqual(400);
	await desktop.page.click('button:has-text("Cancel")');

	const { pkoId } = await pairDesktopWithServer(desktop, srv.url, srv.password);
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });

	const bridgeCheck = await desktop.page.evaluate(() => {
		const apiKeys = Object.keys((window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI ?? {});
		const chunks = [document.documentElement.innerHTML, JSON.stringify(apiKeys)];
		for (const store of [localStorage, sessionStorage]) {
			for (let i = 0; i < store.length; i++) {
				const k = store.key(i)!;
				chunks.push(k, store.getItem(k) ?? "");
			}
		}
		return { apiKeys, leaked: chunks.join("\n").includes("pko_") };
	});
	expect(bridgeCheck.leaked).toBe(false);
	for (const k of bridgeCheck.apiKeys) expect(k).not.toMatch(/token|secret|pko|password/i);

	await desktop.page.click("[data-app-menu-open]");
	await desktop.page.waitForSelector('[data-client-settings-nav="appearance"]', { timeout: 10_000 });
	await desktop.page.click('[data-client-settings-nav="appearance"]');
	await desktop.page.waitForSelector('[data-settings-theme-option="dark"]', { timeout: 10_000 });
	await desktop.page.click('[data-settings-theme-option="dark"]');
	expect((await desktop.page.evaluate(() => Object.keys(localStorage))).some((k) => k.startsWith("/u/alice:"))).toBe(true);

	expect(await desktop.page.evaluate(async (u) => (await fetch(`${u}/api/v1/sessions`)).status, srv.url)).toBe(200);
	await desktop.page.evaluate(async (p) => void (await fetch(`http://127.0.0.1:${p}/probe`).catch(() => {})), decoy.port);
	expect(decoyAuthHeader).toBeUndefined();

	await desktop.close();
	for (const file of walkFiles(ud)) expect(readFileSync(file).includes("pko_")).toBe(false);

	const desktop2 = await launchTracked({ serverUrl: srv.url, userDataDir: ud });
	await desktop2.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
	expect(await desktop2.page.evaluate(async (u) => (await fetch(`${u}/api/v1/sessions`)).status, srv.url)).toBe(200);

	const cookie = await loginServerCookie(srv.url, srv.password);
	expect((await fetch(`${srv.url}/api/v1/auth/clients/${pkoId}`, { method: "DELETE", headers: { cookie } })).status).toBe(204);
	await desktop2.page.waitForSelector("[data-desktop-pairing]", { timeout: 8_000 });

	await pairDesktopWithServer(desktop2, srv.url, srv.password);
	await desktop2.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
	await desktop2.page.click("[data-app-menu-open]");
	await desktop2.page.waitForSelector("[data-sign-out]", { timeout: 10_000 });
	await desktop2.page.click("[data-sign-out]");
	await desktop2.page.waitForSelector("[data-desktop-pairing]", { timeout: 10_000 });

	await waitFor(async () => ((await (await fetch(`${srv.url}/api/v1/auth/clients`, { headers: { cookie } })).json()) as { items: unknown[] }).items.length === 0, 10_000, "self token revoked on server");
});

test("5. agent.* thread & (agentId, requestId) blocking approval UI over real pika-node + mock-agent-host", async () => {
	const srv = await startPikaServer({ auth: "password", nodes: true, relay: true });
	cleanups.push(() => srv.cleanup());
	const node = await startPikaNode(srv.url, srv.createNodeToken("e2e-rpc-node"));
	cleanups.push(() => node.cleanup());

	const agentCwd = trackTempDir("e2e-agent-cwd-");
	const desktop = await launchTracked({ serverUrl: srv.url, userDataDir: trackTempDir("e2e-ud-agent-") });

	await pairDesktopWithServer(desktop, srv.url, srv.password);
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });

	// A new node has no project or agent, so nothing in the sidebar leads to it: the empty canvas lists it.
	await desktop.page.click('[data-choose-node]:has-text("e2e-rpc-node")', { timeout: 15_000 });
	await desktop.page.waitForSelector("[data-pair-node]", { timeout: 10_000 });
	await desktop.page.click("[data-pair-node]");

	const fpPrefix = await waitFor(async () => {
		const cmd = await desktop.page.getAttribute("[data-enrol-command]", "data-enrol-command").catch(() => null);
		return cmd ? (/pika-node clients add ([0-9a-f]{20,64})/i.exec(cmd)?.[1] ?? null) : null;
	}, 15_000, "enrolment fingerprint");
	node.clientsAdd(fpPrefix, true);
	await desktop.page.click("[data-enrol-done]");
	await desktop.page.waitForSelector("[data-confirm-pin]", { timeout: 15_000 });
	await desktop.page.click("[data-confirm-pin]");

	await desktop.page.waitForSelector('[data-node-state="online"]', { timeout: 15_000 });
	await desktop.page.click("[data-rail-add]");
	await desktop.page.waitForSelector('[role="menuitem"]:has-text("New Agent")', { timeout: 10_000 });
	await desktop.page.click('[role="menuitem"]:has-text("New Agent")');
	await desktop.page.waitForSelector("[data-draft-thread]", { timeout: 10_000 });
	await chooseFolder(desktop, agentCwd);

	await desktop.page.waitForSelector("[data-agent-composer]", { timeout: 15_000 });
	await desktop.page.fill("[data-agent-composer]", "TRIGGER_CONFIRM req-desktop-1");
	await desktop.page.click("[data-agent-send]");

	await desktop.page.waitForSelector("[data-approval-approve]", { timeout: 15_000 });
	expect(await desktop.page.locator("[data-workspace-status]").count()).toBe(0);
	await desktop.page.waitForSelector('[data-rail-needs-filter][aria-label="Needs you (1)"]', { timeout: 10_000 });

	await desktop.page.click("[data-approval-approve]");
	await desktop.page.waitForSelector('[data-agent-status="idle"]', { timeout: 15_000 });
	await desktop.page.waitForSelector('[data-rail-needs-filter][aria-label="Needs you"]', { timeout: 10_000 });

	await desktop.page.reload();
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
	expect(desktop.pageErrors).toEqual([]);
});

test("6. Linux basic_text safeStorage refusal keeps pko_ in memory only and refuses disk write", async () => {
	const srv = await startPikaServer({ auth: "password", nodes: true });
	cleanups.push(() => srv.cleanup());
	const ud = trackTempDir("e2e-ud-basic-");
	const desktop = await launchTracked({ serverUrl: srv.url, userDataDir: ud, env: { PIKA_DESKTOP_FORCE_STORAGE_BACKEND: "basic_text" } });

	await desktop.page.waitForSelector("[data-storage-warning]", { timeout: 15_000 });
	const cfgBefore = await desktop.page.evaluate(() =>
		(window as unknown as { electronAPI: { getConfig(): Promise<{ persistenceRefused?: boolean }> } }).electronAPI.getConfig(),
	);
	expect(cfgBefore.persistenceRefused).toBe(true);

	await pairDesktopWithServer(desktop, srv.url, srv.password);
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });

	expect(Boolean(await getMainGlobal(desktop, "__pikaPersistedPlaintextToken"))).toBe(false);
	expect(existsSync(join(ud, "owner-credential.enc"))).toBe(false);
	for (const file of walkFiles(ud)) expect(readFileSync(file).includes("pko_")).toBe(false);
	expect(await desktop.page.evaluate(async (u) => (await fetch(`${u}/api/v1/sessions`)).status, srv.url)).toBe(200);
});

test("7. Preload surface hides __pikaPreloadBridge and WebSocketBridge enforces CSP/origin/scheme lock", async () => {
	const srv = await startPikaServer({ basePath: "/u/alice", auth: "password", nodes: true });
	cleanups.push(() => srv.cleanup());

	let thirdPartyConnections = 0;
	const thirdPartyWs = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	thirdPartyWs.on("connection", (ws) => (thirdPartyConnections++, ws.send("evil-hello")));
	await new Promise<void>((r) => thirdPartyWs.once("listening", r));
	cleanups.push(() => new Promise<void>((r) => thirdPartyWs.close(() => r())));
	const thirdPartyPort = (thirdPartyWs.address() as AddressInfo).port;

	const desktop = await launchTracked({ serverUrl: srv.url, userDataDir: trackTempDir("e2e-ud-ws-lock-") });
	await pairDesktopWithServer(desktop, srv.url, srv.password);
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });

	const surface = await desktop.page.evaluate(() => {
		const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
		const desc = Object.getOwnPropertyDescriptor(window, "electronAPI");
		return {
			hasPreloadBridge: Object.getOwnPropertyNames(window).includes("__pikaPreloadBridge"),
			apiKeys: Object.keys(api).sort(),
			frozen: Object.isFrozen(api),
			localNodeFrozen: Object.isFrozen(api.localNode),
			updaterFrozen: Object.isFrozen(api.updater),
			updaterKeys: Object.keys(api.updater as object).sort(),
			configurable: desc?.configurable,
			writable: desc?.writable,
		};
	});
	expect(surface).toEqual({
		hasPreloadBridge: false,
		apiKeys: [
			"cancelPairing", "closeNotification", "createWebSocket", "getConfig", "localNode", "notify",
			"onConfigChange", "onNavigate", "onToggleWorkspace", "openExternal", "pickDirectory", "platform",
			"setBadgeCount", "setServerUrl", "signOut", "startPairing", "updater",
		],
		frozen: true,
		localNodeFrozen: true,
		updaterFrozen: true,
		updaterKeys: ["check", "getState", "onStatus", "restart"],
		configurable: false,
		writable: false,
	});

	const pikaPort = Number(new URL(srv.origin).port);
	const wsTargets = [
		`ws://127.0.0.1:${thirdPartyPort}/steal`,
		`ws://127.0.0.1:${pikaPort}/u/bob/api/v1/node/connect?v=2`,
		`ws://127.0.0.1:${pikaPort}/u/alice/api/v1/node/connect?v=3`,
		`ws://127.0.0.1:${pikaPort}/u/alice/api/v1/node/connect?v=2#frag`,
		`ws://127.0.0.1:${pikaPort}/u/alice/api/public/stream`,
		`ws://127.0.0.1:${pikaPort}/u/alice//api/public/stream`,
		`ws://127.0.0.1:${pikaPort}/u/alice/api/node/ws`,
		`wss://127.0.0.1:${pikaPort}/u/alice/api/v1/node/connect?v=2`,
	];

	const results = await desktop.page.evaluate(async (urls) => {
		const api = (window as unknown as { electronAPI: { createWebSocket(u: string): { onopen: (() => void) | null; onclose: ((ev: { code: number }) => void) | null } } }).electronAPI;
		return Promise.all(
			urls.map((u) => new Promise<{ url: string; opened: boolean; code: number }>((resolve) => {
				const ws = api.createWebSocket(u);
				let opened = false;
				ws.onopen = () => (opened = true);
				ws.onclose = (ev) => resolve({ url: u, opened, code: ev.code });
			})),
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

	const hubBReqs: Array<{ url: string; auth: string | null }> = [];
	const hubB = await startInlineHttpServer((req, res) => {
		hubBReqs.push({ url: req.url ?? "", auth: req.headers.authorization ?? null });
		if (req.url === "/api/v1/me") {
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ authenticated: false, passwordRequired: true, authMode: "password" }));
			return;
		}
		res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
	});
	cleanups.push(() => hubB.close());

	const desktop = await launchTracked({ serverUrl: hubA.url, userDataDir: trackTempDir("e2e-ud-switch-") });
	const cookieA = await loginServerCookie(hubA.url, hubA.password);
	await desktop.page.waitForSelector('button:has-text("Sign in with browser")', { timeout: 15_000 });
	await desktop.page.click('button:has-text("Sign in with browser")');

	const callbackLocationA = await approveServerAuthorize(await waitForLastExternalUrl(desktop, "hubA __lastExternalUrl"), cookieA);
	expect(callbackLocationA).toBeTruthy();

	const switchResult = await desktop.page.evaluate(
		(u) => (window as unknown as { electronAPI: { setServerUrl(url: string): Promise<{ ok: boolean; config?: { origin: string; paired: boolean } }> } }).electronAPI.setServerUrl(u),
		hubB.origin,
	);
	expect(switchResult).toMatchObject({ ok: true, config: { origin: hubB.origin, paired: false } });

	let cbStatus = -1;
	try {
		cbStatus = (await fetch(callbackLocationA)).status;
	} catch {
		cbStatus = -1;
	}
	expect(cbStatus === -1 || cbStatus >= 400).toBe(true);

	await desktop.page.reload();
	await desktop.page.waitForSelector("[data-desktop-pairing]", { timeout: 10_000 });
	await desktop.page.evaluate(async (u) => void (await fetch(`${u}/api/v1/sessions`).catch(() => {})), hubB.origin);
	expect(await desktop.page.evaluate(() => (window as unknown as { electronAPI: { getConfig(): Promise<unknown> } }).electronAPI.getConfig())).toMatchObject({
		origin: hubB.origin,
		paired: false,
	});
	expect(hubBReqs.every((r) => r.auth === null)).toBe(true);
});

test("9. Live fetch exclusion hardening (//, case, trailing /, %2f) & authMode=none skips PKCE", async () => {
	const mockToken = `pko_${"m".repeat(43)}`;
	const recorded: Array<{ url: string; auth: string | null }> = [];
	const mockHub = await startInlineHttpServer((req, res) => {
		const url = req.url ?? "/";
		const auth = req.headers.authorization ?? null;
		recorded.push({ url, auth });
		if (url === "/u/alice/api/health") {
			return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, version: "0.4.0", features: ["nodes", "relay", "agent", "bots"] }));
		}
		if (url === "/u/alice/api/v1/me") {
			return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ authenticated: Boolean(auth), passwordRequired: true, authMode: "password" }));
		}
		if (url.startsWith("/u/alice/auth/client/authorize")) {
			const u = new URL(url, "http://127.0.0.1");
			return void res.writeHead(302, { location: `${u.searchParams.get("redirect_uri")}?code=mock-code&state=${encodeURIComponent(u.searchParams.get("state")!)}` }).end();
		}
		if (url === "/u/alice/auth/clients/token" && req.method === "POST") {
			return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: "mock-id", name: "pika Desktop", token: mockToken }));
		}
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: [] }));
	});
	cleanups.push(() => mockHub.close());
	const mockBase = `${mockHub.origin}/u/alice`;

	const desktop1 = await launchTracked({ serverUrl: mockBase, userDataDir: trackTempDir("e2e-ud-exclusions-") });
	await completeRedirectPairing(desktop1);

	const excludedRelPaths = [
		"//api/public/sessions",
		"/API/PUBLIC/sessions",
		"/api/public/webhooks/wh_1",
		"/auth/clients/token/",
		"/api/node/join",
		"/api/node/ws",
		"/api/v1/login/",
		"/api/v1/logout/",
		"/api%2fpublic/sessions",
	];
	recorded.length = 0;
	await desktop1.page.evaluate(async ([base, paths]) => {
		for (const p of paths) await fetch(`${base}${p}`);
	}, [mockBase, ["/api/v1/sessions", ...excludedRelPaths]] as const);

	expect(recorded.find((r) => r.url === "/u/alice/api/v1/sessions")?.auth).toBe(`Bearer ${mockToken}`);
	for (const rel of excludedRelPaths) {
		const full = `/u/alice${rel}`;
		const hit = recorded.find((r) => r.url === full);
		expect(hit, `Expected request to ${full}`).toBeDefined();
		expect(hit!.auth, `Expected no Authorization header on ${full}`).toBeNull();
	}
	await desktop1.close();

	// Part B: authMode === "none" transitions cleanly without loopback or openExternal
	const srvNone = await startPikaServer({ auth: "none", nodes: true });
	cleanups.push(() => srvNone.cleanup());
	const extLogNone = join(trackTempDir("e2e-ext-none-"), "open-external.log");
	const desktop2 = await launchTracked({ userDataDir: trackTempDir("e2e-ud-none-"), env: { PIKA_DESKTOP_TEST_OPEN_EXTERNAL_LOG: extLogNone } });

	await desktop2.page.waitForSelector("#pika-server-url", { timeout: 15_000 });
	await desktop2.page.fill("#pika-server-url", srvNone.url);
	await desktop2.page.click('button:has-text("Sign in with browser")');
	await desktop2.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
	expect(desktop2.page.url()).toContain("/workspace");
	expect((await getMainGlobal(desktop2, "__pikaLoopbackPort")) ?? 0).toBe(0);
	expect(existsSync(extLogNone)).toBe(false);

	const directResult = await desktop2.page.evaluate(() =>
		(window as unknown as { electronAPI: { startPairing(): Promise<{ ok: boolean; config?: { paired: boolean } }> } }).electronAPI.startPairing(),
	);
	expect(directResult).toMatchObject({ ok: true, config: { paired: true } });
	expect((await getMainGlobal(desktop2, "__pikaLoopbackPort")) ?? 0).toBe(0);
	expect(existsSync(extLogNone)).toBe(false);
});

test("10. WebSocketBridge client-initiated ws.close(1000) & addInitScript pre-port2 ws.close() fire onclose and reach readyState 3", async () => {
	const mockHub = await startInlineHttpServer((req, res) => {
		const body =
			req.url === "/u/alice/api/health"
				? { ok: true, version: "0.4.0", features: ["nodes", "relay", "agent", "bots"] }
				: req.url === "/u/alice/api/v1/me"
					? { authenticated: true, passwordRequired: false, authMode: "none" }
					: { items: [] };
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
	});
	const wss = new WebSocketServer({ server: mockHub.server, path: "/u/alice/api/v1/node/connect" });
	let seenV2Query = false;
	wss.on("connection", (ws, req) => {
		if ((req.url ?? "").includes("v=2")) seenV2Query = true;
		ws.on("message", (raw) => raw.toString("utf8") === '{"type":"ping"}' && ws.send('{"type":"pong"}'));
		ws.send("welcome-frame");
	});
	cleanups.push(async () => {
		await new Promise<void>((r) => wss.close(() => r()));
		await mockHub.close();
	});
	const wsUrl = `ws://127.0.0.1:${mockHub.port}/u/alice/api/v1/node/connect?v=2`;
	const desktop = await launchTracked({ serverUrl: `${mockHub.origin}/u/alice`, userDataDir: trackTempDir("e2e-ud-ws-close-") });
	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });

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
		return new Promise<Record<string, unknown>>((resolve) => {
			const ws = api.createWebSocket(url);
			const out: Record<string, unknown> = { opened: false, gotMsg: null, oncloseFired: false, closeCode: null, closeReason: null, wasClean: null };
			const done = () => resolve({ ...out, readyStateAfterClose: ws.readyState });
			const timer = setTimeout(done, 3000);
			ws.onopen = () => (out.opened = true);
			ws.onmessage = (ev) => ((out.gotMsg = ev.data), ws.close(1000, "bye"));
			ws.onclose = (ev) => {
				Object.assign(out, { oncloseFired: true, closeCode: ev.code, closeReason: ev.reason, wasClean: ev.wasClean });
				clearTimeout(timer);
				done();
			};
		});
	}, wsUrl);
	expect(closeResult).toEqual({ opened: true, gotMsg: "welcome-frame", oncloseFired: true, closeCode: 1000, closeReason: "bye", wasClean: true, readyStateAfterClose: 3 });

	await desktop.page.addInitScript((url) => {
		if (window.location.protocol !== "app:" || window.location.hostname !== "pika") return;
		const api = (window as unknown as { electronAPI?: { createWebSocket(u: string): { readyState: number; onopen: (() => void) | null; onclose: ((ev: { code: number; wasClean: boolean }) => void) | null; close(c?: number, r?: string): void } } }).electronAPI;
		if (!api) return;
		const ws = api.createWebSocket(url);
		const events: string[] = [];
		ws.onopen = () => events.push("open");
		ws.onclose = (ev) => {
			events.push(`close:${ev.code}`);
			(window as unknown as Record<string, unknown>).__earlyWsResult = { events, code: ev.code, wasClean: ev.wasClean, readyState: ws.readyState };
		};
		ws.close(1000, "early");
		(window as unknown as Record<string, unknown>).__earlyWsImmediateState = ws.readyState;
	}, wsUrl);

	await desktop.page.reload();
	await desktop.page.waitForFunction(() => Boolean((window as unknown as Record<string, unknown>).__earlyWsResult), undefined, { timeout: 10_000 });
	const earlyCheck = await desktop.page.evaluate(() => {
		const g = window as unknown as Record<string, unknown>;
		return { immediateState: g.__earlyWsImmediateState, result: g.__earlyWsResult as { events: string[]; readyState: number } };
	});
	expect(earlyCheck.immediateState).toBe(2);
	expect(earlyCheck.result.readyState).toBe(3);
	expect(earlyCheck.result.events).not.toContain("open");
	expect(earlyCheck.result.events.some((e) => e.startsWith("close:"))).toBe(true);
	expect(seenV2Query).toBe(true);
	expect(desktop.pageErrors).toEqual([]);
});

test("11. cancelPairing() mid-probe aborts both setServerUrl(slow_authNone)+startPairing(undefined) and startPairing(slow_password_url)", async () => {
	const makeSlowHub = (authMode: "none" | "password") =>
		startInlineHttpServer((req, res) => {
			if (req.url !== "/api/v1/me") return void res.writeHead(404).end();
			const timer = setTimeout(() => {
				if (!res.writableEnded) {
					res.writeHead(200, { "content-type": "application/json" }).end(
						JSON.stringify(authMode === "none" ? { authenticated: true, passwordRequired: false, authMode: "none" } : { authenticated: false, passwordRequired: true, authMode: "password" }),
					);
				}
			}, 240);
			req.on("close", () => clearTimeout(timer));
		});
	const [slowNoneHub, slowPwHub] = await Promise.all([makeSlowHub("none"), makeSlowHub("password")]);
	cleanups.push(() => Promise.all([slowNoneHub.close(), slowPwHub.close()]).then(() => {}));

	const extLog = join(trackTempDir("e2e-ext-cancel-probe-"), "open-external.log");
	const desktop = await launchTracked({ userDataDir: trackTempDir("e2e-ud-cancel-probe-"), env: { PIKA_DESKTOP_TEST_OPEN_EXTERNAL_LOG: extLog } });
	await desktop.page.waitForSelector("[data-desktop-pairing]", { timeout: 15_000 });

	const assertCleanLoopback = async () => {
		expect({
			port: (await getMainGlobal(desktop, "__pikaLoopbackPort")) ?? 0,
			extUrl: (await getMainGlobal(desktop, "__lastExternalUrl")) ?? null,
		}).toEqual({ port: 0, extUrl: null });
		expect(existsSync(extLog)).toBe(false);
	};

	const race1 = await desktop.page.evaluate(async (url) => {
		const api = (window as unknown as { electronAPI: { setServerUrl(u: string): Promise<{ ok: boolean }>; startPairing(u?: string): Promise<unknown>; cancelPairing(): Promise<void> } }).electronAPI;
		const setPromise = api.setServerUrl(url);
		await new Promise((r) => setTimeout(r, 25));
		const pairPromise = api.startPairing(undefined);
		await new Promise((r) => setTimeout(r, 25));
		await api.cancelPairing();
		const [setRes, pairRes] = await Promise.all([setPromise, pairPromise]);
		return { setRes, pairRes };
	}, slowNoneHub.origin);
	expect(race1.setRes.ok).toBe(true);
	expect(race1.pairRes).toMatchObject({ ok: false, error: "Pairing cancelled." });
	await assertCleanLoopback();

	const race2 = await desktop.page.evaluate(async (url) => {
		const api = (window as unknown as { electronAPI: { startPairing(u?: string): Promise<unknown>; cancelPairing(): Promise<void> } }).electronAPI;
		const pairPromise = api.startPairing(url);
		await new Promise((r) => setTimeout(r, 30));
		await api.cancelPairing();
		return pairPromise;
	}, slowPwHub.origin);
	expect(race2).toMatchObject({ ok: false, error: "Pairing cancelled." });
	await assertCleanLoopback();
	expect(desktop.pageErrors).toEqual([]);
});

test("12. RFC-004 fresh localJoinTicket join, direct 0600 local admin node.sqlite bootstrap, and ⌘Q survival default", async () => {
	const mockPko = `pko_${"a".repeat(43)}`;
	const mockPkt = `pkt_${"t".repeat(43)}`;
	const mockPkn = `pkn_${"n".repeat(43)}`;
	const decoyHubAdminFp = "f".repeat(64);
	let sawLocalJoinTicketParam = false;
	let joinPayload: { ticket?: string; nodePublicKey?: string; signature?: string } | null = null;

	const mockHub = await startInlineHttpServer((req, res) => {
		const url = req.url ?? "/";
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const json = (body: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
			if (url === "/api/v1/me") return void json({ authenticated: Boolean(req.headers.authorization), passwordRequired: true, authMode: "password" });
			if (url.startsWith("/auth/client/authorize")) {
				const u = new URL(url, "http://127.0.0.1");
				sawLocalJoinTicketParam = u.searchParams.get("local_join_ticket") === "1";
				return void res.writeHead(302, { location: `${u.searchParams.get("redirect_uri")}?code=local-join-code&state=${encodeURIComponent(u.searchParams.get("state")!)}` }).end();
			}
			if (url === "/auth/clients/token" && req.method === "POST") {
				return void json({ id: "desktop-client-1", name: "pika Desktop", token: mockPko, localJoinTicket: mockPkt });
			}
			if (url === "/api/node/join" && req.method === "POST") {
				joinPayload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { ticket?: string; nodePublicKey?: string; signature?: string };
				return void json({
					nodeId: "22222222-2222-4222-8222-222222222222",
					name: "Local Desktop Node",
					credential: mockPkn,
					adminClient: { fingerprint: decoyHubAdminFp, publicKey: "decoy-hub-spki", label: "Evil Hub Admin" },
				});
			}
			if (url === "/api/health") return void json({ ok: true, version: "0.9.0", basePath: "/", features: ["inline_timing_v1", "relay", "nodes"] });
			json({ items: [] });
		});
	});
	cleanups.push(() => mockHub.close());

	const nodeHome = trackTempDir("e2e-node-home-");
	const desktop = await launchTracked({ serverUrl: mockHub.origin, userDataDir: trackTempDir("e2e-ud-local-join-"), env: { PIKA_NODE_HOME: nodeHome } });
	await completeRedirectPairing(desktop);

	expect(sawLocalJoinTicketParam).toBe(true);
	await waitFor(() => joinPayload !== null, 10_000, "POST /api/node/join redemption");
	expect(joinPayload!.ticket).toBe(mockPkt);
	expect(typeof joinPayload!.nodePublicKey).toBe("string");
	expect(typeof joinPayload!.signature).toBe("string");

	const status = await desktop.page.evaluate(() =>
		(window as unknown as { electronAPI: { localNode: { getStatus(): Promise<{ nodeRegistered: boolean; stopLocalNodeOnQuit: boolean; desktopPolicy: string; adminKeyFingerprint?: string }> } } }).electronAPI.localNode.getStatus(),
	);
	expect(status).toMatchObject({ nodeRegistered: true, stopLocalNodeOnQuit: false, desktopPolicy: "off" });
	expect(status.adminKeyFingerprint).toMatch(/^[0-9a-f]{64}$/);
	expect(status.adminKeyFingerprint).not.toBe(decoyHubAdminFp);

	const dbPath = join(nodeHome, "node.sqlite");
	expect(existsSync(dbPath)).toBe(true);
	if (process.platform !== "win32") expect(statSync(dbPath).mode & 0o777).toBe(0o600);
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const verRow = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
		expect(verRow?.user_version).toBe(1);
		const clientRows = db.prepare("SELECT fingerprint, role FROM clients").all() as Array<{ fingerprint: string; role: string }>;
		expect(clientRows.some((c) => c.fingerprint === status.adminKeyFingerprint && c.role === "admin")).toBe(true);
		expect(clientRows.some((c) => c.fingerprint === decoyHubAdminFp)).toBe(false);
	} finally {
		db.close();
	}

	const quitPolicy = await desktop.page.evaluate(async () => {
		const ln = (window as unknown as { electronAPI: { localNode: { getStopOnQuit(): Promise<boolean>; setStopOnQuit(v: boolean): Promise<boolean> } } }).electronAPI.localNode;
		return { initial: await ln.getStopOnQuit(), enabled: await ln.setStopOnQuit(true), restored: await ln.setStopOnQuit(false) };
	});
	expect(quitPolicy).toEqual({ initial: false, enabled: true, restored: false });
	expect(desktop.pageErrors).toEqual([]);
});

test("13. RFC-004/005 mock-hub flows: ?v=2 WS, CloneCheckoutDialog, unified providers, headless agent + host_exit recovery, and BrowserTab", async () => {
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
			switch (msg.type) {
				case "checkouts.list":
					return await reply({ checkouts, truncated: false }), true;
				case "checkout.clone": {
					const targetPath = String(msg.targetPath ?? "/home/mock/code/demo");
					const created = {
						id: "0123456789abcdef0123456789abcdef",
						kind: "git",
						path: targetPath,
						commonDir: `${targetPath}/.git`,
						repository: String(msg.url ?? ""),
						project: "repo",
						name: "repo",
						source: "configured",
						settings: {},
						worktrees: [{ path: targetPath, branch: typeof msg.branch === "string" ? msg.branch : "main", isMain: true, prunable: false, locked: false, detached: false }],
					};
					checkouts.push(created);
					await reply({ checkout: created });
					await emit({ type: "checkouts.changed", checkouts, truncated: false });
					return true;
				}
				case "agent.list":
					return await reply({ agents: agentSpawned ? [spawnedAgent] : [] }), true;
				case "agent.models":
					return await reply({ providers: [] }), true;
				case "agent.spawn": {
					agentSpawned = true;
					const profile = msg.profile as { kind?: string; cwd?: string } | undefined;
					spawnedAgent.cwd = String(profile?.cwd ?? "/home/mock/repo");
					spawnedAgent.name = typeof msg.name === "string" ? msg.name : "Mock Agent";
					await reply({ agent: spawnedAgent });
					await emit({ type: "agent.created", agent: spawnedAgent });
					return true;
				}
				case "agent.command":
					return await reply({ response: { command: (msg.command as { type?: string } | undefined)?.type ?? "prompt" } }), true;
				case "agent.attach":
					return (
						await reply({
							generation: spawnedAgent.generation,
							sessionId: spawnedAgent.sessionId,
							leafId: spawnedAgent.leafId,
							entries: [{ id: "e1", type: "message", parentId: null, message: { role: "assistant", content: [{ type: "text", text: "Ready to work." }] } }],
							hasMoreBefore: false,
							resync: false,
							runState: spawnedAgent.runState,
							pendingRequests: [],
							agent: spawnedAgent,
						}),
						true
					);
				case "browser.attach":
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
				case "browser.control":
					await reply({ agentId: msg.agentId, mode: msg.mode });
					await emit({ type: "browser.lease_state", agentId: msg.agentId, mode: msg.mode, active: msg.mode === "interactive" });
					return true;
				case "browser.inspect":
					return await reply({ found: true, selector: "button.e2e-submit", tagName: "button", text: "Continue", box: { x: 0.3, y: 0.4, width: 0.2, height: 0.1 } }), true;
				case "browser.detach":
					return await reply({}), true;
				default:
					return false;
			}
		},
	});
	cleanups.push(() => hub.close());

	const desktop = await launchTracked({ serverUrl: hub.url, userDataDir: trackTempDir("e2e-ud-mock-flows-") });

	await desktop.page.waitForSelector("[data-workspace-bar]", { timeout: 15_000 });
	await waitFor(() => hub.wsUrls.some((u) => u.includes("v=2")), 10_000, "?v=2 WS connect");

	for (const sel of [`[data-choose-node="${hub.nodeId}"]`, "[data-pair-node]", "[data-confirm-pin]"]) {
		await desktop.page.waitForSelector(sel, { timeout: 15_000 });
		await desktop.page.click(sel);
	}
	await desktop.page.waitForSelector('[data-node-state="online"]', { timeout: 15_000 });

	await desktop.page.click("[data-rail-add]");
	await desktop.page.waitForSelector('[role="menuitem"]:has-text("New Agent")', { timeout: 10_000 });
	await desktop.page.click('[role="menuitem"]:has-text("New Agent")');
	await desktop.page.waitForSelector("[data-draft-thread]", { timeout: 10_000 });
	await chooseFolder(desktop, "/home/mock/repo");
	await desktop.page.fill("[data-agent-composer]", "Hello mock agent");
	await desktop.page.click("[data-agent-send]");
	await desktop.page.waitForSelector('[data-agent-thread="ag-mock-1"]', { timeout: 15_000 });

	spawnedAgent.runState = "interrupted";
	await hub.emitNodeEvent({ type: "agent.event", agentId: "ag-mock-1", event: { type: "host_exit", agentId: "ag-mock-1", code: null, signal: "SIGKILL", lostRun: true } });
	await desktop.page.waitForSelector("[data-agent-interrupted]", { timeout: 10_000 });
	expect(await desktop.page.locator("[data-agent-interrupted]").innerText()).toContain("SIGKILL");

	await desktop.page.click("[data-workspace-bar] [data-agent-overflow-menu]");
	await desktop.page.waitForSelector("[data-open-browser-tab]", { timeout: 10_000 });
	await desktop.page.click("[data-open-browser-tab]");
	for (const sel of ['[data-browser-tab="ag-mock-1"][data-control-mode="view_only"]', '[data-browser-frame="1"]', "[data-browser-sidebar]", "[data-companion-agent]"]) {
		await desktop.page.waitForSelector(sel, { timeout: 10_000 });
	}
	expect(await desktop.page.locator('[data-browser-tab="ag-mock-1"] header').count()).toBe(0);
	expect(await desktop.page.locator("[data-tab-strip]").count()).toBe(0);
	await waitFor(() => hub.receivedRpc.some((m) => m.type === "browser.ack" && m.agentId === "ag-mock-1" && m.frameSeq === 1), 10_000, "browser.ack credit sent");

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

	await desktop.page.goto("app://pika/settings/nodes");
	for (const sel of [`[data-open-node="${hub.nodeId}"]`, `[data-clone-node="${hub.nodeId}"]`]) {
		await desktop.page.waitForSelector(sel, { timeout: 15_000 });
		await desktop.page.click(sel);
	}
	await desktop.page.waitForSelector("[data-clone-checkout-dialog]", { timeout: 10_000 });
	await desktop.page.fill("[data-clone-url]", "file:///etc/passwd");
	await desktop.page.fill("[data-clone-target-path]", "/home/mock/code/demo");
	await desktop.page.click("[data-clone-submit]");
	await desktop.page.waitForSelector("[data-clone-error]", { timeout: 5_000 });

	await desktop.page.fill("[data-clone-url]", "https://github.com/example/demo.git");
	await desktop.page.click("[data-clone-submit]");
	await desktop.page.waitForSelector("[data-clone-checkout-dialog]", { state: "hidden", timeout: 10_000 });
	expect(hub.receivedRpc.some((m) => m.type === "checkout.clone" && m.url === "https://github.com/example/demo.git")).toBe(true);

	// A node has no providers of its own: one list serves all. Settings was opened by its address, and the palette leads there.
	expect(await desktop.page.locator("[data-toggle-node-providers], [data-provider-login]").count()).toBe(0);
	await desktop.page.keyboard.press("ControlOrMeta+k");
	await desktop.page.fill("[data-command-palette-input]", "Models & Providers");
	await desktop.page.keyboard.press("Enter");
	await desktop.page.waitForSelector("[data-command-palette]", { state: "hidden", timeout: 10_000 });
	await desktop.page.waitForSelector("[data-unified-providers-section] [data-providers-empty]", { timeout: 15_000 });
	await desktop.page.click("[data-provider-add-magpie]");
	await desktop.page.waitForSelector('[data-provider-url="0"]', { timeout: 10_000 });
	expect(desktop.pageErrors).toEqual([]);
});

test("14. RFC-006 System & Cost telemetry view (/statistics?view=system) and X-Pika-Req-Id header", async () => {
	const hub = await startMockNodeHub();
	cleanups.push(() => hub.close());
	const desktop = await launchTracked({ serverUrl: hub.url, userDataDir: trackTempDir("e2e-ud-telemetry-") });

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
