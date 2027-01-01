import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_NUMBER } from "@pika/node/setup";
import {
	app,
	BrowserWindow,
	ipcMain,
	Menu,
	type MenuItemConstructorOptions,
	MessageChannelMain,
	powerMonitor,
	protocol,
	safeStorage,
	session,
	shell,
} from "electron";
import { IPC_CHANNELS } from "../shared/ipc";
import { PkcePairingController } from "./auth";
import { DesktopStateController } from "./ipc";
import { LocalNodeController } from "./localNode";
import { MacOsIntegration } from "./macos";
import { setupNetworkAuth, WebSocketBridge } from "./network";
import { handleAppProtocolRequest } from "./protocol";
import { isAllowedRendererUrl, openExternalWithEnv, parseServerUrl, resolveDevRendererUrl, resolveSafeUpdateOrigin } from "./security";
import { TokenStore } from "./tokenStore";
import { DesktopUpdater } from "./updater";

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
let pairingController: PkcePairingController | null = null;
let wsBridge: WebSocketBridge | null = null;
let macosIntegration: MacOsIntegration | null = null;
let localNodeController: LocalNodeController | null = null;
let desktopUpdater: DesktopUpdater | null = null;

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
			backgroundThrottling: true,
		},
	});

	const webContentsId = win.webContents.id;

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
		wsBridge?.terminateForSender(webContentsId);
		if (mainWindow === win) {
			mainWindow = null;
			macosIntegration?.resetNotifications();
		}
	});
	return win;
}

const initialUrlRaw = process.env.PIKA_URL?.trim();
const initialParsed = initialUrlRaw ? parseServerUrl(initialUrlRaw) : null;
updateGlobalUpdateOrigin(initialParsed?.ok ? initialParsed.origin : null);

const resolveDesktopNodeHome = (udDir: string | undefined): string =>
	process.env.PIKA_NODE_HOME?.trim() || (udDir ? join(udDir, "pika-node") : join(homedir(), ".pika-node"));

const onPowerSuspend = () => {
	wsBridge?.handleSystemSuspend();
};
const onPowerResume = () => {
	wsBridge?.handleSystemResume();
};
let powerMonitorBound = false;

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

		const devOrigin = resolveDevRendererUrl(process.env.PIKA_DESKTOP_DEV_URL, app.isPackaged);
		const startUrl = devOrigin ? `${devOrigin}/` : "app://pika/";

		pairingController = new PkcePairingController();
		localNodeController = new LocalNodeController({
			userDataDir,
			nodeHome: resolveDesktopNodeHome(customUserDataDir),
			resourcesPath: process.resourcesPath,
			isPackaged: app.isPackaged,
			devRepoRoot: resolve(here, "../../../.."),
			rtcHelperResourcesPath: process.resourcesPath,
		});

		let stateController: DesktopStateController;
		desktopUpdater = new DesktopUpdater({
			platform: process.platform,
			isPackaged: app.isPackaged,
			disabled: process.env.PIKA_DESKTOP_HEADLESS === "1" || process.env.PIKA_DESKTOP_DISABLE_AUTO_UPDATE === "1",
			currentVersion: app.getVersion(),
			currentBuildNumber: BUILD_NUMBER,
			getPikaOrigin: () => tokenStore.getServerConfig().origin || null,
			localNode: localNodeController,
			onStateChange: (state) => stateController?.emitUpdateStatus(state),
		});
		macosIntegration = new MacOsIntegration(() => mainWindow, {
			onCheckForUpdates: () => {
				void desktopUpdater?.check();
			},
		});
		wsBridge = new WebSocketBridge(tokenStore, () => stateController.handleAuthRevoked(), {
			createMessageChannel: () => new MessageChannelMain(),
		});
		const disableLocalNodeAutostart = process.env.PIKA_DESKTOP_DISABLE_LOCAL_NODE_AUTOSTART === "1";
		const disableLocalNodeEnroll = disableLocalNodeAutostart || process.env.PIKA_DESKTOP_DISABLE_LOCAL_NODE_ENROLL === "1";
		stateController = new DesktopStateController(
			tokenStore,
			pairingController,
			wsBridge,
			macosIntegration,
			() => mainWindow,
			localNodeController,
			{
				autoStartLocalNode: process.env.PIKA_DESKTOP_HEADLESS !== "1" && !disableLocalNodeAutostart,
				autoEnrollLocalNode: !disableLocalNodeEnroll,
				devOrigin,
				updater: desktopUpdater,
			},
		);

		// Fast local credential load only before window creation and loadURL() so first paint is never blocked.
		stateController.loadLocalAuthState();
		updateGlobalUpdateOrigin(stateController.getConfig().origin || null);

		ipcMain.on(IPC_CHANNELS.getDevOrigin, (event) => {
			event.returnValue = devOrigin;
		});

		const webDistDir = resolveWebDistDir();
		protocol.handle("app", (request) => handleAppProtocolRequest(request, webDistDir, () => stateController.getConfig()));
		setupNetworkAuth(session.defaultSession, tokenStore, () => stateController.isAuthModeNone(), devOrigin);
		session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
			callback(isAllowedRendererUrl(webContents.getURL(), devOrigin) && permission === "notifications");
		});
		session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
			return isAllowedRendererUrl(requestingOrigin, devOrigin) && permission === "notifications";
		});

		stateController.registerIpcHandlers();
		macosIntegration.installMenu();
		macosIntegration.registerGlobalSummon();

		if (!powerMonitorBound) {
			powerMonitorBound = true;
			powerMonitor.on("suspend", onPowerSuspend);
			powerMonitor.on("resume", onPowerResume);
		}

		const appIcon = resolveAppIconPath();
		if (process.platform === "darwin" && !app.isPackaged && appIcon && process.env.PIKA_DESKTOP_HEADLESS !== "1") {
			try {
				app.dock?.setIcon(appIcon);
			} catch {
				// Ignore dock icon errors in restricted environments.
			}
		}

		mainWindow = createMainWindow(devOrigin);
		const loadPromise = mainWindow.loadURL(startUrl);
		void stateController.startBackgroundStartup();
		await loadPromise;
		desktopUpdater.schedule();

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
	if (powerMonitorBound) {
		powerMonitorBound = false;
		powerMonitor.removeListener("suspend", onPowerSuspend);
		powerMonitor.removeListener("resume", onPowerResume);
	}
	macosIntegration?.resetNotifications();
	macosIntegration?.unregisterShortcuts();
	desktopUpdater?.dispose();
	pairingController?.cancel();
	wsBridge?.closeAll(1000, "app quitting");
	localNodeController?.handleAppQuit();
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});
