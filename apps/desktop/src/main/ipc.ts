import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { dialog, ipcMain, shell, type BrowserWindow, type OpenDialogOptions, type OpenDialogReturnValue } from "electron";
import {
	IPC_CHANNELS,
	sanitizeClientLabel,
	sanitizePickDirectoryOptions,
	type DesktopConfig,
	type DesktopConfigResult,
	type DesktopNotificationPayload,
	type DesktopPolicyResult,
	type DesktopPolicySetOptions,
	type DesktopPolicyState,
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
} from "../shared/ipc";
import { PkcePairingController, probeServerAuthMode, revokeSelfToken } from "./auth";
import type { LocalNodeController } from "./localNode";
import type { MacOsIntegration } from "./macos";
import type { WebSocketBridge } from "./network";
import { formatServerUrl, openExternalWithEnv, parseServerUrl, resolveSafeUpdateOrigin } from "./security";
import type { TokenStore } from "./tokenStore";

export interface StartPairingOptions {
	requestLocalJoinTicket?: boolean;
}

export interface OpenDialogAdapter {
	showOpenDialog(window: BrowserWindow, options: OpenDialogOptions): Promise<OpenDialogReturnValue>;
	showOpenDialog(options: OpenDialogOptions): Promise<OpenDialogReturnValue>;
}

export interface DesktopStateControllerOptions {
	autoStartLocalNode?: boolean;
	dialog?: OpenDialogAdapter;
	homeDir?: () => string;
}

function isExistingDirectory(candidate: string): boolean {
	try {
		return statSync(candidate).isDirectory();
	} catch {
		return false;
	}
}

export function resolveSafeDefaultDirectory(rawPath: unknown, homeDir: string = homedir()): string | undefined {
	if (typeof rawPath !== "string") return undefined;
	const trimmed = rawPath.trim();
	if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
		return undefined;
	}
	if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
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
	if (!isAbsolute(expanded)) {
		return undefined;
	}
	let resolved: string;
	try {
		resolved = resolve(expanded);
	} catch {
		return undefined;
	}
	if (isExistingDirectory(resolved)) {
		return resolved;
	}
	const parent = dirname(resolved);
	if (parent !== resolved && isExistingDirectory(parent)) {
		let targetExists = false;
		try {
			statSync(resolved);
			targetExists = true;
		} catch {
			targetExists = false;
		}
		if (targetExists || parent !== parse(resolved).root) {
			return parent;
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
	private readonly dialogAdapter: OpenDialogAdapter;
	private readonly getHomeDir: () => string;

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
		this.dialogAdapter = options?.dialog ?? dialog;
		this.getHomeDir = options?.homeDir ?? homedir;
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
		return !stale && this.configGeneration === gen;
	}

	async initializeAuthState(): Promise<void> {
		this.tokenStore.load();
		const gen = ++this.configGeneration;
		const serverCfg = this.tokenStore.getServerConfig();
		if (serverCfg.origin && !this.tokenStore.hasToken()) {
			await this.probeAuthMode(serverCfg.origin, serverCfg.basePath, gen);
		} else {
			this.pendingProbe = null;
			this.authModeNone = false;
		}
		if (this.autoStartLocalNode && this.localNode && (this.tokenStore.hasToken() || this.authModeNone)) {
			const expectedServerUrl = this.tokenStore.getServerUrl();
			void this.localNode
				.ensureRunning({
					requireRegistered: true,
					...(expectedServerUrl ? { expectedServerUrl } : {}),
				})
				.then((result) => {
					if (!result.ok && result.error) {
						console.warn("[pika-desktop] local pika-node auto-start skipped/failed:", result.error);
					}
				})
				.catch((error) => {
					console.warn("[pika-desktop] local pika-node auto-start error:", error);
				});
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

	async startPairing(
		serverUrl?: string,
		clientName?: string,
		options?: StartPairingOptions,
	): Promise<DesktopConfigResult> {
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
		const targetServerUrl = formatServerUrl(targetOrigin, targetBasePath);

		const alreadyRegisteredForServer = Boolean(this.localNode?.isRegisteredForServer(targetServerUrl));
		// Never re-enroll a duplicate localhost node when `$PIKA_NODE_HOME/config.json` is already
		// registered against the same server (e.g., re-pairing Desktop or launching an isolated `dev:hmr` profile).
		const requestLocalJoinTicket =
			options?.requestLocalJoinTicket !== undefined
				? options.requestLocalJoinTicket
				: Boolean(this.localNode) && !alreadyRegisteredForServer;
		const outcome = await this.pairing.startPairing({
			origin: targetOrigin,
			basePath: targetBasePath,
			clientName: effectiveClientName,
			openExternal: (url) => shell.openExternal(url),
			requestLocalJoinTicket,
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

		let localNodeBootstrap: LocalNodeBootstrapSummary | undefined;
		if (outcome.localJoinTicket && this.localNode) {
			const joined = await this.localNode.redeemLocalJoinTicket({
				origin: targetOrigin,
				basePath: targetBasePath,
				localJoinTicket: outcome.localJoinTicket,
				clientLabel: effectiveClientName,
			});
			let serviceStarted: boolean | undefined;
			let serviceError: string | undefined;
			if (joined.ok && this.autoStartLocalNode) {
				const started = await this.localNode.ensureRunning({
					requireRegistered: true,
					expectedServerUrl: targetServerUrl,
				});
				serviceStarted = started.ok;
				if (!started.ok && started.error) {
					serviceError = started.error;
					console.warn("[pika-desktop] local pika-node start after join failed:", started.error);
				}
			}
			localNodeBootstrap = {
				ok: joined.ok,
				...(joined.nodeId ? { nodeId: joined.nodeId } : {}),
				...(joined.nodeName ? { nodeName: joined.nodeName } : {}),
				...(joined.adminClient?.fingerprint ? { adminKeyFingerprint: joined.adminClient.fingerprint } : {}),
				...(serviceStarted !== undefined ? { serviceStarted } : {}),
				...(serviceError ? { serviceError } : {}),
				...(joined.error ? { error: joined.error } : {}),
			};
		} else if (alreadyRegisteredForServer && this.localNode) {
			// Local node is already enrolled against this server: only trust this Desktop profile's
			// local P-256 admin key in `$PIKA_NODE_HOME/clients.json` (and ensure the service is up).
			const adminBootstrap = await this.localNode.bootstrapLocalAdminKey(effectiveClientName);
			let serviceStarted: boolean | undefined;
			let serviceError: string | undefined;
			if (adminBootstrap.ok && this.autoStartLocalNode) {
				const started = await this.localNode.ensureRunning({
					requireRegistered: true,
					expectedServerUrl: targetServerUrl,
				});
				serviceStarted = started.ok;
				if (!started.ok && started.error) {
					serviceError = started.error;
					console.warn("[pika-desktop] local pika-node ensureRunning after re-pair failed:", started.error);
				}
			}
			localNodeBootstrap = {
				ok: adminBootstrap.ok,
				...(adminBootstrap.fingerprint ? { adminKeyFingerprint: adminBootstrap.fingerprint } : {}),
				...(serviceStarted !== undefined ? { serviceStarted } : {}),
				...(serviceError ? { serviceError } : {}),
				...(adminBootstrap.error ? { error: adminBootstrap.error } : {}),
			};
		}

		const config = this.getConfig();
		this.emitConfigChanged();
		return {
			ok: true,
			config,
			...(localNodeBootstrap ? { localNodeBootstrap } : {}),
		};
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

	private requireLocalNode(): LocalNodeController {
		if (!this.localNode) {
			throw new Error("Local node controller is not configured.");
		}
		return this.localNode;
	}

	getLocalNodeStatus(): LocalNodeStatus {
		return this.requireLocalNode().getStatus();
	}

	installLocalNodeService(options?: { dryRun?: boolean }): Promise<LocalNodeActionResult> {
		return this.requireLocalNode().installService({ dryRun: Boolean(options?.dryRun) });
	}

	startLocalNode(): Promise<LocalNodeActionResult> {
		return this.requireLocalNode().start();
	}

	stopLocalNode(): Promise<LocalNodeActionResult> {
		return this.requireLocalNode().stop();
	}

	getStopLocalNodeOnQuit(): boolean {
		return this.requireLocalNode().getStopLocalNodeOnQuit();
	}

	setStopLocalNodeOnQuit(enabled: boolean): boolean {
		return this.requireLocalNode().setStopLocalNodeOnQuit(Boolean(enabled));
	}

	getLocalNodeLingerStatus(): LocalNodeLingerInfo {
		return this.requireLocalNode().getLingerStatus();
	}

	getDesktopPolicy(): DesktopPolicyState {
		return this.requireLocalNode().getDesktopPolicy();
	}

	setDesktopPolicy(policy: unknown, options?: DesktopPolicySetOptions): DesktopPolicyResult {
		return this.requireLocalNode().setDesktopPolicy(policy, {
			confirmed: options?.confirmed === true,
		});
	}

	bootstrapLocalAdminKey(label?: string): Promise<LocalNodeAdminBootstrapResult> {
		const effectiveLabel = sanitizeClientLabel(label ?? this.tokenStore.getServerConfig().clientName, "pika Desktop");
		return this.requireLocalNode().bootstrapLocalAdminKey(effectiveLabel);
	}

	trustLocalClientKey(publicKey: string, label?: string): Promise<LocalNodeClientTrustResult> {
		const effectiveLabel = sanitizeClientLabel(label ?? this.tokenStore.getServerConfig().clientName, "pika Desktop");
		return this.requireLocalNode().trustLocalClientKey(publicKey, effectiveLabel);
	}

	getRtcHelperStatus(): RtcHelperStatus {
		return this.requireLocalNode().getRtcHelperStatus();
	}

	installRtcHelper(): RtcHelperInstallResult {
		return this.requireLocalNode().installRtcHelper();
	}

	async pickDirectory(options?: PickDirectoryOptions): Promise<PickDirectoryResult> {
		if (this.pickDirectoryInFlight) {
			return { canceled: true };
		}
		this.pickDirectoryInFlight = true;
		try {
			const sanitized = sanitizePickDirectoryOptions(options);
			const defaultPath = sanitized.defaultPath
				? resolveSafeDefaultDirectory(sanitized.defaultPath, this.getHomeDir())
				: undefined;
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
			if (!selected || typeof selected !== "string") {
				return { canceled: true };
			}
			return { canceled: false, path: selected };
		} finally {
			this.pickDirectoryInFlight = false;
		}
	}

	registerIpcHandlers(): void {
		ipcMain.handle(IPC_CHANNELS.getConfig, () => this.getConfig());
		ipcMain.handle(IPC_CHANNELS.setServerUrl, (_event, url: string) => this.setServerUrl(url));
		ipcMain.handle(
			IPC_CHANNELS.startPairing,
			(_event, serverUrl?: string, clientName?: string, options?: StartPairingOptions) =>
				this.startPairing(serverUrl, clientName, options),
		);
		ipcMain.handle(IPC_CHANNELS.cancelPairing, () => {
			this.cancelPairing();
		});
		ipcMain.handle(IPC_CHANNELS.signOut, () => this.signOut());
		ipcMain.handle(IPC_CHANNELS.openExternal, async (_event, url: string) => {
			await openExternalWithEnv(url, (target) => shell.openExternal(target));
		});
		ipcMain.handle(IPC_CHANNELS.pickDirectory, (_event, options?: PickDirectoryOptions) =>
			this.pickDirectory(options),
		);

		ipcMain.handle(IPC_CHANNELS.localNodeGetStatus, () => this.getLocalNodeStatus());
		ipcMain.handle(IPC_CHANNELS.localNodeInstallService, (_event, options?: { dryRun?: boolean }) =>
			this.installLocalNodeService(options),
		);
		ipcMain.handle(IPC_CHANNELS.localNodeStart, () => this.startLocalNode());
		ipcMain.handle(IPC_CHANNELS.localNodeStop, () => this.stopLocalNode());
		ipcMain.handle(IPC_CHANNELS.localNodeGetStopOnQuit, () => this.getStopLocalNodeOnQuit());
		ipcMain.handle(IPC_CHANNELS.localNodeSetStopOnQuit, (_event, enabled: boolean) =>
			this.setStopLocalNodeOnQuit(Boolean(enabled)),
		);
		ipcMain.handle(IPC_CHANNELS.localNodeGetLingerStatus, () => this.getLocalNodeLingerStatus());
		ipcMain.handle(IPC_CHANNELS.localNodeGetDesktopPolicy, () => this.getDesktopPolicy());
		ipcMain.handle(IPC_CHANNELS.localNodeSetDesktopPolicy, (_event, policy: unknown, options?: DesktopPolicySetOptions) =>
			this.setDesktopPolicy(policy, options),
		);
		ipcMain.handle(IPC_CHANNELS.localNodeBootstrapAdminKey, (_event, label?: string) =>
			this.bootstrapLocalAdminKey(typeof label === "string" ? label : undefined),
		);
		ipcMain.handle(IPC_CHANNELS.localNodeTrustClientKey, (_event, publicKey: string, label?: string) =>
			this.trustLocalClientKey(typeof publicKey === "string" ? publicKey : "", typeof label === "string" ? label : undefined),
		);
		ipcMain.handle(IPC_CHANNELS.localNodeGetRtcHelperStatus, () => this.getRtcHelperStatus());
		ipcMain.handle(IPC_CHANNELS.localNodeInstallRtcHelper, () => this.installRtcHelper());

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
