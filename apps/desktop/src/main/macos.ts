import { app, type BrowserWindow, globalShortcut, Menu, Notification } from "electron";
import { type DesktopNotificationPayload, IPC_CHANNELS } from "../shared/ipc";

export const MAX_TRACKED_NOTIFICATIONS = 50;

export interface MacOsIntegrationOptions {
	maxNotifications?: number;
	onCheckForUpdates?: () => void;
}

export class MacOsIntegration {
	private readonly notifications = new Map<string, Notification>();
	private readonly summonAccelerator = "CommandOrControl+Shift+P";
	private readonly maxNotifications: number;
	private readonly onCheckForUpdates?: () => void;

	constructor(
		private readonly getMainWindow: () => BrowserWindow | null,
		options?: MacOsIntegrationOptions,
	) {
		const rawMax = options?.maxNotifications ?? MAX_TRACKED_NOTIFICATIONS;
		this.maxNotifications = Number.isSafeInteger(rawMax) && rawMax > 0 ? rawMax : MAX_TRACKED_NOTIFICATIONS;
		this.onCheckForUpdates = options?.onCheckForUpdates;
	}

	get notificationCount(): number {
		return this.notifications.size;
	}

	private sendToWindow(channel: string, ...args: unknown[]): void {
		const win = this.getMainWindow();
		if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
	}

	installMenu(): void {
		const sep = { type: "separator" as const };
		const template: Electron.MenuItemConstructorOptions[] = [
			...(process.platform === "darwin"
				? [
						{
							label: app.name,
							submenu: [
								{ role: "about" as const },
								{
									label: "Check for Updates…",
									click: () => {
										this.focusWindow();
										this.sendToWindow(IPC_CHANNELS.navigate, "/settings/about");
										this.onCheckForUpdates?.();
									},
								},
								sep,
								{
									label: "Settings…",
									accelerator: "CmdOrCtrl+,",
									registerAccelerator: false,
									click: () => this.sendToWindow(IPC_CHANNELS.navigate, "/settings"),
								},
								sep,
								{ role: "hide" as const },
								{ role: "hideOthers" as const },
								{ role: "unhide" as const },
								sep,
								{ role: "quit" as const },
							],
						},
					]
				: []),
			{
				label: "Edit",
				submenu: [
					{ role: "undo" },
					{ role: "redo" },
					sep,
					{ role: "cut" },
					{ role: "copy" },
					{ role: "paste" },
					{ role: "selectAll" },
				],
			},
			{
				label: "View",
				submenu: [
					{
						label: "Toggle Dashboard / Workspace",
						accelerator: "CmdOrCtrl+Shift+D",
						registerAccelerator: false,
						click: () => this.sendToWindow(IPC_CHANNELS.toggleWorkspace),
					},
					sep,
					{ role: "reload" },
					{ role: "forceReload" },
					{ role: "toggleDevTools" },
					sep,
					{ role: "resetZoom" },
					{ role: "zoomIn" },
					{ role: "zoomOut" },
					sep,
					{ role: "togglefullscreen" },
				],
			},
			{ label: "Window", submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "close" }] },
		];
		Menu.setApplicationMenu(Menu.buildFromTemplate(template));
	}

	registerGlobalSummon(): void {
		try {
			globalShortcut.register(this.summonAccelerator, () => this.focusWindow());
		} catch {
			// Headless / CI environments may not permit global shortcuts.
		}
	}

	unregisterShortcuts(): void {
		try {
			globalShortcut.unregisterAll();
		} catch {
			// Ignore shutdown errors.
		}
	}

	setBadgeCount(count: number): void {
		// Electron accepts a signed 32-bit integer.
		app.setBadgeCount(Math.min(0x7fffffff, Math.max(0, Math.trunc(count))));
	}

	notify(payload: DesktopNotificationPayload): void {
		const win = this.getMainWindow();
		if (!win || win.isDestroyed() || win.isFocused() || !Notification.isSupported()) return;
		this.closeNotification(payload.id);

		while (this.notifications.size >= this.maxNotifications) {
			const oldestId = this.notifications.keys().next().value;
			if (oldestId === undefined) break;
			this.closeNotification(oldestId);
		}

		const notification = new Notification({ title: payload.title, body: payload.body });
		notification.on("click", () => {
			this.closeNotification(payload.id);
			if (win !== this.getMainWindow() || win.isDestroyed()) return;
			this.focusWindow();
			this.sendToWindow(IPC_CHANNELS.navigate, payload.target);
		});
		notification.on("close", () => this.releaseNotification(payload.id));
		notification.on("failed", () => this.releaseNotification(payload.id));
		this.notifications.set(payload.id, notification);
		notification.show();
	}

	private releaseNotification(id: string): Notification | undefined {
		const notification = this.notifications.get(id);
		this.notifications.delete(id);
		notification?.removeAllListeners();
		return notification;
	}

	closeNotification(id: string): void {
		this.releaseNotification(id)?.close();
	}

	resetNotifications(): void {
		this.setBadgeCount(0);
		for (const id of this.notifications.keys()) this.closeNotification(id);
	}

	focusWindow(): void {
		const win = this.getMainWindow();
		if (!win || win.isDestroyed()) return;
		if (process.platform === "darwin") app.focus({ steal: true });
		if (win.isMinimized()) win.restore();
		win.show();
		win.focus();
	}
}
