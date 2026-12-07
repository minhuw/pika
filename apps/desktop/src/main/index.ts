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
const customUserDataDir = process.env.PIKA_USER_DATA_DIR?.trim();
if (customUserDataDir) app.setPath("userData", customUserDataDir);

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

// Register app:// as standard + secure before app ready.
protocol.registerSchemesAsPrivileged([
	{ scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: false, stream: true } },
]);

function resolveWebDistDir(): string {
	const packaged = resolve(here, "../renderer");
	if (existsSync(resolve(packaged, "index.html"))) return packaged;
	const workspace = resolve(here, "../../../web/dist");
	return existsSync(resolve(workspace, "index.html")) ? workspace : packaged;
}

const resolveAppIconPath = (): string | undefined => {
	const candidate = resolve(here, "../../build/icon.png");
	return existsSync(candidate) ? candidate : undefined;
};

const resolvePreloadPath = (): string => {
	const cjsPath = resolve(here, "../preload/index.cjs");
	return existsSync(cjsPath) ? cjsPath : resolve(here, "../preload/index.js");
};

const updateGlobalUpdateOrigin = (pikaOrigin: string | null | undefined): void => {
	(globalThis as Record<string, unknown>).__pikaUpdateOrigin = resolveSafeUpdateOrigin(process.env.PIKA_UPDATE_URL, pikaOrigin);
};

let mainWindow: BrowserWindow | null = null;

function createMainWindow(devOrigin: string | null): BrowserWindow {
	const icon = resolveAppIconPath();
	const isMac = process.platform === "darwin";
	const win = new BrowserWindow({
		width: 1280,
		height: 820,
		minWidth: 880,
		minHeight: 600,
		show: process.env.PIKA_DESKTOP_HEADLESS !== "1",
		title: "pika",
		...(icon ? { icon } : {}),
		titleBarStyle: isMac ? "hiddenInset" : "default",
		...(isMac ? { trafficLightPosition: { x: 16, y: 13 } } : {}),
		webPreferences: {
			preload: resolvePreloadPath(),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			webSecurity: true,
			allowRunningInsecureContent: false,
			webviewTag: false,
			backgroundThrottling: false,
		},
	});

	win.webContents.on("will-navigate", (event, targetUrl) => {
		if (!isAllowedRendererUrl(targetUrl, devOrigin)) event.preventDefault();
	});
	win.webContents.setWindowOpenHandler(({ url }) => {
		void openExternalWithEnv(url, (target) => shell.openExternal(target));
		return { action: "deny" };
	});
	win.webContents.on("context-menu", (_event, params) => {
		const hasSelection = params.selectionText.trim().length > 0;
		if (!params.isEditable && !hasSelection) return;
		const f = params.editFlags;
		const sep: MenuItemConstructorOptions = { type: "separator" };
		const template: MenuItemConstructorOptions[] = params.isEditable
			? [
					{ role: "undo", enabled: f.canUndo },
					{ role: "redo", enabled: f.canRedo },
					sep,
					{ role: "cut", enabled: f.canCut },
					{ role: "copy", enabled: f.canCopy },
					{ role: "paste", enabled: f.canPaste },
					sep,
					{ role: "selectAll", enabled: f.canSelectAll },
				]
			: [{ role: "copy", enabled: f.canCopy }, sep, { role: "selectAll", enabled: f.canSelectAll }];
		Menu.buildFromTemplate(template).popup({ window: win });
	});
	win.on("closed", () => {
		if (mainWindow === win) mainWindow = null;
	});
	return win;
}

const initialUrlRaw = process.env.PIKA_URL?.trim();
const initialParsed = initialUrlRaw ? parseServerUrl(initialUrlRaw) : null;
updateGlobalUpdateOrigin(initialParsed?.ok ? initialParsed.origin : null);

const resolveDesktopNodeHome = (udDir: string | undefined): string =>
	process.env.PIKA_NODE_HOME?.trim() || (udDir ? join(udDir, "pika-node") : join(homedir(), ".pika-node"));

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
		wsBridge = new WebSocketBridge(tokenStore, () => stateController.handleAuthRevoked());
		stateController = new DesktopStateController(
			tokenStore,
			pairingController,
			wsBridge,
			macosIntegration,
			() => mainWindow,
			localNodeController,
			{
				autoStartLocalNode:
					process.env.PIKA_DESKTOP_HEADLESS !== "1" && process.env.PIKA_DESKTOP_DISABLE_LOCAL_NODE_AUTOSTART !== "1",
			},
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
	localNodeController?.handleAppQuit();
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});
