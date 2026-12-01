import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, protocol, safeStorage, session, shell } from "electron";
import { PkcePairingController } from "./auth";
import { DesktopStateController } from "./ipc";
import { MacOsIntegration } from "./macos";
import { setupNetworkAuth, WebSocketBridge } from "./network";
import { handleAppProtocolRequest } from "./protocol";
import {
	isAllowedRendererUrl,
	parseServerUrl,
	resolveDevRendererUrl,
	resolveSafeUpdateOrigin,
	safeOpenExternal,
} from "./security";
import { TokenStore } from "./tokenStore";

const here = dirname(fileURLToPath(import.meta.url));

// Honor isolated userData directory before app ready (used by E2E and multi-profile runs).
const customUserDataDir = process.env.PIKA_USER_DATA_DIR?.trim();
if (customUserDataDir) {
	app.setPath("userData", customUserDataDir);
}

// Register app:// as standard + secure before app ready.
protocol.registerSchemesAsPrivileged([
	{
		scheme: "app",
		privileges: {
			standard: true,
			secure: true,
			supportFetchAPI: true,
			corsEnabled: false,
			stream: true,
		},
	},
]);

function resolveWebDistDir(): string {
	const packagedRenderer = resolve(here, "../renderer");
	if (existsSync(resolve(packagedRenderer, "index.html"))) {
		return packagedRenderer;
	}
	const workspaceWebDist = resolve(here, "../../../web/dist");
	if (existsSync(resolve(workspaceWebDist, "index.html"))) {
		return workspaceWebDist;
	}
	return packagedRenderer;
}

function resolveAppIconPath(): string | undefined {
	const candidate = resolve(here, "../../build/icon.png");
	return existsSync(candidate) ? candidate : undefined;
}

function resolvePreloadPath(): string {
	const cjsPath = resolve(here, "../preload/index.cjs");
	if (existsSync(cjsPath)) return cjsPath;
	return resolve(here, "../preload/index.js");
}

function updateGlobalUpdateOrigin(pikaOrigin: string | null | undefined): void {
	(globalThis as Record<string, unknown>).__pikaUpdateOrigin = resolveSafeUpdateOrigin(
		process.env.PIKA_UPDATE_URL,
		pikaOrigin,
	);
}

let mainWindow: BrowserWindow | null = null;

function createMainWindow(devOrigin: string | null): BrowserWindow {
	const icon = resolveAppIconPath();
	const win = new BrowserWindow({
		width: 1280,
		height: 820,
		minWidth: 880,
		minHeight: 600,
		show: process.env.PIKA_DESKTOP_HEADLESS !== "1",
		title: "pika",
		...(icon ? { icon } : {}),
		titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
		...(process.platform === "darwin" ? { trafficLightPosition: { x: 12, y: 12 } } : {}),
		webPreferences: {
			preload: resolvePreloadPath(),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			webSecurity: true,
			allowRunningInsecureContent: false,
			webviewTag: false,
		},
	});

	win.webContents.on("will-navigate", (event, targetUrl) => {
		if (!isAllowedRendererUrl(targetUrl, devOrigin)) {
			event.preventDefault();
		}
	});

	win.webContents.setWindowOpenHandler(({ url }) => {
		void safeOpenExternal(url, {
			openExternal: (target) => shell.openExternal(target),
			logPath: process.env.PIKA_DESKTOP_TEST_OPEN_EXTERNAL_LOG,
			disableOpenExternal: process.env.PIKA_DESKTOP_DISABLE_OPEN_EXTERNAL === "1",
		});
		return { action: "deny" };
	});

	win.on("closed", () => {
		if (mainWindow === win) {
			mainWindow = null;
		}
	});

	return win;
}

const initialUrlRaw = process.env.PIKA_URL?.trim();
const initialParsed = initialUrlRaw ? parseServerUrl(initialUrlRaw) : null;
updateGlobalUpdateOrigin(initialParsed?.ok ? initialParsed.origin : null);

let pairingController: PkcePairingController | null = null;
let wsBridge: WebSocketBridge | null = null;
let macosIntegration: MacOsIntegration | null = null;

void app.whenReady().then(async () => {
	const userDataDir = app.getPath("userData");
	const tokenStore = new TokenStore(userDataDir, safeStorage, {
		forcedBackend: process.env.PIKA_DESKTOP_FORCE_STORAGE_BACKEND?.trim() || undefined,
		initialServerUrl: initialUrlRaw,
	});

	pairingController = new PkcePairingController();
	macosIntegration = new MacOsIntegration(() => mainWindow);

	let stateController: DesktopStateController;
	wsBridge = new WebSocketBridge(tokenStore, () => {
		stateController.handleAuthRevoked();
	});

	stateController = new DesktopStateController(
		tokenStore,
		pairingController,
		wsBridge,
		macosIntegration,
		() => mainWindow,
	);

	await stateController.initializeAuthState();
	updateGlobalUpdateOrigin(stateController.getConfig().origin || null);

	const devOrigin = resolveDevRendererUrl(process.env.PIKA_DESKTOP_DEV_URL, app.isPackaged);
	const startUrl = devOrigin ? `${devOrigin}/` : "app://pika/";

	const webDistDir = resolveWebDistDir();
	protocol.handle("app", (request) =>
		handleAppProtocolRequest(request, webDistDir, () => stateController.getConfig()),
	);

	setupNetworkAuth(session.defaultSession, tokenStore);

	session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
		callback(isAllowedRendererUrl(webContents.getURL(), devOrigin) && permission === "notifications");
	});
	session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
		return isAllowedRendererUrl(requestingOrigin, devOrigin) && permission === "notifications";
	});

	stateController.registerIpcHandlers();
	macosIntegration.installMenu();
	macosIntegration.registerGlobalSummon();

	const appIcon = resolveAppIconPath();
	if (process.platform === "darwin" && appIcon && process.env.PIKA_DESKTOP_HEADLESS !== "1") {
		try {
			app.dock?.setIcon(appIcon);
		} catch {
			// Ignore dock icon errors in restricted environments.
		}
	}

	mainWindow = createMainWindow(devOrigin);
	await mainWindow.loadURL(startUrl);

	app.on("activate", () => {
		if (BrowserWindow.getAllWindows().length === 0) {
			mainWindow = createMainWindow(devOrigin);
			void mainWindow.loadURL(startUrl);
		} else {
			macosIntegration?.focusWindow();
		}
	});
});

app.on("will-quit", () => {
	macosIntegration?.unregisterShortcuts();
	pairingController?.cancel();
	wsBridge?.closeAll(1000, "app quitting");
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") {
		app.quit();
	}
});
