import { ipcMain, shell, type BrowserWindow } from "electron";
import {
	IPC_CHANNELS,
	type DesktopConfig,
	type DesktopConfigResult,
	type DesktopNotificationPayload,
} from "../shared/ipc";
import { PkcePairingController, probeServerAuthMode, revokeSelfToken } from "./auth";
import type { MacOsIntegration } from "./macos";
import type { WebSocketBridge } from "./network";
import { parseServerUrl, resolveSafeUpdateOrigin, safeOpenExternal } from "./security";
import type { TokenStore } from "./tokenStore";

export class DesktopStateController {
	private authModeNone = false;
	private configGeneration = 0;
	private pairingGeneration = 0;
	private cancelGeneration = 0;
	private startPairingSeq = 0;
	private pendingProbe: { gen: number; promise: Promise<void> } | null = null;

	constructor(
		private readonly tokenStore: TokenStore,
		private readonly pairing: PkcePairingController,
		private readonly wsBridge: WebSocketBridge,
		private readonly macos: MacOsIntegration,
		private readonly getMainWindow: () => BrowserWindow | null,
	) {}

	async initializeAuthState(): Promise<void> {
		this.tokenStore.load();
		const gen = ++this.configGeneration;
		const serverCfg = this.tokenStore.getServerConfig();
		if (serverCfg.origin && !this.tokenStore.hasToken()) {
			const probePromise = (async () => {
				const mode = await probeServerAuthMode(serverCfg.origin, serverCfg.basePath);
				if (this.configGeneration === gen) {
					this.authModeNone = mode === "none";
					if (this.authModeNone) {
						this.pairing.cancel();
					}
				}
			})();
			this.pendingProbe = { gen, promise: probePromise };
			try {
				await probePromise;
			} finally {
				if (this.pendingProbe?.gen === gen) {
					this.pendingProbe = null;
				}
			}
		} else {
			this.pendingProbe = null;
			this.authModeNone = false;
		}
	}

	getConfig(): DesktopConfig {
		const server = this.tokenStore.getServerConfig();
		const storage = this.tokenStore.getStorageStatus();
		return {
			origin: server.origin,
			basePath: server.basePath,
			paired: this.tokenStore.hasToken() || this.authModeNone,
			...(server.clientName ? { clientName: server.clientName } : {}),
			...(storage.persistenceRefused
				? {
						persistenceRefused: true,
						storageWarning: storage.storageWarning,
					}
				: {}),
		};
	}

	emitConfigChanged(): void {
		const win = this.getMainWindow();
		if (win && !win.isDestroyed()) {
			win.webContents.send(IPC_CHANNELS.configChanged, this.getConfig());
		}
	}

	handleAuthRevoked(): void {
		this.configGeneration++;
		this.pairingGeneration++;
		this.cancelGeneration++;
		this.pendingProbe = null;
		this.pairing.cancel();
		this.authModeNone = false;
		this.tokenStore.clearToken();
		this.wsBridge.closeAll(4401, "revoked");
		this.emitConfigChanged();
	}

	async setServerUrl(rawUrl: string): Promise<DesktopConfigResult> {
		const parsed = parseServerUrl(rawUrl);
		if (!parsed.ok) {
			return { ok: false, error: parsed.error };
		}
		const gen = ++this.configGeneration;
		this.pairingGeneration++;
		this.pendingProbe = null;
		this.pairing.cancel();

		const prevServerUrl = this.tokenStore.getServerUrl();
		this.authModeNone = false;
		this.tokenStore.setServerConfig({
			origin: parsed.origin,
			basePath: parsed.basePath,
		});
		if (prevServerUrl && prevServerUrl !== this.tokenStore.getServerUrl()) {
			this.wsBridge.closeAll(1000, "server changed");
		}
		(globalThis as Record<string, unknown>).__pikaUpdateOrigin = resolveSafeUpdateOrigin(
			process.env.PIKA_UPDATE_URL,
			parsed.origin,
		);
		if (!this.tokenStore.hasToken()) {
			let stale = false;
			const probePromise = (async () => {
				const mode = await probeServerAuthMode(parsed.origin, parsed.basePath);
				if (this.configGeneration !== gen) {
					stale = true;
					return;
				}
				this.authModeNone = mode === "none";
				if (this.authModeNone) {
					this.pairing.cancel();
				}
			})();
			this.pendingProbe = { gen, promise: probePromise };
			try {
				await probePromise;
			} finally {
				if (this.pendingProbe?.gen === gen) {
					this.pendingProbe = null;
				}
			}
			if (stale || this.configGeneration !== gen) {
				return { ok: true, config: this.getConfig() };
			}
		} else {
			this.authModeNone = false;
		}
		const config = this.getConfig();
		this.emitConfigChanged();
		return { ok: true, config };
	}

	async startPairing(serverUrl?: string, clientName?: string): Promise<DesktopConfigResult> {
		const parsedArg = serverUrl ? parseServerUrl(serverUrl) : null;
		if (parsedArg && !parsedArg.ok) {
			return { ok: false, error: parsedArg.error, config: this.getConfig() };
		}
		const cancelGen = this.cancelGeneration;
		const seq = ++this.startPairingSeq;
		if (parsedArg && parsedArg.ok) {
			const expectedConfigGen = this.configGeneration + 1;
			const setResult = await this.setServerUrl(serverUrl!);
			if (this.cancelGeneration !== cancelGen || this.startPairingSeq !== seq) {
				return { ok: false, error: "Pairing cancelled.", config: this.getConfig() };
			}
			if (!setResult.ok) return setResult;
			if (
				this.configGeneration !== expectedConfigGen ||
				this.tokenStore.getServerUrl() !== parsedArg.serverUrl
			) {
				return { ok: false, error: "Server URL changed during pairing.", config: this.getConfig() };
			}
		} else {
			this.pairing.cancel();
			const pairingGenBeforeProbe = ++this.pairingGeneration;
			const configGenBeforeProbe = this.configGeneration;
			while (this.pendingProbe) {
				const probe = this.pendingProbe;
				await probe.promise;
				if (this.cancelGeneration !== cancelGen) {
					return { ok: false, error: "Pairing cancelled.", config: this.getConfig() };
				}
				if (this.configGeneration !== probe.gen && !this.pendingProbe) {
					return { ok: false, error: "Server configuration changed during pairing.", config: this.getConfig() };
				}
			}
			if (this.cancelGeneration !== cancelGen) {
				return { ok: false, error: "Pairing cancelled.", config: this.getConfig() };
			}
			if (this.configGeneration !== configGenBeforeProbe) {
				return { ok: false, error: "Server configuration changed during pairing.", config: this.getConfig() };
			}
			if (this.pairingGeneration !== pairingGenBeforeProbe || this.startPairingSeq !== seq) {
				return { ok: false, error: "Pairing cancelled.", config: this.getConfig() };
			}
			if (this.authModeNone) {
				return { ok: true, config: this.getConfig() };
			}
		}

		if (this.authModeNone) {
			return { ok: true, config: this.getConfig() };
		}

		const server = this.tokenStore.getServerConfig();
		if (!server.origin) {
			return { ok: false, error: "Server URL is required before pairing." };
		}
		const effectiveClientName = (clientName?.trim() || server.clientName || "pika Desktop").slice(0, 64);
		this.tokenStore.setServerConfig({
			origin: server.origin,
			basePath: server.basePath,
			clientName: effectiveClientName,
		});

		const configGen = this.configGeneration;
		const pairingGen = ++this.pairingGeneration;
		const targetOrigin = server.origin;
		const targetBasePath = server.basePath;
		const targetServerUrl = targetBasePath === "/" ? targetOrigin : `${targetOrigin}${targetBasePath}`;

		const outcome = await this.pairing.startPairing({
			origin: targetOrigin,
			basePath: targetBasePath,
			clientName: effectiveClientName,
			openExternal: (url) => shell.openExternal(url),
		});
		if (!outcome.ok) {
			return { ok: false, error: outcome.error, config: this.getConfig() };
		}

		if (
			this.cancelGeneration !== cancelGen ||
			this.pairingGeneration !== pairingGen ||
			this.configGeneration !== configGen ||
			this.startPairingSeq !== seq ||
			this.tokenStore.getServerUrl() !== targetServerUrl
		) {
			void revokeSelfToken(targetOrigin, targetBasePath, outcome.token);
			return {
				ok: false,
				error: this.cancelGeneration !== cancelGen ? "Pairing cancelled." : "Server URL changed during pairing.",
				config: this.getConfig(),
			};
		}

		this.authModeNone = false;
		this.tokenStore.setToken(outcome.token, targetServerUrl);
		const config = this.getConfig();
		this.emitConfigChanged();
		return { ok: true, config };
	}

	cancelPairing(): void {
		this.pairingGeneration++;
		this.cancelGeneration++;
		this.pairing.cancel();
	}

	async signOut(): Promise<DesktopConfig> {
		this.configGeneration++;
		this.pairingGeneration++;
		this.cancelGeneration++;
		this.pendingProbe = null;
		this.pairing.cancel();
		const server = this.tokenStore.getServerConfig();
		const token = this.tokenStore.getToken();
		this.authModeNone = false;
		this.tokenStore.clearToken();
		this.wsBridge.closeAll(1000, "signed out");
		if (server.origin && token) {
			await revokeSelfToken(server.origin, server.basePath, token);
		}
		const config = this.getConfig();
		this.emitConfigChanged();
		return config;
	}

	registerIpcHandlers(): void {
		ipcMain.handle(IPC_CHANNELS.getConfig, () => this.getConfig());
		ipcMain.handle(IPC_CHANNELS.setServerUrl, (_event, url: string) => this.setServerUrl(url));
		ipcMain.handle(IPC_CHANNELS.startPairing, (_event, serverUrl?: string, clientName?: string) =>
			this.startPairing(serverUrl, clientName),
		);
		ipcMain.handle(IPC_CHANNELS.cancelPairing, () => {
			this.cancelPairing();
		});
		ipcMain.handle(IPC_CHANNELS.signOut, () => this.signOut());
		ipcMain.handle(IPC_CHANNELS.openExternal, async (_event, url: string) => {
			await safeOpenExternal(url, {
				openExternal: (target) => shell.openExternal(target),
				logPath: process.env.PIKA_DESKTOP_TEST_OPEN_EXTERNAL_LOG,
				disableOpenExternal: process.env.PIKA_DESKTOP_DISABLE_OPEN_EXTERNAL === "1",
			});
		});

		ipcMain.on(IPC_CHANNELS.setBadgeCount, (_event, count: number) => {
			this.macos.setBadgeCount(count);
		});
		ipcMain.on(IPC_CHANNELS.notify, (_event, payload: DesktopNotificationPayload) => {
			this.macos.notify(payload);
		});
		ipcMain.on(IPC_CHANNELS.closeNotification, (_event, id: string) => {
			this.macos.closeNotification(id);
		});

		ipcMain.on(IPC_CHANNELS.wsOpen, (event, id: string, url: string) => {
			this.wsBridge.open(id, url, event.sender);
		});
		ipcMain.on(IPC_CHANNELS.wsSend, (_event, id: string, data: string) => {
			this.wsBridge.send(id, data);
		});
		ipcMain.on(IPC_CHANNELS.wsClose, (_event, id: string, code?: number, reason?: string) => {
			this.wsBridge.close(id, code, reason);
		});
	}
}
