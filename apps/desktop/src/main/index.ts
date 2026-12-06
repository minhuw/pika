import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain, Menu, type MenuItemConstructorOptions, protocol, safeStorage, session, shell } from "electron";
import { IPC_CHANNELS } from "../shared/ipc";
import { PkcePairingController } from "./auth";
import { DesktopStateController } from "./ipc";
import { LocalNodeController } from "./localNode";
import { MacOsIntegration } from "./macos";
import { setupNetworkAuth, WebSocketBridge } from "./network";
import { handleAppProtocolRequest } from "./protocol";
import { isAllowedRendererUrl, openExternalWithEnv, parseServerUrl, resolveDevRendererUrl, resolveSafeUpdateOrigin } from "./security";
import { TokenStore } from "./tokenStore";

const here = dirname(fileURLToPath(import.meta.url));

// Honor isolated userData directory before app ready (used by E2E and multi-profile runs).
const customUserDataDir = process.env.PIKA_USER_DATA_DIR?.trim();
if (customUserDataDir) {
	app.setPath("userData", customUserDataDir);
}

// Prevent concurrent app instances sharing the same userData profile from locking
// Chromium's LevelDB IndexedDB backing store (e.g., an unpacked dist/pika.app alongside /Applications/pika.app).
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
	app.quit();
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
	(globalThis as Record<string, unknown>).__pikaUpdateOrigin = resolveSafeUpdateOrigin(process.env.PIKA_UPDATE_URL, pikaOrigin);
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
		...(process.platform === "darwin" ? { trafficLightPosition: { x: 16, y: 13 } } : {}),
		webPreferences: {
			preload: resolvePreloadPath(),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			webSecurity: true,
			allowRunningInsecureContent: false,
			webviewTag: false,
			// Keep WebSocket v2 heartbeats (20 s) and live agent/terminal streams unthrottled
			// when the desktop window is occluded or behind other apps.
			backgroundThrottling: false,
		},
	});

	win.webContents.on("will-navigate", (event, targetUrl) => {
		if (!isAllowedRendererUrl(targetUrl, devOrigin)) {
			event.preventDefault();
		}
	});

	win.webContents.setWindowOpenHandler(({ url }) => {
		void openExternalWithEnv(url, (target) => shell.openExternal(target));
		return { action: "deny" };
	});

	// Native OS Cut/Copy/Paste/Select All context menu for editable fields and text selections
	// (custom React right-click menus call event.preventDefault() and never trigger this event).
	win.webContents.on("context-menu", (_event, params) => {
		const hasSelection = params.selectionText.trim().length > 0;
		if (!params.isEditable && !hasSelection) return;
		const template: MenuItemConstructorOptions[] = [];
		if (params.isEditable) {
			template.push(
				{ role: "undo", enabled: params.editFlags.canUndo },
				{ role: "redo", enabled: params.editFlags.canRedo },
				{ type: "separator" },
				{ role: "cut", enabled: params.editFlags.canCut },
				{ role: "copy", enabled: params.editFlags.canCopy },
				{ role: "paste", enabled: params.editFlags.canPaste },
				{ type: "separator" },
				{ role: "selectAll", enabled: params.editFlags.canSelectAll },
			);
		} else if (hasSelection) {
			template.push(
				{ role: "copy", enabled: params.editFlags.canCopy },
				{ type: "separator" },
				{ role: "selectAll", enabled: params.editFlags.canSelectAll },
			);
		}
		if (template.length > 0) {
			Menu.buildFromTemplate(template).popup({ window: win });
		}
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

function resolveDesktopNodeHome(customUserDataDirPath: string | undefined): string {
	const explicit = process.env.PIKA_NODE_HOME?.trim();
	if (explicit) return explicit;
	if (customUserDataDirPath) return join(customUserDataDirPath, "pika-node");
	return join(homedir(), ".pika-node");
}

let pairingController: PkcePairingController | null = null;
let wsBridge: WebSocketBridge | null = null;
let macosIntegration: MacOsIntegration | null = null;
let localNodeController: LocalNodeController | null = null;

if (hasSingleInstanceLock) {
	app.on("second-instance", () => {
		if (mainWindow && !mainWindow.isDestroyed()) {
			if (mainWindow.isMinimized()) mainWindow.restore();
			mainWindow.show();
			mainWindow.focus();
		} else {
			macosIntegration?.focusWindow();
		}
	});

	void app.whenReady().then(async () => {
		const userDataDir = app.getPath("userData");
		const tokenStore = new TokenStore(userDataDir, safeStorage, {
			forcedBackend: process.env.PIKA_DESKTOP_FORCE_STORAGE_BACKEND?.trim() || undefined,
			initialServerUrl: initialUrlRaw,
		});

		pairingController = new PkcePairingController();
		macosIntegration = new MacOsIntegration(() => mainWindow);
		localNodeController = new LocalNodeController({
			userDataDir,
			nodeHome: resolveDesktopNodeHome(customUserDataDir),
			resourcesPath: process.resourcesPath,
			isPackaged: app.isPackaged,
			devRepoRoot: resolve(here, "../../../.."),
			rtcHelperResourcesPath: process.resourcesPath,
		});

		let stateController: DesktopStateController;
		wsBridge = new WebSocketBridge(tokenStore, () => {
			stateController.handleAuthRevoked();
		});

		const autoStartLocalNode = process.env.PIKA_DESKTOP_HEADLESS !== "1" && process.env.PIKA_DESKTOP_DISABLE_LOCAL_NODE_AUTOSTART !== "1";

		stateController = new DesktopStateController(
			tokenStore,
			pairingController,
			wsBridge,
			macosIntegration,
			() => mainWindow,
			localNodeController,
			{ autoStartLocalNode },
		);

		await stateController.initializeAuthState();
		updateGlobalUpdateOrigin(stateController.getConfig().origin || null);

		const devOrigin = resolveDevRendererUrl(process.env.PIKA_DESKTOP_DEV_URL, app.isPackaged);
		const startUrl = devOrigin ? `${devOrigin}/` : "app://pika/";

		ipcMain.on(IPC_CHANNELS.getDevOrigin, (event) => {
			event.returnValue = devOrigin;
		});

		const webDistDir = resolveWebDistDir();
		protocol.handle("app", (request) => handleAppProtocolRequest(request, webDistDir, () => stateController.getConfig()));

		setupNetworkAuth(session.defaultSession, tokenStore, devOrigin);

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
}

app.on("will-quit", () => {
	macosIntegration?.unregisterShortcuts();
	pairingController?.cancel();
	wsBridge?.closeAll(1000, "app quitting");
	// RFC-004 Phase 3: Leave local pika-node OS service running across ⌘Q unless the user
	// explicitly enabled "Stop local node when quitting app" (stopLocalNodeOnQuit === true).
	localNodeController?.handleAppQuit();
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") {
		app.quit();
	}
});
