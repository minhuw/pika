import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatServerUrl, normalizeBasePath, parseServerUrl } from "./security";

export interface SafeStorageAdapter {
	isEncryptionAvailable(): boolean;
	getSelectedStorageBackend?: () => string;
	encryptString(plainText: string): Buffer;
	decryptString(encrypted: Buffer): string;
}

export interface PersistedServerConfig {
	origin: string;
	basePath: string;
	clientName?: string;
}

interface EncryptedCredentialPayload {
	serverUrl: string;
	token: string;
}

export interface StorageStatus {
	persistenceRefused: boolean;
	storageWarning?: string;
	backend: string;
}

const SERVER_CONFIG_FILE = "server-config.json";
const CREDENTIAL_FILE = "owner-credential.enc";

const clearPlaintextFlag = () => {
	(globalThis as Record<string, unknown>).__pikaPersistedPlaintextToken = false;
};

export class TokenStore {
	private memoryToken: string | null = null;
	private serverConfig: PersistedServerConfig = { origin: "", basePath: "/" };
	private readonly storageStatus: StorageStatus;

	constructor(
		private readonly userDataDir: string,
		private readonly safeStorage: SafeStorageAdapter,
		private readonly options: { platform?: NodeJS.Platform; forcedBackend?: string; initialServerUrl?: string } = {},
	) {
		const platform = options.platform ?? process.platform;
		const backend =
			options.forcedBackend ?? (platform === "linux" ? (safeStorage.getSelectedStorageBackend?.() ?? "basic_text") : "keychain");
		const encryptedAvailable = safeStorage.isEncryptionAvailable() && backend !== "basic_text";
		this.storageStatus = encryptedAvailable
			? { persistenceRefused: false, backend }
			: {
					persistenceRefused: true,
					storageWarning:
						"OS encrypted credential storage is unavailable (basic_text). Your sign-in will stay in memory for this session only.",
					backend,
				};
		clearPlaintextFlag();
	}

	getStorageStatus(): StorageStatus {
		return { ...this.storageStatus };
	}

	getServerConfig(): PersistedServerConfig {
		return { ...this.serverConfig };
	}

	getServerUrl(): string {
		return formatServerUrl(this.serverConfig.origin, this.serverConfig.basePath);
	}

	getToken(): string | null {
		return this.memoryToken;
	}

	hasToken(): boolean {
		return Boolean(this.memoryToken);
	}

	private applyServer(origin: string, basePath: string, clientName = this.serverConfig.clientName): void {
		this.serverConfig = { origin, basePath, ...(clientName ? { clientName } : {}) };
	}

	load(): void {
		const configPath = join(this.userDataDir, SERVER_CONFIG_FILE);
		if (existsSync(configPath)) {
			try {
				const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<PersistedServerConfig>;
				if (typeof raw.origin === "string" && raw.origin) {
					const parsed = parseServerUrl(raw.basePath && raw.basePath !== "/" ? `${raw.origin}${raw.basePath}` : raw.origin);
					if (parsed.ok) {
						this.applyServer(parsed.origin, parsed.basePath, typeof raw.clientName === "string" ? raw.clientName : undefined);
					}
				}
			} catch {
				// Ignore corrupt non-secret server config.
			}
		}

		const envParsed = this.options.initialServerUrl ? parseServerUrl(this.options.initialServerUrl) : null;
		if (envParsed?.ok) this.applyServer(envParsed.origin, envParsed.basePath);

		this.memoryToken = null;
		if (this.storageStatus.persistenceRefused) {
			clearPlaintextFlag();
			return;
		}
		const credPath = join(this.userDataDir, CREDENTIAL_FILE);
		if (!existsSync(credPath)) return;

		try {
			const parsed = JSON.parse(this.safeStorage.decryptString(readFileSync(credPath))) as Partial<EncryptedCredentialPayload>;
			if (typeof parsed.token !== "string" || !parsed.token.startsWith("pko_")) return;
			if (typeof parsed.serverUrl === "string" && parsed.serverUrl) {
				const credServer = parseServerUrl(parsed.serverUrl);
				if (credServer.ok) {
					if (!this.serverConfig.origin) this.applyServer(credServer.origin, credServer.basePath);
					else if (credServer.serverUrl !== this.getServerUrl()) return;
				}
			}
			this.memoryToken = parsed.token;
		} catch {
			this.memoryToken = null;
		}
	}

	setServerConfig(next: { origin: string; basePath: string; clientName?: string }): void {
		const prevServerUrl = this.getServerUrl();
		const normalizedBase = normalizeBasePath(next.basePath);
		this.applyServer(next.origin, normalizedBase, next.clientName);
		if (prevServerUrl && prevServerUrl !== formatServerUrl(next.origin, normalizedBase)) this.clearToken();
		mkdirSync(this.userDataDir, { recursive: true });
		// Never store token/secret fields in server-config.json.
		const safePayload: PersistedServerConfig = {
			origin: this.serverConfig.origin,
			basePath: this.serverConfig.basePath,
			...(this.serverConfig.clientName ? { clientName: this.serverConfig.clientName } : {}),
		};
		writeFileSync(join(this.userDataDir, SERVER_CONFIG_FILE), JSON.stringify(safePayload, null, 2), { encoding: "utf8", mode: 0o600 });
	}

	setToken(token: string, serverUrl = this.getServerUrl()): void {
		this.memoryToken = token;
		clearPlaintextFlag();
		if (this.storageStatus.persistenceRefused) return;
		mkdirSync(this.userDataDir, { recursive: true });
		const credPath = join(this.userDataDir, CREDENTIAL_FILE);
		writeFileSync(credPath, this.safeStorage.encryptString(JSON.stringify({ serverUrl, token })), { mode: 0o600 });
		try {
			chmodSync(credPath, 0o600);
		} catch {
			// Ignore chmod errors on non-POSIX filesystems.
		}
	}

	clearToken(): void {
		this.memoryToken = null;
		clearPlaintextFlag();
		const credPath = join(this.userDataDir, CREDENTIAL_FILE);
		if (existsSync(credPath)) rmSync(credPath, { force: true });
	}
}
