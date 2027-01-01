import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { type BrowserWindow, dialog, ipcMain, type OpenDialogOptions, type OpenDialogReturnValue, shell } from "electron";
import {
	type DesktopConfig,
	type DesktopConfigResult,
	type DesktopPolicyResult,
	type DesktopPolicySetOptions,
	type DesktopPolicyState,
	type DesktopUpdateRestartResult,
	type DesktopUpdateState,
	IPC_CHANNELS,
	isDesktopNotificationPayload,
	isNotificationId,
	type LocalNodeActionResult,
	type LocalNodeAdminBootstrapResult,
	type LocalNodeBootstrapSummary,
	type LocalNodeClientTrustResult,
	type LocalNodeLingerInfo,
	type LocalNodeStatus,
	type PickDirectoryOptions,
	type PickDirectoryResult,
	type RtcHelperInstallResult,
	type RtcHelperStatus,
	sanitizeClientLabel,
	sanitizePickDirectoryOptions,
} from "../shared/ipc";
import { type PkcePairingController, probeServerAuthMode, revokeSelfToken } from "./auth";
import type { LocalNodeController } from "./localNode";
import type { MacOsIntegration } from "./macos";
import type { WebSocketBridge } from "./network";
import { formatServerUrl, isAllowedRendererUrl, openExternalWithEnv, parseServerUrl, resolveSafeUpdateOrigin } from "./security";
import type { TokenStore } from "./tokenStore";
import type { DesktopUpdater } from "./updater";

export interface StartPairingOptions {
	requestLocalJoinTicket?: boolean;
}

export interface OpenDialogAdapter {
	showOpenDialog(window: BrowserWindow, options: OpenDialogOptions): Promise<OpenDialogReturnValue>;
	showOpenDialog(options: OpenDialogOptions): Promise<OpenDialogReturnValue>;
}

export interface DesktopStateControllerOptions {
	autoStartLocalNode?: boolean;
	autoEnrollLocalNode?: boolean;
	dialog?: OpenDialogAdapter;
	homeDir?: () => string;
	devOrigin?: string | null;
	updater?: Pick<DesktopUpdater, "getState" | "check" | "restart">;
}

export async function resolveSafeDefaultDirectory(rawPath: unknown, homeDir: string = homedir()): Promise<string | undefined> {
	if (typeof rawPath !== "string") return undefined;
	const trimmed = rawPath.trim();
	if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001f\u007f]/.test(trimmed) || trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
		return undefined;
	}
	let expanded = trimmed;
	if (trimmed === "~") {
		if (!homeDir) return undefined;
		expanded = homeDir;
	} else if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		if (!homeDir) return undefined;
		expanded = join(homeDir, trimmed.slice(2));
	}
	if (!isAbsolute(expanded)) return undefined;
	let resolved: string;
	try {
		resolved = resolve(expanded);
	} catch {
		return undefined;
	}

	let targetExists = false;
	try {
		const targetStat = await stat(resolved);
		if (targetStat.isDirectory()) return resolved;
		targetExists = true;
	} catch {
		targetExists = false;
	}

	const parent = dirname(resolved);
	if (parent !== resolved && (targetExists || parent !== parse(resolved).root)) {
		try {
			if ((await stat(parent)).isDirectory()) return parent;
		} catch {
			// Parent does not exist or is inaccessible.
		}
	}
	return undefined;
}

export class DesktopStateController {
	private authModeNone = false;
	private configGeneration = 0;
	private pairingGeneration = 0;
	private cancelGeneration = 0;
	private startPairingSeq = 0;
	private pendingProbe: { gen: number; promise: Promise<void> } | null = null;
	private pickDirectoryInFlight = false;
	private readonly autoStartLocalNode: boolean;
	private readonly autoEnrollLocalNode: boolean;
	private readonly dialogAdapter: OpenDialogAdapter;
	private readonly getHomeDir: () => string;
	private readonly devOrigin: string | null;
	private readonly updater?: Pick<DesktopUpdater, "getState" | "check" | "restart">;

	constructor(
		private readonly tokenStore: TokenStore,
		private readonly pairing: PkcePairingController,
		private readonly wsBridge: WebSocketBridge,
		private readonly macos: MacOsIntegration,
		private readonly getMainWindow: () => BrowserWindow | null,
		private readonly localNode?: LocalNodeController,
		options?: DesktopStateControllerOptions,
	) {
		this.autoStartLocalNode = options?.autoStartLocalNode === true;
		this.autoEnrollLocalNode = options?.autoEnrollLocalNode ?? true;
		this.dialogAdapter = options?.dialog ?? dialog;
		this.getHomeDir = options?.homeDir ?? homedir;
		this.devOrigin = options?.devOrigin ?? null;
		this.updater = options?.updater;
	}

	private async probeAuthMode(origin: string, basePath: string, gen: number): Promise<boolean> {
		let stale = false;
		const probePromise = (async () => {
			const mode = await probeServerAuthMode(origin, basePath);
			if (this.configGeneration !== gen) {
				stale = true;
				return;
			}
			this.authModeNone = mode === "none";
			if (this.authModeNone) this.pairing.cancel();
		})();
		this.pendingProbe = { gen, promise: probePromise };
		try {
			await probePromise;
		} finally {
			if (this.pendingProbe?.gen === gen) this.pendingProbe = null;
		}
		return !stale && this.configGeneration === gen;
	}

	private launchAutoStartLocalNode(): void {
		if (!this.autoStartLocalNode || !this.localNode) return;
		const expectedServerUrl = this.tokenStore.getServerUrl();
		void this.localNode
			.ensureRunning({ requireRegistered: true, ...(expectedServerUrl ? { expectedServerUrl } : {}) })
			.then((r) => {
				if (!r.ok) {
					if (r.error) console.warn("[pika-desktop] local pika-node auto-start skipped/failed:", r.error);
					// Still reconcile an already-running bundled daemon even when unregistered or pointed at another server.
					this.launchReconcileBundledRuntime();
				}
			})
			.catch((err) => {
				console.warn("[pika-desktop] local pika-node auto-start error:", err);
				this.launchReconcileBundledRuntime();
			});
	}

	private launchReconcileBundledRuntime(): void {
		if (!this.autoStartLocalNode || !this.localNode || typeof this.localNode.reconcileBundledRuntime !== "function") return;
		void this.localNode
			.reconcileBundledRuntime()
			.then((r) => {
				if (!r.ok && r.error) console.warn("[pika-desktop] bundled pika-node reconcile skipped/failed:", r.error);
			})
			.catch((err) => console.warn("[pika-desktop] bundled pika-node reconcile error:", err));
	}

	/** Fast synchronous local credential & server config load before creating/loading the window. */
	loadLocalAuthState(): void {
		this.tokenStore.load();
		this.configGeneration++;
		this.pendingProbe = null;
		this.authModeNone = false;
	}

	/**
	 * Runs network auth-mode probing and local `pika-node` auto-start off the first-paint critical path
	 * after `loadURL()` has started, pushing live updates via `emitConfigChanged()`.
	 */
	async startBackgroundStartup(): Promise<void> {
		const gen = this.configGeneration;
		const serverCfg = this.tokenStore.getServerConfig();
		if (this.tokenStore.hasToken()) {
			this.launchAutoStartLocalNode();
			return;
		}
		if (!serverCfg.origin) {
			this.launchReconcileBundledRuntime();
			return;
		}
		const probePromise = this.probeAuthMode(serverCfg.origin, serverCfg.basePath, gen);
		const stillCurrent = await probePromise;
		if (!stillCurrent) {
			this.launchReconcileBundledRuntime();
			return;
		}
		if (this.authModeNone) {
			this.emitConfigChanged();
			this.launchAutoStartLocalNode();
		} else {
			this.launchReconcileBundledRuntime();
		}
	}

	async initializeAuthState(): Promise<void> {
		this.loadLocalAuthState();
		await this.startBackgroundStartup();
	}

	/** Whether the current server has answered that it runs with `--auth none`. False until it does. */
	isAuthModeNone(): boolean {
		return this.authModeNone;
	}

	getConfig(): DesktopConfig {
		const server = this.tokenStore.getServerConfig();
		const storage = this.tokenStore.getStorageStatus();
		return {
			origin: server.origin,
			basePath: server.basePath,
			paired: this.tokenStore.hasToken() || this.authModeNone,
			...(server.clientName ? { clientName: server.clientName } : {}),
			...(storage.persistenceRefused ? { persistenceRefused: true, storageWarning: storage.storageWarning } : {}),
		};
	}

	emitConfigChanged(): void {
		const win = this.getMainWindow();
		if (win && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.configChanged, this.getConfig());
	}

	emitUpdateStatus(state: DesktopUpdateState): void {
		const win = this.getMainWindow();
		if (win && !win.isDestroyed()) win.webContents.send(IPC_CHANNELS.updateStatus, state);
	}

	private resetAuthSession(closeCode: number, closeReason: string): void {
		this.configGeneration++;
		this.pairingGeneration++;
		this.cancelGeneration++;
		this.pendingProbe = null;
		this.pairing.cancel();
		this.authModeNone = false;
		this.tokenStore.clearToken();
		this.wsBridge.closeAll(closeCode, closeReason);
		this.macos.resetNotifications();
	}

	handleAuthRevoked(): void {
		this.resetAuthSession(4401, "revoked");
		this.emitConfigChanged();
	}

	async setServerUrl(rawUrl: string): Promise<DesktopConfigResult> {
		const parsed = parseServerUrl(rawUrl);
		if (!parsed.ok) return { ok: false, error: parsed.error };
		const gen = ++this.configGeneration;
		this.pairingGeneration++;
		this.pendingProbe = null;
		this.pairing.cancel();

		const prevServerUrl = this.tokenStore.getServerUrl();
		this.authModeNone = false;
		this.tokenStore.setServerConfig({ origin: parsed.origin, basePath: parsed.basePath });
		if (prevServerUrl && prevServerUrl !== this.tokenStore.getServerUrl()) {
			this.wsBridge.closeAll(1000, "server changed");
			this.macos.resetNotifications();
		}
		(globalThis as Record<string, unknown>).__pikaUpdateOrigin = resolveSafeUpdateOrigin(process.env.PIKA_UPDATE_URL, parsed.origin);
		if (!this.tokenStore.hasToken()) {
			if (!(await this.probeAuthMode(parsed.origin, parsed.basePath, gen))) {
				return { ok: true, config: this.getConfig() };
			}
		} else {
			this.authModeNone = false;
		}
		const config = this.getConfig();
		this.emitConfigChanged();
		return { ok: true, config };
	}

	private async autoStartLocalNodeAfterPairing(expectedServerUrl: string, context: string): Promise<{ serviceStarted?: boolean; serviceError?: string }> {
		if (!this.autoStartLocalNode || !this.localNode) return {};
		const started = await this.localNode.ensureRunning({ requireRegistered: true, expectedServerUrl });
		if (!started.ok && started.error) {
			console.warn(`[pika-desktop] local pika-node ${context} failed:`, started.error);
			return { serviceStarted: false, serviceError: started.error };
		}
		return { serviceStarted: started.ok };
	}

	async startPairing(serverUrl?: string, clientName?: string, options?: StartPairingOptions): Promise<DesktopConfigResult> {
		const parsedArg = serverUrl ? parseServerUrl(serverUrl) : null;
		if (parsedArg && !parsedArg.ok) return { ok: false, error: parsedArg.error, config: this.getConfig() };
		const cancelGen = this.cancelGeneration;
		const seq = ++this.startPairingSeq;

		if (parsedArg?.ok) {
			const expectedConfigGen = this.configGeneration + 1;
			const setResult = await this.setServerUrl(serverUrl!);
			if (this.cancelGeneration !== cancelGen || this.startPairingSeq !== seq) {
				return { ok: false, error: "Pairing cancelled.", config: this.getConfig() };
			}
			if (!setResult.ok) return setResult;
			if (this.configGeneration !== expectedConfigGen || this.tokenStore.getServerUrl() !== parsedArg.serverUrl) {
				return { ok: false, error: "Server URL changed during pairing.", config: this.getConfig() };
			}
		} else {
			this.pairing.cancel();
			const pairingGenBeforeProbe = ++this.pairingGeneration;
			const configGenBeforeProbe = this.configGeneration;
			while (this.pendingProbe) {
				const probe = this.pendingProbe;
				await probe.promise;
				if (this.cancelGeneration !== cancelGen) return { ok: false, error: "Pairing cancelled.", config: this.getConfig() };
				if (this.configGeneration !== probe.gen && !this.pendingProbe) {
					return { ok: false, error: "Server configuration changed during pairing.", config: this.getConfig() };
				}
			}
			if (this.cancelGeneration !== cancelGen) return { ok: false, error: "Pairing cancelled.", config: this.getConfig() };
			if (this.configGeneration !== configGenBeforeProbe) {
				return { ok: false, error: "Server configuration changed during pairing.", config: this.getConfig() };
			}
			if (this.pairingGeneration !== pairingGenBeforeProbe || this.startPairingSeq !== seq) {
				return { ok: false, error: "Pairing cancelled.", config: this.getConfig() };
			}
		}

		if (this.authModeNone) return { ok: true, config: this.getConfig() };

		const server = this.tokenStore.getServerConfig();
		if (!server.origin) return { ok: false, error: "Server URL is required before pairing." };
		const effectiveClientName = (clientName?.trim() || server.clientName || "pika Desktop").slice(0, 64);
		this.tokenStore.setServerConfig({ origin: server.origin, basePath: server.basePath, clientName: effectiveClientName });

		const configGen = this.configGeneration;
		const pairingGen = ++this.pairingGeneration;
		const { origin: targetOrigin, basePath: targetBasePath } = server;
		const targetServerUrl = formatServerUrl(targetOrigin, targetBasePath);
		const alreadyRegisteredForServer = Boolean(await this.localNode?.isRegisteredForServer(targetServerUrl));
		const conflictingNodeHome =
			!alreadyRegisteredForServer && this.autoEnrollLocalNode && options?.requestLocalJoinTicket === undefined
				? await this.localNode?.findConflictingRegisteredNodeHome?.(targetServerUrl)
				: undefined;
		if (conflictingNodeHome) {
			console.warn(
				`[pika-desktop] skipping duplicate local pika-node enrollment for ${targetServerUrl}; existing node at ${conflictingNodeHome} is already registered to this server`,
			);
		}
		if (
			this.cancelGeneration !== cancelGen ||
			this.pairingGeneration !== pairingGen ||
			this.configGeneration !== configGen ||
			this.startPairingSeq !== seq ||
			this.tokenStore.getServerUrl() !== targetServerUrl
		) {
			return {
				ok: false,
				error: this.cancelGeneration !== cancelGen ? "Pairing cancelled." : "Server URL changed during pairing.",
				config: this.getConfig(),
			};
		}
		const requestLocalJoinTicket =
			options?.requestLocalJoinTicket ?? (this.autoEnrollLocalNode && Boolean(this.localNode) && !alreadyRegisteredForServer && !conflictingNodeHome);

		const outcome = await this.pairing.startPairing({
			origin: targetOrigin,
			basePath: targetBasePath,
			clientName: effectiveClientName,
			openExternal: (url) => shell.openExternal(url),
			requestLocalJoinTicket,
		});
		if (!outcome.ok) return { ok: false, error: outcome.error, config: this.getConfig() };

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

		let localNodeBootstrap: LocalNodeBootstrapSummary | undefined;
		if (outcome.localJoinTicket && this.localNode && requestLocalJoinTicket) {
			const joined = await this.localNode.redeemLocalJoinTicket({
				origin: targetOrigin,
				basePath: targetBasePath,
				localJoinTicket: outcome.localJoinTicket,
				clientLabel: effectiveClientName,
			});
			const svc = joined.ok ? await this.autoStartLocalNodeAfterPairing(targetServerUrl, "start after join") : {};
			localNodeBootstrap = {
				ok: joined.ok,
				...(joined.nodeId ? { nodeId: joined.nodeId } : {}),
				...(joined.nodeName ? { nodeName: joined.nodeName } : {}),
				...(joined.adminClient?.fingerprint ? { adminKeyFingerprint: joined.adminClient.fingerprint } : {}),
				...svc,
				...(joined.error ? { error: joined.error } : {}),
			};
		} else if (alreadyRegisteredForServer && this.localNode) {
			const adminBootstrap = await this.localNode.bootstrapLocalAdminKey(effectiveClientName);
			const svc = adminBootstrap.ok ? await this.autoStartLocalNodeAfterPairing(targetServerUrl, "ensureRunning after re-pair") : {};
			localNodeBootstrap = {
				ok: adminBootstrap.ok,
				...(adminBootstrap.fingerprint ? { adminKeyFingerprint: adminBootstrap.fingerprint } : {}),
				...svc,
				...(adminBootstrap.error ? { error: adminBootstrap.error } : {}),
			};
		}

		const config = this.getConfig();
		this.emitConfigChanged();
		return { ok: true, config, ...(localNodeBootstrap ? { localNodeBootstrap } : {}) };
	}

	cancelPairing(): void {
		this.pairingGeneration++;
		this.cancelGeneration++;
		this.pairing.cancel();
	}

	async signOut(): Promise<DesktopConfig> {
		const server = this.tokenStore.getServerConfig();
		const token = this.tokenStore.getToken();
		this.resetAuthSession(1000, "signed out");
		if (server.origin && token) await revokeSelfToken(server.origin, server.basePath, token);
		const config = this.getConfig();
		this.emitConfigChanged();
		return config;
	}

	private requireLocalNode(): LocalNodeController {
		if (!this.localNode) throw new Error("Local node controller is not configured.");
		return this.localNode;
	}

	private effectiveLabel(label?: string): string {
		return sanitizeClientLabel(label ?? this.tokenStore.getServerConfig().clientName, "pika Desktop");
	}

	getLocalNodeStatus = (): Promise<LocalNodeStatus> => this.requireLocalNode().getStatus();
	installLocalNodeService = (options?: { dryRun?: boolean }): Promise<LocalNodeActionResult> =>
		this.requireLocalNode().installService({ dryRun: Boolean(options?.dryRun) });
	startLocalNode = (): Promise<LocalNodeActionResult> => this.requireLocalNode().start();
	stopLocalNode = (): Promise<LocalNodeActionResult> => this.requireLocalNode().stop();
	getStopLocalNodeOnQuit = (): boolean => this.requireLocalNode().getStopLocalNodeOnQuit();
	setStopLocalNodeOnQuit = (enabled: boolean): boolean => this.requireLocalNode().setStopLocalNodeOnQuit(Boolean(enabled));
	getLocalNodeLingerStatus = (): Promise<LocalNodeLingerInfo> => this.requireLocalNode().getLingerStatus();
	getDesktopPolicy = (): Promise<DesktopPolicyState> => this.requireLocalNode().getDesktopPolicy();
	setDesktopPolicy = (policy: unknown, options?: DesktopPolicySetOptions): Promise<DesktopPolicyResult> =>
		this.requireLocalNode().setDesktopPolicy(policy, { confirmed: options?.confirmed === true });
	bootstrapLocalAdminKey = (label?: string): Promise<LocalNodeAdminBootstrapResult> =>
		this.requireLocalNode().bootstrapLocalAdminKey(this.effectiveLabel(label));
	trustLocalClientKey = (publicKey: string, label?: string): Promise<LocalNodeClientTrustResult> =>
		this.requireLocalNode().trustLocalClientKey(publicKey, this.effectiveLabel(label));
	getRtcHelperStatus = (): Promise<RtcHelperStatus> => this.requireLocalNode().getRtcHelperStatus();
	installRtcHelper = (): Promise<RtcHelperInstallResult> => this.requireLocalNode().installRtcHelper();
	getUpdaterState = (): DesktopUpdateState =>
		this.updater ? this.updater.getState() : { status: "unsupported", currentVersion: "" };
	checkForUpdates = (): Promise<DesktopUpdateState> =>
		this.updater ? this.updater.check() : Promise.resolve({ status: "unsupported", currentVersion: "" });
	restartToUpdate = (): Promise<DesktopUpdateRestartResult> =>
		this.updater
			? this.updater.restart()
			: Promise.resolve({ ok: false, error: "Automatic updates are not supported in this build." });

	async pickDirectory(options?: PickDirectoryOptions): Promise<PickDirectoryResult> {
		if (this.pickDirectoryInFlight) return { canceled: true };
		this.pickDirectoryInFlight = true;
		try {
			const sanitized = sanitizePickDirectoryOptions(options);
			const defaultPath = sanitized.defaultPath ? await resolveSafeDefaultDirectory(sanitized.defaultPath, this.getHomeDir()) : undefined;
			const dialogOptions: OpenDialogOptions = {
				properties: ["openDirectory", "createDirectory"],
				...(defaultPath ? { defaultPath } : {}),
				...(sanitized.title ? { title: sanitized.title } : {}),
				...(sanitized.buttonLabel ? { buttonLabel: sanitized.buttonLabel } : {}),
			};
			const win = this.getMainWindow();
			const result =
				win && !win.isDestroyed()
					? await this.dialogAdapter.showOpenDialog(win, dialogOptions)
					: await this.dialogAdapter.showOpenDialog(dialogOptions);
			const selected = !result.canceled && Array.isArray(result.filePaths) ? result.filePaths[0] : undefined;
			return selected && typeof selected === "string" ? { canceled: false, path: selected } : { canceled: true };
		} finally {
			this.pickDirectoryInFlight = false;
		}
	}

	private acceptsNotificationEvent({ sender, senderFrame }: Electron.IpcMainEvent): boolean {
		const win = this.getMainWindow();
		if (!win || win.isDestroyed() || sender !== win.webContents || !senderFrame || senderFrame !== sender.mainFrame) return false;
		return isAllowedRendererUrl(senderFrame.url, this.devOrigin) && this.getConfig().paired;
	}

	registerIpcHandlers(): void {
		const handles: Array<[string, (...args: never[]) => unknown]> = [
			[IPC_CHANNELS.getConfig, () => this.getConfig()],
			[IPC_CHANNELS.setServerUrl, (_e, url: string) => this.setServerUrl(url)],
			[IPC_CHANNELS.startPairing, (_e, url?: string, name?: string, opts?: StartPairingOptions) => this.startPairing(url, name, opts)],
			[IPC_CHANNELS.cancelPairing, () => this.cancelPairing()],
			[IPC_CHANNELS.signOut, () => this.signOut()],
			[IPC_CHANNELS.openExternal, async (_e, url: string) => void (await openExternalWithEnv(url, (t) => shell.openExternal(t)))],
			[IPC_CHANNELS.pickDirectory, (_e, options?: PickDirectoryOptions) => this.pickDirectory(options)],
			[IPC_CHANNELS.localNodeGetStatus, () => this.getLocalNodeStatus()],
			[IPC_CHANNELS.localNodeInstallService, (_e, options?: { dryRun?: boolean }) => this.installLocalNodeService(options)],
			[IPC_CHANNELS.localNodeStart, () => this.startLocalNode()],
			[IPC_CHANNELS.localNodeStop, () => this.stopLocalNode()],
			[IPC_CHANNELS.localNodeGetStopOnQuit, () => this.getStopLocalNodeOnQuit()],
			[IPC_CHANNELS.localNodeSetStopOnQuit, (_e, enabled: boolean) => this.setStopLocalNodeOnQuit(Boolean(enabled))],
			[IPC_CHANNELS.localNodeGetLingerStatus, () => this.getLocalNodeLingerStatus()],
			[IPC_CHANNELS.localNodeGetDesktopPolicy, () => this.getDesktopPolicy()],
			[IPC_CHANNELS.localNodeSetDesktopPolicy, (_e, policy: unknown, opts?: DesktopPolicySetOptions) => this.setDesktopPolicy(policy, opts)],
			[IPC_CHANNELS.localNodeBootstrapAdminKey, (_e, label?: string) => this.bootstrapLocalAdminKey(typeof label === "string" ? label : undefined)],
			[
				IPC_CHANNELS.localNodeTrustClientKey,
				(_e, pub: string, label?: string) => this.trustLocalClientKey(typeof pub === "string" ? pub : "", typeof label === "string" ? label : undefined),
			],
			[IPC_CHANNELS.localNodeGetRtcHelperStatus, () => this.getRtcHelperStatus()],
			[IPC_CHANNELS.localNodeInstallRtcHelper, () => this.installRtcHelper()],
			[IPC_CHANNELS.updaterGetState, () => this.getUpdaterState()],
			[IPC_CHANNELS.updaterCheck, () => this.checkForUpdates()],
			[IPC_CHANNELS.updaterRestart, () => this.restartToUpdate()],
		];
		for (const [channel, handler] of handles) ipcMain.handle(channel, handler as Parameters<typeof ipcMain.handle>[1]);

		const listeners: Array<[string, (...args: never[]) => void]> = [
			[
				IPC_CHANNELS.setBadgeCount,
				(e: Electron.IpcMainEvent, count: unknown) => {
					if (this.acceptsNotificationEvent(e) && typeof count === "number" && Number.isFinite(count)) this.macos.setBadgeCount(count);
				},
			],
			[
				IPC_CHANNELS.notify,
				(e: Electron.IpcMainEvent, payload: unknown) => {
					if (this.acceptsNotificationEvent(e) && isDesktopNotificationPayload(payload)) this.macos.notify(payload);
				},
			],
			[
				IPC_CHANNELS.closeNotification,
				(e: Electron.IpcMainEvent, id: unknown) => {
					if (this.acceptsNotificationEvent(e) && isNotificationId(id)) this.macos.closeNotification(id);
				},
			],
			[
				IPC_CHANNELS.wsConnectPort,
				(e: Electron.IpcMainEvent) => {
					const senderUrl = e.senderFrame?.url || (typeof e.sender.getURL === "function" ? e.sender.getURL() : "");
					if (!senderUrl || isAllowedRendererUrl(senderUrl, this.devOrigin)) {
						this.wsBridge.attachPort(e.sender);
					}
				},
			],
			[IPC_CHANNELS.wsOpen, (e: Electron.IpcMainEvent, id: string, url: string) => this.wsBridge.open(id, url, e.sender)],
			[
				IPC_CHANNELS.wsSend,
				(e: Electron.IpcMainEvent, id: string, data: string) =>
					this.wsBridge.send(id, data, typeof e.sender?.id === "number" ? e.sender.id : undefined),
			],
			[
				IPC_CHANNELS.wsClose,
				(e: Electron.IpcMainEvent, id: string, code?: number, reason?: string) =>
					this.wsBridge.close(id, code, reason, typeof e.sender?.id === "number" ? e.sender.id : undefined),
			],
		];
		for (const [channel, listener] of listeners) ipcMain.on(channel, listener as Parameters<typeof ipcMain.on>[1]);
	}
}
