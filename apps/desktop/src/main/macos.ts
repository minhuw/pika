import { app, BrowserWindow, globalShortcut, Menu, Notification } from "electron";
import { IPC_CHANNELS, type DesktopNotificationPayload } from "../shared/ipc";

export class MacOsIntegration {
	private readonly notifications = new Map<string, Notification>();
	private readonly summonAccelerator = "CommandOrControl+Shift+P";

	constructor(private readonly getMainWindow: () => BrowserWindow | null) {}

	installMenu(): void {
		const toggleItem: Electron.MenuItemConstructorOptions = {
			label: "Toggle Dashboard / Workspace",
			accelerator: "CmdOrCtrl+Shift+D",
			registerAccelerator: false,
			click: () => {
				const win = this.getMainWindow();
				if (win && !win.isDestroyed()) {
					win.webContents.send(IPC_CHANNELS.toggleWorkspace);
				}
			},
		};

		const template: Electron.MenuItemConstructorOptions[] = [
			...(process.platform === "darwin"
				? [
						{
							label: app.name,
							submenu: [
								{ role: "about" as const },
								{ type: "separator" as const },
								{
									label: "Settings…",
									accelerator: "CmdOrCtrl+,",
									registerAccelerator: false,
									click: () => {
										const win = this.getMainWindow();
										if (win && !win.isDestroyed()) {
											win.webContents.send(IPC_CHANNELS.navigate, "/settings");
										}
									},
								},
								{ type: "separator" as const },
								{ role: "hide" as const },
								{ role: "hideOthers" as const },
								{ role: "unhide" as const },
								{ type: "separator" as const },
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
					{ type: "separator" },
					{ role: "cut" },
					{ role: "copy" },
					{ role: "paste" },
					{ role: "selectAll" },
				],
			},
			{
				label: "View",
				submenu: [
					toggleItem,
					{ type: "separator" },
					{ role: "reload" },
					{ role: "forceReload" },
					{ role: "toggleDevTools" },
					{ type: "separator" },
					{ role: "resetZoom" },
					{ role: "zoomIn" },
					{ role: "zoomOut" },
					{ type: "separator" },
					{ role: "togglefullscreen" },
				],
			},
			{
				label: "Window",
				submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "close" }],
			},
		];

		Menu.setApplicationMenu(Menu.buildFromTemplate(template));
	}

	registerGlobalSummon(): void {
		try {
			globalShortcut.register(this.summonAccelerator, () => {
				this.focusWindow();
			});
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
		const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
		if (process.platform === "darwin") {
			app.dock?.setBadge(n > 0 ? String(n) : "");
		} else {
			app.setBadgeCount?.(n);
		}
	}

	notify(payload: DesktopNotificationPayload): void {
		if (!payload?.id || !payload?.title) return;
		this.closeNotification(payload.id);
		if (!Notification.isSupported()) return;

		const notification = new Notification({
			title: payload.title,
			body: payload.body ?? "",
		});
		notification.on("click", () => {
			this.focusWindow();
			const win = this.getMainWindow();
			if (win && !win.isDestroyed() && typeof payload.route === "string" && payload.route.startsWith("/")) {
				win.webContents.send(IPC_CHANNELS.navigate, payload.route);
			}
		});
		notification.on("close", () => {
			if (this.notifications.get(payload.id) === notification) {
				this.notifications.delete(payload.id);
			}
		});
		this.notifications.set(payload.id, notification);
		notification.show();
	}

	closeNotification(id: string): void {
		const existing = this.notifications.get(id);
		if (!existing) return;
		this.notifications.delete(id);
		try {
			existing.close();
		} catch {
			// Ignore close errors.
		}
	}

	focusWindow(): void {
		const win = this.getMainWindow();
		if (!win || win.isDestroyed()) return;
		if (process.platform === "darwin") {
			app.focus({ steal: true });
		}
		if (win.isMinimized()) {
			win.restore();
		}
		win.show();
		win.focus();
	}
}
